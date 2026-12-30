'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');

delete process.env.AGY_LAB_MODEL_IDLE_MINUTES;
const modelIdle = require('../lab/model-idle.cjs');
const { requestProviderStream } = require('../lab/provider-wire.cjs');
const { responseFrames } = require('../lab/provider-stream.cjs');

const MINUTE = 60_000;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-model-idle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('stored idle timeout validates, persists atomically, recovers, and can be repaired', t => {
  const dir = tempDir(t);
  assert.equal(modelIdle.initModelIdle(dir).minutes, 15);
  assert.deepEqual(modelIdle.getModelIdleState(), {
    minutes: 15, savedMinutes: 15, envOverride: false,
    defaultMinutes: 15, minMinutes: 3, maxMinutes: 15,
    configInvalid: false, initialized: true,
  });

  const state = modelIdle.saveModelIdle(5);
  assert.equal(state.minutes, 5);
  assert.equal(state.savedMinutes, 5);
  const file = path.join(dir, modelIdle.FILE_NAME);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { minutes: 5 });
  assert.deepEqual(fs.readdirSync(dir), [modelIdle.FILE_NAME]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  for (const bad of [2, 16, 3.5, '5m', '', null, true, {}]) {
    assert.throws(() => modelIdle.saveModelIdle(bad), /3 至 15/);
  }
  assert.equal(modelIdle.getModelIdleSnapshot().minutes, 5);

  fs.writeFileSync(file, '{broken');
  assert.equal(modelIdle.initModelIdle(dir).minutes, 15);
  assert.equal(modelIdle.getModelIdleState().configInvalid, true);
  const repaired = modelIdle.saveModelIdle(7);
  assert.equal(repaired.configInvalid, false);
  assert.equal(repaired.minutes, 7);
  assert.equal(modelIdle.getModelIdleSnapshot().minutes, 7);
});

test('next request uses the saved timeout while an in-flight request keeps its snapshot', async t => {
  const dir = tempDir(t);
  modelIdle.initModelIdle(dir);
  modelIdle.saveModelIdle(5);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());

  let signal;
  const headers = Promise.withResolvers();
  const first = requestProviderStream('https://model.example/v1/responses', {
    method: 'POST', signal: new AbortController().signal,
  }, {
    idleTimeoutMs: modelIdle.getModelIdleSnapshot().timeoutMs,
    fetch: (_url, init) => {
      signal = init.signal;
      headers.resolve();
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    },
  }, () => assert.fail('stalled request has no response'));
  await headers.promise;
  modelIdle.saveModelIdle(3);
  t.mock.timers.tick(4 * MINUTE);
  await nextTurn();
  assert.equal(signal.aborted, false);
  const firstRejected = assert.rejects(first, /5 分钟内未收到响应头/);
  t.mock.timers.tick(MINUTE);
  await firstRejected;

  let secondAborted = false;
  const second = assert.rejects(requestProviderStream('https://model.example/v1/responses', {
    method: 'POST', signal: new AbortController().signal,
  }, {
    idleTimeoutMs: modelIdle.getModelIdleSnapshot().timeoutMs,
    fetch: (_url, init) => {
      init.signal.addEventListener('abort', () => { secondAborted = true; }, { once: true });
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    },
  }, () => assert.fail('stalled request has no response')), /3 分钟内未收到响应头/);
  t.mock.timers.tick(3 * MINUTE);
  await second;
  assert.equal(secondAborted, true);
});

test('stream idle timeout reports the configured minutes', async t => {
  const dir = tempDir(t);
  modelIdle.initModelIdle(dir);
  modelIdle.saveModelIdle(4);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());

  let cancelled = false;
  const headers = Promise.withResolvers();
  const consuming = requestProviderStream('https://model.example/v1/responses', {
    method: 'POST', signal: new AbortController().signal,
  }, {
    idleTimeoutMs: modelIdle.getModelIdleSnapshot().timeoutMs,
    fetch: async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'text/event-stream' } }),
    onResponseHeaders: headers.resolve,
  }, (response, _emit, providerIdle) => Array.fromAsync(responseFrames(response, { providerIdle })));
  await headers.promise;
  const expected = assert.rejects(consuming, /连续 4 分钟未返回有效数据/);
  t.mock.timers.tick(4 * MINUTE);
  await expected;
  assert.equal(cancelled, true);
});

function runModelIdle(dir, envValue) {
  const script = `
    const m = require(${JSON.stringify(path.resolve(__dirname, '../lab/model-idle.cjs'))});
    const dir = process.argv[1];
    m.initModelIdle(dir);
    const snapshot = m.getModelIdleSnapshot();
    const state = m.getModelIdleState();
    let saveError = null;
    try { m.saveModelIdle(9); } catch (error) { saveError = error.message; }
    process.stdout.write(JSON.stringify({ snapshot, state, saveError }));
  `;
  const env = { ...process.env };
  delete env.AGY_LAB_MODEL_IDLE_MINUTES;
  if (envValue !== undefined) env.AGY_LAB_MODEL_IDLE_MINUTES = envValue;
  return spawnSync(process.execPath, ['-e', script, dir], { encoding: 'utf8', env });
}

test('valid startup env overrides stored time; invalid env warns and uses stored time', t => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, modelIdle.FILE_NAME), JSON.stringify({ minutes: 7 }));

  const valid = runModelIdle(dir, '5');
  assert.equal(valid.status, 0, valid.stderr);
  const parsedValid = JSON.parse(valid.stdout);
  assert.equal(parsedValid.snapshot.minutes, 5);
  assert.equal(parsedValid.state.envOverride, true);
  assert.equal(parsedValid.state.savedMinutes, 7);
  assert.match(parsedValid.saveError, /AGY_LAB_MODEL_IDLE_MINUTES/);
  assert.equal(valid.stderr, '');

  const invalid = runModelIdle(dir, 'secret-invalid');
  assert.equal(invalid.status, 0, invalid.stderr);
  const parsedInvalid = JSON.parse(invalid.stdout);
  assert.equal(parsedInvalid.snapshot.minutes, 7);
  assert.equal(parsedInvalid.state.envOverride, false);
  assert.match(invalid.stderr, /AGY_LAB_MODEL_IDLE_MINUTES/);
  assert.match(invalid.stderr, /15/);
  assert.doesNotMatch(invalid.stderr, /secret-invalid/);
});
