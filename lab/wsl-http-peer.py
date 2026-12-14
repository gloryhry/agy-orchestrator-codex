"""Connect a WSL language server to this desktop session over wsl.exe's pipes."""

import base64
import itertools
import json
import os
import queue
import re
import select
import socket
import struct
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


CHUNK = 32 * 1024
GENERATION_PATH = "/v1internal:streamGenerateContent"
MAX_EXACT_LENGTH = (1 << 53) - 1
LOOPBACK_HEX = f"{struct.unpack('=I', socket.inet_aton('127.0.0.1'))[0]:08X}"
ACTIVE_LINUX_TCP_STATES = {"01", "04", "05"}
ACTIVE_DARWIN_TCP_STATES = {"ESTABLISHED", "FIN_WAIT_1", "FIN_WAIT_2"}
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


def peer_same_uid_linux(peer_port, server_port, expected_uid, proc_path="/proc/net/tcp"):
    local = f"{LOOPBACK_HEX}:{peer_port:04X}"
    remote = f"{LOOPBACK_HEX}:{server_port:04X}"
    uid_text = str(expected_uid)
    try:
        with open(proc_path, encoding="ascii", errors="replace") as handle:
            next(handle, None)
            for line in handle:
                fields = line.split()
                if (len(fields) >= 8 and fields[1].upper() == local and fields[2].upper() == remote
                        and fields[3].upper() in ACTIVE_LINUX_TCP_STATES):
                    return fields[7] == uid_text
    except OSError:
        return False
    return False


def parse_darwin_lsof(output, peer_port, server_port, expected_uid):
    target = f"127.0.0.1:{peer_port}->127.0.0.1:{server_port}"
    uid_text = str(expected_uid)
    current_uid = None
    matched_name = False
    for line in output.splitlines():
        field, value = line[:1], line[1:]
        if field == "p":
            current_uid, matched_name = None, False
        elif field == "u":
            current_uid = value
        elif field == "f":
            matched_name = False
        elif field == "n":
            matched_name = value == target
        elif (field == "T" and current_uid == uid_text and matched_name
              and value.startswith("ST=") and value[3:] in ACTIVE_DARWIN_TCP_STATES):
            return True
    return False


