'use strict';

const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Duplex } = require('node:stream');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { promisify } = require('node:util');
const { brotliCompressSync, gzipSync } = require('node:zlib');
const { startCloudProxy } = require('../lab/cloud-proxy.cjs');
const { createProxyRequestPool, proxyFetch } = require('../lab/proxy-transport.cjs');
const { createTunnelAgent } = require('../lab/proxy-tunnel.cjs');
const { postStream } = require('../lab/provider-transport.cjs');

const LOOPBACK = '127.0.0.1';
const TIME_LIMIT = { timeout: 5000 };
const fetchFailsWith = code => error => error instanceof TypeError && error.cause?.code === code;

async function listening(t, server) {
  const sockets = new Set();
  const track = socket => {
    sockets.add(socket);
    socket.on('error', () => {}).once('close', () => sockets.delete(socket));
  };
  server.on('connection', track);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  server.listen(0, LOOPBACK);
  await once(server, 'listening');
  const { port } = server.address();
  return { port, authority: `${LOOPBACK}:${port}`, url: `http://${LOOPBACK}:${port}` };
}

function useRoutes(t, resolver, tlsOptions) {
  const pool = createProxyRequestPool({ resolveProxy: resolver, allowLoopback: true, tlsOptions });
  t.after(() => pool.destroy());
  return { resolver, allowLoopback: true, pool };
}

function useProxy(t, url, type = 'http', tlsOptions) {
  return useRoutes(t, () => ({ type, url }), tlsOptions);
}

async function bodyText(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function rawEntries(headers, name) {
  const pairs = [];
  for (let i = 0; i < headers.length; i += 2) {
    if (headers[i].toLowerCase() === name) pairs.push([headers[i], headers[i + 1]]);
  }
  return pairs;
}

async function forwardingProxy(t, origin) {
  const seen = [];
  const server = http.createServer((request, response) => {
    seen.push({ method: request.method, url: request.url, headers: request.rawHeaders });
    if (!request.url.startsWith(`${origin.url}/`)) {
      response.writeHead(400).end();
      return;
    }
    const target = new URL(request.url);
    const upstream = http.request(origin.url, {
      method: request.method, path: target.pathname + target.search, headers: request.rawHeaders, agent: false,
    }, incoming => {
      response.writeHead(incoming.statusCode, incoming.statusMessage, incoming.rawHeaders);
      incoming.on('error', () => response.destroy()).pipe(response);
    });
    upstream.on('error', () => response.destroy());
    response.once('close', () => { if (!response.writableFinished) upstream.destroy(); });
    request.pipe(upstream);
  });
  return { ...await listening(t, server), seen };
}

function requestOnce(url, options, body) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { ...options, agent: false }, resolve);
    request.once('error', reject);
    request.end(body);
  });
}

test('the Cloud relay sends an absolute-form POST with intact raw headers and streams its response', TIME_LIMIT, async t => {
  const requestBytes = Buffer.from(' { "sample" : 1 }\n');
  const finishStream = Promise.withResolvers();
  const received = Promise.withResolvers();
  const origin = await listening(t, http.createServer(async (request, response) => {
    received.resolve({ path: request.url, body: await bodyText(request) });
    response.writeHead(200, 'Fixture stream', ['Content-Type', 'text/event-stream', 'X-Record', 'one', 'x-record', 'two']);
    response.write('data: first\n\n');
    await finishStream.promise;
    response.end('data: second\n\n');
  }));
  const proxy = await forwardingProxy(t, origin);
  const cloud = await startCloudProxy({ upstream: origin.url, allowLoopback: true, resolveProxy: () => ({ type: 'http', url: proxy.url }) });
  t.after(async () => { finishStream.resolve(); await cloud.close(); });

  const route = '/v1internal:streamGenerateContent?alt=sse';
  const response = await requestOnce(cloud.url + route, {
    method: 'POST',
    headers: ['Host', new URL(cloud.url).host, 'X-Sample', 'first', 'x-sample', 'second', 'Content-Type', 'application/json', 'Content-Length', String(requestBytes.length)],
  }, requestBytes);
  assert.equal(response.statusMessage, 'Fixture stream');
  assert.deepEqual(rawEntries(response.rawHeaders, 'x-record'), [['X-Record', 'one'], ['x-record', 'two']]);
  const reader = response[Symbol.asyncIterator]();
  const first = await reader.next();
  assert.equal(first.value.toString(), 'data: first\n\n');
  finishStream.resolve();
  const rest = [];
  for await (const chunk of reader) rest.push(chunk);
  assert.equal(Buffer.concat(rest).toString(), 'data: second\n\n');
  assert.deepEqual(await received.promise, { path: route, body: requestBytes.toString() });
  assert.deepEqual(proxy.seen.map(item => [item.method, item.url]), [['POST', origin.url + route]]);
  assert.deepEqual(rawEntries(proxy.seen[0].headers, 'x-sample'), [['X-Sample', 'first'], ['x-sample', 'second']]);
  assert.deepEqual(rawEntries(proxy.seen[0].headers, 'host'), [['Host', origin.authority]]);
});

