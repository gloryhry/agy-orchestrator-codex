'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { performance } = require('node:perf_hooks');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { generate } = require('../lab/provider.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const MINUTE = 60_000;
const chat = { model: 'fixture', baseUrl: 'https://model.example.test/v1' };
const subscription = { model: 'gpt-6.3-astra', authType: 'siwc' };

async function start(t, settings, geminiRest = false, paused = false) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const connection = { id: '0f1e2d3c-4b5a-4968-8776-655443322110', apiKey: 'test-key', ...settings };
  const { id: model } = variantsFor(connection)[0];
  let source;
  let cancelled = false;
  const post = mockUpstream(t, () => new Response(new ReadableStream({
    start(controller) { source = controller; },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, signatures: new SignatureStore(), generate,
  });
  const response = new PassThrough(paused ? { highWaterMark: 1 } : {});
  response.writeHead = status => {
    assert.equal(status, 200);
    response.headersSent = true;
  };
  const blocks = [];
  response.on('data', bytes => blocks.push(bytes.toString()));
  if (paused) response.pause();
  const request = { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };
  const result = route.handle({ model, request }, response, { geminiRest });
  await nextTurn();
  assert.equal(post.mock.callCount(), 1);
  async function send(event) {
    const data = event === '[DONE]' ? event : JSON.stringify(event);
    source.enqueue(Buffer.from('data: ' + data + '\n\n'));
    await nextTurn();
  }
  const close = () => { try { source.close(); } catch { /* already closed */ } };
  return { blocks, post, response, result, send, close, get cancelled() { return cancelled; } };
}

for (const heartbeat of [false, true]) {
  test(`a blocked host ${heartbeat ? 'heartbeat' : 'chunk'} cancels the provider after fifteen minutes without replay`, async t => {
    const run = await start(t, chat, heartbeat, true);
    if (heartbeat) t.mock.timers.tick(MINUTE);
    await run.send({ choices: [{ delta: { content: 'partial' } }] });
    assert.equal(run.response.writableNeedDrain, true);
    assert.equal(run.response.listenerCount('drain'), 1);
    if (heartbeat) assert.equal(run.response.writableLength, 4, 'no payload queued after a blocked heartbeat');
    t.mock.timers.tick(15 * MINUTE - 1);
    await nextTurn();
    assert.equal(run.response.destroyed, false);
    t.mock.timers.tick(1);
    await nextTurn();
    const call = await run.result;
    assert.equal(run.response.destroyed, true);
    assert.equal(run.response.listenerCount('drain'), 0);
    assert.equal(run.cancelled, true);
    assert.equal(run.post.mock.callCount(), 1);
    assert.equal(call.failed, true);
    assert.equal(call.cancelled, undefined);
    assert.equal(call.hostRetryHint, undefined);
    assert.deepEqual(call.transportFailures, [
      { attempt: 1, stage: 'host_write', code: 'HOST_WRITE_TIMEOUT', elapsedMs: 15 * MINUTE },
    ]);
  });
}

test('a host that resumes reading receives the pending payload once and clears its write deadline', async t => {
  const run = await start(t, chat, false, true);
  t.mock.timers.tick(MINUTE);
  t.mock.timers.tick(2 * MINUTE);
  await run.send({ choices: [{ delta: { content: 'partial' } }] });
  t.mock.timers.tick(12 * MINUTE);
  run.response.resume();
  await nextTurn();
  assert.equal(run.response.listenerCount('drain'), 0);
  t.mock.timers.tick(MINUTE);
  await run.send({ choices: [{ delta: { content: 'last' }, finish_reason: 'stop' }] });
  await run.send('[DONE]');
  const call = await run.result;
  assert.equal(call.failed, undefined);
  assert.equal(run.post.mock.callCount(), 1);
  assert.equal(run.blocks.filter(block => block.includes('partial')).length, 1);
  assert.match(run.blocks.join(''), /partial.*last.*STOP/s);
});

test('closing a blocked host immediately releases the drain wait and remains a cancellation', async t => {
  const run = await start(t, chat, false, true);
  await run.send({ choices: [{ delta: { content: 'partial' } }] });
  run.response.destroy();
  await nextTurn();
  const call = await run.result;
  assert.equal(run.cancelled, true);
  assert.equal(run.response.listenerCount('drain'), 0);
  t.mock.timers.tick(16 * MINUTE);
  assert.equal(call.cancelled, true);
  assert.equal(call.failed, undefined);
  assert.equal(call.transportFailures, undefined);
});

for (const [label, settings, geminiRest] of [
  ['Chat before first event', chat, false],
  ['ChatGPT subscription after partial output', subscription, true],
]) {
  test(`${label}: host keepalives cannot extend the fifteen-minute provider deadline`, async t => {
    const { blocks, post, response, result, send } = await start(t, settings, geminiRest);
    if (settings === subscription) {
      t.mock.timers.tick(6 * MINUTE);
      await send({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'partial' });
      assert.match(blocks.at(-1), /partial/);
    }
    t.mock.timers.tick(15 * MINUTE - 1);
    await nextTurn();
    assert.ok(blocks.includes('\r\n\r\n'));
    assert.equal(response.writableEnded, false);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(response.writableEnded, true);
    const call = await result;
    assert.equal(post.mock.callCount(), 1);
    assert.equal(call.failed, true);
    assert.equal(call.cancelled, undefined);
    assert.equal(call.hostRetryHint, undefined);
    assert.equal(call.durationMs, (settings === subscription ? 21 : 15) * MINUTE);
    assert.deepEqual(call.transportFailures.map(f => [f.stage, f.code, f.retry]),
      [['response_stream', 'MODEL_STREAM_IDLE_TIMEOUT', undefined]]);
    const block = blocks.at(-1);
    assert.match(block, geminiRest ? /^data: \{/ : /^\{/);
    const { error } = JSON.parse(geminiRest ? block.slice(6) : block);
    assert.equal(error.code, 400);
    assert.equal(error.status, 'FAILED_PRECONDITION');
    assert.match(error.message, /MODEL_STREAM_IDLE_TIMEOUT/);
  });
}

test('provider activity lets a single generation exceed fifteen minutes', async t => {
  const { blocks, post, result, send } = await start(t, chat);
  t.mock.timers.tick(14 * MINUTE);
  await send({ choices: [{ delta: { content: 'first' } }] });
  t.mock.timers.tick(14 * MINUTE);
  await send({ choices: [{ delta: { content: 'second' }, finish_reason: 'stop' }] });
  await send('[DONE]');
  const call = await result;
  assert.equal(post.mock.callCount(), 1);
  assert.equal(call.failed, undefined);
  assert.equal(call.cancelled, undefined);
  assert.match(blocks.join(''), /first.*second.*STOP/s);
});

test('Responses empty milestones and input-only usage cannot extend the fifteen-minute wait', async t => {
  const responses = { ...chat, wireApi: 'responses' };
  const run = await start(t, responses);
  const emptyEvents = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'empty-rs', summary: [], content: [] } },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'empty-msg', content: [] } },
    { type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', id: 'empty-call', name: 'fixture', arguments: '' } },
    { type: 'response.content_part.added', output_index: 1, content_index: 0, part: { type: 'output_text', text: '' } },
    { type: 'response.reasoning_summary_part.added', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: '' } },
    { type: 'response.reasoning_summary_part.done', output_index: 0, summary_index: 1, part: { type: 'summary_text', text: '' } },
    { type: 'response.output_text.done', item_id: 'empty-msg', content_index: 0, text: '' },
    { type: 'response.reasoning_text.done', item_id: 'empty-rs', content_index: 0, text: '' },
    { type: 'response.refusal.done', item_id: 'empty-msg', content_index: 1, refusal: '' },
    { type: 'response.function_call_arguments.done', item_id: 'empty-call', arguments: '' },
    { type: 'ping', delta: '', part: {}, item: {} },
  ];
  for (const event of emptyEvents) {
    t.mock.timers.tick(MINUTE);
    await run.send(event);
  }
  t.mock.timers.tick(MINUTE);
  await run.send({ type: 'response.in_progress', response: { status: 'in_progress',
    usage: { input_tokens: 1500, cache_read_input_tokens: 1200, total_tokens: 1500, output_tokens: 0 } } });
  t.mock.timers.tick(2 * MINUTE);
  await nextTurn();
  assert.equal(run.response.writableEnded, false);
  t.mock.timers.tick(MINUTE - 1);
  await nextTurn();
  assert.equal(run.response.writableEnded, false);
  t.mock.timers.tick(1);
  await nextTurn();
  assert.equal(run.response.writableEnded, true);
  const call = await run.result;
  assert.equal(run.cancelled, true);
  assert.equal(run.post.mock.callCount(), 1);
  assert.equal(call.failed, true);
  assert.equal(call.cancelled, undefined);
  assert.equal(call.hostRetryHint, undefined);
  assert.equal(call.durationMs, 15 * MINUTE);
  assert.deepEqual(call.transportFailures.map(f => [f.stage, f.code, f.retry]),
    [['response_stream', 'MODEL_STREAM_IDLE_TIMEOUT', undefined]]);
});

