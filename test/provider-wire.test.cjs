'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const { directForTest, redirectUpstream } = require('./helpers/upstream-http.cjs');
const { messagesFor, toolsFor, chatReasoningSignatureFor, chatReasoningSignatureFrom } = require('../lab/provider-wire.cjs');
const { SUPPORTED_MIME_TYPES } = require('../lab/native-models.cjs');

test('converts Gemini integer keywords encoded as strings and canonicalizes schema key order', () => {
  const [tool] = toolsFor({ tools: [{ functionDeclarations: [{
    name: 'update_steps',
    parameters: { type: 'OBJECT', properties: {
      steps: { type: 'ARRAY', maxItems: '12', items: { type: 'STRING', minLength: '1' } },
      maxItems: { type: 'INTEGER', description: '12' },
    } },
  }] }] });
  const [reordered] = toolsFor({ tools: [{ functionDeclarations: [{
    name: 'update_steps',
    parameters: { properties: {
      maxItems: { description: '12', type: 'INTEGER' },
      steps: { items: { minLength: '1', type: 'STRING' }, maxItems: '12', type: 'ARRAY' },
    }, type: 'OBJECT' },
  }] }] });
  const { properties } = tool.function.parameters;
  assert.equal(properties.steps.maxItems, 12);
  assert.equal(properties.steps.items.minLength, 1);
  assert.equal(properties.steps.items.type, 'string');
  assert.deepEqual(properties.maxItems, { type: 'integer', description: '12' });
  assert.equal(JSON.stringify(tool), JSON.stringify(reordered));
});

for (const schemaField of ['parametersJsonSchema', 'parameters']) {
  test(`preserves literal values and the input schema in ${schemaField}`, () => {
    const record = { type: 'UPDATE', minItems: '007' };
    const values = {
      const: record,
      enum: [record, [record, 'UPDATE'], '007'],
      default: [record, '007'],
      example: { operations: [record], type: 'UPDATE' },
      examples: ['UPDATE', record, [record, '007']],
    };
    const schema = schemaField === 'parameters'
      ? { type: 'OBJECT', properties: {
        type: { type: 'OBJECT', const: values.const },
        default: { type: 'ARRAY', minItems: '2', default: values.default },
        maxItems: { type: 'OBJECT', example: values.example },
        const: { type: 'ARRAY', maxItems: '3', examples: values.examples },
        enum: { type: 'STRING', minLength: '1', enum: values.enum },
      } }
      : { type: 'object', properties: { steps: { type: 'array', minItems: 2, ...values } } };
    const original = structuredClone(schema);
    const [tool] = toolsFor({ tools: [{ functionDeclarations: [{ name: 'update_steps', [schemaField]: schema }] }] });
    assert.deepEqual(schema, original);
    if (schemaField === 'parametersJsonSchema') {
      assert.deepEqual(tool.function.parameters, original);
    } else {
      assert.deepEqual(tool.function.parameters, { type: 'object', properties: {
        type: { ...original.properties.type, type: 'object' },
        default: { ...original.properties.default, type: 'array', minItems: 2 },
        maxItems: { ...original.properties.maxItems, type: 'object' },
        const: { ...original.properties.const, type: 'array', maxItems: 3 },
        enum: { ...original.properties.enum, type: 'string', minLength: 1 },
      } });
    }
  });
}

