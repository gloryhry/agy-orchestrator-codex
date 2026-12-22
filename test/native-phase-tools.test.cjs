'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor, ORCHESTRATOR_EXEC_PREFIX, MODEL_PREFIX } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { Inventory } = require('../lab/cloud-inventory.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { generate } = require('../lab/provider.cjs');

const edits = ['update_steps', 'update_focus', 'edit_file'];
const declare = names => [{ functionDeclarations: names.map(name => ({ name })) }];

function fixture(t, protocol, separateExecutor = true) {
  const connection = {
    id: '0f1e2d3c-4b5a-4968-8776-655443322110', apiKey: 'fixture', model: 'gpt-6.3-astra',
    ...(protocol === 'subscription' ? { authType: 'siwc' } : { baseUrl: 'https://fixture.test/v1', wireApi: protocol }),
  };
  if (protocol === 'openai') connection.baseUrl = 'https://api.openai.com/v1';
  const model = variantsFor(connection)[0].id.replace(MODEL_PREFIX, ORCHESTRATOR_EXEC_PREFIX);
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, generate,
    signatures: new SignatureStore(), stability: new PromptStability(), includeOrchestratorExec: separateExecutor,
  });
  const posts = [];
  let reply;
  mockUpstream(t, (_, options) => {
    posts.push(JSON.parse(options.body));
    if (!reply) return Response.json({ error: { message: 'fixture' } }, { status: 502 });
    const names = typeof reply === 'function' ? reply() : reply;
    const calls = names.map((name, index) => ({ name, index, id: 'call_' + posts.length + '_' + index }));
    if (protocol !== 'chat') {
      return Response.json({ status: 'completed', output: calls.map(({ name, id }) =>
        ({ type: 'function_call', name, call_id: id, arguments: '{}' })) });
    }
    const tool_calls = calls.map(({ index, id, name }) => ({ index, id, function: { name, arguments: '{}' } }));
    const event = { choices: [{ index: 0, delta: { tool_calls }, finish_reason: 'tool_calls' }] };
    const trailer = { choices: [], usage: { prompt_tokens: 120, completion_tokens: 7 } };
    return new Response([event, trailer].map(item => 'data: ' + JSON.stringify(item) + '\n\n').join(''),
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const contents = [{ role: 'user', parts: [{ text: 'fixture' }] }];
  return async (tools, calls, toolConfig, systemInstruction) => {
    const response = new PassThrough();
    response.writeHead = status => { response.statusCode = status; response.headersSent = true; };
    let body = '';
    response.on('data', chunk => { body += chunk; });
    reply = calls;
    const before = posts.length;
    const request = { sessionId: 'fixture', contents, tools, toolConfig, systemInstruction };
    const currentModel = !separateExecutor || systemInstruction === planning ? variantsFor(connection)[0].id : model;
    const result = await route.handle({ model: currentModel, request }, response);
    assert.equal(posts.length, before + (typeof calls === 'function' ? result.generations : 1), 'no extra provider generation');
    const parts = body.split('\n').filter(line => line.startsWith('data: '))
      .flatMap(line => JSON.parse(line.slice(6)).response.candidates?.[0]?.content?.parts || []);
    if (parts.length) {
      contents.push({ role: 'model', parts }, { role: 'model', parts: parts.map(({ functionCall: { name, id } }) =>
        ({ functionResponse: { name, id, response: { result: 'ok' } } })) });
    }
    return { body, status: response.statusCode, result, names: parts.map(p => p.functionCall.name), post: posts.at(-1) };
  };
}

for (const protocol of ['chat', 'responses', 'subscription']) {
  test(protocol + ' execution preserves the offered batch across 502s and screens unsolicited phase changes', async t => {
    const send = fixture(t, protocol);
    const tools = declare(edits);
    assert.deepEqual((await send(tools, ['edit_file'])).names, ['edit_file']);
    const failure = await send(tools, null);
    assert.equal(failure.result.transportFailures[0].httpStatus, 502);
    assert.deepEqual((await send(tools, null)).post, failure.post);
    const mixed = await send(tools, ['enter_plan_mode', ...edits]);
    assert.deepEqual(mixed.post, failure.post);
    assert.deepEqual(mixed.names, edits);
    assert.equal(mixed.result.unofferedCalls, 1);
    assert.deepEqual(mixed.result.phaseTools, { blockedEnter: 1, edit: 1 });
    const inventory = new Inventory();
    inventory.externalCall('/agy-lab-external/v1internal:streamGenerateContent', mixed.result);
    assert.deepEqual(inventory.snapshot()[0].recentCalls[0].phaseTools, { blockedEnter: 1, edit: 1 });
    inventory.close();
    const denied = await send(tools, ['exit_plan_mode']);
    assert.equal(denied.status, 400);
    assert.doesNotMatch(denied.body, /functionCall/);
    assert.equal(denied.result.unofferedCalls, 1);
    assert.deepEqual(denied.result.phaseTools, { blockedExit: 1 });
    if (protocol === 'chat') {
      assert.equal(denied.result.usageReports, 1);
      assert.equal(denied.result.usage.promptTokenCount, 120);
      assert.equal(denied.result.usage.outputTokenCount, 7);
      assert.doesNotMatch(denied.body, /usageMetadata/);
    }
    const transition = await send(declare(['enter_plan_mode']), ['enter_plan_mode']);
    assert.deepEqual(transition.names, ['enter_plan_mode']);
    assert.deepEqual(transition.result.phaseTools, { enter: 1 });
    assert.deepEqual((await send(tools, [...edits, 'enter_plan_mode'])).names, edits);
  });
}

test('missing declarations never authorize phase changes, while an explicit list limits all tools', async t => {
  const send = fixture(t, 'chat');
  assert.equal((await send(undefined, ['enter_plan_mode'])).status, 400);
  assert.deepEqual((await send(undefined, ['read_file', 'exit_plan_mode'])).names, ['read_file']);
  assert.equal((await send([], ['exit_plan_mode'])).status, 400);
  assert.equal((await send(declare(['edit_file']), ['search_web'])).status, 400);
  const restricted = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['edit_file'] } };
  const calls = ['enter_plan_mode', 'edit_file'];
  assert.deepEqual((await send(declare(calls), calls, restricted)).names, ['edit_file']);
});

