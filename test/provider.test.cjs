'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { generate, requestFor } = require('../lab/provider.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

test('requests API Fast in Chat Completions without changing headers or Standard', async context => {
  const request = { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] };
  const cases = [
    ['https://api.openai.com/v1', 'gpt-5.4', 'fast', 'priority'],
    ['https://proxy.example/v1', 'openai/gpt-6.2-sol', 'fast', 'priority'],
    ['https://proxy.example/v1', 'openai/gpt-6.2-sol', undefined, undefined],
    ['https://proxy.example/v1', 'glm-5.3', 'fast', undefined],
  ];
  const sent = [];
  mockUpstream(context, (url, init) => {
    sent.push([url, JSON.parse(init.body), init.headers]);
    const chunk = { ...streamEvent({ content: 'OK' }, 'stop'), service_tier: 'priority' };
    return new Response(`data: ${JSON.stringify(chunk)}\n\n`);
  });
  for (const [baseUrl, model, serviceTier, expected] of cases) {
    const outcome = await generate({ connection: { baseUrl, model, fastMode: true }, request, serviceTier, onChunk() {} });
    const [url, body, headers] = sent.at(-1);
    assert.equal(url, `${baseUrl}/chat/completions`);
    assert.equal(Object.hasOwn(body, 'service_tier'), expected !== undefined);
    assert.equal(body.service_tier, expected);
    assert.deepEqual(Object.keys(headers).sort(), ['accept', 'accept-encoding', 'content-length', 'content-type', 'user-agent']);
    assert.equal(headers['user-agent'], 'agy-lab');
    assert.equal(outcome.serviceTier, 'priority');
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
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

function sendEvents(response, events) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const data = events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\r\n\r\n`).join('');
  const bytes = Buffer.from(data);
  for (let offset = 0; offset < bytes.length; offset += 7) response.write(bytes.subarray(offset, offset + 7));
  response.end();
}

function streamEvent(delta, finishReason = null) {
  return { choices: [{ index: 0, delta, finish_reason: finishReason }] };
}

test('streams text and multiple tool calls, then sends tool results back to the provider', async (context) => {
  const received = [];
  const baseUrl = await serverFor(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({
      url: request.url,
      authorization: request.headers.authorization,
      headers: request.headers,
      payload: JSON.parse(Buffer.concat(chunks).toString()),
    });
    if (received.length === 1) {
      sendEvents(response, [
        streamEvent({ content: '处理中', tool_calls: [
          { index: 0, id: 'call_a', function: { name: 'read_', arguments: '{"path":"' } },
          { index: 1, id: 'call_b', function: { name: 'search', arguments: '{"query":' } },
        ] }),
        streamEvent({ tool_calls: [
          { index: 0, function: { name: 'file', arguments: '/tmp/a"}' } },
          { index: 1, function: { arguments: '"hello"}' } },
        ] }),
        streamEvent({}, 'tool_calls'),
        '[DONE]',
      ]);
    } else {
      sendEvents(response, [streamEvent({ content: '完成' }), streamEvent({}, 'stop'), '[DONE]']);
    }
  }, context);

  const connection = { baseUrl, model: 'local-model', apiKey: 'test-provider-key' };
  const request = {
    systemInstruction: { parts: [{ text: 'Follow the plan.' }] },
    contents: [{ role: 'user', parts: [{ text: 'Read and search.' }] }],
    tools: [{ functionDeclarations: [
      { name: 'read_file', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } } },
      { name: 'search', parametersJsonSchema: { type: 'object', properties: { query: { type: 'string' } } } },
    ] }],
    generationConfig: { maxOutputTokens: 500, temperature: 0.2 },
  };
  const chunks = [];
  await generate({ connection, request, onChunk: (chunk) => chunks.push(chunk) });

  assert.equal(received[0].url, '/v1/chat/completions');
  assert.equal(received[0].authorization, 'Bearer test-provider-key');
  assert.equal(received[0].headers['x-goog-api-key'], undefined);
  assert.equal(received[0].payload.model, 'local-model');
  assert.equal(received[0].payload.stream, true);
  assert.equal(received[0].payload.tools[0].function.parameters.properties.path.type, 'string');
  assert.equal(received[0].payload.max_tokens, 500);
  assert.equal(chunks[0].candidates[0].content.parts[0].text, '处理中');
  const callParts = chunks[1].candidates[0].content.parts;
  assert.deepEqual(callParts, [
    { functionCall: { id: 'call_a', name: 'read_file', args: { path: '/tmp/a' } } },
    { functionCall: { id: 'call_b', name: 'search', args: { query: 'hello' } } },
  ]);
  assert.equal(chunks[1].candidates[0].finishReason, 'STOP');

  const followUp = {
    ...request,
    contents: [
      ...request.contents,
      { role: 'model', parts: [{ text: '处理中' }, ...callParts] },
      { role: 'user', parts: [
        { functionResponse: { id: 'call_b', name: 'search', response: { matches: 2 } } },
        { text: 'Use both results.' },
      ] },
      { role: 'user', parts: [
        { functionResponse: { name: 'read_file', response: { content: 'file text' } } },
      ] },
    ],
  };
  const followUpChunks = [];
  await generate({ connection, request: followUp, onChunk: (chunk) => followUpChunks.push(chunk) });
  assert.deepEqual(received[1].payload.messages.slice(-4), [
    { role: 'assistant', content: '处理中', tool_calls: [
      { id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"/tmp/a"}' } },
      { id: 'call_b', type: 'function', function: { name: 'search', arguments: '{"query":"hello"}' } },
    ] },
    { role: 'tool', tool_call_id: 'call_b', content: '{"matches":2}' },
    { role: 'tool', tool_call_id: 'call_a', content: '{"content":"file text"}' },
    { role: 'user', content: 'Use both results.' },
  ]);
  assert.equal(followUpChunks[0].candidates[0].content.parts[0].text, '完成');
  assert.equal(followUpChunks[1].candidates[0].finishReason, 'STOP');
});

test('propagates cancellation during streaming', async (context) => {
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify(streamEvent({ content: 'partial' }))}\n\n`);
  }, context);
  const controller = new AbortController();
  const chunks = [];
  await assert.rejects(generate({
    connection: { baseUrl, model: 'test' },
    request: { contents: [] },
    signal: controller.signal,
    onChunk(chunk) {
      chunks.push(chunk);
      controller.abort();
    },
  }), { name: 'AbortError' });
  assert.equal(chunks.length, 1);
});