function createTestCertificate(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const config = path.join(dir, 'certificate.cnf');
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  fs.writeFileSync(config, '[req]\ndistinguished_name=dn\n[dn]\n[fixture]\nsubjectAltName=IP:127.0.0.1\n');
  const result = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=loopback fixture',
    '-config', config, '-extensions', 'fixture', '-keyout', keyFile, '-out', certFile,
  ], { encoding: 'utf8', timeout: 3000 });
  if (result.error?.code === 'ENOENT') {
    t.skip('openssl is unavailable for the ephemeral HTTPS fixture');
    return undefined;
  }
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
}

function bridge(client, target, ready) {
  const upstream = net.connect(target.port, LOOPBACK);
  client.once('close', () => upstream.destroy());
  upstream.once('error', () => client.destroy());
  upstream.once('connect', () => {
    ready();
    client.pipe(upstream).pipe(client);
  });
}

async function connectingProxy(t, origin, credentials) {
  const authorities = [];
  const server = credentials ? https.createServer(credentials) : http.createServer();
  server.on('connect', (request, client) => {
    authorities.push(request.url);
    // Never dial a name supplied by the CONNECT request; both known names use the local fixture.
    if (![origin.authority, `localhost:${origin.port}`].includes(request.url)) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    bridge(client, origin, () => client.write('HTTP/1.1 200 Connection Established\r\n\r\n'));
  });
  return { ...await listening(t, server), authorities };
}

test('HTTP and HTTPS CONNECT carry HTTPS requests, with tunnel reuse and TLS verification', TIME_LIMIT, async t => {
  const credentials = createTestCertificate(t);
  if (!credentials) return;
  const origin = await listening(t, https.createServer(credentials, (_req, res) => res.end('secure fixture')));
  const url = `https://${origin.authority}/generated`;
  for (const type of ['http', 'https']) {
    await t.test(type, TIME_LIMIT, async t => {
      const proxy = await connectingProxy(t, origin, type === 'https' ? credentials : undefined);
      const proxyUrl = `${type}://${proxy.authority}`;
      const trusted = useProxy(t, proxyUrl, type, { ca: credentials.cert });
      const untrusted = useProxy(t, proxyUrl, type);
      for (let i = 0; i < 2; i++) assert.equal(await (await proxyFetch(url, {}, trusted)).text(), 'secure fixture');
      assert.deepEqual(proxy.authorities, [origin.authority]);
      await assert.rejects(proxyFetch(url, {}, untrusted), fetchFailsWith('DEPTH_ZERO_SELF_SIGNED_CERT'));
      if (type === 'https') assert.deepEqual(proxy.authorities, [origin.authority]);
      await assert.rejects(proxyFetch(`https://localhost:${origin.port}/generated`, {}, trusted),
        fetchFailsWith('ERR_TLS_CERT_ALTNAME_INVALID'));
    });
  }
});

// Run the failing handshake in its own process: an unhandled socket error must
// crash the child, rather than being hidden by a test-only uncaughtException handler.
const tlsDisconnectScript = String.raw`
  const assert = require('node:assert/strict');
  const http = require('node:http');
  const net = require('node:net');
  const { once } = require('node:events');
  const { setImmediate: nextTurn } = require('node:timers/promises');
  const { createProxyRequestPool, proxyFetch } = require(process.argv[1]);
  const type = process.argv[2];
  const mode = process.argv[3];

  async function main() {
    const controller = new AbortController();
    const sockets = new Set();
    function disconnect(socket) {
      if (mode.endsWith('rst')) socket.resetAndDestroy();
      else socket.end();
    }
    const server = type === 'https' ? net.createServer(socket => {
      if (mode === 'fin') socket.end();
      else setTimeout(() => disconnect(socket), 20);
    }) : http.createServer();
    if (type === 'http') server.on('connect', (_request, socket) => {
      if (mode === 'fin') {
        socket.end('HTTP/1.1 200 Connection Established\r\n\r\n');
        return;
      }
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (mode.startsWith('abort-')) {
        // Observe the TLS ClientHello so cancellation happens during origin TLS.
        socket.once('data', () => {
          controller.abort();
          disconnect(socket);
        });
      } else {
        setTimeout(() => disconnect(socket), 20);
      }
    });
    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('error', () => {}).once('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const resolver = () => ({ type, url: type + '://127.0.0.1:' + server.address().port });
    const pool = createProxyRequestPool({ resolveProxy: resolver, allowLoopback: true });
    try {
      await assert.rejects(proxyFetch('https://origin.invalid/never', {
        signal: controller.signal,
      }, { pool, resolver }), mode.startsWith('abort-') ? { name: 'AbortError' } : error => (
        error instanceof TypeError && error.cause?.code === 'ECONNRESET'
      ));
      // Allow trailing TLSSocket.onConnectEnd errors to be dispatched too.
      await nextTurn();
      await nextTurn();
    } finally {
      pool.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    }
    console.log('handled ' + type + ' ' + mode);
  }
  main().catch(error => { console.error(error); process.exitCode = 1; });
`;

