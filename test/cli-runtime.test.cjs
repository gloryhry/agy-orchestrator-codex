'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { text: streamText } = require('node:stream/consumers');
const { promisify } = require('node:util');
const test = require('node:test');
const { gzipSync } = require('node:zlib');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { startCliRuntime, startCliCloudProxy } = require('../lab/cli-runtime.cjs');
const run = promisify(execFile);

function stateDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-cli-runtime-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function localFixture(t) {
  // Node runs after hooks in registration order. Flush the inventory before deleting its directory.
  let runtime;
  t.after(() => runtime?.close());
  const state = stateDirectory(t);
  return {
    state,
    async start(connections) {
      runtime = await startCliRuntime(connections, state);
      return runtime;
    },
  };
}

async function serve(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

function events(items) {
  return items.map(item => `data: ${JSON.stringify(item)}\n\n`).join('') + 'data: [DONE]\n\n';
}

async function separateRuntime(t, state, connection, mode = 'local') {
  const script = `
    const { startCliRuntime, startCliCloudProxy } = require(process.env.AGY_RUNTIME_MODULE);
    const connection = JSON.parse(process.env.AGY_FIXTURE_CONNECTION);
    const connections = {
      listConnections: () => [connection],
      getConnection: async () => connection,
    };
    const state = process.env.AGY_FIXTURE_STATE;
    const ready = process.env.AGY_FIXTURE_MODE === 'local' ? startCliRuntime(connections, state)
      : startCliCloudProxy(connections, state, new URL(connection.baseUrl).origin);
    ready.then(runtime => {
      process.send({ port: runtime.port, key: runtime.key, url: runtime.url });
      process.once('message', () => runtime.close().then(() => process.exit(0)));
    }).catch(error => {
      console.error(error.message);
      process.exit(1);
    });
  `;
  const child = spawn(process.execPath, ['-e', script], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: {
      AGY_RUNTIME_MODULE: path.resolve(__dirname, '../lab/cli-runtime.cjs'),
      AGY_FIXTURE_CONNECTION: JSON.stringify(connection),
      AGY_FIXTURE_STATE: state,
      AGY_FIXTURE_MODE: mode,
    },
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const [runtime] = await Promise.race([
    once(child, 'message'),
    once(child, 'exit').then(([code]) => { throw new Error('Runtime process exited: ' + code); }),
  ]);
  runtime.close = async () => {
    const exited = once(child, 'exit');
    child.send('close');
    const [code] = await exited;
    assert.equal(code, 0);
  };
  return runtime;
}

function replyParts(stream) {
  return stream.trim().split(/\r?\n\r?\n/).map(event => JSON.parse(event.slice(6)))
    .flatMap(event => (event.response || event).candidates?.[0]?.content?.parts || []);
}

function sessionInstruction(state, id, rule) {
  const directory = path.join(state, 'gemini', 'agy-lab-cli');
  return { parts: [{ text: [
    `App Data Directory: ${directory}\nConversation ID: ${id}\nArtifact Directory Path: ${path.join(directory, 'brain', id)}`,
    'Common instruction one.', 'Common instruction two.', 'Common instruction three.',
    `Active rule: ${rule}.`, 'Common instruction four.',
  ].join('\n\n') }] };
}

for (const mode of ['local', 'google']) {
  test(`${mode} CLI records Auto review quota against its pinned subscription account`, async t => {
    const state = stateDirectory(t);
    const accountId = '11111111-1111-4111-8111-111111111111';
    const { writeAutoReviewConfig } = require('../lab/auto-review.cjs');
    writeAutoReviewConfig(state, { mode: 'chatgpt', accountId });
    let tokenReads = 0;
    const connections = {
      listConnections: () => [{ id: 'fixture', model: 'fixture-chat', baseUrl: 'https://example.test/v1' }],
      getConnection: async () => assert.fail('the pinned Auto reviewer must override the chat connection'),
      chatgptToken: async (_signal, requestedAccount) => {
        assert.equal(requestedAccount, accountId);
        tokenReads++;
        return 'pinned-review-token';
      },
    };
    mockUpstream(t, async (url, options) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      assert.equal(options.headers.authorization, 'Bearer pinned-review-token');
      assert.equal(JSON.parse(options.body).model, 'codex-auto-review');
      return Response.json({
        object: 'response', status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'safe' }] }],
        usage: { input_tokens: 11, output_tokens: 3 },
      });
    });
    const runtime = mode === 'local' ? await startCliRuntime(connections, state)
      : await startCliCloudProxy(connections, state, 'http://127.0.0.1:1');
    let closed = false;
    t.after(() => closed ? undefined : runtime.close());
    const request = {
      systemInstruction: { parts: [{ text: 'You are the command safety adjudicator.' }] },
      contents: [{ role: 'user', parts: [{ text: 'Classify a read-only command.' }] }],
      tools: [{ functionDeclarations: [{
        name: 'submit_verdict', parameters: { type: 'OBJECT', properties: { reversible: { type: 'BOOLEAN' } } },
      }] }],
    };
    const url = mode === 'local'
      ? `http://127.0.0.1:${runtime.port}/v1beta/models/agy-ext-fixture:streamGenerateContent`
      : runtime.url + '/v1internal:streamGenerateContent';
    const response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(mode === 'local' ? { 'x-goog-api-key': runtime.key } : {}) },
      body: JSON.stringify(mode === 'local' ? request : { model: 'agy-ext-fixture', request }),
    });
    assert.equal(response.status, 200, await response.text());
    await runtime.close();
    closed = true;
    const quota = JSON.parse(fs.readFileSync(path.join(state, 'chatgpt-quota.json'), 'utf8'));
    assert.equal(tokenReads, 1);
    assert.deepEqual(Object.keys(quota.accounts), [accountId]);
    const buckets = Object.values(quota.accounts[accountId].buckets);
    assert.equal(buckets.reduce((total, bucket) => total + bucket.r, 0), 1);
    assert.equal(buckets.reduce((total, bucket) => total + bucket.in, 0), 11);
    assert.equal(buckets.reduce((total, bucket) => total + bucket.out, 0), 3);
  });
}