test('rejects invalid tool arguments and an unfinished stream', async (context) => {
  let count = 0;
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    count++;
    if (count === 1) {
      sendEvents(response, [
        streamEvent({ tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read_file', arguments: '{bad' } }] }),
        streamEvent({}, 'tool_calls'),
        '[DONE]',
      ]);
    } else {
      sendEvents(response, [streamEvent({ content: 'partial' }), '[DONE]']);
    }
  }, context);
  const options = { connection: { baseUrl, model: 'test' }, request: { contents: [] }, streamRetries: 0, onChunk() {} };
  await assert.rejects(generate(options), /invalid arguments/);
  await assert.rejects(generate(options), /before a finish event/);
});

test('rejects whitespace and reasoning-only completions without losing trailing usage', async context => {
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    sendEvents(response, [
      streamEvent({ reasoning_content: 'internal reasoning' }),
      streamEvent({ content: ' \t\n' }, 'stop'),
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
      '[DONE]',
    ]);
  }, context);
  const chunks = [];
  let usage;
  await assert.rejects(generate({ connection: { baseUrl, model: 'test' }, request: { contents: [] },
    onChunk: chunk => chunks.push(chunk), onUsage: report => { usage = report; },
  }), { code: 'MODEL_OUTPUT_EMPTY', message: /no text or tool calls/ });
  assert.deepEqual(chunks.flatMap(chunk => chunk.candidates[0].content.parts), [
    { text: 'internal reasoning', thought: true }, { text: ' \t\n' },
  ]);
  assert.equal(chunks.some(chunk => chunk.candidates[0].finishReason), false);
  assert.equal(usage.outputTokenCount, 5);
});