for (const type of ['http', 'https']) {
  test(`${type} proxy handshake disconnects reject without an unhandled TLS error`, TIME_LIMIT, async t => {
    const modes = type === 'http'
      ? ['fin', 'delayed-fin', 'rst', 'abort-fin', 'abort-rst']
      : ['fin', 'delayed-fin', 'rst'];
    for (const mode of modes) {
      await t.test(mode, TIME_LIMIT, async () => {
        const { stdout, stderr } = await promisify(execFile)(process.execPath, [
          '-e', tlsDisconnectScript, require.resolve('../lab/proxy-transport.cjs'), type, mode,
        ], { timeout: 3000 });
        assert.equal(stdout.trim(), `handled ${type} ${mode}`);
        assert.equal(stderr, '');
      });
    }
  });
}

test('timeout and agent destruction tear down an in-progress TLS handshake safely', TIME_LIMIT, async t => {
  for (const mode of ['timeout', 'destroy']) {
    await t.test(mode, TIME_LIMIT, async t => {
      const pending = Promise.withResolvers();
      const closed = Promise.withResolvers();
      const server = http.createServer();
      server.once('connect', (_request, socket) => {
        socket.once('close', closed.resolve);
        socket.once('end', () => socket.end());
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        socket.once('data', pending.resolve);
      });
      const proxy = await listening(t, server);
      const agent = createTunnelAgent({ type: 'http', host: LOOPBACK, port: proxy.port }, 'https:', {
        timeoutMs: mode === 'timeout' ? 100 : 1000,
      });
      t.after(() => agent.destroy());
      const failed = assert.rejects(new Promise((resolve, reject) => {
        const request = https.request('https://origin.invalid/never', { agent }, resolve);
        request.once('error', reject);
        request.end();
      }), { code: mode === 'timeout' ? 'ETIMEDOUT' : 'ECONNABORTED' });
      await Promise.race([pending.promise, failed]);
      if (mode === 'destroy') agent.destroy();
      await Promise.all([failed, closed.promise]);
      await nextTurn();
    });
  }
});

test('successful TLS tunnel handoff releases temporary error listeners before reuse', TIME_LIMIT, async t => {
  const credentials = createTestCertificate(t);
  if (!credentials) return;
  const origin = await listening(t, https.createServer(credentials, (_req, res) => res.end('secure fixture')));
  for (const type of ['http', 'https']) {
    await t.test(type, TIME_LIMIT, async t => {
      const proxy = await connectingProxy(t, origin, type === 'https' ? credentials : undefined);
      const agent = createTunnelAgent({ type, host: LOOPBACK, port: proxy.port }, 'https:', {
        tlsOptions: { ca: credentials.cert },
      });
      t.after(() => agent.destroy());
      const used = [];
      for (let i = 0; i < 2; i++) {
        const response = await new Promise((resolve, reject) => {
          const request = https.request(`https://${origin.authority}/fixture`, { agent }, resolve);
          request.once('socket', socket => used.push(socket));
          request.once('error', reject);
          request.end();
        });
        assert.equal(await bodyText(response), 'secure fixture');
        await nextTurn();
        const socket = used.at(-1);
        assert.equal(socket.listenerCount('error'), 1, 'only the Agent idle-socket error listener remains');
        assert.equal(
          socket.listeners('newListener').some(fn => fn.name === 'onNewListener'),
          false,
          'no handoff hook remains',
        );
        assert.ok(Object.values(agent.freeSockets).some(sockets => sockets.includes(socket)));
      }
      assert.equal(used[0], used[1]);
      assert.deepEqual(proxy.authorities, [origin.authority]);
    });
  }
});

test('a deferred socket owner takes over error handling without a gap or leftover guard', TIME_LIMIT, async t => {
  const proxy = await listening(t, net.createServer(socket => socket.resume()));
  const agent = createTunnelAgent({ type: 'http', host: LOOPBACK, port: proxy.port }, 'http:', { forward: true });
  t.after(() => agent.destroy());
  const socket = await new Promise((resolve, reject) => {
    agent.createConnection({ hostname: 'origin.invalid', port: 80 }, (error, socket) => {
      if (error) { reject(error); return; }
      t.after(() => socket.destroy());
      try {
        assert.equal(socket.listenerCount('error'), 1, 'guard covers the synchronous handoff');
      } catch (error) { reject(error); return; }
      process.nextTick(() => {
        try {
          assert.equal(socket.listenerCount('error'), 1, 'guard stays until the deferred owner attaches');
          socket.on('error', reject);
          resolve(socket);
        } catch (error) { reject(error); }
      });
    });
  });
  await nextTurn();
  assert.equal(socket.listenerCount('error'), 1, 'only the deferred owner remains');
  assert.equal(socket.listenerCount('newListener'), 0, 'the handoff hook is released too');
});

function onSocketBytes(socket, size, receive) {
  function onReadable() {
    const buffer = socket.read(size);
    if (!buffer) return;
    socket.off('readable', onReadable);
    receive(buffer);
  }
  socket.on('readable', onReadable);
  onReadable();
}

async function socksFixture(t, origin, requestSize = 10) {
  const exchanges = [];
  const server = net.createServer(client => {
    onSocketBytes(client, 3, greeting => {
      exchanges.push(greeting);
      client.write(Buffer.from([5, 0]));
      onSocketBytes(client, requestSize, request => {
        exchanges.push(request);
        bridge(client, origin, () => {
          client.write(Buffer.from([5, 0, 0, 3, 2, 0x61, 0x62]));
          setImmediate(() => client.write(Buffer.from([0, 80])));
        });
      });
    });
  });
  return { ...await listening(t, server), exchanges };
}