test('local sessions route independently and keep instruction updates checkpointed', async t => {
  const { state, start } = localFixture(t);
  const calls = [];
  const provider = await serve(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    calls.push({ headers: req.headers, body: JSON.parse(Buffer.concat(bytes)) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }]));
  });
  t.after(() => provider.close());
  const connection = { id: '12345678-abcd', model: 'runtime-test', baseUrl: provider.url + '/v1' };
  const runtime = await start({ listConnections: () => [connection], getConnection: async () => connection });
  const firstId = '11111111-1111-4111-8111-111111111111';
  const secondId = '22222222-2222-4222-8222-222222222222';
  const defaultContents = [{ role: 'user', parts: [{ text: 'same input' }] }];
  async function send(id, rule, {
    systemInstruction = sessionInstruction(state, id, rule),
    contents = defaultContents,
    currentRuntime = runtime,
  } = {}) {
    const endpoint = `http://127.0.0.1:${currentRuntime.port}/v1beta/models/agy-ext-12345678abcd:streamGenerateContent`;
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'x-goog-api-key': currentRuntime.key },
      body: JSON.stringify({
        sessionId: 'caller-supplied-session-id', systemInstruction,
        contents,
        tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT' } }] }],
      }),
    });
    assert.equal(response.status, 200);
    await response.text();
  }
  const turn2 = [...defaultContents, { role: 'model', parts: [{ text: 'ok' }] }, { role: 'user', parts: [{ text: 'next 1' }] }];
  const turn3 = [...turn2, { role: 'model', parts: [{ text: 'ok' }] }, { role: 'user', parts: [{ text: 'next 2' }] }];
  await send(firstId, 'old');
  await send(secondId, 'other');
  await send(firstId, 'new', { contents: turn2 });
  await send(secondId, 'other');
  await send(firstId, 'new', { contents: turn3 });
  const firstRoute = calls[0].headers['x-session-id'];
  const secondRoute = calls[1].headers['x-session-id'];
  assert.ok(firstRoute);
  assert.ok(secondRoute);
  assert.notEqual(firstRoute, secondRoute);
  assert.deepEqual(calls.map(call => call.headers['x-session-id']), [
    firstRoute, secondRoute, firstRoute, secondRoute, firstRoute,
  ]);
  assert.match(calls[2].body.messages[0].content, /Active rule: old/);
  assert.match(calls[2].body.messages.at(-1).content, /Active rule: new/);
  assert.match(calls[3].body.messages[0].content, /Active rule: other/);
  assert.match(calls[4].body.messages[0].content, /Active rule: old/);
  assert.deepEqual(calls[4].body.messages.slice(0, calls[2].body.messages.length), calls[2].body.messages);
  assert.doesNotMatch(calls[4].body.messages.at(-1).content, /System instructions update/);
  const untrusted = sessionInstruction(state, firstId, 'old');
  untrusted.parts[0].text = untrusted.parts[0].text.replace('Artifact Directory Path:', 'Unknown Path:');
  await send(firstId, 'old', { systemInstruction: untrusted });
  assert.equal(calls.at(-1).headers['x-session-id'], undefined);
  const secondRuntime = await separateRuntime(t, state, connection);
  const previousCalls = calls.length;
  await Promise.all([
    send(firstId, 'new', { contents: turn3 }),
    send(secondId, 'other', { systemInstruction: sessionInstruction(state, secondId, 'other'), currentRuntime: secondRuntime }),
  ]);
  assert.deepEqual(calls.slice(previousCalls).map(call => call.headers['x-session-id']).sort(),
    [firstRoute, secondRoute].sort());
  await secondRuntime.close();
});

