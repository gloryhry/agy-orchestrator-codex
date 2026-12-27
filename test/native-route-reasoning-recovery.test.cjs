'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { generate } = require('../lab/provider.cjs');
const { SignatureStore, PLACEHOLDER_SIGNATURE } = require('../lab/native-signatures.cjs');
const { CliSignatures } = require('../lab/cli-signatures.cjs');
const { withCliLock } = require('../lab/cli-lock.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { chatReasoningSignatureFor } = require('../lab/provider-wire.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const user = { role: 'user', parts: [{ text: 'read' }] };
const call = id => ({ functionCall: { name: 'read_file', id, args: {} } });
const result = id => ({ functionResponse: { name: 'read_file', id, response: { output: 'ok' } } });
const history = [user, { role: 'model', parts: [call('a')] }, { role: 'model', parts: [result('a')] }];
const prompt = '请根据以上工具结果继续完成任务。';
const missing = 'The reasoning_text in the thinking mode must be passed back to the API.';

function signatureFile(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-chat-reasoning-'));
  context.after(() => fs.rmSync(directory, { recursive: true }));
  return path.join(directory, 'signatures.json');
}

function chatSse(events) {
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

function emittedParts(response, geminiRest = false) {
  const text = response.writes.join('');
  const parts = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data: ')) continue;
    const payload = JSON.parse(line.slice('data: '.length));
    const chunk = geminiRest ? payload : payload.response;
    for (const candidate of chunk?.candidates || []) {
      parts.push(...(candidate?.content?.parts || []));
    }
  }
  return parts;
}

function fixture(run = generate, { signatures, connections, stability } = {}) {
  const connection = connections?.[0] ?? {
    id: '0f1e2d3c-4b5a-4968-8776-655443322110', model: 'deepseek/deepseek-v4',
    baseUrl: 'https://example.test', apiKey: 'fixture-api-key',
  };
  const pool = connections ?? [connection];
  const route = createNativeRoute({
    listConnections: () => pool, getConnection: id => pool.find(item => item.id === id) ?? connection,
    signatures: signatures ?? { track: () => ({ conceal() {} }) }, generate: run,
    stability: stability ?? new PromptStability(),
  });
  async function send(contents, sessionId = 's', effort = 'high', {
    model: explicitModel, geminiRest, cacheSessionId, cliReferences,
  } = {}) {
    const variants = variantsFor(connection);
    const model = explicitModel ?? (variants.find(v => v.effort === effort) || variants[0]).id;
    const response = {
      writes: [],
      on() {}, writeHead(status) { this.status = status; this.headersSent = true; },
      write(chunk) { this.writes.push(chunk); return true; },
      end(body) { if (body) this.writes.push(body); this.body = body; },
    };
    const stats = await route.handle({ model, request: { sessionId, contents } }, response, {
      ...(geminiRest !== undefined && { geminiRest }),
      ...(cacheSessionId !== undefined && { cacheSessionId }),
      ...(cliReferences !== undefined && { cliReferences }),
    });
    return { response, stats };
  }
  return { connection, send };
}

test('planner results get a new turn without changing history, including mixed parallel ownership', async () => {
  const requests = [];
  const { send, connection } = fixture(async ({ request, onChunk }) => {
    requests.push(request.contents);
    if (requests.length === 1) await onChunk({ candidates: [{ content: { parts: [call('a')] } }] });
  });
  await send([user]);
  await send(history);
  assert.deepEqual(requests.at(-1), history);
  await send([...history, { role: 'model', parts: [result('planner')] }]);
  assert.equal(requests.at(-1).at(-1).parts[0].text, prompt);
  await send(history, 'other-session');
  assert.equal(requests.at(-1).at(-1).parts[0].text, prompt);
  connection.apiKey = 'different-key';
  await send(history);
  assert.equal(requests.at(-1).at(-1).parts[0].text, prompt);
  assert.equal(history.length, 3);
});

test('gateway lost its own reasoning: retry once before output and keep tool pairing on the wire', async t => {
  const requests = [];
  const { send } = fixture();
  mockUpstream(t, async (_url, options) => {
    requests.push(JSON.parse(options.body).messages);
    if (requests.length === 2) return Response.json({ error: { message: missing } }, { status: 400 });
    const tool = requests.length === 1;
    const delta = tool ? { tool_calls: [{ index: 0, id: 'a', function: { name: 'read_file', arguments: '{}' } }] }
      : { content: 'done' };
    const choices = [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }];
    return new Response('data: ' + JSON.stringify({ choices }) + '\n\ndata: [DONE]\n\n');
  });
  await send([user]);
  const { response, stats } = await send(history);
  assert.equal(response.status, 200);
  assert.equal(stats.postAttempts, 2);
  assert.equal(stats.generations, 2);
  assert.equal(requests[1].at(-1).role, 'tool');
  assert.deepEqual(requests[2], [...requests[1], { role: 'user', content: prompt }]);
});

