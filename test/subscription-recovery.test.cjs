'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { generateResponses } = require('../lab/responses.cjs');
const { signatureFrom } = require('../lab/responses-output.cjs');

const connection = { authType: 'siwc', model: 'gpt-6.2-sol' };
const request = {
  contents: [{ role: 'user', parts: [{ text: 'read the sample' }] }],
  tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
};
const reasoning = { type: 'reasoning', id: 'rs1', summary: [], encrypted_content: 'opaque' };
const message = { type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text: 'Reading' }] };
const call = { type: 'function_call', id: 'f1', name: 'read_file', call_id: 'c1', arguments: '{"path":"f"}' };
const second = { ...call, id: 'f2', call_id: 'c2', arguments: '{"path":"g"}' };
const itemDone = (output_index, item) => ({ type: 'response.output_item.done', output_index, item });
const completed = (output = []) => ({
  type: 'response.completed', response: { id: 'r1', status: 'completed', output, usage: { input_tokens: 245000 } },
});
const sse = events => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
  { headers: { 'content-type': 'text/event-stream' } });

function fixture(t, frames) {
  const chunks = [];
  const reports = [];
  const posts = mockUpstream(t, () => sse(frames));
  const send = options => generateResponses({
    connection, request, streamRetryDelay: 0, onChunk: chunk => chunks.push(chunk),
    onUsage: report => reports.push(report), ...options,
  });
  return { send, reports, posts, parts: () => chunks.flatMap(chunk => chunk.candidates?.[0].content.parts ?? []) };
}

test('empty successful subscription snapshot uses complete ordered calls and encrypted state once', async t => {
  const { send, reports, posts, parts } = fixture(t, [
    { type: 'response.created', response: { id: 'r1' } },
    itemDone(0, reasoning), itemDone(1, message),
    { type: 'response.output_item.added', output_index: 2, item: { ...call, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.done', output_index: 2, item_id: call.id, arguments: call.arguments },
    itemDone(3, second), itemDone(2, call), itemDone(2, call), completed(),
  ]);
  const outcome = await send();
  assert.equal(posts.mock.callCount(), 1);
  assert.equal(outcome.recoveredToolCalls, 2);
  assert.deepEqual(reports, [{ promptTokenCount: 245000 }]);
  const [text, firstCall, secondCall] = parts();
  assert.deepEqual(text, { text: 'Reading' });
  assert.equal(parts().length, 3);
  assert.deepEqual(firstCall.functionCall, { name: 'read_file', id: 'c1', args: { path: 'f' } });
  assert.deepEqual(signatureFrom(firstCall.thoughtSignature), { call, prefix: [reasoning, message] });
  assert.deepEqual(signatureFrom(secondCall.thoughtSignature), { call: second, prefix: [] });
});

test('a populated final snapshot remains authoritative and never duplicates tools', async t => {
  const { send, parts } = fixture(t, [itemDone(0, call), completed([second])]);
  assert.equal((await send()).recoveredToolCalls, undefined);
  assert.deepEqual(parts().map(part => part.functionCall.id), ['c2']);
});

test('rejects incomplete or conflicting recovery evidence without dispatching a partial batch', async t => {
  const cases = [
    ['gap', [itemDone(1, call)]],
    ['different response', [itemDone(0, call), { type: 'response.in_progress', response: { id: 'r2' } }]],
    ['wrong terminal ID', [{ ...itemDone(0, call), response_id: 'r2' }]],
    ['index conflict', [itemDone(0, call), itemDone(0, second)]],
    ['duplicate ID', [itemDone(0, call), itemDone(1, { ...second, call_id: call.call_id })]],
    ['dangling added', [itemDone(0, call), { type: 'response.output_item.added', output_index: 1, item: second }]],
    ['mismatched arguments', [{ type: 'response.function_call_arguments.done', output_index: 0,
      item_id: call.id, arguments: '{}' }, itemDone(0, call)]],
    ['bad arguments', [itemDone(0, call), itemDone(1, { ...second, arguments: '{' })]],
    ['no encrypted state', [itemDone(0, { type: 'reasoning' }), itemDone(1, call)]],
    ['incomplete call', [itemDone(0, { ...call, status: 'in_progress' })]],
    ['unknown tool', [itemDone(0, { ...call, name: 'not_declared' })]],
    ['no tools allowed', [itemDone(0, call)], {
      request: { ...request, toolConfig: { functionCallingConfig: { mode: 'NONE' } } },
    }],
    ['non-subscription', [itemDone(0, call)], {
      connection: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol' },
    }],
  ];
  for (const [name, events, options] of cases) {
    await t.test(name, async context => {
      const { send, parts } = fixture(context, [...events, completed()]);
      await assert.rejects(send({ streamRetries: 0, ...options }), /no text or tool calls|invalid JSON arguments/);
      assert.deepEqual(parts(), []);
    });
  }
});

test('a refusal must never release a buffered tool from an empty final snapshot', async t => {
  const refusals = [
    { type: 'response.refusal.done', refusal: 'Declined.' },
    { type: 'response.content_part.done', output_index: 1, content_index: 0,
      part: { type: 'refusal', refusal: 'Declined.' } },
  ];
  for (const refusal of refusals) {
    await t.test(refusal.type, async context => {
      const { send, parts } = fixture(context, [itemDone(0, call), refusal, completed()]);
      await send();
      assert.deepEqual(parts(), [{ text: 'Declined.' }]);
    });
  }
});

test('incomplete terminal status or a missing terminal cannot release completed tool items', async t => {
  for (const interrupted of [false, true]) {
    await t.test(interrupted ? 'EOF' : 'filtered', async context => {
      const events = [itemDone(0, call)];
      if (!interrupted) events.push({ type: 'response.incomplete', response: {
        status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [],
      } });
      const { send, parts } = fixture(context, events);
      if (interrupted) await assert.rejects(send({ streamRetries: 0 }), /finish event/);
      else await send();
      assert.deepEqual(parts(), []);
    });
  }
});