test('independent CLI runtime uses its configured provider for tool calls', async t => {
  const { start } = localFixture(t);
  const calls = [];
  const provider = await serve(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    calls.push({ headers: req.headers, body: JSON.parse(Buffer.concat(bytes)) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (calls.length === 1) {
      res.end(events([
        { choices: [{ index: 0, delta: { tool_calls: [{
          index: 0, id: 'call_read', function: { name: 'read_file', arguments: '{"Path":"fixture.txt"}' },
        }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ]));
      return;
    }
    res.end(events([
      { choices: [{ index: 0, delta: { content: 'Received file contents' }, finish_reason: 'stop' }] },
    ]));
  });
  t.after(() => provider.close());
  const connection = {
    id: '12345678-abcd-4000-8000-123456789abc',
    model: 'runtime-test',
    baseUrl: provider.url + '/v1',
    apiKey: 'fixture-provider-key',
  };
  const runtime = await start({
    listConnections: () => [connection],
    getConnection: async id => {
      assert.equal(id, connection.id);
      return connection;
    },
  });
  const endpoint = `http://127.0.0.1:${runtime.port}`;
  const headers = { 'x-goog-api-key': runtime.key };
  assert.equal((await fetch(endpoint + '/models')).status, 401);
  const catalogue = await fetch(endpoint + '/models', { headers }).then(response => response.json());
  assert.equal(catalogue.models[0].id, 'agy-ext-12345678abcd');
  const generate = contents => fetch(endpoint + '/v1beta/models/agy-ext-12345678abcd:streamGenerateContent', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      contents,
      tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT' } }] }],
    }),
  }).then(response => response.text());
  const input = { role: 'user', parts: [{ text: 'Read the file' }] };
  const [call] = replyParts(await generate([input]));
  assert.equal(call.functionCall.name, 'read_file');
  const output = { role: 'user', parts: [{ functionResponse: {
    id: 'call_read', name: 'read_file', response: { text: 'fixture contents' },
  } }] };
  assert.match(await generate([input, { role: 'model', parts: [call] }, output]), /Received file contents/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.messages.at(-1).content, '{"text":"fixture contents"}');
  assert.equal(calls[0].headers.authorization, 'Bearer fixture-provider-key');
  assert.equal(calls[0].headers['x-goog-api-key'], undefined);
});

test('closing the runtime cancels an active provider request', async t => {
  const state = stateDirectory(t);
  let notifyClosed;
  const providerClosed = new Promise(resolve => { notifyClosed = resolve; });
  const provider = await serve(async (req, res) => {
    for await (const _ of req) { /* Consume the request before starting the stream. */ }
    res.once('close', notifyClosed);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(events([{ choices: [{ index: 0, delta: { content: 'partial' } }] }]).replace('data: [DONE]\n\n', ''));
  });
  t.after(() => provider.close());
  const connection = { id: '12345678-abcd', model: 'runtime-test', baseUrl: provider.url + '/v1' };
  const runtime = await startCliRuntime({ listConnections: () => [connection], getConnection: async () => connection }, state);
  const endpoint = `http://127.0.0.1:${runtime.port}/v1beta/models/agy-ext-12345678abcd:streamGenerateContent`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'x-goog-api-key': runtime.key },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }),
  });
  const reader = response.body.getReader();
  await reader.read();
  const unfinished = assert.rejects(reader.read());
  await runtime.close();
  await unfinished;
  await providerClosed;
  await assert.rejects(fetch(endpoint));
});

async function concurrentCliState(t, mode) {
  const state = stateDirectory(t);
  const calls = [];
  const provider = await serve(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    calls.push(JSON.parse(Buffer.concat(bytes)));
    const index = calls.length;
    const output = index <= 2 ? [
      { type: 'reasoning', encrypted_content: 'private-reasoning-' + index },
      { type: 'function_call', call_id: 'call_' + index, name: 'read_file', arguments: '{"Path":"fixture.txt"}' },
    ] : [{ type: 'message', content: [{ type: 'output_text', text: 'Done' }] }];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events([
      { type: 'response.completed', response: { status: 'completed', output } },
    ]));
  });
  t.after(() => provider.close());
  const connection = { id: '12345678-abcd', model: 'runtime-test', baseUrl: provider.url + '/v1', wireApi: 'responses' };
  const [first, second] = await Promise.all([
    separateRuntime(t, state, connection, mode),
    separateRuntime(t, state, connection, mode),
  ]);
  async function send(runtime, session, names, contents) {
    const model = 'agy-ext-12345678abcd';
    const tools = [{ functionDeclarations: names.map(name => ({ name, parameters: { type: 'OBJECT' } })) }];
    const request = { contents, tools };
    const options = { method: 'POST', headers: { 'content-type': 'application/json' } };
    let url;
    if (mode === 'local') {
      url = `http://127.0.0.1:${runtime.port}/v1beta/models/${model}:streamGenerateContent`;
      options.headers['x-goog-api-key'] = runtime.key;
      const conversation = { a: '11111111-1111-4111-8111-111111111111', b: '22222222-2222-4222-8222-222222222222',
        'new-session': '33333333-3333-4333-8333-333333333333' }[session];
      options.body = JSON.stringify({ ...request, systemInstruction: sessionInstruction(state, conversation, 'fixture') });
    } else {
      url = runtime.url + '/v1internal:streamGenerateContent';
      options.body = JSON.stringify({ model, request: { ...request, sessionId: session } });
    }
    const response = await fetch(url, options);
    const stream = await response.text();
    assert.equal(response.status, 200, stream);
    return stream;
  }
  const user = { role: 'user', parts: [{ text: 'Read a file' }] };
  const [firstResponse, secondResponse] = await Promise.all([
    send(first, 'a', ['read_file', 'first_tool'], [user]),
    send(second, 'b', ['read_file', 'second_tool'], [user]),
  ]);
  const [firstCall] = replyParts(firstResponse);
  const [secondCall] = replyParts(secondResponse);
  if (mode === 'local') assert.notEqual(firstCall.thoughtSignature, secondCall.thoughtSignature);
  await Promise.all([first.close(), second.close()]);

  const resumed = await separateRuntime(t, state, connection, mode);
  for (const [index, call] of [firstCall, secondCall].entries()) {
    const callNumber = Number(call.functionCall.id.split('_').at(-1));
    const result = { role: 'user', parts: [{ functionResponse: {
      id: call.functionCall.id, name: 'read_file', response: { text: 'file contents' },
    } }] };
    await send(resumed, index === 0 ? 'a' : 'b', ['read_file'], [user, { role: 'model', parts: [call] }, result]);
    assert.ok(calls[index + 2].input.some(item =>
      item.type === 'reasoning' && item.encrypted_content === 'private-reasoning-' + callNumber));
    const expected = [index === 0 ? 'first_tool' : 'second_tool', 'read_file'].sort();
    assert.deepEqual(calls[callNumber - 1].tools.map(tool => tool.name).sort(), expected);
    assert.deepEqual(calls[index + 2].tools.map(tool => tool.name).sort(), expected);
  }
  await send(resumed, 'new-session', ['read_file'], [user]);
  assert.deepEqual(calls.at(-1).tools.map(tool => tool.name), ['read_file']);
  await resumed.close();
}

