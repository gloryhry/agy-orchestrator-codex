'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { generateResponses, requestFor } = require('../lab/responses.cjs');

async function serverFor(handler, context) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  context.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

function sendEvents(response, events) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const bytes = Buffer.from(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''));
  for (let index = 0; index < bytes.length; index += 11) response.write(bytes.subarray(index, index + 11));
  response.end();
}

test('streams tool calls and replays encrypted reasoning with tool results', async context => {
  const received = [];
  const reasoning = { id: 'rs_test', type: 'reasoning', summary: [], encrypted_content: 'opaque' };
  const priorMessage = { id: 'msg_test', type: 'message', status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text: '先读文件。', annotations: [] }] };
  const baseUrl = await serverFor(async (request, response) => {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    received.push({
      path: request.url,
      authorization: request.headers.authorization,
      googleKey: request.headers['x-goog-api-key'],
      payload: JSON.parse(Buffer.concat(body).toString()),
    });
    if (received.length === 1) {
      sendEvents(response, [{ type: 'response.output_text.delta', delta: '先读文件。' }, {
        type: 'response.completed',
        response: { status: 'completed', output: [reasoning, priorMessage, {
          id: 'fc_test', type: 'function_call', call_id: 'call_test', name: 'read_file',
          arguments: '{"path":"sample.txt"}',
        }] },
      }]);
      return;
    }
    sendEvents(response, [
      { type: 'response.output_text.delta', delta: '完成' },
      { type: 'response.completed', response: { status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] },
      ], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13,
        input_tokens_details: { cached_tokens: 8 } } } },
    ]);
  }, context);
  const connection = { baseUrl, model: 'gpt-6-luna', apiKey: 'provider-key' };
  const request = {
    systemInstruction: { parts: [{ text: 'Follow the plan.' }] },
    contents: [{ role: 'user', parts: [{ text: 'Read the sample.' }] }],
    tools: [{ functionDeclarations: [{ name: 'read_file', parameters: {
      type: 'OBJECT', properties: { path: { type: 'STRING' } },
    } }] }],
    toolConfig: { functionCallingConfig: { mode: 'ANY' } },
  };
  const chunks = [];
  await generateResponses({ connection, request, reasoningEffort: 'high', onChunk: chunk => chunks.push(chunk) });
  const call = chunks[1].candidates[0].content.parts[0];
  assert.deepEqual(call.functionCall, { id: 'call_test', name: 'read_file', args: { path: 'sample.txt' } });
  assert.equal(typeof call.thoughtSignature, 'string');

  // AGY preserves thoughtSignature, but strips IDs from calls and results.
  delete call.functionCall.id;
  const followUp = {
    ...request,
    contents: [...request.contents, { role: 'model', parts: [{ text: '先读文件。' }] },
      { role: 'model', parts: [call] }, { role: 'user', parts: [{
      functionResponse: { name: 'read_file', response: { content: 'sample text' } },
    }] }],
    toolConfig: { functionCallingConfig: { mode: 'NONE' } },
  };
  const followUpChunks = [];
  await generateResponses({
    connection, request: followUp, reasoningEffort: 'high', cache: { key: 'agy-lab-test' },
    onChunk: chunk => followUpChunks.push(chunk),
  });
  assert.equal(received[0].path, '/v1/responses');
  assert.equal(received[0].authorization, 'Bearer provider-key');
  assert.equal(received[0].googleKey, undefined);
  assert.deepEqual(received[0].payload.reasoning, { effort: 'high' });
  assert.equal(received[0].payload.store, false);
  assert.equal(received[0].payload.parallel_tool_calls, false);
  assert.equal(received[0].payload.tools[0].parameters.properties.path.type, 'string');
  assert.equal(received[0].payload.tool_choice, 'required');
  assert.deepEqual(received[1].payload.input.slice(-4), [
    reasoning,
    priorMessage,
    { id: 'fc_test', type: 'function_call', call_id: 'call_test', name: 'read_file', arguments: '{"path":"sample.txt"}' },
    { type: 'function_call_output', call_id: 'call_test', output: '{"content":"sample text"}' },
  ]);
  assert.equal(received[1].payload.tool_choice, 'none');
  assert.equal(followUpChunks[0].candidates[0].content.parts[0].text, '完成');
  assert.equal(followUpChunks[1].candidates[0].finishReason, 'STOP');
  assert.equal(followUpChunks[2].usageMetadata.totalTokenCount, 13);
  assert.equal(followUpChunks[2].usageMetadata.cachedContentTokenCount, 8);
  assert.equal(received[0].payload.prompt_cache_key, undefined);
  assert.equal(received[1].payload.prompt_cache_key, 'agy-lab-test');
});

