'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { postStream } = require('../lab/provider-transport.cjs');
const { generateResponses } = require('../lab/responses.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const readReset = () => new TypeError('fetch failed', {
  cause: { code: 'ECONNRESET', syscall: 'read', message: 'read ECONNRESET' },
});
const subscription = {
  connection: { authType: 'siwc', model: 'gpt-6.2-sol' },
  request: { contents: [{ role: 'user', parts: [{ text: 'Fixture' }] }] },
};

function stableFields(events) {
  return events.map(({ elapsedMs, ...fields }) => {
    assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0);
    return fields;
  });
}

test('subscription recovers from a pre-header read reset by resending only the same POST', async t => {
  const posts = [];
  const failures = [];
  const chunks = [];
  mockUpstream(t, async (_url, init) => {
    posts.push({ body: init.body, headers: { ...init.headers } });
    if (posts.length === 1) throw readReset();
    return new Response([
      'data: {"type":"response.output_text.delta","delta":"OK"}',
      'data: {"type":"response.completed","response":{"status":"completed","output":[]}}',
    ].join('\n\n') + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  await generateResponses({
    ...subscription, cache: { session: 'fixture-session' },
    onChunk: chunk => chunks.push(chunk), onTransportFailure: failure => failures.push(failure),
  });
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1], posts[0]);
  assert.deepEqual(chunks.flatMap(chunk => chunk.candidates.flatMap(item => item.content.parts)).map(part => part.text), ['OK']);
  assert.deepEqual(stableFields(failures), [
    { stage: 'awaiting_headers', code: 'ECONNRESET', syscall: 'read', retry: 'read_reset' },
  ]);
});

test('a failed subscription read-reset retry never starts a third POST', async t => {
  for (const terminal of [readReset(), new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED', syscall: 'connect' } })]) {
    await t.test(terminal.cause.code, async () => {
      const failures = [];
      let attempts = 0;
      await assert.rejects(postStream('https://example.test', {}, {
        avoidReplay: true,
        delay: 0,
        fetch: async () => { throw ++attempts === 1 ? readReset() : terminal; },
        onTransportFailure: error => failures.push(error),
      }), /已自动补试 1 次/);
      assert.equal(attempts, 2);
      assert.equal(failures.length, 2);
      assert.equal(failures[0].retry, 'read_reset');
      assert.equal(failures[1].retry, undefined);
      assert.equal(failures[1].code, terminal.cause.code);
    });
  }
});

test('subscription does not replay an ambiguous closed socket or expose its error text in diagnostics', async () => {
  const failures = [];
  let attempts = 0;
  await assert.rejects(postStream('https://example.test', {}, {
    avoidReplay: true,
    delay: 0,
    fetch: async () => {
      attempts++;
      throw new TypeError('fetch failed', { cause: {
        code: 'UND_ERR_SOCKET', message: 'fixture-private-message', address: 'fixture-private-address',
      } });
    },
    onTransportFailure: error => failures.push(error),
  }), /未自动重发/);
  assert.equal(attempts, 1);
  assert.deepEqual(stableFields(failures), [{ stage: 'awaiting_headers', code: 'UND_ERR_SOCKET' }]);
});

test('subscription cancellation during the read-reset delay does not send a retry', { timeout: 2000 }, async () => {
  const controller = new AbortController();
  let attempts = 0;
  const request = postStream('https://example.test', { signal: controller.signal }, {
    avoidReplay: true,
    delay: 10000,
    fetch: async () => { attempts++; throw readReset(); },
    onTransportFailure: () => setImmediate(() => controller.abort()),
  });
  await assert.rejects(request, { name: 'AbortError' });
  assert.equal(attempts, 1);
});

test('subscription reports an actual upstream HTTP error separately and does not resend it', async t => {
  const failures = [];
  const fetch = mockUpstream(t, async () => Response.json({ error: { message: 'Service unavailable' } }, { status: 503 }));
  await assert.rejects(generateResponses({
    ...subscription, onChunk() {}, onTransportFailure: error => failures.push(error),
  }), /HTTP 503/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(stableFields(failures), [{ stage: 'http_response', httpStatus: 503 }]);
});


test('stream cancellation keeps the caller reason instead of the socket error', async t => {
  const controller = new AbortController();
  const reason = new Error('fixture cancellation');
  const failures = [];
  const fetch = mockUpstream(t, async (_url, { signal }) => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"partial"}\n\n'));
      signal.addEventListener('abort', () => stream.error(new Error('aborted')), { once: true });
    },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  await assert.rejects(generateResponses({
    ...subscription, signal: controller.signal,
    onChunk() { controller.abort(reason); }, onTransportFailure: failure => failures.push(failure),
  }), error => error === reason);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(failures, []);
});
