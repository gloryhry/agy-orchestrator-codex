'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { createWireCacheObserver, wireBody } = require('../lab/wire-cache-observer.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { Inventory } = require('../lab/cloud-inventory.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { generate } = require('../lab/provider.cjs');

test('wire history compares final messages, isolates sessions and preserves the baseline across retries and checkpoints', () => {
  const observe = createWireCacheObserver();
  function send(scope, input, requestType = 'agent', headers = {}, extra = {}) {
    const result = { requestType, generations: 1, postAttempts: 1 };
    const wire = observe(result, scope);
    const payload = { input, ...extra };
    assert.equal(wireBody(payload, headers, wire), JSON.stringify(payload));
    wire.post();
    wire.headers(new Headers({ 'request-id': 'private-request' }));
    result.postAttempts++;
    wire.post();
    const [a, b] = result.wire;
    assert.equal(a.id, b.id);
    assert.equal(b.attempt, 2);
    assert.ok(a.requestId);
    assert.equal(b.requestId, undefined);
    return a;
  }
  const input = [{ role: 'user', content: 'private-text' }, { type: 'function_call', arguments: 'private-args' }];
  const first = send('one', input);
  assert.equal(send('other', input).previous, undefined);
  const checkpoint = send('one', [input[0]], 'checkpoint');
  assert.equal(checkpoint.matched, 1);
  const next = send('one', [...input, { type: 'function_call_output', output: 'private-result' }]);
  assert.equal(next.previous, first.id);
  assert.equal(next.previousCount, 2);
  assert.equal(next.matched, 2);
  assert.deepEqual(next.prefixChanges, []);
  assert.notEqual(next.body, first.body);
  const changed = send('one', [input[0], { ...input[1], arguments: 'different' }]);
  assert.equal(changed.matched, 1);
  assert.deepEqual(changed.prefixChanges, ['history']);
  const auth = send('one', input, 'agent', { authorization: 'private-token' });
  assert.equal(auth.routing, first.routing);
  const routed = send('one', input, 'agent', { 'x-session-affinity': 'private-session' });
  assert.notEqual(routed.routing, first.routing);
  assert.deepEqual(routed.prefixChanges, ['routing']);
  assert.notEqual(send('one', input, 'agent', {}, { prompt_cache_key: 'private-key' }).routing, first.routing);
  assert.doesNotMatch(JSON.stringify([first, next, changed, auth, routed]), /private-/);
});

test('all input formats detect options, tool and history changes independently', () => {
  for (const field of ['messages', 'contents', 'input']) {
    const observe = createWireCacheObserver();
    const send = extra => {
      const result = { generations: 1, postAttempts: 1 };
      const wire = observe(result, 'session');
      wireBody({ [field]: [{ text: 'same' }], ...extra }, {}, wire);
      wire.post();
      return result.wire[0];
    };
    const before = send({});
    const changed = send({ tools: [{ name: 'test' }] });
    assert.notEqual(changed.tools, before.tools);
    assert.deepEqual(changed.prefixChanges, ['tools']);
    assert.notEqual(send({ max_tokens: 20 }).options, before.options);
    const after = send({ toolConfig: { mode: 'NONE' } });
    assert.equal(after.matched, 1);
    assert.notEqual(after.choice, before.choice);
    assert.equal(after.options, before.options);
  }
});

test('OpenCode Responses inventory distinguishes tool_choice changes, missing terminal usage and conflicting counters', async t => {
  const connection = { id: 'fixture', model: 'deepseek-v4.1-flash', baseUrl: 'https://opencode.ai/zen/go/v1',
    wireApi: 'responses', apiKey: 'private-api-key' };
  const sent = [];
  mockUpstream(t, (url, options) => {
    sent.push(JSON.parse(options.body));
    const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 90 };
    const response = { id: 'private-response', model: 'private-upstream', status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'private-reply' }] }] };
    if (sent.length > 1) response.usage = usage;
    const events = [{ type: 'response.created', response: { usage } }, { type: 'response.completed', response }];
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
      { headers: { 'x-upstream-provider': 'private-provider', 'x-request-id': 'private-request' } });
  });
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, generate,
    signatures: new SignatureStore(), stability: new PromptStability(),
  });
  const model = variantsFor(connection)[0].id;
  const inventory = new Inventory();
  for (const mode of ['AUTO', 'ANY']) {
    const res = new PassThrough().resume();
    res.writeHead = status => { res.statusCode = status; res.headersSent = true; };
    const request = {
      sessionId: 'private-session', contents: [{ role: 'user', parts: [{ text: 'private-message' }] }],
      tools: [{ functionDeclarations: [{ name: 'read_file' }] }], toolConfig: { functionCallingConfig: { mode } },
    };
    const result = await route.handle({ model, request, requestType: 'agent' }, res);
    assert.equal(res.statusCode, 200);
    inventory.externalCall('/generate', { ...result, model });
  }
  const calls = inventory.snapshot()[0].recentCalls;
  inventory.close();
  assert.ok(calls.every(call => typeof call.wire?.bodyIdentityHash === 'string'));
  const [a, b] = calls.map(call => call.wirePrefix[0]);
  assert.equal(sent[1].tool_choice, 'required');
  assert.equal(a.tools, b.tools);
  assert.equal(a.routing, b.routing);
  assert.notEqual(a.choice, b.choice);
  assert.equal(b.matched, sent[0].input.length);
  assert.equal(b.previous, a.id);
  assert.equal(a.terminalCachedTokens, null);
  assert.equal(b.terminalCachedTokens, 0);
  assert.equal(b.cacheConflict, true);
  assert.equal(b.cacheReports, 2);
  assert.ok(b.provider && b.requestId && b.responseId && b.model);
  assert.doesNotMatch(JSON.stringify(calls), /private-/);
});

test('records only numeric wire budgets and tracks truncated attempts separately', () => {
  const observe = createWireCacheObserver();
  for (const fields of [{ max_output_tokens: 8192 }, { max_tokens: 8192 },
    { max_completion_tokens: 8192 }, { generationConfig: { maxOutputTokens: 8192 } }]) {
    const result = { generations: 1, postAttempts: 1 };
    const wire = observe(result, 's');
    wireBody({ input: [], ...fields }, {}, wire);
    wire.post();
    wire.chunk({ candidates: [{ finishReason: 'MAX_TOKENS' }] });
    result.postAttempts++;
    wireBody({ input: [], max_output_tokens: 'private-value' }, {}, wire);
    wire.post();
    wire.chunk({ candidates: [{ finishReason: 'STOP' }] });
    assert.equal(result.wire[0].maxOutputTokens, 8192);
    assert.equal(result.wire[0].outputLimitReached, true);
    assert.equal(result.wire[1].maxOutputTokens, undefined);
    assert.equal(result.wire[1].outputLimitReached, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private-value/);
  }
});