test('never replay after output or for unrelated errors, and surface a second refusal', async t => {
  for (const [message, status, output, attempts] of [
    ['Missing reasoning_content in tool call', 400, false, 2],
    [missing, 429, false, 1], ['invalid tool schema', 400, false, 1], [missing, 400, true, 1],
  ]) await t.test(message + status + output, async () => {
    let count = 0;
    const { send } = fixture(async ({ request, onChunk }) => {
      if (request.contents.length === 1) return onChunk({ candidates: [{ content: { parts: [call('a')] } }] });
      count++;
      if (output) await onChunk({ candidates: [{ content: { parts: [call('b')] } }] });
      throw Object.assign(new Error(message), { httpStatus: status });
    });
    await send([user]);
    const { response, stats } = await send(history);
    assert.equal(count, attempts);
    assert.equal(stats.failed, true);
    assert.ok(response.body.includes(message));
  });
});

test('leave other models, protocols, disabled thinking and existing user follow-ups unchanged', async () => {
  let seen;
  const { connection, send } = fixture(async ({ request }) => { seen = request.contents; });
  await send(history, 's', 'none');
  assert.deepEqual(seen, history);
  connection.wireApi = 'responses';
  await send(history, 's', 'none');
  assert.deepEqual(seen, history);
  connection.wireApi = 'chat';
  await send([...history, user]);
  assert.deepEqual(seen, [...history, user]);
  connection.wireApi = 'anthropic';
  await send(history);
  assert.deepEqual(seen, history);
  connection.wireApi = 'gemini';
  await send(history);
  assert.deepEqual(seen, history);
  connection.wireApi = 'chat';
  connection.authType = 'siwc';
  await send(history);
  assert.deepEqual(seen, history);
  delete connection.authType;
  connection.baseUrl = 'https://api.openai.com/v1';
  connection.wireApi = 'responses';
  await send(history);
  assert.deepEqual(seen, history);
  connection.baseUrl = 'https://example.test';
  connection.wireApi = 'chat';
  connection.model = 'other-model';
  await send(history);
  assert.deepEqual(seen, history);
  connection.wireApi = 'responses';
  await send(history);
  assert.deepEqual(seen, history);
});

test('an already bridged planner result never adds another turn or retries the refusal', async () => {
  const requests = [];
  const { send } = fixture(async ({ request }) => {
    requests.push(request.contents);
    throw Object.assign(new Error(missing), { httpStatus: 400 });
  });
  const { response } = await send(history);
  assert.equal(response.status, 400);
  assert.deepEqual(requests, [[...history, { role: 'user', parts: [{ text: prompt }] }]]);
});

test('an ID alone identifies a known DeepSeek call but a conflicting name does not', async () => {
  let seen;
  const { send } = fixture(async ({ request, onChunk }) => {
    seen = request.contents;
    if (seen.length === 1) await onChunk({ candidates: [{ content: { parts: [call('a')] } }] });
  });
  await send([user]);
  const contents = structuredClone(history);
  const response = contents.at(-1).parts[0].functionResponse;
  delete response.name;
  await send(contents);
  assert.deepEqual(seen, contents);
  response.name = 'another_tool';
  await send(contents);
  assert.equal(seen.at(-1).parts[0].text, prompt);
});