for (const mode of ['google', 'local']) {
  test(`${mode} CLI processes keep tools isolated per session and replay both reasoning histories after restart`, t => concurrentCliState(t, mode));
}

test('concurrent Google CLI catalogues keep separate model numbers across terminals', async t => {
  const state = stateDirectory(t);
  const origin = await serve((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ models: {}, groupedModels: {}, agentModelSorts: [] }));
  });
  t.after(() => origin.close());
  const clients = await Promise.all(['first', 'second'].map(id => separateRuntime(t, state, {
    id, model: 'fixture-' + id, baseUrl: origin.url + '/v1', effortOverride: [],
  }, 'google')));
  async function modelNumber(client, id) {
    const response = await fetch(client.url + '/v1internal:fetchAvailableModels', { method: 'POST' });
    const { models } = await response.json();
    return models['agy-ext-' + id].model;
  }
  const [first, second] = await Promise.all([modelNumber(clients[0], 'first'), modelNumber(clients[1], 'second')]);
  assert.notEqual(first, second);
  assert.equal(await modelNumber(clients[0], 'first'), first);
  assert.equal(await modelNumber(clients[1], 'second'), second);
  await Promise.all(clients.map(client => client.close()));
});

test('local CLI inventory tracks completed, failed and interrupted requests without saving payloads', async t => {
  const state = stateDirectory(t);
  const directory = path.join(state, 'request-inventories');
  const privateText = 'private-prompt-marker';
  const privateError = 'private-upstream-error-marker';
  const privateQuery = 'private-query-value-marker';
  const privateKey = 'private-provider-key-marker';
  let calls = 0;
  let failStream;
  const firstChunk = { choices: [{ index: 0, delta: { content: 'hello' } }] };
  const provider = await serve(async (req, res) => {
    for await (const _ of req) { /* Wait until the provider receives the full request. */ }
    calls++;
    if (calls === 2) {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: privateError } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (calls === 1) {
      res.end(events([
        { choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }] },
        { usage: { prompt_tokens: 20, prompt_tokens_details: { cached_tokens: 10 } } },
      ]));
      return;
    }
    res.write(`data: ${JSON.stringify(firstChunk)}\n\n`);
    failStream = () => res.end(events([{ error: { message: privateError } }]));
  });
  t.after(() => provider.close());
  const row = { id: 'work', model: 'fixture', baseUrl: provider.url + '/v1', apiKey: privateKey };
  const start = () => startCliRuntime({ listConnections: () => [row], getConnection: async () => row }, state);
  const idle = await start();
  await idle.close();
  assert.equal(fs.existsSync(directory), false);

  const runtime = await start();
  let closed = false;
  t.after(() => { if (!closed) return runtime.close(); });
  const origin = `http://127.0.0.1:${runtime.port}`;
  const model = 'agy-ext-work';
  const headers = { 'x-goog-api-key': runtime.key };
  const endpoint = origin + `/v1beta/models/127.0.0.1:${runtime.port}/models/${model}:streamGenerateContent?alt=${privateQuery}`;
  const send = () => fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: privateText }] }] }),
  });
  assert.equal((await fetch(origin + '/models')).status, 401);
  assert.equal((await fetch(origin + '/untracked', { headers })).status, 404);
  assert.equal(fs.existsSync(directory), false);
  assert.equal((await fetch(origin + '/models', { headers })).status, 200);
  const success = await send();
  assert.equal(success.status, 200);
  await success.text();
  const failed = await send();
  assert.equal(failed.status, 400);
  await failed.text();

  const stream = await send();
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(), /hello/);
  reader.releaseLock();
  failStream();
  const errorFrame = (await streamText(stream.body)).trim();
  assert.match(errorFrame, /^data: /);
  const failure = JSON.parse(errorFrame.slice(6)).error;
  assert.equal(failure.code, 400);
  assert.equal(failure.status, 'FAILED_PRECONDITION');

  const interrupted = await send();
  assert.equal(interrupted.status, 200);
  await runtime.close();
  closed = true;
  const [runFolder] = fs.readdirSync(directory);
  const runPath = path.join(directory, runFolder);
  const inventoryText = fs.readFileSync(path.join(runPath, 'cloud-request-inventory.json'), 'utf8');
  const detailsText = fs.readFileSync(path.join(runPath, 'external-calls.jsonl'), 'utf8');
  const { requests } = JSON.parse(inventoryText);
  const [generation, catalogue] = requests;
  assert.equal(generation.path, `/agy-lab-external/v1beta/models/${model}:streamGenerateContent`);
  assert.deepEqual(generation.models, { [model]: 4 });
  assert.deepEqual(generation.statuses, { 200: 1, 400: 1, 'stream-error': 1, aborted: 1 });
  assert.deepEqual(generation.cache, { promptTokens: 20, cachedTokens: 10, hitRate: 0.5 });
  assert.deepEqual(generation.recentOutlines.at(-1), ['user: text']);
  assert.equal(catalogue.path, '/models');
  assert.deepEqual(catalogue.statuses, { 200: 1 });
  const details = detailsText.trim().split('\n').map(line => JSON.parse(line)).filter(line => line.model);
  assert.equal(details.length, 4);
  assert.equal(details.filter(call => call.failed).length, 2);
  for (const privateValue of [privateText, privateError, privateQuery, privateKey, runtime.key, `127.0.0.1:${runtime.port}`]) {
    assert.equal((inventoryText + detailsText).includes(privateValue), false);
  }
});