for (const [label, settings, snapshot, empty] of [
  ['Chat', chat, usage => ({ choices: [], usage }),
    { choices: [{ delta: { tool_calls: [{ index: 0, function: {} }] } }] }],
  ['Responses', subscription, usage => ({ type: 'response.in_progress', response: { usage } }),
    { type: 'ping', delta: {}, part: {}, item: {} }],
]) {
  test(`${label} renews the wait for increasing usage but not repeated counts or empty events`, async t => {
    const { response, send, post, result } = await start(t, settings);
    await send(snapshot({ input_tokens: 1500, output_tokens: 0 }));
    t.mock.timers.tick(14 * MINUTE);
    await send(snapshot({ output_tokens: 12 }));
    t.mock.timers.tick(14 * MINUTE);
    await send(snapshot({ input_tokens: 1500, output_tokens: 12 }));
    await send(snapshot({ output_tokens: 0 }));
    await send(snapshot({ output_tokens: 12 }));
    await send(snapshot({ output_tokens: 10 }));
    await send(empty);
    t.mock.timers.tick(MINUTE - 1);
    await nextTurn();
    assert.equal(response.writableEnded, false);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(response.writableEnded, true);
    const call = await result;
    assert.equal(call.transportFailures[0].code, 'MODEL_STREAM_IDLE_TIMEOUT');
    assert.equal(call.durationMs, 29 * MINUTE);
    assert.equal(call.usage.promptTokenCount, 1500);
    assert.equal(call.usage.outputTokenCount, 10, 'accounting keeps the corrected value');
    assert.equal(call.usageReports, 1);
    assert.equal(post.mock.callCount(), 1);
    assert.equal(call.hostRetryHint, undefined);
  });
}