test('same-model thinking tool rounds replay exact reasoning_content on first request across multiple turns', async context => {
  const file = signatureFile(context);
  const store = new SignatureStore(file);
  const requests = [];
  const { send } = fixture(undefined, { signatures: store });
  mockUpstream(context, async (_url, { body }) => {
    const payload = JSON.parse(body);
    requests.push(payload.messages);
    const round = requests.length;
    if (round === 1) {
      return chatSse([
        { choices: [{ index: 0, delta: { reasoning_content: '第一轮思考：', content: '先读 a' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { reasoning_content: '需要审阅文件。',
          tool_calls: [{ index: 0, id: 'call-a', function: { name: 'read_file', arguments: '{"path":"a"}' } }] },
          finish_reason: 'tool_calls' }] },
      ]);
    }
    if (round === 2) {
      return chatSse([
        { choices: [{ index: 0, delta: { reasoning_content: '第二轮思考：确认结果。',
          tool_calls: [{ index: 0, id: 'call-b', function: { name: 'read_file', arguments: '{"path":"b"}' } }] },
          finish_reason: 'tool_calls' }] },
      ]);
    }
    if (round === 3) {
      return chatSse([
        { choices: [{ index: 0, delta: { reasoning_content: '第三轮总结。', content: '完成。' }, finish_reason: 'stop' }] },
      ]);
    }
    return chatSse([{ choices: [{ index: 0, delta: { content: '继续。' }, finish_reason: 'stop' }] }]);
  });

  const turn1 = await send([user]);
  assert.equal(turn1.stats.postAttempts, 1);
  assert.equal(turn1.stats.generations, 1);
  const storedCallA = emittedParts(turn1.response).find(part => part.functionCall?.id === 'call-a');
  assert.ok(storedCallA);
  assert.equal(storedCallA.thoughtSignature, PLACEHOLDER_SIGNATURE);

  const turn2 = await send([
    user,
    { role: 'model', parts: [storedCallA] },
    { role: 'model', parts: [result('call-a')] },
  ]);
  assert.equal(turn2.stats.postAttempts, 1);
  assert.equal(turn2.stats.generations, 1);
  assert.equal(turn2.response.writes.join('').includes(prompt), false);
  const assistantTurn2 = requests[1].find(message => message.role === 'assistant');
  assert.equal(assistantTurn2.reasoning_content, '第一轮思考：需要审阅文件。');

  const storedCallB = emittedParts(turn2.response).find(part => part.functionCall?.id === 'call-b');
  assert.ok(storedCallB);
  assert.equal(storedCallB.thoughtSignature, PLACEHOLDER_SIGNATURE);

  const turn3 = await send([
    user,
    { role: 'model', parts: [storedCallA] },
    { role: 'model', parts: [result('call-a')] },
    { role: 'model', parts: [storedCallB] },
    { role: 'model', parts: [result('call-b')] },
  ]);
  assert.equal(turn3.stats.postAttempts, 1);
  assert.equal(turn3.stats.generations, 1);
  assert.equal(turn3.response.writes.join('').includes(prompt), false);
  assert.deepEqual(requests[2].filter(message => message.role === 'assistant').map(message => message.reasoning_content),
    ['第一轮思考：需要审阅文件。', '第二轮思考：确认结果。']);

  // Host keeping full thought text does not duplicate reasoning_content.
  const turn4 = await send([
    user,
    { role: 'model', parts: [{ text: '第一轮思考：', thought: true }, { text: '需要审阅文件。', thought: true }, storedCallA] },
    { role: 'model', parts: [result('call-a')] },
  ]);
  assert.equal(turn4.stats.postAttempts, 1);
  assert.equal(requests[3].find(message => message.role === 'assistant').reasoning_content, '第一轮思考：需要审阅文件。');

  // Fresh SignatureStore represents restarting the desktop app.
  const restarted = fixture(undefined, { signatures: new SignatureStore(file) });
  const restartedTurn = await restarted.send([
    user,
    { role: 'model', parts: [storedCallA] },
    { role: 'model', parts: [result('call-a')] },
  ]);
  assert.equal(restartedTurn.stats.postAttempts, 1);
  assert.equal(restartedTurn.stats.generations, 1);
  assert.equal(requests[4].find(message => message.role === 'assistant').reasoning_content,
    '第一轮思考：需要审阅文件。');

  // Stripped call and result IDs still restore from the signed own batch.
  const strippedCall = {
    functionCall: { name: 'read_file', args: { path: 'a' } },
    thoughtSignature: storedCallA.thoughtSignature,
  };
  const strippedResult = { functionResponse: { name: 'read_file', response: { output: 'ok' } } };
  const strippedTurn = await restarted.send([
    user,
    { role: 'model', parts: [strippedCall] },
    { role: 'model', parts: [strippedResult] },
  ]);
  assert.equal(strippedTurn.stats.postAttempts, 1);
  assert.equal(strippedTurn.stats.generations, 1);
  assert.equal(requests[5].find(message => message.role === 'assistant').reasoning_content,
    '第一轮思考：需要审阅文件。');
});

test('cross-model, cross-key, and cross-session handoffs keep #52 fallback without leaking reasoning', async context => {
  const file = signatureFile(context);
  const store = new SignatureStore(file);
  const primary = { id: '0f1e2d3c-4b5a-4968-8776-655443322110', model: 'deepseek/deepseek-v4',
    baseUrl: 'https://example.test', apiKey: 'fixture-api-key' };
  const other = { id: 'other-connection', model: 'deepseek/deepseek-v4',
    baseUrl: 'https://example.test', apiKey: 'other-key' };
  const sent = [];
  let nextCall = 0;
  mockUpstream(context, async (_url, { body }) => {
    sent.push(JSON.parse(body).messages);
    nextCall++;
    if (nextCall === 1) {
      return chatSse([
        { choices: [{ index: 0, delta: { reasoning_content: '第一轮思考：检查文件。',
          tool_calls: [{ index: 0, id: 'call-a', function: { name: 'read_file', arguments: '{"path":"a"}' } }] },
          finish_reason: 'tool_calls' }] },
      ]);
    }
    return chatSse([{ choices: [{ index: 0, delta: { content: '完成。' }, finish_reason: 'stop' }] }]);
  });

  const { send } = fixture(undefined, { signatures: store, connections: [primary, other] });
  const turn1 = await send([user], 's', 'high');
  const storedCallA = emittedParts(turn1.response).find(part => part.functionCall?.id === 'call-a');
  assert.equal(storedCallA.thoughtSignature, PLACEHOLDER_SIGNATURE);
  const historyWithOmittedThought = [
    user,
    { role: 'model', parts: [storedCallA] },
    { role: 'model', parts: [result('call-a')] },
  ];
  const lastAssistant = messages => messages.findLast(message => message.role === 'assistant');

  // Different connection/model/key cannot see the first connection's signature.
  const otherModel = variantsFor(other).find(v => v.effort === 'high').id;
  const crossConn = await send(historyWithOmittedThought, 's', 'high', { model: otherModel });
  assert.equal(crossConn.stats.postAttempts, 1);
  const crossConnMessages = sent.at(-1);
  assert.equal(lastAssistant(crossConnMessages).reasoning_content, undefined);
  assert.deepEqual(crossConnMessages.at(-1), { role: 'user', content: prompt });

  // Same connection with a different API key cannot see the stored signature.
  const keyChanged = { ...primary, apiKey: 'different-key' };
  const crossKey = fixture(undefined, { signatures: store, connections: [keyChanged] });
  const crossKeyTurn = await crossKey.send(historyWithOmittedThought, 's', 'high');
  assert.equal(crossKeyTurn.stats.postAttempts, 1);
  const crossKeyMessages = sent.at(-1);
  assert.equal(lastAssistant(crossKeyMessages).reasoning_content, undefined);
  assert.deepEqual(crossKeyMessages.at(-1), { role: 'user', content: prompt });

  // Same connection with a different session cannot see the stored signature.
  const crossSession = await send(historyWithOmittedThought, 'other-session', 'high');
  assert.equal(crossSession.stats.postAttempts, 1);
  const crossSessionMessages = sent.at(-1);
  assert.equal(lastAssistant(crossSessionMessages).reasoning_content, undefined);
  assert.deepEqual(crossSessionMessages.at(-1), { role: 'user', content: prompt });
});

test('Google-mode and local-mode CLI restore Chat Completions reasoning on first request', async context => {
  const file = signatureFile(context);
  for (const mode of ['google', 'local']) {
    const local = mode === 'local';
    const open = () => (local
      ? new SignatureStore(undefined, { cliDirectory: file + '.local' })
      : new SignatureStore(file + '.google', { cliStore: new CliSignatures(file + '.google', withCliLock) }));
    const sent = [];
    mockUpstream(context, async (_url, { body }) => {
      sent.push(JSON.parse(body).messages);
      if (sent.length === 1) {
        return chatSse([
          { choices: [{ index: 0, delta: { reasoning_content: 'CLI 思考：检查文件。',
            tool_calls: [{ index: 0, id: 'call-a', function: { name: 'read_file', arguments: '{"path":"a"}' } }] },
            finish_reason: 'tool_calls' }] },
        ]);
      }
      return chatSse([{ choices: [{ index: 0, delta: { content: '完成。' }, finish_reason: 'stop' }] }]);
    });

    const firstRoute = fixture(undefined, { signatures: open() });
    const turn1 = local
      ? await firstRoute.send([user], undefined, 'high', { geminiRest: true, cliReferences: true, cacheSessionId: 'session-cli' })
      : await firstRoute.send([user], 'session-cli', 'high', { geminiRest: false, cliReferences: false });
    assert.equal(turn1.stats.postAttempts, 1);
    const storedCall = emittedParts(turn1.response, local).find(part => part.functionCall?.id === 'call-a');
    assert.ok(storedCall);
    const wireSignature = local
      ? Buffer.from(storedCall.thoughtSignature, 'base64').toString('utf8')
      : storedCall.thoughtSignature;
    if (local) assert.match(wireSignature, /^agy-lab-cli-v1:/);
    else assert.equal(wireSignature, PLACEHOLDER_SIGNATURE);

    const restarted = fixture(undefined, { signatures: open() });
    const history = [
      user,
      { role: 'model', parts: [{ ...storedCall, thoughtSignature: wireSignature }] },
      { role: 'model', parts: [result('call-a')] },
    ];
    const turn2 = local
      ? await restarted.send(history, undefined, 'high', { geminiRest: true, cliReferences: true, cacheSessionId: 'session-cli' })
      : await restarted.send(history, 'session-cli', 'high', { geminiRest: false, cliReferences: false });
    assert.equal(turn2.stats.postAttempts, 1);
    const assistant = sent.at(-1).findLast(message => message.role === 'assistant');
    assert.equal(assistant.reasoning_content, 'CLI 思考：检查文件。');
    assert.equal(turn2.response.writes.join('').includes(prompt), false);
  }
});

function responsesSse(output) {
  const events = [{ type: 'response.completed', response: { status: 'completed', output } }];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

test('DeepSeek Responses bridges foreign planner results and isolates chat/responses issued history', async context => {
  const responsesConnection = {
    id: '0f1e2d3c-4b5a-4968-8776-655443322110', model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com', apiKey: 'fixture-api-key', wireApi: 'responses',
  };
  const sent = [];
  let round = 0;
  mockUpstream(context, async (url, options) => {
    sent.push(JSON.parse(options.body));
    if (url.endsWith('/chat/completions')) {
      return chatSse([{ choices: [{ index: 0, delta: {
        tool_calls: [{ index: 0, id: 'chat-call', function: { name: 'read_file', arguments: '{}' } }],
      }, finish_reason: 'tool_calls' }] }]);
    }
    round++;
    if (round === 2) {
      return responsesSse([
        { type: 'function_call', call_id: 'own-call', name: 'read_file', arguments: '{"path":"own.txt"}' },
      ]);
    }
    return responsesSse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] }]);
  });
  const { send } = fixture(undefined, { connections: [responsesConnection] });

  // Foreign planner results bridge with a trailing user turn without mutating history.
  const { response, stats } = await send(history, 's', 'max');
  assert.equal(response.status, 200);
  assert.equal(stats.postAttempts, 1);
  assert.equal(stats.generations, 1);
  assert.equal(history.length, 3);
  assert.deepEqual(sent.at(-1).input, [
    { role: 'user', content: 'read' },
    { type: 'function_call', call_id: 'a', name: 'read_file', arguments: '{}' },
    { type: 'function_call_output', call_id: 'a', output: '{"output":"ok"}' },
    { role: 'user', content: prompt },
  ]);

  // Turn 1 emitted own-call on Responses; mixed parallel ownership with a planner result still bridges.
  const turn1 = await send([user], 's', 'max');
  assert.equal(turn1.response.status, 200);
  const storedCall = emittedParts(turn1.response).find(part => part.functionCall?.id === 'own-call');
  assert.ok(storedCall);
  const mixed = await send([
    user,
    { role: 'model', parts: [storedCall, call('planner-call')] },
    { role: 'model', parts: [result('own-call'), result('planner-call')] },
  ], 's', 'max');
  assert.equal(mixed.response.status, 200);
  assert.equal(mixed.stats.postAttempts, 1);
  assert.equal(sent.at(-1).input.at(-1).content, prompt);

  // Switching the same connection from chat to responses does not reuse chat issued fingerprints.
  responsesConnection.wireApi = 'chat';
  const chatTurn = await send([user], 's', 'max');
  assert.equal(chatTurn.response.status, 200);
  const chatCalls = emittedParts(chatTurn.response).filter(part => part.functionCall);
  assert.ok(chatCalls.length);
  assert.equal(chatCalls[0].functionCall.id, 'chat-call');
  responsesConnection.wireApi = 'responses';
  const switchedHistory = [
    user,
    { role: 'model', parts: chatCalls },
    { role: 'model', parts: chatCalls.map(part => result(part.functionCall.id)) },
  ];
  const switched = await send(switchedHistory, 's', 'max');
  assert.equal(switched.response.status, 200, switched.response.writes.join(''));
  assert.equal(switched.stats.postAttempts, 1);
  assert.equal(sent.at(-1).input.at(-1).content, prompt);
});