test('converts Gemini subschemas without treating map keys as schema keywords', () => {
  const child = { type: 'ARRAY', minItems: '7', maxItems: '9' };
  const schema = {
    type: 'OBJECT', minProperties: '1', maxProperties: '10',
    properties: {
      type: child, default: child, maxItems: child, const: child, enum: child,
      tuple: { type: 'ARRAY', items: [child] },
      label: { type: 'STRING', minLength: '2', maxLength: '12' },
      count: { type: 'INTEGER' }, active: { type: 'BOOLEAN' },
    },
    items: child, prefixItems: [child], additionalProperties: child, contains: child,
    not: child, if: child, then: child, else: child,
    allOf: [child], anyOf: [child], oneOf: [child],
    $defs: { type: child }, definitions: { default: child }, patternProperties: { maxItems: child },
    dependentSchemas: { const: child }, dependencies: { enum: child, tuple: ['type', 'default'] },
  };
  const original = structuredClone(schema);
  const [tool] = toolsFor({ tools: [{ functionDeclarations: [{ name: 'update_steps', parameters: schema }] }] });
  assert.deepEqual(schema, original);
  const result = tool.function.parameters;
  const converted = { type: 'array', minItems: 7, maxItems: 9 };
  assert.equal(result.type, 'object');
  assert.equal(result.minProperties, 1);
  assert.equal(result.maxProperties, 10);
  for (const key of ['type', 'default', 'maxItems', 'const', 'enum']) {
    assert.deepEqual(result.properties[key], converted, `properties.${key}`);
  }
  assert.deepEqual(result.properties.tuple, { type: 'array', items: [converted] });
  assert.deepEqual(result.properties.label, { type: 'string', minLength: 2, maxLength: 12 });
  assert.deepEqual(result.properties.count, { type: 'integer' });
  assert.deepEqual(result.properties.active, { type: 'boolean' });
  for (const key of ['items', 'additionalProperties', 'contains', 'not', 'if', 'then', 'else']) {
    assert.deepEqual(result[key], converted, key);
  }
  for (const key of ['prefixItems', 'allOf', 'anyOf', 'oneOf']) {
    assert.deepEqual(result[key], [converted], key);
  }
  assert.deepEqual(result.$defs, { type: converted });
  assert.deepEqual(result.definitions, { default: converted });
  assert.deepEqual(result.patternProperties, { maxItems: converted });
  assert.deepEqual(result.dependentSchemas, { const: converted });
  assert.deepEqual(result.dependencies, { enum: converted, tuple: ['type', 'default'] });
});

test('pairs tool results sent in model-role contents', () => {
  const messages = messagesFor({ contents: [
    { role: 'user', parts: [{ text: 'run tests' }] },
    { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'run_command', args: { CommandLine: 'node --test' } } }] },
    { role: 'model', parts: [{ functionResponse: { id: 'call_1', name: 'run_command', response: { output: '2 failed' } } }] },
    { role: 'model', parts: [{ text: 'Two tests fail.' }] },
  ] });
  assert.deepEqual(messages.slice(1), [
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function',
      function: { name: 'run_command', arguments: '{"CommandLine":"node --test"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: '{"output":"2 failed"}' },
    { role: 'assistant', content: 'Two tests fail.' },
  ]);
});

test('replays a Gemini handoff to ChatGPT without empty thought items', () => {
  const { requestFor } = require('../lab/responses.cjs');
  const connection = { authType: 'siwc', model: 'gpt-6' };
  const call = { functionCall: { name: 'exit_plan_mode', args: { plan: 'Update the sample.' } } };
  const result = { functionResponse: { name: 'exit_plan_mode', response: 'Plan mode is off.' } };
  const request = { contents: [
    { role: 'user', parts: [{ text: 'Update the sample.' }] },
    { role: 'model', parts: [{ thought: true, thoughtSignature: 'sig' }] },
    { role: 'model', parts: [{ thoughtSignature: 'sig' }] },
    { role: 'model', parts: [call] },
    { role: 'model', parts: [result] },
  ] };
  assert.deepEqual(messagesFor(request).map(message => message.role), ['user', 'assistant', 'tool']);
  assert.deepEqual(requestFor(connection, request).input, [
    { role: 'user', content: 'Update the sample.' },
    { type: 'function_call', call_id: 'call_history_1', name: 'exit_plan_mode', arguments: '{"plan":"Update the sample."}' },
    { type: 'function_call_output', call_id: 'call_history_1', output: 'Plan mode is off.' },
  ]);

  const inlineData = { mimeType: 'application/pdf', data: 'AA==' };
  for (const part of [{ inlineData }, { thought: true, inlineData }]) {
    const attachment = { contents: [{ role: 'model', parts: [part] }] };
    assert.throws(() => messagesFor(attachment), /does not support this message attachment/);
    assert.throws(() => requestFor(connection, attachment), /does not support this message attachment/);
  }
});