test('Google CLI offers its normal catalogue in both roles when experiments arrive first', async t => {
  const state = stateDirectory(t);
  const calls = [];
  const experimentsPath = '/v1internal:listExperiments';
  const cataloguePath = '/v1internal:fetchAvailableModels';
  const generationPath = '/v1internal:streamGenerateContent?alt=sse';
  const roleFlag = 'orchestrator-model-roles';
  const planner = 'gemini-planner';
  const executor = 'claude-executor';
  const extra = 'gemini-ordinary';
  const extraHigh = `${extra}-high-effort`;
  const extraLow = `${extra}-low`;
  const byom = 'gemini-byom';
  const virtual = 'gemini-pro-orchestrator-nested';
  const entry = model => ({ model });
  const catalogue = {
    models: {
      [planner]: entry('MODEL_PLANNER'), [executor]: entry('MODEL_EXECUTOR'),
      [extraHigh]: entry('MODEL_ORDINARY_HIGH'), [extraLow]: entry('MODEL_ORDINARY_LOW'),
      [byom]: entry('MODEL_GOOGLE_GEMINI_INTERNAL_BYOM'), [virtual]: entry('MODEL_VIRTUAL'),
      'disabled-model': { ...entry('MODEL_DISABLED'), disabled: true },
      'custom-model': { ...entry('MODEL_CUSTOM'), modelProvider: 'Custom' },
      'background-only': entry('MODEL_BACKGROUND'),
    },
    agentModelSorts: [{ groups: [
      { modelIds: [planner, executor, extraHigh, byom, virtual, 'disabled-model', 'custom-model', 'missing-from-catalogue'] },
      { modelIds: [extraLow] },
    ] }],
  };
  const auth = 'Bearer fixture-account';
  const project = 'fixture-project';
  const originalRoles = { orchestrators: [planner], executors: [executor] };
  let roleSelection = true;
  let catalogueStatus = 200;
  const upstreamFailure = 'private upstream response fixture';
  const origin = await serve(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    calls.push({ path: req.url, method: req.method, authorization: req.headers.authorization, body });
    if (req.url === cataloguePath) {
      res.writeHead(catalogueStatus, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(gzipSync(catalogueStatus === 200 ? JSON.stringify(catalogue) : upstreamFailure));
    } else if (req.url.startsWith(experimentsPath)) {
      res.end(JSON.stringify({ flags: [
        { name: 'enable-orchestrator-model-selection', boolValue: roleSelection },
        { name: roleFlag, stringValue: JSON.stringify(originalRoles) },
        { name: 'unrelated', boolValue: true },
      ] }));
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: native\n\n');
    }
  });
  t.after(() => origin.close());
  const connection = { id: 'external', model: 'coder', baseUrl: 'http://127.0.0.1:1/v1', effortOverride: [] };
  const labModel = 'agy-ext-external';
  const runtime = await startCliCloudProxy({ listConnections: () => [connection] }, state, origin.url);
  const post = (endpoint, body) => fetch(runtime.url + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body,
  });
  const experimentsBody = JSON.stringify({ project, metadata: { duetProject: project, unrelated: 'experiment-only' } });
  const poll = async (body = experimentsBody) => {
    const result = await post(experimentsPath + '?experimentOnly=yes', body);
    assert.equal(result.status, 200);
    return (await result.json()).flags;
  };
  try {
    const [enabled, roles, unrelated] = await poll();
    assert.equal(enabled.boolValue, true);
    assert.deepEqual(JSON.parse(roles.stringValue), {
      orchestrators: [planner, labModel, executor, extra],
      executors: [executor, labModel, planner, extra],
    });
    assert.deepEqual(unrelated, { name: 'unrelated', boolValue: true });
    assert.deepEqual(calls, [
      { path: experimentsPath + '?experimentOnly=yes', method: 'POST', authorization: auth, body: experimentsBody },
      { path: cataloguePath, method: 'POST', authorization: auth, body: JSON.stringify({ project }) },
    ]);

    const nativeBody = ` {"model":"${extraHigh}","request":{}} `;
    assert.equal(await (await post(generationPath, nativeBody)).text(), 'data: native\n\n');
    assert.deepEqual(calls.at(-1), { path: generationPath, method: 'POST', authorization: auth, body: nativeBody });

    const catalogueReply = await (await post(cataloguePath, JSON.stringify({ project }))).json();
    assert.deepEqual(catalogueReply.models[extraHigh], catalogue.models[extraHigh]);
    assert.ok(catalogueReply.models[labModel]);

    const diagnostic = t.mock.method(console, 'error', () => {});
    catalogueStatus = 503;
    const fallback = { orchestrators: [planner, labModel], executors: [executor, labModel] };
    assert.deepEqual(JSON.parse((await poll())[1].stringValue), fallback);
    assert.equal(calls.at(-1).path, cataloguePath);
    const [failure] = diagnostic.mock.calls.at(-1).arguments;
    assert.match(failure, /HTTP 503/);
    for (const value of [project, auth, upstreamFailure]) assert.ok(!failure.includes(value));

    const beforeMissingProject = calls.length;
    assert.deepEqual(JSON.parse((await poll('{}'))[1].stringValue), fallback);
    assert.equal(calls.length, beforeMissingProject + 1);
    assert.match(diagnostic.mock.calls.at(-1).arguments[0], /缺少 Google 项目/);

    roleSelection = false;
    const before = calls.length;
    const [disabled, disabledRoles] = await poll();
    assert.equal(disabled.boolValue, false);
    assert.deepEqual(JSON.parse(disabledRoles.stringValue), fallback);
    assert.equal(calls.length, before + 1);
  } finally {
    await runtime.close();
  }
  const directory = path.join(state, 'request-inventories');
  const [runId] = fs.readdirSync(directory);
  const inventory = JSON.parse(fs.readFileSync(path.join(directory, runId, 'cloud-request-inventory.json'), 'utf8'));
  assert.deepEqual(inventory.requests.find(entry => entry.path === cataloguePath).statuses, { 200: 2, 503: 1 });
});

