'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { Readable } = require('node:stream');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { createGzip, gzipSync, brotliCompressSync, deflateSync } = require('node:zlib');
const { expectProbe, startCloudProxy } = require('../lab/cloud-proxy.cjs');
const { describeUpstreamError } = require('../lab/cloud-error.cjs');
const { proxyFetch } = require('../lab/proxy-transport.cjs');

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(context, handler, external, options) {
  const received = [];
  const upstream = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks) });
    handler(request, response);
  });
  const origin = await listen(upstream);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-proxy-test-'));
  const inventoryFile = path.join(directory, 'inventory.json');
  const proxy = await startCloudProxy({ upstream: origin + '/', inventoryFile, external, ...options });
  context.after(async () => {
    await proxy.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { proxy, received, inventoryFile };
}

test('forwards requests unchanged and streams responses back', async context => {
  const { proxy, received } = await fixture(context, (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'x-upstream': 'yes' });
    response.write('data: one\n\n');
    setTimeout(() => response.end('data: two\n\n'), 20);
  });
  const body = Buffer.from('{"model":"gemini-test","request":{"contents":[{"parts":[{"text":"é"}]}]}}  ');
  const response = await fetch(proxy.url + '/v1internal:streamGenerateContent?alt=sse', {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret-value', 'x-goog-custom': 'kept' },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-upstream'), 'yes');
  assert.equal(await response.text(), 'data: one\n\ndata: two\n\n');
  assert.equal(received.length, 1);
  assert.equal(received[0].url, '/v1internal:streamGenerateContent?alt=sse');
  assert.deepEqual(received[0].body, body);
  assert.equal(received[0].headers.authorization, 'Bearer secret-value');
  assert.equal(received[0].headers['x-goog-custom'], 'kept');
});


test('forwards a generation larger than 64 MiB without changing its body', async context => {
  const handle = context.mock.fn((_value, response) => response.end('external'));
  const external = { matches: model => model === 'agy-ext-fixture', handle };
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), external);
  const pathname = '/v1internal:streamGenerateContent';
  const prefix = Buffer.from('{"request":{"contents":[{"parts":[{"text":"');
  const suffix = Buffer.from('"}]}]},"model":"gemini-test"}');
  const block = Buffer.alloc(1024 * 1024, 'x');
  const blockCount = 65;
  const bodySize = prefix.length + blockCount * block.length + suffix.length;
  const body = Readable.from((function* () {
    yield prefix;
    for (let i = 0; i < blockCount; i++) yield block;
    yield suffix;
  })());
  const response = await fetch(proxy.url + pathname, {
    method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(bodySize) },
    body, duplex: 'half',
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'upstream');
  assert.equal(handle.mock.callCount(), 0);
  assert.equal(received.length, 1);
  assert.equal(received[0].body.length, bodySize);
  const forwarded = received[0].body;
  assert.ok(forwarded.subarray(0, prefix.length).equals(prefix));
  assert.ok(forwarded.subarray(-suffix.length).equals(suffix));
  for (let offset = prefix.length; offset < bodySize - suffix.length; offset += block.length) {
    assert.ok(forwarded.subarray(offset, offset + block.length).equals(block));
  }
  const [row] = proxy.inventory.snapshot();
  assert.deepEqual(row.statuses, { 200: 1 });
  assert.deepEqual(row.models, { 'gemini-test': 1 });
  assert.equal(row.requestShape, undefined);
});

test('rejects oversized buffered experiment uploads from the headers or as chunks arrive', { timeout: 5000 }, async context => {
  const limit = 1024;
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'),
    { matches: () => false, rewriteExperiments: document => document }, { maxRequestBody: limit });
  const endpoint = '/v1internal:listExperiments';
  const fixed = http.request(proxy.url, { method: 'POST', path: endpoint, headers: { 'content-length': String(limit + 1) } });
  const chunked = http.request(proxy.url, { method: 'POST', path: endpoint, headers: { 'transfer-encoding': 'chunked' } });
  context.after(() => { fixed.destroy(); chunked.destroy(); });

  const fixedResponse = once(fixed, 'response');
  fixed.flushHeaders(); // The proxy must return 413 even though the client never sends any body bytes.
  const chunkedResponse = once(chunked, 'response');
  chunked.write(Buffer.alloc(limit));
  chunked.write(Buffer.alloc(1)); // No terminating chunk: the limit is enforced during the upload.

  for (const [response] of await Promise.all([fixedResponse, chunkedResponse])) {
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    assert.equal(response.statusCode, 413);
    assert.equal(response.headers.connection, 'close');
    assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { error: { code: 413, message: 'Request body exceeds the proxy limit' } });
  }
  assert.equal(received.length, 0);
  assert.deepEqual(proxy.inventory.snapshot().find(row => row.path === endpoint).statuses, { rejected: 2 });
});

test('forwards Google generations above maxRequestBody via spool without parsing JSON', async context => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-spool-'));
  context.after(() => fs.rmSync(spoolDir, { recursive: true, force: true }));
  const handle = context.mock.fn((_value, response) => response.end('external'));
  const external = { matches: model => model?.startsWith('agy-ext-'), handle };
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), external, {
    maxRequestBody: 1024, maxInMemoryRequestBody: 256, spoolDir,
  });
  const original = JSON.parse;
  let largeParses = 0;
  context.mock.method(JSON, 'parse', (value, reviver) => {
    if (typeof value === 'string' && value.length > 256) largeParses++;
    return original(value, reviver);
  });

  const endpoint = '/v1internal:streamGenerateContent';
  const modelLast = Buffer.from(
    `{"request":{"contents":[{"parts":[{"text":"\\u003cvideo\\u003e agy-ext-fake ${'v'.repeat(4096)}"}]}]},"model":"gemini-2.5-flash"}`,
  );
  const fixed = await fetch(proxy.url + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: modelLast,
  });
  assert.equal(fixed.status, 200);
  assert.equal(await fixed.text(), 'upstream');

  const modelFirst = Buffer.from(`{"model":"gemini-2.5-pro","request":{"data":"${'m'.repeat(4096)}"}}`);
  const chunked = http.request(proxy.url, {
    method: 'POST', path: endpoint, headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
  });
  const ready = once(chunked, 'response');
  chunked.write(modelFirst.subarray(0, 100));
  chunked.end(modelFirst.subarray(100));
  const [chunkedResponse] = await ready;
  for await (const _ of chunkedResponse) { /* Drain the response. */ }
  assert.equal(chunkedResponse.statusCode, 200);

  assert.equal(handle.mock.callCount(), 0);
  assert.equal(largeParses, 0);
  assert.equal(received.length, 2);
  assert.deepEqual(received[0].body, modelLast);
  assert.equal(received[0].headers['content-length'], String(modelLast.length));
  assert.deepEqual(received[1].body, modelFirst);
  assert.equal(received[1].headers['content-length'], String(modelFirst.length));
  assert.deepEqual(fs.readdirSync(spoolDir), []);
  const [row] = proxy.inventory.snapshot();
  assert.deepEqual(row.statuses, { 200: 2 });
  assert.deepEqual(row.models, { 'gemini-2.5-flash': 1, 'gemini-2.5-pro': 1 });
  assert.equal(row.unparsedJsonRequests, 2);
});