test('streams delta.reasoning_text as thought and preserves it across tool calls', async context => {
  let calls = 0;
  const received = [];
  const baseUrl = await serverFor((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      received.push(JSON.parse(body));
      calls++;
      if (calls === 1) {
        sendEvents(response, [
          streamEvent({ reasoning_text: 'build plan' }),
          streamEvent({ tool_calls: [{ index: 0, id: 'call_r', function: { name: 'read_file', arguments: '{"path":"a"}' } }] }, 'tool_calls'),
          '[DONE]',
        ]);
      } else {
        sendEvents(response, [streamEvent({ content: 'done' }, 'stop'), '[DONE]']);
      }
    });
  }, context);
  const chunks = [];
  await generate({
    connection: { baseUrl, model: 'compat-reasoning-model' },
    request: { contents: [{ role: 'user', parts: [{ text: 'Read a.txt' }] }] },
    onChunk: chunk => chunks.push(chunk),
  });
  assert.deepEqual(chunks[0].candidates[0].content.parts, [{ text: 'build plan', thought: true }]);
  const call = chunks[1].candidates[0].content.parts[0];
  assert.equal(call.functionCall.name, 'read_file');
  await generate({
    connection: { baseUrl, model: 'compat-reasoning-model' },
    request: { contents: [
      { role: 'user', parts: [{ text: 'Read a.txt' }] },
      { role: 'model', parts: [call] },
      { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { output: 'ok' } } }] },
    ] },
    onChunk() {},
  });
  assert.equal(received[1].messages.find(m => m.role === 'assistant').reasoning_content, 'build plan');
});

test('reports truncation and filtering with usage even when tool arguments are incomplete', async context => {
  const reasons = ['length', 'content_filter'];
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    sendEvents(response, [
      streamEvent({ tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read_file', arguments: '{"path":' } }] }),
      streamEvent({}, reasons.shift()),
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
      '[DONE]',
    ]);
  }, context);

  for (const reason of ['MAX_TOKENS', 'SAFETY']) {
    const chunks = [];
    await generate({ connection: { baseUrl, model: 'test' }, request: {
      contents: [{ role: 'user', parts: [{ text: 'Read the file.' }] }],
      tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
    }, onChunk: chunk => chunks.push(chunk) });
    assert.equal(chunks.length, 2);
    assert.deepEqual(chunks[0].candidates[0], { index: 0, content: { role: 'model', parts: [] }, finishReason: reason });
    assert.equal(chunks[1].usageMetadata.totalTokenCount, 15);
  }
});

test('keeps short gateway error explanations and ignores pages and raw payloads', async context => {
  const replies = [
    { type: 'text/plain; charset=utf-8', body: 'No available upstream for test-provider-key', detail: /No available upstream/ },
    { type: 'application/json', body: JSON.stringify('Provider currently overloaded'), detail: /Provider currently overloaded/ },
    { type: 'text/html', body: '<html><p>private-page</p></html>' },
    { type: 'text/plain', body: '<!DOCTYPE html><html><p>private-page</p></html>' },
    { type: 'application/json', body: JSON.stringify({ messages: [{ content: 'private-request' }] }) },
    { type: 'text/plain', body: 'Gateway failed. Request body: {"messages":["private-request"]}', detail: /Gateway failed/ },
    { type: 'text/plain', body: 'private-oversized-body' + '.'.repeat(16 * 1024) },
  ];
  let next = 0;
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    const { type, body } = replies[next++];
    response.writeHead(503, { 'content-type': type, 'x-request-id': 'req-gateway' });
    response.write(body);
    response.end();
  }, context);
  const options = {
    connection: { baseUrl, model: 'local-model', apiKey: 'test-provider-key' },
    request: { contents: [] },
    onChunk() {},
  };

  for (const { detail } of replies) {
    await assert.rejects(generate(options), error => {
      assert.match(error.message, /HTTP 503.*request_id=req-gateway/);
      if (detail) assert.match(error.message, detail);
      assert.doesNotMatch(error.message, /test-provider-key|private-page|private-request|private-oversized-body/);
      return true;
    });
  }
});

test('does not follow redirects and rejects unencrypted remote endpoints', async (context) => {
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    response.writeHead(302, { location: 'http://127.0.0.1:1/stolen' });
    response.end();
  }, context);
  const request = { contents: [] };
  await assert.rejects(generate({ connection: { baseUrl, model: 'test', apiKey: 'test-key' }, request, onChunk() {} }));
  await assert.rejects(
    generate({ connection: { baseUrl: 'http://example.com/v1', model: 'test' }, request, onChunk() {} }),
    /仅限本机和内网地址/,
  );
});