test('Google CLI keeps parallel request histories separate and prunes only finished runs', async t => {
  const state = stateDirectory(t);
  const directory = path.join(state, 'request-inventories');
  const summary = 'cloud-request-inventory.json';
  const calls = 'external-calls.jsonl';
  fs.writeFileSync(path.join(state, summary), 'legacy summary');
  fs.writeFileSync(path.join(state, calls), 'legacy calls');
  const provider = await serve(async (req, res) => {
    for await (const _ of req) { /* Consume the request before starting the stream. */ }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }]));
  });
  t.after(() => provider.close());
  const connection = id => ({ id, model: id, baseUrl: provider.url + '/v1' });
  const start = id => {
    const row = connection(id);
    return startCliCloudProxy({ listConnections: () => [row], getConnection: async () => row }, state, provider.url);
  };
  const send = async (runtime, id) => {
    const response = await fetch(runtime.url + '/v1internal:streamGenerateContent', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'agy-ext-' + id,
        request: { contents: [{ role: 'user', parts: [{ text: 'fixture' }] }] },
      }),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /"text":"ok"/);
  };
  const first = await start('first');
  let firstClosed = false;
  t.after(() => { if (!firstClosed) return first.close(); });
  const idle = await separateRuntime(t, state, connection('idle'), 'google');
  await idle.close();
  assert.equal(fs.existsSync(directory), false);
  await send(first, 'first');
  const [firstFolder] = fs.readdirSync(directory);

  const second = await separateRuntime(t, state, connection('second'), 'google');
  await send(second, 'second');
  await second.close();
  const [secondFolder] = fs.readdirSync(directory).filter(entry => entry !== firstFolder);
  const checkFiles = (folder, id) => {
    const output = JSON.parse(fs.readFileSync(path.join(directory, folder, summary), 'utf8'));
    assert.deepEqual(output.requests[0].models, { ['agy-ext-' + id]: 1 });
    const entries = fs.readFileSync(path.join(directory, folder, calls), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(entries.filter(entry => entry.model).map(entry => entry.model), ['agy-ext-' + id]);
  };
  checkFiles(secondFolder, 'second');
  for (let index = 0; index < 10; index++) {
    const runtime = await start('short');
    try { await send(runtime, 'short'); } finally { await runtime.close(); }
  }
  assert.equal(fs.readdirSync(directory).length, 11);
  assert.equal(fs.existsSync(path.join(directory, secondFolder)), false);
  await first.close();
  firstClosed = true;
  checkFiles(firstFolder, 'first');
  assert.equal(fs.readdirSync(directory).length, 10);
  assert.equal(fs.readFileSync(path.join(state, summary), 'utf8'), 'legacy summary');
  assert.equal(fs.readFileSync(path.join(state, calls), 'utf8'), 'legacy calls');
});