test('CONNECT success followed by FIN preserves the origin TLS error without trying another route', TIME_LIMIT, async t => {
  const server = http.createServer();
  server.on('connect', (_request, socket) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    onSocketBytes(socket, 1, () => socket.end());
  });
  const first = await listening(t, server);
  let alternateHits = 0;
  const alternate = await listening(t, net.createServer(socket => { alternateHits++; socket.end(); }));
  const options = useRoutes(t, () => [first, alternate].map(({ url }) => ({ type: 'http', url })));
  await assert.rejects(proxyFetch(`https://${first.authority}/never`, {}, options), error => (
    fetchFailsWith('ECONNRESET')(error) &&
    error.cause.message === 'Client network socket disconnected before secure TLS connection was established'
  ));
  await nextTurn();
  assert.equal(alternateHits, 0);
});

test('CONNECT 200 followed immediately by FIN fails without waiting for the tunnel timeout', { timeout: 2000 }, async t => {
  const server = http.createServer();
  server.on('connect', (_request, socket) => socket.end('HTTP/1.1 200 Connection Established\r\n\r\n'));
  const proxy = await listening(t, server);
  const options = useProxy(t, proxy.url);
  await assert.rejects(proxyFetch(`https://${proxy.authority}/never`, {}, options), fetchFailsWith('ECONNRESET'));
});

test('SOCKS5 success followed by FIN fails the origin TLS handshake', TIME_LIMIT, async t => {
  const proxy = await listening(t, net.createServer(socket => {
    onSocketBytes(socket, 3, () => {
      socket.write(Buffer.from([5, 0]));
      onSocketBytes(socket, 10, () => socket.end(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80])));
    });
  }));
  const options = useProxy(t, `socks5://${proxy.authority}`, 'socks5');
  await assert.rejects(proxyFetch(`https://${proxy.authority}/never`, {}, options), fetchFailsWith('ECONNRESET'));
  await nextTurn();
});

test('HTTPS proxy TLS FIN returns ECONNRESET or falls back to the next proxy', TIME_LIMIT, async t => {
  let secureProxyHits = 0;
  const first = await listening(t, net.createServer(socket => {
    onSocketBytes(socket, 1, () => { secureProxyHits++; socket.end(); });
  }));
  const origin = await listening(t, http.createServer((_request, response) => response.end('fallback fixture')));
  const alternate = await forwardingProxy(t, origin);
  const secureRoute = { type: 'https', url: `https://${first.authority}` };
  const onlySecure = useRoutes(t, () => secureRoute);
  await assert.rejects(proxyFetch(`${origin.url}/never`, {}, onlySecure), fetchFailsWith('ECONNRESET'));
  await nextTurn();

  const options = useRoutes(t, () => [secureRoute, { type: 'http', url: alternate.url }]);
  const url = `${origin.url}/fallback`;
  assert.equal(await (await proxyFetch(url, {}, options)).text(), 'fallback fixture');
  await nextTurn();
  assert.equal(secureProxyHits, 2);
  assert.deepEqual(alternate.seen.map(request => request.url), [url]);
});

test('SOCKS5 uses unauthenticated negotiation and consumes the complete bound address', TIME_LIMIT, async t => {
  const origin = await listening(t, http.createServer((request, response) => response.end(request.url)));
  const proxy = await socksFixture(t, origin);
  const options = useProxy(t, `socks5://${proxy.authority}`, 'socks5');
  assert.equal(await (await proxyFetch(`${origin.url}/through-socks`, {}, options)).text(), '/through-socks');
  assert.deepEqual(proxy.exchanges, [
    Buffer.from([5, 1, 0]), Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, origin.port >> 8, origin.port & 255]),
  ]);
});

test('Cloud sends a domain through SOCKS5 instead of resolving it locally', TIME_LIMIT, async t => {
  const origin = await listening(t, http.createServer((request, response) => {
    response.setHeader('X-Observed', request.headers['x-observed']);
    response.end(request.url);
  }));
  const host = Buffer.from('cloud.invalid');
  const proxy = await socksFixture(t, origin, 7 + host.length);
  const cloud = await startCloudProxy({ upstream: `http://${host}:${origin.port}`,
    resolveProxy: () => ({ type: 'socks5', url: `socks5://${proxy.authority}` }) });
  t.after(() => cloud.close());
  const response = await requestOnce(`${cloud.url}/v1internal:streamGenerateContent`, { headers: { 'X-Observed': 'sample' } });
  assert.equal(response.headers['x-observed'], 'sample');
  assert.equal(await bodyText(response), '/v1internal:streamGenerateContent');
  assert.deepEqual(proxy.exchanges[1], Buffer.concat([
    Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([origin.port >> 8, origin.port & 255]),
  ]));
});

