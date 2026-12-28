'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { generateResponses, requestFor } = require('../lab/responses.cjs');

test('requests API Fast in Responses without changing headers or Standard', async context => {
  const cases = [
    [{ baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.4' }, 'fast', 'priority'],
    [{ baseUrl: 'https://proxy.example/v1', model: 'openai/gpt-6.2-sol', wireApi: 'responses' }, 'fast', 'priority'],
    [{ baseUrl: 'https://proxy.example/v1', model: 'gpt-6.2-sol', wireApi: 'responses' }, undefined, undefined],
    [{ baseUrl: 'https://proxy.example/v1', model: 'glm-5.3', wireApi: 'responses' }, 'fast', undefined],
  ];
  const sent = [];
  mockUpstream(context, (url, init) => {
    sent.push([url, JSON.parse(init.body), init.headers]);
    return Response.json({ status: 'completed', service_tier: 'fast', output: [
      { type: 'message', content: [{ type: 'output_text', text: 'OK' }] },
    ] });
  });
  for (const [connection, serviceTier, expected] of cases) {
    const outcome = await generateResponses({ connection, serviceTier, request: {}, onChunk() {} });
    const [url, body, headers] = sent.at(-1);
    assert.equal(url, `${connection.baseUrl}/responses`);
    assert.equal(Object.hasOwn(body, 'service_tier'), expected !== undefined);
    assert.equal(body.service_tier, expected);
    assert.deepEqual(Object.keys(headers).sort(), ['accept', 'accept-encoding', 'content-length', 'content-type', 'user-agent']);
    assert.equal(headers['user-agent'], 'agy-lab');
    assert.equal(outcome.serviceTier, 'fast');
  }
});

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
  assert.deepEqual(received[0].payload.reasoning, { effort: 'high', summary: 'auto' });
  assert.equal(received[0].payload.store, false);
  assert.equal(received[0].payload.parallel_tool_calls, undefined);
  assert.equal(received[0].payload.tools[0].parameters.properties.path.type, 'string');
  assert.equal(received[0].payload.tool_choice, 'required');
  assert.equal(received[1].payload.parallel_tool_calls, undefined);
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
    streamRetries: 0,
  });
}

function subscriptionSse(body, contentType = 'text/event-stream') {
  return new Response(body, { headers: { 'content-type': contentType } });
}

