'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');

process.env.AGY_LAB_MODEL_IDLE_MINUTES = '5';
const { MODEL_IDLE_MINUTES, MODEL_IDLE_MS } = require('../lab/provider-transport.cjs');
const { responseFrames } = require('../lab/provider-stream.cjs');
const { requestProviderStream } = require('../lab/provider-wire.cjs');

const MINUTE = 60_000;

function mockClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
}

test('AGY_LAB_MODEL_IDLE_MINUTES applies to response headers and idle streams', async context => {
  mockClock(context);
  assert.equal(MODEL_IDLE_MINUTES, 5);
  assert.equal(MODEL_IDLE_MS, 5 * MINUTE);

  let headerAborted = false;
  const waitingHeaders = assert.rejects(requestProviderStream('https://model.example/v1/responses', {
    method: 'POST', signal: new AbortController().signal,
  }, {
    fetch: (_url, { signal }) => {
      signal.addEventListener('abort', () => { headerAborted = true; }, { once: true });
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  }, () => assert.fail('A stalled request has no response to consume')), /5 分钟内未收到响应头/);
  context.mock.timers.tick(5 * MINUTE - 1);
  await nextTurn();
  assert.equal(headerAborted, false);
  context.mock.timers.tick(1);
  await waitingHeaders;
  assert.equal(headerAborted, true);

  let source;
  let streamCancelled = false;
  const headers = Promise.withResolvers();
  const streaming = requestProviderStream('https://model.example/v1/responses', {
    method: 'POST', signal: new AbortController().signal,
  }, {
    fetch: async () => new Response(new ReadableStream({
      start(controller) { source = controller; },
      cancel() { streamCancelled = true; },
    }), { headers: { 'content-type': 'text/event-stream' } }),
    onResponseHeaders: headers.resolve,
  }, (response, _emit, providerIdle) => Array.fromAsync(responseFrames(response, { providerIdle })));
  await headers.promise;
  context.mock.timers.tick(2 * MINUTE);
  source.enqueue(Buffer.from('data: {"type":"response.in_progress","response":{"usage":{"input_tokens":10}}}\n\n'));
  await nextTurn();
  context.mock.timers.tick(3 * MINUTE - 1);
  await nextTurn();
  assert.equal(streamCancelled, false);
  context.mock.timers.tick(1);
  await assert.rejects(streaming, { code: 'MODEL_STREAM_IDLE_TIMEOUT' });
  assert.equal(streamCancelled, true);
});

test('AGY_LAB_MODEL_IDLE_MINUTES defaults to 15 and ignores invalid values without echoing them', () => {
  const transportPath = path.resolve(__dirname, '../lab/provider-transport.cjs');
  const inspect = raw => spawnSync(process.execPath, ['-e',
    `const m = require(${JSON.stringify(transportPath)}); process.stdout.write(JSON.stringify({ minutes: m.MODEL_IDLE_MINUTES, ms: m.MODEL_IDLE_MS }));`,
  ], {
    encoding: 'utf8',
    env: raw === undefined ? {} : { AGY_LAB_MODEL_IDLE_MINUTES: raw },
  });

  const unset = inspect(undefined);
  assert.equal(unset.status, 0, unset.stderr);
  assert.deepEqual(JSON.parse(unset.stdout), { minutes: 15, ms: 15 * MINUTE });
  assert.equal(unset.stderr, '');

  for (const invalid of ['2', '16', '5m', 'sentinel-value']) {
    const result = inspect(invalid);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { minutes: 15, ms: 15 * MINUTE });
    assert.match(result.stderr, /AGY_LAB_MODEL_IDLE_MINUTES/);
    assert.match(result.stderr, /15/);
    assert.doesNotMatch(result.stderr, new RegExp(invalid));
  }
});