test('spools external generations up to maxRequestBody and rejects oversized ones', { timeout: 5000 }, async context => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-spool-ext-'));
  context.after(() => fs.rmSync(spoolDir, { recursive: true, force: true }));
  const handle = context.mock.fn((value, response) => { response.end(`served:${value.model}`); });
  const external = { matches: model => model?.startsWith('agy-ext-'), handle };
  const limit = 2048;
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), external, {
    maxRequestBody: limit, maxInMemoryRequestBody: 256, spoolDir,
  });
  const endpoint = '/v1internal:streamGenerateContent';

  // Between maxInMemoryRequestBody and maxRequestBody: spools, reads back, serves locally.
  const withinLimit = Buffer.from(`{"request":{"data":"${'a'.repeat(512)}"},"model":"agy-ext-ok"}`);
  const ok = await fetch(proxy.url + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: withinLimit,
  });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'served:agy-ext-ok');
  assert.equal(handle.mock.callCount(), 1);
  assert.equal(received.length, 0);
  assert.deepEqual(fs.readdirSync(spoolDir), []);

  // Oversized external model before request: rejects immediately once model is parsed.
  const early = http.request(proxy.url, {
    method: 'POST', path: endpoint,
    headers: { 'content-type': 'application/json', 'content-length': String(limit + 1024) },
  });
  context.after(() => early.destroy());
  const earlyReady = once(early, 'response');
  early.write('{"model":"agy-ext-too-big","request":"');
  const [earlyResponse] = await earlyReady;
  const earlyChunks = [];
  for await (const chunk of earlyResponse) earlyChunks.push(chunk);
  assert.equal(earlyResponse.statusCode, 413);
  assert.equal(earlyResponse.headers.connection, 'close');
  assert.deepEqual(JSON.parse(Buffer.concat(earlyChunks)), { error: { code: 413, message: 'Request body exceeds the proxy limit' } });

  // Oversized external model after request (Go protojson field order): rejects at EOF.
  const lateBody = Buffer.from(`{"request":{"data":"${'b'.repeat(limit + 512)}"},"model":"agy-ext-late"}`);
  const late = await fetch(proxy.url + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: lateBody,
  });
  assert.equal(late.status, 413);
  assert.deepEqual(await late.json(), { error: { code: 413, message: 'Request body exceeds the proxy limit' } });

  assert.equal(handle.mock.callCount(), 1);
  assert.equal(received.length, 0);
  assert.deepEqual(fs.readdirSync(spoolDir), []);
  assert.deepEqual(proxy.inventory.snapshot().find(row => row.path === endpoint).statuses, { rejected: 2 });
  assert.deepEqual(proxy.inventory.snapshot().find(row => row.path === '/agy-lab-external' + endpoint).statuses, { 200: 1 });
});

test('never forwards JSON with uncertain model identification unless a bounded parse identifies Google', async context => {
  const handle = context.mock.fn((value, response) => { response.end(value.model); });
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), {
    matches: model => model?.startsWith('agy-ext-'), handle,
  }, { maxRequestBody: 20_000, maxInMemoryRequestBody: 256 });
  const endpoint = '/v1internal:streamGenerateContent';
  const deepObject = '['.repeat(8200) + ']'.repeat(8200);
  const send = body => fetch(proxy.url + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  });

  const external = await send(`{"request":${deepObject},"model":"agy-ext-fixture"}`);
  assert.equal(external.status, 200);
  assert.equal(await external.text(), 'agy-ext-fixture');
  const nested = await send(`{"request":{"model":"agy-ext-fixture","data":${deepObject}}}`);
  assert.equal(nested.status, 200);
  assert.equal(await nested.text(), 'agy-ext-fixture');

  const officialBody = `{"request":${deepObject},"model":"gemini-fixture"}`;
  const official = await send(officialBody);
  assert.equal(official.status, 200);
  assert.equal(await official.text(), 'upstream');

  for (const [body, status] of [
    ['{"request":' + deepObject + ',"model":', 400],
    ['{"request":"' + 'x'.repeat(500) + '"}', 400],
    ['{"request":' + deepObject + ',"padding":"' + 'x'.repeat(5000) + '","model":"agy-ext-fixture"}', 413],
  ]) {
    const rejected = await send(body);
    assert.equal(rejected.status, status);
    assert.equal((await rejected.json()).error.message, 'Could not identify the generation model');
  }
  assert.equal(handle.mock.callCount(), 2);
  assert.deepEqual(received.map(({ body }) => body.toString()), [officialBody]);
});

test('never starts an external generation when the client disconnects during a spool read', { timeout: 5000 }, async context => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-spool-abort-read-'));
  const resumeRead = Promise.withResolvers();
  const readStarted = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const recorded = Promise.withResolvers();
  const handle = context.mock.fn((_value, response) => response.end('external'));
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), {
    matches: model => model === 'agy-ext-fixture', handle,
  }, { maxInMemoryRequestBody: 256, spoolDir });
  const server = http.createServer((request, response) => {
    response.once('close', disconnected.resolve);
    void proxy.handle(request, response).catch(recorded.reject);
  });
  const origin = await listen(server);
  context.after(async () => {
    resumeRead.resolve();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await proxy.close();
    fs.rmSync(spoolDir, { recursive: true, force: true });
  });
  const originalOpen = fs.promises.open.bind(fs.promises);
  context.mock.method(fs.promises, 'open', async (target, ...options) => {
    const file = await originalOpen(target, ...options);
    if (path.dirname(target) === spoolDir) {
      const read = file.read.bind(file);
      file.read = async (...args) => {
        readStarted.resolve();
        await resumeRead.promise;
        return read(...args);
      };
    }
    return file;
  });
  const originalRecord = proxy.inventory.record.bind(proxy.inventory);
  context.mock.method(proxy.inventory, 'record', event => {
    originalRecord(event);
    recorded.resolve(event);
  });
  const request = http.request(origin, {
    method: 'POST', path: '/v1internal:streamGenerateContent', headers: { 'content-type': 'application/json' },
  });
  request.on('error', recorded.reject);
  request.end(`{"request":{"data":"${'a'.repeat(512)}"},"model":"agy-ext-fixture"}`);
  await readStarted.promise;
  request.off('error', recorded.reject);
  request.on('error', () => {}); // Destroying the client below intentionally closes its socket.
  request.destroy();
  await disconnected.promise;
  resumeRead.resolve();
  assert.equal((await recorded.promise).status, 'aborted');
  assert.equal(handle.mock.callCount(), 0);
  assert.equal(received.length, 0);
  assert.deepEqual(fs.readdirSync(spoolDir), []);
});

test('classifies compressed Google and external generations and keeps Google bytes unchanged', async context => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-direct-'));
  context.after(() => fs.rmSync(spoolDir, { recursive: true, force: true }));
  const handle = context.mock.fn((_value, response) => response.end('external'));
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), {
    matches: model => model === 'agy-ext-test', handle,
  }, { maxRequestBody: 1024, maxInMemoryRequestBody: 32, spoolDir });
  const endpoint = '/v1internal:streamGenerateContent';

  const encodings = [['gzip', gzipSync], ['x-gzip', gzipSync], ['br', brotliCompressSync], ['deflate', deflateSync]];
  for (const [encoding, compress] of encodings) {
    const headers = { 'content-type': 'application/json', 'content-encoding': encoding };
    const googleBytes = compress(JSON.stringify({ request: { model: 'gemini-a', contents: ['g'.repeat(256)] } }));
    const google = await fetch(proxy.url + endpoint, { method: 'POST', headers, body: googleBytes });
    assert.equal(await google.text(), 'upstream');
    assert.deepEqual(received.at(-1).body, googleBytes);
    assert.equal(received.at(-1).headers['content-encoding'], encoding);

    const external = { model: 'agy-ext-test', request: { contents: [{ role: 'user', parts: [{ text: 'synthetic' }] }] } };
    const response = await fetch(proxy.url + endpoint, { method: 'POST', headers, body: compress(JSON.stringify(external)) });
    assert.equal(await response.text(), 'external');
    assert.deepEqual(handle.mock.calls.at(-1).arguments[0], external);
  }
  assert.equal(received.length, encodings.length);
  assert.equal(handle.mock.callCount(), encodings.length);
  assert.deepEqual(fs.readdirSync(spoolDir), []);
});