test('DeepSeek Responses replays plain reasoning after restart and recovers once on 400 reasoning_text refusal', async context => {
  const file = signatureFile(context);
  const primary = {
    id: '0f1e2d3c-4b5a-4968-8776-655443322110', model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com', apiKey: 'fixture-api-key', wireApi: 'responses',
  };
  const other = { ...primary, id: 'other-plain-conn' };
  const payloads = [];
  let mode = 'tool-with-reasoning';
  mockUpstream(context, async (_url, options) => {
    const payload = JSON.parse(options.body);
    payloads.push(payload);
    if (mode === 'tool-with-reasoning') {
      mode = 'require-reasoning';
      return responsesSse([
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: '思考中' }] },
        { type: 'function_call', call_id: 'call-a', name: 'read_file', arguments: '{"path":"a.txt"}' },
      ]);
    }
    if (mode === 'require-reasoning') {
      const hasReasoning = payload.input.some(item => item.type === 'reasoning' && item.content?.[0]?.text === '思考中');
      if (hasReasoning || payload.input.at(-1)?.content === prompt) {
        return responsesSse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] }]);
      }
      return Response.json({
        error: { message: missing, type: 'invalid_request_error', code: 'invalid_request_error' },
      }, { status: 400 });
    }
    if (mode === 'tool-without-reasoning') {
      mode = 'require-bridge';
      return responsesSse([
        { type: 'function_call', call_id: 'call-b', name: 'read_file', arguments: '{"path":"b.txt"}' },
      ]);
    }
    if (mode === 'require-bridge') {
      if (payload.input.at(-1)?.content === prompt) {
        return responsesSse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] }]);
      }
      return Response.json({
        error: { message: missing, type: 'invalid_request_error', code: 'invalid_request_error' },
      }, { status: 400 });
    }
    if (mode === 'double400') {
      return Response.json({
        error: { message: missing, type: 'invalid_request_error', code: 'invalid_request_error' },
      }, { status: 400 });
    }
    return responsesSse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] }]);
  });

  const store = new SignatureStore(file);
  const { send } = fixture(undefined, { signatures: store, connections: [primary] });
  const turn1 = await send([user], 's', 'max');
  const storedCallA = emittedParts(turn1.response).find(part => part.functionCall?.id === 'call-a');
  assert.ok(storedCallA);
  assert.equal(storedCallA.thoughtSignature, PLACEHOLDER_SIGNATURE);

  // Plain reasoning returned for DeepSeek Responses is preserved and replayed on POST 1,
  // including after restart with stripped call IDs.
  const strippedCallA = {
    functionCall: { name: 'read_file', args: { path: 'a.txt' } },
    thoughtSignature: storedCallA.thoughtSignature,
  };
  const strippedResultA = { functionResponse: { name: 'read_file', response: { output: 'ok' } } };
  const restarted = fixture(undefined, { signatures: new SignatureStore(file), connections: [primary] });
  const turn2 = await restarted.send([
    user,
    { role: 'model', parts: [strippedCallA] },
    { role: 'model', parts: [strippedResultA] },
  ], 's', 'max');
  assert.equal(turn2.response.status, 200);
  assert.equal(turn2.stats.postAttempts, 1);
  assert.equal(turn2.stats.generations, 1);
  assert.equal(payloads.at(-1).input.some(item => item.role === 'user' && item.content === prompt), false);
  const replayedReasoning = payloads.at(-1).input.find(item => item.type === 'reasoning');
  assert.deepEqual(replayedReasoning, { type: 'reasoning', content: [{ type: 'reasoning_text', text: '思考中' }] });

  // Cross-connection handoff does not leak plain reasoning and bridges cleanly.
  const crossClient = fixture(undefined, { signatures: store, connections: [other] });
  const crossTurn = await crossClient.send([
    user,
    { role: 'model', parts: [storedCallA] },
    { role: 'model', parts: [result('call-a')] },
  ], 's', 'max');
  assert.equal(crossTurn.response.status, 200);
  assert.equal(crossTurn.stats.postAttempts, 1);
  assert.equal(payloads.at(-1).input.some(item => item.type === 'reasoning'), false);
  assert.equal(payloads.at(-1).input.at(-1).content, prompt);

  // When reasoning is omitted, upstream returns 400 reasoning_text and recover() retries once with prompt.
  mode = 'tool-without-reasoning';
  const turn3 = await send([user], 's', 'max');
  const storedCallB = emittedParts(turn3.response).find(part => part.functionCall?.id === 'call-b');
  assert.ok(storedCallB);
  const beforeTurn4 = payloads.length;
  const turn4 = await send([
    user,
    { role: 'model', parts: [storedCallB] },
    { role: 'model', parts: [result('call-b')] },
  ], 's', 'max');
  assert.equal(turn4.response.status, 200);
  assert.equal(turn4.stats.postAttempts, 2);
  assert.equal(turn4.stats.generations, 2);
  assert.equal(payloads[beforeTurn4].input.at(-1).type, 'function_call_output');
  assert.equal(payloads[beforeTurn4 + 1].input.at(-1).content, prompt);
  assert.deepEqual(payloads[beforeTurn4 + 1].input.slice(0, -1), payloads[beforeTurn4].input);

  // A second 400 refusal surfaces HTTP 400 without a third attempt.
  const beforeDouble = payloads.length;
  mode = 'double400';
  const refused = await send([
    user,
    { role: 'model', parts: [storedCallB] },
    { role: 'model', parts: [result('call-b')] },
  ], 's', 'max');
  assert.equal(refused.response.status, 400);
  assert.equal(refused.stats.postAttempts, 2);
  assert.equal(refused.stats.generations, 2);
  assert.equal(payloads.length, beforeDouble + 2);
  assert.ok(refused.response.writes.join('').includes(missing));

  // Fresh route (process restart) with empty issued state proactively bridges on POST 1.
  mode = 'ok';
  const restartedBridge = fixture(undefined, { connections: [primary] });
  const turn5 = await restartedBridge.send([
    user,
    { role: 'model', parts: [storedCallB] },
    { role: 'model', parts: [result('call-b')] },
  ], 's', 'max');
  assert.equal(turn5.response.status, 200);
  assert.equal(turn5.stats.postAttempts, 1);
  assert.equal(turn5.stats.generations, 1);
  assert.equal(payloads.at(-1).input.at(-1).content, prompt);
});

