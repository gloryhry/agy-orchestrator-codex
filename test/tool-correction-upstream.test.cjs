'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { Inventory } = require('../lab/cloud-inventory.cjs');
const { generate } = require('../lab/provider.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const connection = {
  id: 'upstream-fixture', model: 'glm-5.3', baseUrl: 'https://model.example.test/v1',
  apiKey: 'private-key', providerOutputTokens: 4096, contextTokens: 512000,
};
const schema = {
  type: 'object', additionalProperties: false, required: ['CommandLine'],
  properties: {
    CommandLine: { type: 'string', minLength: 1 },
    WaitMsBeforeAsync: { type: 'integer' },
  },
};
const tools = [{ functionDeclarations: [{ name: 'run_command', parametersJsonSchema: schema }] }];

function sse(events) {
  return new Response(events.map(event => `data: ${event === '[DONE]' ? event : JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

test('real Chat upstream corrects an all-invalid batch while counting late usage and preserving host output', async t => {
  const posts = [];
  mockUpstream(t, (url, options) => {
    posts.push(JSON.parse(options.body));
    if (posts.length === 1) {
      return sse([
        { choices: [{ delta: { content: 'Checking.' } }] },
        { choices: [{ delta: { tool_calls: [{
          index: 0, id: 'call_bad_upstream',
          function: { name: 'run_command', arguments: JSON.stringify({
            CommandLine2: 'echo SECRET', WaitMsBeforeAsync: 'later',
          }) },
        }] }, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } },
        '[DONE]',
      ]);
    }
    return sse([
      { choices: [{ delta: { tool_calls: [{
        index: 0, id: 'call_ok_upstream',
        function: { name: 'run_command', arguments: JSON.stringify({ CommandLine: 'echo ok', WaitMsBeforeAsync: 1 }) },
      }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 30, completion_tokens: 7, total_tokens: 37 } },
      '[DONE]',
    ]);
  });
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, generate,
    signatures: new SignatureStore(), stability: new PromptStability(),
  });
  const response = {
    writes: [], on() {}, writeHead(status) { this.statusCode = status; this.headersSent = true; },
    write(chunk) { this.writes.push(String(chunk)); return true; }, end(chunk) { if (chunk) this.writes.push(String(chunk)); },
  };
  const model = variantsFor(connection).find(variant => variant.effort === 'high').id;
  const result = await route.handle({
    model, requestType: 'agent',
    request: {
      sessionId: 'upstream-session', tools,
      contents: [{ role: 'user', parts: [{ text: 'run tests' }] }],
    },
  }, response);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].max_tokens, 4096);
  assert.equal(posts[1].max_tokens, 4096);
  assert.equal(result.generations, 2);
  assert.equal(result.postAttempts, 2);
  assert.equal(result.toolCorrectionAttempts, 1);
  assert.equal(result.toolValidationFailures, 1);
  assert.equal(result.unofferedCalls, undefined);
  assert.equal(result.usage.promptTokenCount, 50);
  assert.equal(result.usage.outputTokenCount, 12);
  assert.equal(result.finishCategory, 'tool_call');
  const continuation = posts[1].messages;
  assert.match(continuation.at(-2).content ?? '', /call_bad_upstream|Checking|function/);
  assert.match(JSON.stringify(continuation), /call_bad_upstream/);
  const toolResult = continuation.at(-1);
  assert.equal(toolResult.role, 'tool');
  assert.match(toolResult.content, /missing_required/);
  assert.doesNotMatch(toolResult.content, /SECRET|CommandLine2/);
  const chunks = response.writes.join('').split(/\r?\n/).filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)));
  const parts = chunks.flatMap(chunk => chunk.response.candidates?.[0]?.content?.parts || []);
  assert.equal(parts.some(part => part.functionCall?.id === 'call_bad_upstream'), false);
  assert.equal(parts.some(part => part.functionCall?.id === 'call_ok_upstream'), true);
  const usages = chunks.filter(chunk => chunk.response.usageMetadata).map(chunk => chunk.response.usageMetadata);
  assert.equal(usages.length, 1);
  assert.equal(usages[0].totalTokenCount, 37);
  assert.doesNotMatch(response.writes.join(''), /SECRET|call_bad_upstream/);
  const inventory = new Inventory();
  inventory.externalCall('/agy-lab-external/generate', result);
  assert.doesNotMatch(JSON.stringify(inventory.snapshot()), /SECRET|call_bad_upstream/);
  inventory.close();
});