function sseFrame(event) {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function subscriptionEvents(events) {
  return subscriptionSse(events.map(sseFrame).join(''));
}

function replyParts(chunks) {
  return chunks.flatMap(chunk => chunk.candidates?.[0].content.parts ?? []);
}

const subscriptionConnection = { model: 'fixture', authType: 'siwc' };
const resetError = () => Object.assign(new Error('fixture socket reset'), { code: 'ECONNRESET' });

function interruptibleSubscription(event) {
  let readerSource;
  const response = subscriptionSse(new ReadableStream({
    start(stream) {
      readerSource = stream;
      stream.enqueue(Buffer.from(sseFrame(event)));
    },
  }));
  return { response, reset: () => readerSource.error(resetError()) };
}

test('retries a body read reset after a tool argument delta and sends only the terminal tool', { timeout: 2000 }, async t => {
  const interrupted = interruptibleSubscription({
    type: 'response.function_call_arguments.delta', item_id: 'fc_interrupted', delta: '{"abandoned":',
  });
  const completed = subscriptionEvents([{ type: 'response.completed', response: { status: 'completed', output: [
    { type: 'function_call', call_id: 'call_final', name: 'read_file', arguments: '{"path":"result.txt"}' },
  ] } }]);
  const chunks = [];
  const failures = [];
  let posts = 0;
  mockUpstream(t, () => ++posts === 1 ? interrupted.response : completed);
  await generateResponses({
    connection: subscriptionConnection, request: { contents: [] }, streamRetryDelay: 0,
    onChunk: chunk => chunks.push(chunk), onTransportFailure: failure => failures.push(failure),
    onPhase({ phase }) {
      assert.equal(phase, 'tool-args');
      assert.equal(chunks.length, 0);
      interrupted.reset();
    },
  });
  assert.equal(posts, 2);
  assert.deepEqual(replyParts(chunks).map(part => part.functionCall), [
    { id: 'call_final', name: 'read_file', args: { path: 'result.txt' } },
  ]);
  assert.deepEqual(failures.map(({ stage, code, retry }) => [stage, code, retry]), [
    ['response_stream', 'ECONNRESET', 'stream_reset'],
  ]);
});

test('does not replay a read reset after emitting text', { timeout: 2000 }, async t => {
  const interrupted = interruptibleSubscription({ type: 'response.output_text.delta', delta: 'partial' });
  const fetch = mockUpstream(t, () => interrupted.response);
  const chunks = [];
  await assert.rejects(generateResponses({
    connection: subscriptionConnection, request: { contents: [] }, streamRetryDelay: 0,
    onChunk(chunk) { chunks.push(chunk); interrupted.reset(); },
  }), { code: 'ECONNRESET', transientStreamFailure: true });
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(replyParts(chunks), [{ text: 'partial' }]);
});

test('does not treat the downstream chunk callback throwing ECONNRESET as an upstream interruption', async t => {
  const fetch = mockUpstream(t, () => subscriptionEvents([{ type: 'response.output_text.delta', delta: 'partial' }]));
  const downstreamError = resetError();
  let deliveries = 0;
  await assert.rejects(generateResponses({
    connection: subscriptionConnection, request: { contents: [] }, streamRetryDelay: 0,
    onChunk() { deliveries++; throw downstreamError; },
  }), error => {
    assert.equal(error.code, 'ECONNRESET');
    assert.notEqual(error.transientStreamFailure, true);
    return true;
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(deliveries, 1);
});

test('does not retry complete Responses protocol failures', async t => {
  const cases = [
    ['provider error', () => subscriptionEvents([
      { type: 'response.failed', response: { error: { code: 'model_not_found' } } },
    ]), /code=model_not_found/],
    ['DONE without a terminal event', () => subscriptionSse('data: [DONE]\n\n'), /end=\[DONE\]/],
  ];
  for (const [name, reply, message] of cases) {
    await t.test(name, async context => {
      const fetch = mockUpstream(context, reply);
      await assert.rejects(generateResponses({
        connection: subscriptionConnection, request: { contents: [] }, streamRetryDelay: 0,
        onChunk() { assert.fail('an invalid response must not emit a success chunk'); },
      }), error => {
        assert.match(error.message, message);
        assert.notEqual(error.transientStreamFailure, true);
        return true;
      });
      assert.equal(fetch.mock.callCount(), 1);
    });
  }
});

test('finishes at the Responses terminal event and preserves split usage without double counting reasoning', { timeout: 2000 }, async t => {
  const frames = [
    { type: 'response.in_progress', response: { usage: { input_tokens: 21117, output_tokens: 10,
      input_tokens_details: { cached_tokens: 11003, cache_write_tokens: 1000 } } } },
    { type: 'response.completed', response: { status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done' }] }],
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
  assert.deepEqual(replyParts(chunks), [{ text: 'Done' }]);
  assert.equal(chunks[1].candidates[0].finishReason, 'STOP');
  assert.deepEqual(chunks[2].usageMetadata, {
    promptTokenCount: 21117, cachedContentTokenCount: 11003, candidatesTokenCount: 401,
    thoughtsTokenCount: 1301, totalTokenCount: 22819,
  });
  assert.equal(reported.outputTokenCount, 1702);
  assert.equal(outcome.cacheWriteTokens, 1000);
});

function emptyResponsesReply() {
  return subscriptionEvents([{ type: 'response.completed', response: {
    status: 'completed', output: [
      { type: 'reasoning', summary: [], encrypted_content: 'fixture-reasoning' },
      { type: 'message', content: [{ type: 'output_text', text: '' }] },
    ], usage: { output_tokens: 316, output_tokens_details: { reasoning_tokens: 310 } },
  } }]);
}

function assertEmptyOutput(error) {
  assert.equal(error.code, 'MODEL_OUTPUT_EMPTY');
  assert.notEqual(error.transientStreamFailure, true);
  assert.match(error.message, /end=empty_output · output_shape=list;message=1;text=0/);
  return true;
}

test('retries an empty official Responses reply before any output', async context => {
  const posts = [], chunks = [], failures = [];
  mockUpstream(context, (_url, init) => {
    posts.push(init.body);
    if (posts.length === 1) return emptyResponsesReply();
    return subscriptionEvents([{ type: 'response.completed', response: { status: 'completed', output: [
      { type: 'message', content: [{ type: 'output_text', text: 'Recovered' }] },
    ] } }]);
  });
  await generateResponses({
    connection: { baseUrl: 'https://api.openai.com/v1', model: 'fixture' }, request: { contents: [] }, streamRetryDelay: 0,
    onChunk: chunk => chunks.push(chunk), onTransportFailure: failure => failures.push(failure),
  });
  assert.equal(posts.length, 2);
  assert.equal(posts[0], posts[1]);
  assert.deepEqual(replyParts(chunks), [{ text: 'Recovered' }]);
  assert.deepEqual(chunks.flatMap(chunk => chunk.candidates?.[0].finishReason || []), ['STOP']);
  assert.deepEqual(failures.map(({ stage, retry, httpStatus }) => [stage, retry, httpStatus]), [
    ['response_stream', 'empty_output', 200],
  ]);
});

test('returns the empty output error after one retry without marking it transient', async context => {
  const failures = [];
  const fetch = mockUpstream(context, emptyResponsesReply);
  await assert.rejects(generateResponses({
    connection: subscriptionConnection, request: { contents: [] }, streamRetryDelay: 0,
    onChunk() { assert.fail('an empty response must not emit a success chunk'); },
    onTransportFailure: failure => failures.push(failure),
  }), assertEmptyOutput);
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(failures.map(({ retry }) => retry), ['empty_output', undefined]);
});

test('does not retry empty output once transient retries spent the shared budget', async context => {
  let posts = 0;
  const failures = [];
  mockUpstream(context, () => {
    if (++posts <= 2) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET', syscall: 'read' } });
    return emptyResponsesReply();
  });
  await assert.rejects(generateResponses({
    connection: subscriptionConnection, request: { contents: [] }, streamRetryDelay: 0,
    onChunk() { assert.fail('an empty response must not emit a success chunk'); },
    onTransportFailure: failure => failures.push(failure),
  }), assertEmptyOutput);
  assert.equal(posts, 3);
  assert.deepEqual(failures.map(({ retry }) => retry), ['read_reset', 'read_reset', undefined]);
});

test('rejects empty Responses JSON with retries disabled and does not retry after visible reasoning', async context => {
  const terminal = { status: 'completed', output: [], usage: { input_tokens: 12, output_tokens: 5 } };
  const replies = [
    Response.json(terminal),
    subscriptionEvents([
      { type: 'response.reasoning_summary_text.delta', delta: 'internal reasoning' },
      { type: 'response.output_text.delta', delta: ' \n' },
      { type: 'response.output_text.done', text: ' \n' },
      { type: 'response.completed', response: terminal },
    ]),
  ];
  const fetch = mockUpstream(context, () => replies.shift());
  for (const [streamRetries, parts] of [[0, []], [undefined, [{ text: 'internal reasoning', thought: true }, { text: ' \n' }]]]) {
    const before = fetch.mock.callCount();
    const chunks = [];
    let usage;
    await assert.rejects(generateResponses({ connection: { model: 'fixture', authType: 'siwc' },
      request: { contents: [] }, streamRetries, streamRetryDelay: 0,
      onChunk: chunk => chunks.push(chunk), onUsage: report => { usage = report; },
    }), { code: 'MODEL_OUTPUT_EMPTY', message: /no text or tool calls.*end=empty_output/ });
    assert.equal(fetch.mock.callCount(), before + 1);
    assert.deepEqual(replyParts(chunks), parts);
    assert.equal(chunks.some(chunk => chunk.candidates?.[0].finishReason), false);
    assert.equal(usage.outputTokenCount, 5);
  }
});

test('keeps a resumed subscription prefix stable when the host reorders structured tool fields', async context => {
  const payloads = [];
  const privateReasoning = { type: 'reasoning', encrypted_content: 'fixture-reasoning', summary: [] };
  const providerCall = { type: 'function_call', call_id: 'call_sample', name: 'read_file', arguments: '{ "z": 1, "a": 2 }' };
  mockUpstream(context, async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const sequence = payloads.push(JSON.parse(options.body));
    const output = sequence === 1 ? [privateReasoning, providerCall]
      : [{ type: 'message', content: [{ type: 'output_text', text: 'Done' }] }];
    return Response.json({ status: 'completed', output });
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
    'data: {"type":"response.output_text.done","text":"正在检查。"}\n\n' +
    `event: response.completed\ndata: ${JSON.stringify({ response })}`;
  const send = mockSubscription(context, [subscriptionSse(body, 'application/json')], chunk => chunks.push(chunk));
  await send();
  assert.deepEqual(replyParts(chunks), [{ text: '正在检查。' }, { text: '已完成' }]);
  assert.deepEqual(chunks.flatMap(chunk => chunk.candidates?.[0].finishReason || []), ['STOP']);
});

test('uses the terminal text after whitespace-only deltas instead of older done text', async context => {
  const chunks = [];
  const reply = subscriptionEvents([
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: ' \n' },
    { type: 'response.output_text.done', output_index: 0, content_index: 0, text: 'Older text' },
    { type: 'response.output_text.done', output_index: 1, content_index: 0, text: 'Unconfirmed text' },
    { type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [
      { type: 'output_text', text: 'Terminal text' },
    ] }] } },
  ]);
  const send = mockSubscription(context, [reply], chunk => chunks.push(chunk));
  await send();
  assert.deepEqual(replyParts(chunks), [{ text: ' \n' }, { text: 'Terminal text' }]);
  assert.equal(chunks.at(-1).candidates[0].finishReason, 'STOP');
});

test('does not replay a blank delta as a separate terminal part', async context => {
  const chunks = [];
  const reply = subscriptionEvents([
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '\n' },
    { type: 'response.output_text.delta', output_index: 0, content_index: 1, delta: 'Answer' },
    { type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [
      { type: 'output_text', text: '\n' }, { type: 'output_text', text: 'Answer' },
    ] }] } },
  ]);
  await mockSubscription(context, [reply], chunk => chunks.push(chunk))();
  assert.deepEqual(replyParts(chunks), [{ text: '\n' }, { text: 'Answer' }]);
});

for (const fromDone of [false, true]) {
  test(`does not repeat a leading blank delta when restoring text from ${fromDone ? 'done' : 'the terminal snapshot'}`, async context => {
    const chunks = [];
    const message = { type: 'message', content: [{ type: 'output_text', text: '\nHello' }] };
    const reply = subscriptionEvents([
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '\n' },
      ...(fromDone ? [{ type: 'response.output_item.done', output_index: 0, item: message }] : []),
      { type: 'response.completed', response: { status: 'completed', output: fromDone ? [] : [message] } },
    ]);
    await mockSubscription(context, [reply], chunk => chunks.push(chunk))();
    assert.deepEqual(replyParts(chunks), [{ text: '\n' }, { text: 'Hello' }]);
  });
}

test('recovers distinct unindexed messages alongside indexed parts without repeating the same item', async context => {
  const chunks = [];
  const reply = subscriptionEvents([
    { type: 'response.output_text.done', output_index: 0, content_index: 0, text: 'Indexed' },
    { type: 'response.output_text.done', item_id: 'm1', text: 'First' },
    { type: 'response.output_item.done', item: { id: 'm1', type: 'message', content: [{ type: 'output_text', text: 'First' }] } },
    { type: 'response.output_text.done', item_id: 'm2', content_index: 0, text: 'Second' },
    { type: 'response.completed', response: { status: 'completed', output: [] } },
  ]);
  await mockSubscription(context, [reply], chunk => chunks.push(chunk))();
  assert.deepEqual(replyParts(chunks), [{ text: 'Indexed' }, { text: 'First' }, { text: 'Second' }]);
});