test('DeepSeek Responses replays encrypted reasoning after restart and bridges on cross-connection/key/session handoff', async context => {
  const file = signatureFile(context);
  const primary = {
    id: '0f1e2d3c-4b5a-4968-8776-655443322110', model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com', apiKey: 'fixture-api-key', wireApi: 'responses',
  };
  const other = { ...primary, id: 'other-connection' };
  const sent = [];
  let first = true;
  mockUpstream(context, async (_url, options) => {
    sent.push(JSON.parse(options.body));
    if (first) {
      first = false;
      return responsesSse([
        { type: 'reasoning', encrypted_content: 'opaque-state' },
        { type: 'function_call', call_id: 'call-a', name: 'read_file', arguments: '{"path":"a"}' },
      ]);
    }
    return responsesSse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] }]);
  });

  const store = new SignatureStore(file);
  const initial = fixture(undefined, { signatures: store, connections: [primary] });
  const turn1 = await initial.send([user], 's', 'max');
  const storedCallA = emittedParts(turn1.response).find(part => part.functionCall?.id === 'call-a');
  assert.ok(storedCallA);
  assert.equal(storedCallA.thoughtSignature, PLACEHOLDER_SIGNATURE);

  const strippedCall = {
    functionCall: { name: 'read_file', args: { path: 'a' } },
    thoughtSignature: storedCallA.thoughtSignature,
  };
  const strippedResult = { functionResponse: { name: 'read_file', response: { output: 'ok' } } };
  const strippedHistory = [
    user,
    { role: 'model', parts: [strippedCall] },
    { role: 'model', parts: [strippedResult] },
  ];

  // Fresh SignatureStore + fresh route (app restart) + stripped IDs replays encrypted reasoning without bridging.
  const restarted = fixture(undefined, { signatures: new SignatureStore(file), connections: [primary] });
  const turn2 = await restarted.send(strippedHistory, 's', 'max');
  assert.equal(turn2.response.status, 200);
  assert.equal(turn2.stats.postAttempts, 1);
  assert.equal(turn2.stats.generations, 1);
  const replayed = sent.at(-1).input;
  assert.equal(replayed.some(item => item.role === 'user' && item.content === prompt), false);
  const reasoningIndex = replayed.findIndex(item => item.type === 'reasoning' && item.encrypted_content === 'opaque-state');
  const callIndex = replayed.findIndex(item => item.type === 'function_call' && item.call_id === 'call-a');
  const outputIndex = replayed.findIndex(item => item.type === 'function_call_output' && item.call_id === 'call-a');
  assert.ok(reasoningIndex >= 0 && callIndex > reasoningIndex && outputIndex === callIndex + 1);

  // Cross-connection, cross-key, and cross-session handoffs do not leak encrypted_content and bridge proactively.
  const historyWithId = [
    user,
    { role: 'model', parts: [storedCallA] },
    { role: 'model', parts: [result('call-a')] },
  ];
  for (const [label, targetConnections, sessionId] of [
    ['cross-connection', [other], 's'],
    ['cross-key', [{ ...primary, apiKey: 'different-key' }], 's'],
    ['cross-session', [primary], 'other-session'],
  ]) {
    const client = fixture(undefined, { signatures: store, connections: targetConnections });
    const turn = await client.send(historyWithId, sessionId, 'max');
    assert.equal(turn.response.status, 200, label);
    assert.equal(turn.stats.postAttempts, 1, label);
    assert.equal(turn.stats.generations, 1, label);
    const input = sent.at(-1).input;
    assert.equal(input.some(item => item.encrypted_content), false, `${label} leaked encrypted_content`);
    assert.equal(input.at(-1)?.role, 'user', label);
    assert.equal(input.at(-1)?.content, prompt, label);
  }
});