test('reports an unfinished response stream', async context => {
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    sendEvents(response, [{ type: 'response.output_text.delta', delta: 'partial' }]);
  }, context);
  await assert.rejects(generateResponses({
    connection: { baseUrl, model: 'gpt-6-luna' },
    request: { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] },
    onChunk() {},
  }), /before a finish event/);
});

function mockSubscription(context, replies, onChunk = () => {}) {
  mockUpstream(context, async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(JSON.parse(options.body).stream, true);
    return replies.shift();
  });
  return () => generateResponses({
    connection: { model: 'gpt-6.2-sol', authType: 'siwc' },
    request: {
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: {} } }] }],
    },
    onChunk,
  });
}

function subscriptionSse(body, contentType = 'text/event-stream') {
  return new Response(body, { headers: { 'content-type': contentType } });
}

function replyParts(chunks) {
  return chunks.flatMap(chunk => chunk.candidates?.[0].content.parts ?? []);
}

test('finishes at the Responses terminal event and preserves split usage without double counting reasoning', { timeout: 2000 }, async t => {
  const frames = [
    { type: 'response.in_progress', response: { usage: { input_tokens: 21117, output_tokens: 10,
      input_tokens_details: { cached_tokens: 11003, cache_write_tokens: 1000 } } } },
    { type: 'response.completed', response: { status: 'completed', output: [],
      usage: { output_tokens: 1702, total_tokens: 22819, output_tokens_details: { reasoning_tokens: 1301 } } } },
  ];
  let closed = false;
  let posts = 0;
  mockUpstream(t, url => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    posts++;
    return subscriptionSse(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('')));
        // The server keeps the connection open after its complete terminal event.
      },
      cancel() { closed = true; },
    }));
  });
  const chunks = [];
  let reported;
  const outcome = await generateResponses({
    connection: { model: 'fixture', authType: 'siwc' }, request: { contents: [] },
    onChunk: chunk => chunks.push(chunk), onUsage: counts => { reported = counts; },
  });
  assert.equal(posts, 1);
  assert.equal(closed, true);
  assert.equal(chunks[0].candidates[0].finishReason, 'STOP');
  assert.deepEqual(chunks[1].usageMetadata, {
    promptTokenCount: 21117, cachedContentTokenCount: 11003, candidatesTokenCount: 401,
    thoughtsTokenCount: 1301, totalTokenCount: 22819,
  });
  assert.equal(reported.outputTokenCount, 1702);
  assert.equal(outcome.cacheWriteTokens, 1000);
});

test('keeps a resumed subscription prefix stable when the host reorders structured tool fields', async context => {
  const payloads = [];
  const privateReasoning = { type: 'reasoning', encrypted_content: 'fixture-reasoning', summary: [] };
  const providerCall = { type: 'function_call', call_id: 'call_sample', name: 'read_file', arguments: '{ "z": 1, "a": 2 }' };
  mockUpstream(context, async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const sequence = payloads.push(JSON.parse(options.body));
    return Response.json({ status: 'completed', output: sequence === 1 ? [privateReasoning, providerCall] : [] });
  });
  const connection = { model: 'gpt-6.2-sol', authType: 'siwc' };
  const tools = [{ functionDeclarations: [{ name: 'read_file' }] }];
  const source = 'Code and notes.\n'.repeat(12_000);
  const arrayResult = [{ z: 1, a: 2 }, '  second item  '];
  const history = (args, response) => [
    { role: 'user', parts: [{ text: 'Review the file.' }] },
    { role: 'model', parts: [{ functionCall: { name: 'read_file', args } }] },
    { role: 'model', parts: [{ functionResponse: { name: 'read_file', response } }] },
    { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
    { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: arrayResult } }] },
    { role: 'user', parts: [{ text: source }] },
  ];
  const chunks = [];
  await generateResponses({ connection, request: { tools, contents: history(
    { z: 1, a: { path: 'sample.txt', limit: 20 } },
    { meta: { path: 'sample.txt', lines: 5 }, snippets: [{ z: 1, a: 2 }, '  unchanged text  '] },
  ) }, onChunk: chunk => chunks.push(chunk) });
  const [call] = replyParts(chunks);
  delete call.functionCall.id;
  const result = '{ "z": 1, "a": 2 }';
  await generateResponses({ connection, request: { tools, contents: [
    ...history({ a: { limit: 20, path: 'sample.txt' }, z: 1 },
      { snippets: [{ a: 2, z: 1 }, '  unchanged text  '], meta: { lines: 5, path: 'sample.txt' } }),
    { role: 'model', parts: [call] },
    { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: result } }] },
  ] }, onChunk() {} });
  const [first, next] = payloads.map(payload => payload.input);
  assert.ok(JSON.stringify(next.slice(0, first.length)) === JSON.stringify(first), 'old history is an identical wire prefix');
  assert.equal(first.at(-2).output, JSON.stringify(arrayResult));
  assert.deepEqual(next.slice(first.length), [
    privateReasoning, providerCall, { type: 'function_call_output', call_id: providerCall.call_id, output: result },
  ]);
});