test('proxied Fetch decodes stacked encodings and a forbidden redirect never replays a POST', TIME_LIMIT, async t => {
  const received = [];
  const origin = await listening(t, http.createServer(async (request, response) => {
    received.push([request.method, request.url, request.headers['content-type'], await bodyText(request)]);
    if (request.url === '/redirect') {
      response.writeHead(303, { Location: '/not-followed' }).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip, br' });
    response.end(brotliCompressSync(gzipSync(JSON.stringify({ generated: true }))));
  }));
  const proxy = await forwardingProxy(t, origin);
  const options = useProxy(t, proxy.url);
  const response = await proxyFetch(`${origin.url}/generate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"fixture":1}', redirect: 'error',
  }, options);
  assert.deepEqual(await response.json(), { generated: true });
  const failures = [];
  await assert.rejects(postStream(`${origin.url}/redirect`, { method: 'POST', body: 'fixture', redirect: 'error' }, {
    fetch: (url, init) => proxyFetch(url, init, options), delay: 0, onTransportFailure: failure => failures.push(failure),
  }), error => fetchFailsWith('ERR_UNEXPECTED_REDIRECT')(error) && error.httpStatus === 303);
  assert.deepEqual(received, [['POST', '/generate', 'application/json', '{"fixture":1}'],
    ['POST', '/redirect', 'text/plain;charset=UTF-8', 'fixture']]);
  assert.equal(proxy.seen.length, 2);
  assert.deepEqual(failures.map(({ elapsedMs, ...details }) => details), [{ stage: 'http_response', httpStatus: 303 }]);
});

test('canceling Fetch closes a pending CONNECT before it sends the origin request', TIME_LIMIT, async t => {
  const pending = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const server = http.createServer();
  server.once('connect', (request, socket) => {
    pending.resolve(request.url);
    socket.once('end', () => { socket.end(); closed.resolve(); }).resume();
  });
  const proxy = await listening(t, server);
  const options = useProxy(t, proxy.url);
  const controller = new AbortController();
  const result = assert.rejects(proxyFetch(`https://${proxy.authority}/never`, { signal: controller.signal }, options), { name: 'AbortError' });
  assert.equal(await Promise.race([pending.promise, result]), proxy.authority);
  controller.abort();
  await Promise.all([closed.promise, result]);
});

test('canceling Fetch during origin TLS wins over a later FIN', TIME_LIMIT, async t => {
  const hello = Promise.withResolvers();
  const server = http.createServer();
  server.once('connect', (_request, socket) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    onSocketBytes(socket, 1, ([recordType]) => hello.resolve({ socket, recordType }));
  });
  const proxy = await listening(t, server);
  const options = useProxy(t, proxy.url);
  const controller = new AbortController();
  const result = assert.rejects(proxyFetch(`https://${proxy.authority}/never`, { signal: controller.signal }, options),
    { name: 'AbortError' });
  const { socket, recordType } = await Promise.race([hello.promise, result]);
  assert.equal(recordType, 22); // TLS handshake record
  controller.abort();
  socket.end();
  await result;
  await nextTurn();
});

test('network failures keep their cause and provider retries use the same proxied POST', TIME_LIMIT, async t => {
  const retryBodies = [];
  const server = http.createServer(async (request, response) => {
    if (!request.url.startsWith('http://')) {
      response.writeHead(400).end();
      return;
    }
    const body = await bodyText(request);
    if (new URL(request.url).pathname === '/retry') retryBodies.push(body);
    if (retryBodies.length < 2) request.socket.destroy();
    else response.end('recovered');
  });
  const proxy = await listening(t, server);
  const options = useProxy(t, proxy.url);
  await assert.rejects(proxyFetch(`${proxy.url}/broken`, {}, options), fetchFailsWith('ECONNRESET'));
  const failures = [];
  const response = await postStream(`${proxy.url}/retry`, { method: 'POST', body: 'same prompt' }, {
    fetch: (url, init) => proxyFetch(url, init, options), delay: 0, onTransportFailure: failure => failures.push(failure),
  });
  assert.equal(await response.text(), 'recovered');
  assert.deepEqual(retryBodies, ['same prompt', 'same prompt']);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].code, 'ECONNRESET');
  assert.equal(failures[0].retry, 'before_response');
});

test('the default loopback bypass skips resolution, but configured resolution fails closed', TIME_LIMIT, async t => {
  let hits = 0;
  const origin = await listening(t, http.createServer((_req, response) => { hits++; response.end('direct'); }));
  let resolutions = 0;
  const failure = new Error('proxy resolver fixture failure');
  const throwing = () => { resolutions++; throw failure; };
  assert.equal(await (await proxyFetch(origin.url, {}, { resolver: throwing })).text(), 'direct');
  assert.equal(resolutions, 0);
  await assert.rejects(proxyFetch(origin.url, {}, { resolver: throwing, allowLoopback: true }), error => (
    error instanceof TypeError && error.cause === failure
  ));
  await assert.rejects(proxyFetch(origin.url, {}, { resolver: () => undefined, allowLoopback: true }),
    error => error instanceof TypeError && error.cause?.message === '无法确定代理线路。');
  assert.equal(hits, 1);
});


test('both transports abandon a pending resolver promptly, even when it rejects late', TIME_LIMIT, async () => {
  for (const kind of ['fetch', 'request']) {
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const resolver = (_url, { signal }) => { started.resolve(signal); return pending.promise; };
    const pool = createProxyRequestPool({ resolveProxy: resolver });
    try {
      const url = 'https://resolver.invalid/never';
      const request = kind === 'fetch' ? proxyFetch(url, options, { resolver }) : pool.request(url, options);
      const canceled = assert.rejects(request, { name: 'AbortError' });
      assert.equal(await started.promise, options.signal);
      controller.abort();
      await canceled;
      pending.reject(new Error('late resolver rejection'));
      await nextTurn();
    } finally {
      pool.destroy();
    }
  }
});