test('compatible non-DeepSeek models skill-bridge foreign handoffs after a missing reasoning 400 and isolate own tool calls', async context => {
  const sent = [];
  let mode = 'ok';
  let unrelated400 = false;
  mockUpstream(context, async (url, options) => {
    sent.push({ url, body: JSON.parse(options.body) });
    if (unrelated400) {
      return Response.json({ error: { message: 'invalid tool schema', type: 'invalid_request_error', code: 'invalid_request_error' } }, { status: 400 });
    }
    if (url.endsWith('/chat/completions')) {
      const messages = JSON.parse(options.body).messages;
      if (mode === 'chat-recover' && messages.at(-1)?.role !== 'user') {
        mode = 'chat-done';
        return Response.json({ error: { message: 'thinking is enabled but reasoning_content is missing in assistant tool call message', type: 'invalid_request_error' } }, { status: 400 });
      }
      if (mode === 'chat-none-400') {
        mode = 'chat-done';
        return Response.json({ error: { message: missing, type: 'invalid_request_error' } }, { status: 400 });
      }
      return chatSse([{ choices: [{ index: 0, delta: { content: '完成' }, finish_reason: 'stop' }] }]);
    }
    if (mode === 'responses-recover' && JSON.parse(options.body).input.at(-1)?.content !== prompt) {
      mode = 'responses-done';
      return Response.json({ error: { message: missing, type: 'invalid_request_error', code: 'invalid_request_error' } }, { status: 400 });
    }
    return responsesSse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] }]);
  });

  const chatModel = {
    id: '0f1e2d3c-4b5a-4968-8776-655443322110', model: 'moonshotai/kimi-k3',
    baseUrl: 'https://api.moonshot.cn/v1', apiKey: 'fixture-api-key', wireApi: 'chat',
  };
  const chatClient = fixture(undefined, { connections: [chatModel] });

  // Normal 200 request does not proactively append a bridging user turn.
  const normal = await chatClient.send(history, 's', 'max');
  assert.equal(normal.response.status, 200);
  assert.equal(normal.stats.postAttempts, 1);
  assert.equal(normal.stats.generations, 1);
  assert.deepEqual(sent.at(-1).body.messages.at(-1), { role: 'tool', tool_call_id: 'a', content: '{"output":"ok"}' });

  // Explicit missing reasoning_content 400 before output triggers one recovery retry.
  mode = 'chat-recover';
  const recovered = await chatClient.send(history, 's', 'max');
  assert.equal(recovered.response.status, 200);
  assert.equal(recovered.stats.postAttempts, 2);
  assert.equal(recovered.stats.generations, 2);
  assert.deepEqual(sent.at(-1).body.messages.at(-1), { role: 'user', content: prompt });

  // Subsequent foreign handoffs proactively bridge without another 400.
  const afterRecovered = await chatClient.send(history, 's', 'max');
  assert.equal(afterRecovered.response.status, 200);
  assert.equal(afterRecovered.stats.postAttempts, 1);
  assert.deepEqual(sent.at(-1).body.messages.at(-1), { role: 'user', content: prompt });

  // Unrelated 400 errors do not retry.
  unrelated400 = true;
  const unrelated = await chatClient.send(history, 's', 'max');
  assert.equal(unrelated.response.status, 400);
  assert.equal(unrelated.stats.postAttempts, 1);
  assert.equal(unrelated.stats.generations, 1);
  unrelated400 = false;

  // Own tool calls on the learned endpoint are still recognized and not bridged.
  const ownHistory = [
    user,
    { role: 'model', parts: [{ functionCall: { id: 'own-a', name: 'read_file', args: {} }, thoughtSignature: chatReasoningSignatureFor('own thinking') }] },
    { role: 'model', parts: [{ functionResponse: { id: 'own-a', name: 'read_file', response: { output: 'ok' } } }] },
  ];
  const ownTurn = await chatClient.send(ownHistory, 's', 'max');
  assert.equal(ownTurn.response.status, 200);
  assert.equal(ownTurn.stats.postAttempts, 1);
  assert.deepEqual(sent.at(-1).body.messages.at(-1).role, 'tool');

  const responsesModel = {
    id: '0f1e2d3c-4b5a-4968-8776-655443322111', model: 'ep-20260301-abc',
    baseUrl: 'https://example.test', apiKey: 'fixture-api-key', wireApi: 'responses',
  };
  const responsesClient = fixture(undefined, { connections: [responsesModel] });
  mode = 'responses-recover';
  const respRecovered = await responsesClient.send(history, 's', 'max');
  assert.equal(respRecovered.response.status, 200);
  assert.equal(respRecovered.stats.postAttempts, 2);
  assert.equal(respRecovered.stats.generations, 2);
  assert.deepEqual(sent.at(-1).body.input.at(-1), { role: 'user', content: prompt });

  // Subsequent Responses handoff on the same model bridges proactively too.
  mode = 'ok';
  const respProactive = await responsesClient.send(history, 's', 'max');
  assert.equal(respProactive.response.status, 200);
  assert.equal(respProactive.stats.postAttempts, 1);
  assert.deepEqual(sent.at(-1).body.input.at(-1), { role: 'user', content: prompt });
});