test('delivers a complete subscription JSON response once, with its tool call and usage', async context => {
  const chunks = [];
  const reply = {
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [
      { type: 'output_text', text: '先读文件。' },
      { type: 'refusal', refusal: '文件内容不便披露。' },
    ] }, { type: 'function_call', call_id: 'call_test', name: 'read_file', arguments: '{}' }],
    usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
  };
  const send = mockSubscription(context, [Response.json(reply)], chunk => chunks.push(chunk));
  await send();
  const parts = replyParts(chunks);
  assert.deepEqual(parts.map(part => part.text).filter(Boolean), ['先读文件。', '文件内容不便披露。']);
  assert.deepEqual(parts.flatMap(part => part.functionCall ? [part.functionCall] : []), [
    { id: 'call_test', name: 'read_file', args: {} },
  ]);
  assert.deepEqual(chunks.flatMap(chunk => chunk.candidates?.[0].finishReason || []), ['STOP']);
  assert.deepEqual(chunks.flatMap(chunk => chunk.usageMetadata?.totalTokenCount ?? []), [13]);
});

test('preserves partial subscription JSON text and skips unfinished tool calls', async context => {
  const chunks = [];
  const reply = {
    status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Partial' }] },
      { type: 'function_call', call_id: 'call_test', name: 'read_file', arguments: '{' }],
  };
  const send = mockSubscription(context, [Response.json(reply)], chunk => chunks.push(chunk));
  await send();
  assert.deepEqual(replyParts(chunks), [{ text: 'Partial' }]);
  assert.deepEqual(chunks.flatMap(chunk => chunk.candidates?.[0].finishReason || []), ['MAX_TOKENS']);
});

test('uses the SSE event name when subscription data omits its type, with no repeated text', async context => {
  const chunks = [];
  const response = { status: 'completed', output: ['正在检查。', '已完成'].map(text => ({
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text }],
  })) };
  const body = 'data: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"正在检查。"}\n\n' +
    `event: response.completed\ndata: ${JSON.stringify({ response })}`;
  const send = mockSubscription(context, [subscriptionSse(body, 'application/json')], chunk => chunks.push(chunk));
  await send();
  assert.deepEqual(replyParts(chunks), [{ text: '正在检查。' }, { text: '已完成' }]);
  assert.deepEqual(chunks.flatMap(chunk => chunk.candidates?.[0].finishReason || []), ['STOP']);
});

test('preserves explicit subscription failures in JSON and SSE with HTTP 200', async context => {
  const error = { code: 'model_not_found', message: 'Model retired', request_id: 'req_fixture', detailIgnored: 'private-detail' };
  const payload = { error, output: [{ text: 'private-output' }] };
  const replies = [
    Response.json(payload),
    subscriptionSse(`data: ${JSON.stringify(payload)}\n\n`),
    subscriptionSse(`event: error\ndata: ${JSON.stringify(error)}\n\n`),
  ];
  const send = mockSubscription(context, [...replies]);
  for (const reply of replies) {
    await assert.rejects(send(), failure => {
      assert.match(failure.message, /此模型不可用.*HTTP 200.*code=model_not_found.*request_id=req_fixture.*Model retired/);
      assert.doesNotMatch(failure.message, /private-|before a finish event/);
      return true;
    }, reply.headers.get('content-type'));
  }
});

