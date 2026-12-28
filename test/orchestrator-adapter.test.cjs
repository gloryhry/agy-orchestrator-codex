'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor, MODEL_PREFIX, ORCHESTRATOR_EXEC_PREFIX } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { generate } = require('../lab/provider.cjs');
const { chatReasoningSignatureFor, messagesFor } = require('../lab/provider-wire.cjs');
const { createDeepSeekToolHistory } = require('../lab/deepseek-tool-history.cjs');
const { signatureFor } = require('../lab/responses-output.cjs');
const { requestFor } = require('../lab/responses.cjs');

const connection = {
  id: '0f1e2d3c-4b5a-4968-8776-655443322110', model: 'deepseek-v4.1-flash',
  baseUrl: 'https://fixture.test/v1', apiKey: 'fixture', wireApi: 'responses',
};
const user = { role: 'user', parts: [{ text: 'fixture' }] };

test('executor Responses sends its catalogue budget and respects smaller request limits', async t => {
  const posts = [];
  mockUpstream(t, (_, options) => {
    posts.push(JSON.parse(options.body));
    return Response.json({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
    ] });
  });
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection,
    signatures: new SignatureStore(), generate, includeOrchestratorExec: true,
  });
  const exec = variantsFor(connection)[0].id.replace(MODEL_PREFIX, ORCHESTRATOR_EXEC_PREFIX);
  for (const [model, limit, requestType] of [
    [exec], [exec, 1024], [exec + '--ctx32000', 128000], [exec, undefined, 'checkpoint'],
  ]) {
    const request = { contents: [user], generationConfig: { maxOutputTokens: limit } };
    await route.handle({ model, requestType: requestType ?? 'agent', request },
      { on() {}, end() {}, writeHead() {}, write() { return true; } });
    assert.equal(request.generationConfig.maxOutputTokens, limit);
  }
  assert.deepEqual(posts.map(p => p.max_output_tokens), [65536, 1024, 16000, undefined]);
});

test('restored parallel calls split across model messages need no artificial user turn', () => {
  const call = id => ({ functionCall: { name: 'read_file', id, args: {} } });
  const result = id => ({ functionResponse: { name: 'read_file', id, response: 'ok' } });
  const first = { ...call('a'), thoughtSignature: chatReasoningSignatureFor('thinking') };
  const request = { contents: [user, { role: 'model', parts: [first] }, { role: 'model', parts: [call('b')] },
    { role: 'model', parts: [result('b')] }, { role: 'model', parts: [result('a')] }] };
  const adapter = createDeepSeekToolHistory();
  const resume = r => adapter({ ...connection, wireApi: 'chat' }, r, 'high', ['session']).request;
  assert.equal(messagesFor(request)[1].tool_calls.length, 2);
  assert.equal(resume(request).contents.length, request.contents.length);
  const interrupted = structuredClone(request);
  interrupted.contents.splice(2, 0, user);
  assert.equal(resume(interrupted).contents.length, interrupted.contents.length + 1);
});

test('Responses after a learned refusal keeps signed parallel results without a duplicate continuation', () => {
  const adapter = createDeepSeekToolHistory();
  const scope = ['executor'];
  const batch = ['a', 'b'].map(id => ({
    role: 'model', parts: [{ functionCall: { name: 'read_file', id, args: {} } }],
  }));
  const results = { role: 'model', parts: ['b', 'a'].map(id => ({
    functionResponse: { id, name: 'read_file', response: 'ok' },
  })) };
  const foreign = { contents: [user, ...batch, results] };
  adapter(connection, foreign, 'high', scope).recover(foreign, new Error('reasoning_text is missing'), 400);
  assert.equal(adapter(connection, foreign, 'high', scope).request.contents.length, 5);
  const own = structuredClone(foreign);
  for (const index of [1, 2]) {
    const part = own.contents[index].parts[0];
    const call = { type: 'function_call', call_id: part.functionCall.id, name: 'read_file', arguments: '{}' };
    part.thoughtSignature = signatureFor(call, index === 1 ? [{ type: 'reasoning', encrypted_content: 'opaque' }] : []);
  }
  const { request } = adapter(connection, own, 'high', scope);
  const { input } = requestFor(connection, request, 'high');
  assert.deepEqual(input.map(item => item.type || item.role),
    ['user', 'reasoning', 'function_call', 'function_call', 'function_call_output', 'function_call_output']);
  assert.deepEqual(input.slice(-2).map(item => item.call_id), ['b', 'a']);
});