test('both transports try the next proxy only before assigning a socket to the request', TIME_LIMIT, async t => {
  const requests = [];
  const origin = await listening(t, http.createServer(async (request, response) => {
    requests.push([request.url, await bodyText(request)]);
    response.end('fixture');
  }));
  const fallback = await forwardingProxy(t, origin);
  const failingHandshakes = [];
  const refused = await listening(t, net.createServer(socket => {
    onSocketBytes(socket, 3, greeting => {
      failingHandshakes.push(greeting);
      socket.end(Buffer.from([5, 255]));
    });
  }));
  const first = { type: 'socks5', url: `socks5://${refused.authority}` };
  const direct = { type: 'direct' };
  const second = { type: 'http', url: fallback.url };
  const options = useRoutes(t, () => [first, direct, second]);
  const fetchResponse = await proxyFetch(`${origin.url}/fetch`, { method: 'POST', body: 'fetch data' }, options);
  assert.equal(await fetchResponse.text(), 'fixture');
  const { pool } = options;
  const rawBody = 'raw data';
  const response = await new Promise((resolve, reject) => {
    pool.request(`${origin.url}/raw`, {
      method: 'POST', headers: { 'Content-Length': Buffer.byteLength(rawBody) },
    }, resolve).then(request => {
      request.once('error', reject);
      request.end(rawBody);
    }, reject);
  });
  assert.equal(await bodyText(response), 'fixture');
  const noDirectFallback = useRoutes(t, () => [first, direct]);
  await assert.rejects(proxyFetch(`${origin.url}/unexpected`, { method: 'POST' }, noDirectFallback), fetchFailsWith('EPROTO'));
  assert.deepEqual(failingHandshakes, Array.from({ length: 3 }, () => Buffer.from([5, 1, 0])));
  assert.deepEqual(requests, [['/fetch', 'fetch data'], ['/raw', 'raw data']]);
  assert.deepEqual(fallback.seen.map(({ url }) => url), [`${origin.url}/fetch`, `${origin.url}/raw`]);
});

test('Fetch retains a same-tick socket error without trying another route', TIME_LIMIT, async t => {
  const reset = Object.assign(new Error('fixture reset after socket assignment'), { code: 'ECONNRESET' });
  const agent = new http.Agent();
  agent.createConnection = (_options, assign) => {
    const socket = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
    // Agent queues socket assignment before the reset; both run before the promise continuation.
    assign(null, socket);
    process.nextTick(() => socket.destroy(reset));
  };
  t.after(() => agent.destroy());
  const attempts = [];
  let assigned = false;
  const pool = {
    open(target, route, options, callback) {
      attempts.push(route.url);
      const request = http.request(target, { ...options, agent }, callback);
      request.once('socket', () => { assigned = true; });
      return request;
    },
  };
  const routes = [
    { type: 'http', url: 'http://first.invalid:8080' },
    { type: 'http', url: 'http://alternate.invalid:8080' },
  ];
  await assert.rejects(proxyFetch('http://origin.invalid/', { method: 'POST', body: 'fixture' }, {
    pool, resolver: () => routes,
  }), error => error instanceof TypeError && error.cause === reset);
  assert.equal(assigned, true);
  assert.deepEqual(attempts, [routes[0].url]);
  await nextTurn();
});

test('an absolute-form POST that reaches its first proxy is not sent through another route', TIME_LIMIT, async t => {
  const sent = [];
  const failed = await listening(t, http.createServer(async (request, response) => {
    sent.push(await bodyText(request));
    response.destroy();
  }));
  let alternateHits = 0;
  const alternate = await listening(t, http.createServer((_request, response) => {
    alternateHits++;
    response.end('unexpected replay');
  }));
  const options = useRoutes(t, () => [failed, alternate].map(({ url }) => ({ type: 'http', url })));
  await assert.rejects(proxyFetch('http://origin.invalid/generate', { method: 'POST', body: 'one submission' }, options),
    fetchFailsWith('ECONNRESET'));
  assert.deepEqual(sent, ['one submission']);
  assert.equal(alternateHits, 0);
});

test('DIRECT uses its own transport even when Node is configured to proxy local traffic', TIME_LIMIT, async t => {
  let proxyHits = 0;
  const proxy = await listening(t, http.createServer((_request, response) => {
    proxyHits++;
    response.end('unexpected proxy');
  }));
  const origin = await listening(t, http.createServer((_request, response) => response.end('direct fixture')));
  const script = `const { proxyFetch } = require(process.argv[1]);
    proxyFetch(process.argv[2]).then(response => response.text()).then(console.log).catch(error => {
      console.error(error);
      process.exitCode = 1;
    });`;
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', script, require.resolve('../lab/proxy-transport.cjs'), origin.url], {
    env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url }, timeout: 3000,
  });
  assert.equal(stdout.trim(), 'direct fixture');
  assert.equal(proxyHits, 0);
});