test('spools the original compressed Google upload above both external limits', async context => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-google-compressed-large-'));
  context.after(() => fs.rmSync(spoolDir, { recursive: true, force: true }));
  const externalLimit = 1024;
  const handle = context.mock.fn((_value, response) => response.end('external'));
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), {
    matches: model => model === 'agy-ext-test', handle,
  }, { maxRequestBody: externalLimit, maxInMemoryRequestBody: 32, spoolDir });
  const url = proxy.url + '/v1internal:streamGenerateContent';
  const headers = { 'content-type': 'application/json', 'content-encoding': 'gzip' };
  const attachment = randomBytes(4096).toString('base64');
  const google = JSON.stringify({ model: 'gemini-a', request: { inlineData: attachment } });
  const bytes = gzipSync(google);
  assert.ok(Buffer.byteLength(google) > externalLimit);
  assert.ok(bytes.length > externalLimit);

  let spools = 0;
  const open = fs.promises.open.bind(fs.promises);
  context.mock.method(fs.promises, 'open', (file, ...args) => {
    if (path.dirname(file) === spoolDir) spools++;
    return open(file, ...args);
  });
  const response = await fetch(url, { method: 'POST', headers, body: bytes });
  assert.equal(await response.text(), 'upstream');
  assert.deepEqual(received[0].body, bytes);
  assert.equal(received[0].headers['content-encoding'], 'gzip');
  assert.equal(spools, 1, 'only the compressed wire body needs a temporary file');

  const lateModel = JSON.stringify({ request: { inlineData: 'x'.repeat(4096), model: 'gemini-a' } });
  const lateBytes = gzipSync(lateModel);
  assert.ok(Buffer.byteLength(lateModel) > externalLimit && lateBytes.length < externalLimit);
  const late = await fetch(url, { method: 'POST', headers, body: lateBytes });
  assert.equal(await late.text(), 'upstream');
  assert.deepEqual(received[1].body, lateBytes);
  assert.equal(handle.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(spoolDir), []);
});

test('a later duplicate model field never sends a compressed external request upstream', async context => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-compressed-last-model-'));
  context.after(() => fs.rmSync(spoolDir, { recursive: true, force: true }));
  const handle = context.mock.fn((_value, response) => response.end('external'));
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), {
    matches: model => model === 'agy-ext-test', handle,
  }, { maxRequestBody: 64 * 1024, maxInMemoryRequestBody: 64, spoolDir });
  // Spread the model fields across different decompressor chunks to exercise the early routing hint.
  const padding = 'x'.repeat(32 * 1024);
  const body = gzipSync(`{"model":"gemini-a","request":{"padding":"${padding}"},"model":"agy-ext-test"}`);
  const response = await fetch(proxy.url + '/v1internal:streamGenerateContent', {
    method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body,
  });
  assert.equal(await response.text(), 'external');
  assert.equal(received.length, 0);
  assert.deepEqual(handle.mock.calls[0].arguments[0], { model: 'agy-ext-test', request: { padding } });
  assert.deepEqual(fs.readdirSync(spoolDir), []);
});

test('rejects unsupported, corrupt, incomplete and over-limit compressed generations locally', async context => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-compressed-reject-'));
  context.after(() => fs.rmSync(spoolDir, { recursive: true, force: true }));
  const handle = context.mock.fn((_value, response) => response.end('external'));
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), {
    matches: model => model === 'agy-ext-test', handle,
  }, { maxRequestBody: 1024, maxInMemoryRequestBody: 32, spoolDir });
  const url = proxy.url + '/v1internal:streamGenerateContent';
  const valid = gzipSync('{"model":"gemini-a"}');
  const oversized = gzipSync(JSON.stringify({ model: 'agy-ext-test', request: { contents: ['a'.repeat(2048)] } }));
  const paddedExternal = Buffer.concat([gzipSync('{"model":"agy-ext-test"}'), Buffer.alloc(2048)]);
  const dictionaryBody = deflateSync('{"model":"gemini-a"}', { dictionary: Buffer.from('fixture dictionary') });
  for (const [body, encoding, type, status] of [
    [valid, 'custom', 'application/json', 415],
    [valid, 'gzip', 'application/octet-stream', 415],
    [Buffer.from('invalid gzip'), 'gzip', 'application/json', 400],
    [Buffer.from('invalid brotli'), 'br', 'application/json', 400],
    [dictionaryBody, 'deflate', 'application/json', 400],
    [valid.subarray(0, -2), 'gzip', 'application/json', 400],
    [Buffer.concat([valid, Buffer.alloc(8)]), 'gzip', 'application/json', 400],
    [gzipSync('{"request":{}}'), 'gzip', 'application/json', 400],
    [oversized, 'gzip', 'application/json', 413],
    [paddedExternal, 'gzip', 'application/json', 413],
  ]) {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': type, 'content-encoding': encoding }, body });
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, status);
  }
  assert.equal(received.length, 0);
  assert.equal(handle.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(spoolDir), []);
});

test('bounds compressed Google wire size, expanded size and expansion from a small input', async context => {
  const externalLimit = 1024;
  const nativeLimit = 512 * 1024;
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), {
    matches: () => false,
  }, { maxRequestBody: externalLimit, maxCompressedGenerationBody: nativeLimit });
  const url = proxy.url + '/v1internal:streamGenerateContent';
  const headers = { 'content-type': 'application/json', 'content-encoding': 'gzip' };
  const padded = Buffer.concat([gzipSync('{"model":"gemini-a"}'), Buffer.alloc(nativeLimit)]);
  const expandsBeyondRatio = gzipSync(JSON.stringify({ model: 'gemini-a', contents: 'x'.repeat(256 * 1024) }));
  const expandsBeyondMaximum = gzipSync(JSON.stringify({ model: 'gemini-a', attachment: randomBytes(nativeLimit / 2).toString('base64'),
    padding: 'x'.repeat(nativeLimit / 2) }));
  assert.ok(expandsBeyondRatio.length * 128 + externalLimit < 256 * 1024);
  assert.ok(expandsBeyondMaximum.length < nativeLimit);
  for (const body of [padded, expandsBeyondRatio, expandsBeyondMaximum]) {
    const response = await fetch(url, { method: 'POST', headers, body });
    assert.equal(response.status, 413);
    assert.equal((await response.json()).error.code, 413);
  }
  const chunked = await fetch(url, { method: 'POST', headers, body: Readable.from([padded]), duplex: 'half' });
  assert.equal(chunked.status, 413);
  assert.equal((await chunked.json()).error.code, 413);
  assert.equal(received.length, 0);
});

test('an official-only proxy keeps opaque generation content and its encoding', async context => {
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'));
  const body = Buffer.from([0x00, 0x01, 0x02, 0x03]);
  const response = await fetch(proxy.url + '/v1internal:streamGenerateContent', {
    method: 'POST', headers: { 'content-type': 'application/protobuf', 'content-encoding': 'fixture-encoding' }, body,
  });
  assert.equal(await response.text(), 'upstream');
  assert.deepEqual(received[0].body, body);
  assert.equal(received[0].headers['content-type'], 'application/protobuf');
  assert.equal(received[0].headers['content-encoding'], 'fixture-encoding');
});

test('rejects an invalid compressed upload before its client finishes sending', { timeout: 5000 }, async context => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-invalid-upload-'));
  context.after(() => fs.rmSync(spoolDir, { recursive: true, force: true }));
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), {
    matches: () => false,
  }, { maxRequestBody: 4096, maxInMemoryRequestBody: 32, spoolDir });
  const request = http.request(proxy.url + '/v1internal:streamGenerateContent', {
    method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '2048' },
  });
  context.after(() => request.destroy());
  const ready = once(request, 'response');
  request.write(Buffer.alloc(64));
  const [response] = await ready;
  for await (const _chunk of response) { /* Drain the local error. */ }
  assert.equal(response.statusCode, 400);
  assert.equal(received.length, 0);
  assert.deepEqual(fs.readdirSync(spoolDir), []);
});

test('proxy close releases compressed request spools during an unfinished upload', { timeout: 5000 }, async context => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-close-compressed-'));
  context.after(() => fs.rmSync(spoolDir, { recursive: true, force: true }));
  const ready = Promise.withResolvers();
  const active = new Set();
  const open = fs.promises.open.bind(fs.promises);
  context.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (path.dirname(file) === spoolDir) {
      active.add(handle);
      const close = handle.close.bind(handle);
      context.mock.method(handle, 'close', async () => {
        await close();
        active.delete(handle);
      });
      ready.resolve();
    }
    return handle;
  });
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), {
    matches: () => false,
  }, { maxRequestBody: 4096, maxInMemoryRequestBody: 32, spoolDir });
  const request = http.request(proxy.url + '/v1internal:streamGenerateContent', {
    method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '2048' },
  });
  request.on('error', () => {});
  context.after(() => request.destroy());
  request.write(gzipSync('{"model":"gemini-a"}').subarray(0, 24));
  await ready.promise;
  await proxy.close();
  assert.equal(active.size, 0);
  assert.deepEqual(fs.readdirSync(spoolDir), []);
  assert.equal(received.length, 0);
});