test('accepts unencrypted endpoints only on this machine or a private network', () => {
  const { normalizeBaseUrl } = require('../lab/provider.cjs');
  const accepted = [
    'http://localhost:1234/v1', 'http://127.0.0.1/v1', 'http://[::1]:8080/v1',
    'http://10.1.2.3:8000/v1', 'http://172.16.0.9/v1', 'http://172.31.255.1/v1', 'http://192.168.1.20:11434/v1',
    'http://169.254.10.1/v1', 'http://[fd12:3456::1]/v1', 'http://[fe80::1]/v1',
    'http://gpu-box:8000/v1', 'http://llm.local/v1', 'http://llm.corp.internal/v1', 'http://nas.home.arpa/v1',
  ];
  for (const url of accepted) assert.equal(normalizeBaseUrl(url + '/'), url);
  const rejected = [
    'http://example.com/v1', 'http://8.8.8.8/v1', 'http://172.32.0.1/v1', 'http://192.169.1.1/v1',
    'http://11.0.0.1/v1', 'http://[2001:db8::1]/v1', 'http://10.0.0.1.example.com/v1',
    'http://local.example.com/v1', 'http://0x08080808/v1', 'ftp://192.168.1.2/v1',
  ];
  for (const url of rejected) assert.throws(() => normalizeBaseUrl(url), /仅限本机和内网地址/, url);
  assert.equal(normalizeBaseUrl('https://example.com/v1'), 'https://example.com/v1');
});

test('sends prompt_cache_key only to OpenAI chat and cache_control only to OpenRouter Claude', async () => {
  const { requestFor } = require('../lab/provider.cjs');
  const request = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
  const official = requestFor({ model: 'm', baseUrl: 'https://api.openai.com/v1' }, request, undefined, { key: 'k' });
  const compatible = requestFor({ model: 'm', baseUrl: 'https://example.test/v1' }, request, undefined, { key: 'k' });
  const openrouterClaude = requestFor({ model: 'anthropic/claude-4.5-sonnet', baseUrl: 'https://openrouter.ai/api/v1' }, request, undefined, { key: 'k' });
  const openrouterOther = requestFor({ model: 'openai/gpt-5.4', baseUrl: 'https://openrouter.ai/api/v1' }, request, undefined, { key: 'k' });
  const otherClaude = requestFor({ model: 'claude-4.5-sonnet', baseUrl: 'https://example.test/v1' }, request, undefined, { key: 'k' });
  assert.equal(official.prompt_cache_key, 'k');
  assert.equal(compatible.prompt_cache_key, undefined);
  assert.deepEqual(openrouterClaude.cache_control, { type: 'ephemeral' });
  assert.equal(openrouterClaude.prompt_cache_key, undefined);
  assert.equal(openrouterOther.cache_control, undefined);
  assert.equal(otherClaude.cache_control, undefined);
});

test('reads Anthropic-style cache_read_input_tokens and cache_creation_input_tokens from usage', () => {
  const { usageTracker } = require('../lab/provider-usage.cjs');
  let reported, written;
  const track = usageTracker((counts, cacheWrite) => {
    reported = counts;
    written = cacheWrite;
  });
  track({ prompt_tokens: 200, completion_tokens: 10, cache_read_input_tokens: 150, cache_creation_input_tokens: 40 });
  assert.equal(reported.promptTokenCount, 200);
  assert.equal(reported.cachedContentTokenCount, 150);
  assert.equal(written, 40);

  // Anthropic counts uncached input separately when no aggregate prompt count is present.
  const split = usageTracker((counts, cacheWrite) => {
    reported = counts;
    written = cacheWrite;
  });
  let outcome = split({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 150, cache_creation_input_tokens: 40 });
  assert.equal(reported.promptTokenCount, 200);
  assert.equal(reported.cachedContentTokenCount, 150);
  assert.equal(reported.outputTokenCount, 5);
  assert.equal(written, 40);
  assert.equal(outcome.metadata.promptTokenCount, 200);
  assert.equal(outcome.metadata.cachedContentTokenCount, 150);
  assert.equal(outcome.metadata.candidatesTokenCount, 5);
  assert.equal(outcome.advanced, true);

  // Cumulative snapshot updates without repeating cache fields remain stable.
  outcome = split({ output_tokens: 8 });
  assert.equal(reported.promptTokenCount, 200);
  assert.equal(reported.cachedContentTokenCount, 150);
  assert.equal(reported.outputTokenCount, 8);
  assert.equal(outcome.advanced, true);
  outcome = split({ input_tokens: 10, output_tokens: 8, cache_read_input_tokens: 150, cache_creation_input_tokens: 40 });
  assert.equal(reported.promptTokenCount, 200);
  assert.equal(outcome.advanced, false);

  // Partial split snapshots keep their latest cumulative components without summing twice.
  const partial = usageTracker(counts => { reported = counts; });
  partial({ input_tokens: 10, cache_read_input_tokens: 150 });
  assert.equal(reported.promptTokenCount, 160);
  partial({ cache_creation_input_tokens: 40 });
  assert.equal(reported.promptTokenCount, 200);
  partial({ cache_read_input_tokens: 170 });
  assert.equal(reported.promptTokenCount, 220);

  // Complete totals and OpenAI detail fields must not have cache counts added again.
  const mixed = usageTracker((counts, cacheWrite) => { reported = counts; written = cacheWrite; });
  mixed({ prompt_tokens: 210, cache_read_input_tokens: 150, cache_creation_input_tokens: 40 });
  assert.equal(reported.promptTokenCount, 210);
  mixed({ prompt_tokens: 220, prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 40 }, cache_read_input_tokens: 150 });
  assert.equal(reported.promptTokenCount, 220);
  assert.equal(reported.cachedContentTokenCount, 100);
  assert.equal(written, 40);
});

