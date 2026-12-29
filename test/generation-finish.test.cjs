'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWireCacheObserver, wireBody } = require('../lab/wire-cache-observer.cjs');
const { readCompletions } = require('../lab/provider.cjs');
const { readResponses } = require('../lab/responses-output.cjs');
const { readAnthropic } = require('../lab/anthropic-output.cjs');
const { readGemini } = require('../lab/gemini-output.cjs');
const { createAttemptFinish } = require('../lab/generation-finish.cjs');
const { Inventory } = require('../lab/cloud-inventory.cjs');

function sse(events) {
  return new Response(events.map(event => typeof event === 'string' ? event : `data: ${JSON.stringify(event)}\n\n`).join('') +
    'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

function wireFor(payload) {
  const observe = createWireCacheObserver();
  const result = { generations: 1, postAttempts: 1 };
  const wire = observe(result, 'scope');
  wireBody(payload, {}, wire);
  wire.post();
  return { wire, result };
}

async function runParser(payload, run, { allowError = false } = {}) {
  const { wire, result } = wireFor(payload);
  const chunks = [];
  const options = {
    apiKey: 'private-key', fallbackModel: 'fixture', signal: new AbortController().signal,
    providerIdle: { progress() {}, remaining: () => 10_000 }, onPhase() {},
    onUsage: counts => wire.usage(counts), wire,
  };
  let error;
  try {
    await run(async chunk => { chunks.push(chunk); wire.chunk(chunk); }, options);
  } catch (caught) {
    error = caught;
  }
  wire.finish();
  if (error && !allowError) throw error;
  return { wire: result.wire[0], chunks, error, result };
}

test('classifier separates exhausted reasoning, truncated output/tools, empty stops and contexts', () => {
  const finish = createAttemptFinish();
  finish.terminal('max_output_tokens');
  finish.observeChunk({ candidates: [{ content: { parts: [{ text: 'thinking', thought: true }] } }] });
  assert.deepEqual(finish.finish(), {
    finishCategory: 'reasoning_exhausted', visibleOutput: false, reasoningOutput: true,
    recoveryApplied: false, recoveryReason: 'no_continuation_signal',
  });
  const missing = createAttemptFinish();
  missing.terminal('max_output_tokens');
  missing.observeUsage({ outputTokenCount: 100, thoughtsTokenCount: 0 });
  assert.equal(missing.finish().finishCategory, 'unknown_incomplete');
  const late = createAttemptFinish();
  late.observeChunk({ candidates: [{ finishReason: 'MAX_TOKENS' }] });
  late.observeUsage({ outputTokenCount: 100, thoughtsTokenCount: 100 });
  assert.equal(late.finish().finishCategory, 'reasoning_exhausted');
  const tool = createAttemptFinish();
  tool.terminal('max_output_tokens', { toolStarted: true, visibleOutput: true });
  assert.equal(tool.finish().finishCategory, 'tool_truncated');
  const context = createAttemptFinish();
  context.terminal('context_exhausted', { visibleOutput: true });
  assert.equal(context.finish().finishCategory, 'context_exhausted');
  const safety = createAttemptFinish();
  safety.terminal('content_filter');
  assert.equal(safety.finish().finishCategory, 'safety');
  const cancelled = createAttemptFinish();
  assert.deepEqual(cancelled.finish(), {});
});

test('Chat Completions keeps late reasoning usage, late finish evidence and truncated tool calls separate', async () => {
  let run = await runParser({ messages: [], max_tokens: 4096 }, (emit, options) => readCompletions(sse([
    { choices: [{ delta: { reasoning_content: 'thinking' } }] },
    { choices: [{ delta: {}, finish_reason: 'length' }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 100, completion_tokens_details: { reasoning_tokens: 100 } } },
  ]), emit, options));
  assert.equal(run.wire.maxOutputTokens, 4096);
  assert.equal(run.wire.finishCategory, 'reasoning_exhausted');
  assert.equal(run.wire.recoveryApplied, false);
  assert.equal(run.wire.recoveryReason, 'no_continuation_signal');
  assert.equal(run.chunks.some(chunk => chunk.candidates?.[0]?.finishReason === 'MAX_TOKENS'), true);
  assert.equal(run.result.postAttempts, 1);

  run = await runParser({ messages: [] }, (emit, options) => readCompletions(sse([
    { choices: [{ delta: {}, finish_reason: 'length' }] },
    { choices: [], usage: { completion_tokens: 100, completion_tokens_details: { reasoning_tokens: 100 } } },
  ]), emit, options));
  assert.equal(run.wire.finishCategory, 'reasoning_exhausted', 'reasoning usage counts even without thought deltas');

  run = await runParser({ messages: [] }, (emit, options) => readCompletions(sse([
    { choices: [{ delta: { content: 'answer' }, finish_reason: 'length' }] },
  ]), emit, options));
  assert.equal(run.wire.finishCategory, 'output_truncated');
  assert.equal(run.wire.visibleOutput, true);

  run = await runParser({ messages: [] }, (emit, options) => readCompletions(sse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_partial', function: { name: 'read_file', arguments: '{"path":' } }] },
      finish_reason: 'length' }] },
  ]), emit, options));
  assert.equal(run.wire.finishCategory, 'tool_truncated');
  assert.equal(run.chunks.some(chunk => chunk.candidates?.[0]?.content?.parts?.some(part => part.functionCall)), false);

  run = await runParser({ messages: [] }, (emit, options) => readCompletions(sse([
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { completion_tokens: 0 } },
  ]), emit, options), { allowError: true });
  assert.equal(run.error?.code, 'MODEL_OUTPUT_EMPTY');
  assert.equal(run.wire.finishCategory, 'empty_output');
  assert.equal(run.chunks.some(chunk => chunk.usageMetadata), false);

  run = await runParser({ messages: [] }, (emit, options) => readCompletions(sse([
    { choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] },
  ]), emit, options));
  assert.equal(run.wire.finishCategory, 'completed');

  run = await runParser({ messages: [] }, (emit, options) => readCompletions(sse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_ok', function: { name: 'read_file', arguments: '{}' } }] },
      finish_reason: 'tool_calls' }] },
  ]), emit, options));
  assert.equal(run.wire.finishCategory, 'tool_call');

  run = await runParser({ messages: [] }, (emit, options) => readCompletions(sse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_bad', function: { name: 'read_file', arguments: '{bad' } }] },
      finish_reason: 'tool_calls' }] },
  ]), emit, options), { allowError: true });
  assert.equal(run.error?.code, 'MODEL_INVALID_TOOL_ARGUMENTS');
  assert.equal(run.wire.finishCategory, undefined, 'parse errors do not become successful tool finish');
});