test('cleans up spooled Google uploads on interrupted upload, early upstream rejection, and proxy close', { timeout: 5000 }, async context => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-spool-cleanup-'));
  context.after(() => fs.rmSync(spoolDir, { recursive: true, force: true }));
  const endpoint = '/v1internal:streamGenerateContent';

  // 1. Interrupted upload mid-spool.
  const { proxy: abortProxy } = await fixture(context, (_request, response) => response.end('upstream'),
    { matches: () => false }, { maxRequestBody: 512, maxInMemoryRequestBody: 128, spoolDir });
  const recorded = Promise.withResolvers();
  const originalRecord = abortProxy.inventory.record.bind(abortProxy.inventory);
  context.mock.method(abortProxy.inventory, 'record', event => {
    originalRecord(event);
    recorded.resolve(event);
  });
  const aborted = http.request(abortProxy.url, {
    method: 'POST', path: endpoint,
    headers: { 'content-type': 'application/json', expect: '100-continue', 'content-length': '4096' },
  });
  const continued = once(aborted, 'continue');
  aborted.write(`{"request":"${'x'.repeat(256)}`);
  await continued;
  aborted.on('error', () => {});
  aborted.destroy();
  assert.equal((await recorded.promise).status, 'aborted');
  assert.deepEqual(fs.readdirSync(spoolDir), []);

  // 2. Early upstream 413 while streaming a spooled Google upload.
  const upstream = http.createServer((request, response) => {
    request.once('data', () => {
      response.writeHead(413);
      response.write('upstream rejected ');
      setImmediate(() => response.end('spooled upload'));
    });
  });
  const origin = await listen(upstream);
  const rejectProxy = await startCloudProxy({
    upstream: origin, external: { matches: () => false },
    maxRequestBody: 1024, maxInMemoryRequestBody: 256, spoolDir,
  });
  context.after(async () => {
    await rejectProxy.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });
  const payload = Buffer.from(`{"request":{"data":"${'r'.repeat(65536)}"},"model":"gemini-big"}`);
  // Windows removes the named spool on handle close. The HTTP response can
  // arrive first, so observe actual cleanup without shutting down the proxy.
  const released = Promise.withResolvers();
  const open = fs.promises.open.bind(fs.promises);
  const watchOpen = context.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (path.dirname(file) === spoolDir) {
      const close = handle.close.bind(handle);
      context.mock.method(handle, 'close', async () => {
        await close();
        released.resolve();
      });
    }
    return handle;
  });
  const rejected = await fetch(rejectProxy.url + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: payload,
  });
  assert.equal(rejected.status, 413);
  assert.equal(await rejected.text(), 'upstream rejected spooled upload');
  await released.promise;
  watchOpen.mock.restore();
  assert.deepEqual(fs.readdirSync(spoolDir), []);

  // 3. proxy.close() while a spooled forward is waiting on a stalled upstream.
  const arrived = Promise.withResolvers();
  const stalled = http.createServer(request => {
    request.once('data', () => arrived.resolve());
  });
  const stalledOrigin = await listen(stalled);
  const closingProxy = await startCloudProxy({
    upstream: stalledOrigin, external: { matches: () => false },
    maxRequestBody: 1024, maxInMemoryRequestBody: 256, spoolDir,
  });
  context.after(async () => {
    stalled.closeAllConnections();
    await new Promise(resolve => stalled.close(resolve));
  });
  const pending = fetch(closingProxy.url + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: Buffer.from(`{"request":{"data":"${'s'.repeat(4096)}"},"model":"gemini-stalled"}`),
  }).catch(() => {});
  await arrived.promise;
  await closingProxy.close();
  await pending;
  assert.deepEqual(fs.readdirSync(spoolDir), []);

  // 4. proxy.close() while a large upload is still streaming into its spool.
  const midUploadProxy = await startCloudProxy({
    upstream: stalledOrigin, external: { matches: () => false },
    maxRequestBody: 1024, maxInMemoryRequestBody: 256, spoolDir,
  });
  const midUpload = http.request(midUploadProxy.url, {
    method: 'POST', path: endpoint,
    headers: { 'content-type': 'application/json', expect: '100-continue', 'content-length': '4096' },
  });
  midUpload.on('error', () => {});
  const midContinued = once(midUpload, 'continue');
  midUpload.write(`{"request":"${'u'.repeat(512)}`);
  await midContinued;
  // Give the proxy one tick to spill past maxInMemoryRequestBody into spoolDir.
  await new Promise(resolve => setTimeout(resolve, 20));
  await midUploadProxy.close();
  midUpload.destroy();
  assert.deepEqual(fs.readdirSync(spoolDir), []);
});

for (const streaming of [false, true]) {
  test(`records an interrupted ${streaming ? 'streamed' : 'buffered'} request body as aborted`, { timeout: 5000 },
    context => interruptedUpload(context, streaming));
}

async function interruptedUpload(context, streaming) {
  const resolving = Promise.withResolvers();
  const options = streaming ? {
    allowLoopback: true,
    resolveProxy(_url, { signal }) {
      resolving.resolve();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  } : {};
  const external = streaming ? undefined : { matches: () => false };
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), external, options);
  const recorded = Promise.withResolvers();
  const record = proxy.inventory.record.bind(proxy.inventory);
  context.mock.method(proxy.inventory, 'record', event => {
    record(event);
    recorded.resolve(event);
  });
  const path = '/v1internal:streamGenerateContent';
  const request = http.request(proxy.url, {
    method: 'POST', path, headers: { 'content-type': 'application/json', expect: '100-continue', 'content-length': '1024' },
  });
  const continued = once(request, 'continue');
  request.write('{}');
  await continued;
  if (streaming) await resolving.promise;
  request.on('error', () => {});
  request.destroy();

  assert.equal((await recorded.promise).status, 'aborted');
  assert.deepEqual(proxy.inventory.snapshot()[0].statuses, { aborted: 1 });
  assert.equal(received.length, 0);
}

for (const external of [undefined, { matches: () => false }]) {
  const path = external ? '/v1internal:uploadPerformanceProfile' : '/v1internal:streamGenerateContent';
  test(`streams ${path} above the buffer cap with either HTTP framing`, async context => {
    const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream'), external,
      { maxRequestBody: 1024 });
    const body = Buffer.alloc(64 * 1024, 0xa5);
    const fixed = await fetch(proxy.url + path, { method: 'POST', body });
    assert.equal(fixed.status, 200);
    assert.equal(await fixed.text(), 'upstream');
    assert.equal(received[0].headers['content-length'], String(body.length));
    assert.deepEqual(received[0].body, body);

    // Node does not auto-enable chunking for every method (including DELETE).
    const chunked = http.request(proxy.url, { path, method: 'DELETE', headers: { 'transfer-encoding': 'chunked' } });
    const ready = once(chunked, 'response');
    chunked.write(body.subarray(0, 1024));
    chunked.end(body.subarray(1024));
    const [response] = await ready;
    for await (const _ of response) { /* Drain the response. */ }
    assert.equal(response.statusCode, 200);
    assert.equal(received[1].headers['transfer-encoding'], 'chunked');
    assert.equal(received[1].headers['content-length'], undefined);
    assert.deepEqual(received[1].body, body);
  });
}

test('delivers a complete early upstream rejection before the upload finishes', { timeout: 5000 }, async context => {
  const upstream = http.createServer((request, response) => {
    request.once('data', () => {
      response.writeHead(413);
      response.write('upstream rejected ');
      setImmediate(() => response.end('the upload'));
    });
  });
  const origin = await listen(upstream);
  const proxy = await startCloudProxy({ upstream: origin, maxRequestBody: 1024 });
  context.after(async () => {
    await proxy.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });
  const path = '/v1internal:uploadPerformanceProfile';
  const request = http.request(proxy.url, { method: 'POST', path, headers: { 'content-length': '131072' } });
  context.after(() => request.destroy());
  const ready = once(request, 'response');
  request.write(Buffer.alloc(4096));
  const [response] = await ready;
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  assert.equal(response.statusCode, 413);
  assert.equal(response.headers.connection, 'close');
  assert.equal(Buffer.concat(chunks).toString(), 'upstream rejected the upload');
  assert.deepEqual(proxy.inventory.snapshot()[0].statuses, { 413: 1 });
});