test('asks for streamed usage and reads DeepSeek cache hits', async (context) => {
  let payload;
  const baseUrl = await serverFor(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    payload = JSON.parse(Buffer.concat(chunks).toString());
    sendEvents(response, [streamEvent({ content: 'ok' }, 'stop'), {
      choices: [], usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102, prompt_cache_hit_tokens: 64 },
    }, '[DONE]']);
  }, context);
  const chunks = [];
  await generate({
    connection: { baseUrl, model: 'deepseek-v4' },
    request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    onChunk: (chunk) => chunks.push(chunk),
  });
  assert.deepEqual(payload.stream_options, { include_usage: true });
  assert.equal(chunks.at(-1).usageMetadata.cachedContentTokenCount, 64);
});

test('names Lab and the conversation to third parties, and keeps the subscription headers', () => {
  const { clientHeaders, generationSession } = require('../lab/provider-wire.cjs');
  assert.deepEqual(clientHeaders({ baseUrl: 'https://api.x.ai/v1' }, 'agy-lab-s'),
    { 'user-agent': 'agy-lab', 'x-session-id': 'agy-lab-s', 'x-grok-conv-id': 'agy-lab-s' });
  assert.deepEqual(clientHeaders({ baseUrl: 'https://opencode.ai/zen/go/v1' }, 'agy-lab-s'),
    { 'user-agent': 'agy-lab', 'x-session-id': 'agy-lab-s', 'x-opencode-session': 'agy-lab-s', 'x-session-affinity': 'agy-lab-s' });
  assert.deepEqual(clientHeaders({ baseUrl: 'https://zen.opencode.ai/v1' }, 'agy-lab-s'),
    { 'user-agent': 'agy-lab', 'x-session-id': 'agy-lab-s', 'x-opencode-session': 'agy-lab-s', 'x-session-affinity': 'agy-lab-s' });
  assert.deepEqual(clientHeaders({ baseUrl: 'https://evil-opencode.ai/v1' }, 'agy-lab-s'),
    { 'user-agent': 'agy-lab', 'x-session-id': 'agy-lab-s' });
  assert.deepEqual(clientHeaders({ baseUrl: 'http://opencode.ai/zen/go/v1' }, 'agy-lab-s'),
    { 'user-agent': 'agy-lab', 'x-session-id': 'agy-lab-s' });
  assert.deepEqual(clientHeaders({ baseUrl: 'https://relay.example/v1', wireApi: 'responses' }, 'agy-lab-s'),
    { 'user-agent': 'agy-lab', 'x-session-id': 'agy-lab-s', 'session-id': 'agy-lab-s' });
  assert.deepEqual(clientHeaders({ baseUrl: 'http://127.0.0.1:3425/v1' }, 'agy-lab-s'),
    { 'user-agent': 'agy-lab', 'x-session-id': 'agy-lab-s' });
  assert.deepEqual(clientHeaders({ baseUrl: 'https://api.deepseek.com' }, undefined), { 'user-agent': 'agy-lab' });
  assert.deepEqual(clientHeaders({ baseUrl: 'https://opencode.ai/zen/go/v1' }, undefined), { 'user-agent': 'agy-lab' });
  assert.deepEqual(clientHeaders({ baseUrl: 'https://chatgpt.com/backend-api/codex', authType: 'siwc' }, 'agy-lab-s'), { 'session-id': 'agy-lab-s' });
  assert.deepEqual(clientHeaders({ baseUrl: 'https://chatgpt.com/backend-api/codex', authType: 'siwc' }, undefined), {});

  assert.equal(generationSession({ baseUrl: 'https://opencode.ai/zen/go/v1' }, 'agy-lab-s'), 'agy-lab-s');
  assert.match(generationSession({ baseUrl: 'https://opencode.ai/zen/go/v1' }, undefined), /^agy-lab-[0-9a-f-]{36}$/);
  assert.equal(generationSession({ baseUrl: 'https://api.deepseek.com' }, undefined), undefined);
  assert.equal(generationSession({ baseUrl: 'https://chatgpt.com/backend-api/codex', authType: 'siwc' }, undefined), undefined);
});

