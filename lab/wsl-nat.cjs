'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { MAX_REQUEST_BODY, WSL_GENERATION_CONNECTION } = require('./http-body.cjs');

const CHUNK = 32 * 1024;
const GENERATION_PATH = '/v1internal:streamGenerateContent';
const HOST_METHODS = new Set([
  '/exa.host_bridge_pb.HostBridgeService/GetUpdateStatus',
  '/exa.host_bridge_pb.HostBridgeService/ApplyUpdate',
]);
const CLOUD_DIAGNOSTIC_ROUTES = new Set([
  '/v1internal:loadCodeAssist',
  '/v1internal:onboardUser',
  '/v1internal:fetchUserInfo',
  '/v1internal:fetchAvailableModels',
  '/v1internal:listExperiments',
  '/v1internal:streamGenerateContent',
]);

function failureLabel({ service, method, path }, error) {
  const pathname = path.split('?', 1)[0];
  const routes = service === 'host' ? HOST_METHODS : CLOUD_DIAGNOSTIC_ROUTES;
  const route = routes.has(pathname) ? pathname : '<redacted>';
  const code = typeof error.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code)
    ? error.code : 'UPSTREAM_ERROR';
  return `${service} ${method} ${route} failed (${code})`;
}

function localOrigin(endpoint) {
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('WSL 桌面服务地址必须是 Lab 的本机端口。');
  }
  return url;
}

// The child carries HTTP messages for two application services. A frame cannot select
// a Windows destination, supply a Host header or turn the session into a network proxy.
function allowedRequest({ service, method, path: target, headers }, endpoints) {
  if (!Object.hasOwn(endpoints, service) || !endpoints[service] || !['GET', 'POST'].includes(method) ||
      typeof target !== 'string' || !headers || headers.host || headers.origin !== undefined ||
      headers['proxy-authorization']) return false;
  const pathname = target.split('?', 1)[0];
  return service === 'cloud' ? /^\/v1internal[:/]/.test(pathname) : HOST_METHODS.has(pathname);
}

function requestExchange(endpoints, send, maxRequestBody) {
  const requests = new Map();
  // Don't reuse idle loopback sockets that the Windows service may have just closed.
  const agent = new http.Agent({ keepAlive: false });

  function discard(id) {
    const call = requests.get(id);
    if (!call) return;
    requests.delete(id);
    call.ack?.resolve();
    call.request?.destroy();
  }

  async function fail(id, error) {
    const call = requests.get(id);
    if (!call) return;
    if (error) console.error(`[agy-lab] WSL NAT ${failureLabel(call.frame, error)}`);
    discard(id);
    await send({ op: 'error', id });
  }

  async function reply(id, call, response) {
    response.on('error', error => { void fail(id, error); });
    try {
      await send({ op: 'headers', id, status: response.statusCode, headers: response.headers });
      for await (const bytes of response) {
        for (let offset = 0; offset < bytes.length; offset += CHUNK) {
          if (!requests.has(id)) return;
          // One unacknowledged chunk per request lets a slow stream coexist with desktop RPCs.
          call.ack = Promise.withResolvers();
          const data = bytes.subarray(offset, offset + CHUNK).toString('base64');
          await send({ op: 'data', id, data });
          await call.ack.promise;
          call.ack = undefined;
        }
      }
      if (requests.delete(id)) {
        await send({ op: 'end', id });
        if (!call.request.writableEnded) call.request.destroy();
      }
    } catch (error) {
      await fail(id, error);
    }
  }

  function dispatch(id, call) {
    const { service, method, path, headers } = call.frame;
    const target = endpoints[service];
    const request = http.request({
      hostname: target.hostname, port: target.port, agent, method, path,
      headers: call.stream ? { ...headers, connection: WSL_GENERATION_CONNECTION } : headers,
    }, response => {
      call.responseStarted = true;
      call.stopUpload = response.statusCode >= 300;
      void reply(id, call, response);
    });
    call.request = request;
    request.on('error', error => {
      // A rejected upload can close the write side while the response is still draining.
      if (!call.responseStarted) void fail(id, error);
    });
    if (call.body) {
      for (const chunk of call.body) request.write(chunk);
      call.body = undefined;
      request.end();
    }
  }

  async function receive(frame) {
    const { id, op } = frame;
    if (op === 'request') {
      if (!allowedRequest(frame, endpoints)) return send({ op: 'error', id });
      const stream = frame.service === 'cloud' && frame.method === 'POST' && frame.path.split('?', 1)[0] === GENERATION_PATH;
      const call = { frame, stream, body: stream ? undefined : [], size: 0 };
      requests.set(id, call);
      if (stream) {
        try { dispatch(id, call); } catch (error) { await fail(id, error); }
      }
      return;
    }
    const call = requests.get(id);
    if (!call) return;
    if (op === 'cancel') return discard(id);
    if (op === 'ack') return call.ack?.resolve();
    if (call.stopUpload) return;
    if (op === 'body') {
      const chunk = Buffer.from(frame.data, 'base64');
      if (call.stream) {
        // The peer waits for this write before reading another upload chunk.
        call.request.write(chunk, error => {
          if (!error && !call.stopUpload && requests.has(id)) void send({ op: 'upload-ack', id });
        });
        return;
      }
      call.size += chunk.length;
      if (call.size > maxRequestBody) return fail(id, { code: 'BODY_TOO_LARGE' });
      call.body.push(chunk);
    } else if (op === 'end') {
      // Generation routing waits for a complete JSON request in the Cloud Code proxy.
      // All other requests retain the shorter buffered path and its size limit.
      try {
        if (call.stream) call.request.end();
        else dispatch(id, call);
      } catch (error) { await fail(id, error); }
    }
  }

  function close() {
    for (const id of requests.keys()) discard(id);
    agent.destroy();
  }
  return { receive, close };
}

