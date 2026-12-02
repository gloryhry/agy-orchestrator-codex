'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { requestFor } = require('../lab/responses.cjs');

const BASE = ['<identity>\nYou are AGY.', 'Follow the plan.', 'Mode: execute the steps.', 'Keep edits small.'];

function tool(name) {
  return { name, parameters: { type: 'OBJECT', properties: {} } };
}

function agyRequest(paragraphs, tools, extra = {}) {
  return {
    sessionId: 's1',
    systemInstruction: { parts: [{ text: paragraphs.join('\n\n') }] },
    tools: [{ functionDeclarations: tools.map(tool) }],
    contents: [{ role: 'user', parts: [{ text: 'Fix the bug.' }] }],
    ...extra,
  };
}

function temporaryFile(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stability-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'tools.json');
}

test('keeps the tool list and system prompt stable across a plan-mode switch', context => {
  const file = temporaryFile(context);
  const stability = new PromptStability(file);
  const execute = stability.apply('c1', agyRequest(BASE, ['read_file', 'enter_plan_mode']));
  const planParagraphs = [...BASE.slice(0, 2), 'Mode: write a plan first.', BASE[3]];
  const plan = stability.apply('c1', agyRequest(planParagraphs, ['read_file', 'exit_plan_mode']));
  const back = stability.apply('c1', agyRequest(BASE, ['read_file', 'enter_plan_mode']));

  const names = result => result.request.tools[0].functionDeclarations.map(declaration => declaration.name);
  assert.deepEqual(names(plan), ['read_file', 'enter_plan_mode', 'exit_plan_mode']);
  assert.deepEqual(names(back), names(plan));
  assert.deepEqual(plan.allowedTools, ['read_file', 'exit_plan_mode']);
  assert.deepEqual(plan.request.systemInstruction, execute.request.systemInstruction);
  const wire = result => requestFor({ model: 'gpt-test' }, result.request, 'low', result).input;
  assert.match(wire(plan).at(-1).content,
    /no longer apply:\n\nMode: execute the steps\.\n\nThey are replaced by:\n\nMode: write a plan first\./);
  assert.deepEqual(wire(back), wire(execute));
  assert.deepEqual(new PromptStability(file).stableTools('c1', []).map(declaration => declaration.name),
    ['read_file', 'enter_plan_mode', 'exit_plan_mode']);
});

test('starts a new base when the system prompt changes too much', () => {
  const stability = new PromptStability();
  stability.apply('c1', agyRequest(BASE, ['read_file']));
  const other = ['A different agent.', 'Other rules.', 'More rules.', 'Keep edits small.'];
  const result = stability.apply('c1', agyRequest(other, ['read_file']));
  assert.equal(result.systemUpdate, undefined);
  assert.match(result.request.systemInstruction.parts[0].text, /^A different agent\./);
});

test('keeps executor updates across auxiliary requests and discards them when the host replaces the history', () => {
  const stability = new PromptStability();
  const send = (instructions, tools, contents) => {
    const prepared = stability.apply('c1', agyRequest(instructions, tools, { contents }));
    return requestFor({ model: 'gpt-test' }, prepared.request, 'high', prepared).input;
  };
  const user = text => ({ role: 'user', parts: [{ text }] });
  const original = [user('Original task')];
  const planning = [...original, user('Review the next step')];
  const rule = ['Wait for approval on the original task.'];
  send(BASE, ['enter_plan_mode'], original);
  const previous = send(rule, ['exit_plan_mode'], planning);
  send(['Summarize the task.'], [], [user('Background request')]);
  const resumed = send(rule, ['exit_plan_mode'], [...planning, user('Continue')]);
  assert.deepEqual(resumed.slice(0, previous.length), previous);
  // Even an equal-length replacement with the same last message can belong to a new branch.
  const replacement = send(['Current instructions.'], ['exit_plan_mode'], [user('New task'), planning.at(-1)]);
  assert.match(replacement[0].content, /Current instructions/);
  assert.doesNotMatch(JSON.stringify(replacement), /original task|Mode: execute/i);
});

test('adopts repeated rule changes per connection and cancels a transient change on return', () => {
  const stability = new PromptStability();
  const changed = [...BASE.slice(0, -1), 'Always ask before editing.'];
  const send = (connection, paragraphs) => stability.apply(connection, agyRequest(paragraphs, ['read_file']));
  send('first', BASE);
  assert.ok(send('first', changed).systemUpdate);
  assert.equal(send('first', BASE).systemUpdate, undefined);
  assert.equal(send('second', changed).systemUpdate, undefined);
  assert.ok(send('first', changed).systemUpdate);
  const adopted = send('first', changed);
  assert.equal(adopted.systemUpdate, undefined);
  assert.equal(adopted.request.systemInstruction.parts[0].text, changed.join('\n\n'));
  assert.ok(send('first', BASE).systemUpdate);
  assert.equal(send('first', BASE).request.systemInstruction.parts[0].text, BASE.join('\n\n'));
});