test('recovers missing or blank terminal text and refusals from completed parts once', async context => {
  const chunks = [];
  const outputText = { type: 'output_text', text: 'Text from done' };
  const reply = subscriptionEvents([
    { type: 'response.output_text.done', output_index: 0, content_index: 0, text: outputText.text },
    { type: 'response.output_text.done', text: outputText.text },
    { type: 'response.content_part.done', output_index: 0, content_index: 0, part: outputText },
    { type: 'response.output_item.done', output_index: 1,
      item: { type: 'message', content: [{ type: 'output_text', text: 'Text from item' }] } },
    { type: 'response.content_part.done', output_index: 0, content_index: 1,
      part: { type: 'output_text', text: 'Text from part' } },
    { type: 'response.refusal.done', refusal: 'Refusal from done' },
    { type: 'response.completed', response: { status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '\n ' }] }] } },
  ]);
  const send = mockSubscription(context, [reply], chunk => chunks.push(chunk));
  await send();
  assert.deepEqual(replyParts(chunks), [
    { text: 'Text from done' }, { text: 'Text from part' }, { text: 'Text from item' }, { text: 'Refusal from done' },
  ]);
  assert.equal(chunks.at(-1).candidates[0].finishReason, 'STOP');
});

test('does not replay done text after failed or incomplete terminal events', async context => {
  const chunks = [];
  const done = { type: 'response.output_text.done', text: 'private-done-text' };
  const failure = { type: 'response.failed', response: { status: 'failed', error: { code: 'model_not_found' } } };
  const replies = [subscriptionEvents([done, failure]), ...['content_filter', 'max_output_tokens'].map(reason =>
    subscriptionEvents([done, { type: 'response.incomplete', response: { status: 'incomplete',
      incomplete_details: { reason }, output: [] } }]))];
  const send = mockSubscription(context, replies, chunk => chunks.push(chunk));
  await assert.rejects(send(), error => {
    assert.match(error.message, /code=model_not_found/);
    assert.doesNotMatch(error.message, /private-done-text|no text or tool calls/);
    return true;
  });
  assert.deepEqual(chunks, []);
  await send();
  await send();
  assert.deepEqual(replyParts(chunks), []);
  assert.deepEqual(chunks.map(chunk => chunk.candidates[0].finishReason), ['SAFETY', 'MAX_TOKENS']);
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

function providerMessage(text, id) {
  return { id, type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text }] };
}

function providerReadCall(number, args) {
  return { id: `fc_${number}`, type: 'function_call', call_id: `call_${number}`, name: 'read_file', arguments: args };
}

function readResult(text, id) {
  return { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: text, ...(id && { id }) } }] };
}

function providerResult(number, output) {
  return { type: 'function_call_output', call_id: `call_${number}`, output };
}

test('replays compatible Responses history when the host omits or rewrites commentary', async context => {
  const received = [];
  const first = providerReadCall(1, '{"path":"a.txt"}');
  const second = providerReadCall(2, '{ "path": "b.txt" }');
  const replies = [[
    { id: 'rs_plain', type: 'reasoning', content: [{ type: 'reasoning_text', text: '想一想' }] },
    { id: 'ws_1', type: 'web_search_call', status: 'completed' },
    providerMessage('先读文件。', 'msg_1'), first,
  ], [providerMessage('再读一个。', 'msg_2'), second], [providerMessage('完成。', 'msg_3')]];
  mockUpstream(context, (url, options) => {
    assert.equal(url, 'https://compatible.example/v1/responses');
    received.push(JSON.parse(options.body));
    const response = { status: 'completed', output: replies.shift() };
    if (received.length !== 1) return Response.json(response);
    return subscriptionSse([
      { type: 'response.reasoning_text.delta', delta: '想一想' },
      { type: 'response.completed', response },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  const connection = { baseUrl: 'https://compatible.example/v1', model: 'glm-5.3', wireApi: 'responses' };
  const contents = [{ role: 'user', parts: [{ text: 'Read the files.' }] }];
  const tools = [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: {} } }] }];
  const send = async () => {
    const chunks = [];
    await generateResponses({ connection, request: { contents, tools }, serviceTier: 'fast', cache: { key: 'agy-lab-test' },
      onChunk: chunk => chunks.push(chunk) });
    return replyParts(chunks);
  };
  const [thought, , firstPart] = await send();
  assert.equal(received[0].include, undefined);
  assert.equal(received[0].prompt_cache_key, 'agy-lab-test');
  assert.equal(received[0].service_tier, undefined);
  assert.equal(received[0].store, false);
  assert.deepEqual(thought, { text: '想一想', thought: true });
  assert.deepEqual(firstPart.functionCall, { id: 'call_1', name: 'read_file', args: { path: 'a.txt' } });
  delete firstPart.functionCall.id;
  contents.push({ role: 'model', parts: [firstPart] }, readResult('file A'));
  const [, secondPart] = await send();
  delete secondPart.functionCall.id;
  contents.push({ role: 'model', parts: [{ text: '宿主保留的说明。' }, secondPart] }, readResult('file B'));
  await send();

  const plainReasoning = { id: 'rs_plain', type: 'reasoning', content: [{ type: 'reasoning_text', text: '想一想' }] };
  assert.deepEqual(received[1].input, [{ role: 'user', content: 'Read the files.' }, plainReasoning, first, providerResult(1, 'file A')]);
  assert.deepEqual(received[2].input, [
    ...received[1].input, { role: 'assistant', content: '宿主保留的说明。' }, second, providerResult(2, 'file B'),
  ]);
});