test('OpenRouter Claude and opt-in gateways receive bounded message cache breakpoints', () => {
  const { requestFor } = require('../lab/provider.cjs');
  const request = {
    systemInstruction: { parts: [{ text: 'Follow the rules.' }] },
    contents: [
      { role: 'user', parts: [{ text: 'Read the file.' }] },
      { role: 'model', parts: [{ functionCall: { id: 'call', name: 'read_file', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'call', name: 'read_file', response: 'ready' } }] },
    ],
    tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
  };
  const original = structuredClone(request);
  for (const connection of [
    { model: 'anthropic/claude-fixture', baseUrl: 'https://openrouter.ai/api/v1' },
    { model: 'claude-fixture', baseUrl: 'https://gateway.example.test/v1', cacheProfile: 'anthropic' },
  ]) {
    const payload = requestFor(connection, request);
    const marked = payload.messages.flatMap(message => Array.isArray(message.content)
      ? message.content.filter(part => part.cache_control) : []);
    assert.equal(marked.length, 3);
    assert.ok(marked.every(part => part.cache_control.type === 'ephemeral' && part.text));
    assert.equal(payload.messages.find(message => message.tool_calls).content, null);
    assert.doesNotMatch(JSON.stringify(payload.tools), /cache_control/);
    assert.equal(payload.prompt_cache_key, undefined);
  }
  assert.deepEqual(request, original);
});

test('unsupported or disabled profiles do not inject Anthropic cache parameters', () => {
  const { requestFor } = require('../lab/provider.cjs');
  const request = {
    systemInstruction: { parts: [{ text: 'Rules.' }] },
    contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
  };
  for (const connection of [
    { model: 'claude-fixture', baseUrl: 'https://api.anthropic.com/v1' },
    { model: 'some-model', baseUrl: 'https://openrouter.ai/api/v1' },
    { model: 'anthropic/claude-fixture', baseUrl: 'https://openrouter.ai/api/v1', cacheProfile: 'off' },
    { model: 'claude-fixture', baseUrl: 'https://unknown.example.test/v1' },
  ]) assert.doesNotMatch(JSON.stringify(requestFor(connection, request)), /cache_control/);
});

test('OpenAI cache profiles opt in proxies and allow suppressing optional cache keys', () => {
  const { requestFor } = require('../lab/provider.cjs');
  const request = { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };
  const proxy = { model: 'fixture', baseUrl: 'https://gateway.example.test/v1', cacheProfile: 'openai' };
  assert.equal(requestFor(proxy, request, undefined, { key: 'stable-key' }).prompt_cache_key, 'stable-key');
  const disabled = { model: 'fixture', baseUrl: 'https://api.openai.com/v1', cacheProfile: 'off' };
  assert.equal(requestFor(disabled, request, undefined, { key: 'stable-key' }).prompt_cache_key, undefined);
});

test('forces a single callable function without trimming the stable tool definitions', () => {
  const { requestFor } = require('../lab/provider.cjs');
  const request = {
    contents: [{ role: 'user', parts: [{ text: 'Read the file.' }] }],
    tools: [{ functionDeclarations: [{ name: 'read_file' }, { name: 'write_file' }] }],
    toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['read_file'] } },
  };
  const connection = { model: 'fixture', baseUrl: 'https://gateway.example.test/v1' };
  const forced = requestFor(connection, request);
  assert.deepEqual(forced.tools.map(tool => tool.function.name), ['read_file', 'write_file']);
  assert.deepEqual(forced.tool_choice, { type: 'function', function: { name: 'read_file' } });
  request.toolConfig.functionCallingConfig.mode = 'AUTO';
  const stable = requestFor(connection, request, undefined, { preserveTools: true });
  assert.deepEqual(stable.tools, forced.tools);
  assert.equal(stable.tool_choice, undefined);
});