for (const { name, model, prompt, local, skipsParse, streaming, recordedModel } of [
  { name: 'ordinary Google model', model: 'gemini-large', skipsParse: true, recordedModel: 'gemini-large' },
  { name: 'ordinary Google model without an external route', model: 'gemini-large', skipsParse: true, streaming: true },
  { name: 'escaped external model', model: String.raw`\u0061gy-ext-demo`, local: true },
  { name: 'Google prompt with a Lab prefix and unicode escape', model: 'gemini-large', prompt: String.raw`\u003c agy-ext-`, skipsParse: true, recordedModel: 'gemini-large' },
]) {
  test(`routes a large request with ${name} safely`, async context => {
    const handle = context.mock.fn((_value, response) => response.writeHead(204).end());
    const external = { modelPrefix: 'agy-ext-', matches: model => model?.startsWith('agy-ext-'), handle };
    const { proxy, received } = await fixture(context, (_request, response) => response.writeHead(204).end(),
      streaming ? undefined : external);
    const original = JSON.parse;
    let largeParses = 0;
    context.mock.method(JSON, 'parse', (value, reviver) => {
      if (typeof value === 'string' && value.length > 8 * 1024 * 1024) largeParses++;
      return original(value, reviver);
    });
    const body = Buffer.from(`{"request":{"contents":[{"parts":[{"text":"${prompt ?? ''}${'x'.repeat(9 * 1024 * 1024)}"}]}]},"model":"${model}"}`);
    const response = await fetch(proxy.url + '/v1internal:streamGenerateContent', {
      method: 'POST', body, headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.status, 204);
    assert.equal(largeParses, skipsParse ? 0 : 1);
    assert.equal(handle.mock.callCount(), local ? 1 : 0);
    if (local) {
      assert.equal(handle.mock.calls[0].arguments[0].model, 'agy-ext-demo');
      assert.equal(received.length, 0);
      assert.equal(proxy.inventory.snapshot()[0].unparsedJsonRequests, undefined);
      return;
    }
    assert.equal(received.length, 1);
    assert.deepEqual(received[0].body, body);
    const [row] = proxy.inventory.snapshot();
    assert.deepEqual(row.statuses, { 204: 1 });
    assert.deepEqual(row.models, recordedModel ? { [recordedModel]: 1 } : {});
    assert.equal(row.unparsedJsonRequests, skipsParse ? 1 : undefined);
  });
}

for (const active of [true, false]) {
  test(`${active ? 'locally reviews' : 'forwards unparsed'} a large native-model verdict request when Auto Review is ${active ? 'active' : 'default'}`, async context => {
    const { createNativeRoute } = require('../lab/native-route.cjs');
    const { createAutoReviewController } = require('../lab/auto-review.cjs');
    const { SignatureStore } = require('../lab/native-signatures.cjs');
    const { PromptStability } = require('../lab/prompt-stability.cjs');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-proxy-review-'));
    context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const connections = [{ id: 'reviewer', model: 'third-reviewer', baseUrl: 'https://example.test/v1', reviewOnly: true }];
    const autoReview = createAutoReviewController({
      directory, listConnections: () => connections,
      getConnection: async () => ({ ...connections[0], apiKey: 'third-party-key' }),
      getChatgptAccessToken: async () => { throw new Error('ChatGPT must not be used'); },
    });
    if (active) autoReview.write({ mode: 'connection', connectionId: 'reviewer' });
    const generated = [];
    const route = createNativeRoute({
      listConnections: () => connections,
      getConnection: async () => { throw new Error('normal route must not be used'); },
      autoReview,
      signatures: new SignatureStore(path.join(directory, 'signatures.json')),
      stability: new PromptStability(path.join(directory, 'native-tool-catalog.json')),
      generate: async ({ connection, onChunk }) => {
        generated.push(connection.model);
        await onChunk({ candidates: [{ content: { role: 'model', parts: [{
          functionCall: { id: 'call_verdict', name: 'submit_verdict', args: { reversible: true, reason: 'read only' } },
        }] }, finishReason: 'STOP' }] });
      },
    });
    const canSkipParse = context.mock.method(route, 'canSkipParse');
    const { proxy, received } = await fixture(context, (_request, response) => response.writeHead(204).end(), route);
    const original = JSON.parse;
    let largeParses = 0;
    context.mock.method(JSON, 'parse', (value, reviver) => {
      if (typeof value === 'string' && value.length > 8 * 1024 * 1024) largeParses++;
      return original(value, reviver);
    });
    const envelope = { model: 'gemini-4-hydrogen-medium', request: {
      systemInstruction: { parts: [{ text: 'You are a command safety adjudicator.' }] },
      contents: [{ role: 'user', parts: [{ text: `Classify command: ls -la ${'x'.repeat(9 * 1024 * 1024)}` }] }],
      tools: [{ functionDeclarations: [
        { name: 'submit_verdict', parameters: { type: 'OBJECT', properties: { reversible: { type: 'BOOLEAN' } } } },
      ] }],
    } };
    const body = Buffer.from(JSON.stringify(envelope));
    const response = await fetch(proxy.url + '/v1internal:streamGenerateContent', {
      method: 'POST', body, headers: { 'content-type': 'application/json' },
    });
    const text = await response.text();
    assert.equal(canSkipParse.mock.callCount(), 1);
    assert.equal(canSkipParse.mock.calls[0].result, !active);
    if (active) {
      assert.equal(response.status, 200);
      assert.match(text, /submit_verdict/);
      assert.equal(largeParses, 1);
      assert.deepEqual(generated, ['third-reviewer']);
      assert.equal(received.length, 0, 'an active review must never reach Google');
      return;
    }
    assert.equal(response.status, 204);
    assert.equal(largeParses, 0);
    assert.deepEqual(generated, []);
    assert.equal(received.length, 1);
    assert.deepEqual(received[0].body, body);
    const [row] = proxy.inventory.snapshot();
    assert.equal(row.unparsedJsonRequests, 1);
  });
}

test('answers a probe once without forwarding or recording it', async context => {
  const { proxy, received } = await fixture(context, (_request, response) => response.end('{}'));
  const probe = expectProbe();
  const first = await fetch(proxy.url + probe.path);
  assert.equal(first.status, 204);
  assert.equal(await first.text(), '');
  assert.equal(probe.seen(), true);
  assert.equal(received.length, 0);
  assert.deepEqual(proxy.inventory.snapshot(), []);

  const second = await fetch(proxy.url + probe.path);
  assert.equal(second.status, 200);
  assert.equal(await second.text(), '{}');
  assert.equal(received.length, 1);
  assert.equal(received[0].url, probe.path);
});

test('records only path, query names, model and status', async context => {
  const { proxy, inventoryFile } = await fixture(context, (request, response) => {
    response.writeHead(request.url.startsWith('/missing') ? 404 : 200);
    response.end('{}');
  });
  const headers = { 'content-type': 'application/json', authorization: 'Bearer secret-value' };
  await (await fetch(proxy.url + '/v1internal:loadCodeAssist?key=secret-query', {
    method: 'POST', headers, body: '{"metadata":{"secretField":"secret-body"}}' })).text();
  await (await fetch(proxy.url + '/v1internal:streamGenerateContent', {
    method: 'POST', headers, body: '{"model":"gemini-a","request":{}}' })).text();
  await (await fetch(proxy.url + '/v1internal:streamGenerateContent', {
    method: 'POST', headers, body: '{"request":{"model":"gemini-b"}}' })).text();
  await (await fetch(proxy.url + '/missing')).text();
  await proxy.close();
  const saved = fs.readFileSync(inventoryFile, 'utf8');
  assert.doesNotMatch(saved, /secret/);
  const rows = Object.fromEntries(JSON.parse(saved).requests.map(row => [row.path, row]));
  assert.deepEqual(rows['/v1internal:streamGenerateContent'].models, { 'gemini-a': 1, 'gemini-b': 1 });
  assert.equal(rows['/v1internal:streamGenerateContent'].count, 2);
  assert.deepEqual(rows['/v1internal:loadCodeAssist'].queryKeys, ['key']);
  assert.deepEqual(rows['/missing'].statuses, { 404: 1 });
  if (process.platform !== 'win32') assert.equal(fs.statSync(inventoryFile).mode & 0o777, 0o600);
});

test('reports an unreachable endpoint without retrying', async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-proxy-test-'));
  const closed = http.createServer();
  const origin = await listen(closed);
  await new Promise(resolve => closed.close(resolve));
  const proxy = await startCloudProxy({ upstream: origin, inventoryFile: path.join(directory, 'inventory.json') });
  context.after(async () => {
    await proxy.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const response = await fetch(proxy.url + '/v1internal:fetchAvailableModels', { method: 'POST', body: '{}' });
  assert.equal(response.status, 502);
  const payload = await response.json();
  assert.equal(payload.error.code, 502);
  assert.match(payload.error.message, /Cloud endpoint unreachable: .*connection refused.*ECONNREFUSED/);
  assert.deepEqual(proxy.inventory.snapshot()[0].statuses, { 'upstream-error': 1 });
});

// Exact Go net/http transient error substrings recognized by upstream Antigravity 2.41.1/2.41.2 renderer wBb/tBb.
const UPSTREAM_TRANSIENT_SUBSTRINGS = (
  'no such host;dial tcp;connection refused;i/o timeout;network is unreachable;network is down;' +
  'no route to host;operation timed out;connection timed out;connection reset by peer;broken pipe;' +
  'software caused connection abort;context deadline exceeded;client.timeout exceeded;' +
  'timeout awaiting response headers;http2: client connection;tls handshake timeout;wsarecv;wsasend'
).split(';');
const matchesUpstreamTransient = message => {
  const lower = String(message || '').toLowerCase();
  return UPSTREAM_TRANSIENT_SUBSTRINGS.some(part => lower.includes(part));
};

test('describeUpstreamError maps transient Node and proxy failures for the renderer classifier without masking permanent failures', async () => {
  const transientErrors = [
    ...['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NODATA', 'EAI_NONAME',
      'ECONNREFUSED', 'ECONNRESET', 'ERR_SOCKET_CLOSED', 'ERR_STREAM_PREMATURE_CLOSE',
      'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'ERR_SOCKET_CONNECTION_TIMEOUT',
      'ENETUNREACH', 'EADDRNOTAVAIL', 'ENOBUFS', 'ENETDOWN',
      'EHOSTUNREACH', 'EHOSTDOWN', 'EPIPE', 'ECONNABORTED', 'ERR_TLS_HANDSHAKE_TIMEOUT',
    ].map(code => Object.assign(new Error(`raw message for ${code}`), { code })),
    Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }),
    new Error('socket hang up'),
  ];
  for (const error of transientErrors) {
    const text = describeUpstreamError(error);
    assert.ok(text.startsWith('Cloud endpoint unreachable: '), text);
    assert.ok(matchesUpstreamTransient(text), `expected transient match for: ${text}`);
  }

  // Node autoSelectFamily AggregateError has empty code/message; child errors hold ECONNREFUSED.
  const aggregate = new AggregateError([
    Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }),
  ], '');
  assert.match(describeUpstreamError(aggregate), /connection refused.*ECONNREFUSED/);
  assert.ok(matchesUpstreamTransient(describeUpstreamError(aggregate)));

  // Wrapped cause chain.
  const wrapped = new Error('fetch failed', {
    cause: Object.assign(new Error('getaddrinfo ENOTFOUND example.invalid'), { code: 'ENOTFOUND' }),
  });
  assert.match(describeUpstreamError(wrapped), /no such host.*ENOTFOUND/);
  assert.ok(matchesUpstreamTransient(describeUpstreamError(wrapped)));

  // Cyclic cause never loops infinitely, and empty AggregateError without transient children fall back safely.
  const cyclic = new Error('');
  cyclic.cause = cyclic;
  assert.equal(describeUpstreamError(cyclic), 'Cloud endpoint unreachable: unknown error');
  assert.equal(describeUpstreamError(new AggregateError([], '')), 'Cloud endpoint unreachable: unknown error');

  // Real HTTP CONNECT transient proxy failures (502/503/504) through proxy-transport's tunnel agent.
  for (const status of [502, 503, 504]) {
    const server = http.createServer();
    server.on('connect', (_request, socket) => {
      socket.end(`HTTP/1.1 ${status} Proxy Gateway Error\r\n\r\n`);
    });
    const origin = await listen(server);
    const pool = require('../lab/proxy-transport.cjs').createProxyRequestPool({
      resolveProxy: () => ({ type: 'http', url: origin }),
    });
    try {
      await assert.rejects(
        () => proxyFetch('https://proxy-target.invalid/check', {}, {
          pool, resolver: () => ({ type: 'http', url: origin }), allowLoopback: true,
        }),
        error => {
          assert.equal(error.cause.statusCode, status);
          const described = describeUpstreamError(error.cause);
          assert.ok(described.includes(String(status)), `CONNECT ${status} message should contain status: ${described}`);
          assert.ok(matchesUpstreamTransient(described), `CONNECT ${status} should be transient: ${described}`);
          return true;
        },
      );
    } finally {
      pool.destroy();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }

  // Real SOCKS5 transient proxy failures (statuses 1/3/4/5/6) through proxy-tunnel.
  for (const status of [1, 3, 4, 5, 6]) {
    const server = net.createServer(socket => {
      socket.once('data', () => {
        socket.write(Buffer.from([5, 0]));
        socket.once('data', () => socket.end(Buffer.from([5, status, 0, 1, 127, 0, 0, 1, 0, 80])));
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const proxyUrl = `socks5://127.0.0.1:${server.address().port}`;
    const pool = require('../lab/proxy-transport.cjs').createProxyRequestPool({
      resolveProxy: () => ({ type: 'socks5', url: proxyUrl }),
    });
    try {
      await assert.rejects(
        () => proxyFetch('https://proxy-target.invalid/check', {}, {
          pool, resolver: () => ({ type: 'socks5', url: proxyUrl }), allowLoopback: true,
        }),
        error => {
          assert.equal(error.cause.socksStatus, status);
          const described = describeUpstreamError(error.cause);
          assert.ok(described.includes(`status ${status}`), `SOCKS5 ${status} message should contain status: ${described}`);
          assert.ok(matchesUpstreamTransient(described), `SOCKS5 ${status} should be transient: ${described}`);
          return true;
        },
      );
    } finally {
      pool.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  }

  // Non-transient TLS certificate errors, HTTP 407/403, SOCKS5 status 2, and bad proxy config stay unmasked.
  const nonTransient = [
    ...['CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID']
      .map(code => Object.assign(new Error(`certificate failure ${code}`), { code })),
    new Error('无法确定代理线路。'),
  ];
  for (const error of nonTransient) {
    const text = describeUpstreamError(error);
    assert.ok(text.startsWith('Cloud endpoint unreachable: '), text);
    assert.equal(matchesUpstreamTransient(text), false, `must not mask non-transient failure: ${text}`);
  }

  // HTTP CONNECT 407/403 must remain non-transient.
  for (const status of [407, 403]) {
    const server = http.createServer();
    server.on('connect', (_request, socket) => socket.end(`HTTP/1.1 ${status} Denied\r\n\r\n`));
    const origin = await listen(server);
    const pool = require('../lab/proxy-transport.cjs').createProxyRequestPool({
      resolveProxy: () => ({ type: 'http', url: origin }),
    });
    try {
      await assert.rejects(
        () => proxyFetch('https://proxy-target.invalid/check', {}, {
          pool, resolver: () => ({ type: 'http', url: origin }), allowLoopback: true,
        }),
        error => {
          assert.equal(error.cause.statusCode, status);
          const described = describeUpstreamError(error.cause);
          assert.equal(matchesUpstreamTransient(described), false, `CONNECT ${status} must not be transient`);
          return true;
        },
      );
    } finally {
      pool.destroy();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }

  // SOCKS5 status 2 (ruleset denial) must remain non-transient.
  const socksDenied = net.createServer(socket => {
    socket.once('data', () => {
      socket.write(Buffer.from([5, 0]));
      socket.once('data', () => socket.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0])));
    });
  });
  await new Promise(resolve => socksDenied.listen(0, '127.0.0.1', resolve));
  const deniedUrl = `socks5://127.0.0.1:${socksDenied.address().port}`;
  const deniedPool = require('../lab/proxy-transport.cjs').createProxyRequestPool({
    resolveProxy: () => ({ type: 'socks5', url: deniedUrl }),
  });
  try {
    await assert.rejects(
      () => proxyFetch('https://proxy-target.invalid/check', {}, {
        pool: deniedPool, resolver: () => ({ type: 'socks5', url: deniedUrl }), allowLoopback: true,
      }),
      error => {
        assert.equal(error.cause.socksStatus, 2);
        const described = describeUpstreamError(error.cause);
        assert.equal(matchesUpstreamTransient(described), false, 'SOCKS5 status 2 must not be transient');
        return true;
      },
    );
  } finally {
    deniedPool.destroy();
    await new Promise(resolve => socksDenied.close(resolve));
  }
});

test('resetIdleSockets destroys idle upstream keep-alive sockets while keeping in-flight requests alive', async context => {
  const slowRelease = Promise.withResolvers();
  const slowArrived = Promise.withResolvers();
  let connections = 0;
  const upstream = http.createServer((request, response) => {
    if (request.url === '/slow') {
      slowArrived.resolve();
      void slowRelease.promise.then(() => response.end('slow-ok'));
      return;
    }
    response.end(`ok:${request.url}`);
  });
  upstream.on('connection', () => { connections++; });
  const origin = await listen(upstream);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-proxy-test-'));
  const proxy = await startCloudProxy({ upstream: origin, inventoryFile: path.join(directory, 'inventory.json') });
  context.after(async () => {
    slowRelease.resolve();
    await proxy.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });

  assert.equal(await (await fetch(proxy.url + '/one')).text(), 'ok:/one');
  assert.equal(await (await fetch(proxy.url + '/two')).text(), 'ok:/two');
  assert.equal(connections, 1, 'keep-alive should reuse one connection before reset');

  // Destroying idle sockets before the next request forces a fresh TCP connection.
  proxy.resetIdleSockets();
  await nextTurn();
  assert.equal(await (await fetch(proxy.url + '/after-reset')).text(), 'ok:/after-reset');
  assert.equal(connections, 2, 'resetIdleSockets should force a fresh connection');

  // An in-flight request on its own connection survives resetIdleSockets().
  const slowRequest = fetch(proxy.url + '/slow').then(r => r.text());
  await slowArrived.promise;
  proxy.resetIdleSockets();
  slowRelease.resolve();
  assert.equal(await slowRequest, 'slow-ok');
});

for (const trigger of ['client-abort', 'upstream-error']) {
  test(`an interrupted generation clears idle upstream sockets (${trigger})`, { timeout: 3000 }, async context => {
    const generationArrived = Promise.withResolvers();
    const generationClosed = Promise.withResolvers();
    const upstreamSockets = [];
    let connections = 0;
    let generationResponse;
    const upstream = http.createServer(async (request, response) => {
      request.resume();
      if (request.url.startsWith('/v1internal:streamGenerateContent')) {
        request.once('end', () => {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write('data: ping\n\n');
          generationResponse = response;
          response.once('close', generationClosed.resolve);
          generationArrived.resolve();
        });
        return;
      }
      response.end(`ok:${request.url}`);
    });
    upstream.on('connection', socket => { connections++; upstreamSockets.push(socket); });
    const origin = await listen(upstream);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-proxy-test-'));
    const proxy = await startCloudProxy({ upstream: origin, inventoryFile: path.join(directory, 'inventory.json') });
    context.after(async () => {
      generationResponse?.destroy();
      await proxy.close();
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
      fs.rmSync(directory, { recursive: true, force: true });
    });

    const generationController = new AbortController();
    const generation = await fetch(proxy.url + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: '{"model":"gemini-test","request":{}}', signal: generationController.signal,
    });
    await generationArrived.promise;
    assert.equal(await (await fetch(proxy.url + '/idle')).text(), 'ok:/idle');
    assert.equal(connections, 2, 'the completed request leaves one idle socket alongside the active generation');
    const idleSocket = upstreamSockets[1];
    assert.equal(upstreamSockets.length, 2);

    if (trigger === 'client-abort') {
      generationController.abort();
      await assert.rejects(generation.text());
    } else {
      generationResponse.socket.destroy();
      await assert.rejects(generation.text());
    }
    await generationClosed.promise;
    await nextTurn();
    assert.equal(idleSocket.destroyed, true, 'interrupting a generation drops the idle pooled socket');
    assert.equal(await (await fetch(proxy.url + '/fresh')).text(), 'ok:/fresh');
    assert.equal(connections, 3, 'the next request opens a fresh connection');
    assert.notEqual(upstreamSockets.at(-1), idleSocket);
  });
}

test('reports a rejected external generation and keeps serving requests', { timeout: 2000 }, async context => {
  const external = {
    matches: model => model === 'fixture',
    async handle() { throw new Error('fixture generation failed'); },
  };
  const { proxy, received } = await fixture(context, (_request, response) => response.end('upstream fixture'), external);
  const failed = await fetch(proxy.url + '/v1internal:streamGenerateContent', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"fixture","request":{}}',
  });
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).error.code, 502);
  assert.equal(received.length, 0);

  const forwarded = await fetch(proxy.url + '/after-external-failure');
  assert.equal(forwarded.status, 200);
  assert.equal(await forwarded.text(), 'upstream fixture');
  assert.deepEqual(received.map(({ url }) => url), ['/after-external-failure']);
});