test('states host updates to compatible providers as a user message and sends prompt_cache_key to OpenAI Responses relays', () => {
  const { requestFor } = require('../lab/responses.cjs');
  const request = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
  const update = { historyUpdates: [{ after: 1, text: 'Note from the host application.' }], key: 'agy-lab-session', session: 'agy-lab-session' };
  const nonOpenAi = requestFor({ model: 'glm-5.3', wireApi: 'responses' }, request, undefined, update);
  const relayOpenAi = requestFor({ model: 'openai/gpt-6.2-sol', wireApi: 'responses' }, request, undefined, update);
  const opencodeSession = requestFor({ baseUrl: 'https://opencode.ai/zen/go/v1', model: 'deepseek-v4.1-flash', wireApi: 'responses' }, request, undefined, update);
  const opencodeSessionless = requestFor({ baseUrl: 'https://opencode.ai/zen/go/v1', model: 'deepseek-v4.1-flash', wireApi: 'responses' }, request, undefined, { key: 'agy-lab-model' });
  const official = requestFor({ model: 'gpt-5.4' }, request, undefined, update);
  assert.equal(nonOpenAi.input.at(-1).role, 'user');
  assert.equal(nonOpenAi.prompt_cache_key, 'agy-lab-session');
  const disabled = requestFor({ model: 'glm-5.3', wireApi: 'responses', cacheProfile: 'off' }, request, undefined, update);
  assert.equal(disabled.prompt_cache_key, undefined);
  assert.equal(nonOpenAi.include, undefined);
  assert.equal(relayOpenAi.input.at(-1).role, 'user');
  assert.equal(relayOpenAi.prompt_cache_key, 'agy-lab-session');
  assert.equal(relayOpenAi.include, undefined);
  assert.equal(opencodeSession.prompt_cache_key, 'agy-lab-session');
  assert.equal(opencodeSession.include, undefined);
  assert.equal(opencodeSessionless.prompt_cache_key, undefined);
  assert.equal(official.input.at(-1).role, 'developer');
  assert.equal(official.prompt_cache_key, 'agy-lab-session');

  const relayOpenAiHigh = requestFor({ model: 'openai/gpt-6.2-sol', wireApi: 'responses' }, request, 'high', update);
  const relayOpenAiNone = requestFor({ model: 'openai/gpt-6.2-sol', wireApi: 'responses' }, request, 'none', update);
  const opencodeHigh = requestFor({ baseUrl: 'https://opencode.ai/zen/go/v1', model: 'deepseek-v4.1-flash', wireApi: 'responses' }, request, 'high', update);
  const opencodeNone = requestFor({ baseUrl: 'https://opencode.ai/zen/go/v1', model: 'deepseek-v4.1-flash', wireApi: 'responses' }, request, 'none', update);
  const nonOpenAiHigh = requestFor({ model: 'glm-5.3', wireApi: 'responses' }, request, 'high', update);
  assert.deepEqual(relayOpenAiHigh.include, ['reasoning.encrypted_content']);
  assert.deepEqual(relayOpenAiHigh.reasoning, { effort: 'high', summary: 'auto' });
  assert.equal(relayOpenAiNone.include, undefined);
  assert.deepEqual(opencodeHigh.include, ['reasoning.encrypted_content']);
  assert.equal(opencodeNone.include, undefined);
  assert.deepEqual(nonOpenAiHigh.include, ['reasoning.encrypted_content']);
  assert.deepEqual(nonOpenAiHigh.reasoning, { effort: 'high' });
  const officialHigh = requestFor({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol' }, request, 'high', update);
  assert.deepEqual(officialHigh.include, ['reasoning.encrypted_content']);
  assert.deepEqual(officialHigh.reasoning, { effort: 'high', summary: 'auto' });
});

function responsesSse(output) {
  return subscriptionEvents([{ type: 'response.completed', response: { status: 'completed', output } }]);
}

test('replays plain reasoning for compatible DeepSeek Responses and keeps official or generic relays strict', async context => {
  const sent = [];
  mockUpstream(context, async (_url, options) => {
    const payload = JSON.parse(options.body);
    sent.push(payload);
    if (sent.length === 1) {
      return responsesSse([
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: '检查文件中' }] },
        { type: 'function_call', call_id: 'call_plain', name: 'read_file', arguments: '{"path":"a.txt"}' },
      ]);
    }
    return responsesSse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] }]);
  });
  const connection = {
    baseUrl: 'https://opencode.ai/zen/v1', model: 'deepseek-v4.1-flash', wireApi: 'responses', apiKey: 'fixture-key',
  };
  const tools = [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: {} } }] }];
  const chunks = [];
  await generateResponses({
    connection, request: { sessionId: 's', tools, contents: [{ role: 'user', parts: [{ text: 'Read a.txt.' }] }] },
    reasoningEffort: 'high', onChunk: chunk => chunks.push(chunk),
  });
  const call = replyParts(chunks).find(part => part.functionCall);
  assert.deepEqual(call.functionCall, { id: 'call_plain', name: 'read_file', args: { path: 'a.txt' } });
  delete call.functionCall.id;
  await generateResponses({
    connection, reasoningEffort: 'high', onChunk() {},
    request: { sessionId: 's', tools, contents: [
      { role: 'user', parts: [{ text: 'Read a.txt.' }] },
      { role: 'model', parts: [call] },
      { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { output: 'ok' } } }] },
    ] },
  });
  assert.deepEqual(sent[0].include, ['reasoning.encrypted_content']);
  assert.deepEqual(sent[1].input.slice(1), [
    { type: 'reasoning', content: [{ type: 'reasoning_text', text: '检查文件中' }] },
    { type: 'function_call', call_id: 'call_plain', name: 'read_file', arguments: '{"path":"a.txt"}' },
    { type: 'function_call_output', call_id: 'call_plain', output: '{"output":"ok"}' },
  ]);

  // Official OpenAI and ChatGPT subscription still reject plain reasoning without encrypted_content.
  for (const strictConnection of [
    { baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol', apiKey: 'fixture-key' },
    { model: 'gpt-6.2-sol', authType: 'siwc' },
  ]) {
    mockUpstream(context, () => responsesSse([
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'plain should be refused' }] },
      { type: 'function_call', call_id: 'call_plain', name: 'read_file', arguments: '{}' },
    ]));
    await assert.rejects(generateResponses({
      connection: strictConnection, request: { contents: [] }, reasoningEffort: 'high', onChunk() {},
    }), /encrypted reasoning/i);
  }

  // Generic compatible relays now preserve and replay plain reasoning across tool turns.
  const genericSent = [];
  mockUpstream(context, async (_url, options) => {
    genericSent.push(JSON.parse(options.body));
    if (genericSent.length === 1) {
      return responsesSse([
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'preserve me' }] },
        { type: 'function_call', call_id: 'call_generic', name: 'read_file', arguments: '{}' },
      ]);
    }
    return responsesSse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] }]);
  });
  const genericConnection = { baseUrl: 'https://compatible.example/v1', model: 'glm-5.3', wireApi: 'responses' };
  const genericChunks = [];
  await generateResponses({ connection: genericConnection, request: { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }, onChunk: c => genericChunks.push(c) });
  const genericCall = replyParts(genericChunks).find(part => part.functionCall);
  await generateResponses({ connection: genericConnection, request: { contents: [
    { role: 'user', parts: [{ text: 'Hi' }] },
    { role: 'model', parts: [genericCall] },
    { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { output: 'ok' } } }] },
  ] }, onChunk() {} });
  assert.deepEqual(genericSent[1].input.find(item => item.type === 'reasoning'), {
    type: 'reasoning', content: [{ type: 'reasoning_text', text: 'preserve me' }],
  });
});

test('subscription requests auto reasoning summaries when enabled and downgrade once for unsupported accounts', async context => {
  const { requestFor } = require('../lab/responses.cjs');
  const request = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
  const high = requestFor({ model: 'gpt-6.3-astra', authType: 'siwc' }, request, 'high');
  const none = requestFor({ model: 'gpt-6.3-astra', authType: 'siwc' }, request, 'none');
  assert.deepEqual(high.reasoning, { effort: 'high', summary: 'auto' });
  assert.deepEqual(none.reasoning, { effort: 'none' });

  const sent = [];
  let rejectSummary = true;
  mockUpstream(context, async (_url, options) => {
    const payload = JSON.parse(options.body);
    sent.push(payload);
    if (rejectSummary && payload.reasoning?.summary) {
      return Response.json({
        error: {
          message: 'Validation error: reasoning.summary is not supported for this account',
          type: 'invalid_request_error',
          param: 'reasoning.summary',
          code: 'subscription_sharing_unsupported_capability',
        },
      }, { status: 400 });
    }
    return responsesSse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }]);
  });
  const connection = { model: 'summary-fixture-model-a', authType: 'siwc', siwcAccountId: 'summary-account-a' };
  const firstChunks = [];
  await generateResponses({
    connection, request, reasoningEffort: 'high', onChunk: chunk => firstChunks.push(chunk),
  });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].reasoning, { effort: 'high', summary: 'auto' });
  assert.deepEqual(sent[1].reasoning, { effort: 'high' });
  assert.deepEqual(replyParts(firstChunks), [{ text: 'OK' }]);

  // Remembered for the same account + model without retrying again.
  const secondChunks = [];
  await generateResponses({
    connection, request, reasoningEffort: 'high', onChunk: chunk => secondChunks.push(chunk),
  });
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2].reasoning, { effort: 'high' });
  assert.deepEqual(replyParts(secondChunks), [{ text: 'OK' }]);

  // A different account still enables summary automatically.
  const otherConnection = { model: 'summary-fixture-model-a', authType: 'siwc', siwcAccountId: 'summary-account-b' };
  await generateResponses({ connection: otherConnection, request, reasoningEffort: 'high', onChunk() {} });
  assert.deepEqual(sent[3].reasoning, { effort: 'high', summary: 'auto' });
  assert.deepEqual(sent[4].reasoning, { effort: 'high' });

  // Unrelated HTTP 400 does not disable summary fallback.
  sent.length = 0;
  rejectSummary = false;
  let failOnce = true;
  mockUpstream(context, async (_url, options) => {
    sent.push(JSON.parse(options.body));
    if (failOnce) {
      failOnce = false;
      return Response.json({ error: { message: 'invalid tool schema', type: 'invalid_request_error' } }, { status: 400 });
    }
    return responsesSse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }]);
  });
  const unrelatedConn = { model: 'summary-fixture-model-b', authType: 'siwc', siwcAccountId: 'summary-account-c' };
  await assert.rejects(generateResponses({
    connection: unrelatedConn, request, reasoningEffort: 'high', onChunk() {},
  }), /invalid tool schema/);
  assert.equal(sent.length, 1);
  await generateResponses({ connection: unrelatedConn, request, reasoningEffort: 'high', onChunk() {} });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].reasoning, { effort: 'high', summary: 'auto' });
});

