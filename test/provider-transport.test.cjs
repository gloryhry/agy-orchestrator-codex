'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { postStream } = require('../lab/provider-transport.cjs');
const { generate } = require('../lab/provider.cjs');
const { generateResponses } = require('../lab/responses.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const readReset = () => new TypeError('fetch failed', {
  cause: { code: 'ECONNRESET', syscall: 'read', message: 'read ECONNRESET' },
});
const hangUpReset = () => new TypeError('fetch failed', {
  cause: { code: 'ECONNRESET', message: 'socket hang up' },
});
const connectRefused = () => new TypeError('fetch failed', {
  cause: { code: 'ECONNREFUSED', syscall: 'connect', message: 'connect ECONNREFUSED' },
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
    ...subscription, cache: { session: 'fixture-session' }, streamRetryDelay: 0,
    onChunk: chunk => chunks.push(chunk), onTransportFailure: failure => failures.push(failure),
  });
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1], posts[0]);
  assert.deepEqual(chunks.flatMap(chunk => chunk.candidates.flatMap(item => item.content.parts)).map(part => part.text), ['OK']);
  assert.deepEqual(stableFields(failures), [
    { stage: 'awaiting_headers', code: 'ECONNRESET', syscall: 'read', retry: 'read_reset' },
  ]);
});

test('subscription stops after two retries for persistent pre-header read resets', async () => {
  const failures = [];
  let attempts = 0;
  await assert.rejects(postStream('https://example.test', {}, {
    avoidReplay: true,
    delay: 0,
    fetch: async () => { attempts++; throw readReset(); },
    onTransportFailure: error => failures.push(error),
  }), /已自动补试 2 次/);
  assert.equal(attempts, 3);
  assert.deepEqual(stableFields(failures), [
    { stage: 'awaiting_headers', code: 'ECONNRESET', syscall: 'read', retry: 'read_reset' },
    { stage: 'awaiting_headers', code: 'ECONNRESET', syscall: 'read', retry: 'read_reset' },
    { stage: 'awaiting_headers', code: 'ECONNRESET', syscall: 'read' },
  ]);
});

for (const [label, options, readRetry] of [
  ['subscription', () => ({ avoidReplay: true }), 'read_reset'],
  ['API', () => ({ retryBudget: { postSend: 0 } }), 'before_response'],
]) {
  test(`${label} retains five connection retries after two read resets`, async () => {
    const failures = [];
    const errors = [readReset(), readReset(), ...Array.from({ length: 5 }, connectRefused)];
    const ok = { ok: true };
    let attempts = 0;
    const response = await postStream('https://example.test', {}, {
      ...options(), delay: 0,
      fetch: async () => { attempts++; if (errors.length) throw errors.shift(); return ok; },
      onTransportFailure: error => failures.push(error),
    });
    assert.equal(response, ok);
    assert.equal(attempts, 8);
    assert.deepEqual(stableFields(failures), [
      ...Array.from({ length: 2 }, () => ({ stage: 'awaiting_headers', code: 'ECONNRESET', syscall: 'read', retry: readRetry })),
      ...Array.from({ length: 5 }, () => ({ stage: 'connect', code: 'ECONNREFUSED', syscall: 'connect', retry: 'connect' })),
    ]);
  });

  test(`${label} still stops on a third read reset after a connection failure`, async () => {
    const failures = [];
    const errors = [readReset(), readReset(), connectRefused(), readReset()];
    let attempts = 0;
    await assert.rejects(postStream('https://example.test', {}, {
      ...options(), delay: 0,
      fetch: async () => { attempts++; throw errors.shift(); },
      onTransportFailure: error => failures.push(error),
    }), /已自动补试 2 次/);
    assert.equal(attempts, 4);
    assert.deepEqual(stableFields(failures), [
      { stage: 'awaiting_headers', code: 'ECONNRESET', syscall: 'read', retry: readRetry },
      { stage: 'awaiting_headers', code: 'ECONNRESET', syscall: 'read', retry: readRetry },
      { stage: 'connect', code: 'ECONNREFUSED', syscall: 'connect', retry: 'connect' },
      { stage: 'awaiting_headers', code: 'ECONNRESET', syscall: 'read' },
    ]);
  });
}