test('sends a model-role tool attachment in Chat and Responses requests', () => {
  const request = { contents: [
    { role: 'user', parts: [{ text: 'Describe the screenshot.' }] },
    { role: 'model', parts: [{ functionCall: { id: 'shot', name: 'screenshot', args: {} } }] },
    { role: 'model', parts: [{ functionResponse: {
      id: 'shot', name: 'screenshot', response: { status: 'ok' },
      parts: [{ text: 'Screenshot:' }, { inlineData: { mimeType: 'image/png', data: 'YWJj' } }],
    } }] },
  ] };
  const chat = require('../lab/provider.cjs').requestFor({ model: 'fixture' }, request);
  assert.deepEqual(chat.messages.slice(-2), [
    { role: 'tool', tool_call_id: 'shot', content: '{"status":"ok"}' },
    { role: 'user', content: [
      { type: 'text', text: 'Screenshot:' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } },
    ] },
  ]);

  const responses = require('../lab/responses.cjs').requestFor({ model: 'fixture', wireApi: 'responses' }, request);
  assert.deepEqual(responses.input.slice(-2), [
    { type: 'function_call_output', call_id: 'shot', output: '{"status":"ok"}' },
    { role: 'user', content: [
      { type: 'input_text', text: 'Screenshot:' },
      { type: 'input_image', image_url: 'data:image/png;base64,YWJj', detail: 'auto' },
    ] },
  ]);
});

test('preserves images supplied directly in a user message', () => {
  const request = { contents: [{ role: 'user', parts: [
    { text: 'What is this?' }, { inlineData: { mimeType: 'image/png', data: 'YWJj' } },
  ] }] };
  const chat = require('../lab/provider.cjs').requestFor({ model: 'fixture' }, request);
  assert.deepEqual(chat.messages, [{ role: 'user', content: [
    { type: 'text', text: 'What is this?' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } },
  ] }]);
  const responses = require('../lab/responses.cjs').requestFor({ model: 'fixture', wireApi: 'responses' }, request);
  assert.deepEqual(responses.input, [{ role: 'user', content: [
    { type: 'input_text', text: 'What is this?' },
    { type: 'input_image', image_url: 'data:image/png;base64,YWJj', detail: 'auto' },
  ] }]);
});

function inlineAttachment(mimeType, content, displayName) {
  const data = Buffer.from(content, 'utf8').toString('base64');
  return { inlineData: { mimeType, data, ...(displayName && { displayName }) } };
}

function attachmentPayloads(request) {
  const chat = require('../lab/provider.cjs').requestFor({ model: 'fixture' }, request);
  const responses = require('../lab/responses.cjs');
  return [chat.messages, responses.requestFor({ model: 'fixture', wireApi: 'responses' }, request).input,
    responses.requestFor({ model: 'fixture', authType: 'siwc' }, request).input];
}

test('decodes declared charsets and Unicode BOMs and rejects invalid text', () => {
  const parts = [
    { inlineData: { mimeType: 'text/plain; charset="ISO-8859-1"', data: Buffer.from('café', 'latin1').toString('base64') } },
    { inlineData: { mimeType: 'text/csv', data: Buffer.from('\ufeff姓名,城市', 'utf16le').toString('base64') } },
    { inlineData: { mimeType: 'text/plain; charset=utf-16', data: Buffer.from([0xfe, 0xff, 0x00, 0xe9]).toString('base64') } },
  ];
  const expected = [{ role: 'user', content: '[text/plain]\ncafé\n[text/csv]\n姓名,城市\n[text/plain]\né' }];
  for (const wire of attachmentPayloads({ contents: [{ role: 'user', parts }] })) assert.deepEqual(wire, expected);

  for (const [mimeType, bytes, error] of [
    ['text/plain', [0xff], /invalid encoded bytes/],
    ['text/plain; charset=unsupported-encoding', [0x61], /Unsupported text attachment encoding/],
  ]) {
    const part = { inlineData: { mimeType, data: Buffer.from(bytes).toString('base64') } };
    assert.throws(() => messagesFor({ contents: [{ role: 'user', parts: [part] }] }), error);
  }
});