test('downgrades unsupported include and reasoning.summary once per endpoint and remembers them', async context => {
  const sent = [];
  mockUpstream(context, async (_url, options) => {
    const payload = JSON.parse(options.body);
    sent.push(payload);
    if (payload.include) {
      return Response.json({
        error: { message: 'Invalid parameter: include is not supported for this endpoint', type: 'invalid_request_error' },
      }, { status: 400 });
    }
    if (payload.reasoning?.summary) {
      return Response.json({
        error: { message: 'Your organization must be verified to use reasoning.summary', type: 'invalid_request_error' },
      }, { status: 400 });
    }
    return responsesSse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }]);
  });
  const request = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };

  // Compatible OpenAI-family relay rejects include first, then summary: degrades both and remembers.
  const relayOpenAi = {
    id: 'downgrade-relay', baseUrl: 'https://relay.example/v1', model: 'gpt-6.2-sol', wireApi: 'responses', cacheProfile: 'off',
  };
  const descriptors = [];
  await generateResponses({ connection: relayOpenAi, request, reasoningEffort: 'high', cache: { key: 'fixture-key' },
    onPost: descriptor => descriptors.push(descriptor), onChunk() {} });
  assert.equal(sent.length, 3);
  assert.equal(descriptors.length, 3);
  assert.ok(sent.every(payload => !('prompt_cache_key' in payload)));
  assert.ok(descriptors.every(row => row.configuredCacheProfile === 'off' && !row.cacheKeySent));
  assert.equal(new Set(descriptors.map(row => row.bodyIdentityHash)).size, 3);
  assert.deepEqual(descriptors.map(row => row.payloadBytes), sent.map(payload => Buffer.byteLength(JSON.stringify(payload))));
  assert.deepEqual(sent[0].include, ['reasoning.encrypted_content']);
  assert.deepEqual(sent[0].reasoning, { effort: 'high', summary: 'auto' });
  assert.equal(sent[1].include, undefined);
  assert.deepEqual(sent[1].reasoning, { effort: 'high', summary: 'auto' });
  assert.equal(sent[2].include, undefined);
  assert.deepEqual(sent[2].reasoning, { effort: 'high' });

  // Second call remembers both downgrades without retrying.
  sent.length = 0;
  await generateResponses({ connection: relayOpenAi, request, reasoningEffort: 'high', onChunk() {} });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].include, undefined);
  assert.deepEqual(sent[0].reasoning, { effort: 'high' });

  // A different compatible relay still sends include and retains its non-OpenAI reasoning shape.
  sent.length = 0;
  const otherRelay = { id: 'other-relay', baseUrl: 'https://other.example/v1', model: 'glm-5.3', wireApi: 'responses' };
  await generateResponses({ connection: otherRelay, request, reasoningEffort: 'high', onChunk() {} });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].include, ['reasoning.encrypted_content']);
  assert.deepEqual(sent[0].reasoning, { effort: 'high' });
  assert.equal(sent[1].include, undefined);
  assert.deepEqual(sent[1].reasoning, { effort: 'high' });
});

test('official OpenAI retains cache routing and encrypted replay with redundant wireApi', () => {
  const { requestFor } = require('../lab/responses.cjs');
  const connection = { model: 'gpt-5.4', baseUrl: 'https://api.openai.com/v1', wireApi: 'responses' };
  const request = { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };
  const payload = requestFor(connection, request, 'high', { key: 'stable-key', historyUpdates: [{ after: 1, text: 'Updated rule.' }] });
  assert.equal(payload.prompt_cache_key, 'stable-key');
  assert.deepEqual(payload.include, ['reasoning.encrypted_content']);
  assert.deepEqual(payload.input.at(-1), { role: 'developer', content: 'Updated rule.' });
});

test('compatible Responses gateways send prompt_cache_key by default under auto while preserving opt-out and full openai profile', () => {
  const { requestFor } = require('../lab/responses.cjs');
  const connection = { model: 'fixture', baseUrl: 'https://gateway.example.test/v1', wireApi: 'responses' };
  const request = { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };
  const cache = { key: 'stable-key', historyUpdates: [{ after: 1, text: 'Updated rule.' }] };
  const unknown = requestFor(connection, request, undefined, cache);
  assert.equal(unknown.prompt_cache_key, 'stable-key');
  assert.equal(unknown.include, undefined);
  assert.deepEqual(unknown.input.at(-1), { role: 'user', content: 'Updated rule.' });
  const keyOnly = requestFor({ ...connection, cacheProfile: 'key-only' }, request, undefined, cache);
  assert.equal(keyOnly.prompt_cache_key, 'stable-key');
  assert.equal(keyOnly.include, undefined);
  assert.deepEqual(keyOnly.input.at(-1), { role: 'user', content: 'Updated rule.' });
  const opted = requestFor({ ...connection, cacheProfile: 'openai' }, request, undefined, cache);
  assert.equal(opted.prompt_cache_key, 'stable-key');
  assert.deepEqual(opted.include, ['reasoning.encrypted_content']);
  assert.deepEqual(opted.input.at(-1), { role: 'developer', content: 'Updated rule.' });
  const gatewayOff = requestFor({ ...connection, cacheProfile: 'off' }, request, undefined, cache);
  assert.equal(gatewayOff.prompt_cache_key, undefined);
  assert.equal(gatewayOff.include, undefined);
  const off = requestFor({ ...connection, baseUrl: 'https://api.openai.com/v1', cacheProfile: 'off' }, request, undefined, cache);
  assert.equal(off.prompt_cache_key, undefined);
  assert.deepEqual(off.include, ['reasoning.encrypted_content']);
});