test('distinguishes subscription stream EOF, the done sentinel, and a non-stream HTML response', async context => {
  const cases = [
    [subscriptionSse('data: {"type":"response.created","response":{"input":"private-prompt"}}\n\n'),
      [/before a finish event/, /format=SSE/, /last_event=response\.created/, /end=EOF/]],
    [subscriptionSse('data: {"type":"private-custom-event"}\n\n'), [/last_event=unknown/, /end=EOF/]],
    [subscriptionSse('data: [DONE]\n\n'),
      [/before a finish event/, /format=SSE/, /last_event=none/, /end=\[DONE\]/]],
    [new Response(''), [/format=empty/, /end=EOF/]],
    [new Response('<html><body>private-page</body></html>', { headers: { 'content-type': 'text/html' } }),
      [/format=HTML/]],
  ];
  const send = mockSubscription(context, cases.map(([reply]) => reply));
  for (const [, diagnostics] of cases) {
    await assert.rejects(send(), error => {
      for (const diagnostic of diagnostics) assert.match(error.message, diagnostic);
      assert.doesNotMatch(error.message, /private-/);
      return true;
    });
  }
});

test('does not execute a tool call from a token-limited incomplete response', async context => {
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    sendEvents(response, [{ type: 'response.incomplete', response: {
      status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{
        type: 'function_call', call_id: 'call_test', name: 'read_file', arguments: '{}',
      }],
    } }]);
  }, context);
  const chunks = [];
  await generateResponses({
    connection: { baseUrl, model: 'gpt-6-luna' }, request: { contents: [] },
    onChunk: chunk => chunks.push(chunk),
  });
  assert.deepEqual(chunks[0].candidates[0].content.parts, []);
  assert.equal(chunks[0].candidates[0].finishReason, 'MAX_TOKENS');
});

test('sends compatible providers plain Responses requests and skips what cannot be replayed', async context => {
  const received = [];
  const baseUrl = await serverFor(async (request, response) => {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    received.push(JSON.parse(Buffer.concat(body).toString()));
    sendEvents(response, [
      { type: 'response.reasoning_text.delta', delta: '想一想' },
      { type: 'response.completed', response: { status: 'completed', output: [
        { id: 'rs_plain', type: 'reasoning', content: [{ type: 'reasoning_text', text: '想一想' }] },
        { id: 'ws_1', type: 'web_search_call', status: 'completed' },
        { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
      ] } },
    ]);
  }, context);
  const connection = { baseUrl, model: 'glm-5.3', apiKey: 'provider-key', wireApi: 'responses' };
  const request = {
    contents: [{ role: 'user', parts: [{ text: 'Read a.txt.' }] }],
    tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: {} } }] }],
  };
  const chunks = [];
  await generateResponses({ connection, request, serviceTier: 'fast', cache: { key: 'agy-lab-test' },
    onChunk: chunk => chunks.push(chunk) });
  assert.equal(received[0].include, undefined);
  assert.equal(received[0].prompt_cache_key, undefined);
  assert.equal(received[0].service_tier, undefined);
  assert.equal(received[0].store, false);
  assert.deepEqual(chunks[0].candidates[0].content.parts[0], { text: '想一想', thought: true });
  const call = chunks[1].candidates[0].content.parts[0];
  assert.deepEqual(call.functionCall, { id: 'call_1', name: 'read_file', args: { path: 'a.txt' } });

  delete call.functionCall.id;
  await generateResponses({
    connection, onChunk: () => {},
    request: { ...request, contents: [...request.contents, { role: 'model', parts: [call] }, { role: 'user', parts: [{
      functionResponse: { name: 'read_file', response: { content: 'text' } },
    }] }] },
  });
  assert.deepEqual(received[1].input.slice(-2), [
    { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
    { type: 'function_call_output', call_id: 'call_1', output: '{"content":"text"}' },
  ]);
});

test('states host updates to compatible providers as a user message', () => {
  const { requestFor } = require('../lab/responses.cjs');
  const request = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
  const update = { systemUpdate: 'Note from the host application.' };
  assert.equal(requestFor({ model: 'glm-5.3', wireApi: 'responses' }, request, undefined, update).input.at(-1).role, 'user');
  assert.equal(requestFor({ model: 'gpt-5.4' }, request, undefined, update).input.at(-1).role, 'developer');
});

test('official OpenAI retains cache routing and encrypted replay with redundant wireApi', () => {
  const { requestFor } = require('../lab/responses.cjs');
  const connection = { model: 'gpt-5.4', baseUrl: 'https://api.openai.com/v1', wireApi: 'responses' };
  const request = { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };
  const payload = requestFor(connection, request, 'high', { key: 'stable-key', systemUpdate: 'Updated rule.' });
  assert.equal(payload.prompt_cache_key, 'stable-key');
  assert.deepEqual(payload.include, ['reasoning.encrypted_content']);
  assert.equal(payload.input.at(-1).role, 'developer');
});

