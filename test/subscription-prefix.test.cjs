'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { requestFor } = require('../lab/responses.cjs');

const subscription = { authType: 'siwc', model: 'gpt-6.2-sol' };
const options = { sessionOnly: true, describeUnavailable: true, requestType: 'agent' };
const tools = ['read_file', 'enter_plan_mode'].map(name => ({ name }));
const initialRules = 'Keep edits small.\n\nMode: execute.';
const updatedRules = 'Keep edits small.\n\nMode: plan.';

function message(role, text) {
  return { role, parts: [{ text }] };
}

function request(contents, rules) {
  const fragments = Array.isArray(rules) ? rules : [rules];
  return {
    sessionId: 'conversation',
    systemInstruction: { parts: fragments.map(text => ({ text })) },
    tools: [{ functionDeclarations: tools }],
    contents,
  };
}

function emit(stability, input, settings = options) {
  const prepared = stability.apply('connection', input, settings);
  const wire = requestFor(subscription, prepared.request, 'high', { historyUpdates: prepared.historyUpdates });
  return { prepared, wire };
}

test('subscription retains the final Responses prefix after changes to ignored model parts and JSON key order', () => {
  const longHistory = 'Historical output with no edits. '.repeat(4000);
  const contents = [
    message('user', 'Inspect the files.'),
    message('model', longHistory),
    { role: 'model', parts: [{ functionCall: { id: 'call-1', name: 'read_file', args: { path: 'file', end: 30 } } }] },
    { role: 'model', parts: [{ functionResponse: { id: 'call-1', name: 'read_file', response: { a: 'x', b: 'y' } } }] },
  ];
  const continued = [...contents, message('user', 'Review the plan.')];
  const stability = new PromptStability();
  emit(stability, request(contents, initialRules));
  const { wire: previous } = emit(stability, request(continued, updatedRules));

  const upcoming = [
    continued[0],
    {
      parts: [{ thought: true, text: 'Ignored private reasoning.' }, { thoughtSignature: 'standalone-signature' }, ...contents[1].parts],
      role: 'model',
    },
    { role: 'model', parts: [{ functionCall: { args: { end: 30, path: 'file' }, name: 'read_file', id: 'call-1' } }] },
    { role: 'model', parts: [{ functionResponse: { response: { b: 'y', a: 'x' }, name: 'read_file', id: 'call-1' } }] },
    ...continued.slice(contents.length),
    message('model', 'Plan ready.'),
    message('user', 'Continue.'),
  ];
  const next = request(upcoming, updatedRules);
  const nextOriginal = structuredClone(next);
  const checkpoint = emit(stability, next, { ...options, requestType: 'checkpoint' });
  const resumed = emit(stability, next);
  for (const { prepared, wire } of [checkpoint, resumed]) {
    assert.deepEqual(prepared.diagnostics, { contentsCount: upcoming.length, matchedPrefixCount: continued.length });
    assert.deepEqual(wire.input.slice(0, previous.input.length), previous.input);
    assert.deepEqual(wire.tools, previous.tools);
    assert.equal(wire.input.at(-1).content, 'Continue.');
  }
  assert.deepEqual(next, nextOriginal);
  // Chat Completions retain plain reasoning. Preserve the separate non-subscription behavior.
  const chatStability = new PromptStability();
  emit(chatStability, request(contents, initialRules), {});
  emit(chatStability, request(continued, updatedRules), {});
  assert.equal(emit(chatStability, next, {}).prepared.diagnostics.stabilityResetReason, 'rewind_failed');
});

test('subscription system text fragmentation does not emit a redundant instructions update', () => {
  const longRules = 'Keep every existing test fixture. '.repeat(1800).trimEnd();
  const rules = [initialRules, longRules].join('\n\n');
  const contents = [message('user', 'Inspect the files.')];
  const stability = new PromptStability();
  const first = emit(stability, request(contents, rules));
  const onward = [...contents, message('model', 'Read the files.'), message('user', 'Continue.')];
  const refragmented = emit(stability, request(onward, [rules.slice(0, 28000), rules.slice(28000)]));
  assert.deepEqual(refragmented.prepared.historyUpdates, []);
  assert.deepEqual(refragmented.wire.input.slice(0, first.wire.input.length), first.wire.input);
  const replanned = emit(stability, request([...onward, message('model', 'Ready.')], [updatedRules, '\n\n', longRules]));
  assert.equal(replanned.prepared.historyUpdates.length, 1);
  assert.match(replanned.wire.input.at(-1).content, /Mode: plan\./);
  assert.doesNotMatch(replanned.wire.input.at(-1).content, /existing test fixture/);
});

test('subscription distinguishes real changes to visible history, roles, tool results and attached reasoning', () => {
  const signature = encryptedContent => Buffer.from('agy-openai-reasoning-v1:' + JSON.stringify({
    call: { type: 'function_call', call_id: 'call-1', name: 'read_file', arguments: '{}' },
    prefix: [{ type: 'reasoning', encrypted_content: encryptedContent }],
  })).toString('base64');
  const contents = [
    message('user', 'Inspect the files.'),
    message('model', 'Read the files.'),
    {
      role: 'model',
      parts: [{
        functionCall: { name: 'read_file', id: 'call-1', args: {} }, thoughtSignature: signature('previous'),
      }],
    },
    { role: 'model', parts: [{ functionResponse: { id: 'call-1', name: 'read_file', response: { values: ['a', 'b'] } } }] },
  ];
  for (const modify of [
    next => { next[1].parts[0].text = 'Read these different files.'; },
    next => { next[1].role = 'user'; },
    next => { next[2].parts[0].thoughtSignature = signature('changed'); },
    next => { next[3].parts[0].functionResponse.response.values.reverse(); },
  ]) {
    const stability = new PromptStability();
    emit(stability, request(contents, initialRules));
    const next = structuredClone(contents);
    modify(next);
    const changed = emit(stability, request(next, updatedRules));
    assert.equal(changed.prepared.diagnostics.stabilityResetReason, 'rewind_failed');
    assert.match(changed.wire.input[0].content, /Mode: plan\./);
    assert.notDeepEqual(requestFor(subscription, request(contents, initialRules), 'high').input.slice(1),
      requestFor(subscription, request(next, initialRules), 'high').input.slice(1));
  }
});
