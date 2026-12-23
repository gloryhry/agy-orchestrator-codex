'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { requestFor } = require('../lab/responses.cjs');
const { requestFor: chatRequestFor } = require('../lab/provider.cjs');
const { chatReasoningSignatureFor } = require('../lab/provider-wire.cjs');

const subscription = { authType: 'siwc', model: 'gpt-6.2-sol' };
const compatibleChat = { baseUrl: 'https://gateway.example/v1', model: 'gpt-6.2-sol' };
const compatibleResponses = { baseUrl: 'https://gateway.example/v1', wireApi: 'responses', model: 'gpt-6.2-sol' };
const options = { ignorePlainThoughts: true, describeUnavailable: true, requestType: 'agent' };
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

function emit(stability, input, settings = options, connection = subscription) {
  const prepared = stability.apply('connection', input, settings);
  const build = settings.ignorePlainThoughts === false ? chatRequestFor : requestFor;
  const wire = build(connection, prepared.request, 'high', { historyUpdates: prepared.historyUpdates });
  return { prepared, wire };
}

test('Responses and Chat Completions retain prefixes across ignored model parts and JSON key order', () => {
  const longHistory = 'Historical output with no edits. '.repeat(4000);
  const contents = [
    message('user', 'Inspect the files.'),
    message('model', longHistory),
    { role: 'model', parts: [{ functionCall: { id: 'call-1', name: 'read_file', args: { path: 'file', end: 30 } } }] },
    { role: 'model', parts: [{ functionResponse: { id: 'call-1', name: 'read_file', response: { a: 'x', b: 'y' } } }] },
  ];
  const continued = [...contents, message('user', 'Review the plan.')];
  const upcomingWithTextThought = [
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
  for (const connection of [subscription, compatibleResponses]) {
    const stability = new PromptStability();
    emit(stability, request(contents, initialRules), options, connection);
    const { wire: previous } = emit(stability, request(continued, updatedRules), options, connection);
    const next = request(upcomingWithTextThought, updatedRules);
    const nextOriginal = structuredClone(next);
    const checkpoint = emit(stability, next, { ...options, requestType: 'checkpoint' }, connection);
    const resumed = emit(stability, next, options, connection);
    for (const { prepared, wire } of [checkpoint, resumed]) {
      assert.deepEqual(prepared.diagnostics, { contentsCount: upcomingWithTextThought.length, matchedPrefixCount: continued.length });
      assert.deepEqual(wire.input.slice(0, previous.input.length), previous.input);
      assert.deepEqual(wire.tools, previous.tools);
      assert.equal(wire.input.at(-1).content, 'Continue.');
    }
    assert.deepEqual(next, nextOriginal);
  }

  // Chat Completions drops standalone thought signatures and `functionCall.thoughtSignature`,
  // canonicalizes nested attachments/array tool responses, and only resets when plain text
  // reasoning (`reasoning_content`) actually changes.
  const chatOptions = { ignorePlainThoughts: false, describeUnavailable: true, requestType: 'agent' };
  const chatStability = new PromptStability();
  const chatBaseContents = [
    ...contents,
    { role: 'user', parts: [{ inlineData: { mimeType: 'text/plain', data: Buffer.from('note').toString('base64') } }] },
    { role: 'model', parts: [{ functionCall: { id: 'call-2', name: 'read_file', args: { path: 'arr' } }, thoughtSignature: 'sig-a' }] },
    { role: 'model', parts: [{ functionResponse: { id: 'call-2', name: 'read_file', response: { items: [{ b: 2, a: 1 }] } } }] },
  ];
  const chatContinued = [...chatBaseContents, message('user', 'Review the plan.')];
  emit(chatStability, request(chatBaseContents, initialRules), chatOptions, compatibleChat);
  const { wire: chatPrevious } = emit(chatStability, request(chatContinued, updatedRules), chatOptions, compatibleChat);
  const chatStableUpcoming = [
    chatContinued[0],
    { parts: [{ thoughtSignature: 'standalone-signature' }, ...contents[1].parts], role: 'model' },
    upcomingWithTextThought[2],
    upcomingWithTextThought[3],
    { role: 'user', parts: [{ inlineData: { data: Buffer.from('note').toString('base64'), mimeType: 'text/plain' } }] },
    { role: 'model', parts: [{ functionCall: { id: 'call-2', name: 'read_file', args: { path: 'arr' } }, thoughtSignature: 'sig-b' }] },
    { role: 'model', parts: [{ functionResponse: { id: 'call-2', name: 'read_file', response: { items: [{ a: 1, b: 2 }] } } }] },
    ...chatContinued.slice(chatBaseContents.length),
    message('model', 'Plan ready.'),
    message('user', 'Continue.'),
  ];
  const chatResumed = emit(chatStability, request(chatStableUpcoming, updatedRules), chatOptions, compatibleChat);
  assert.deepEqual(chatResumed.prepared.diagnostics, { contentsCount: chatStableUpcoming.length, matchedPrefixCount: chatContinued.length });
  assert.deepEqual(chatResumed.wire.messages.slice(0, chatPrevious.messages.length), chatPrevious.messages);
  assert.equal(
    emit(chatStability, request(upcomingWithTextThought, updatedRules), chatOptions, compatibleChat).prepared.diagnostics.stabilityResetReason,
    'rewind_failed',
  );
});

test('system text fragmentation does not emit a redundant instructions update on any protocol', () => {
  const longRules = 'Keep every existing test fixture. '.repeat(1800).trimEnd();
  const rules = [initialRules, longRules].join('\n\n');
  const contents = [message('user', 'Inspect the files.')];
  const onward = [...contents, message('model', 'Read the files.'), message('user', 'Continue.')];
  for (const [settings, connection] of [
    [options, subscription],
    [options, compatibleResponses],
    [{ ignorePlainThoughts: false, describeUnavailable: true, requestType: 'agent' }, compatibleChat],
  ]) {
    const stability = new PromptStability();
    const entries = wire => wire.messages ?? wire.input;
    const first = emit(stability, request(contents, rules), settings, connection);
    const refragmented = emit(stability, request(onward, [rules.slice(0, 28000), rules.slice(28000)]), settings, connection);
    assert.deepEqual(refragmented.prepared.historyUpdates, []);
    assert.deepEqual(entries(refragmented.wire).slice(0, entries(first.wire).length), entries(first.wire));
    const replanned = emit(stability, request([...onward, message('model', 'Ready.')], [updatedRules, '\n\n', longRules]), settings, connection);
    assert.equal(replanned.prepared.historyUpdates.length, 1);
    assert.match(entries(replanned.wire).at(-1).content, /Mode: plan\./);
    assert.doesNotMatch(entries(replanned.wire).at(-1).content, /existing test fixture/);
  }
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


test('ignored model thoughts on split parallel results preserve the tool batch and prefix on Responses and Chat', () => {
  const baseContents = [
    message('user', 'Inspect both files.'),
    { role: 'model', parts: [
      { functionCall: { id: 'call-a', name: 'read_file', args: { path: 'a', end: 30 } } },
      { functionCall: { id: 'call-b', name: 'read_file', args: { path: 'b', end: 30 } } },
    ] },
    { role: 'model', parts: [{ functionResponse: { id: 'call-a', name: 'read_file', response: { b: 'y', a: 'x' } } }] },
    { role: 'model', parts: [{ functionResponse: { id: 'call-b', name: 'read_file', response: { ok: true } } }] },
  ];
  const continued = [...baseContents, message('user', 'Review both outputs.')];
  for (const [connection, extraPart, settings] of [
    [subscription, { thoughtSignature: 'standalone-signature' }, options],
    [compatibleResponses, { thought: true, text: 'Ignored private reasoning.' }, options],
    [compatibleResponses, { thoughtSignature: 'standalone-signature' }, options],
    [compatibleChat, { thoughtSignature: 'standalone-signature' }, { ...options, ignorePlainThoughts: false }],
  ]) {
    const stability = new PromptStability();
    emit(stability, request(baseContents, initialRules), settings, connection);
    const { wire: previous } = emit(stability, request(continued, updatedRules), settings, connection);
    const mutated = request([
      ...baseContents.slice(0, 2),
      { ...baseContents[2], parts: [extraPart, ...baseContents[2].parts] },
      ...baseContents.slice(3),
      continued.at(-1),
    ], updatedRules);
    const resumed = emit(stability, mutated, settings, connection);
    assert.deepEqual(resumed.prepared.diagnostics, { contentsCount: continued.length, matchedPrefixCount: continued.length });
    assert.deepEqual(resumed.wire, previous);
    const outputs = connection === compatibleChat
      ? resumed.wire.messages.filter(item => item.role === 'tool').map(item => item.tool_call_id)
      : resumed.wire.input.filter(item => item.type === 'function_call_output').map(item => item.call_id);
    assert.deepEqual(outputs, ['call-a', 'call-b']);
    if (connection === compatibleChat) {
      assert.equal(resumed.wire.messages.some(item => typeof item.content === 'string' && item.content.includes('could not establish')), false);
    }
  }
});

test('Chat Completions stability treats restored reasoning_content like plain thought text', () => {
  const chatOptions = { ignorePlainThoughts: false, describeUnavailable: true, requestType: 'agent' };
  const signature = chatReasoningSignatureFor('先读取文件确认配置');
  const baseContents = [
    message('user', 'Inspect config.'),
    { role: 'model', parts: [{ text: '先读取文件确认配置', thought: true }, { functionCall: { id: 'call-1', name: 'read_file', args: {} }, thoughtSignature: signature }] },
    { role: 'model', parts: [{ functionResponse: { id: 'call-1', name: 'read_file', response: { ok: true } } }] },
  ];
  const continued = [...baseContents, message('user', 'Continue.')];
  const stability = new PromptStability();
  emit(stability, request(baseContents, initialRules), chatOptions, compatibleChat);
  const { wire: previous } = emit(stability, request(continued, updatedRules), chatOptions, compatibleChat);
  const assistantOf = messages => messages.find(item => item.role === 'assistant');
  assert.equal(assistantOf(previous.messages).reasoning_content, '先读取文件确认配置');

  const omittedThought = [
    baseContents[0],
    { role: 'model', parts: [{ functionCall: { id: 'call-1', name: 'read_file', args: {} }, thoughtSignature: signature }] },
    baseContents[2],
    continued[3],
  ];
  const resumed = emit(stability, request(omittedThought, updatedRules), chatOptions, compatibleChat);
  assert.deepEqual(resumed.prepared.diagnostics, { contentsCount: omittedThought.length, matchedPrefixCount: continued.length });
  assert.deepEqual(resumed.wire, previous);

  const changedReasoning = [
    baseContents[0],
    { role: 'model', parts: [{ functionCall: { id: 'call-1', name: 'read_file', args: {} }, thoughtSignature: chatReasoningSignatureFor('不同的推理内容') }] },
    baseContents[2],
    continued[3],
  ];
  const changed = emit(stability, request(changedReasoning, updatedRules), chatOptions, compatibleChat);
  assert.equal(changed.prepared.diagnostics.stabilityResetReason, 'rewind_failed');
  assert.equal(assistantOf(changed.wire.messages).reasoning_content, '不同的推理内容');
});