const continuation = '请根据以上工具结果继续完成任务。';
const standaloneThought = { thought: true, thoughtSignature: 'ignored' };
const hiddenResponsesThought = { thought: true, text: 'hidden reasoning' };
const chatConnection = { ...connection, wireApi: 'chat' };
const callPart = (id, thoughtSignature) => ({
  functionCall: { name: 'read_file', id, args: {} },
  ...(thoughtSignature && { thoughtSignature }),
});
const resultPart = id => ({ functionResponse: { name: 'read_file', id, response: 'ok' } });
const responsesSignature = id => {
  const call = { type: 'function_call', call_id: id, name: 'read_file', arguments: '{}' };
  return signatureFor(call, [{ type: 'reasoning', encrypted_content: 'opaque' }]);
};

test('hidden thought records between split parallel calls and results keep a signed batch intact', () => {
  const chatRequest = {
    contents: [
      user,
      { role: 'model', parts: [callPart('a', chatReasoningSignatureFor('thinking'))] },
      { role: 'model', parts: [standaloneThought] },
      { role: 'model', parts: [callPart('b')] },
      { role: 'model', parts: [resultPart('b')] },
      { role: 'model', parts: [standaloneThought] },
      { role: 'model', parts: [resultPart('a')] },
    ],
  };
  assert.equal(messagesFor(chatRequest)[1].tool_calls.length, 2);
  assert.equal(messagesFor(chatRequest)[1].reasoning_content, 'thinking');
  const chatAdapter = createDeepSeekToolHistory();
  const chatResume = chatAdapter(chatConnection, chatRequest, 'high', ['hidden-chat']);
  assert.equal(chatResume.request.contents.length, chatRequest.contents.length);

  const responsesAdapter = createDeepSeekToolHistory();
  const scope = ['hidden-responses'];
  const learn = { contents: [user, { role: 'model', parts: [resultPart('foreign')] }] };
  const learner = responsesAdapter(connection, learn, 'high', scope);
  assert.equal(learner.request, learn);
  assert.ok(learner.recover(learn, new Error('reasoning_text is missing'), 400));
  const responsesRequest = {
    contents: [
      user,
      { role: 'model', parts: [callPart('a', responsesSignature('a'))] },
      { role: 'model', parts: [hiddenResponsesThought] },
      { role: 'model', parts: [callPart('b')] },
      { role: 'model', parts: [resultPart('b')] },
      { role: 'model', parts: [hiddenResponsesThought] },
      { role: 'model', parts: [resultPart('a')] },
    ],
  };
  const responsesResume = responsesAdapter(connection, responsesRequest, 'high', scope);
  assert.equal(responsesResume.request, responsesRequest);
  const { input } = requestFor(connection, responsesResume.request, 'high');
  assert.equal(input.filter(item => item.type === 'function_call').length, 2);
  assert.equal(input.filter(item => item.type === 'function_call_output').length, 2);
  assert.doesNotMatch(JSON.stringify(input), /hidden reasoning/);
});

test('foreign results mixed with ignored thoughts bridge on Chat and recover once on compatible Responses', () => {
  const chatRequest = {
    contents: [
      user,
      { role: 'model', parts: [callPart('a')] },
      { role: 'user', parts: [resultPart('a')] },
      { role: 'model', parts: [standaloneThought] },
    ],
  };
  const chatAdapter = createDeepSeekToolHistory();
  const bridged = chatAdapter(chatConnection, chatRequest, 'high', ['foreign-chat']);
  assert.equal(bridged.request.contents.length, chatRequest.contents.length + 1);
  assert.equal(bridged.request.contents.at(-1).parts[0].text, continuation);

  const followed = { contents: [...chatRequest.contents, { role: 'user', parts: [{ text: 'follow up' }] }] };
  assert.equal(createDeepSeekToolHistory()(chatConnection, followed, 'high', ['followed']).request, followed);
  const visibleThought = {
    contents: [
      user,
      { role: 'model', parts: [callPart('a')] },
      { role: 'model', parts: [resultPart('a'), { thought: true, text: 'visible thought' }] },
    ],
  };
  assert.equal(createDeepSeekToolHistory()(chatConnection, visibleThought, 'high', ['visible']).request, visibleThought);

  const responsesRequest = {
    contents: [
      user,
      { role: 'model', parts: [callPart('a')] },
      { role: 'model', parts: [resultPart('a'), hiddenResponsesThought] },
      { role: 'model', parts: [hiddenResponsesThought] },
    ],
  };
  const responsesAdapter = createDeepSeekToolHistory();
  const scope = ['foreign-responses'];
  const first = responsesAdapter(connection, responsesRequest, 'high', scope);
  assert.equal(first.request, responsesRequest);
  const recovered = first.recover(responsesRequest, new Error('reasoning_text is missing'), 400);
  assert.equal(recovered.contents.length, responsesRequest.contents.length + 1);
  const learned = responsesAdapter(connection, responsesRequest, 'high', scope);
  assert.equal(learned.request.contents.length, responsesRequest.contents.length + 1);
  assert.equal(learned.recover(learned.request, new Error('reasoning_text is missing'), 400), undefined);
  const { input } = requestFor(connection, learned.request, 'high');
  assert.equal(input.at(-1).content, continuation);
  assert.doesNotMatch(JSON.stringify(input), /hidden reasoning/);
});