test('encodes each advertised MIME as an image or UTF-8 text in all external protocols', () => {
  const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
  const content = '附件内容 — café';
  const mimeTypes = [...Object.keys(SUPPORTED_MIME_TYPES), 'IMAGE/JPG; charset=binary'];
  for (const key of mimeTypes) {
    const mime = key === 'text/*' ? 'text/yaml' : key;
    const normalized = key === 'IMAGE/JPG; charset=binary' ? 'image/jpeg' : mime;
    const part = inlineAttachment(mime, content);
    const request = { contents: [{ role: 'user', parts: [part] }] };
    const [chat, responses, subscription] = attachmentPayloads(request);
    const url = `data:${normalized};base64,${part.inlineData.data}`;
    const text = `[${normalized}]\n${content}`;
    assert.deepEqual(chat, [{ role: 'user', content: imageTypes.has(normalized)
      ? [{ type: 'image_url', image_url: { url } }] : text }], mime);
    assert.deepEqual(responses, [{ role: 'user', content: imageTypes.has(normalized)
      ? [{ type: 'input_image', image_url: url, detail: 'auto' }] : text }], mime);
    assert.deepEqual(subscription, responses, mime);
  }
});

test('separates text attachments from adjacent text and from one another', () => {
  const parts = [
    { text: 'Read this:\n' }, inlineAttachment('Text/Plain; charset=utf-8', '你好', '笔记.txt'),
    inlineAttachment('application/json', '{"数":3}'), { text: 'Now compare.' },
  ];
  const request = { contents: [{ role: 'user', parts }] };
  const expected = [{ role: 'user', content: 'Read this:\n[笔记.txt (text/plain)]\n你好\n[application/json]\n{"数":3}\nNow compare.' }];
  for (const wire of attachmentPayloads(request)) assert.deepEqual(wire, expected);
});

test('decodes SVG and text from tool results without leaking internal fields in mixed payloads', () => {
  const svg = '<svg><title>地图</title></svg>';
  const image = inlineAttachment('image/webp', 'fixture');
  const request = { contents: [
    { role: 'model', parts: [{ functionCall: { id: 'files', name: 'read_file' } }] },
    { role: 'model', parts: [{ functionResponse: {
      id: 'files', response: 'ready', parts: [
        inlineAttachment('image/svg+xml', svg, 'map.svg'), image, inlineAttachment('text/plain', '说明'),
      ],
    } }] },
  ] };
  const [chat, responses, subscription] = attachmentPayloads(request);
  const url = 'data:image/webp;base64,Zml4dHVyZQ==';
  assert.deepEqual(chat.slice(-2), [
    { role: 'tool', tool_call_id: 'files', content: 'ready' },
    { role: 'user', content: [
      { type: 'text', text: `[map.svg (image/svg+xml)]\n${svg}` },
      { type: 'image_url', image_url: { url } },
      { type: 'text', text: '[text/plain]\n说明' },
    ] },
  ]);
  assert.deepEqual(responses.slice(-2), [
    { type: 'function_call_output', call_id: 'files', output: 'ready' },
    { role: 'user', content: [
      { type: 'input_text', text: `[map.svg (image/svg+xml)]\n${svg}` },
      { type: 'input_image', image_url: url, detail: 'auto' },
      { type: 'input_text', text: '[text/plain]\n说明' },
    ] },
  ]);
  assert.deepEqual(subscription, responses);
});

test('rejects unhandled inline media and inline text attachments in system instructions', () => {
  for (const mime of ['image/heic', 'audio/wav', 'video/mp4', 'application/pdf']) {
    const request = { contents: [{ role: 'user', parts: [inlineAttachment(mime, 'fixture')] }] };
    assert.throws(() => messagesFor(request), /does not support this message attachment/, mime);
  }
  const systemInstruction = { parts: [inlineAttachment('text/plain', 'fixture')] };
  assert.throws(() => messagesFor({ systemInstruction }), /System instructions must contain text/);
});

