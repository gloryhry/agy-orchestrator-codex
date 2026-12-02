'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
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