test('Responses terminal snapshots keep reasoning, text, partial tools and unknown incompletes distinct', async () => {
  const options = { openai: false, formatError: (body, status) => new Error(`HTTP ${status}`) };
  let run = await runParser({ input: [], max_output_tokens: 4096 }, (emit, opts) => readResponses(sse([
    { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'think' },
    { type: 'response.incomplete', response: {
      status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [],
      usage: { output_tokens: 100, output_tokens_details: { reasoning_tokens: 100 } },
    } },
  ]), emit, { ...options, ...opts }));
  assert.equal(run.wire.maxOutputTokens, 4096);
  assert.equal(run.wire.finishCategory, 'reasoning_exhausted');
  assert.equal(run.chunks.some(chunk => chunk.candidates?.[0]?.finishReason === 'MAX_TOKENS'), true);

  run = await runParser({ input: [] }, (emit, opts) => readResponses(sse([
    { type: 'response.incomplete', response: {
      status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'partial' }] }],
    } },
  ]), emit, { ...options, ...opts }));
  assert.equal(run.wire.finishCategory, 'output_truncated');

  run = await runParser({ input: [] }, (emit, opts) => readResponses(sse([
    { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', name: 'read_file' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"path":' },
    { type: 'response.incomplete', response: {
      status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [],
    } },
  ]), emit, { ...options, ...opts }));
  assert.equal(run.wire.finishCategory, 'tool_truncated');

  run = await runParser({ input: [] }, (emit, opts) => readResponses(sse([
    { type: 'response.incomplete', response: {
      status: 'incomplete', incomplete_details: { reason: 'private-unknown' }, output: [],
    } },
  ]), emit, { ...options, ...opts }), { allowError: true });
  assert.match(run.error?.message ?? '', /did not complete: incomplete/);
  assert.equal(run.wire.finishCategory, 'unknown_incomplete');

  run = await runParser({ input: [] }, (emit, opts) => readResponses(sse([
    { type: 'response.incomplete', response: {
      status: 'incomplete', incomplete_details: { reason: 'model_context_window_exceeded' }, output: [],
    } },
  ]), emit, { ...options, ...opts }), { allowError: true });
  assert.match(run.error?.message ?? '', /did not complete: incomplete/);
  assert.equal(run.wire.finishCategory, 'context_exhausted');

  run = await runParser({ input: [] }, (emit, opts) => readResponses(sse([
    { type: 'response.completed', response: {
      status: 'completed', output: [{ type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{}' }],
    } },
  ]), emit, { ...options, ...opts }));
  assert.equal(run.wire.finishCategory, 'tool_call');

  run = await runParser({ input: [] }, (emit, opts) => readResponses(sse([
    { type: 'response.completed', response: { status: 'completed', output: [] } },
  ]), emit, { ...options, ...opts }), { allowError: true });
  assert.equal(run.error?.code, 'MODEL_OUTPUT_EMPTY');
  assert.equal(run.wire.finishCategory, 'empty_output');

  run = await runParser({ input: [] }, (emit, opts) => readResponses(sse([
    { type: 'response.completed', response: {
      status: 'completed',
      output: [{ type: 'function_call', call_id: 'call_bad', name: 'read_file', arguments: '{bad' }],
    } },
  ]), emit, { ...options, ...opts }), { allowError: true });
  assert.equal(run.error?.code, 'MODEL_INVALID_TOOL_ARGUMENTS');
  assert.equal(run.wire.finishCategory, undefined);
});