test('third-party Responses normalizes tool JSON key order identically across turns', () => {
  const { requestFor } = require('../lab/responses.cjs');
  const connection = { model: 'gpt-6-astra', baseUrl: 'https://gateway.example.test/v1', wireApi: 'responses' };
  const makeRequest = (args, response) => ({
    contents: [
      { role: 'user', parts: [{ text: 'run tool' }] },
      { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read_file', args } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'read_file', response } }] },
    ],
  });
  const first = requestFor(connection, makeRequest({ b: 2, a: { z: 1, y: 2 } }, { ok: true, data: { k2: 'b', k1: 'a' } }));
  const second = requestFor(connection, makeRequest({ a: { y: 2, z: 1 }, b: 2 }, { data: { k1: 'a', k2: 'b' }, ok: true }));
  assert.equal(JSON.stringify(first), JSON.stringify(second));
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
        status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }], usage: { input_tokens: 30, output_tokens: 2, total_tokens: 32, ...fields },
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

test('retries SSE response.failed server_error before output and preserves detail after partial output', { timeout: 2000 }, async t => {
  let posts = 0;
  const fetch = mockUpstream(t, () => (++posts === 1
    ? subscriptionEvents([{ type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'Network connection lost.' } } }])
    : subscriptionEvents([{ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Recovered' }] }] } }])));
  const chunks = [];
  const failures = [];
  await generateResponses({
    connection: subscriptionConnection, request: { contents: [] }, streamRetryDelay: 0,
    onChunk: chunk => chunks.push(chunk), onTransportFailure: failure => failures.push(failure),
  });
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(failures.map(({ stage, retry }) => [stage, retry]), [
    ['response_stream', 'stream_reset'],
  ]);
  assert.deepEqual(replyParts(chunks), [{ text: 'Recovered' }]);

  let dropPosts = 0;
  const dropFetch = mockUpstream(t, () => {
    dropPosts++;
    return subscriptionEvents([
      { type: 'response.output_text.delta', delta: 'partial' },
      { type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'Network connection lost.' } } },
    ]);
  });
  const partialChunks = [];
  await assert.rejects(generateResponses({
    connection: subscriptionConnection, request: { contents: [] }, streamRetryDelay: 0,
    onChunk: chunk => partialChunks.push(chunk),
  }), error => {
    assert.equal(error.transientStreamFailure, true);
    assert.match(error.message, /code=server_error.*Network connection lost/);
    return true;
  });
  assert.equal(dropFetch.mock.callCount(), 1);
  assert.equal(dropPosts, 1);
  assert.deepEqual(replyParts(partialChunks), [{ text: 'partial' }]);
});

test('does not mark JSON or non-transient SSE response failures as transient stream resets', async t => {
  const jsonFetch = mockUpstream(t, () => Response.json({
    status: 'failed', error: { code: 'server_error', message: 'Network connection lost.' },
  }));
  await assert.rejects(generateResponses({
    connection: subscriptionConnection, request: { contents: [] }, streamRetryDelay: 0, onChunk() {},
  }), error => {
    assert.notEqual(error.transientStreamFailure, true);
    return true;
  });
  assert.equal(jsonFetch.mock.callCount(), 1);

  const cases = [
    { code: 'model_not_found', message: 'Missing model' },
    { code: 'subscription_sharing_usage_limit_exceeded', message: 'Limit reached' },
    { code: 'server_error', type: 'invalid_request_error', message: 'Invalid request' },
  ];
  for (const errorBody of cases) {
    const fetch = mockUpstream(t, () => subscriptionEvents([
      { type: 'response.failed', response: { status: 'failed', error: errorBody } },
    ]));
    await assert.rejects(generateResponses({
      connection: subscriptionConnection, request: { contents: [] }, streamRetryDelay: 0, onChunk() {},
    }), error => {
      assert.notEqual(error.transientStreamFailure, true, errorBody.code);
      return true;
    });
    assert.equal(fetch.mock.callCount(), 1, errorBody.code);
  }
});

function signedReadCall(call, prefix, id) {
  const thoughtSignature = Buffer.from('agy-openai-reasoning-v1:' + JSON.stringify({ call, prefix })).toString('base64');
  return { functionCall: { name: call.name, args: JSON.parse(call.arguments), ...(id && { id }) }, thoughtSignature };
}

function subscriptionInput(contents) {
  return requestFor({ model: 'gpt-6.2-sol', authType: 'siwc' }, { contents }, 'low').input;
}

test('isolates tool replay when successive turns reuse a host call ID', () => {
  const first = providerReadCall(1, '{"path":"a"}');
  const second = providerReadCall(2, '{"path":"b"}');
  const stateA = { type: 'reasoning', encrypted_content: 'A' };
  const stateB = { type: 'reasoning', encrypted_content: 'B' };
  const turns = [
    signedReadCall(first, [stateA]),
    signedReadCall(second, [stateB]),
    { functionCall: { name: 'read_file', args: { path: 'c' } } },
  ];
  const contents = turns.flatMap((part, index) => {
    part.functionCall.id = 'reused';
    return [{ role: 'model', parts: [part] }, readResult(['A', 'B', 'C'][index])];
  });
  assert.deepEqual(subscriptionInput(contents), [
    stateA, first, providerResult(1, 'A'), stateB, second, providerResult(2, 'B'),
    { type: 'function_call', call_id: 'reused', name: 'read_file', arguments: '{"path":"c"}' },
    { type: 'function_call_output', call_id: 'reused', output: 'C' },
  ]);
});

test('replays a reply that continued after a rejected tool call and preserves host text on mismatch', () => {
  const call = providerReadCall(1, '{}');
  const reasoning = { type: 'reasoning', encrypted_content: 'state' };
  const commentary = providerMessage('Reading instead.', 'msg_1');
  const signed = signedReadCall(call, [reasoning, commentary]);
  const user = { role: 'user', content: 'Go.' };
  const input = (...text) => subscriptionInput([
    { role: 'user', parts: [{ text: user.content }] },
    { role: 'model', parts: [...text.map(part => ({ text: part })), signed] }, readResult('{}'),
  ]);
  assert.deepEqual(input('I will edit. ', 'Reading instead.'), [
    user, { role: 'assistant', content: 'I will edit. ' }, reasoning, commentary, call, providerResult(1, '{}'),
  ]);
  assert.deepEqual(input('Something else.'), [
    user, { role: 'assistant', content: 'Something else.' }, reasoning, call, providerResult(1, '{}'),
  ]);
});

test('matches normalized commentary across provider fragments and host message boundaries', () => {
  const call = providerReadCall(1, '{}');
  const prefix = [{ type: 'reasoning', encrypted_content: 'state' },
    providerMessage('先读\n', 'msg_1'), providerMessage('再检查。', 'msg_2')];
  const earlier = '之前的说明。\r\n';
  for (const texts of [[`${earlier}先读\r\n再检查。 \t\r\n`], [`${earlier}先读\r`, '\n再', '检查。 \t\r\n']]) {
    const host = texts.map(text => ({ role: 'model', parts: [{ text }] }));
    host.at(-1).parts.push(signedReadCall(call, prefix));
    assert.deepEqual(subscriptionInput([...host, readResult('{}')]), [
      { role: 'assistant', content: earlier }, ...prefix, call, providerResult(1, '{}'),
    ]);
  }
});

test('replays signed commentary across a split sentence and keeps earlier assistant text', () => {
  const call = providerReadCall(1, '{}');
  const commentary = providerMessage('Read A and B.', 'msg_1');
  const earlier = 'I will use two tools.\n';
  const contents = [
    { role: 'model', parts: [{ text: earlier }] },
    { role: 'model', parts: [{ text: 'Read A' }] },
    { role: 'model', parts: [{ text: 'and B.' }, signedReadCall(call, [commentary])] },
    readResult('{}'),
  ];
  assert.deepEqual(subscriptionInput(contents), [
    { role: 'assistant', content: earlier }, commentary, call, providerResult(1, '{}'),
  ]);
  contents[1].parts[0].text = earlier + 'Read A';
  assert.deepEqual(subscriptionInput(contents.slice(1)), [
    { role: 'assistant', content: earlier }, commentary, call, providerResult(1, '{}'),
  ]);
});

test('preserves each signed call and result when the host merges calls and omits commentary', () => {
  const first = providerReadCall(1, '{"path":"a.txt"}');
  const second = providerReadCall(2, '{"path":"b.txt"}');
  const reasoning = { type: 'reasoning', encrypted_content: 'first state' };
  const nextReasoning = { type: 'reasoning', encrypted_content: 'second state' };
  const hostText = '宿主保留的说明。';
  const parts = [{ text: hostText },
    signedReadCall(first, [reasoning, providerMessage('Read A.', 'msg_1')]),
    signedReadCall(second, [nextReasoning, providerMessage('Read B.', 'msg_2')], 'host_b')];
  assert.deepEqual(subscriptionInput([{ role: 'model', parts }, readResult('file A'), readResult('file B', 'host_b')]), [
    { role: 'assistant', content: hostText }, reasoning, first, nextReasoning, second,
    providerResult(1, 'file A'), providerResult(2, 'file B'),
  ]);
});

test('restores interleaved Responses commentary after the host merges parallel calls', async context => {
  const first = providerReadCall(1, '{"path":"a.txt"}');
  const second = providerReadCall(2, '{"path":"b.txt"}');
  const original = [
    { type: 'reasoning', encrypted_content: 'first state' },
    providerMessage('Read A.\n', 'msg_1'), first,
    { type: 'reasoning', encrypted_content: 'second state' },
    providerMessage('Read B.', 'msg_2'), second,
  ];
  const sent = [];
  mockUpstream(context, (_url, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ status: 'completed', output: sent.length === 1
      ? original
      : [providerMessage('Done.', 'msg_final')] });
  });
  const connection = { baseUrl: 'https://compatible.example/v1', model: 'gpt-6.1-sol', wireApi: 'responses' };
  const contents = [{ role: 'user', parts: [{ text: 'Read two files.' }] }];
  const chunks = [];
  await generateResponses({ connection, request: { contents }, onChunk: chunk => chunks.push(chunk) });
  const calls = replyParts(chunks).filter(part => part.functionCall);
  contents.push(
    { role: 'model', parts: [{ text: 'First, get the files. Read A.\r\nRead B.' }, ...calls] },
    readResult('File A', first.call_id), readResult('File B', second.call_id),
  );
  await generateResponses({ connection, request: { contents }, onChunk() {} });
  assert.deepEqual(sent[1].input, [
    { role: 'user', content: 'Read two files.' },
    { role: 'assistant', content: 'First, get the files. ' },
    ...original, providerResult(1, 'File A'), providerResult(2, 'File B'),
  ]);
});

