'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createExternalActivityTracker, declaredToolNames, extractConversationId } = require('../lab/external-activity.cjs');
const { generate } = require('../lab/provider.cjs');
const { chatReasoningSignatureFor } = require('../lab/provider-wire.cjs');
const { generateResponses } = require('../lab/responses.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const declarations = [{ functionDeclarations: [{ name: 'inspect_fixture' }] }];

function stream(events) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('activity attribution accepts only agreeing, structured conversation IDs', () => {
  assert.equal(extractConversationId({ cascadeId: 'conv-a', request: { labels: { cascade_id: 'conv-a' } } }), 'conv-a');
  assert.equal(extractConversationId({ conversationId: 'conv-b' }), 'conv-b');
  assert.equal(extractConversationId({ request: { labels: { cascade_id: 'conv-c' } } }), 'conv-c');
  assert.equal(extractConversationId({ labels: { cascade_id: 'conv-d' } }), 'conv-d');
  assert.equal(extractConversationId({ request: { cascadeId: 'conv-e' } }), 'conv-e');
  for (const invalid of [123, ['conv-a'], 'wrong/path', 'a'.repeat(129), 'other']) {
    assert.equal(extractConversationId({ cascadeId: 'conv-a', conversationId: invalid }), null);
  }
  assert.equal(extractConversationId({ request: {
    sessionId: 'conv-a', contents: [{ parts: [{ text: 'Conversation ID: conv-a' }] }],
    systemInstruction: { parts: [{ text: '<user_information>Conversation ID: conv-a</user_information>' }] },
  } }), null);
});

test('returns only names from declared tools and tolerates requests without declarations', () => {
  assert.deepEqual(declaredToolNames({ tools: [...declarations, { functionDeclarations: [null, { name: 2 }, { name: ' ' }] }] }),
    new Set(['inspect_fixture']));
  assert.deepEqual(declaredToolNames({ tools: {} }), new Set());
  assert.deepEqual(declaredToolNames({ tools: [{ functionDeclarations: {} }] }), new Set());
});

test('tracks exact concurrent conversations, chooses the latest call, and cleans up on end', () => {
  const tracker = createExternalActivityTracker();
  tracker.begin().update({ phase: 'thinking' });
  assert.equal(tracker.forConversation('not-a-match'), null);
  const first = tracker.begin({ conversationId: 'conv-a' });
  first.update({ phase: 'thinking' });
  const second = tracker.begin({ conversationId: 'conv-a' });
  const other = tracker.begin({ conversationId: 'conv-b' });
  other.update({ phase: 'streaming' });
  assert.equal(tracker.forConversation('conv-a').phase, 'waiting-model');
  assert.equal(tracker.forConversation('conv-b').phase, 'streaming');
  assert.equal(tracker.forConversation('conv-c'), null);
  second.end();
  assert.equal(tracker.forConversation('conv-a').phase, 'thinking');
  first.end();
  other.end();
  assert.equal(tracker.forConversation('conv-a'), null);
  assert.equal(tracker.fingerprintFor('conv-b'), '');
});

test('tool progress is allowlisted, deltas preserve phase timing, and activity stamps are quantized', () => {
  let current = 10000;
  const tracker = createExternalActivityTracker({ now: () => current });
  const call = tracker.begin({ conversationId: 'conv-a', allowedToolNames: declaredToolNames({ tools: declarations }) });
  call.update({ phase: 'tool-args', toolName: 'unlisted_fixture' });
  assert.equal(tracker.forConversation('conv-a').toolName, '');
  call.update({ phase: 'tool-args', toolName: 'inspect_fixture' });
  const initialStamp = tracker.fingerprintFor('conv-a');
  current = 14123;
  call.update({ phase: 'tool-args' });
  assert.equal(tracker.fingerprintFor('conv-a'), initialStamp);
  assert.deepEqual(tracker.forConversation('conv-a'), {
    phase: 'tool-args', toolName: 'inspect_fixture', startedAtMs: 10000,
    phaseStartedAtMs: 10000, lastActivityAtMs: 14123,
  });
  current = 15123;
  call.update({ phase: 'tool-args' });
  assert.notEqual(tracker.fingerprintFor('conv-a'), initialStamp);
  call.update({ phase: 'streaming' });
  assert.equal(tracker.forConversation('conv-a').toolName, '');
  assert.equal(tracker.forConversation('conv-a').phaseStartedAtMs, current);
  call.end();
});

test('retry phase counts are bounded and refresh timing and fingerprints', () => {
  let current = 20000;
  const tracker = createExternalActivityTracker({ now: () => current });
  const call = tracker.begin({ conversationId: 'conv-a' });
  call.update({ phase: 'retrying', retryCount: 1 });
  assert.equal(tracker.forConversation('conv-a').retryCount, 1);
  const firstStamp = tracker.fingerprintFor('conv-a');
  current += 1000;
  call.update({ phase: 'retrying', retryCount: 2 });
  const second = tracker.forConversation('conv-a');
  assert.equal(second.phase, 'retrying');
  assert.equal(second.retryCount, 2);
  assert.equal(second.phaseStartedAtMs, current);
  assert.notEqual(tracker.fingerprintFor('conv-a'), firstStamp);
  call.update({ phase: 'retrying', retryCount: 'bad' });
  assert.equal(tracker.forConversation('conv-a').retryCount, 2);
  call.update({ phase: 'waiting-model', retryCount: 2 });
  assert.equal('retryCount' in tracker.forConversation('conv-a'), false);
  call.end();
});

async function observeStream(t, generateCall, wireApi, events, expectedPath) {
  const tracker = createExternalActivityTracker();
  const activity = tracker.begin({ conversationId: 'conv-a', allowedToolNames: declaredToolNames({ tools: declarations }) });
  const phases = [], chunks = [];
  mockUpstream(t, (url, { body }) => {
    assert.equal(new URL(url).pathname, expectedPath);
    assert.doesNotMatch(body, /onPhase|conv-a/);
    return stream(events);
  });
  try {
    await generateCall({
      connection: { baseUrl: 'https://fixture.invalid/v1', model: 'fixture-model', wireApi },
      request: { tools: declarations, contents: [{ role: 'user', parts: [{ text: 'fixture' }] }] },
      reasoningEffort: 'high',
      onPhase(update) {
        activity.update(update);
        const { phase, toolName } = tracker.forConversation('conv-a');
        phases.push([phase, toolName]);
      },
      onChunk: chunk => { chunks.push(...(chunk.candidates?.[0]?.content?.parts ?? [])); },
    });
  } finally { activity.end(); }
  return { phases, chunks };
}

const textMessage = { type: 'message', content: [{ type: 'output_text', text: 'fixture reply' }] };
const completed = { type: 'response.completed', response: { status: 'completed', output: [textMessage] } };

test('Responses progress follows actual reasoning, tool, and text events without forwarding phase metadata', async t => {
  const { phases, chunks } = await observeStream(t, generateResponses, 'responses', [
    { type: 'response.in_progress', response: { reasoning: { effort: 'high' } } },
    { type: 'response.output_item.added', item: { type: 'reasoning' } },
    { type: 'response.output_item.added', item: { type: 'function_call', name: 'inspect_fixture' } },
    { type: 'response.function_call_arguments.delta', delta: '{}' },
    { type: 'response.output_text.delta', delta: 'fixture reply', output_index: 0, content_index: 0 },
    completed,
  ], '/v1/responses');
  assert.deepEqual(phases, [['thinking', ''], ['tool-args', 'inspect_fixture'], ['tool-args', 'inspect_fixture'], ['streaming', '']]);
  assert.deepEqual(chunks, [{ text: 'fixture reply' }]);
});

test('a Responses in-progress event alone does not imply thinking', async t => {
  const { phases, chunks } = await observeStream(t, generateResponses, 'responses', [
    { type: 'response.in_progress', response: { reasoning: { effort: 'high' } } }, completed,
  ], '/v1/responses');
  assert.deepEqual(phases, []);
  assert.deepEqual(chunks, [{ text: 'fixture reply' }]);
});

test('Chat Completions reports reasoning, tool argument fragments, and reply deltas', async t => {
  const piece = (delta, finish_reason) => ({ choices: [{ index: 0, delta, finish_reason }] });
  const { phases, chunks } = await observeStream(t, generate, 'chat', [
    piece({ reasoning_content: 'fixture thought' }),
    piece({ tool_calls: [{ index: 0, id: 'fixture-call', function: { name: 'inspect_fixture', arguments: '{' } }] }),
    piece({ tool_calls: [{ index: 0, function: { arguments: '}' } }] }),
    piece({ content: 'fixture reply' }), piece({}, 'tool_calls'),
  ], '/v1/chat/completions');
  assert.deepEqual(phases, [['thinking', ''], ['tool-args', 'inspect_fixture'], ['tool-args', 'inspect_fixture'], ['streaming', '']]);
  assert.deepEqual(chunks, [{ text: 'fixture thought', thought: true }, { text: 'fixture reply' },
    { functionCall: { id: 'fixture-call', name: 'inspect_fixture', args: {} },
      thoughtSignature: chatReasoningSignatureFor('fixture thought') }]);
});