test('limits callable tools with allowed_tools and appends the update last', () => {
  const stability = new PromptStability();
  stability.apply('c1', agyRequest(BASE, ['read_file', 'enter_plan_mode']));
  const stable = stability.apply('c1', agyRequest([...BASE.slice(0, 2), 'Mode: plan.', BASE[3]], ['read_file', 'exit_plan_mode'],
    { toolConfig: { functionCallingConfig: { mode: 'ANY' } } }));
  const payload = requestFor({ model: 'gpt-test' }, stable.request, 'low',
    { ...stable, key: 'k' });
  assert.deepEqual(payload.tools.map(item => item.name), ['read_file', 'enter_plan_mode', 'exit_plan_mode']);
  assert.deepEqual(payload.tool_choice, {
    type: 'allowed_tools', mode: 'required',
    tools: [{ type: 'function', name: 'read_file' }, { type: 'function', name: 'exit_plan_mode' }],
  });
  assert.equal(payload.input[0].role, 'system');
  assert.deepEqual(payload.input.at(-1).role, 'developer');
  assert.match(payload.input.at(-1).content, /Mode: plan\./);
  assert.equal(payload.prompt_cache_key, 'k');

  const none = requestFor({ model: 'gpt-test' }, { ...stable.request, toolConfig: undefined }, 'low', { allowedTools: [] });
  assert.equal(none.tool_choice, 'none');
  assert.equal(none.tools.length, 3);
});


test('initial unavailable tools stay in the same prefix from the first request', () => {
  const stability = new PromptStability();
  stability.stableTools('c1', ['read_file', 'plugin_tool'].map(tool));
  const options = { describeUnavailable: true };
  const first = stability.apply('c1', agyRequest(BASE, ['read_file']), options);
  const second = stability.apply('c1', agyRequest(BASE, ['read_file']), options);
  assert.deepEqual(first.request.systemInstruction, second.request.systemInstruction);
  assert.match(JSON.stringify(first.request.systemInstruction), /do not call them: plugin_tool/);
  assert.equal(first.systemUpdate, undefined);
  assert.equal(second.systemUpdate, undefined);
  assert.deepEqual([...second.offered], ['read_file']);
});

test('freezes live session tools against other sessions additions and schema changes', () => {
  const stability = new PromptStability();
  const first = stability.apply('c1', agyRequest(BASE, ['read_file']));
  const other = agyRequest(BASE, ['read_file', 'other_tool'], { sessionId: 's2' });
  other.tools[0].functionDeclarations[0].description = 'Changed in another workspace';
  stability.apply('c1', other);
  const again = stability.apply('c1', agyRequest(BASE, ['read_file']));
  assert.deepEqual(again.request.tools, first.request.tools);
  const fresh = stability.apply('c1', agyRequest(BASE, ['read_file'], { sessionId: 's3' }));
  assert.deepEqual(fresh.request.tools[0].functionDeclarations.map(item => item.name), ['read_file', 'other_tool']);
  const local = stability.apply('c1', agyRequest(BASE, ['read_file', 'local_tool']));
  assert.deepEqual(local.request.tools[0].functionDeclarations.map(item => item.name), ['read_file', 'local_tool']);
  assert.deepEqual(first.request.tools[0].functionDeclarations.map(item => item.name), ['read_file']);
});

test('describes separate paragraph edits without treating their unchanged span as changed', () => {
  const stability = new PromptStability();
  const base = Array.from({ length: 12 }, (_, index) => `Paragraph ${index}.`);
  const current = [...base];
  current[0] = 'Updated first paragraph.';
  current[11] = 'Updated last paragraph.';
  const first = stability.apply('c1', agyRequest(base, ['read_file']));
  const changed = stability.apply('c1', agyRequest(current, ['read_file']));
  assert.deepEqual(changed.request.systemInstruction, first.request.systemInstruction);
  assert.match(changed.systemUpdate, /Updated first paragraph/);
  assert.match(changed.systemUpdate, /Updated last paragraph/);
  assert.doesNotMatch(changed.systemUpdate, /Paragraph 5/);
});

test('defers repeated plan and availability changes for long histories and restores the base', () => {
  const stability = new PromptStability();
  stability.stableTools('c1', ['read_file', 'enter_plan_mode', 'exit_plan_mode'].map(tool));
  const contents = [{ role: 'user', parts: [{ text: 'x'.repeat(100000) }] }];
  const send = (paragraphs, names) => stability.apply('c1', agyRequest(paragraphs, names, { contents }),
    { describeUnavailable: true });
  const initial = send(BASE, ['read_file', 'enter_plan_mode']);
  const changed = [...BASE.slice(0, 2), 'Mode: plan first.', BASE[3]];
  for (let step = 0; step < 4; step++) {
    const result = send(changed, ['read_file', 'exit_plan_mode']);
    assert.deepEqual(result.request.systemInstruction, initial.request.systemInstruction);
    assert.deepEqual(result.request.tools, initial.request.tools);
    assert.equal(result.historyUpdates.length, 1);
    assert.match(result.historyUpdates[0].text, /Mode: plan first/);
    assert.match(result.historyUpdates[0].text, /Tool availability update/);
  }
  const restored = send(BASE, ['read_file', 'enter_plan_mode']);
  assert.deepEqual(restored.request.systemInstruction, initial.request.systemInstruction);
  assert.equal(restored.systemUpdate, undefined);
  assert.deepEqual(restored.historyUpdates, []);
});

