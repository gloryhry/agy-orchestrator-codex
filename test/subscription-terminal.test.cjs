'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const { test } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { generateResponses } = require('../lab/responses.cjs');
const { directForTest, mockUpstream, redirectUpstream } = require('./helpers/upstream-http.cjs');

const headers = { 'content-type': 'text/event-stream' };
const connection = { authType: 'siwc', model: 'gpt-6.2-sol' };
const request = { contents: [{ role: 'user', parts: [{ text: 'Fixture history.' }] }] };

function completed(text) {
  return 'data: ' + JSON.stringify({ type: 'response.completed', response: {
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: 245000, output_tokens: 25, total_tokens: 245025 },
  } });
}

function readReset() {
  return Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', syscall: 'read' });
}

function visibleText(chunks) {
  return chunks.flatMap(chunk => chunk.candidates?.flatMap(candidate =>
    candidate.content.parts.filter(part => !part.thought).map(part => part.text)) || []);
}

function interruptedFrame(bytes, abort) {
  return new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(Buffer.from(bytes));
      await sleep(15);
      abort?.();
      controller.error(readReset());
    },
  }), { headers });
}

test('subscription uses a complete terminal SSE frame split across a real socket reset before the blank line', async t => {
  const posts = [];
  const fallback = 'Reply from a second attempt.';
  const expected = '已完成 🙂 �';
  const usage = [];
  const chunks = [];
  const server = http.createServer(async (incoming, reply) => {
    const parts = [];
    for await (const part of incoming) parts.push(part);
    const attempt = posts.push(Buffer.concat(parts));
    reply.writeHead(200, headers);
    if (attempt > 1) {
      reply.end(completed(fallback) + '\n\n');
      return;
    }
    const bytes = Buffer.from(completed(expected));
    const split = bytes.indexOf(Buffer.from('🙂')) + 1;
    reply.write(bytes.subarray(0, split));
    await sleep(5);
    reply.write(bytes.subarray(split));
    await sleep(15);
    reply.destroy();
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  directForTest(t);
  redirectUpstream(t.mock, url => new URL(url.pathname, origin));
  const result = await generateResponses({
    connection, request, streamRetryDelay: 0, onChunk: chunk => chunks.push(chunk),
    onUsage: report => usage.push(report.promptTokenCount),
  });
  assert.equal(posts.length, 1);
  assert.equal(result.recoveredTerminal, true);
  assert.deepEqual(visibleText(chunks), [expected]);
  assert.deepEqual(usage, [245000]);
});

for (const [label, input] of [
  ['truncated terminal JSON', Buffer.from(completed('Incomplete.').slice(0, -10))],
  ['mismatched SSE event and JSON type', Buffer.from('event: response.failed\n' + completed('Invalid.'))],
  ['invalid terminal output shape', Buffer.from('data: ' + JSON.stringify({
    type: 'response.completed', response: { status: 'completed', output: {} },
  }))],
  ['a tool without arguments or a declaration', Buffer.from('data: ' + JSON.stringify({
    type: 'response.completed', response: { status: 'completed',
      output: [{ type: 'function_call', name: 'read_file', call_id: 'call_fixture' }] },
  }))],
  ['invalid UTF-8 inside the text', Buffer.from(completed('~')).map(byte => byte === 0x7e ? 0xff : byte)],
  ['unfinished UTF-8 following otherwise complete JSON', Buffer.concat([Buffer.from(completed('Complete.')), Buffer.from([0xe4, 0xbd])])],
  ['tool event without a terminal', Buffer.from('data: ' + JSON.stringify({
    type: 'response.output_item.done', item: {
      type: 'function_call', call_id: 'call_fixture', name: 'read_file', arguments: '{}',
    },
  }))],
]) {
  test(`subscription still retries a read reset with ${label}`, async t => {
    const failures = [];
    const chunks = [];
    let posts = 0;
    mockUpstream(t, () => ++posts === 1 ? interruptedFrame(input)
      : new Response(completed('Recovered.') + '\n\n', { headers }));
    await generateResponses({
      connection, request, streamRetryDelay: 0, onChunk: chunk => chunks.push(chunk),
      onTransportFailure: failure => failures.push(failure.retry),
    });
    assert.equal(posts, 2);
    assert.deepEqual(failures, ['stream_reset']);
    assert.deepEqual(visibleText(chunks), ['Recovered.']);
    assert.equal(chunks.some(chunk => chunk.candidates?.some(candidate =>
      candidate.content.parts.some(part => part.functionCall))), false);
  });
}

test('a complete token-limited terminal resumes without forwarding its unfinished tool call', async t => {
  const chunks = [];
  const input = 'data: ' + JSON.stringify({
    type: 'response.incomplete', response: {
      status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
      output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Partial answer.' }] },
        { type: 'function_call', call_id: 'call_fixture', name: 'read_file', arguments: '{' },
      ],
    },
  });
  const fetch = mockUpstream(t, () => interruptedFrame(input));
  const result = await generateResponses({
    connection, request, streamRetryDelay: 0, onChunk: chunk => chunks.push(chunk),
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(result.recoveredTerminal, true);
  assert.deepEqual(visibleText(chunks), ['Partial answer.']);
  assert.equal(chunks.at(-1).candidates?.[0].finishReason, 'MAX_TOKENS');
});

test('cancellation discards even a complete terminal frame that has not been dispatched', async t => {
  const controller = new AbortController();
  const reason = new Error('Fixture cancelled.');
  const fetch = mockUpstream(t, () => interruptedFrame(completed('Buffered.'), () => controller.abort(reason)));
  await assert.rejects(generateResponses({
    connection, request, signal: controller.signal, streamRetryDelay: 0,
    onChunk() { assert.fail('cancelled output must not be forwarded'); },
  }), error => error === reason);
  assert.equal(fetch.mock.callCount(), 1);
});

test('ordinary Responses API uses its existing retry behavior on the same read reset', async t => {
  const chunks = [];
  let posts = 0;
  mockUpstream(t, () => ++posts === 1 ? interruptedFrame(completed('Buffered.'))
    : new Response(completed('Recovered.') + '\n\n', { headers }));
  await generateResponses({
    connection: { baseUrl: 'https://api.openai.com/v1', model: connection.model },
    request, streamRetryDelay: 0, onChunk: chunk => chunks.push(chunk),
  });
  assert.equal(posts, 2);
  assert.deepEqual(visibleText(chunks), ['Recovered.']);
});