test('subscription retries transient proxy tunnel setup disconnects before the origin sees a POST', TIME_LIMIT, async t => {
  const credentials = createTestCertificate(t);
  if (!credentials) return;
  const received = [];
  const origin = await listening(t, https.createServer(credentials, async (request, response) => {
    received.push([request.method, await bodyText(request)]);
    response.end('tunnel recovered');
  }));
  let connects = 0;
  const server = http.createServer();
  server.on('connect', (_request, socket) => {
    connects++;
    if (connects === 1) {
      socket.end();
      return;
    }
    if (connects === 2) {
      socket.end('HTTP/1.1 200 Connection Established\r\n\r\n');
      return;
    }
    bridge(socket, origin, () => socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'));
  });
  const proxy = await listening(t, server);
  const options = useProxy(t, proxy.url, 'http', { ca: credentials.cert });
  const failures = [];
  const response = await postStream(`https://${origin.authority}/responses`, { method: 'POST', body: 'fixture prompt' }, {
    avoidReplay: true, delay: 0,
    fetch: (url, init) => proxyFetch(url, init, options),
    onTransportFailure: failure => failures.push(failure),
  });
  assert.equal(await response.text(), 'tunnel recovered');
  assert.equal(connects, 3);
  assert.deepEqual(received, [['POST', 'fixture prompt']]);
  assert.deepEqual(failures.map(({ elapsedMs, ...fields }) => fields), [
    { stage: 'connect', code: 'ECONNRESET', retry: 'connect' },
    { stage: 'connect', code: 'ECONNRESET', retry: 'connect' },
  ]);
});

test('proxy tunnel refusal fails immediately at connect stage without claiming replay risk', TIME_LIMIT, async t => {
  let connects = 0;
  const server = http.createServer();
  server.on('connect', (_request, socket) => {
    connects++;
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
  });
  const proxy = await listening(t, server);
  const options = useProxy(t, proxy.url);
  for (const avoidReplay of [true, false]) {
    const failures = [];
    await assert.rejects(
      postStream(`https://${proxy.authority}/responses`, { method: 'POST', body: 'fixture' }, {
        avoidReplay, delay: 0,
        fetch: (url, init) => proxyFetch(url, init, options),
        onTransportFailure: failure => failures.push(failure),
      }),
      error => /EPROTO: HTTP proxy refused CONNECT \(status 407\)/.test(error.message)
        && !/服务端可能已收到请求|已自动重试/.test(error.message),
    );
    assert.deepEqual(failures.map(({ elapsedMs, ...fields }) => fields), [{ stage: 'connect', code: 'EPROTO' }]);
  }
  assert.equal(connects, 2);
});

test('subscription retries proxy tunnel establishment timeouts as connect failures', TIME_LIMIT, async t => {
  const { createTunnelAgent } = require('../lab/proxy-tunnel.cjs');
  const pendingSockets = [];
  const server = http.createServer();
  server.on('connect', (_request, socket) => {
    pendingSockets.push(socket);
  });
  t.after(() => { for (const socket of pendingSockets) socket.destroy(); });
  const proxy = await listening(t, server);
  const agent = createTunnelAgent({ type: 'http', host: LOOPBACK, port: proxy.port }, 'https:', { timeoutMs: 40 });
  t.after(() => agent.destroy());
  const pool = {
    open(target, _route, options, callback) {
      return https.request(target, { ...options, agent, tunnelSignal: options.signal }, callback);
    },
  };
  let attempts = 0;
  const failures = [];
  await assert.rejects(
    postStream('https://example.invalid/responses', { method: 'POST', body: 'fixture' }, {
      avoidReplay: true, delay: 0, onPost: () => { attempts++; },
      fetch: (url, init) => proxyFetch(url, init, { pool, resolver: () => ({ type: 'http', url: proxy.url }) }),
      onTransportFailure: failure => failures.push(failure),
    }),
    /ETIMEDOUT: Proxy tunnel establishment timed out\)，已自动重试 5 次/,
  );
  assert.equal(attempts, 6);
  assert.ok(pendingSockets.length >= 1);
  assert.deepEqual(failures.map(({ elapsedMs, ...fields }) => fields), [
    ...Array.from({ length: 5 }, () => ({ stage: 'connect', code: 'ETIMEDOUT', retry: 'connect' })),
    { stage: 'connect', code: 'ETIMEDOUT' },
  ]);
});