test('allows parallel tools when history is attributable and preserves ambiguous history as data', () => {
  const { requestFor } = require('../lab/responses.cjs');
  const tools = [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: {} } }] }];
  const first = providerReadCall(1, '{"path":"a.txt"}');
  const second = providerReadCall(2, '{"path":"b.txt"}');
  const reasoning = { type: 'reasoning', encrypted_content: 'shared-state' };
  const commentary = providerMessage('Reading both.', 'msg_1');
  const callPart = (call, id, prefix) => ({
    functionCall: { id, name: call.name, args: JSON.parse(call.arguments) },
    thoughtSignature: Buffer.from('agy-openai-reasoning-v1:' + JSON.stringify({ call, prefix })).toString('base64'),
  });
  const intact = {
    tools,
    contents: [
      { role: 'user', parts: [{ text: 'Read a and b.' }] },
      { role: 'model', parts: [
        { text: 'Reading both.' },
        callPart(first, 'host_1', [reasoning, commentary]),
        callPart(second, 'host_2', []),
      ] },
      { role: 'model', parts: [
        { functionResponse: { id: 'host_2', name: 'read_file', response: { content: 'file B' } } },
        { functionResponse: { id: 'host_1', name: 'read_file', response: { content: 'file A' } } },
      ] },
    ],
  };
  for (const connection of [{ model: 'gpt-6.2-sol' }, { model: 'gpt-6.2-sol', authType: 'siwc' }]) {
    const payload = requestFor(connection, intact, 'high');
    assert.equal(payload.parallel_tool_calls, undefined);
    assert.deepEqual(payload.input.slice(1), [
      reasoning, commentary, first, second,
      providerResult(2, '{"content":"file B"}'), providerResult(1, '{"content":"file A"}'),
    ]);
    const strippedBoth = structuredClone(intact);
    delete strippedBoth.contents[1].parts[1].functionCall.id;
    delete strippedBoth.contents[1].parts[2].functionCall.id;
    delete strippedBoth.contents[2].parts[0].functionResponse.id;
    delete strippedBoth.contents[2].parts[1].functionResponse.id;
    const stripped = requestFor(connection, strippedBoth, 'high');
    assert.equal(stripped.parallel_tool_calls, false);
    assert.equal(stripped.input.some(item => item.type === 'reasoning' || item.type?.startsWith('function_call')), false);
    assert.match(stripped.input.at(-1).content, /file B.*file A/);
    const strippedResult = {
      tools,
      contents: [
        { role: 'user', parts: [{ text: 'Read a.' }] },
        { role: 'model', parts: [callPart(first, 'host_1', [reasoning])] },
        { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { content: 'file A' } } }] },
      ],
    };
    assert.equal(requestFor(connection, strippedResult, 'high').parallel_tool_calls, undefined);
  }
});

test('attaches response modelVersion and responseId across Responses SSE and JSON replies', async context => {
  let step = 0;
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    step++;
    if (step === 1) {
      sendEvents(response, [
        { type: 'response.created', response: { id: 'resp_001', model: 'gpt-5.4' } },
        { type: 'response.output_text.delta', id: 'delta_not_response', item_id: 'msg_1', delta: 'hello' },
        {
          type: 'response.completed',
          response: {
            id: 'resp_001',
            model: 'gpt-5.4-2026-03-05',
            status: 'completed',
            output: [],
            usage: { input_tokens: 20, output_tokens: 4, total_tokens: 24 },
          },
        },
      ]);
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      id: step === 2 ? 'resp_json_2' : '',
      model: step === 2 ? 'gpt-6.2-sol' : undefined,
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
      usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
    }));
  }, context);

  const sseChunks = [];
  await generateResponses({
    connection: { baseUrl, model: 'gpt-5.4' },
    request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    onChunk: chunk => sseChunks.push(chunk),
  });
  assert.equal(sseChunks.length, 3);
  assert.equal(sseChunks[0].modelVersion, 'gpt-5.4');
  assert.equal(sseChunks[0].responseId, 'resp_001');
  assert.equal(sseChunks[1].modelVersion, 'gpt-5.4-2026-03-05');
  assert.equal(sseChunks[1].responseId, 'resp_001');
  assert.equal(sseChunks[2].modelVersion, 'gpt-5.4-2026-03-05');
  assert.equal(sseChunks[2].responseId, 'resp_001');

  const jsonChunks = [];
  await generateResponses({
    connection: { baseUrl, model: 'gpt-6.2-sol' },
    request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    onChunk: chunk => jsonChunks.push(chunk),
  });
  assert.equal(jsonChunks.length, 3);
  for (const chunk of jsonChunks) {
    assert.equal(chunk.modelVersion, 'gpt-6.2-sol');
    assert.equal(chunk.responseId, 'resp_json_2');
  }

  const fallbackChunks = [];
  await generateResponses({
    connection: { baseUrl, model: 'fallback-model' },
    request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    onChunk: chunk => fallbackChunks.push(chunk),
  });
  assert.equal(fallbackChunks.length, 3);
  for (const chunk of fallbackChunks) {
    assert.equal(chunk.modelVersion, 'fallback-model');
    assert.equal(Object.hasOwn(chunk, 'responseId'), false);
  }
});

test('OpenCode Responses session fallback honors the explicit cache opt-out', () => {
  const { requestFor } = require('../lab/responses.cjs');
  const { clientHeaders } = require('../lab/provider-wire.cjs');
  const base = { model: 'fixture', baseUrl: 'https://opencode.ai/zen/go/v1', wireApi: 'responses' };
  const cache = { session: 'agy-lab-scoped' };
  assert.equal(requestFor(base, { contents: [] }, undefined, cache).prompt_cache_key, cache.session);
  assert.equal(requestFor({ ...base, cacheProfile: 'key-only' }, { contents: [] }, undefined,
    { key: 'explicit-key' }).prompt_cache_key, 'explicit-key');
  const optedOut = { ...base, cacheProfile: 'off' };
  assert.equal(requestFor(optedOut, { contents: [] }, undefined, cache).prompt_cache_key, undefined);
  const headers = clientHeaders(optedOut, cache.session);
  assert.equal(headers['x-opencode-session'], cache.session);
  assert.equal(headers['x-session-affinity'], undefined);
  assert.equal(headers['session-id'], undefined);
});

