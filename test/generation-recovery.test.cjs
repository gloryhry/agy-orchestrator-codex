'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { generateResponses } = require('../lab/responses.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const connection = {
  id: 'recovery-fixture', model: 'glm-5.3', baseUrl: 'https://model.example.test/v1',
  wireApi: 'responses', apiKey: 'private-key', providerOutputTokens: 4096, contextTokens: 512000,
};

function sse(events) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

test('exhausted reasoning is diagnosed without a hidden retry, injection, or extra POST', async t => {
  const posts = [];
  mockUpstream(t, (url, options) => {
    posts.push(JSON.parse(options.body));
    if (posts.length === 1) {
      return sse([
        { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'long thought' },
        { type: 'response.incomplete', response: {
          status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [],
          usage: { input_tokens: 100, output_tokens: 4096, output_tokens_details: { reasoning_tokens: 4096 } },
        } },
      ]);
    }
    return sse([
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'done' },
      { type: 'response.completed', response: {
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }],
        usage: { input_tokens: 80, output_tokens: 2 },
      } },
    ]);
  });
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, generate: generateResponses,
    signatures: new SignatureStore(), stability: new PromptStability(),
  });
  const model = variantsFor(connection).find(variant => variant.effort === 'high').id;
  function responseStub() {
    return {
      writes: [], on() {}, writeHead(status) { this.statusCode = status; this.headersSent = true; },
      write(chunk) { this.writes.push(String(chunk)); return true; }, end(chunk) { if (chunk) this.writes.push(String(chunk)); },
    };
  }
  const firstResponse = responseStub();
  const first = await route.handle({
    model, requestType: 'agent',
    request: { sessionId: 'recovery-session', contents: [{ role: 'user', parts: [{ text: 'first turn' }] }] },
  }, firstResponse);
  assert.equal(posts.length, 1, 'no hidden provider retry inside the first turn');
  assert.equal(first.generations, 1);
  assert.equal(first.postAttempts, 1);
  assert.equal(first.finishCategory, 'reasoning_exhausted');
  assert.equal(first.visibleOutput, false);
  assert.equal(first.reasoningOutput, true);
  assert.equal(first.recoveryApplied, false);
  assert.equal(first.recoveryReason, 'no_continuation_signal');
  assert.equal(first.wirePrefix[0].maxOutputTokens, 4096);
  assert.equal(first.effectiveOutputLimit, 4096);
  assert.equal(first.wirePrefix[0].thinkingBudget, undefined);
  assert.equal(first.usage.outputTokenCount, 4096);
  assert.equal(first.usage.thoughtsTokenCount, 4096);
  assert.equal(first.failed, undefined);
  assert.match(firstResponse.writes.join(''), /MAX_TOKENS/);
  assert.doesNotMatch(JSON.stringify(first), /long thought/);

  const secondResponse = responseStub();
  const second = await route.handle({
    model, requestType: 'agent',
    request: { sessionId: 'recovery-session', contents: [{ role: 'user', parts: [{ text: 'second turn' }] }] },
  }, secondResponse);
  assert.equal(posts.length, 2, 'the next user turn is a separate single POST');
  assert.equal(second.generations, 1);
  assert.equal(second.postAttempts, 1);
  assert.equal(second.finishCategory, 'completed');
  assert.equal(second.recoveryApplied, undefined);
  assert.equal(second.usage.outputTokenCount, 2);
  assert.equal(second.failed, undefined);
  assert.equal(posts[1].max_output_tokens, 4096);
  assert.deepEqual(posts[1].input, [{ role: 'user', content: 'second turn' }]);
  const serialized = JSON.stringify(posts[1]);
  assert.doesNotMatch(serialized, /long thought|output budget exhausted|上一轮|继续分析/);
  assert.doesNotMatch(serialized, /function_call|MAX_TOKENS/);
  assert.match(secondResponse.writes.join(''), /done/);
});