test('OpenAI proxy profile opts in to cache fields without changing unknown gateway defaults', () => {
  const { requestFor } = require('../lab/responses.cjs');
  const connection = { model: 'fixture', baseUrl: 'https://gateway.example.test/v1', wireApi: 'responses' };
  const request = { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };
  const cache = { key: 'stable-key', systemUpdate: 'Updated rule.' };
  const unknown = requestFor(connection, request, undefined, cache);
  assert.equal(unknown.prompt_cache_key, undefined);
  assert.equal(unknown.include, undefined);
  assert.equal(unknown.input.at(-1).role, 'user');
  const opted = requestFor({ ...connection, cacheProfile: 'openai' }, request, undefined, cache);
  assert.equal(opted.prompt_cache_key, 'stable-key');
  assert.deepEqual(opted.include, ['reasoning.encrypted_content']);
  assert.equal(opted.input.at(-1).role, 'developer');
  const off = requestFor({ ...connection, baseUrl: 'https://api.openai.com/v1', cacheProfile: 'off' }, request, undefined, cache);
  assert.equal(off.prompt_cache_key, undefined);
  assert.deepEqual(off.include, ['reasoning.encrypted_content']);
});

test('subscription Option A never emits allowed_tools for direct callable subsets', () => {
  const { requestFor } = require('../lab/responses.cjs');
  const connection = { model: 'gpt-5.4', authType: 'siwc' };
  for (const mode of ['AUTO', 'ANY', 'NONE']) {
    const payload = requestFor(connection, {
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      tools: [{ functionDeclarations: [{ name: 'read_file' }, { name: 'write_file' }] }],
      toolConfig: { functionCallingConfig: { mode, allowedFunctionNames: ['read_file'] } },
    });
    assert.deepEqual(payload.tools.map(tool => tool.name), ['read_file', 'write_file']);
    assert.equal(payload.tool_choice, { AUTO: undefined, ANY: 'required', NONE: 'none' }[mode]);
  }
});

for (const [name, fields] of [
  ['chat detail', { prompt_tokens_details: { cached_tokens: 17, cache_write_tokens: 5 } }],
  ['DeepSeek', { prompt_cache_hit_tokens: 17, cache_creation_input_tokens: 5 }],
  ['Anthropic gateway', { cache_read_input_tokens: 17, cache_creation_input_tokens: 5 }],
  ['flat cached tokens', { cached_tokens: 17, input_tokens_details: { cache_creation_tokens: 5 } }],
]) {
  test(`Responses reads alternative cache usage: ${name}`, async context => {
    const baseUrl = await serverFor((request, response) => {
      request.resume();
      sendEvents(response, [{ type: 'response.completed', response: {
        status: 'completed', output: [], usage: { input_tokens: 30, output_tokens: 2, total_tokens: 32, ...fields },
      } }]);
    }, context);
    const chunks = [];
    const outcome = await generateResponses({
      connection: { model: 'fixture', baseUrl, wireApi: 'responses' },
      request: { contents: [] }, onChunk: chunk => chunks.push(chunk),
    });
    assert.equal(chunks.at(-1).usageMetadata.cachedContentTokenCount, 17);
    assert.equal(outcome.cacheWriteTokens, 5);
  });
}

test('replays a reply that continued after a rejected tool call and reached the host as one message', () => {
  const call = { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{}' };
  const prefix = [{ type: 'reasoning', encrypted_content: 'state' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reading instead.' }] }];
  const thoughtSignature = Buffer.from('agy-openai-reasoning-v1:' + JSON.stringify({ call, prefix })).toString('base64');
  const history = text => ({ contents: [
    { role: 'user', parts: [{ text: 'Go.' }] },
    { role: 'model', parts: [...text.map(part => ({ text: part })), { functionCall: { id: 'call_1', name: 'read_file', args: {} }, thoughtSignature }] },
    { role: 'user', parts: [{ functionResponse: { id: 'call_1', name: 'read_file', response: {} } }] },
  ] });
  const connection = { model: 'gpt-6.2-sol', authType: 'siwc' };
  assert.deepEqual(requestFor(connection, history(['I will edit. ', 'Reading instead.']), 'low').input, [
    { role: 'user', content: 'Go.' }, { role: 'assistant', content: 'I will edit. ' },
    ...prefix, call, { type: 'function_call_output', call_id: 'call_1', output: '{}' },
  ]);
  assert.throws(() => requestFor(connection, history(['Something else.']), 'low'), /Cannot replay/);
});