test('third-party DeepSeek Responses relays skip proactive CONTINUE until a 400 missing-reasoning proves it required', async context => {
  const relay = {
    id: 'relay-opencode-deepseek', model: 'deepseek-v4.1-flash',
    baseUrl: 'https://opencode.ai/zen/v1', apiKey: 'fixture-api-key', wireApi: 'responses',
  };
  const sent = [];
  let requireReasoning = false;
  mockUpstream(context, async (_url, options) => {
    const payload = JSON.parse(options.body);
    sent.push(payload);
    if (requireReasoning && payload.input.at(-1)?.role !== 'user') {
      return Response.json({ error: { message: missing, type: 'invalid_request_error' } }, { status: 400 });
    }
    return responsesSse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] }]);
  });

  const { send } = fixture(undefined, { connections: [relay] });

  // Relay accepts stateless function_call_output turns without reasoning items: skip CONTINUE to keep wire prefix stable.
  const first = await send(history, 's', 'max');
  assert.equal(first.response.status, 200);
  assert.equal(first.stats.postAttempts, 1);
  assert.equal(sent.at(-1).input.at(-1).type, 'function_call_output');

  // Once a relay returns 400 missing reasoning_text, recover once with CONTINUE and remember for later handoffs.
  requireReasoning = true;
  const recovered = await send(history, 's', 'max');
  assert.equal(recovered.response.status, 200);
  assert.equal(recovered.stats.postAttempts, 2);
  assert.equal(recovered.stats.generations, 2);
  assert.deepEqual(sent.at(-1).input.at(-1), { role: 'user', content: prompt });

  // Subsequent foreign handoff bridges proactively on POST 1.
  const bridged = await send(history, 's', 'max');
  assert.equal(bridged.response.status, 200);
  assert.equal(bridged.stats.postAttempts, 1);
  assert.deepEqual(sent.at(-1).input.at(-1), { role: 'user', content: prompt });
});
