'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createCliHandler } = require('../lab/cli-gemini.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { SignatureStore, CLI_SIGNATURE_PREFIX, PLACEHOLDER_SIGNATURE } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { generate } = require('../lab/provider.cjs');

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function fixture(context, { toolOnFirst = false, responses = false, maxRequestBody } = {}) {
  const calls = [];
  const provider = await listen(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({ headers: request.headers, body: JSON.parse(Buffer.concat(chunks)) });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (responses) {
      const output = calls.length === 1 ? [
        { type: 'reasoning', encrypted_content: 'provider-private-reasoning' },
        { type: 'function_call', call_id: 'call_fixture', name: 'read_file', arguments: '{"Path":"fixture.txt"}' },
      ] : [];
      const events = [
        ...(calls.length === 1 ? [] : [{ type: 'response.output_text.delta', delta: 'Hello from Lab' }]),
        { type: 'response.completed', response: { status: 'completed', output } },
      ];
      response.end(events.map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n');
      return;
    }
    if (toolOnFirst && calls.length === 1) {
      const events = [
        { choices: [{ index: 0, delta: { tool_calls: [{
          index: 0, id: 'call_fixture', function: { name: 'read_file', arguments: '{"Path":"fixture.txt"}' },
        }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ];
      response.end(events.map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n');
      return;
    }
    response.end([
      { choices: [{ index: 0, delta: { content: 'Hello from Lab' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
    ].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n');
  });
  const connection = {
    id: '12345678-abcd-4000-8000-123456789abc', model: 'external-model',
    baseUrl: provider.url + '/v1', contextTokens: 32000, ...(responses ? { wireApi: 'responses' } : {}),
  };
  const otherConnection = { ...connection, id: 'abcdef12-3456-4000-8000-123456789abc', model: 'other-model' };
  const listConnections = () => responses ? [connection, otherConnection] : [connection];
  const route = createNativeRoute({
    listConnections,
    getConnection: async id => ({ ...listConnections().find(item => item.id === id), apiKey: 'provider-test-key' }),
    generate, signatures: new SignatureStore(), stability: new PromptStability(),
  });
  const cli = await listen(createCliHandler({ route, listConnections, token: 'cli-test-key', maxRequestBody }));
  context.after(async () => {
    for (const { server } of [cli, provider]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
  return { ...cli, calls, providerUrl: provider.url, route };
}

test('lists only Lab models for the local capability key', async context => {
  const { url, providerUrl } = await fixture(context);
  const headers = { 'x-goog-api-key': 'cli-test-key' };
  const models = await fetch(url + '/models', { headers }).then(response => response.json());
  assert.deepEqual(models.models, [{
    id: 'agy-ext-12345678abcd', label: 'external-model · ' + new URL(providerUrl).host,
    contextTokens: 32000,
  }]);
  assert.equal((await fetch(url + '/models')).status, 401);
  assert.equal((await fetch(url + '/models', { headers: { ...headers, authorization: 'Bearer unrelated' } })).status, 401);
  assert.equal((await fetch(url + '/v1beta/models/gemini:streamGenerateContent', {
    method: 'POST', headers, body: '{}',
  })).status, 404);
});

test('rejects an oversized CLI generation before calling the model route', async context => {
  const { url, route } = await fixture(context, { maxRequestBody: 1024 });
  const handle = context.mock.method(route, 'handle');
  const response = await fetch(url + '/v1beta/models/agy-ext-12345678abcd:streamGenerateContent', {
    method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key', 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: 'x'.repeat(2048) }] }] }),
  });
  assert.equal(response.status, 413);
  assert.equal(response.headers.get('connection'), 'close');
  assert.deepEqual(await response.json(), { error: { code: 413, message: 'Request body exceeds the proxy limit' } });
  assert.equal(handle.mock.callCount(), 0);
});

test('replays private Responses reasoning only for the matching connection and call history', async context => {
  const { url, calls } = await fixture(context, { responses: true });
  const send = (id, contents) => fetch(url + `/v1beta/models/${id}:streamGenerateContent?alt=sse`, {
    method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key' },
    body: JSON.stringify({ contents }),
  });
  const user = { role: 'user', parts: [{ text: 'Read fixture.txt' }] };
  const first = await send('agy-ext-12345678abcd', [user]);
  const output = await first.text();
  const events = output.trim().split(/\r?\n\r?\n/).map(event => JSON.parse(event.slice('data: '.length)));
  const part = events.flatMap(event => event.candidates?.[0]?.content?.parts || [])
    .find(value => value.functionCall);
  assert.ok(Buffer.from(part.thoughtSignature, 'base64').toString().startsWith(CLI_SIGNATURE_PREFIX));
  assert.doesNotMatch(output, /provider-private-reasoning/);
  const result = { role: 'user', parts: [{
    functionResponse: { id: 'call_fixture', name: 'read_file', response: { text: 'file contents' } },
  }] };
  const history = [user, { role: 'model', parts: [part] }, result];
  assert.equal((await send('agy-ext-12345678abcd', history)).status, 200);
  assert.ok(calls[1].body.input.some(item => item.type === 'reasoning' && item.encrypted_content === 'provider-private-reasoning'));

  const changed = structuredClone(history);
  changed[0].parts[0].text = 'A different conversation';
  assert.equal((await send('agy-ext-12345678abcd', changed)).status, 200);
  assert.equal(calls[2].body.input.some(item => item.type === 'reasoning'), false);
  assert.equal((await send('agy-ext-abcdef123456', history)).status, 200);
  assert.equal(calls[3].body.input.some(item => item.type === 'reasoning'), false);

  const changedCall = structuredClone(history);
  changedCall[1].parts[0].functionCall.args.Path = 'other.txt';
  assert.equal((await send('agy-ext-12345678abcd', changedCall)).status, 200);
  assert.equal(calls[4].body.input.some(item => item.type === 'reasoning'), false);
});

test('keeps CLI and desktop tool catalogues separate for the same connection', async context => {
  const { url, calls, route } = await fixture(context);
  const requestFor = name => ({
    contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
    tools: [{ functionDeclarations: [{ name, parameters: { type: 'OBJECT', properties: {} } }] }],
  });
  const desktop = await listen((request, response) => route.handle({
    model: 'agy-ext-12345678abcd', request: requestFor('desktop_tool'),
  }, response));
  context.after(async () => {
    desktop.server.closeAllConnections();
    await new Promise(resolve => desktop.server.close(resolve));
  });
  const sendDesktop = () => fetch(desktop.url, { method: 'POST' }).then(response => response.text());
  const sendCli = () => fetch(url + '/v1beta/models/agy-ext-12345678abcd:streamGenerateContent', {
    method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key' },
    body: JSON.stringify(requestFor('cli_tool')),
  }).then(response => response.text());
  await sendDesktop();
  await sendCli();
  await sendDesktop();
  assert.deepEqual(calls.map(call => call.body.tools.map(tool => tool.function.name)), [
    ['desktop_tool'], ['cli_tool'], ['desktop_tool'],
  ]);
});

test('encodes tool signatures for Gemini REST and accepts the returned tool result', async context => {
  const { url, calls } = await fixture(context, { toolOnFirst: true });
  const endpoint = url + '/v1beta/models/agy-ext-12345678abcd:streamGenerateContent?alt=sse';
  const send = body => fetch(endpoint, {
    method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key' }, body: JSON.stringify(body),
  });
  const user = { role: 'user', parts: [{ text: 'Read fixture.txt' }] };
  const first = await send({ contents: [user] });
  const events = (await first.text()).trim().split(/\r?\n\r?\n/)
    .map(event => JSON.parse(event.slice('data: '.length)));
  const toolCall = events.flatMap(event => event.candidates?.[0]?.content?.parts || [])
    .find(part => part.functionCall);
  assert.equal(Buffer.from(toolCall.thoughtSignature, 'base64').toString(), PLACEHOLDER_SIGNATURE);
  const result = { role: 'user', parts: [{
    functionResponse: { id: 'call_fixture', name: 'read_file', response: { text: 'file contents' } },
  }] };
  const second = await send({ contents: [user, { role: 'model', parts: [toolCall] }, result] });
  assert.equal(second.status, 200);
  assert.match(await second.text(), /Hello from Lab/);
  assert.equal(calls[1].body.messages.at(-1).content, '{"text":"file contents"}');
});

test('accepts the CLI Gemini stream and sends an unwrapped response from the selected provider', async context => {
  const { url, calls } = await fixture(context);
  const pathname = '/v1beta/models/127.0.0.1:9876/models/agy-ext-12345678abcd:streamGenerateContent?alt=sse';
  const body = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] };
  const response = await fetch(url + pathname, {
    method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  const chunks = (await response.text()).trim().split(/\r?\n\r?\n/)
    .map(event => JSON.parse(event.slice('data: '.length)));
  assert.equal(chunks[0].candidates[0].content.parts[0].text, 'Hello from Lab');
  assert.equal(chunks[0].modelVersion, 'external-model');
  assert.equal(chunks.at(-1).usageMetadata.totalTokenCount, 5);
  assert.equal(chunks.at(-1).modelVersion, 'external-model');
  assert.equal(chunks[0].response, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.model, 'external-model');
  assert.equal(calls[0].headers.authorization, 'Bearer provider-test-key');
  assert.equal(calls[0].headers['x-goog-api-key'], undefined);
  assert.equal((await fetch(url + pathname, {
    method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key' }, body: 'not json',
  })).status, 400);
  for (const invalid of [
    { contents: [null] },
    { contents: [{ parts: null }] },
    { contents: [{ parts: [null] }] },
    { contents: [{ parts: [{ thoughtSignature: 42 }] }] },
  ]) {
    const invalidResponse = await fetch(url + pathname, {
      method: 'POST', headers: { 'x-goog-api-key': 'cli-test-key' }, body: JSON.stringify(invalid),
    });
    assert.equal(invalidResponse.status, 400);
  }
  assert.equal(calls.length, 1);
});


test('local CLI review traffic uses the configured reviewer while review-only connections stay hidden', async context => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { writeAutoReviewConfig, createAutoReviewController } = require('../lab/auto-review.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-review-'));
  const rows = [{ id: 'main', model: 'planner', baseUrl: 'https://example.test/v1', effortOverride: [] },
    { id: 'review', model: 'reviewer', baseUrl: 'https://example.test/v1', reviewOnly: true }];
  const listConnections = () => rows;
  const getConnection = async id => ({ ...rows.find(row => row.id === id), apiKey: 'provider-key' });
  writeAutoReviewConfig(directory, { mode: 'connection', connectionId: 'review' });
  const calls = [];
  const route = createNativeRoute({
    listConnections, getConnection, signatures: new SignatureStore(), stability: new PromptStability(),
    autoReview: createAutoReviewController({ directory, listConnections, getConnection }),
    generate: async ({ connection, onChunk }) => {
      calls.push(connection.model);
      await onChunk({ candidates: [{ content: { role: 'model', parts: [{ functionCall: {
        name: 'submit_verdict', args: { reversible: true, file_read_error: false, reason: 'read only' },
      } }] }, finishReason: 'STOP' }] });
    },
  });
  const cli = await listen(createCliHandler({ route, listConnections, token: 'cli-review-key' }));
  context.after(async () => {
    cli.server.closeAllConnections(); await new Promise(resolve => cli.server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const headers = { 'x-goog-api-key': 'cli-review-key' };
  const models = await fetch(cli.url + '/models', { headers }).then(response => response.json());
  assert.deepEqual(models.models.map(model => model.id), ['agy-ext-main']);
  const review = {
    systemInstruction: { parts: [{ text: 'You are a command safety adjudicator.' }] },
    tools: [{ functionDeclarations: [{ name: 'submit_verdict', parameters: { properties: { reversible: { type: 'BOOLEAN' } } } }] }],
    contents: [{ role: 'user', parts: [{ text: 'Classify command ls -la' }] }],
  };
  const response = await fetch(cli.url + '/v1beta/models/agy-ext-main:streamGenerateContent', {
    method: 'POST', headers, body: JSON.stringify(review),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /submit_verdict/);
  assert.deepEqual(calls, ['reviewer']);
});

test('local CLI Compact uses the configured model and appends a bare Gemini usage frame on the trigger round', async context => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createCompactController, writeCompactConfig } = require('../lab/compact-config.cjs');
  const { createCompactTracker } = require('../lab/compact-tracker.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-compact-'));
  const appDataDir = path.join(directory, 'gemini', 'agy-lab-cli');
  const rows = [{ id: 'main', model: 'planner', baseUrl: 'https://example.test/v1', effortOverride: [] },
    { id: 'summary', model: 'summarizer', baseUrl: 'https://example.test/v1', reviewOnly: true }];
  const listConnections = () => rows;
  const getConnection = async id => ({ ...rows.find(row => row.id === id), apiKey: 'provider-key' });
  writeCompactConfig(directory, { mode: 'connection', connectionId: 'summary', autoCompactEnabled: true, autoCompactThreshold: 2 });
  const calls = [];
  const compactTracker = createCompactTracker();
  const route = createNativeRoute({
    listConnections, getConnection, signatures: new SignatureStore(), stability: new PromptStability(),
    compact: createCompactController({ directory, listConnections, getConnection }), compactTracker,
    generate: async ({ connection, onChunk }) => {
      calls.push(connection.model);
      await onChunk({ candidates: [{ content: { role: 'model', parts: [{ text: `${connection.model} reply` }] }, finishReason: 'STOP' }] });
    },
  });
  const cli = await listen(createCliHandler({ route, listConnections, token: 'cli-compact-key', appDataDir }));
  context.after(async () => {
    cli.server.closeAllConnections(); await new Promise(resolve => cli.server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const conversation = '0f1e2d3c-4b5a-4968-8776-655443322110';
  const systemInstruction = { parts: [{ text: [
    `App Data Directory: ${appDataDir}`, `Conversation ID: ${conversation}`,
    `Artifact Directory Path: ${path.join(appDataDir, 'brain', conversation)}`,
  ].join('\n') }] };
  const send = text => fetch(cli.url + '/v1beta/models/agy-ext-main:streamGenerateContent', {
    method: 'POST', headers: { 'x-goog-api-key': 'cli-compact-key' },
    body: JSON.stringify({ systemInstruction, contents: [{ role: 'user', parts: [{ text }] }] }),
  }).then(response => response.text());
  assert.doesNotMatch(await send('first'), /usageMetadata/);
  const second = await send('second');
  const frames = second.split('\r\n\r\n').filter(Boolean).map(frame => JSON.parse(frame.replace(/^data: /, '')));
  assert.equal(frames.length, 2);
  assert.equal(frames[1].response, undefined, 'Gemini REST frames are bare chunks');
  assert.ok(frames[1].usageMetadata.promptTokenCount > 1_000_000);
  assert.equal(compactTracker.countOf(conversation, 'agy-ext-main'), 2);
  const summary = await send('Write a continuation summary for the future context window. Do not call any tools.');
  assert.match(summary, /summarizer reply/);
  assert.deepEqual(calls, ['planner', 'planner', 'summarizer']);
  assert.equal(compactTracker.countOf(conversation, 'agy-ext-main'), 0);
});
