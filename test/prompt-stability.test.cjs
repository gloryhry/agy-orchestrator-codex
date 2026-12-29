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

test('keeps the tool list and system prompt stable across a plan-mode switch', () => {
  const stability = new PromptStability();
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
});

test('starts a new base when the system prompt changes too much', () => {
  const stability = new PromptStability();
  stability.apply('c1', agyRequest(BASE, ['read_file']));
  const other = ['A different agent.', 'Other rules.', 'More rules.', 'Keep edits small.'];
  const result = stability.apply('c1', agyRequest(other, ['read_file']));
  assert.deepEqual(result.historyUpdates, []);
  assert.match(result.request.systemInstruction.parts[0].text, /^A different agent\./);
});

test('compares same-boundary retries to the last committed instructions', () => {
  const stability = new PromptStability();
  const first = [agyRequest(BASE, ['read_file']).contents[0]];
  const next = [...first, { role: 'model', parts: [{ text: 'Done.' }] },
    { role: 'user', parts: [{ text: 'Continue.' }] }];
  const send = (paragraphs, contents) => stability.apply('c1', agyRequest(paragraphs, ['read_file'], { contents }));
  const editA = [...BASE.slice(0, 1), 'Follow a different plan.', ...BASE.slice(2)];
  const editB = [...BASE.slice(0, 3), 'Ask before editing.'];
  const large = ['Different agent.', 'Other rules.', ...BASE.slice(2)];

  send(BASE, first);
  const originalEdit = send(editA, next);
  assert.equal(originalEdit.historyUpdates.length, 1);
  const replacement = send(editB, next);
  assert.equal(replacement.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.equal(replacement.historyUpdates.length, 1);
  assert.match(replacement.historyUpdates[0].text, /Ask before editing\./);
  assert.doesNotMatch(replacement.historyUpdates[0].text, /Follow a different plan\./);

  const reset = send(large, next);
  assert.equal(reset.request.systemInstruction.parts[0].text, large.join('\n\n'));
  assert.deepEqual(reset.historyUpdates, []);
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

test('keeps the opening system prompt pinned across repeated rule changes and cancels transient boundary edits', () => {
  const stability = new PromptStability();
  const changed = [...BASE.slice(0, -1), 'Always ask before editing.'];
  const wire = (connection, paragraphs, extra = {}) => {
    const result = stability.apply(connection, agyRequest(paragraphs, ['read_file'], extra));
    return { result, input: requestFor({ model: 'gpt-test' }, result.request, 'low', result).input };
  };

  // At the same history boundary, a transient change is cancelled if the prompt reverts.
  const first = wire('first', BASE);
  assert.equal(first.result.historyUpdates.length, 0);
  const edited = wire('first', changed);
  assert.equal(edited.result.historyUpdates.length, 1);
  assert.equal(wire('first', BASE).result.historyUpdates.length, 0);
  assert.equal(wire('second', changed).result.historyUpdates.length, 0);

  // Across a growing conversation, repeated changed rules stay checkpointed without wiping the opening prefix.
  const turn1 = [agyRequest(BASE, ['read_file']).contents[0]];
  const turn2 = [...turn1, { role: 'model', parts: [{ text: 'ok 1' }] }, { role: 'user', parts: [{ text: 'next 2' }] }];
  const turn3 = [...turn2, { role: 'model', parts: [{ text: 'ok 2' }] }, { role: 'user', parts: [{ text: 'next 3' }] }];
  const turn4 = [...turn3, { role: 'model', parts: [{ text: 'ok 3' }] }, { role: 'user', parts: [{ text: 'next 4' }] }];

  const step1 = wire('growing', BASE, { contents: turn1 });
  const step2 = wire('growing', changed, { contents: turn2 });
  const step3 = wire('growing', changed, { contents: turn3 });
  const step4 = wire('growing', BASE, { contents: turn4 });

  assert.equal(step2.result.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.equal(step3.result.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.deepEqual(step3.input.slice(0, step2.input.length), step2.input);
  assert.equal(step4.result.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.deepEqual(step4.input.slice(0, step3.input.length), step3.input);
  assert.match(step4.input.at(-1).content, /Keep edits small\./);

  // A new session or compacted history starts cleanly with the latest instructions.
  const compacted = wire('growing', changed, { contents: [{ role: 'user', parts: [{ text: 'Compacted summary.' }] }] });
  assert.equal(compacted.result.historyUpdates.length, 0);
  assert.equal(compacted.result.request.systemInstruction.parts[0].text, changed.join('\n\n'));
});

test('keeps non-plan tool session updates intact across tool-less auxiliary calls on the same session ID', () => {
  const stability = new PromptStability();
  const changed = [...BASE.slice(0, -1), 'Always ask before editing.'];
  const send = (paragraphs, tools, contents) => {
    const result = stability.apply('c1', agyRequest(paragraphs, tools, { contents }));
    return requestFor({ model: 'gpt-6.2-sol' }, result.request, 'high', result).input;
  };
  const turn1 = [{ role: 'user', parts: [{ text: 'Inspect files.' }] }];
  const turn2 = [...turn1, { role: 'model', parts: [{ text: 'Read them.' }] }, { role: 'user', parts: [{ text: 'Continue.' }] }];
  const turn3 = [...turn2, { role: 'model', parts: [{ text: 'Done.' }] }, { role: 'user', parts: [{ text: 'Verify.' }] }];

  send(BASE, ['read_file'], turn1);
  const beforeAux = send(changed, ['read_file'], turn2);
  // Tool-less auxiliary call shares sessionId 's1' (e.g. title/summary on official OpenAI Responses).
  const aux = send(['Summarize the conversation.'], [], [{ role: 'user', parts: [{ text: 'Background request.' }] }]);
  assert.match(aux[0].content, /Summarize the conversation\./);
  const afterAux = send(changed, ['read_file'], turn3);

  assert.equal(afterAux[0].content, BASE.join('\n\n'));
  assert.deepEqual(afterAux.slice(0, beforeAux.length), beforeAux);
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

test('initial unavailable tools stay at a stable history checkpoint from the first request', () => {
  const stability = new PromptStability();
  stability.stableTools('c1', ['read_file', 'plugin_tool'].map(tool));
  const options = { describeUnavailable: true, isolateTools: false };
  const first = stability.apply('c1', agyRequest(BASE, ['read_file']), options);
  const second = stability.apply('c1', agyRequest(BASE, ['read_file']), options);
  assert.deepEqual(first.request.systemInstruction, second.request.systemInstruction);
  assert.deepEqual(first.historyUpdates, second.historyUpdates);
  assert.match(first.request.systemInstruction.parts.at(-1).text, /do not call them: plugin_tool/);
  assert.deepEqual(first.historyUpdates, []);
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
  assert.deepEqual(fresh.request.tools[0].functionDeclarations.map(item => item.name), ['read_file']);
  const local = stability.apply('c1', agyRequest(BASE, ['read_file', 'local_tool']));
  assert.deepEqual(local.request.tools[0].functionDeclarations.map(item => item.name), ['read_file', 'local_tool']);
  assert.deepEqual(first.request.tools[0].functionDeclarations.map(item => item.name), ['read_file']);
});

test('switching to session isolation retires notices derived from a persisted shared catalog', context => {
  const file = temporaryFile(context);
  const sessionsFile = path.join(path.dirname(file), 'sessions.json');
  const legacy = new PromptStability(file, undefined, { sessionsFile });
  legacy.stableTools('c1', ['read_file', 'old_workspace_tool'].map(tool));
  const options = { describeUnavailable: true };
  const prior = legacy.apply('c1', agyRequest(BASE, ['read_file']), { ...options, isolateTools: false });
  assert.match(JSON.stringify(prior.request.systemInstruction), /old_workspace_tool/);
  const restarted = new PromptStability(file, undefined, { sessionsFile });
  const next = restarted.apply('c1', agyRequest(BASE, ['read_file']), options);
  assert.deepEqual(next.request.tools[0].functionDeclarations.map(item => item.name), ['read_file']);
  assert.doesNotMatch(JSON.stringify(next), /old_workspace_tool/);
  assert.deepEqual(next.historyUpdates, []);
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
  assert.match(changed.historyUpdates[0].text, /Updated first paragraph/);
  assert.match(changed.historyUpdates[0].text, /Updated last paragraph/);
  assert.doesNotMatch(changed.historyUpdates[0].text, /Paragraph 5/);
});

test('checkpoints repeated plan and availability changes for long histories and restores the base', () => {
  const stability = new PromptStability();
  stability.stableTools('c1', ['read_file', 'enter_plan_mode', 'exit_plan_mode'].map(tool));
  const contents = [{ role: 'user', parts: [{ text: 'x'.repeat(100000) }] }];
  const send = (paragraphs, names) => stability.apply('c1', agyRequest(paragraphs, names, { contents }),
    { describeUnavailable: true, isolateTools: false });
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
  assert.deepEqual(restored.historyUpdates, initial.historyUpdates);
});

test('keeps lasting long-history edits checkpointed beyond the old adoption threshold', () => {
  const stability = new PromptStability();
  const contents = [{ role: 'user', parts: [{ text: 'x'.repeat(100000) }] }];
  const send = paragraphs => stability.apply('c1', agyRequest(paragraphs, ['read_file'], { contents }));
  const first = send(BASE);
  const changed = [...BASE.slice(0, -1), 'Lasting rule change.'];
  const updated = send(changed);
  for (let step = 0; step < 25; step++) {
    const result = send(changed);
    assert.deepEqual(result.request.systemInstruction, first.request.systemInstruction);
    assert.deepEqual(result.historyUpdates, updated.historyUpdates);
    assert.equal(result.historyUpdates.length, 1);
    assert.match(result.historyUpdates[0].text, /Lasting rule change/);
    assert.equal(Object.hasOwn(result, 'systemUpdate'), false);
  }
});

test('tool-less turns use their own baseline without inherited tools or availability notices', () => {
  const stability = new PromptStability();
  stability.stableTools('c1', ['read_file', 'plugin_tool'].map(tool));
  const options = { describeUnavailable: true, keepToolsWhenEmpty: false };
  const first = stability.apply('c1', agyRequest(BASE, ['read_file']), options);
  const plain = stability.apply('c1', agyRequest(BASE, [], { tools: undefined }), options);
  const changed = [...BASE.slice(0, -1), 'Updated host rule.'];
  const next = stability.apply('c1', agyRequest(changed, [], { tools: undefined }), options);
  assert.deepEqual(next.request.systemInstruction, plain.request.systemInstruction);
  assert.equal(next.request.tools, undefined);
  assert.equal(next.preserveTools, false);
  assert.match(next.historyUpdates[0].text, /Updated host rule/);
  assert.doesNotMatch(JSON.stringify(next), /plugin_tool|Tool availability/);
  assert.equal(next.allowedTools, undefined);
  assert.deepEqual(stability.apply('c1', agyRequest(BASE, ['read_file']), options).historyUpdates, first.historyUpdates);
  const official = stability.apply('c1', agyRequest(changed, []), { keepToolsWhenEmpty: true });
  assert.equal(official.request.tools, undefined);
  assert.deepEqual(official.allowedTools, []);
});

test('persists checkpoint updates and tool snapshots without user contents', context => {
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
  assert.deepEqual(resumed.historyUpdates, pending.historyUpdates);
  const saved = fs.readFileSync(sessionsFile, 'utf8');
  assert.doesNotMatch(saved, /private-user-marker|private-tool-output|"contents"|"pending"|pendingCount/);
  assert.equal(JSON.parse(saved)[0][1].history.updates.length, 1);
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
  const rows = Array.from({ length: 502 }, (_, i) => [JSON.stringify(['c1', String(i), 'tools']), { updatedAt: now }]);
  rows.push(['stale', { updatedAt: now - 8 * 24 * 60 * 60 * 1000 }]);
  fs.writeFileSync(sessionsFile, JSON.stringify(rows));
  const stability = new PromptStability(file, undefined, { sessionsFile });
  assert.equal(stability.sessions.size, 500);
  assert.equal(stability.sessions.has('stale'), false);
  assert.equal(stability.sessions.has(JSON.stringify(['c1', '0', 'tools'])), false);
});


test('upgrades verified legacy plan checkpoints without copying ambiguous old lanes or touching configuration', context => {
  const { digest } = require('../lab/prefix-shape.cjs');
  const file = temporaryFile(context);
  const directory = path.dirname(file);
  const sessionsFile = path.join(directory, 'sessions.json');
  const configuration = path.join(directory, 'connections.json');
  const credentials = path.join(directory, 'credentials.json');
  const configText = '{"model":"test","cacheProfile":"openai"}\n';
  const credentialText = '{"credential":"private-credential-marker"}\n';
  fs.writeFileSync(configuration, configText);
  fs.writeFileSync(credentials, credentialText);
  const catalogue = { c1: [{ declaration: tool('catalogue_tool'), seenAt: Date.now() }] };
  fs.writeFileSync(file, JSON.stringify(catalogue));
  const catalogueText = fs.readFileSync(file, 'utf8');
  const original = agyRequest(BASE, ['enter_plan_mode']).contents;
  const contents = [...original, { role: 'user', parts: [{ text: 'Review this plan.' }] }];
  const current = [...BASE.slice(0, -1), 'Wait for approval.'];
  const opening = agyRequest(BASE, ['enter_plan_mode']).systemInstruction;
  const previousUpdates = [{ after: contents.length, text: 'Legacy plan update: wait for approval.' }];
  const legacy = {
    updatedAt: Date.now(), base: { paragraphs: BASE }, pending: current, pendingCount: 10,
    sessionTools: [tool('read_file'), tool('enter_plan_mode')], toolsIsolated: true,
    history: { opening, mark: { length: contents.length, key: digest(contents) }, updates: previousUpdates,
      current: { paragraphs: current, unavailable: [] } },
  };
  const ambiguous = { updatedAt: Date.now(), base: { systemInstruction: opening, paragraphs: BASE },
    pending: current, pendingCount: 19, sessionTools: [tool('old-ambiguous-tool')] };
  fs.writeFileSync(sessionsFile, JSON.stringify([
    [JSON.stringify(['c1', 's1', true]), legacy],
    [JSON.stringify(['c1', 's1', false]), ambiguous],
    [JSON.stringify(['c1', 's1']), ambiguous],
  ]));
  const create = () => new PromptStability(file, undefined, { sessionsFile });
  let stability = create();
  assert.deepEqual([...stability.sessions.keys()], [JSON.stringify(['c1', 's1', 'plan'])]);
  const request = agyRequest(current, ['exit_plan_mode'], { contents });
  const options = { sessionOnly: true };
  const restored = stability.apply('c1', request, options);
  assert.deepEqual(restored.request.systemInstruction, opening);
  assert.deepEqual(restored.historyUpdates, previousUpdates);
  assert.deepEqual(restored.request.tools[0].functionDeclarations.map(item => item.name),
    ['read_file', 'enter_plan_mode', 'exit_plan_mode']);
  stability = create();
  assert.deepEqual(stability.apply('c1', request, options).historyUpdates, previousUpdates);
  const continued = stability.apply('c1', { ...request, contents: [...contents,
    { role: 'user', parts: [{ text: 'Continue after the checkpoint.' }] }] }, options);
  assert.deepEqual(continued.historyUpdates, previousUpdates);
  const rewound = stability.apply('c1', { ...request, contents: original }, options);
  assert.deepEqual(rewound.historyUpdates, []);
  assert.match(rewound.request.systemInstruction.parts[0].text, /Wait for approval/);
  for (const names of [[], ['read_file']]) {
    const clean = stability.apply('c1', agyRequest(current, names), options);
    assert.equal(clean.request.systemInstruction.parts[0].text, current.join('\n\n'));
    assert.deepEqual(clean.historyUpdates, []);
    assert.doesNotMatch(JSON.stringify(clean), /old-ambiguous-tool|catalogue_tool|Legacy plan update/);
  }
  assert.equal(fs.readFileSync(configuration, 'utf8'), configText);
  assert.equal(fs.readFileSync(credentials, 'utf8'), credentialText);
  assert.equal(fs.readFileSync(file, 'utf8'), catalogueText);
  const saved = fs.readFileSync(sessionsFile, 'utf8');
  assert.doesNotMatch(saved, /pendingCount|"pending"|"base"|private-credential-marker|Review this plan/);
});

test('retains modern checkpoints across an old plan-key upgrade and rewinds only the discarded branch', context => {
  const file = temporaryFile(context);
  const sessionsFile = path.join(path.dirname(file), 'sessions.json');
  const options = { sessionOnly: true };
  const first = agyRequest(BASE, ['enter_plan_mode']).contents;
  const next = [...first, { role: 'user', parts: [{ text: 'Plan next.' }] }];
  const later = [...next, { role: 'user', parts: [{ text: 'Execute next.' }] }];
  const planned = [...BASE.slice(0, -1), 'Wait for approval.'];
  const seed = new PromptStability();
  const send = (cache, paragraphs, names, contents) => cache.apply('c1', agyRequest(paragraphs, names, { contents }), options);
  send(seed, BASE, ['enter_plan_mode'], first);
  const checkpoint = send(seed, planned, ['exit_plan_mode'], next);
  send(seed, BASE, ['enter_plan_mode'], later);
  const legacy = seed.sessions.get(JSON.stringify(['c1', 's1', 'plan']));
  fs.writeFileSync(sessionsFile, JSON.stringify([[JSON.stringify(['c1', 's1', true]), legacy]]));
  const restored = new PromptStability(file, undefined, { sessionsFile });
  const branch = [...next, { role: 'user', parts: [{ text: 'Different plan branch.' }] }];
  const rewind = send(restored, planned, ['exit_plan_mode'], branch);
  assert.deepEqual(rewind.request.systemInstruction, checkpoint.request.systemInstruction);
  assert.deepEqual(rewind.historyUpdates, checkpoint.historyUpdates);
  assert.equal(rewind.historyUpdates.length, 1);
  const again = new PromptStability(file, undefined, { sessionsFile });
  assert.deepEqual(send(again, planned, ['exit_plan_mode'], branch).historyUpdates, checkpoint.historyUpdates);
});

test('invalid legacy and modern checkpoints cold-start only derived prompt history', context => {
  const { digest } = require('../lab/prefix-shape.cjs');
  const file = temporaryFile(context);
  const sessionsFile = path.join(path.dirname(file), 'sessions.json');
  const request = agyRequest(BASE, ['enter_plan_mode']);
  const current = { paragraphs: BASE, unavailable: [] };
  const mark = { length: 1, key: digest(request.contents) };
  for (const history of [
    { opening: request.systemInstruction, current, mark: { ...mark, key: 'wrong-prefix' }, updates: [] },
    { opening: request.systemInstruction, current, mark, updates: [{ after: 3, text: 'Unverified legacy update' }] },
    { opening: request.systemInstruction, initial: { mark, current }, updates: [
      { after: 1, text: 'Malformed modern update', current, mark: { length: 2, key: mark.key } },
    ] },
  ]) {
    fs.writeFileSync(sessionsFile, JSON.stringify([[JSON.stringify(['c1', 's1', true]), {
      updatedAt: Date.now(), history, sessionTools: [tool('enter_plan_mode')], toolsIsolated: true,
    }]]));
    const cache = new PromptStability(file, undefined, { sessionsFile });
    const result = cache.apply('c1', request, { sessionOnly: true });
    assert.deepEqual(result.historyUpdates, []);
    assert.match(result.request.systemInstruction.parts[0].text, /You are AGY/);
    assert.doesNotMatch(JSON.stringify(result), /Unverified legacy|Malformed modern/);
  }
});

test('persisted plan, tools and plain lanes stay separate through interleaved retries and rewinds', context => {
  const file = temporaryFile(context);
  const sessionsFile = path.join(path.dirname(file), 'sessions.json');
  const create = () => new PromptStability(file, undefined, { sessionsFile });
  let cache = create();
  const options = { sessionOnly: true, describeUnavailable: true };
  const lanes = [
    { names: ['enter_plan_mode'], rule: 'Plan lane rule.' },
    { names: ['read_file'], rule: 'Tool lane rule.' },
    { names: [], rule: 'Plain lane rule.' },
  ];
  const first = agyRequest(BASE, []).contents;
  const next = [...first, { role: 'user', parts: [{ text: 'Continue the shared host session.' }] }];
  const baseline = new Map();
  for (const { names, rule } of lanes) {
    const paragraphs = [...BASE.slice(0, -1), rule];
    const result = cache.apply('c1', agyRequest(paragraphs, names, { contents: first }), options);
    baseline.set(rule, result);
  }
  const edited = new Map();
  for (let round = 0; round < 4; round++) {
    cache = create();
    for (const { names, rule } of lanes) {
      const paragraphs = [...BASE.slice(0, -1), rule + ' Revised.'];
      const result = cache.apply('c1', agyRequest(paragraphs, names, { contents: next }), options);
      assert.deepEqual(result.request.systemInstruction, baseline.get(rule).request.systemInstruction);
      assert.equal(result.historyUpdates.length, 1);
      assert.match(result.historyUpdates[0].text, new RegExp(rule));
      for (const other of lanes.filter(lane => lane.rule !== rule)) {
        assert.equal(JSON.stringify(result).includes(other.rule), false);
      }
      if (!names.length) assert.equal(result.request.tools, undefined);
      // Retried requests have a longer verified prefix than the initial edit.
      const { diagnostics, ...stable } = result;
      assert.deepEqual(diagnostics, { contentsCount: next.length, matchedPrefixCount: round ? next.length : first.length });
      if (round) assert.deepEqual(stable, edited.get(rule));
      else edited.set(rule, stable);
    }
  }
  for (const { names, rule } of lanes) {
    const result = cache.apply('c1', agyRequest([...BASE.slice(0, -1), rule], names, { contents: first }), options);
    assert.deepEqual(result.historyUpdates, []);
    assert.deepEqual(result.request.systemInstruction, baseline.get(rule).request.systemInstruction);
  }
  assert.deepEqual([...cache.sessions.keys()].map(key => JSON.parse(key)[2]).sort(), ['plain', 'plan', 'tools']);
  assert.equal(fs.existsSync(file), false, 'session-only requests never write the connection catalogue');
});

test('independent CLI processes preserve checkpoint state under the shared lock', async context => {
  const { spawn } = require('node:child_process');
  const file = temporaryFile(context);
  const sessionsFile = path.join(path.dirname(file), 'sessions.json');
  const code = `
    const { PromptStability } = require(${JSON.stringify(require.resolve('../lab/prompt-stability.cjs'))});
    const { withCliLock } = require(${JSON.stringify(require.resolve('../lab/cli-lock.cjs'))});
    const cache = new PromptStability(process.argv[1], withCliLock, { sessionsFile: process.argv[2] });
    const base = ${JSON.stringify(BASE)};
    const request = {
      sessionId: process.argv[3], tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
      contents: [{ role: 'user', parts: [{ text: 'private subprocess conversation' }] }],
      systemInstruction: { parts: [{ text: base.join('\\n\\n') }] },
    };
    (async () => {
      await cache.apply('c1', request, { sessionOnly: true });
      request.systemInstruction.parts[0].text = [...base.slice(0, -1), 'Updated subprocess rule.'].join('\\n\\n');
      for (let attempt = 0; attempt < 4; attempt++) await cache.apply('c1', request, { sessionOnly: true });
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const run = sessionId => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', code, file, sessionsFile, sessionId], { stdio: ['ignore', 'pipe', 'pipe'] });
    let error = '';
    child.stderr.setEncoding('utf8').on('data', text => { error += text; });
    child.once('error', reject);
    child.once('exit', status => status === 0 ? resolve() : reject(new Error(`Child exited ${status}: ${error}`)));
  });
  await Promise.all([run('first-process'), run('second-process')]);
  const saved = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
  assert.deepEqual(saved.map(([key]) => JSON.parse(key)[1]).sort(), ['first-process', 'second-process']);
  for (const [, session] of saved) {
    assert.equal(session.history.updates.length, 1);
    assert.match(session.history.updates[0].text, /Updated subprocess rule/);
  }
  assert.doesNotMatch(JSON.stringify(saved), /private subprocess conversation/);
  assert.equal(fs.existsSync(file), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(sessionsFile).mode & 0o077, 0);

});

test('subagent model order alone keeps the wire prefix, but membership and defaults stay current', () => {
  for (const field of ['parameters', 'parametersJsonSchema']) {
    const stability = new PromptStability();
    function send(models, defaultModel = 'inherit') {
      const Model = { type: 'string', enum: models, default: defaultModel };
      const declaration = { name: 'invoke_subagent', [field]: { type: 'object', properties: { Model } } };
      const request = agyRequest(BASE, [], { tools: [{ functionDeclarations: [declaration] }] });
      const prepared = stability.apply('c1', request);
      return requestFor({ model: 'gpt-test' }, prepared.request, 'high', prepared).tools;
    }
    const first = send(['inherit', 'flash', 'pro']);
    const reordered = ['inherit', 'pro', 'flash'];
    assert.deepEqual(send(reordered), first);
    assert.deepEqual(reordered, ['inherit', 'pro', 'flash']);
    const changed = send(['inherit', 'new', 'flash']);
    assert.deepEqual(changed[0].parameters.properties.Model.enum, ['inherit', 'new', 'flash']);
    assert.notDeepEqual(send(['inherit', 'flash', 'new'], 'flash'), changed);
  }
});

test('freezes description-only tool tweaks mid-session while still applying parameter schema changes', () => {
  const stability = new PromptStability();
  const readV1 = { name: 'read_file', description: 'Read a file.', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } } };
  const readV2 = { name: 'read_file', description: 'Read a file (plan mode note).', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } } };
  const readV3 = { name: 'read_file', description: 'Read a file.', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' }, end: { type: 'INTEGER' } } } };
  const make = (declaration, sessionId = 's1') => ({
    sessionId,
    systemInstruction: { parts: [{ text: BASE.join('\n\n') }] },
    tools: [{ functionDeclarations: [declaration] }],
    contents: [{ role: 'user', parts: [{ text: 'Inspect.' }] }],
  });

  const first = stability.apply('c1', make(readV1), { describeUnavailable: true });
  const tweaked = stability.apply('c1', make(readV2), { describeUnavailable: true });
  assert.deepEqual(tweaked.request.tools[0].functionDeclarations[0], readV1);
  assert.deepEqual(tweaked.diagnostics, { contentsCount: 1, matchedPrefixCount: 1 });

  const schemaChanged = stability.apply('c1', make(readV3), { describeUnavailable: true });
  assert.deepEqual(schemaChanged.request.tools[0].functionDeclarations[0], readV3);

  // A new session picks up updated descriptions without mutating an already-warm session.
  const connFirst = stability.apply('shared', make(readV1, 's-a'));
  assert.equal(connFirst.request.tools[0].functionDeclarations[0].description, 'Read a file.');
  const connFresh = stability.apply('shared', make(readV2, 's-b'));
  assert.equal(connFresh.request.tools[0].functionDeclarations[0].description, 'Read a file (plan mode note).');
  const connMid = stability.apply('shared', make(readV2, 's-a'));
  assert.equal(connMid.request.tools[0].functionDeclarations[0].description, 'Read a file.');
});

test('uses current tool descriptions when the prompt or conversation history resets', () => {
  const make = (description, extra) => agyRequest(BASE, [], {
    tools: [{ functionDeclarations: [{ ...tool('read_file'), description }] }],
    ...extra,
  });
  for (const describeUnavailable of [true, false]) {
    for (const [changes, reason] of [
      [{ contents: [{ role: 'user', parts: [{ text: 'Compacted summary.' }] }] }, 'rewind_failed'],
      [{ systemInstruction: { parts: [{ text: 'A different agent.' }] } }, 'large_system_change'],
    ]) {
      const stability = new PromptStability();
      const options = { describeUnavailable };
      stability.apply('c1', make('Use the former workspace.'), options);
      const result = stability.apply('c1', make('Use the current workspace.', changes), options);
      assert.equal(result.diagnostics.stabilityResetReason, reason);
      const wire = requestFor({ model: 'gpt-test' }, result.request, 'low', result);
      assert.equal(wire.tools[0].description, 'Use the current workspace.');
    }
  }
});

test('a checkpoint sends every currently callable tool with its current schema', () => {
  const stability = new PromptStability();
  const original = tool('read_file');
  const schema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
  const changed = { ...original, parametersJsonSchema: schema };
  const summarize = tool('emit_checkpoint_summary');
  const make = tools => agyRequest(BASE, [], {
    tools: [{ functionDeclarations: tools }],
    toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: tools.map(tool => tool.name) } },
  });
  stability.apply('c1', make([original]));
  for (const [tools, expectedNames] of [
    [[original, summarize], ['read_file', 'emit_checkpoint_summary']],
    [[changed], ['read_file']],
  ]) {
    const result = stability.apply('c1', make(tools), { requestType: 'checkpoint' });
    const wire = requestFor({ model: 'gpt-test' }, result.request, 'low', result);
    assert.deepEqual(wire.tools.map(tool => tool.name), expectedNames);
    assert.equal(wire.tool_choice, 'required');
    if (tools.includes(changed)) assert.deepEqual(wire.tools[0].parameters, schema);
  }
  const resumed = stability.apply('c1', make([original]));
  assert.deepEqual(resumed.request.tools[0].functionDeclarations, [original]);
});

test('planning-mode AUTO checkpoint keeps the warm tool list without flipping availability notices', () => {
  const stability = new PromptStability();
  const readTool = tool('read_file');
  const writeTool = tool('write_file');
  const editTool = tool('edit_file');
  const exitPlan = tool('exit_plan_mode');
  const allTools = [readTool, writeTool, editTool, exitPlan];
  const contents = [
    { role: 'user', parts: [{ text: 'Start planning.' }] },
    { role: 'model', parts: [{ text: 'Plan step 1.' }] },
    { role: 'user', parts: [{ text: 'Continue.' }] },
  ];
  const makeRequest = (mode, allowed) => agyRequest(BASE,
    ['read_file', 'write_file', 'edit_file', 'exit_plan_mode'], {
      sessionId: 's-plan',
      contents,
      toolConfig: { functionCallingConfig: { mode, allowedFunctionNames: allowed } },
    });
  const allowed = ['read_file', 'exit_plan_mode'];
  const turn1 = stability.apply('c1', makeRequest('AUTO', allowed), { describeUnavailable: true, requestType: 'agent' });
  const fullWireTools = requestFor({ model: 'gpt-test' }, turn1.request, 'low', turn1).tools;
  assert.deepEqual(fullWireTools.map(item => item.name), allTools.map(item => item.name));
  assert.deepEqual(turn1.historyUpdates, []);
  assert.match(turn1.request.systemInstruction.parts.at(-1).text, /do not call them: write_file, edit_file/);
  assert.deepEqual([...turn1.offered], allowed);

  const checkpoint = stability.apply('c1', makeRequest('AUTO', allowed), {
    describeUnavailable: true, requestType: 'checkpoint', preserveWarmTools: true,
  });
  assert.deepEqual(checkpoint.request.tools[0].functionDeclarations, allTools);
  assert.deepEqual(checkpoint.allowedTools, allowed);
  assert.deepEqual([...checkpoint.offered], allowed);
  const checkpointWire = requestFor({ model: 'gpt-test' }, checkpoint.request, 'low', checkpoint);
  assert.deepEqual(checkpointWire.tools, fullWireTools);
  assert.deepEqual(checkpoint.historyUpdates, turn1.historyUpdates);
  assert.equal(checkpoint.diagnostics.stabilityResetReason, undefined);
  assert.equal(checkpoint.diagnostics.matchedPrefixCount, contents.length);

  const omittedMode = stability.apply('c1', makeRequest(undefined, allowed), {
    describeUnavailable: true, requestType: 'checkpoint', preserveWarmTools: true,
  });
  assert.deepEqual(omittedMode.request.tools[0].functionDeclarations, allTools);
  assert.deepEqual(omittedMode.historyUpdates, turn1.historyUpdates);

  // Without preserveWarmTools, host-provided allowedFunctionNames still narrow checkpoint tools.
  const hostNarrowed = stability.apply('c1', makeRequest('AUTO', allowed), {
    describeUnavailable: true, requestType: 'checkpoint', preserveWarmTools: false,
  });
  assert.deepEqual(hostNarrowed.request.tools[0].functionDeclarations.map(item => item.name), allowed);

  const anyCheckpoint = stability.apply('c1', makeRequest('ANY', allowed), { describeUnavailable: true, requestType: 'checkpoint' });
  assert.deepEqual(anyCheckpoint.request.tools[0].functionDeclarations.map(item => item.name), allowed);
});

test('checkpoint NONE ignores allowed function names on the Responses wire', () => {
  const stability = new PromptStability();
  stability.apply('c1', agyRequest(BASE, ['read_file']));
  for (const sessionId of ['s1', 'cold']) {
    const request = agyRequest(BASE, ['load_other'], {
      sessionId,
      toolConfig: { functionCallingConfig: { mode: 'NONE', allowedFunctionNames: ['load_other'] } },
    });
    const result = stability.apply('c1', request, { requestType: 'checkpoint' });
    const wire = requestFor({ model: 'gpt-test' }, result.request, 'low', result);
    assert.equal(wire.tool_choice, 'none');
    assert.deepEqual(wire.tools.map(tool => tool.name), [sessionId === 's1' ? 'read_file' : 'load_other']);
  }
});

test('preserves warm tools and opening prefix on checkpoint without mutating session state', () => {
  const stability = new PromptStability();
  const readExec = { name: 'read_file', description: 'Read file.', parameters: { type: 'OBJECT', properties: {} } };
  const readPlan = { ...readExec, description: 'Read file in plan mode.' };
  const enterPlan = tool('enter_plan_mode');
  const msg = (role, text) => ({ role, parts: [{ text }] });

  const openingContents = [msg('user', 'Start.'), msg('model', 'Step 1.'), msg('user', 'Keep going.')];
  const warmContents = [...openingContents, msg('model', 'Step 2.'), msg('user', 'Verify.')];
  const make = (paragraphs, tools, contents) => ({
    sessionId: 's1',
    systemInstruction: { parts: [{ text: paragraphs.join('\n\n') }] },
    tools: tools.length ? [{ functionDeclarations: tools }] : undefined,
    contents,
  });

  const turn1 = stability.apply('c1', make(BASE, [readExec, enterPlan], openingContents),
    { describeUnavailable: true, requestType: 'agent' });
  const turn2 = stability.apply('c1', make(BASE, [readExec, enterPlan], warmContents),
    { describeUnavailable: true, requestType: 'agent' });
  assert.deepEqual(turn2.diagnostics, { contentsCount: 5, matchedPrefixCount: 3 });

  // Checkpoint edits message index 2 before the opening mark and offers compatible tools.
  const planParagraphs = [...BASE.slice(0, 2), 'Mode: write a plan first.', BASE[3]];
  const checkpointContents = [openingContents[0], openingContents[1], msg('user', 'Trimmed checkpoint prompt.'), msg('user', 'Summarize.')];
  const checkpoint = stability.apply('c1', make(planParagraphs, [readPlan, enterPlan], checkpointContents),
    { describeUnavailable: true, requestType: 'checkpoint' });

  assert.deepEqual(checkpoint.request.tools[0].functionDeclarations, [readExec, enterPlan]);
  assert.deepEqual(checkpoint.allowedTools, ['read_file', 'enter_plan_mode']);
  assert.deepEqual(checkpoint.request.systemInstruction, turn1.request.systemInstruction);
  assert.equal(checkpoint.historyUpdates.length, 1);
  assert.equal(checkpoint.historyUpdates[0].after, 4);
  assert.match(checkpoint.historyUpdates[0].text, /Mode: write a plan first\./);
  assert.deepEqual(checkpoint.diagnostics, {
    contentsCount: 4, matchedPrefixCount: 2, stabilityResetReason: 'checkpoint_partial',
  });

  // Tool-less checkpoint on the same warm session reuses the warm tool table with mode NONE.
  const toolless = stability.apply('c1', make(BASE, [], warmContents),
    { describeUnavailable: true, requestType: 'checkpoint' });
  assert.deepEqual(toolless.request.tools[0].functionDeclarations, [readExec, enterPlan]);
  assert.deepEqual(toolless.allowedTools, []);
  assert.equal(toolless.request.toolConfig.functionCallingConfig.mode, 'NONE');
  assert.deepEqual(toolless.diagnostics, { contentsCount: 5, matchedPrefixCount: 5 });

  // Completely unrelated checkpoint falls back without mutating warm session state.
  const unrelated = stability.apply('c1', make(['Unrelated 1.', 'Unrelated 2.', 'Unrelated 3.', 'Unrelated 4.'], [readPlan, enterPlan],
    [msg('user', 'Totally different.')]), { describeUnavailable: true, requestType: 'checkpoint' });
  assert.equal(unrelated.request.systemInstruction.parts[0].text, 'Unrelated 1.\n\nUnrelated 2.\n\nUnrelated 3.\n\nUnrelated 4.');
  assert.deepEqual(unrelated.diagnostics, {
    contentsCount: 1, matchedPrefixCount: 0, stabilityResetReason: 'checkpoint_reset',
  });

  // Resuming agent after checkpoint still has unmutated session history & tools.
  const resumed = stability.apply('c1', make(BASE, [readExec, enterPlan], [...warmContents, msg('model', 'Step 3.')]),
    { describeUnavailable: true, requestType: 'agent' });
  assert.deepEqual(resumed.request.tools[0].functionDeclarations, [readExec, enterPlan]);
  assert.deepEqual(resumed.request.systemInstruction, turn1.request.systemInstruction);
  assert.deepEqual(resumed.historyUpdates, []);
  assert.deepEqual(resumed.diagnostics, { contentsCount: 6, matchedPrefixCount: 5 });

  // Post-compaction agent call cleanly resets history and still keeps the clean 2-tool list.
  const postCompact = stability.apply('c1', make(BASE, [readExec, enterPlan], [msg('user', 'Compacted summary.')]),
    { describeUnavailable: true, requestType: 'agent' });
  assert.deepEqual(postCompact.request.tools[0].functionDeclarations, [readExec, enterPlan]);
  assert.deepEqual(postCompact.historyUpdates, []);
  assert.deepEqual(postCompact.diagnostics, {
    contentsCount: 1, matchedPrefixCount: 0, stabilityResetReason: 'rewind_failed',
  });

  // Cold tool-less checkpoint must not attach tools from another session (even when describeUnavailable is false).
  stability.apply('conn', make(BASE, [readExec], openingContents), { describeUnavailable: true, requestType: 'agent' });
  for (const describeUnavailable of [true, false]) {
    const coldToolless = stability.apply('conn', { ...make(BASE, [], [msg('user', 'Cold.')]), sessionId: `cold-${describeUnavailable}` },
      { describeUnavailable, requestType: 'checkpoint' });
    assert.equal(coldToolless.allowedTools, undefined);
    assert.equal(coldToolless.request.tools, undefined);
  }

  // Disjoint-tool checkpoint on a warm session stays stateless without mutating warm session tools.
  const compactOnly = tool('emit_checkpoint_summary');
  const warmDisjoint = stability.apply('c1', make(BASE, [compactOnly], warmContents),
    { describeUnavailable: true, requestType: 'checkpoint' });
  assert.equal(warmDisjoint.allowedTools, undefined);
  assert.deepEqual(warmDisjoint.request.tools[0].functionDeclarations, [compactOnly]);
  const connDisjoint = stability.apply('conn', make(BASE, [compactOnly], openingContents),
    { describeUnavailable: false, requestType: 'checkpoint' });
  assert.equal(connDisjoint.allowedTools, undefined);
  const connResumed = stability.apply('conn', make(BASE, [readExec], [...openingContents, msg('model', 'Next.')]),
    { describeUnavailable: true, requestType: 'agent' });
  assert.deepEqual(connResumed.request.tools[0].functionDeclarations.map(item => item.name), ['read_file']);

  // Cold checkpoint with tools must not seed session history or tools for a subsequent agent turn.
  const coldWithTools = stability.apply('c1', { ...make(['Checkpoint system.'], [compactOnly], [msg('user', 'Old.')]), sessionId: 'cold-tools' },
    { describeUnavailable: true, requestType: 'checkpoint' });
  assert.equal(coldWithTools.allowedTools, undefined);
  const firstRealTurn = stability.apply('c1', { ...make(BASE, [readExec], [msg('user', 'Real start.')]), sessionId: 'cold-tools' },
    { describeUnavailable: true, requestType: 'agent' });
  assert.deepEqual(firstRealTurn.request.tools[0].functionDeclarations, [readExec]);
  assert.equal(firstRealTurn.request.systemInstruction.parts[0].text, BASE.join('\n\n'));
  assert.deepEqual(firstRealTurn.historyUpdates, []);

  // A later, shorter plan request shares the same session ID and only its first message.
  const multiLane = new PromptStability();
  const planSys = ['Plan base.', 'Plan rule.'];
  const execSys = ['Exec base.', 'Exec rule.'];
  multiLane.apply('c2', { ...make(execSys, [readExec], warmContents), sessionId: 'shared' },
    { describeUnavailable: true, requestType: 'agent' });
  multiLane.apply('c2', { ...make(planSys, [readExec, enterPlan], warmContents.slice(0, 1)), sessionId: 'shared' },
    { describeUnavailable: true, requestType: 'agent' });
  const matchingCheckpoint = multiLane.apply('c2', { ...make(execSys, [], warmContents), sessionId: 'shared' },
    { describeUnavailable: true, requestType: 'checkpoint' });
  assert.equal(matchingCheckpoint.request.systemInstruction.parts[0].text, execSys.join('\n\n'));
  assert.deepEqual(matchingCheckpoint.request.tools[0].functionDeclarations, [readExec]);
  assert.equal(matchingCheckpoint.diagnostics.matchedPrefixCount, warmContents.length);
});

test('unscoped requests with allowedFunctionNames narrow tools without emitting allowed_tools when describeUnavailable is set', () => {
  const stability = new PromptStability();
  const request = {
    systemInstruction: { parts: [{ text: BASE.join('\n\n') }] },
    tools: [{ functionDeclarations: [tool('read_file'), tool('write_file')] }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['read_file'] } },
    contents: [{ role: 'user', parts: [{ text: 'Inspect.' }] }],
  };
  const prepared = stability.apply('c1', request, { describeUnavailable: true });
  assert.deepEqual(prepared.allowedTools, ['read_file']);
  assert.deepEqual([...prepared.offered], ['read_file']);
  const wire = requestFor({ model: 'gpt-test', wireApi: 'responses' }, prepared.request, 'low', prepared);
  assert.deepEqual(wire.tools.map(item => item.name), ['read_file']);
  assert.equal(wire.tool_choice, undefined);
});

test('a rejected tool declaration cannot poison later requests in the same session', () => {
  for (const describeUnavailable of [false, true]) {
    const stability = new PromptStability();
    const send = request => {
      const result = stability.apply('c1', request, { describeUnavailable });
      return requestFor({ model: 'gpt-test' }, result.request, 'low', result);
    };
    const first = send(agyRequest(BASE, ['read_file']));
    assert.throws(() => send(agyRequest(BASE, ['bad_batch', ''])), /tool has no name/);
    const next = send(agyRequest(BASE, ['read_file']));
    assert.deepEqual(next.tools, first.tools);
    assert.deepEqual(next.input, first.input);
  }
});

test('freezes nested parameter descriptions mid-session without ignoring structural schema changes', () => {
  const makeSwarm = (modelDescription, extraProps = {}) => ({
    name: 'swarm',
    description: 'Manage the swarm.',
    parameters: {
      type: 'object',
      properties: {
        model: { type: 'string', description: modelDescription },
        description: { type: 'string', ...extraProps },
      },
    },
  });
  const make = (toolDecl, contents = [{ role: 'user', parts: [{ text: 'Run.' }] }], sessionId = 's1') => ({
    sessionId,
    systemInstruction: { parts: [{ text: BASE.join('\n\n') }] },
    tools: [{ functionDeclarations: [toolDecl] }],
    contents,
  });

  // Nested parameter description changes are frozen mid-session, including on a checkpoint.
  const stability = new PromptStability();
  stability.apply('c1', make(makeSwarm('Pin to Gemini')), { describeUnavailable: true });
  const tweaked = stability.apply('c1', make(makeSwarm('Pin to DeepSeek')), { describeUnavailable: true });
  assert.equal(tweaked.request.tools[0].functionDeclarations[0].parameters.properties.model.description, 'Pin to Gemini');
  const checkpoint = stability.apply('c1', make(makeSwarm('Pin to GPT')), { requestType: 'checkpoint', describeUnavailable: true });
  assert.equal(checkpoint.request.tools[0].functionDeclarations[0].parameters.properties.model.description, 'Pin to Gemini');
  assert.notEqual(checkpoint.diagnostics.stabilityResetReason, 'checkpoint_reset');

  // A property literally named "description" is structural data, not prose.
  const propSchemaChanged = stability.apply('c1', make(makeSwarm('Pin to DeepSeek', { maxLength: 120 })), { describeUnavailable: true });
  assert.equal(propSchemaChanged.request.tools[0].functionDeclarations[0].parameters.properties.description.maxLength, 120);
  assert.equal(propSchemaChanged.request.tools[0].functionDeclarations[0].parameters.properties.model.description, 'Pin to DeepSeek');

  // A fresh session adopts the latest parameter description.
  const fresh = stability.apply('c1', make(makeSwarm('Pin to DeepSeek'), [{ role: 'user', parts: [{ text: 'New.' }] }], 's2'), { describeUnavailable: true });
  assert.equal(fresh.request.tools[0].functionDeclarations[0].parameters.properties.model.description, 'Pin to DeepSeek');
});

test('refines large single-paragraph instruction edits by line instead of dumping the whole block', () => {
  const stability = new PromptStability();
  const bigLines = ['<RULE[user_global]>', ...Array.from({ length: 60 }, (_, i) => `Rule line ${i}: ${'x'.repeat(40)}`),
    'toggle: rule line 30 old target', ...Array.from({ length: 30 }, (_, i) => `Tail rule ${i}: ${'y'.repeat(40)}`), '</RULE[user_global]>'];
  const bigBlock = bigLines.join('\n');
  const replaceLine = (text, from, to) => text.replace(from, to);
  const turn1 = [{ role: 'user', parts: [{ text: 'Start.' }] }];
  const turn2 = [...turn1, { role: 'model', parts: [{ text: 'Ack.' }] }, { role: 'user', parts: [{ text: 'Next.' }] }];
  const make = (block, contents) => ({
    sessionId: 's1',
    systemInstruction: { parts: [{ text: [
      '<identity>\nYou are AGY.', 'Stable note A.', 'Stable note B.', 'Stable note C.', 'Stable note D.',
      block, 'Keep edits small.',
    ].join('\n\n') }] },
    tools: [{ functionDeclarations: [tool('read_file')] }],
    contents,
  });

  const initial = stability.apply('c1', make(bigBlock, turn1));
  const opening = initial.request.systemInstruction.parts[0].text;

  // 1. Single-line edit inside > 5 KB block emits only the changed line.
  const editedBlock = replaceLine(bigBlock, 'toggle: rule line 30 old target', 'toggle: rule line 30 new target');
  const edited = stability.apply('c1', make(editedBlock, turn2));
  assert.equal(edited.request.systemInstruction.parts[0].text, opening);
  assert.equal(edited.historyUpdates.length, 1);
  assert.match(edited.historyUpdates[0].text, /toggle: rule line 30 old target/);
  assert.match(edited.historyUpdates[0].text, /toggle: rule line 30 new target/);
  assert.doesNotMatch(edited.historyUpdates[0].text, /Rule line 0:/);
  assert.doesNotMatch(edited.historyUpdates[0].text, /Tail rule 0:/);
  assert.ok(edited.historyUpdates[0].text.length < 400);

  // 2. Subsequent turn with same edited block emits no duplicate update and keeps opening prefix.
  const turn3 = [...turn2, { role: 'model', parts: [{ text: 'Done.' }] }, { role: 'user', parts: [{ text: 'More.' }] }];
  const steady = stability.apply('c1', make(editedBlock, turn3));
  assert.equal(steady.historyUpdates.length, 1);
  assert.equal(steady.request.systemInstruction.parts[0].text, opening);

  // 3. Adding one line to the large block emits only Additional system instructions.
  const stabilityAdd = new PromptStability();
  stabilityAdd.apply('c1', make(bigBlock, turn1));
  const appendedBlock = replaceLine(bigBlock, 'toggle: rule line 30 old target',
    'toggle: rule line 30 old target\nNew rule line inserted');
  const added = stabilityAdd.apply('c1', make(appendedBlock, turn2));
  assert.equal(added.historyUpdates.length, 1);
  assert.match(added.historyUpdates[0].text, /Additional system instructions:\n\nNew rule line inserted/);
  assert.doesNotMatch(added.historyUpdates[0].text, /no longer apply/);
  assert.ok(added.historyUpdates[0].text.length < 300);

  // 4. Splitting a large block with a blank line without changing text emits no update;
  // adding a new paragraph after the blank line emits only the added paragraph.
  const stabilitySplit = new PromptStability();
  stabilitySplit.apply('c1', make(bigBlock, turn1));
  const blankSplit = replaceLine(bigBlock, 'toggle: rule line 30 old target',
    'toggle: rule line 30 old target\n\n');
  const blankSplitResult = stabilitySplit.apply('c1', make(blankSplit, turn1));
  assert.equal(blankSplitResult.historyUpdates.length, 0);
  const splitBlock = replaceLine(bigBlock, 'toggle: rule line 30 old target',
    'toggle: rule line 30 old target\n\nSplit second paragraph');
  const split = stabilitySplit.apply('c1', make(splitBlock, turn2));
  assert.equal(split.historyUpdates.length, 1);
  assert.match(split.historyUpdates[0].text, /Additional system instructions:\n\nSplit second paragraph/);
  assert.ok(split.historyUpdates[0].text.length < 300);

  // 5. Complete rewrite of the large block falls back to full block replacement.
  const stabilityRewrite = new PromptStability();
  stabilityRewrite.apply('c1', make(bigBlock, turn1));
  const rewritten = bigLines.map((line, index) => (index > 0 && index < bigLines.length - 1 ? `Completely different line ${index}: ${'z'.repeat(40)}` : line)).join('\n');
  const rewrite = stabilityRewrite.apply('c1', make(rewritten, turn2));
  assert.equal(rewrite.historyUpdates.length, 1);
  assert.match(rewrite.historyUpdates[0].text, /Rule line 0:/);
  assert.match(rewrite.historyUpdates[0].text, /Completely different line 1:/);
});