def peer_same_uid_darwin(peer_port, server_port, expected_uid):
    # Development tests exercise the same client-side socket check on macOS.
    try:
        result = subprocess.run(
            ["/usr/sbin/lsof", "-nP", "-a", f"-u{expected_uid}",
             f"-i4TCP@127.0.0.1:{peer_port}", "-F", "unT"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return result.returncode == 0 and parse_darwin_lsof(result.stdout, peer_port, server_port, expected_uid)


def peer_same_uid(connection, server_port):
    # The server-side socket belongs to this process, so check the reverse tuple.
    try:
        peer_ip, peer_port = connection.getpeername()[:2]
    except OSError:
        return False
    if peer_ip != "127.0.0.1" or not 1 <= peer_port <= 65535:
        return False
    if sys.platform.startswith("linux"):
        return peer_same_uid_linux(peer_port, server_port, os.getuid())
    if sys.platform == "darwin":
        return peer_same_uid_darwin(peer_port, server_port, os.getuid())
    return False


class Session:
    def __init__(self, host_bridge, max_body):
        self.host_bridge = host_bridge
        self.max_body = max_body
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
            upload_acks = queue.SimpleQueue()
            self.pending[identifier] = (inbox, upload_acks)
        return identifier, inbox, upload_acks

    def close_request(self, identifier):
        with self.lock:
            self.pending.pop(identifier, None)

    def dispatch(self, frame):
        with self.lock:
            queues = self.pending.get(frame["id"])
            if queues is not None:
                inbox, upload_acks = queues
                if frame["op"] == "upload-ack":
                    upload_acks.put(True)
                else:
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
        expected_host = f"127.0.0.1:{self.server.server_port}"
        if url.scheme or url.netloc or hosts != [expected_host]:
            raise InvalidRequest(403)
        if url.path.startswith(("/v1internal:", "/v1internal/")):
            service = "cloud"
        elif session.host_bridge and url.path in HOST_ROUTES:
            auth = self.headers.get_all("Authorization") or []
            if len(auth) != 1 or not re.fullmatch(r"Bearer\s+\S+", auth[0]):
                raise InvalidRequest(401)
            service = "host"
        else:
            raise InvalidRequest(403)
        if not peer_same_uid(self.connection, self.server.server_port):
            raise InvalidRequest(403)
        return service, url.path + ("?" + url.query if url.query else "")

    def body_framing(self, max_body):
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
        if len(length) > len(str(max_body)) or int(length) > max_body:
            raise InvalidRequest(413)
        return int(length)

    def fixed_body(self, remaining):
        while remaining:
            chunk = self.rfile.read1(min(CHUNK, remaining))
            if not chunk:
                raise ConnectionError()
            yield chunk
            remaining -= len(chunk)

    def read_chunk_line(self):
        line = self.rfile.readline(8193)
        if not line.endswith(b"\r\n") or len(line) > 8192:
            raise InvalidRequest()
        return line[:-2]

    def chunked_body(self, max_body):
        received = 0
        while True:
            size = self.read_chunk_line().partition(b";")[0]
            if not re.fullmatch(rb"[0-9a-fA-F]+", size):
                raise InvalidRequest()
            length = int(size, 16)
            if received + length > max_body:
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

    def next_frame(self, inbox, can_peek=None):
        while True:
            try:
                return inbox.get(timeout=0.15)
            except queue.Empty:
                if (can_peek is None or can_peek()) and self.client_disconnected():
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

    def relay_reply(self, session, identifier, inbox, can_peek=None):
        first = self.next_frame(inbox, can_peek)
        if first["op"] != "headers":
            self.send_error(first.get("status", 502))
            return
        chunked = self.start_reply(first)
        while True:
            frame = self.next_frame(inbox, can_peek)
            if frame["op"] in ("error", "request-error"):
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

    def relay_generation(self, session, identifier, inbox, upload_acks, body):
        def cancel_upload(status):
            inbox.put({"op": "request-error", "status": status})
            try:
                session.send("cancel", id=identifier)
            except BrokenPipeError:
                pass

        def upload():
            try:
                for chunk in body:
                    session.send("body", id=identifier, data=base64.b64encode(chunk).decode("ascii"))
                    if not self.next_frame(upload_acks):
                        return
                session.send("end", id=identifier)
            except InvalidRequest as error:
                cancel_upload(error.status)
            except OSError:
                cancel_upload(400)

        # Read uploads and relay HTTP independently so an early 413 can stop the
        # sender and an incomplete upload cannot keep its Windows connection alive.
        sender = threading.Thread(target=upload, daemon=True)
        sender.start()
        try:
            self.relay_reply(session, identifier, inbox, lambda: not sender.is_alive())
        finally:
            upload_acks.put(False)
            if sender.is_alive():
                try:
                    self.connection.shutdown(socket.SHUT_RD)
                except OSError:
                    pass
                sender.join()

    def do_GET(self):
        self.close_connection = True
        session = self.server.session
        try:
            service, target = self.request_target(session)
            streaming = (service == "cloud" and self.command == "POST"
                         and target.split("?", 1)[0] == GENERATION_PATH)
            # Windows's Cloud Code proxy classifies models and bounds external JSON bodies.
            max_body = MAX_EXACT_LENGTH if streaming else session.max_body
            length = self.body_framing(max_body)
        except InvalidRequest as error:
            self.send_error(error.status)
            return
        except ValueError:
            self.send_error(400)
            return

        identifier, inbox, upload_acks = session.open_request()
        finished = False
        try:
            if self.headers.get("Expect", "").lower() == "100-continue":
                self.send_response_only(100)
                self.end_headers()
            session.send("request", id=identifier, service=service, method=self.command,
                         path=target, headers=self.request_headers())
            body = self.chunked_body(max_body) if length is None else self.fixed_body(length)
            if streaming:
                self.relay_generation(session, identifier, inbox, upload_acks, body)
            else:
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
    max_body = init.get("maxRequestBody")
    if init.get("op") != "init" or type(max_body) is not int or max_body < 1:
        return 1
    session = Session(init.get("hostBridge") is True, max_body)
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