test('places attachments after all parallel tool results and before later messages', () => {
  const request = { contents: [
    { role: 'user', parts: [{ text: 'Compare.' }] },
    { role: 'model', parts: [
      { functionCall: { id: 'left', name: 'screenshot', args: { side: 'left' } } },
      { functionCall: { id: 'right', name: 'screenshot', args: { side: 'right' } } },
    ] },
    { role: 'model', parts: [{ functionResponse: {
      id: 'right', name: 'screenshot', response: 'right ready',
      parts: [{ text: 'Right:' }, { inlineData: { mimeType: 'image/jpeg', data: 'cmlnaHQ=' } }],
    } }] },
    { role: 'user', parts: [{ text: 'Compare them.' }] },
    { role: 'model', parts: [{ functionResponse: {
      id: 'left', name: 'screenshot', response: 'left ready',
      parts: [{ text: 'Left:' }, { inlineData: { mimeType: 'image/png', data: 'bGVmdA==' } }],
    } }] },
    { role: 'model', parts: [{ text: 'Compared.' }] },
    { role: 'user', parts: [{ text: 'Now continue.' }] },
  ] };
  const chat = require('../lab/provider.cjs').requestFor({ model: 'fixture' }, request);
  assert.deepEqual(chat.messages.slice(-5), [
    { role: 'tool', tool_call_id: 'right', content: 'right ready' },
    { role: 'tool', tool_call_id: 'left', content: 'left ready' },
    { role: 'user', content: [
      { type: 'text', text: 'Right:' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,cmlnaHQ=' } },
      { type: 'text', text: 'Compare them.' },
      { type: 'text', text: 'Left:' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,bGVmdA==' } },
    ] },
    { role: 'assistant', content: 'Compared.' },
    { role: 'user', content: 'Now continue.' },
  ]);

  const responses = require('../lab/responses.cjs').requestFor({ model: 'fixture', wireApi: 'responses' }, request);
  assert.deepEqual(responses.input.slice(-5), [
    { type: 'function_call_output', call_id: 'right', output: 'right ready' },
    { type: 'function_call_output', call_id: 'left', output: 'left ready' },
    { role: 'user', content: [
      { type: 'input_text', text: 'Right:' },
      { type: 'input_image', image_url: 'data:image/jpeg;base64,cmlnaHQ=', detail: 'auto' },
      { type: 'input_text', text: 'Compare them.' },
      { type: 'input_text', text: 'Left:' },
      { type: 'input_image', image_url: 'data:image/png;base64,bGVmdA==', detail: 'auto' },
    ] },
    { role: 'assistant', content: 'Compared.' },
    { role: 'user', content: 'Now continue.' },
  ]);
});

test('retries a request that failed before any response, up to five times', async () => {
  const { postStream } = require('../lab/provider-transport.cjs');
  const reset = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'ECONNRESET' }) });
  let calls = 0;
  const ok = { ok: true };
  const recovered = await postStream('https://example.test', {}, {
    delay: 0, fetch: async () => { calls += 1; if (calls < 6) throw reset(); return ok; },
  });
  assert.equal(recovered, ok);
  assert.equal(calls, 6);

  calls = 0;
  await assert.rejects(postStream('https://example.test', {}, {
    delay: 0, fetch: async () => { calls += 1; throw reset(); },
  }), /fetch failed \(ECONNRESET: other side closed\)，已自动重试 5 次/);
  assert.equal(calls, 6);
});

test('does not replay a ChatGPT subscription generation whose HTTP response stream disconnects', { timeout: 4000 }, async context => {
  const received = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ method: request.method, body: JSON.parse(Buffer.concat(chunks)) });
    if (received.length === 1) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"type":"response.output_text.delta","delta":"partial"}\n\n');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
  });
  context.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  directForTest(context);
  redirectUpstream(context.mock, url => {
    assert.equal(url.href, 'https://api.openai.com/v1/responses');
    return new URL(`http://127.0.0.1:${server.address().port}/responses`);
  });
  const { generateResponses } = require('../lab/responses.cjs');
  const diagnostics = [];
  const partial = [];
  await assert.rejects(generateResponses({
    connection: { authType: 'siwc', model: 'gpt-6.2-sol' },
    request: { contents: [{ role: 'user', parts: [{ text: 'Fixture' }] }] },
    onChunk(chunk) {
      partial.push(...chunk.candidates[0].content.parts.map(part => part.text));
      server.closeAllConnections();
    },
    onTransportFailure: error => diagnostics.push(error),
  }), /aborted · ECONNRESET · HTTP 200 · format=SSE · last_event=response\.output_text\.delta · end=read_error/);
  assert.deepEqual(partial, ['partial']);
  assert.equal(received.length, 1);
  assert.equal(received[0].method, 'POST');
  assert.equal(received[0].body.model, 'gpt-6.2-sol');
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].stage, 'response_stream');
  assert.equal(diagnostics[0].httpStatus, 200);
  assert.equal(diagnostics[0].code, 'ECONNRESET');
  assert.equal(diagnostics[0].retry, undefined);
});

