'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { startCloudProxy } = require('../lab/cloud-proxy.cjs');
const { prepareServer } = require('../lab/wsl.cjs');
const { startWslNat } = require('../lab/wsl-nat.cjs');

const posixOnly = { skip: process.platform === 'win32', timeout: 15000 };
const MODEL_PATH = '/v1internal:streamGenerateContent?alt=sse';
const GOOGLE_PATH = '/v1internal:fetchAvailableModels';
const HOST_PATH = '/exa.host_bridge_pb.HostBridgeService/GetUpdateStatus';
const FIRST_EVENT = 'data: {"text":"第一段"}\n\n';
const LAST_EVENT = 'data: {"finishReason":"STOP"}\n\n';

async function listen(context, handler) {
  const server = http.createServer(handler);
  context.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function readBody(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function readFirstEvent(response) {
  const iterator = response[Symbol.asyncIterator]();
  const prefix = [];
  while (!Buffer.concat(prefix).includes('\n\n')) {
    const { value, done } = await iterator.next();
    assert.equal(done, false);
    prefix.push(value);
  }
  assert.equal(Buffer.concat(prefix).toString(), FIRST_EVENT);
  return iterator;
}

function openRequest(url, { method, path: target, headers, body } = {}) {
  const request = http.request(url, { agent: false, method, path: target, headers });
  const response = once(request, 'response').then(([incoming]) => incoming);
  request.setTimeout(6000, () => request.destroy(new Error('Fixture HTTP request timed out')));
  for (const part of body || []) request.write(part);
  request.end();
  return { request, response };
}

async function fetchBody(url, options) {
  const response = await openRequest(url, options).response;
  return { status: response.statusCode, body: await readBody(response), headers: response.headers };
}

async function connectStatus(url) {
  const request = http.request(url, { agent: false, method: 'CONNECT', path: 'example.test:443' });
  const connected = once(request, 'connect');
  request.setTimeout(6000, () => request.destroy(new Error('Fixture CONNECT timed out')));
  request.end();
  const [response, socket] = await connected;
  socket.destroy();
  return response.statusCode;
}

async function start(context, proxyEndpoint, hostBridgeUrl, { desktop = false, maxRequestBody } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wsl-nat-'));
  const wslExe = path.join(directory, 'wsl.exe');
  const distro = 'Fixture Ubuntu';
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(wslExe, String.raw`#!/bin/sh
if [ "$1" != "-d" ] || [ "$2" != "${distro}" ] || [ "$3" != "--exec" ]; then exit 2; fi
shift 3
case "$1" in
  bash) exit 1 ;;
  sh) exit 0 ;;
  python3) ;;
  *) exit 2 ;;
esac
printf '%s\n' "$$" > "$0.pid"
exec "$@"
`, { mode: 0o700 });
  let session;
  context.after(() => session?.close?.());
  if (desktop) {
    const home = path.join(directory, 'distro-home');
    const officialWsl = { WSL_EXE: wslExe, async getDistroHome(name) {
      assert.equal(name, distro);
      return home;
    } };
    const desktopModule = require.resolve('../lab/wsl.cjs');
    const originalLoad = Module._load;
    context.mock.method(Module, '_load', function (name, parent, ...rest) {
      if (name === '../wsl' && parent?.filename === desktopModule) return officialWsl;
      return originalLoad.call(this, name, parent, ...rest);
    });
    session = await prepareServer(distro, proxyEndpoint, 'https://fixture.invalid', { hostBridgeUrl });
    assert.equal(session.geminiDir, `${home}/.agy-lab/gemini`);
  } else {
    session = await startWslNat({ wslExe, distro, proxyEndpoint, hostBridgeUrl, maxRequestBody });
  }
  assert.match(session.cloudEndpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(session.proxyEnv, undefined);
  assert.equal(session.hostBridgeUrl, hostBridgeUrl ? session.cloudEndpoint : undefined);
  const cloudRequest = (path, options = {}) => ({ ...options, path });
  return { ...session, cloudRequest, peerPid: Number(fs.readFileSync(wslExe + '.pid', 'utf8')) };
}

test('the desktop selects WSL NAT when loopback is isolated and delivers concurrent requests', posixOnly, async context => {
  const releaseModel = Promise.withResolvers();
  const modelBody = Buffer.alloc(70 * 1024, 0xf2);
  const observedCloud = [];
  const observedHost = [];
  const proxyEndpoint = await listen(context, async (request, response) => {
    const body = await readBody(request);
    observedCloud.push({ url: request.url, headers: request.headers, body });
    if (request.url === MODEL_PATH) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(FIRST_EVENT);
      await releaseModel.promise;
      response.end(LAST_EVENT);
      return;
    }
    response.end('google catalogue');
  });
  const hostBridge = await listen(context, async (request, response) => {
    observedHost.push({ url: request.url, headers: request.headers, body: await readBody(request) });
    const valid = request.headers.host === new URL(hostBridge).host &&
      request.headers.authorization === 'Bearer fixture-native-token';
    response.writeHead(valid ? 200 : 403, { 'Content-Type': 'application/proto' });
    response.end(Buffer.from([0, 1, 255]));
  });
  const session = await start(context, proxyEndpoint, hostBridge, { desktop: true });
  try {
    const model = await openRequest(session.cloudEndpoint, session.cloudRequest(MODEL_PATH, {
      method: 'POST', body: [modelBody.subarray(0, 40 * 1024), modelBody.subarray(40 * 1024)],
      headers: { 'Content-Type': 'application/octet-stream', Authorization: 'Bearer fixture-google-token' },
    })).response;
    assert.equal(model.statusCode, 200);
    assert.equal(model.headers['content-type'], 'text/event-stream');
    const iterator = await readFirstEvent(model);

    const [google, host] = await Promise.all([
      fetchBody(session.cloudEndpoint, session.cloudRequest(GOOGLE_PATH)),
      fetchBody(session.hostBridgeUrl, { method: 'POST', path: HOST_PATH,
        headers: { Authorization: 'Bearer fixture-native-token', 'Content-Length': '3' },
        body: [Buffer.from([1, 0, 255])],
      }),
    ]);
    assert.equal(google.status, 200);
    assert.equal(google.body.toString(), 'google catalogue');
    assert.equal(host.status, 200);
    assert.equal(host.headers['content-type'], 'application/proto');
    assert.deepEqual(host.body, Buffer.from([0, 1, 255]));
    releaseModel.resolve();
    let tail = '';
    for await (const chunk of iterator) tail += chunk.toString();
    assert.equal(tail, LAST_EVENT);
  } finally {
    releaseModel.resolve();
  }

  assert.deepEqual(observedCloud.map(request => request.url), [MODEL_PATH, GOOGLE_PATH]);
  assert.deepEqual(observedCloud[0].body, modelBody);
  assert.equal(observedCloud[0].headers.host, new URL(proxyEndpoint).host);
  assert.equal(observedCloud[0].headers.authorization, 'Bearer fixture-google-token');
  assert.equal(Object.hasOwn(observedCloud[0].headers, 'proxy-authorization'), false);
  assert.equal(observedHost[0].url, HOST_PATH);
  assert.deepEqual(observedHost[0].body, Buffer.from([1, 0, 255]));
  assert.equal(Object.hasOwn(observedHost[0].headers, 'proxy-authorization'), false);
});

test('WSL NAT exposes an interrupted model response after delivering the first event', posixOnly, async context => {
  const upstream = Promise.withResolvers();
  const endpoint = await listen(context, (request, response) => {
    if (request.url !== MODEL_PATH) {
      response.end('still connected');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(FIRST_EVENT);
    upstream.resolve(response);
  });
  const session = await start(context, endpoint);
  const model = await openRequest(session.cloudEndpoint, session.cloudRequest(MODEL_PATH)).response;
  assert.equal(model.statusCode, 200);
  const iterator = await readFirstEvent(model);
  (await upstream.promise).destroy();
  await assert.rejects(iterator.next());
  assert.equal(model.complete, false);

  const catalogue = await fetchBody(session.cloudEndpoint, session.cloudRequest(GOOGLE_PATH));
  assert.equal(catalogue.body.toString(), 'still connected');
});

test('WSL NAT returns an empty 502 and logs only safe diagnostics when Windows refuses a connection', posixOnly, async context => {
  const upstream = http.createServer();
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const endpoint = `http://127.0.0.1:${upstream.address().port}`;
  // Reserve the upstream port until the WSL peer has bound its own listener.
  const session = await start(context, endpoint).finally(() => new Promise(resolve => upstream.close(resolve)));
  const diagnostic = context.mock.method(console, 'error', () => {});

  for (const target of [`${GOOGLE_PATH}?project=fixture-private-project`, '/v1internal/fixture-private-segment']) {
    const response = await fetchBody(session.cloudEndpoint, session.cloudRequest(target, {
      method: 'POST',
      headers: { Authorization: 'Bearer fixture-google-token' },
    }));
    assert.equal(response.status, 502);
    assert.equal(response.body.length, 0);
  }

  assert.deepEqual(diagnostic.mock.calls.map(call => call.arguments), [
    ['[agy-lab] WSL NAT cloud POST /v1internal:fetchAvailableModels failed (ECONNREFUSED)'],
    ['[agy-lab] WSL NAT cloud POST <redacted> failed (ECONNREFUSED)'],
  ]);
});

test('WSL NAT rejects unauthenticated and unrelated requests before they reach either Windows service', posixOnly, async context => {
  let reachedWindows = 0;
  const endpoint = await listen(context, (_request, response) => {
    ++reachedWindows;
    response.end();
  });
  const session = await start(context, endpoint, endpoint);
  const native = { method: 'POST', path: HOST_PATH, headers: { Authorization: 'Bearer fixture-native-token' } };
  const cases = [
    [session.cloudEndpoint, session.cloudRequest(GOOGLE_PATH, { headers: { Origin: 'http://example.test' } }), 403],
    [session.cloudEndpoint, session.cloudRequest(GOOGLE_PATH, { headers: { Host: 'example.test' } }), 403],
    [session.cloudEndpoint, session.cloudRequest('/other'), 403],
    [session.cloudEndpoint, session.cloudRequest('http://agy-lab-cloud.invalid' + GOOGLE_PATH), 403],
    [session.cloudEndpoint, session.cloudRequest('http://example.test' + GOOGLE_PATH), 403],
    [session.hostBridgeUrl, { ...native, headers: {} }, 401],
    [session.hostBridgeUrl, { ...native, path: '/unrelated/Operation' }, 403],
    [session.hostBridgeUrl, { ...native, headers: { ...native.headers, Origin: 'http://example.test' } }, 403],
  ];
  for (const [url, request, status] of cases) {
    assert.equal((await fetchBody(url, request)).status, status, request.path);
  }
  assert.ok(await connectStatus(session.cloudEndpoint) >= 400);
  assert.equal(reachedWindows, 0);
});

test('WSL NAT forwards uploads at the size limit and rejects larger uploads before Windows', posixOnly, async context => {
  const maxRequestBody = 48 * 1024;
  const parts = [Buffer.alloc(40 * 1024, 0xa5), Buffer.alloc(8 * 1024, 0x51)];
  const observed = [];
  const endpoint = await listen(context, async (request, response) => {
    const call = { path: request.url };
    observed.push(call);
    call.body = await readBody(request);
    response.writeHead(204).end();
  });
  const session = await start(context, endpoint, undefined, { maxRequestBody });
  const chunked = { 'Transfer-Encoding': 'chunked' };
  const cases = [
    ['fixed',
      { headers: { 'Content-Length': maxRequestBody }, body: parts },
      { headers: { 'Content-Length': maxRequestBody + 1, Expect: '100-continue' } }],
    ['chunked',
      { headers: chunked, body: parts },
      { headers: chunked, body: [...parts, Buffer.from('!')] }],
  ];
  const expected = [];
  for (const [framing, accepted, rejected] of cases) {
    const request = (suffix, options) => fetchBody(session.cloudEndpoint, {
      method: 'POST', path: `${GOOGLE_PATH}?upload=${framing}-${suffix}`, ...options,
    });
    assert.equal((await request('over', rejected)).status, 413, `${framing}: one byte over`);
    assert.equal((await request('at', accepted)).status, 204, `${framing}: exactly at the limit`);
    expected.push({ path: `${GOOGLE_PATH}?upload=${framing}-at`, body: Buffer.concat(parts) });
  }
  assert.deepEqual(observed, expected);
});

test('WSL NAT lets Cloud Code route large Google uploads and enforce the external limit', posixOnly, async context => {
  const limit = 48 * 1024;
  const upload = (model, length) => Buffer.from(JSON.stringify({
    model, request: { contents: [{ parts: [{ inlineData: { data: 'a'.repeat(length) } }] }] },
  }));
  const googleBody = upload('gemini-native', limit + 16000);
  const externalBody = upload('agy-ext-fixture', limit + 16000);
  const googleUploads = [];
  const externalUploads = [];
  const upstream = await listen(context, async (request, response) => {
    googleUploads.push(await readBody(request));
    response.writeHead(204).end();
  });
  const cloud = await startCloudProxy({
    upstream, allowLoopback: true, maxRequestBody: limit, maxInMemoryRequestBody: 2048,
    external: {
      matches: model => model === 'agy-ext-fixture',
      handle: async (value, response) => { externalUploads.push(value); response.writeHead(204).end(); },
    },
  });
  context.after(() => cloud.close());
  const session = await start(context, cloud.url, undefined, { maxRequestBody: limit });
  for (const fixed of [true, false]) {
    const post = body => fetchBody(session.cloudEndpoint, {
      method: 'POST', path: MODEL_PATH, body: [body.subarray(0, 32 * 1024), body.subarray(32 * 1024)],
      headers: { 'Content-Type': 'application/json', ...(fixed && { 'Content-Length': String(body.length) }) },
    });
    assert.equal((await post(googleBody)).status, 204);
    const oversized = await post(externalBody);
    assert.equal(oversized.status, 413);
    assert.equal(JSON.parse(oversized.body).error.message, 'Request body exceeds the proxy limit');
    assert.equal((await post(upload('agy-ext-fixture', 12))).status, 204);
  }
  const early = http.request(session.cloudEndpoint, {
    agent: false, method: 'POST', path: MODEL_PATH,
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(externalBody.length) },
  });
  early.setTimeout(3000, () => early.destroy(new Error('WSL peer did not relay the early 413')));
  const rejected = once(early, 'response');
  const prefix = externalBody.subarray(0, 1024);
  early.write(prefix);
  const [earlyResponse] = await rejected;
  assert.equal(earlyResponse.statusCode, 413);
  assert.equal(JSON.parse(await readBody(earlyResponse)).error.message, 'Request body exceeds the proxy limit');
  assert.equal(early.writableFinished, false);
  early.destroy();
  assert.deepEqual(googleUploads, [googleBody, googleBody]);
  assert.deepEqual(externalUploads.map(value => value.model), ['agy-ext-fixture', 'agy-ext-fixture']);
});

test('WSL NAT cancels an incomplete generation upload while preserving independent calls', posixOnly, async context => {
  const asked = Promise.withResolvers();
  const endpoint = await listen(context, (request, response) => {
    if (request.url !== MODEL_PATH) {
      response.end('other request');
      return;
    }
    const closed = new Promise(resolve => request.once('close', resolve));
    request.on('error', () => {});
    request.once('data', chunk => asked.resolve({ closed, prefix: chunk, request }));
  });
  const session = await start(context, endpoint);
  const client = http.request(session.cloudEndpoint, {
    agent: false, method: 'POST', path: MODEL_PATH,
    headers: { 'Content-Length': '4096' },
  });
  const failure = assert.rejects(once(client, 'response'));
  const prefix = Buffer.from('incomplete');
  client.write(prefix);
  const incoming = await asked.promise;
  assert.deepEqual(incoming.prefix, prefix);
  assert.equal((await fetchBody(session.cloudEndpoint, { path: GOOGLE_PATH })).body.toString(), 'other request');
  client.destroy();
  await Promise.all([failure, incoming.closed]);
  assert.equal(incoming.request.complete, false);
});

test('WSL NAT stops generation uploads while relaying an early response', posixOnly, async context => {
  const uploaded = [];
  const reply = Promise.withResolvers();
  const endpoint = await listen(context, (request, response) => {
    request.on('error', () => {});
    request.once('data', chunk => {
      uploaded.push(chunk);
      response.writeHead(413, { Connection: 'close' });
      response.write('Size limit. ');
      reply.resolve(response);
      request.on('data', part => uploaded.push(part));
    });
  });
  const cloud = await startCloudProxy({ upstream: endpoint, allowLoopback: true });
  context.after(() => cloud.close());
  const session = await start(context, cloud.url);
  const client = http.request(session.cloudEndpoint, {
    agent: false, method: 'POST', path: MODEL_PATH,
    headers: { 'Content-Length': '4096' },
  });
  context.after(() => client.destroy());
  const responseReady = once(client, 'response');
  const prefix = Buffer.from('initial upload');
  client.write(prefix);
  const [response] = await responseReady;
  const [first] = await once(response, 'data');
  assert.equal(response.statusCode, 413);
  client.end(Buffer.alloc(4096 - prefix.length, 0x61));
  const reject = await reply.promise;
  // Let pending writes reach the proxy before finishing the error response.
  await new Promise(resolve => setTimeout(resolve, 150));
  reject.end('Request rejected.');
  assert.equal(first.toString() + await readBody(response), 'Size limit. Request rejected.');
  assert.deepEqual(Buffer.concat(uploaded), prefix);
});

test('WSL NAT releases pending upstream requests on client cancellation and session close', posixOnly, async context => {
  const cancelled = Promise.withResolvers();
  const stopping = Promise.withResolvers();
  const seen = new Map([
    ['/v1internal:cancel', cancelled],
    ['/v1internal:stop', stopping],
  ]);
  const endpoint = await listen(context, (request, response) => {
    const waiting = seen.get(request.url);
    if (waiting) waiting.resolve({ closed: once(response, 'close'), response });
    else response.end('new session');
  });
  const session = await start(context, endpoint);
  let disconnects = 0;
  session.onDisconnect(() => { disconnects++; });
  context.after(() => assert.equal(disconnects, 0));
  const cancel = openRequest(session.cloudEndpoint, session.cloudRequest('/v1internal:cancel'));
  const cancelClient = assert.rejects(cancel.response);
  const cancelledUpstream = await cancelled.promise;
  cancel.request.destroy();
  await Promise.all([cancelClient, cancelledUpstream.closed]);
  assert.equal(cancelledUpstream.response.writableFinished, false);

  const stop = openRequest(session.cloudEndpoint, session.cloudRequest('/v1internal:stop'));
  const stopClient = stop.response.then(response => response.statusCode, () => 0);
  const stoppedUpstream = await stopping.promise;
  await session.close();
  const [status] = await Promise.all([stopClient, stoppedUpstream.closed]);
  assert.ok(status === 0 || status >= 400);
  assert.equal(stoppedUpstream.response.writableFinished, false);

  const restarted = await start(context, endpoint);
  const response = await fetchBody(restarted.cloudEndpoint, restarted.cloudRequest(GOOGLE_PATH));
  assert.equal(response.status, 200);
  assert.equal(response.body.toString(), 'new session');
});

test('an unexpected WSL helper exit notifies the session and closes its pending request', posixOnly, async context => {
  const upstream = Promise.withResolvers();
  const endpoint = await listen(context, (_request, response) => {
    upstream.resolve({ response, closed: once(response, 'close') });
  });
  const session = await start(context, endpoint);
  const disconnected = Promise.withResolvers();
  let disconnects = 0;
  session.onDisconnect(() => {
    disconnects++;
    disconnected.resolve();
  });

  const call = openRequest(session.cloudEndpoint, session.cloudRequest(MODEL_PATH));
  const failedClient = assert.rejects(call.response);
  const pending = await upstream.promise;
  assert.ok(Number.isSafeInteger(session.peerPid) && session.peerPid > 0 && session.peerPid !== process.pid);
  process.kill(session.peerPid, 'SIGKILL');
  await Promise.all([disconnected.promise, pending.closed, failedClient]);
  assert.equal(disconnects, 1);
  assert.equal(pending.response.writableFinished, false);
});