test('adopts a lasting long-history rule after the bounded cost threshold', () => {
  const stability = new PromptStability();
  const contents = [{ role: 'user', parts: [{ text: 'x'.repeat(100000) }] }];
  const send = paragraphs => stability.apply('c1', agyRequest(paragraphs, ['read_file'], { contents }));
  const first = send(BASE);
  const changed = [...BASE.slice(0, -1), 'Lasting rule change.'];
  for (let step = 1; step < 20; step++) {
    const result = send(changed);
    assert.deepEqual(result.request.systemInstruction, first.request.systemInstruction);
    assert.ok(result.systemUpdate);
  }
  const adopted = send(changed);
  assert.equal(adopted.systemUpdate, undefined);
  assert.equal(adopted.request.systemInstruction.parts[0].text, changed.join('\n\n'));
});

test('tool-less turns retain the baseline note and still stabilize system instructions', () => {
  const stability = new PromptStability();
  stability.stableTools('c1', ['read_file', 'plugin_tool'].map(tool));
  const options = { describeUnavailable: true, keepToolsWhenEmpty: false };
  const first = stability.apply('c1', agyRequest(BASE, ['read_file']), options);
  const changed = [...BASE.slice(0, -1), 'Updated host rule.'];
  const next = stability.apply('c1', agyRequest(changed, [], { tools: undefined }), options);
  assert.deepEqual(next.request.systemInstruction, first.request.systemInstruction);
  assert.equal(next.request.tools, undefined);
  assert.match(next.systemUpdate, /Updated host rule/);
  assert.equal(next.allowedTools, undefined);
});

test('persists baselines, pending changes and tool snapshots without user contents', context => {
  const file = temporaryFile(context);
  const sessionsFile = path.join(path.dirname(file), 'sessions.json');
  const create = () => new PromptStability(file, undefined, { sessionsFile });
  let stability = create();
  stability.stableTools('c1', ['read_file', 'plugin_tool'].map(tool));
  const options = { describeUnavailable: true };
  const contents = [{ role: 'user', parts: [{ text: 'private-user-marker' + 'x'.repeat(100000) },
    { functionResponse: { name: 'read_file', response: 'private-tool-output' } }] }];
  const first = stability.apply('c1', agyRequest(BASE, ['read_file'], { contents }), options);
  const changed = [...BASE.slice(0, -1), 'Updated host rule.'];
  const pending = stability.apply('c1', agyRequest(changed, ['read_file'], { contents }), options);
  stability = create();
  const resumed = stability.apply('c1', agyRequest(changed, ['read_file'], { contents }), options);
  assert.deepEqual(resumed.request.systemInstruction, first.request.systemInstruction);
  assert.deepEqual(resumed.request.tools, first.request.tools);
  assert.equal(resumed.systemUpdate, pending.systemUpdate);
  const saved = fs.readFileSync(sessionsFile, 'utf8');
  assert.doesNotMatch(saved, /private-user-marker|private-tool-output|"contents"/);
  assert.equal(JSON.parse(saved)[0][1].pendingCount, 2);
  if (process.platform !== 'win32') assert.equal(fs.statSync(sessionsFile).mode & 0o077, 0);
});

test('shared prompt state merges independent sessions under the CLI lock', async context => {
  const { withCliLock } = require('../lab/cli-lock.cjs');
  const file = temporaryFile(context);
  const sessionsFile = path.join(path.dirname(file), 'sessions.json');
  const first = new PromptStability(file, withCliLock, { sessionsFile });
  const second = new PromptStability(file, withCliLock, { sessionsFile });
  const initial = await first.apply('c1', agyRequest(BASE, ['first_tool']));
  await Promise.all([
    first.apply('c1', agyRequest(BASE, ['first_tool'])),
    second.apply('c1', agyRequest(BASE, ['second_tool'], { sessionId: 's2' })),
  ]);
  const resumed = await second.apply('c1', agyRequest(BASE, ['first_tool']));
  assert.deepEqual(resumed.request.tools, initial.request.tools);
  const saved = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
  assert.deepEqual(saved.map(([key]) => JSON.parse(key)[1]).sort(), ['s1', 's2']);
});

test('expires stale persisted prompt sessions and bounds restored session count', context => {
  const file = temporaryFile(context);
  const sessionsFile = path.join(path.dirname(file), 'sessions.json');
  const now = Date.now();
  const rows = Array.from({ length: 502 }, (_, i) => [JSON.stringify(['c1', String(i)]), { updatedAt: now }]);
  rows.push(['stale', { updatedAt: now - 8 * 24 * 60 * 60 * 1000 }]);
  fs.writeFileSync(sessionsFile, JSON.stringify(rows));
  const stability = new PromptStability(file, undefined, { sessionsFile });
  assert.equal(stability.sessions.size, 500);
  assert.equal(stability.sessions.has('stale'), false);
  assert.equal(stability.sessions.has(JSON.stringify(['c1', '0'])), false);
});
