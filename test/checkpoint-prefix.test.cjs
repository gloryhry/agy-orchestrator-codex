'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { requestFor: responses } = require('../lab/responses.cjs');
const { requestFor: chat } = require('../lab/provider.cjs');
const { requestFor: anthropic } = require('../lab/anthropic.cjs');
const { requestFor: gemini } = require('../lab/gemini.cjs');

const gateway = { model: 'deepseek-v4.1-flash', wireApi: 'responses', baseUrl: 'https://opencode.ai/zen/go/v1' };
const options = { describeUnavailable: true, ignorePlainThoughts: true };
const warm = ['read_file', 'edit_file', 'enter_plan_mode'];
const current = ['exit_plan_mode', 'read_file'];

function turn(names, length, calling, rules = 'Summarize the work.') {
  return {
    sessionId: 'session',
    systemInstruction: { parts: [{ text: rules }] },
    tools: [{ functionDeclarations: names.map(name => ({ name })) }],
    toolConfig: { functionCallingConfig: calling },
    contents: Array.from({ length }, (_, i) => ({
      role: i % 2 ? 'model' : 'user', parts: [{ text: `Message ${i}` }],
    })),
  };
}

function checkpoint(stability, request, settings = options) {
  return stability.apply('executor', request, { ...settings, requestType: 'checkpoint' });
}

test('a checkpoint can add exit_plan_mode after the warm Responses prefix without changing later agent calls', () => {
  const stability = new PromptStability();
  const agent = turn(warm, 377, { mode: 'AUTO' }, 'Execute the plan.');
  const prepare = () => stability.apply('executor', agent, options);
  const send = prepared => responses(gateway, prepared.request, 'max', {
    session: 'session', historyUpdates: prepared.historyUpdates,
  });
  const before = send(prepare());
  const summary = turn(current, 382, { mode: 'AUTO' });
  const prepared = checkpoint(stability, summary);
  const after = send(prepared);
  assert.deepEqual(prepared.diagnostics, { contentsCount: 382, matchedPrefixCount: 377 });
  assert.deepEqual(after.input.slice(0, before.input.length), before.input);
  assert.deepEqual(after.tools.slice(0, before.tools.length), before.tools);
  assert.deepEqual(after.tools.map(t => t.name), [...warm, 'exit_plan_mode']);
  assert.equal(after.prompt_cache_key, before.prompt_cache_key);
  assert.match(after.input.at(-1).content, /Summarize the work/);
  assert.match(after.input.at(-1).content, /not available.*edit_file, enter_plan_mode/);
  assert.deepEqual([...prepared.offered], current);
  assert.deepEqual(send(checkpoint(stability, summary)), after);
  assert.deepEqual(send(prepare()), before);
});

test('official Responses limits a checkpoint to current tools even for a required mode switch', () => {
  const stability = new PromptStability();
  stability.apply('executor', turn(['enter_plan_mode'], 1));
  const prepared = checkpoint(stability, turn(['exit_plan_mode'], 2, { mode: 'ANY' }), {});
  const wire = responses({ model: 'gpt-test' }, prepared.request, 'low', prepared);
  assert.deepEqual(wire.tools.map(t => t.name), ['enter_plan_mode', 'exit_plan_mode']);
  assert.deepEqual(wire.tool_choice, {
    type: 'allowed_tools', mode: 'required', tools: [{ type: 'function', name: 'exit_plan_mode' }],
  });
});

test('required and allowlisted checkpoint requests never offer stale tools on compatible gateways', () => {
  const stability = new PromptStability();
  stability.apply('executor', turn(warm, 1), options);
  for (const calling of [{ mode: 'ANY' }, { mode: 'AUTO', allowedFunctionNames: ['exit_plan_mode'] }]) {
    const prepared = checkpoint(stability, turn(current, 2, calling));
    const cache = { historyUpdates: prepared.historyUpdates };
    const expected = calling.allowedFunctionNames || ['read_file', 'exit_plan_mode'];
    const { request } = prepared;
    assert.equal(prepared.diagnostics.matchedPrefixCount, 1);
    assert.deepEqual(responses(gateway, request, 'max', cache).tools.map(t => t.name), expected);
    assert.deepEqual(chat(gateway, request, 'max', cache).tools.map(t => t.function.name), expected);
    assert.deepEqual(anthropic({ model: 'claude-test' }, request, 'none', cache).tools.map(t => t.name), expected);
    const google = gemini({ model: 'gemini-test' }, request, undefined, cache);
    assert.deepEqual(google.tools[0].functionDeclarations.map(t => t.name), expected);
  }
  const disabled = checkpoint(stability, turn(current, 2, { mode: 'NONE' }));
  const wire = responses(gateway, disabled.request, 'max', { historyUpdates: disabled.historyUpdates });
  assert.equal(wire.tool_choice, 'none');
  assert.deepEqual(wire.tools.map(t => t.name), warm);
  assert.deepEqual([...disabled.offered], []);
});

test('a new checkpoint tool needs matching history and a related catalog on the same lane', () => {
  const stability = new PromptStability();
  stability.apply('executor', turn(['read_file'], 1), options);
  const request = turn(['read_file', 'summarize'], 2);
  const prepared = checkpoint(stability, request);
  assert.deepEqual(prepared.allowedTools, ['read_file', 'summarize']);
  assert.equal(prepared.diagnostics.matchedPrefixCount, 1);
  request.contents[0].parts[0].text = 'Another conversation';
  assert.equal(checkpoint(stability, request).request, request);
  const plan = turn(current, 2);
  assert.equal(checkpoint(stability, plan).request, plan);
});