test('can retry subscription transport failures that occur before the body could be sent', async () => {
  const { postStream } = require('../lab/provider-transport.cjs');
  const failures = [
    { code: 'EAI_AGAIN', syscall: 'getaddrinfo' },
    { code: 'ECONNREFUSED', syscall: 'connect' },
    { code: 'UND_ERR_CONNECT_TIMEOUT' },
  ];
  const ok = { ok: true };
  let postAttempts = 0;
  const outcome = await postStream('https://example.test', {}, {
    avoidReplay: true,
    onPost: () => { postAttempts++; },
    delay: 0,
    fetch: async () => {
      if (failures.length) throw new TypeError('fetch failed', { cause: failures.shift() });
      return ok;
    },
  });
  assert.equal(outcome, ok);
  assert.equal(failures.length, 0);
  assert.equal(postAttempts, 4);
});

test('retries a subscription request whose connection closes during the TLS handshake', async context => {
  const { postStream } = require('../lab/provider-transport.cjs');
  let connections = 0;
  const server = net.createServer(socket => {
    connections += 1;
    socket.on('error', () => {});
    socket.once('data', () => socket.end());
  });
  context.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await assert.rejects(postStream(`https://127.0.0.1:${server.address().port}`, { method: 'POST', body: 'Fixture' }, {
    avoidReplay: true, delay: 0,
  }), /before secure TLS connection was established\)，已自动重试 5 次/);
  assert.equal(connections, 6);
});

test('does not retry a request the caller cancelled', async () => {
  const { postStream } = require('../lab/provider-transport.cjs');
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(postStream('https://example.test', { signal: controller.signal }, {
    delay: 0, fetch: async () => { calls += 1; },
  }), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('cancelling during the retry delay ends the request immediately', { timeout: 2000 }, async () => {
  const { postStream } = require('../lab/provider-transport.cjs');
  const controller = new AbortController();
  let calls = 0;
  const request = postStream('https://example.test', { signal: controller.signal }, {
    delay: 10000,
    fetch: async () => {
      calls++;
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    },
  });
  setImmediate(() => controller.abort());
  await assert.rejects(request, { name: 'AbortError' });
  assert.equal(calls, 1);
});


test('merges split assistant thought, text and call blocks without crossing a tool result', () => {
  const request = { contents: [
    { role: 'user', parts: [{ text: 'Read a file.' }] },
    { role: 'model', parts: [{ text: 'Thinking.', thought: true }] },
    { role: 'model', parts: [{ text: 'I will read it.' }] },
    { role: 'model', parts: [{ functionCall: { id: 'call', name: 'read_file', args: {} } }] },
    { role: 'model', parts: [{ functionResponse: { id: 'call', name: 'read_file', response: 'ready' } }] },
    { role: 'model', parts: [{ text: 'Read complete.' }] },
    { role: 'user', parts: [{ text: 'Continue.' }] },
  ] };
  const original = structuredClone(request);
  const messages = messagesFor(request);
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'tool', 'assistant', 'user']);
  assert.equal(messages[1].reasoning_content, 'Thinking.');
  assert.equal(messages[1].content, 'I will read it.');
  assert.equal(messages[1].tool_calls[0].id, 'call');
  assert.equal(messages[3].content, 'Read complete.');
  assert.deepEqual(request, original);
});

test('merges assistant image and text blocks without dropping image details', () => {
  const messages = messagesFor({ contents: [
    { role: 'model', parts: [{ text: 'Before.' }] },
    { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }] },
    { role: 'model', parts: [{ text: 'After.' }] },
  ] });
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].content, [
    { type: 'text', text: 'Before.' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
    { type: 'text', text: 'After.' },
  ]);
});