test('Anthropic distinguishes context windows, max tokens, redacted thinking and streamed output', async () => {
  let run = await runParser({ messages: [], max_tokens: 4096 }, (emit, options) => readAnthropic(sse([
    { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private-thought' } },
    { type: 'message_delta', delta: { stop_reason: 'model_context_window_exceeded' }, usage: { output_tokens: 100 } },
    { type: 'message_stop' },
  ]), emit, options));
  assert.equal(run.wire.maxOutputTokens, 4096);
  assert.equal(run.wire.finishCategory, 'context_exhausted');
  assert.equal(run.chunks.some(chunk => chunk.candidates?.[0]?.finishReason === 'MAX_TOKENS'), true);

  run = await runParser({ messages: [] }, (emit, options) => readAnthropic(sse([
    { type: 'message_start', message: { id: 'msg_2', usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'opaque' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 100 } },
    { type: 'message_stop' },
  ]), emit, options));
  assert.equal(run.wire.finishCategory, 'reasoning_exhausted');

  run = await runParser({ messages: [] }, (emit, options) => readAnthropic(sse([
    { type: 'message_start', message: { id: 'msg_3', usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_partial', name: 'read_file' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 100 } },
    { type: 'message_stop' },
  ]), emit, options));
  assert.equal(run.wire.finishCategory, 'tool_truncated');
  assert.equal(run.chunks.some(chunk => chunk.candidates?.[0]?.content?.parts?.some(part => part.functionCall)), false);

  run = await runParser({ messages: [] }, (emit, options) => readAnthropic(sse([
    { type: 'message_start', message: { id: 'msg_4', usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ]), emit, options));
  assert.equal(run.wire.finishCategory, 'safety');
});

test('Gemini MAX_TOKENS separates reasoning, visible text and pending tool calls', async () => {
  let run = await runParser({ contents: [], generationConfig: { maxOutputTokens: 4096 } }, (emit, options) =>
    readGemini(sse([
      { candidates: [{ content: { role: 'model', parts: [{ text: 'private-thought', thought: true }] }, finishReason: 'MAX_TOKENS' }] },
    ]), emit, options));
  assert.equal(run.wire.maxOutputTokens, 4096);
  assert.equal(run.wire.finishCategory, 'reasoning_exhausted');

  run = await runParser({ contents: [] }, (emit, options) => readGemini(sse([
    { candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] }, finishReason: 'MAX_TOKENS' }] },
  ]), emit, options));
  assert.equal(run.wire.finishCategory, 'output_truncated');

  run = await runParser({ contents: [] }, (emit, options) => readGemini(sse([
    { candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'gem_1', name: 'read_file', args: {} } }] },
      finishReason: 'MAX_TOKENS' }] },
  ]), emit, options));
  assert.equal(run.wire.finishCategory, 'tool_truncated');
  assert.equal(run.chunks.some(chunk => chunk.candidates?.[0]?.content?.parts?.some(part => part.functionCall)), false);

  run = await runParser({ contents: [] }, (emit, options) => readGemini(sse([
    { promptFeedback: { blockReason: 'SAFETY' } },
  ]), emit, options));
  assert.equal(run.wire.finishCategory, 'safety');

  run = await runParser({ contents: [] }, (emit, options) => readGemini(sse([
    { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] },
  ]), emit, options));
  assert.equal(run.wire.finishCategory, 'completed');

  run = await runParser({ contents: [] }, (emit, options) => readGemini(sse([
    { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] },
  ]), emit, options), { allowError: true });
  assert.equal(run.error?.code, 'MODEL_OUTPUT_EMPTY');
  assert.equal(run.wire.finishCategory, 'empty_output');
});