for (const [name, fields] of [
  ['input detail', { input_tokens_details: { cached_tokens: 17, cache_write_tokens: 5 } }],
  ['Anthropic gateway', { cache_read_input_tokens: 17, cache_creation_input_tokens: 5 }],
  ['flat cached tokens', { cached_tokens: 17, prompt_tokens_details: { cache_write_tokens: 5 } }],
]) {
  test(`Chat Completions reads alternative cache usage: ${name}`, async context => {
    const baseUrl = await serverFor((request, response) => {
      request.resume();
      sendEvents(response, [streamEvent({ content: 'OK' }, 'stop'), {
        usage: { prompt_tokens: 30, completion_tokens: 2, total_tokens: 32, ...fields },
      }, '[DONE]']);
    }, context);
    const chunks = [];
    const outcome = await generate({
      connection: { model: 'fixture', baseUrl }, request: { contents: [] },
      onChunk: chunk => chunks.push(chunk),
    });
    assert.equal(chunks.at(-1).usageMetadata.cachedContentTokenCount, 17);
    assert.equal(outcome.cacheWriteTokens, 5);
  });
}

test('accepts a last event without a blank line and still rejects a truncated stream', async (context) => {
  const finish = `data: ${JSON.stringify(streamEvent({ content: 'OK' }, 'stop'))}\n\n`;
  const bodies = [finish + 'data: [DONE]\n', finish + 'data: [DONE]', `data: ${JSON.stringify(streamEvent({ content: 'OK' }))}\n\ndata: {"choi`];
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(bodies.shift());
  }, context);
  const send = () => generate({ connection: { baseUrl, model: 'm' }, onChunk() {},
    request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } });
  await send();
  await send();
  await assert.rejects(send(), /invalid stream data/);
});

test('names the output limit as official OpenAI models require', () => {
  const request = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 100 } };
  const limits = baseUrl => {
    const { max_tokens, max_completion_tokens } = requestFor({ model: 'gpt-6-luna', baseUrl }, request);
    return { max_tokens, max_completion_tokens };
  };
  assert.deepEqual(limits('https://api.openai.com/v1'), { max_tokens: undefined, max_completion_tokens: 100 });
  assert.deepEqual(limits('https://gateway.example.test/v1'), { max_tokens: 100, max_completion_tokens: undefined });
});

test('attaches upstream modelVersion and responseId to streamed chat chunks with connection fallback', async (context) => {
  let call = 0;
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    call++;
    if (call === 1) {
      sendEvents(response, [
        { id: 'chatcmpl-123', model: 'gpt-5.4-2026-03-05', ...streamEvent({ reasoning_content: '想一想' }) },
        { id: 'chatcmpl-123', model: 'gpt-5.4-2026-03-05', ...streamEvent({ content: '好' }) },
        { id: '', model: '   ', ...streamEvent({}, 'stop') },
        { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } },
        '[DONE]',
      ]);
      return;
    }
    sendEvents(response, [
      streamEvent({ content: 'fallback' }, 'stop'),
      { choices: [], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } },
      '[DONE]',
    ]);
  }, context);

  const chunks = [];
  await generate({
    connection: { baseUrl, model: 'gpt-5.4' },
    request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    onChunk: chunk => chunks.push(chunk),
  });
  assert.equal(chunks.length, 4);
  for (const chunk of chunks) {
    assert.equal(chunk.modelVersion, 'gpt-5.4-2026-03-05');
    assert.equal(chunk.responseId, 'chatcmpl-123');
  }

  const fallbackChunks = [];
  await generate({
    connection: { baseUrl, model: 'local-coder' },
    request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    onChunk: chunk => fallbackChunks.push(chunk),
  });
  assert.equal(fallbackChunks.length, 3);
  for (const chunk of fallbackChunks) {
    assert.equal(chunk.modelVersion, 'local-coder');
    assert.equal(Object.hasOwn(chunk, 'responseId'), false);
  }
});