for (const [label, settings, updates] of [
  ['Chat', { ...chat, wireApi: 'chat' }, [
    { choices: [], usage: { prompt_tokens: 1500, total_tokens: 1500 } },
    { choices: [], usage: { prompt_tokens: 1500, prompt_tokens_details: { cached_tokens: 1200 }, total_tokens: 2700 } },
  ]],
  ['Anthropic', { ...chat, wireApi: 'anthropic' }, [
    { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 1500, output_tokens: 0, total_tokens: 1500 } } },
    { type: 'message_delta', delta: {}, usage: { cache_read_input_tokens: 1200 } },
  ]],
  ['Gemini', { ...chat, wireApi: 'gemini' }, [
    { usageMetadata: { promptTokenCount: 1500, totalTokenCount: 1500 } },
    { usageMetadata: { promptTokenCount: 1500, cachedContentTokenCount: 1200, totalTokenCount: 2700 } },
  ]],
]) {
  test(`${label} input-only, cache, and total usage updates do not extend the fifteen-minute wait`, async t => {
    const run = await start(t, settings);
    t.mock.timers.tick(5 * MINUTE);
    await run.send(updates[0]);
    t.mock.timers.tick(5 * MINUTE);
    await run.send(updates[1]);
    t.mock.timers.tick(5 * MINUTE - 1);
    await nextTurn();
    assert.equal(run.response.writableEnded, false);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(run.response.writableEnded, true);
    const call = await run.result;
    assert.equal(run.cancelled, true);
    assert.equal(run.post.mock.callCount(), 1);
    assert.equal(call.failed, true);
    assert.equal(call.cancelled, undefined);
    assert.equal(call.hostRetryHint, undefined);
    assert.equal(call.durationMs, 15 * MINUTE);
    assert.deepEqual(call.transportFailures.map(f => [f.stage, f.code, f.retry]),
      [['response_stream', 'MODEL_STREAM_IDLE_TIMEOUT', undefined]]);
    assert.equal(call.usage.cachedContentTokenCount, 1200, 'usage accounting still records the cache update');
  });
}