test('exhausted connection retries do not report a post-send failure', async () => {
  let attempts = 0;
  await assert.rejects(postStream('https://example.test', {}, {
    avoidReplay: true, delay: 0,
    fetch: async () => { if (++attempts <= 2) throw readReset(); throw connectRefused(); },
  }), error => {
    assert.match(error.message, /ECONNREFUSED/);
    assert.doesNotMatch(error.message, /断连后已自动补试/);
    return true;
  });
  assert.equal(attempts, 8);
});

for (const [label, makeReset, expectedRetry] of [
  ['socket hang up', hangUpReset, 'before_response'],
  ['read reset', readReset, 'read_reset'],
]) {
  test(`subscription stops after two slow ${label} pre-header resets instead of issuing a third POST`, async t => {
    let now = 1_000;
    t.mock.method(performance, 'now', () => now);
    const failures = [];
    let attempts = 0;
    await assert.rejects(postStream('https://example.test', {}, {
      avoidReplay: true, delay: 0,
      fetch: async () => { attempts++; now += 107_000; throw makeReset(); },
      onTransportFailure: failure => failures.push(failure),
    }), error => {
      assert.match(error.message, /ECONNRESET/);
      assert.match(error.message, /已自动补试 1 次/);
      assert.match(error.message, /多次等待响应头时连接被重置/);
      assert.match(error.message, /首包等待限制/);
      return true;
    });
    assert.equal(attempts, 2);
    assert.deepEqual(failures.map(failure => failure.elapsedMs), [107_000, 107_000]);
    const syscall = label === 'read reset' ? { syscall: 'read' } : {};
    assert.deepEqual(stableFields(failures), [
      { stage: 'awaiting_headers', code: 'ECONNRESET', ...syscall, retry: expectedRetry },
      { stage: 'awaiting_headers', code: 'ECONNRESET', ...syscall },
    ]);
  });

  test(`subscription recovers from one slow ${label} pre-header reset`, async t => {
    let now = 1_000;
    t.mock.method(performance, 'now', () => now);
    const failures = [];
    const ok = { ok: true };
    let attempts = 0;
    const response = await postStream('https://example.test', {}, {
      avoidReplay: true, delay: 0,
      fetch: async () => {
        attempts++;
        if (attempts === 1) { now += 107_000; throw makeReset(); }
        return ok;
      },
      onTransportFailure: failure => failures.push(failure),
    });
    assert.equal(response, ok);
    assert.equal(attempts, 2);
    const syscall = label === 'read reset' ? { syscall: 'read' } : {};
    assert.deepEqual(stableFields(failures), [
      { stage: 'awaiting_headers', code: 'ECONNRESET', ...syscall, retry: expectedRetry },
    ]);
  });
}

test('API and fast subscription resets keep their existing retry counts after long waits', async t => {
  let now = 1_000;
  t.mock.method(performance, 'now', () => now);
  const apiAttempts = [];
  await assert.rejects(postStream('https://example.test', {}, {
    retryBudget: { postSend: 0 }, delay: 0,
    fetch: async () => { now += 107_000; apiAttempts.push(now); throw hangUpReset(); },
  }), error => {
    assert.doesNotMatch(error.message, /多次等待响应头时连接被重置/);
    assert.match(error.message, /已自动补试 2 次/);
    return true;
  });
  assert.equal(apiAttempts.length, 3);

  const fastAttempts = [];
  await assert.rejects(postStream('https://example.test', {}, {
    avoidReplay: true, delay: 0,
    fetch: async () => { now += 50; fastAttempts.push(now); throw readReset(); },
  }), error => {
    assert.doesNotMatch(error.message, /多次等待响应头时连接被重置/);
    assert.match(error.message, /已自动补试 2 次/);
    return true;
  });
  assert.equal(fastAttempts.length, 3);
});