test('cache profiles only auto-detect documented endpoints and support explicit proxy headers', () => {
  const { CACHE_PROFILES, cacheProfileFor, sendsPromptCacheKey, clientHeaders, orderedToolJson } = require('../lab/provider-wire.cjs');
  assert.ok(CACHE_PROFILES.includes('key-only'));
  assert.equal(cacheProfileFor({ baseUrl: 'https://api.openai.com/v1' }), 'openai');
  assert.equal(cacheProfileFor({ baseUrl: 'https://api.x.ai/v1' }), 'xai');
  assert.equal(cacheProfileFor({ model: 'anthropic/claude-fixture', baseUrl: 'https://openrouter.ai/api/v1' }), 'anthropic');
  assert.equal(cacheProfileFor({ model: 'claude-fixture', baseUrl: 'https://api.anthropic.com/v1' }), 'none');
  assert.equal(cacheProfileFor({ model: 'claude-fixture', baseUrl: 'https://api.openai.com.evil.test/v1' }), 'none');
  assert.equal(cacheProfileFor({ baseUrl: 'https://gateway.example.test/v1', cacheProfile: 'key-only' }), 'key-only');

  const gateway = { baseUrl: 'https://gateway.example.test/v1' };
  assert.equal(sendsPromptCacheKey(gateway, 'chat'), false);
  assert.equal(sendsPromptCacheKey(gateway, 'responses'), true);
  assert.equal(sendsPromptCacheKey({ ...gateway, cacheProfile: 'off' }, 'responses'), false);
  assert.equal(sendsPromptCacheKey({ ...gateway, cacheProfile: 'key-only' }, 'chat'), true);
  assert.equal(sendsPromptCacheKey({ ...gateway, cacheProfile: 'openai' }, 'chat'), true);
  assert.equal(sendsPromptCacheKey({ ...gateway, cacheProfile: 'anthropic' }, 'responses'), false);

  const respHeaders = clientHeaders(gateway, 'session-hash', { wireApi: 'responses' });
  assert.equal(respHeaders['x-session-id'], 'session-hash');
  assert.equal(respHeaders['session-id'], 'session-hash');
  assert.equal(clientHeaders({ ...gateway, cacheProfile: 'off' }, 'session-hash', { wireApi: 'responses' })['session-id'], undefined);
  assert.equal(clientHeaders(gateway, 'session-hash', { wireApi: 'chat' })['session-id'], undefined);
  assert.equal(clientHeaders({ ...gateway, cacheProfile: 'key-only' }, 'session-hash', { wireApi: 'chat' })['session-id'], 'session-hash');

  const proxy = { baseUrl: 'https://gateway.example.test/v1', cacheProfile: 'xai' };
  assert.equal(clientHeaders(proxy, 'session-hash')['x-grok-conv-id'], 'session-hash');
  assert.equal(clientHeaders({ ...proxy, cacheProfile: 'off' }, 'session-hash')['x-grok-conv-id'], undefined);
  assert.equal(clientHeaders(proxy, undefined)['x-grok-conv-id'], undefined);

  assert.equal(orderedToolJson({ b: 1, a: { d: 2, c: 3 } }), orderedToolJson({ a: { c: 3, d: 2 }, b: 1 }));
});

test('usage tracking retains gateway cache aliases across partial cumulative reports', () => {
  const { usageTracker } = require('../lab/provider-usage.cjs');
  for (const usage of [
    { input_tokens_details: { cached_tokens: 40, cache_write_tokens: 12 } },
    { input_tokens_details: { cached_tokens: 40, cache_creation_tokens: 12 } },
    { prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 12 } },
    { prompt_cache_hit_tokens: 40, cache_creation_input_tokens: 12 },
    { cache_read_input_tokens: 40, cache_creation_input_tokens: 12 },
    { cached_tokens: 40, cache_creation_input_tokens: 12 },
  ]) {
    let observed;
    const track = usageTracker((counts, written) => { observed = { counts, written }; });
    const first = track({ input_tokens: 100, ...usage });
    assert.equal(first.metadata.cachedContentTokenCount, 40);
    assert.equal(first.cacheWriteTokens, 12);
    const final = track({ output_tokens: 9, output_tokens_details: { reasoning_tokens: 4 } });
    assert.equal(final.metadata.cachedContentTokenCount, 40);
    assert.equal(final.metadata.candidatesTokenCount, 5);
    assert.equal(final.cacheWriteTokens, 12);
    assert.equal(observed.counts.cachedContentTokenCount, 40);
    assert.equal(observed.written, 12);
  }
});

