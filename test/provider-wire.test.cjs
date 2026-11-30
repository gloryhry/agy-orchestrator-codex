'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { messagesFor, toolsFor } = require('../lab/provider-wire.cjs');

test('converts Gemini integer keywords encoded as strings', () => {
  const [tool] = toolsFor({ tools: [{ functionDeclarations: [{
    name: 'update_steps',
    parameters: { type: 'OBJECT', properties: {
      steps: { type: 'ARRAY', maxItems: '12', items: { type: 'STRING', minLength: '1' } },
      maxItems: { type: 'INTEGER', description: '12' },
    } },
  }] }] });
  const { properties } = tool.function.parameters;
  assert.equal(properties.steps.maxItems, 12);
  assert.equal(properties.steps.items.minLength, 1);
  assert.equal(properties.steps.items.type, 'string');
  assert.deepEqual(properties.maxItems, { type: 'integer', description: '12' });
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

test('retries a request that failed before any response, up to three times', async () => {
  const { postStream } = require('../lab/provider-wire.cjs');
  const reset = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'ECONNRESET' }) });
  let calls = 0;
  const ok = { ok: true };
  const recovered = await postStream('https://example.test', {}, {
    delay: 0, fetch: async () => { calls += 1; if (calls < 3) throw reset(); return ok; },
  });
  assert.equal(recovered, ok);
  assert.equal(calls, 3);

  calls = 0;
  await assert.rejects(postStream('https://example.test', {}, {
    delay: 0, fetch: async () => { calls += 1; throw reset(); },
  }), /fetch failed \(ECONNRESET: other side closed\)，已自动重试 3 次/);
  assert.equal(calls, 4);
});

test('does not retry a request the caller cancelled', async () => {
  const { postStream } = require('../lab/provider-wire.cjs');
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(postStream('https://example.test', { signal: controller.signal }, {
    delay: 0, fetch: async () => { calls += 1; throw new DOMException('aborted', 'AbortError'); },
  }));
  assert.equal(calls, 1);
});