test('unproven split call history does not suppress foreign-result bridging after restart', () => {
  const chatAdapter = createDeepSeekToolHistory();
  const mismatched = {
    contents: [
      user,
      { role: 'model', parts: [callPart('a', chatReasoningSignatureFor('thinking a'))] },
      { role: 'model', parts: [callPart('b')] },
      { role: 'model', parts: [resultPart('a')] },
      { role: 'model', parts: [resultPart('missing')] },
    ],
  };
  const mismatchedWire = messagesFor(mismatched)[1];
  assert.equal(mismatchedWire.tool_calls.length, 1);
  assert.equal(mismatchedWire.tool_calls[0].id, 'a');
  assert.equal(mismatchedWire.reasoning_content, undefined);
  assert.equal(chatAdapter(chatConnection, mismatched, 'high', ['restart-mismatch']).request.contents.length,
    mismatched.contents.length + 1);

  const partial = {
    contents: [
      user,
      { role: 'model', parts: [callPart('a')] },
      { role: 'model', parts: [callPart('b', chatReasoningSignatureFor('thinking b'))] },
      { role: 'model', parts: [resultPart('b')] },
    ],
  };
  assert.equal(messagesFor(partial)[1].reasoning_content, undefined);
  assert.equal(chatAdapter(chatConnection, partial, 'high', ['restart-partial']).request.contents.length,
    partial.contents.length + 1);
});

test('ordinary slots in explicit native execution phase apply the catalogue budget only for agent requests', async t => {
  const posts = [];
  mockUpstream(t, (_, options) => {
    posts.push(JSON.parse(options.body));
    return Response.json({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
    ] });
  });
  const subscription = { id: '12345678-1234-5678-1234-567812345678', model: 'gpt-6.3-astra', apiKey: 'fixture', authType: 'siwc' };
  const routeFor = item => createNativeRoute({
    listConnections: () => [item], getConnection: () => item,
    signatures: new SignatureStore(), generate,
  });
  const route = routeFor(connection);
  const model = variantsFor(connection)[0].id;
  const protocolOpening = 'This conversation runs in two phases, on two models, and each phase is a turn. ';
  const execution = { parts: [
    { text: protocolOpening },
    { text: 'This turn is an execution turn: you are the execution model (faster and cheaper than the planning model that wrote the plan), and plan mode is off.' },
  ] };
  const tools = [{ functionDeclarations: [{ name: 'edit_file' }, { name: 'enter_plan_mode' }] }];
  const restricted = { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['edit_file'] } };
  const cases = [
    [{ systemInstruction: execution, tools }, 'agent', undefined, 65536],
    [{ systemInstruction: execution, tools }, 'agent', 128000, 65536],
    [{ systemInstruction: execution, tools }, 'agent', 1024, 1024],
    [{ systemInstruction: execution, tools }, 'checkpoint', 128000, 128000],
    [{ systemInstruction: execution, tools: [{ functionDeclarations: [{ name: 'edit_file' }] }] }, 'agent', 128000, 128000],
    [{ systemInstruction: execution, tools: [{ functionDeclarations: tools[0].functionDeclarations }], toolConfig: restricted }, 'agent', 128000, 128000],
    [{ systemInstruction: { parts: [{ text: 'ordinary work' }] }, tools }, 'agent', 128000, 128000],
    [{ systemInstruction: { parts: [{ text: 'ordinary work' }] }, tools, contents: [{ role: 'user', parts: [{ text: protocolOpening + execution.parts[1].text }] }] }, 'agent', 128000, 128000],
  ];
  for (const [fields, requestType, limit, expected] of cases) {
    const request = { contents: [user], ...fields, ...(limit !== undefined && { generationConfig: { maxOutputTokens: limit } }) };
    await route.handle({ model, requestType, request }, { on() {}, end() {}, writeHead() {}, write() { return true; } });
    assert.equal(posts.at(-1).max_output_tokens, expected);
    assert.equal(request.generationConfig?.maxOutputTokens, limit);
  }
  const subscriptionRoute = routeFor(subscription);
  const subscriptionRequest = { contents: [user], systemInstruction: execution, tools, generationConfig: { maxOutputTokens: 128000 } };
  await subscriptionRoute.handle({ model: variantsFor(subscription)[0].id, requestType: 'agent', request: subscriptionRequest },
    { on() {}, end() {}, writeHead() {}, write() { return true; } });
  assert.equal(posts.at(-1).max_output_tokens, undefined);
  assert.equal(subscriptionRequest.generationConfig.maxOutputTokens, 128000);
});