test('handles whitespace-only tool arguments and retries malformed tool JSON once before output', async context => {
  let posts = 0;
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    posts++;
    if (posts === 1) {
      sendEvents(response, [{
        type: 'response.completed',
        response: { status: 'completed', output: [
          { type: 'function_call', call_id: 'c1', name: 'read_file', arguments: '   ' },
        ] },
      }]);
      return;
    }
    if (posts === 2) {
      sendEvents(response, [{
        type: 'response.completed',
        response: { status: 'completed', output: [
          { type: 'function_call', call_id: 'c2', name: 'read_file', arguments: '{"path":' },
        ] },
      }]);
      return;
    }
    sendEvents(response, [{
      type: 'response.completed',
      response: { status: 'completed', output: [
        { type: 'function_call', call_id: 'c3', name: 'read_file', arguments: '{"path":"a.txt"}' },
      ] },
    }]);
  }, context);
  const connection = { baseUrl, model: 'deepseek-v4.1-flash', wireApi: 'responses' };
  const request = { contents: [{ role: 'user', parts: [{ text: 'Read.' }] }] };

  const whitespaceChunks = [];
  await generateResponses({ connection, request, streamRetryDelay: 0, onChunk: chunk => whitespaceChunks.push(chunk) });
  assert.deepEqual(whitespaceChunks[0].candidates[0].content.parts[0].functionCall.args, {});

  // Malformed JSON before output retries once locally with onTransportFailure retry=invalid_tool_args.
  const retryChunks = [];
  let retryStage;
  await generateResponses({
    connection, request, streamRetryDelay: 0,
    onChunk: chunk => retryChunks.push(chunk),
    onTransportFailure: failure => { retryStage = failure.retry; },
  });
  assert.equal(posts, 3);
  assert.equal(retryStage, 'invalid_tool_args');
  assert.deepEqual(retryChunks[0].candidates[0].content.parts[0].functionCall.args, { path: 'a.txt' });

  // Malformed JSON after reasoning delta does not locally replay and marks transientStreamFailure.
  let afterReasoningPosts = 0;
  const afterUrl = await serverFor((req, response) => {
    req.resume();
    afterReasoningPosts++;
    sendEvents(response, [
      { type: 'response.reasoning_summary_text.delta', delta: 'thinking' },
      { type: 'response.completed', response: { status: 'completed', output: [
        { type: 'function_call', call_id: 'c4', name: 'read_file', arguments: '{bad' },
      ] } },
    ]);
  }, context);
  await assert.rejects(generateResponses({
    connection: { ...connection, baseUrl: afterUrl }, request, streamRetryDelay: 0, onChunk() {},
  }), error => {
    assert.equal(error.code, 'MODEL_INVALID_TOOL_ARGUMENTS');
    assert.equal(error.transientStreamFailure, true);
    return true;
  });
  assert.equal(afterReasoningPosts, 1);
});

test('replays reasoning and original call ID after blank tool arguments', async context => {
  const reasoning = { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'check' }] };
  const call = { type: 'function_call', call_id: 'original', name: 'inspect', arguments: '   ' };
  mockUpstream(context, async () => responsesSse([reasoning, call]));
  const connection = { baseUrl: 'https://relay.example/v1', model: 'custom', wireApi: 'responses' };
  const chunks = [];
  await generateResponses({ connection, request: {}, onChunk: chunk => chunks.push(chunk) });
  const part = replyParts(chunks).find(item => item.functionCall);
  assert.deepEqual(part.functionCall.args, {});
  const { signatureFrom, signatureFor } = require('../lab/responses-output.cjs');
  const options = { allowPlainReasoning: true };
  assert.equal(signatureFrom(part.thoughtSignature, options).call.arguments, '{}');
  delete part.functionCall.id;
  const legacy = signatureFor(call, [reasoning], options);
  for (const thoughtSignature of [part.thoughtSignature, legacy]) {
    const { input } = requestFor(connection, { contents: [
      { role: 'model', parts: [{ ...part, thoughtSignature }] },
      { role: 'model', parts: [{ functionResponse: { name: 'inspect', response: { ok: true } } }] },
    ] });
    assert.deepEqual(input, [
      reasoning, { ...call, arguments: '{}' },
      { type: 'function_call_output', call_id: 'original', output: '{"ok":true}' },
    ]);
  }
});

test('does not retry unrelated Responses parameter errors or input validation errors', async context => {
  let posts = 0;
  let problem;
  mockUpstream(context, async () => {
    posts++;
    return Response.json({ error: problem }, { status: 400 });
  });
  const connection = { baseUrl: 'https://unrelated.example/v1', model: 'gpt-5', wireApi: 'responses' };
  for (problem of [
    { code: 'unsupported_parameter', param: 'temperature', message: 'Unsupported parameter: temperature' },
    { param: 'reasoning', message: 'Unsupported reasoning effort' },
    { param: 'temperature', message: 'Unsupported parameter with reasoning summaries' },
    { message: 'Unsupported parameter: temperature. Supported fields: reasoning.summary, reasoning.encrypted_content.' },
    { message: 'Unsupported value: input[0].reasoning.encrypted_content' },
    { message: 'Unsupported parameter: temperature', request_id: 'reasoning.summary' },
    { message: 'Input must include a valid summary' },
    { message: 'Unsupported tool. Please include a valid tool definition.' },
    { param: 'input[0].encrypted_content', message: 'Invalid encrypted_content' },
  ]) {
    posts = 0;
    await assert.rejects(generateResponses({ connection, request: {}, reasoningEffort: 'high', onChunk() {} }), /HTTP 400/);
    assert.equal(posts, 1);
  }
});

const summaryRelay = { baseUrl: 'https://summary.example/v1', wireApi: 'responses' };
const sharingCode = 'subscription_sharing_unsupported_capability';
for (const [name, endpoint, problem, removed] of [
  ['error prefix', summaryRelay, { message: 'Error: Unsupported parameter: reasoning.summary' }, 'summary'],
  ['suffix rejection', summaryRelay, { message: "The field 'include' is unsupported." }, 'include'],
  ['argument supplied', summaryRelay, { message: 'Unrecognized request argument supplied: include' }, 'include'],
  ['summary wording', summaryRelay, { message: 'This model does not support reasoning summaries.' }, 'summary'],
  ['encrypted wording', summaryRelay, { message: 'This model does not support reasoning.encrypted_content.' }, 'include'],
  ['qualified summary', summaryRelay, { param: 'body.reasoning.summary', message: 'Unsupported parameter' }, 'summary'],
  ['qualified include', summaryRelay, { param: 'body.include', message: 'Unsupported parameter' }, 'include'],
  ['organization verification', { baseUrl: 'https://api.openai.com/v1' },
    { code: 'unsupported_value', param: null, message: 'Your organization must be verified to generate reasoning summaries.' }, 'summary'],
  ['parent reasoning parameter', summaryRelay,
    { param: 'reasoning', message: 'Unsupported parameter: reasoning.summary' }, 'summary'],
  ['encrypted content value', summaryRelay,
    { param: null, message: "Unsupported value: 'reasoning.encrypted_content'" }, 'include'],
  ['subscription capability code alone', { authType: 'siwc', siwcAccountId: 'code-only' },
    { code: sharingCode }, 'summary'],
]) {
  test(`retries only the rejected Responses field and remembers it for ${name}`, async context => {
    const sent = [];
    mockUpstream(context, async (_url, options) => {
      sent.push(JSON.parse(options.body));
      if (sent.length === 1) return Response.json({ error: problem }, { status: 400 });
      return responsesSse([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }]);
    });
    const connection = { ...endpoint, id: name, model: 'gpt-5' };
    const request = { tools: [{ functionDeclarations: [{ name: 'inspect' }] }] };
    const send = () => generateResponses({ connection, request, reasoningEffort: 'high', onChunk() {} });
    await send();
    await send();
    assert.equal(sent.length, 3);
    assert.equal(sent[0].reasoning.summary, 'auto');
    assert.deepEqual(sent[0].include, ['reasoning.encrypted_content']);
    const expected = structuredClone(sent[0]);
    if (removed === 'summary') delete expected.reasoning.summary;
    else delete expected.include;
    assert.deepEqual(sent.slice(1), [expected, expected]);
  });
}

test('does not remove subscription summaries for a different rejected capability', async context => {
  let posts = 0;
  mockUpstream(context, async () => {
    posts++;
    return Response.json({ error: { code: sharingCode, message: 'Unsupported tool type' } }, { status: 400 });
  });
  const connection = { authType: 'siwc', siwcAccountId: 'unsupported-tool', model: 'gpt-5' };
  await assert.rejects(generateResponses({ connection, request: {}, reasoningEffort: 'high', onChunk() {} }), /Unsupported tool/);
  assert.equal(posts, 1);
});