test('subscription retries an ambiguous closed socket, but does not retry a certificate error', async () => {
  const failures = [];
  let attempts = 0;
  await assert.rejects(postStream('https://example.test', {}, {
    avoidReplay: true,
    delay: 0,
    fetch: async () => {
      const code = ++attempts === 1 ? 'UND_ERR_SOCKET' : 'CERT_HAS_EXPIRED';
      throw new TypeError('fetch failed', { cause: {
        code, message: 'fixture-private-message', address: 'fixture-private-address',
      } });
    },
    onTransportFailure: error => failures.push(error),
  }), /CERT_HAS_EXPIRED/);
  assert.equal(attempts, 2);
  assert.deepEqual(stableFields(failures), [
    { stage: 'awaiting_headers', code: 'UND_ERR_SOCKET', retry: 'before_response' },
    { stage: 'awaiting_headers', code: 'CERT_HAS_EXPIRED' },
  ]);
});

function resetDuringBody() {
  return new Response(new ReadableStream({
    start(stream) { stream.error(readReset().cause); },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

const headerReset = { stage: 'awaiting_headers', code: 'ECONNRESET', syscall: 'read' };
const bodyReset = { stage: 'response_stream', code: 'ECONNRESET', syscall: 'read', httpStatus: 200 };
for (const [label, connection, run, path, expectedFailures] of [
  ['ChatGPT subscription', subscription.connection, generateResponses, '/v1/responses', [
    { ...headerReset, retry: 'read_reset' }, { ...bodyReset, retry: 'stream_reset' }, headerReset,
  ]],
  ['Responses API', { baseUrl: 'https://api.openai.com/v1', model: 'fixture' }, generateResponses, '/v1/responses', [
    { ...bodyReset, retry: 'stream_reset' }, { ...headerReset, retry: 'before_response' }, bodyReset,
  ]],
  ['Chat Completions API', { baseUrl: 'https://provider.example/v1', model: 'fixture', wireApi: 'chat' }, generate, '/v1/chat/completions', [
    { ...bodyReset, retry: 'stream_reset' }, { ...headerReset, retry: 'before_response' }, bodyReset,
  ]],
  ['Anthropic Messages API', { baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5', wireApi: 'anthropic' }, generate, '/v1/messages', [
    { ...bodyReset, retry: 'stream_reset' }, { ...headerReset, retry: 'before_response' }, bodyReset,
  ]],
  ['Gemini REST API', { baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-pro', wireApi: 'gemini' }, generate, '/v1beta/models/gemini-2.5-pro:streamGenerateContent', [
    { ...bodyReset, retry: 'stream_reset' }, { ...headerReset, retry: 'before_response' }, bodyReset,
  ]],
]) {
  test(`${label} shares two retries between pre-header and body resets`, async t => {
    const failures = [];
    let posts = 0;
    mockUpstream(t, url => {
      assert.equal(new URL(url).pathname, path);
      const expected = expectedFailures[posts++];
      assert.ok(expected, 'no POST is allowed after both retries');
      if (expected.stage === 'awaiting_headers') throw readReset();
      return resetDuringBody();
    });
    await assert.rejects(run({
      connection, request: subscription.request, streamRetryDelay: 0,
      onChunk() { assert.fail('no chunk should escape from a broken stream'); },
      onTransportFailure: error => failures.push(error),
    }), expectedFailures.at(-1).stage === 'response_stream' ? { transientStreamFailure: true } : /ECONNRESET/);
    assert.equal(posts, 3);
    assert.deepEqual(stableFields(failures), expectedFailures);
  });
}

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

test('subscription cancellation during the stream retry delay does not send a retry', { timeout: 2000 }, async t => {
  const controller = new AbortController();
  const reason = new Error('fixture retry cancellation');
  const failures = [];
  const fetch = mockUpstream(t, resetDuringBody);
  await assert.rejects(generateResponses({
    ...subscription, signal: controller.signal, streamRetryDelay: 10000, onChunk() {},
    onTransportFailure(error) {
      failures.push(error);
      setImmediate(() => controller.abort(reason));
    },
  }), error => error === reason || (error.name === 'AbortError' && error.cause === reason));
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(failures.map(error => error.retry), ['stream_reset']);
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
