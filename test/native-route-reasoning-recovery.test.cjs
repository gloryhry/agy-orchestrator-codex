'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { generate } = require('../lab/provider.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const user = { role: 'user', parts: [{ text: 'read' }] };
const call = id => ({ functionCall: { name: 'read_file', id, args: {} } });
const result = id => ({ functionResponse: { name: 'read_file', id, response: { output: 'ok' } } });
const history = [user, { role: 'model', parts: [call('a')] }, { role: 'model', parts: [result('a')] }];
const prompt = '请根据以上工具结果继续完成任务。';
const missing = 'The reasoning_text in the thinking mode must be passed back to the API.';

function fixture(run = generate) {
  const connection = { id: '0f1e2d3c-4b5a-4968-8776-655443322110', model: 'deepseek/deepseek-v4',
    baseUrl: 'https://example.test', apiKey: 'fixture-api-key' };
  const route = createNativeRoute({ listConnections: () => [connection], getConnection: () => connection,
    signatures: { track: () => ({ conceal() {} }) }, generate: run });
  async function send(contents, sessionId = 's', effort = 'high') {
    const variants = variantsFor(connection);
    const model = (variants.find(v => v.effort === effort) || variants[0]).id;
    const response = {
      on() {}, writeHead(status) { this.status = status; this.headersSent = true; },
      write() { return true; }, end(body) { this.body = body; },
    };
    const stats = await route.handle({ model, request: { sessionId, contents } }, response);
    return { response, stats };
  }
  return { connection, send };
}

test('planner results get a new turn without changing history, including mixed parallel ownership', async () => {
  const requests = [];
  const { send, connection } = fixture(async ({ request, onChunk }) => {
    requests.push(request.contents);
    if (requests.length === 1) await onChunk({ candidates: [{ content: { parts: [call('a')] } }] });
  });
  await send([user]);
  await send(history);
  assert.deepEqual(requests.at(-1), history);
  await send([...history, { role: 'model', parts: [result('planner')] }]);
  assert.equal(requests.at(-1).at(-1).parts[0].text, prompt);
  await send(history, 'other-session');
  assert.equal(requests.at(-1).at(-1).parts[0].text, prompt);
  connection.apiKey = 'different-key';
  await send(history);
  assert.equal(requests.at(-1).at(-1).parts[0].text, prompt);
  assert.equal(history.length, 3);
});

test('gateway lost its own reasoning: retry once before output and keep tool pairing on the wire', async t => {
  const requests = [];
  const { send } = fixture();
  mockUpstream(t, async (_url, options) => {
    requests.push(JSON.parse(options.body).messages);
    if (requests.length === 2) return Response.json({ error: { message: missing } }, { status: 400 });
    const tool = requests.length === 1;
    const delta = tool ? { tool_calls: [{ index: 0, id: 'a', function: { name: 'read_file', arguments: '{}' } }] }
      : { content: 'done' };
    const choices = [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }];
    return new Response('data: ' + JSON.stringify({ choices }) + '\n\ndata: [DONE]\n\n');
  });
  await send([user]);
  const { response, stats } = await send(history);
  assert.equal(response.status, 200);
  assert.equal(stats.postAttempts, 2);
  assert.equal(stats.generations, 2);
  assert.equal(requests[1].at(-1).role, 'tool');
  assert.deepEqual(requests[2], [...requests[1], { role: 'user', content: prompt }]);
});

test('never replay after output or for unrelated errors, and surface a second refusal', async t => {
  for (const [message, status, output, attempts] of [
    ['Missing reasoning_content in tool call', 400, false, 2],
    [missing, 429, false, 1], ['invalid tool schema', 400, false, 1], [missing, 400, true, 1],
  ]) await t.test(message + status + output, async () => {
    let count = 0;
    const { send } = fixture(async ({ request, onChunk }) => {
      if (request.contents.length === 1) return onChunk({ candidates: [{ content: { parts: [call('a')] } }] });
      count++;
      if (output) await onChunk({ candidates: [{ content: { parts: [call('b')] } }] });
      throw Object.assign(new Error(message), { httpStatus: status });
    });
    await send([user]);
    const { response, stats } = await send(history);
    assert.equal(count, attempts);
    assert.equal(stats.failed, true);
    assert.ok(response.body.includes(message));
  });
});

test('leave other models, protocols, disabled thinking and existing user follow-ups unchanged', async () => {
  let seen;
  const { connection, send } = fixture(async ({ request }) => { seen = request.contents; });
  await send(history, 's', 'none');
  assert.deepEqual(seen, history);
  await send([...history, user]);
  assert.deepEqual(seen, [...history, user]);
  connection.wireApi = 'responses';
  await send(history);
  assert.deepEqual(seen, history);
  connection.wireApi = 'chat';
  connection.model = 'other-model';
  await send(history);
  assert.deepEqual(seen, history);
});

test('an already bridged planner result never adds another turn or retries the refusal', async () => {
  const requests = [];
  const { send } = fixture(async ({ request }) => {
    requests.push(request.contents);
    throw Object.assign(new Error(missing), { httpStatus: 400 });
  });
  const { response } = await send(history);
  assert.equal(response.status, 400);
  assert.deepEqual(requests, [[...history, { role: 'user', parts: [{ text: prompt }] }]]);
});

test('an ID alone identifies a known DeepSeek call but a conflicting name does not', async () => {
  let seen;
  const { send } = fixture(async ({ request, onChunk }) => {
    seen = request.contents;
    if (seen.length === 1) await onChunk({ candidates: [{ content: { parts: [call('a')] } }] });
  });
  await send([user]);
  const contents = structuredClone(history);
  const response = contents.at(-1).parts[0].functionResponse;
  delete response.name;
  await send(contents);
  assert.deepEqual(seen, contents);
  response.name = 'another_tool';
  await send(contents);
  assert.equal(seen.at(-1).parts[0].text, prompt);
});