test('stops the upstream request when the client disconnects', async context => {
  let upstreamClosed;
  const closedUpstream = new Promise(resolve => { upstreamClosed = resolve; });
  const { proxy } = await fixture(context, (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: first\n\n');
    response.on('close', upstreamClosed);
  });
  const controller = new AbortController();
  const response = await fetch(proxy.url + '/v1internal:streamGenerateContent', {
    method: 'POST', body: '{}', signal: controller.signal });
  const reader = response.body.getReader();
  await reader.read();
  controller.abort();
  await closedUpstream;
});

test('persists usage from an interrupted external stream before closing the proxy', async context => {
  const external = {
    matches: model => model === 'fixture',
    async handle(_envelope, response) {
      const closed = once(response, 'close');
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: model working\n\n');
      await closed;
      await nextTurn();
      return {
        cancelled: true, postAttempts: 1, usageReports: 1, usage: { promptTokenCount: 10000 },
        shape: { system: 'sys', tools: 'tools', systemSections: [], toolList: [] },
      };
    },
  };
  const { proxy, inventoryFile, received } = await fixture(context, (_request, response) => response.end('{}'), external);
  const response = await fetch(proxy.url + '/v1internal:streamGenerateContent', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"fixture","request":{}}',
  });
  const reader = response.body.getReader();
  assert.equal(response.status, 200);
  assert.equal((await reader.read()).done, false);
  await proxy.close();
  assert.equal(received.length, 0);

  const [saved] = JSON.parse(fs.readFileSync(inventoryFile, 'utf8')).requests;
  assert.deepEqual(saved.statuses, { aborted: 1 });
  const [call] = saved.recentCalls;
  assert.deepEqual([call.cancelled, call.postAttempts, call.usageReports, call.promptTokens], [true, 1, 1, 10000]);
  const report = fs.readFileSync(path.join(path.dirname(inventoryFile), 'external-calls.jsonl'), 'utf8');
  assert.deepEqual(JSON.parse(report.trim().split('\n').at(-1)), { path: saved.path, ...call });
});