test('subscription pre-header resets emit actual retry counts and clear once headers arrive', async t => {
  let posts = 0;
  mockUpstream(t, async () => {
    posts++;
    if (posts <= 2) {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET', syscall: 'read', message: 'read ECONNRESET' } });
    }
    return new Response([
      `data: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'OK' })}`,
      `data: ${JSON.stringify({ type: 'response.completed', response: {
        status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
      } })}`,
    ].join('\n\n') + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const connection = { id: '0f1e2d3c-4b5a-4968-8776-655443322110', apiKey: 'test-key', ...subscription };
  const { id: model } = variantsFor(connection)[0];
  const updates = [];
  let ended = false;
  const activity = {
    begin({ conversationId }) {
      assert.equal(conversationId, 'conv-retry');
      return { update(update) { updates.push(update); }, end() { ended = true; } };
    },
  };
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, signatures: new SignatureStore(),
    activity,
    generate: options => generate({ ...options, streamRetryDelay: 0 }),
  });
  const response = new PassThrough();
  response.writeHead = status => { response.statusCode = status; response.headersSent = true; };
  const blocks = [];
  response.on('data', bytes => blocks.push(bytes.toString()));
  const call = await route.handle({ model, cascadeId: 'conv-retry', request: {
    contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
  } }, response, { geminiRest: true });
  assert.equal(posts, 3);
  assert.equal(call.failed, undefined);
  assert.equal(ended, true);
  assert.deepEqual(updates, [
    { phase: 'retrying', retryCount: 1 },
    { phase: 'retrying', retryCount: 2 },
    { phase: 'waiting-model' },
    { phase: 'streaming' },
  ]);
  assert.match(blocks.join(''), /OK/);
});

test('subscription EOF after output_item.done over the replay deadline stops without a host 503', async t => {
  const run = await start(t, subscription, true);
  t.mock.timers.tick(5_000);
  await run.send({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'partial' });
  await run.send({ type: 'response.output_item.done', output_index: 0,
    item: { type: 'message', content: [{ type: 'output_text', text: 'partial' }] } });
  t.mock.timers.tick(898_000);
  run.close();
  await nextTurn();
  const call = await run.result;
  assert.equal(run.post.mock.callCount(), 1);
  assert.equal(call.failed, true);
  assert.equal(call.cancelled, undefined);
  assert.equal(call.hostRetryHint, undefined);
  const block = run.blocks.at(-1);
  const { error } = JSON.parse(block.slice(6));
  assert.equal(error.code, 400);
  assert.equal(error.status, 'FAILED_PRECONDITION');
  assert.match(error.message, /The model stream ended before a finish event/);
  assert.match(error.message, /last_event=response\.output_item\.done/);
  assert.match(error.message, /end=EOF/);
  assert.match(error.message, /本次等待较长，已停止自动重试/);
});

test('subscription EOF with no output after the replay deadline does not resend locally', async t => {
  const run = await start(t, subscription, true);
  t.mock.timers.tick(5 * MINUTE + 1_000);
  await run.send({ type: 'response.output_item.added', output_index: 0,
    item: { type: 'reasoning', id: 'rs_1', summary: [], content: [] } });
  run.close();
  await nextTurn();
  const call = await run.result;
  assert.equal(run.post.mock.callCount(), 1);
  assert.equal(call.failed, true);
  assert.equal(call.cancelled, undefined);
  assert.equal(call.hostRetryHint, undefined);
  const block = run.blocks.at(-1);
  const { error } = JSON.parse(block.slice(6));
  assert.equal(error.code, 400);
  assert.equal(error.status, 'FAILED_PRECONDITION');
  assert.match(error.message, /end=EOF/);
  assert.match(error.message, /本次等待较长，已停止自动重试/);
});

test('subscription partial stream EOF before the replay deadline still suggests host retry', async t => {
  const run = await start(t, subscription, true);
  await run.send({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'partial' });
  t.mock.timers.tick(5_000);
  run.close();
  await nextTurn();
  const call = await run.result;
  assert.equal(run.post.mock.callCount(), 1);
  assert.equal(call.failed, true);
  assert.equal(call.cancelled, undefined);
  assert.equal(call.hostRetryHint, true);
  const block = run.blocks.at(-1);
  const { error } = JSON.parse(block.slice(6));
  assert.equal(error.code, 503);
  assert.equal(error.status, 'UNAVAILABLE');
});

test('subscription replay deadline is five minutes and inherited by immediate host retries', async t => {
  let now = 100_000;
  t.mock.method(performance, 'now', () => now);
  const connection = { id: '0f1e2d3c-4b5a-4968-8776-655443322110', apiKey: 'test-key', ...subscription };
  const { id: model } = variantsFor(connection)[0];
  const advances = new Map([['boundary', 300_000]]);
  let inheritedCalls = 0;
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, signatures: new SignatureStore(),
    async generate({ request, onChunk }) {
      const prompt = request.contents[0].parts[0].text;
      await onChunk({ candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] } }] });
      if (prompt === 'inherited') now += ++inheritedCalls === 1 ? 120_000 : 180_001;
      else now += advances.get(prompt) || 0;
      throw Object.assign(new Error('Provider stream interrupted'), { code: 'ECONNRESET', transientStreamFailure: true });
    },
  });
  async function request(prompt) {
    const response = new PassThrough();
    response.writeHead = status => { response.statusCode = status; response.headersSent = true; };
    const blocks = [];
    response.on('data', bytes => blocks.push(bytes.toString()));
    const pending = route.handle({ model, request: { sessionId: 'same-session',
      contents: [{ role: 'user', parts: [{ text: prompt }] }] } }, response, { geminiRest: true });
    const call = await pending;
    return { call, blocks };
  }
  const boundary = await request('boundary');
  assert.equal(boundary.call.hostRetryHint, undefined);
  const boundaryError = JSON.parse(boundary.blocks.at(-1).slice(6)).error;
  assert.equal(boundaryError.code, 400);
  assert.match(boundaryError.message, /本次等待较长，已停止自动重试/);

  now = 200_000;
  const first = await request('inherited');
  assert.equal(first.call.hostRetryHint, true);
  now = 320_001;
  const second = await request('inherited');
  assert.equal(second.call.hostRetryHint, undefined);
  const secondError = JSON.parse(second.blocks.at(-1).slice(6)).error;
  assert.equal(secondError.code, 400);
  assert.match(secondError.message, /本次等待较长，已停止自动重试/);
});