async function startWslNat({ wslExe, distro, proxyEndpoint, hostBridgeUrl, maxRequestBody = MAX_REQUEST_BODY }) {
  if (!Number.isSafeInteger(maxRequestBody) || maxRequestBody < 1 || maxRequestBody > MAX_REQUEST_BODY) {
    throw new RangeError('WSL NAT 请求体上限超出支持范围。');
  }
  const endpoints = { cloud: localOrigin(proxyEndpoint), host: hostBridgeUrl && localOrigin(hostBridgeUrl) };
  const source = fs.readFileSync(path.join(__dirname, 'wsl-http-peer.py'), 'utf8');
  const child = spawn(wslExe, ['-d', distro, '--exec', 'python3', '-I', '-u', '-c', source], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const ready = Promise.withResolvers();
  let closed = false;
  let disconnected = false;
  let onDisconnect;
  function close(error) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    exchange.close();
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill();
    if (error) {
      ready.reject(error);
      disconnected = true;
      onDisconnect?.();
    }
  }
  // The pipe can close while an HTTP response is being written. Terminate the whole
  // session in that case, including every waiting acknowledgement.
  function send(frame) {
    if (closed) return Promise.resolve();
    return new Promise(resolve => {
      child.stdin.write(JSON.stringify(frame) + '\n', error => {
        if (error) close(new Error('WSL 桌面连接已中断。'));
        resolve();
      });
    });
  }
  const exchange = requestExchange(endpoints, send, maxRequestBody);
  const timer = setTimeout(() => close(new Error('WSL 连接助手启动超时。')), 15000);
  const peerStopped = () => close(new Error('WSL 连接助手未能运行，请确认发行版中已安装 Python 3.7 或更高版本。'));
  child.once('error', peerStopped);
  child.once('close', peerStopped);
  child.stdin.on('error', peerStopped);
  async function readPeer() {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let started = false;
    for await (const line of lines) {
      const frame = JSON.parse(line);
      if (!started) {
        if (frame.op !== 'ready' || !Number.isInteger(frame.port) || frame.port < 1 || frame.port > 65535) {
          throw new Error('WSL 连接助手未能就绪。');
        }
        started = true;
        clearTimeout(timer);
        ready.resolve(frame.port);
      } else {
        await exchange.receive(frame);
      }
    }
    peerStopped();
  }
  void readPeer().catch(peerStopped);
  void send({ op: 'init', hostBridge: Boolean(endpoints.host), maxRequestBody });
  const port = await ready.promise;
  const peerUrl = `http://127.0.0.1:${port}`;
  return {
    cloudEndpoint: peerUrl,
    hostBridgeUrl: endpoints.host ? peerUrl : undefined,
    close: () => close(),
    onDisconnect(stop) {
      if (disconnected) stop();
      else onDisconnect = stop;
    },
  };
}

module.exports = { startWslNat };