test('never forwards to a host named in the request line', async context => {
  const { proxy, received } = await fixture(context, (_request, response) => response.end('{}'));
  const port = new URL(proxy.url).port;
  for (const target of ['//example.invalid/path', 'http://example.invalid/path']) {
    const status = await new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port, method: 'GET', path: target }, response => {
        response.resume();
        resolve(response.statusCode);
      });
      request.on('error', reject);
      request.end();
    });
    assert.equal(status, 400);
  }
  assert.equal(received.length, 0);
});

test('rejects oversized catalogue and compressed experiment responses before rewriting', async context => {
  const cataloguePath = '/v1internal:fetchAvailableModels';
  const experimentsPath = '/v1internal:listExperiments';
  function* largeDocument() {
    const padding = Buffer.alloc(1024 * 1024, 0x20);
    for (let i = 0; i < 64; i++) yield padding;
    yield Buffer.from('{}');
  }
  const rewrite = context.mock.fn(document => document);
  const { proxy } = await fixture(context, (request, response) => {
    response.setHeader('content-type', 'application/json');
    const body = Readable.from(largeDocument());
    if (request.url === experimentsPath) {
      response.setHeader('content-encoding', 'gzip');
      body.pipe(createGzip()).pipe(response);
    } else {
      body.pipe(response);
    }
  }, { matches: () => false, rewriteCatalogue: rewrite, rewriteExperiments: rewrite });

  for (const path of [cataloguePath, experimentsPath]) {
    const response = await fetch(proxy.url + path, { method: 'POST', body: '{}' });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error.message, /proxy limit/);
    assert.deepEqual(proxy.inventory.snapshot().find(row => row.path === path).statuses, { 502: 1 });
  }
  assert.equal(rewrite.mock.callCount(), 0);
});