test('wire observer resets finish diagnostics between posts and keeps budgets private', () => {
  const observe = createWireCacheObserver();
  const result = { generations: 1, postAttempts: 1 };
  const wire = observe(result, 'scope');
  wireBody({ input: [], max_output_tokens: 4096, thinking: { type: 'enabled', budget_tokens: 3072 } }, {}, wire);
  wire.post();
  wire.terminal('max_output_tokens', { reasoning: true });
  wire.usage({ outputTokenCount: 100, thoughtsTokenCount: 100 });
  wire.chunk({ candidates: [{ finishReason: 'MAX_TOKENS' }] });
  wire.finish();
  assert.equal(result.wire[0].finishCategory, 'reasoning_exhausted');
  assert.equal(result.wire[0].thinkingBudget, 3072);
  assert.equal(result.wire[0].recoveryApplied, false);

  result.postAttempts = 2;
  wireBody({ input: [], generationConfig: { maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 0 } } }, {}, wire);
  wire.post();
  wire.terminal('stop', { visibleOutput: true });
  wire.chunk({ candidates: [{ content: { parts: [{ text: 'private-answer' }] }, finishReason: 'STOP' }] });
  wire.finish();
  assert.equal(result.wire[1].maxOutputTokens, 2048);
  assert.equal(result.wire[1].thinkingBudget, 0);
  assert.equal(result.wire[1].finishCategory, 'completed');
  assert.equal(result.wire[1].recoveryApplied, undefined);
  assert.doesNotMatch(JSON.stringify(result), /private-answer|private-key/);
});

test('diagnostics retain bounded finish fields across restarts without provider text or arguments', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-finish-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const endpoint = '/agy-lab-external/v1internal:streamGenerateContent';
  const shape = { system: 'private-system', tools: 'private-tools', toolList: [] };
  for (const count of [1, 2]) {
    const inventory = new Inventory(path.join(directory, 'inventory.json'));
    inventory.externalCall(endpoint, {
      subscription: true, shape, model: 'fixture', hostOutputLimit: 4096, providerOutputLimit: 8192,
      effectiveOutputLimit: 4096, thinkingBudget: 3072, finishCategory: count === 1 ? 'reasoning_exhausted' : 'output_truncated',
      visibleOutput: count === 2, reasoningOutput: true, recoveryApplied: false, recoveryReason: 'no_continuation_signal',
      toolValidationFailures: 0, toolCorrectionAttempts: 0, postAttempts: 1, generations: 1,
    });
    inventory.externalCall(endpoint, {
      subscription: true, shape, model: 'fixture', finishCategory: 'private-answer',
      recoveryReason: 'private-reason', toolValidationFailures: 'private-count', visibleOutput: 'private-bool',
    });
    inventory.close();
  }
  const folder = path.join(directory, 'subscription-usage');
  const rows = fs.readdirSync(folder).filter(file => file.endsWith('.jsonl'))
    .flatMap(file => fs.readFileSync(path.join(folder, file), 'utf8').trim().split('\n').map(JSON.parse));
  assert.equal(rows.length, 4);
  assert.doesNotMatch(JSON.stringify(rows), /private-/);
  assert.equal(rows.filter(row => row.finishCategory === 'reasoning_exhausted')[0].recoveryReason, 'no_continuation_signal');
  assert.equal(rows.filter(row => row.visibleOutput === true)[0].finishCategory, 'output_truncated');
  assert.equal(rows.filter(row => row.recoveryApplied === false)[0].reasoningOutput, true);
  assert.equal(rows.some(row => row.finishCategory === 'private-answer' || row.recoveryReason === 'private-reason'), false);
});