test('existing local reasoning references survive when session routing is introduced', async t => {
  const state = stateDirectory(t);
  const calls = [];
  const provider = await serve(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    calls.push(JSON.parse(Buffer.concat(bytes)));
    const output = calls.length === 1 ? [
      { type: 'reasoning', encrypted_content: 'existing-private-reasoning' },
      { type: 'function_call', call_id: 'call_existing', name: 'read_file', arguments: '{}' },
    ] : [{ type: 'message', content: [{ type: 'output_text', text: 'Done' }] }];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events([{ type: 'response.completed', response: { status: 'completed', output } }]));
  });
  t.after(() => provider.close());
  const connection = { id: '12345678-abcd', model: 'runtime-test', baseUrl: provider.url + '/v1', wireApi: 'responses' };
  const send = (runtime, body) => fetch(
    `http://127.0.0.1:${runtime.port}/v1beta/models/agy-ext-12345678abcd:streamGenerateContent`,
    { method: 'POST', headers: { 'x-goog-api-key': runtime.key }, body: JSON.stringify(body) },
  ).then(response => response.text());
  const user = { role: 'user', parts: [{ text: 'Read a file' }] };
  const oldRuntime = await separateRuntime(t, state, connection);
  const [call] = replyParts(await send(oldRuntime, { contents: [user] }));
  await oldRuntime.close();
  const resumed = await separateRuntime(t, state, connection);
  const result = { role: 'user', parts: [{ functionResponse: {
    id: call.functionCall.id, name: 'read_file', response: { text: 'file contents' },
  } }] };
  await send(resumed, {
    systemInstruction: sessionInstruction(state, '11111111-1111-4111-8111-111111111111', 'new'),
    contents: [user, { role: 'model', parts: [call] }, result],
  });
  assert.ok(calls[1].input.some(item =>
    item.type === 'reasoning' && item.encrypted_content === 'existing-private-reasoning'));
  await resumed.close();
});