test('refuses requests from web pages, including rebound host names', async context => {
  const { proxy, received } = await fixture(context, (_request, response) => response.end('ok'));
  const { port } = new URL(proxy.url);
  const send = headers => new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port, path: '/v1internal:test', method: 'POST', headers }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject).end('{}');
  });
  assert.equal(await send({ origin: 'https://page.example.test', 'content-type': 'text/plain; x=json' }), 403);
  assert.equal(await send({ host: `rebound.example.test:${port}` }), 403);
  assert.equal(received.length, 0);
  assert.equal(await send({}), 200);
});

test('provides the generation envelope when selecting a local review route', async context => {
  const { isAutoReviewRequest } = require('../lab/auto-review.cjs');
  const envelope = { model: 'gemini-4-hydrogen-medium', request: {
    systemInstruction: { parts: [{ text: 'You are a command safety adjudicator.' }] },
    tools: [{ functionDeclarations: [{ name: 'submit_verdict', parameters: { properties: { reversible: { type: 'BOOLEAN' } } } }] }],
    contents: [],
  } };
  const { proxy, received } = await fixture(context, (_request, response) => response.end('{}'), {
    matches(model, value) {
      assert.equal(model, envelope.model);
      assert.deepEqual(value, envelope);
      return isAutoReviewRequest(value.request);
    },
    async handle(value, response) {
      assert.deepEqual(value, envelope);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end('data: {"response":{}}\n\n');
    },
  });
  const result = await fetch(proxy.url + '/v1internal:streamGenerateContent', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(envelope),
  });
  assert.equal(result.status, 200);
  assert.match(await result.text(), /response/);
  assert.equal(received.length, 0);
});

test('desktop pairs each Google request with its own SSE across external turns without changing wire bytes', async t => {
  const { gzipSync } = require('node:zlib');
  const message = value => 'data: ' + JSON.stringify({ response: value }) + '\r\n\r\n';
  const sse = cache => message({ usageMetadata: { promptTokenCount: 268794, ...cache } }) +
    message({ candidates: [{ finishReason: 'STOP' }] }) + 'data: [DONE]\r\n\r\n';
  const replies = [sse({ cachedContentTokenCount: 0 }), sse({ cachedContentTokenCount: 261000 }), sse({})];
  const external = { matches: id => id === 'agy-ext--exec-demo', handle: (_, res) => { res.end('local'); } };
  let calls = 0;
  const { proxy, received } = await fixture(t, (_req, res) => {
    const reply = gzipSync(replies[calls++]);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
    res.write(reply.subarray(0, 8));
    res.end(reply.subarray(8));
  }, external, { observeNativeCache: true });
  const path = '/v1internal:streamGenerateContent?alt=sse';
  const request = {
    labels: { cascade_id: 'private-case', trajectory_id: 'private-branch' }, sessionId: 'private-session',
    contents: [{ role: 'user', parts: [{ text: 'private-text ' + '测'.repeat(320000) }] }],
  };
  const nativeBodies = [];
  async function send(model) {
    const body = '  ' + JSON.stringify({ model, requestType: 'agent', project: 'private-project', request }) + '\n';
    if (!external.matches(model)) nativeBodies.push(Buffer.from(body));
    const reply = await fetch(proxy.url + path, {
      method: 'POST', body, headers: { 'content-type': 'application/json', authorization: 'Bearer private-test' },
    });
    return reply.text();
  }
  assert.equal(await send('gemini-neon-high'), replies[0]);
  assert.equal(await send('agy-ext--exec-demo'), 'local');
  request.contents.push({ role: 'model', parts: [{ text: 'done' }] });
  assert.equal(await send('gemini-neon-high'), replies[1]);
  request.contents[0].parts[0].text = 'revised';
  assert.equal(await send('gemini-neon-high'), replies[2]);
  assert.equal(calls, 3);
  assert.deepEqual(received.map(r => r.body), nativeBodies);
  assert.ok(received.every(r => r.headers.authorization === 'Bearer private-test'));
  const snapshots = proxy.inventory.snapshot();
  assert.doesNotMatch(JSON.stringify(snapshots), /private-/);
  const trace = snapshots.find(r => r.path + '?alt=sse' === path).nativeCacheCalls;
  assert.deepEqual(trace.map(r => r.cacheStatus), ['zero', 'hit', 'unreported']);
  assert.equal(trace[1].externalRequests, 1);
  assert.equal(trace[1].matchedContents, 1);
  assert.equal(trace[2].firstChangedContent, 1);
});

test('onNativeGeneration reports native prompt usage without polluting nativeCacheCalls', async context => {
  const message = value => 'data: ' + JSON.stringify({ response: value }) + '\r\n\r\n';
  const sse = message({ usageMetadata: { promptTokenCount: 230000, cachedContentTokenCount: 0 } })
    + message({ candidates: [{ finishReason: 'STOP' }] }) + 'data: [DONE]\r\n\r\n';
  const events = [];
  const { proxy } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse);
  }, { matches: () => false }, {
    observeNativeCache: true,
    onNativeGeneration: event => events.push(event),
  });
  const body = JSON.stringify({
    model: 'gemini-4-neon-high', requestType: 'agent', project: 'p1',
    request: {
      labels: { cascade_id: 'conv-google', trajectory_id: 't1' }, sessionId: 's1',
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    },
  });
  const response = await fetch(proxy.url + '/v1internal:streamGenerateContent?alt=sse', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer google-tok' }, body,
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(events, [{
    conversationId: 'conv-google', model: 'gemini-4-neon-high', requestType: 'agent',
    promptTokens: 230000, completed: true,
  }]);
  const row = proxy.inventory.snapshot().find(r => r.path === '/v1internal:streamGenerateContent');
  assert.equal(row.nativeCacheCalls.length, 1);
  assert.equal(row.nativeCacheCalls[0].promptTokens, 230000);
  assert.ok(row.nativeCacheCalls.every(Boolean));
});

test('onNativeGeneration callback does not record undefined nativeCacheCalls when native cache observation is off', async context => {
  const message = value => 'data: ' + JSON.stringify({ response: value }) + '\r\n\r\n';
  const sse = message({ usageMetadata: { promptTokenCount: 215000, cachedContentTokenCount: 0 } })
    + message({ candidates: [{ finishReason: 'STOP' }] }) + 'data: [DONE]\r\n\r\n';
  const events = [];
  const { proxy } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse);
  }, { matches: () => false }, { onNativeGeneration: event => events.push(event) });
  const body = JSON.stringify({
    model: 'gemini-4-neon-high', requestType: 'checkpoint', project: 'p1',
    request: {
      labels: { cascade_id: 'conv-google-2' }, sessionId: 's1',
      contents: [{ role: 'user', parts: [{ text: 'compact' }] }],
    },
  });
  const response = await fetch(proxy.url + '/v1internal:streamGenerateContent?alt=sse', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer google-tok' }, body,
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(events, [{
    conversationId: 'conv-google-2', model: 'gemini-4-neon-high', requestType: 'checkpoint',
    promptTokens: 215000, completed: true,
  }]);
  const row = proxy.inventory.snapshot().find(r => r.path === '/v1internal:streamGenerateContent');
  assert.equal(row.nativeCacheCalls, undefined);
});