for (const review of [false, true]) {
  test((review ? 'Auto Review' : 'Compact') + ' respects the current step’s tool allowlist and records rejected edits', async () => {
    const connection = { id: 'override', model: 'fixture', baseUrl: 'https://fixture.test/v1' };
    const override = async () => ({ connection, variant: { connectionId: connection.id }, targetKey: 'fixture' });
    const route = createNativeRoute({
      listConnections: () => [connection], getConnection: () => connection,
      signatures: new SignatureStore(),
      autoReview: { isActive: () => review, resolve: override },
      compact: { isModelOverrideActive: () => !review, resolve: override },
      async generate({ onChunk, onPost, onUsage }) {
        onPost({ wireApi: 'chat', bodyIdentityHash: 'fixture' });
        onUsage({ promptTokenCount: 12, cachedContentTokenCount: 6 });
        const parts = ['edit_file', 'submit_verdict'].map(name => ({ functionCall: { id: name, name, args: {} } }));
        await onChunk({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] });
      },
    });
    const response = new PassThrough();
    response.writeHead = status => { response.statusCode = status; response.headersSent = true; };
    let output = '';
    response.on('data', chunk => { output += chunk; });
    const request = {
      systemInstruction: 'You are a command safety adjudicator.',
      contents: [{ role: 'user', parts: [{ text: 'fixture' }] }],
      tools: [{ functionDeclarations: [
        { name: 'edit_file' },
        { name: 'submit_verdict', parameters: { properties: { reversible: { type: 'BOOLEAN' } } } },
      ] }],
      toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['submit_verdict'] } },
    };
    const result = await route.handle({ model: 'gemini-fixture', requestType: review ? 'agent' : 'checkpoint', request }, response);
    assert.equal(response.statusCode, 200);
    assert.match(output, /submit_verdict/);
    assert.doesNotMatch(output, /edit_file/);
    assert.equal(result[review ? 'autoReview' : 'compact'], true);
    assert.equal(result.postAttempts, 1);
    assert.equal(result.attempts[0].usageStatus, 'positive');
    assert.deepEqual(result.phaseTools, { blockedEdit: 1 });
    assert.equal(result.unofferedCalls, 1);
  });
}

const writes = ['write_to_file', 'replace_file_content', 'multi_replace_file_content', 'write_file', 'edit_file'];
const protocolOpening = 'This conversation runs in two phases, on two models, and each phase is a turn. ';
const planning = { parts: [{ text: protocolOpening }, {
  text: 'This turn is a planning turn: you are the planning model (the strongest and most expensive one), and plan mode is on.',
}] };
const execution = { parts: [{ text: protocolOpening +
  'This turn is an execution turn: you are the execution model (faster and cheaper than the planning model that wrote the plan), and plan mode is off.' }] };
const toolsForReview = declare(['read_file', 'run_command', 'exit_plan_mode', ...writes]);
const toolsForExecution = declare(['read_file', 'enter_plan_mode', ...writes]);