test('Chat key-only profile sends prompt_cache_key and normalizes tool JSON key order', () => {
  const connection = { model: 'fixture', baseUrl: 'https://gateway.example.test/v1' };
  const makeRequest = (args, response) => ({
    contents: [
      { role: 'user', parts: [{ text: 'run' }] },
      { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read_file', args } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'read_file', response } }] },
    ],
  });
  const autoPayload = requestFor(connection, makeRequest({ b: 2, a: 1 }, { y: 2, x: 1 }), undefined, { key: 'k-chat' });
  const keyOnly = requestFor({ ...connection, cacheProfile: 'key-only' }, makeRequest({ a: 1, b: 2 }, { x: 1, y: 2 }), undefined, { key: 'k-chat' });
  assert.equal(autoPayload.prompt_cache_key, undefined);
  assert.equal(keyOnly.prompt_cache_key, 'k-chat');
  assert.deepEqual(autoPayload.messages, keyOnly.messages);
});

test('retries SSE server_error before output and classifies post-output drops as transient', async context => {
  let posts = 0;
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    posts++;
    if (posts === 1) {
      sendEvents(response, [{ error: { code: 'server_error', message: 'Network connection lost.' } }]);
      return;
    }
    sendEvents(response, [streamEvent({ content: 'Recovered' }, 'stop'), '[DONE]']);
  }, context);
  const chunks = [];
  let retry;
  await generate({
    connection: { baseUrl, model: 'deepseek-v4.1-flash' },
    request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    streamRetryDelay: 0,
    onChunk: chunk => chunks.push(chunk),
    onTransportFailure: failure => { retry = failure.retry; },
  });
  assert.equal(posts, 2);
  assert.equal(retry, 'stream_reset');
  assert.equal(chunks[0].candidates[0].content.parts[0].text, 'Recovered');

  let droppedPosts = 0;
  const dropUrl = await serverFor((request, response) => {
    request.resume();
    droppedPosts++;
    sendEvents(response, [
      streamEvent({ content: 'partial' }),
      { error: { code: 'server_error', message: 'Network connection lost.' } },
    ]);
  }, context);
  const partialChunks = [];
  await assert.rejects(generate({
    connection: { baseUrl: dropUrl, model: 'deepseek-v4.1-flash' },
    request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    streamRetryDelay: 0,
    onChunk: chunk => partialChunks.push(chunk),
  }), error => {
    assert.equal(error.transientStreamFailure, true);
    assert.match(error.message, /code=server_error.*Network connection lost/);
    return true;
  });
  assert.equal(droppedPosts, 1);
  assert.equal(partialChunks[0].candidates[0].content.parts[0].text, 'partial');

  let businessPosts = 0;
  const businessUrl = await serverFor((request, response) => {
    request.resume();
    businessPosts++;
    sendEvents(response, [{ error: { code: 'invalid_request_error', type: 'invalid_request_error', message: 'bad' } }]);
  }, context);
  await assert.rejects(generate({
    connection: { baseUrl: businessUrl, model: 'deepseek-v4.1-flash' },
    request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    streamRetryDelay: 0,
    onChunk() {},
  }), error => {
    assert.notEqual(error.transientStreamFailure, true);
    return true;
  });
  assert.equal(businessPosts, 1);
});

test('trims whitespace-only tool arguments and retries malformed tool JSON once before output', async context => {
  let posts = 0;
  let stage;
  const baseUrl = await serverFor((request, response) => {
    request.resume();
    posts++;
    if (posts === 1) {
      sendEvents(response, [
        streamEvent({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '   ' } }] }, 'tool_calls'),
        '[DONE]',
      ]);
      return;
    }
    if (posts === 2) {
      sendEvents(response, [
        streamEvent({ tool_calls: [{ index: 0, id: 'c2', function: { name: 'read_file', arguments: '{"path":' } }] }, 'tool_calls'),
        '[DONE]',
      ]);
      return;
    }
    sendEvents(response, [
      streamEvent({ tool_calls: [{ index: 0, id: 'c3', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] }, 'tool_calls'),
      '[DONE]',
    ]);
  }, context);
  const connection = { baseUrl, model: 'deepseek-v4.1-flash' };
  const request = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };

  const firstChunks = [];
  await generate({ connection, request, streamRetryDelay: 0, onChunk: chunk => firstChunks.push(chunk) });
  assert.deepEqual(firstChunks[0].candidates[0].content.parts[0].functionCall.args, {});

  const secondChunks = [];
  await generate({
    connection, request, streamRetryDelay: 0,
    onChunk: chunk => secondChunks.push(chunk),
    onTransportFailure: failure => { stage = failure.retry; },
  });
  assert.equal(posts, 3);
  assert.equal(stage, 'invalid_tool_args');
  assert.deepEqual(secondChunks[0].candidates[0].content.parts[0].functionCall.args, { path: 'a.txt' });
});
