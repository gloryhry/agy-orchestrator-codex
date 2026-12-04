"""Connect a WSL language server to this desktop session over wsl.exe's pipes."""

import base64
import hmac
import itertools
import json
import queue
import re
import select
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


CHUNK = 32 * 1024
MAX_BODY = 64 * 1024 * 1024
CLOUD_HOST = "agy-lab-cloud.invalid"
HOST_ROUTES = {
    "/exa.host_bridge_pb.HostBridgeService/GetUpdateStatus",
    "/exa.host_bridge_pb.HostBridgeService/ApplyUpdate",
}
HOP_HEADERS = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
}


def hop_headers(connections):
    return HOP_HEADERS | {
        name.strip().lower() for value in connections for name in value.split(",")
    }


class Session:
    def __init__(self, token, host_bridge):
        self.proxy_auth = b"Basic " + base64.b64encode(("lab:" + token).encode("ascii"))
        self.host_bridge = host_bridge
        self.lock = threading.Lock()
        self.writer = threading.Lock()
        self.ids = itertools.count(1)
        self.pending = {}

    def send(self, op, **fields):
        with self.writer:
            sys.stdout.write(json.dumps(dict(op=op, **fields), separators=(",", ":")) + "\n")
            sys.stdout.flush()

    def open_request(self):
        with self.lock:
            identifier, inbox = next(self.ids), queue.SimpleQueue()
            self.pending[identifier] = inbox
        return identifier, inbox

    def close_request(self, identifier):
        with self.lock:
            self.pending.pop(identifier, None)

    def dispatch(self, frame):
        with self.lock:
            inbox = self.pending.get(frame["id"])
            if inbox is not None:
                inbox.put(frame)


class InvalidRequest(ValueError):
    def __init__(self, status=400):
        self.status = status


class PeerHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_message(self, *_args):
        pass

    def send_error(self, code, *_args, **_kwargs):
        self.close_connection = True
        self.send_response_only(code)
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self.end_headers()

    def handle_expect_100(self):
        # A body is only invited after the request passes the service boundary.
        return True

    def request_target(self, session):
        if self.headers.get("Origin") is not None:
            raise InvalidRequest(403)
        target = self.requestline.split()[1]
        url = urlsplit(target)
        hosts = self.headers.get_all("Host")
        if url.fragment or target.startswith("//"):
            raise InvalidRequest()
        if url.scheme or url.netloc:
            if (url.scheme != "http" or url.netloc != CLOUD_HOST or hosts != [CLOUD_HOST]
                    or not url.path.startswith(("/v1internal:", "/v1internal/"))):
                raise InvalidRequest(403)
            auth = self.headers.get_all("Proxy-Authorization") or []
            if len(auth) != 1 or not hmac.compare_digest(auth[0].encode("latin-1"), session.proxy_auth):
                raise InvalidRequest(407)
            service = "cloud"
        else:
            expected_host = f"127.0.0.1:{self.server.server_port}"
            if not session.host_bridge or hosts != [expected_host] or url.path not in HOST_ROUTES:
                raise InvalidRequest(403)
            auth = self.headers.get_all("Authorization") or []
            if len(auth) != 1 or not re.fullmatch(r"Bearer\s+\S+", auth[0]):
                raise InvalidRequest(401)
            service = "host"
        return service, url.path + ("?" + url.query if url.query else "")

    def body_framing(self):
        lengths = self.headers.get_all("Content-Length") or []
        encodings = self.headers.get_all("Transfer-Encoding") or []
        if encodings:
            if lengths or len(encodings) != 1 or encodings[0].strip().lower() != "chunked":
                raise InvalidRequest()
            return None
        if not lengths:
            return 0
        if len(lengths) != 1 or not re.fullmatch(r"[0-9]+", lengths[0]):
            raise InvalidRequest()
        length = lengths[0].lstrip("0") or "0"
        if len(length) > len(str(MAX_BODY)) or int(length) > MAX_BODY:
            raise InvalidRequest(413)
        return int(length)

    def fixed_body(self, remaining):
        while remaining:
            chunk = self.rfile.read(min(CHUNK, remaining))
            if not chunk:
                raise ConnectionError()
            yield chunk
            remaining -= len(chunk)

    def read_chunk_line(self):
        line = self.rfile.readline(8193)
        if not line.endswith(b"\r\n") or len(line) > 8192:
            raise InvalidRequest()
        return line[:-2]

    def chunked_body(self):
        received = 0
        while True:
            size = self.read_chunk_line().partition(b";")[0]
            if not re.fullmatch(rb"[0-9a-fA-F]+", size):
                raise InvalidRequest()
            length = int(size, 16)
            if received + length > MAX_BODY:
                raise InvalidRequest(413)
            if not length:
                # Consume the trailer terminator before confirming the complete upload.
                while self.read_chunk_line():
                    pass
                return
            yield from self.fixed_body(length)
            received += length
            if self.rfile.read(2) != b"\r\n":
                raise InvalidRequest()

    def request_headers(self):
        skipped = hop_headers(self.headers.get_all("Connection") or []) | {"host", "expect"}
        headers = {}
        for name in self.headers.keys():
            lower = name.lower()
            if lower not in skipped and lower not in headers:
                separator = "; " if lower == "cookie" else ", "
                headers[lower] = separator.join(self.headers.get_all(name))
        return headers

    def client_disconnected(self):
        readable, _, _ = select.select([self.connection], [], [], 0)
        return bool(readable) and not self.connection.recv(1, socket.MSG_PEEK)

    def next_frame(self, inbox):
        while True:
            try:
                return inbox.get(timeout=0.15)
            except queue.Empty:
                if self.client_disconnected():
                    raise ConnectionError()

    def start_reply(self, frame):
        status = frame["status"]
        headers = frame["headers"]
        connections = headers.get("connection", [])
        if isinstance(connections, str):
            connections = [connections]
        skipped = hop_headers(connections) | {"content-length"}
        chunked = status not in (204, 205, 304) and status >= 200
        self.send_response_only(status)
        for name, values in headers.items():
            if name.lower() not in skipped:
                for value in values if isinstance(values, list) else [values]:
                    self.send_header(name, str(value))
        self.send_header("Connection", "close")
        if chunked:
            self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        return chunked

    def relay_reply(self, session, identifier, inbox):
        first = self.next_frame(inbox)
        if first["op"] != "headers":
            self.send_error(502)
            return
        chunked = self.start_reply(first)
        while True:
            frame = self.next_frame(inbox)
            if frame["op"] == "error":
                # The missing final chunk tells the HTTP client its response was interrupted.
                return
            if frame["op"] == "end":
                if chunked:
                    self.wfile.write(b"0\r\n\r\n")
                return
            chunk = base64.b64decode(frame["data"], validate=True)
            if chunked and chunk:
                self.wfile.write(f"{len(chunk):x}\r\n".encode("ascii") + chunk + b"\r\n")
                self.wfile.flush()
            session.send("ack", id=identifier)

    def do_GET(self):
        self.close_connection = True
        session = self.server.session
        try:
            service, target = self.request_target(session)
            length = self.body_framing()
        except InvalidRequest as error:
            self.send_error(error.status)
            return
        except ValueError:
            self.send_error(400)
            return

        identifier, inbox = session.open_request()
        finished = False
        try:
            if self.headers.get("Expect", "").lower() == "100-continue":
                self.send_response_only(100)
                self.end_headers()
            session.send("request", id=identifier, service=service, method=self.command,
                         path=target, headers=self.request_headers())
            body = self.chunked_body() if length is None else self.fixed_body(length)
            for chunk in body:
                session.send("body", id=identifier, data=base64.b64encode(chunk).decode("ascii"))
            session.send("end", id=identifier)
            self.relay_reply(session, identifier, inbox)
            finished = True
        except InvalidRequest as error:
            self.send_error(error.status)
        except OSError:
            # EOF, write failure and early cancellation all close this request.
            pass
        finally:
            session.close_request(identifier)
            if not finished:
                try:
                    session.send("cancel", id=identifier)
                except BrokenPipeError:
                    pass

    do_POST = do_GET


class PeerServer(ThreadingHTTPServer):
    def handle_error(self, *_args):
        # A request traceback can contain protocol data; stdout is reserved for frames.
        pass


def main():
    init = json.loads(sys.stdin.readline())
    token = init.get("token", "")
    if init.get("op") != "init" or not re.fullmatch(r"[0-9a-f]{32,128}", token):
        return 1
    session = Session(token, init.get("hostBridge") is True)
    with PeerServer(("127.0.0.1", 0), PeerHandler) as server:
        server.session = session
        threading.Thread(target=server.serve_forever, daemon=True).start()
        session.send("ready", port=server.server_port)
        try:
            for line in sys.stdin:
                session.dispatch(json.loads(line))
        finally:
            server.shutdown()
    return 0


if __name__ == "__main__":
    try:
        result = main()
    except (OSError, ValueError, TypeError, KeyError):
        result = 1
    sys.exit(result)