for (const protocol of ['chat', 'responses', 'subscription']) {
  test(protocol + ' applies the current native review gate after successful writes without an explicit enter (#55)', async t => {
    const send = fixture(t, protocol);
    const exit = await send(toolsForReview, ['exit_plan_mode'], undefined, planning);
    assert.deepEqual(exit.names, ['exit_plan_mode']);
    assert.deepEqual((await send(toolsForExecution, writes, undefined, execution)).names, writes);
    const review = await send(toolsForReview, [...writes, 'read_file', 'run_command'], undefined, planning);
    assert.deepEqual(review.names, ['read_file', 'run_command']);
    assert.equal(review.result.unofferedCalls, writes.length);
    assert.deepEqual(review.post.tools, exit.post.tools);
    assert.match(JSON.stringify(review.post.messages ?? review.post.input), /not available at this step[^.]*edit_file/);
    assert.deepEqual((await send(toolsForReview, ['exit_plan_mode'], undefined, planning)).names, ['exit_plan_mode']);
    assert.deepEqual((await send(toolsForExecution, writes, undefined, execution)).names, writes);
  });
}

test('a lone write during review is corrected locally without replaying it to the host (#55)', async t => {
  const send = fixture(t, 'chat');
  let attempt = 0;
  const review = await send(toolsForReview, () => ++attempt === 1 ? ['edit_file'] : ['exit_plan_mode'], undefined, planning);
  assert.deepEqual(review.names, ['exit_plan_mode']);
  assert.equal(review.result.generations, 2);
  assert.match(review.post.messages.at(-1).content, /exit_plan_mode/);
  assert.deepEqual(review.result.phaseTools, { blockedEdit: 1, exit: 1 });
});

test('a shared model cache cannot restore writes on review or suppress them on execution (#55)', async t => {
  const send = fixture(t, 'chat', false);
  await send(toolsForExecution, ['edit_file'], undefined, execution);
  const review = await send(toolsForReview, ['write_file', 'exit_plan_mode'], undefined, planning);
  assert.deepEqual(review.names, ['exit_plan_mode']);
  assert.match(review.post.messages.at(-1).content, /not available at this step[^.]*write_file/);
  const resumed = await send(toolsForReview, ['write_file'], undefined, execution);
  assert.deepEqual(resumed.names, ['write_file']);
});

test('review correction respects subscription limits and never sends a denied write to the host (#55)', async t => {
  const send = fixture(t, 'subscription');
  const review = await send(toolsForReview, () => ['write_file'], undefined, planning);
  assert.equal(review.status, 400);
  assert.equal(review.result.generations, 2);
  assert.deepEqual(review.names, []);
});

test('tool names or quoted plan messages alone do not restrict a normal turn (#55)', async t => {
  const send = fixture(t, 'chat');
  const quote = { parts: [{ text: '[plan review] Plan mode is on.' }] };
  assert.deepEqual((await send(toolsForReview, writes, undefined, quote)).names, writes);
  assert.deepEqual((await send(toolsForExecution, writes, undefined, planning)).names, writes);
});

for (const protocol of ['chat', 'responses', 'subscription', 'openai']) {
  test(protocol + ' keeps the shared prefix through repeated native reviews without granting writes (#55)', async t => {
    const send = fixture(t, protocol, false);
    const tools = declare(['read_file', 'enter_plan_mode', 'exit_plan_mode', ...writes]);
    let previous;
    for (let turn = 0; turn < 8; turn++) {
      const review = turn % 2 === 0;
      const calls = review ? ['exit_plan_mode', ...writes] : writes;
      const { names, post } = await send(tools, calls, undefined, review ? planning : execution);
      assert.deepEqual(names, review ? ['exit_plan_mode'] : writes);
      if (protocol === 'openai' && review) {
        assert.deepEqual(post.tool_choice.tools.map(tool => tool.name), ['read_file', 'enter_plan_mode', 'exit_plan_mode']);
      }
      const input = post.messages ?? post.input;
      if (previous) {
        assert.deepEqual(post.tools, previous.tools);
        assert.equal(post.prompt_cache_key, previous.key);
        assert.deepEqual(input.slice(0, previous.input.length), previous.input);
      }
      previous = { tools: post.tools, input, key: post.prompt_cache_key };
    }
  });
}

test('execution with quoted planner instructions respects the current host allowlist (#55)', async t => {
  const send = fixture(t, 'chat', false);
  const tools = declare(['exit_plan_mode', 'enter_plan_mode', ...writes]);
  const mixed = { parts: [...planning.parts, { text: '\n' + execution.parts[0].text.slice(protocolOpening.length) }] };
  const restricted = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['edit_file', 'exit_plan_mode'] } };
  const result = await send(tools, ['edit_file', 'write_file'], restricted, mixed);
  assert.deepEqual(result.names, ['edit_file']);
  const review = await send(tools, ['edit_file', 'enter_plan_mode', 'exit_plan_mode'], restricted, planning);
  assert.deepEqual(review.names, ['exit_plan_mode']);
});