test('resetIdleSockets destroys idle keep-alive sockets for direct and tunneled proxy pools without touching in-flight requests', TIME_LIMIT, async t => {
  const slowRelease = Promise.withResolvers();
  const slowArrived = Promise.withResolvers();
  let directConnections = 0;
  let proxyConnections = 0;

  // Direct pool: use a fresh HTTP server with a connection counter.
  const directServer = http.createServer((request, response) => {
    if (request.url === '/slow') {
      slowArrived.resolve();
      void slowRelease.promise.then(() => response.end('slow-ok'));
      return;
    }
    response.end(`ok:${request.url}`);
  });
  directServer.on('connection', () => { directConnections++; });
  const directOriginUrl = await listening(t, directServer);
  const directPool = createProxyRequestPool({ allowLoopback: true, resolveProxy: () => ({ type: 'direct' }) });
  t.after(() => directPool.destroy());

  assert.equal(await (await proxyFetch(`${directOriginUrl.url}/one`, {}, { pool: directPool, allowLoopback: true })).text(), 'ok:/one');
  assert.equal(await (await proxyFetch(`${directOriginUrl.url}/two`, {}, { pool: directPool, allowLoopback: true })).text(), 'ok:/two');
  assert.equal(directConnections, 1, 'direct keep-alive should reuse one socket');

  directPool.resetIdleSockets();
  await nextTurn();
  assert.equal(await (await proxyFetch(`${directOriginUrl.url}/after`, {}, { pool: directPool, allowLoopback: true })).text(), 'ok:/after');
  assert.equal(directConnections, 2, 'resetIdleSockets should drop idle direct socket');

  // In-flight request on the direct pool survives resetIdleSockets().
  const slowPromise = proxyFetch(`${directOriginUrl.url}/slow`, {}, { pool: directPool, allowLoopback: true })
    .then(response => response.text());
  await slowArrived.promise;
  directPool.resetIdleSockets();
  slowRelease.resolve();
  assert.equal(await slowPromise, 'slow-ok');
  directPool.resetIdleSockets();
  await nextTurn();

  // Tunneled HTTP proxy pool: keep-alive sockets live on the proxy connection.
  const proxyOrigin = await listening(t, http.createServer((request, response) => response.end(`proxied:${request.url}`)));
  const httpProxyServer = http.createServer((request, response) => {
    if (!request.url.startsWith('http://')) {
      response.writeHead(400).end();
      return;
    }
    const target = new URL(request.url);
    const upstream = http.request(proxyOrigin.url, {
      method: request.method, path: target.pathname + target.search, headers: request.rawHeaders, agent: false,
    }, incoming => {
      response.writeHead(incoming.statusCode, incoming.statusMessage, incoming.rawHeaders);
      incoming.pipe(response);
    });
    upstream.on('error', () => response.destroy());
    request.pipe(upstream);
  });
  httpProxyServer.on('connection', () => { proxyConnections++; });
  const proxyUrl = await listening(t, httpProxyServer);
  const proxyRoute = () => ({ type: 'http', url: proxyUrl.url });
  const tunneledPool = createProxyRequestPool({
    allowLoopback: true,
    resolveProxy: proxyRoute,
  });
  t.after(() => tunneledPool.destroy());
  const tunneledFetch = url => proxyFetch(url, {}, { pool: tunneledPool, resolver: proxyRoute, allowLoopback: true });

  assert.equal(await (await tunneledFetch(`${proxyOrigin.url}/first`)).text(), 'proxied:/first');
  assert.equal(await (await tunneledFetch(`${proxyOrigin.url}/second`)).text(), 'proxied:/second');
  assert.equal(proxyConnections, 1, 'forward proxy keep-alive should reuse one tunnel agent socket');

  tunneledPool.resetIdleSockets();
  await nextTurn();
  assert.equal(await (await tunneledFetch(`${proxyOrigin.url}/third`)).text(), 'proxied:/third');
  assert.equal(proxyConnections, 2, 'resetIdleSockets should drop idle tunneled proxy socket');
});

test('idle tunnel sockets expire after 30 seconds without cutting off reused in-flight requests', TIME_LIMIT, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slowArrived = Promise.withResolvers();
  const slowRelease = Promise.withResolvers();
  let proxyConnections = 0;
  const origin = await listening(t, http.createServer(async (request, response) => {
    if (request.url === '/slow') {
      slowArrived.resolve();
      await slowRelease.promise;
    }
    response.end(`ok:${request.url}`);
  }));
  const proxyServer = http.createServer((request, response) => {
    if (!request.url.startsWith('http://')) {
      response.writeHead(400).end();
      return;
    }
    const target = new URL(request.url);
    const upstream = http.request(origin.url, {
      method: request.method, path: target.pathname + target.search, headers: request.rawHeaders, agent: false,
    }, incoming => {
      response.writeHead(incoming.statusCode, incoming.statusMessage, incoming.rawHeaders);
      incoming.on('error', () => response.destroy()).pipe(response);
    });
    upstream.on('error', () => response.destroy());
    request.pipe(upstream);
  });
  proxyServer.on('connection', () => { proxyConnections++; });
  const proxyUrl = await listening(t, proxyServer);
  const { pool, resolver, allowLoopback } = useRoutes(t, () => ({ type: 'http', url: proxyUrl.url }));
  const request = path => proxyFetch(`${origin.url}${path}`, {}, { pool, resolver, allowLoopback });
  t.after(slowRelease.resolve);

  assert.equal(await (await request('/first')).text(), 'ok:/first');
  assert.equal(proxyConnections, 1);
  t.mock.timers.tick(29_999);
  assert.equal(await (await request('/reused')).text(), 'ok:/reused');
  assert.equal(proxyConnections, 1, 'idle tunnel is reused before its expiry');

  t.mock.timers.tick(29_999);
  const slow = request('/slow');
  await slowArrived.promise;
  t.mock.timers.tick(30_000);
  slowRelease.resolve();
  assert.equal(await (await slow).text(), 'ok:/slow');
  assert.equal(proxyConnections, 1, 'reusing a tunnel cancels its idle expiry');

  t.mock.timers.tick(30_000);
  await nextTurn();
  assert.equal(await (await request('/fresh')).text(), 'ok:/fresh');
  assert.equal(proxyConnections, 2, 'an expired idle tunnel is replaced on the next request');
});