test('modelFailureMessage includes uppercase system error codes without exposing internal codes', () => {
  const { modelFailureMessage } = require('../lab/model-provider-error.cjs');
  assert.equal(
    modelFailureMessage(Object.assign(new Error('aborted'), { code: 'ECONNRESET' })),
    'aborted · ECONNRESET',
  );
  assert.equal(
    modelFailureMessage(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })),
    'read ECONNRESET',
  );
  assert.equal(
    modelFailureMessage(Object.assign(new Error('ChatGPT 拒绝了请求。 (HTTP 403)'), { code: 'siwc_request_failed' })),
    'ChatGPT 拒绝了请求。 (HTTP 403)',
  );
});

test('cacheSample and validCacheSample reject inconsistent or non-integer counts', () => {
  const { cacheSample, validCacheSample } = require('../lab/provider-usage.cjs');
  assert.deepEqual(cacheSample({ promptTokenCount: 100, cachedContentTokenCount: 0 }), { promptTokens: 100, cachedTokens: 0 });
  assert.deepEqual(cacheSample({ promptTokenCount: 100, cachedContentTokenCount: 100 }), { promptTokens: 100, cachedTokens: 100 });
  assert.equal(cacheSample({ promptTokenCount: 100, cachedContentTokenCount: 150 }), undefined);
  assert.equal(cacheSample({ promptTokenCount: -1, cachedContentTokenCount: 0 }), undefined);
  assert.equal(cacheSample({ promptTokenCount: 100, cachedContentTokenCount: 1.5 }), undefined);
  assert.equal(validCacheSample({ promptTokens: 100, cachedTokens: 101 }), undefined);
  assert.equal(validCacheSample({ promptTokens: 100, cachedTokens: -5 }), undefined);
  assert.deepEqual(validCacheSample({ promptTokens: 100, cachedTokens: 80 }), { promptTokens: 100, cachedTokens: 80 });

});

test('restores Chat Completions reasoning_content from tool call signatures only when needed', () => {
  const signature = chatReasoningSignatureFor('先读文件再检查');
  assert.equal(chatReasoningSignatureFrom(signature), '先读文件再检查');
  assert.equal(chatReasoningSignatureFor(''), undefined);
  assert.equal(chatReasoningSignatureFrom('unknown-signature'), undefined);
  const call = { functionCall: { id: 'call-1', name: 'read_file', args: {} }, thoughtSignature: signature };
  const result = { functionResponse: { id: 'call-1', name: 'read_file', response: { ok: true } } };

  const omitted = messagesFor({ contents: [
    { role: 'user', parts: [{ text: 'read' }] },
    { role: 'model', parts: [call] },
    { role: 'model', parts: [result] },
  ] });
  assert.equal(omitted[1].reasoning_content, '先读文件再检查');

  const emptyThought = messagesFor({ contents: [
    { role: 'user', parts: [{ text: 'read' }] },
    { role: 'model', parts: [{ text: '', thought: true }, call] },
    { role: 'model', parts: [result] },
  ] });
  assert.equal(emptyThought[1].reasoning_content, '先读文件再检查');

  const present = messagesFor({ contents: [
    { role: 'user', parts: [{ text: 'read' }] },
    { role: 'model', parts: [{ text: '已有思考', thought: true }, call] },
    { role: 'model', parts: [result] },
  ] });
  assert.equal(present[1].reasoning_content, '已有思考');

  const ignored = messagesFor({ contents: [
    { role: 'user', parts: [{ text: 'read' }] },
    { role: 'model', parts: [call] },
    { role: 'model', parts: [result] },
  ] }, [], 'user', undefined, { ignorePlainThoughts: true });
  assert.equal(ignored[1].reasoning_content, undefined);

  const unpaired = messagesFor({ contents: [
    { role: 'user', parts: [{ text: 'read' }] },
    { role: 'model', parts: [call] },
  ] });
  assert.equal(unpaired.some(message => message.reasoning_content !== undefined), false);
});