test('official CLI uses the same cache route when continuing or resuming a session', {
  skip: !process.env.AGY_TEST_CLI || process.platform === 'win32', timeout: 90000,
}, async t => {
  const { state, start } = localFixture(t);
  const calls = [];
  const provider = await serve(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    calls.push({ headers: req.headers, body: JSON.parse(Buffer.concat(bytes)) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }]));
  });
  t.after(() => provider.close());
  const connection = { id: '12345678-abcd', model: 'runtime-test', baseUrl: provider.url + '/v1' };
  const runtime = await start({ listConnections: () => [connection], getConnection: async () => connection });
  const id = 'agy-ext-12345678abcd';
  const config = path.join(state, 'settings.json');
  fs.writeFileSync(config, JSON.stringify({
    modelProvider: 'gemini',
    customModelsConfig: { customModels: {
      [id]: { modelName: `gemini-api://127.0.0.1:${runtime.port}/models/${id}`, label: 'Runtime test' },
    } },
  }));
  const env = {
    PATH: process.env.PATH, HOME: state, TMPDIR: state, USERPROFILE: state,
    NO_PROXY: '127.0.0.1,localhost', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
    GEMINI_API_KEY: runtime.key, GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${runtime.port}`,
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  };
  const base = ['--gemini_dir', path.join(state, 'gemini'), '--app_data_dir', 'agy-lab-cli',
    '--settings', config, '--model', id];
  const invoke = (flags, prompt) => run(process.env.AGY_TEST_CLI, [...base, ...flags, '-p', prompt], {
    cwd: state, env, timeout: 30000,
  });
  await invoke([], 'First session');
  await invoke([], 'Second session');
  const ids = calls.slice(0, 2).map(call =>
    /^Conversation ID: ([0-9a-f-]{36})$/m.exec(call.body.messages[0].content)?.[1]);
  assert.ok(ids[0]);
  assert.ok(ids[1]);
  assert.notEqual(ids[0], ids[1]);
  await invoke(['--conversation', ids[0]], 'Resume first session');
  await invoke(['--resume', ids[1]], 'Resume second session');
  await invoke(['--continue'], 'Continue second session');
  assert.equal(calls.length, 5);
  const firstRoute = calls[0].headers['x-session-id'];
  const secondRoute = calls[1].headers['x-session-id'];
  assert.ok(firstRoute);
  assert.ok(secondRoute);
  assert.notEqual(firstRoute, secondRoute);
  assert.deepEqual(calls.map(call => call.headers['x-session-id']), [
    firstRoute, secondRoute, firstRoute, secondRoute, secondRoute,
  ]);
});

test('official CLI executes a tool within the independent runtime', {
  skip: !process.env.AGY_TEST_CLI || process.platform === 'win32', timeout: 45000,
}, async t => {
  const { state, start } = localFixture(t);
  const fixture = path.join(state, 'fixture.txt');
  fs.writeFileSync(fixture, 'standalone cli file');
  const calls = [];
  const provider = await serve(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    calls.push(JSON.parse(Buffer.concat(bytes)));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (calls.length === 1) {
      const tool = { index: 0, id: 'call_read', function: {
        name: 'read_file', arguments: JSON.stringify({ Path: fixture }),
      } };
      res.end(events([
        { choices: [{ index: 0, delta: { tool_calls: [tool] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ]));
    } else {
      res.end(events([{ choices: [{ index: 0, delta: { content: 'STANDALONE_CLI_OK' }, finish_reason: 'stop' }] }]));
    }
  });
  t.after(() => provider.close());
  const connection = { id: '12345678-abcd', model: 'runtime-test', baseUrl: provider.url + '/v1' };
  const runtime = await start({ listConnections: () => [connection], getConnection: async () => connection });
  const id = 'agy-ext-12345678abcd';
  const config = path.join(state, 'settings.json');
  fs.writeFileSync(config, JSON.stringify({
    modelProvider: 'gemini',
    customModelsConfig: { customModels: {
      [id]: { modelName: `gemini-api://127.0.0.1:${runtime.port}/models/${id}`, label: 'Runtime test' },
    } },
  }));
  const env = {
    PATH: process.env.PATH, HOME: state, TMPDIR: state, USERPROFILE: state,
    NO_PROXY: '127.0.0.1,localhost', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
    GEMINI_API_KEY: runtime.key, GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${runtime.port}`,
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  };
  const args = ['--gemini_dir', path.join(state, 'gemini'), '--app_data_dir', 'agy-lab-cli',
    '--settings', config, '--model', id, '-p', 'Read fixture.txt'];
  const { stdout } = await run(process.env.AGY_TEST_CLI, args, { cwd: state, env, timeout: 30000 });
  assert.match(stdout, /STANDALONE_CLI_OK/);
  assert.equal(calls.length, 2);
  assert.match(JSON.stringify(calls[1].messages), /standalone cli file/);
});


test('CLI prefix baseline and tool snapshot survive restarting the runtime process', async t => {
  const state = stateDirectory(t);
  const calls = [];
  const provider = await serve(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    calls.push({ body: JSON.parse(Buffer.concat(bytes)), headers: req.headers });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }]));
  });
  t.after(() => provider.close());
  const connection = { id: 'resume', model: 'fixture', baseUrl: provider.url + '/v1' };
  const conversation = '11111111-1111-4111-8111-111111111111';
  const send = async (runtime, rule, seed = false) => {
    const response = await fetch(`http://127.0.0.1:${runtime.port}/v1beta/models/agy-ext-resume:streamGenerateContent`, {
      method: 'POST', headers: { 'x-goog-api-key': runtime.key }, body: JSON.stringify({
        systemInstruction: sessionInstruction(state, seed ? '22222222-2222-4222-8222-222222222222' : conversation, rule),
        contents: [{ role: 'user', parts: [{ text: 'private-long-history' + 'x'.repeat(100000) }] }],
        tools: [{ functionDeclarations: [{ name: 'read_file' },
          ...(seed ? [{ name: 'seed_tool' }] : rule === 'old' ? [{ name: 'plugin_tool' }] : [])] }],
        ...(!seed && { toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['read_file'] } } }),
      }),
    });
    assert.equal(response.status, 200);
    await response.text();
  };
  const first = await separateRuntime(t, state, connection);
  // A separate CLI conversation cannot seed the tool snapshot for the conversation that resumes.
  await send(first, 'seed', true);
  assert.equal(calls.pop().body.tools.length, 2);
  await send(first, 'old');
  await send(first, 'new');
  await first.close();
  const resumed = await separateRuntime(t, state, connection);
  await send(resumed, 'new');
  await resumed.close();
  assert.equal(calls.length, 3);
  for (const call of calls.slice(1)) {
    assert.deepEqual(call.body.messages[0], calls[0].body.messages[0]);
    assert.equal(JSON.stringify(call.body.tools), JSON.stringify(calls[0].body.tools));
    assert.equal(call.headers['x-session-id'], calls[0].headers['x-session-id']);
  }
  assert.match(calls[0].body.messages[0].content, /do not call them: plugin_tool/);
  assert.doesNotMatch(JSON.stringify(calls), /seed_tool/);
  assert.equal(calls[1].body.messages.at(-1).content, calls[2].body.messages.at(-1).content);
  const saved = fs.readFileSync(path.join(state, 'native-prompt-sessions.json'), 'utf8');
  assert.doesNotMatch(saved, /private-long-history/);
});
