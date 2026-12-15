'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const {
  COMPACT_CONFIG_FILE, createCompactController, defaultCompactConfig, hasCompactConfigActive,
  isCompactRequest, isCountableConversationRequest, parseCompactConfig, readCompactConfig, writeCompactConfig,
} = require('../lab/compact-config.cjs');
const { createCompactTracker, conversationKeyOf, FALLBACK_TRIGGER_TOKENS, TRIGGER_MARGIN } = require('../lab/compact-tracker.cjs');
const { probeCompactModel } = require('../lab/compact-probe.cjs');
const { runCompactCommand } = require('../lab/cli-compact.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { startCloudProxy } = require('../lab/cloud-proxy.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { generate: generateProvider } = require('../lab/provider.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const ACCOUNT = '11111111-2222-4333-8444-555555555555';

function tempDir(context) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-compact-test-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test('Compact config validates, defaults, and is written privately and atomically', context => {
  const dir = tempDir(context);
  assert.deepEqual(readCompactConfig(dir), defaultCompactConfig());
  assert.equal(hasCompactConfigActive(dir), false);
  assert.deepEqual(parseCompactConfig({ mode: 'default' }), { mode: 'default', autoCompactEnabled: false, autoCompactThreshold: 100 });
  for (const invalid of [
    null, [], { mode: 'other' }, { mode: 'connection' }, { mode: 'connection', connectionId: ' ' },
    { mode: 'default', autoCompactThreshold: 0 }, { mode: 'default', autoCompactThreshold: 10001 },
    { mode: 'default', autoCompactThreshold: 2.5 }, { mode: 'default', autoCompactEnabled: 'yes' },
    { mode: 'connection', connectionId: 'a', effort: 'huge' }, { mode: 'connection', connectionId: 'a', accountId: 'bad' },
  ]) assert.throws(() => parseCompactConfig(invalid), undefined, JSON.stringify(invalid));
  const saved = writeCompactConfig(dir, { mode: 'connection', connectionId: ' api ', accountId: ACCOUNT, effort: 'high',
    autoCompactEnabled: true, autoCompactThreshold: 3 });
  assert.deepEqual(saved, { mode: 'connection', connectionId: 'api', accountId: ACCOUNT, effort: 'high',
    autoCompactEnabled: true, autoCompactThreshold: 3 });
  const file = path.join(dir, COMPACT_CONFIG_FILE);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), [COMPACT_CONFIG_FILE]);
  assert.deepEqual(readCompactConfig(dir), saved);
  assert.equal(hasCompactConfigActive(dir), true);
  writeCompactConfig(dir, { mode: 'default', autoCompactEnabled: true });
  assert.equal(hasCompactConfigActive(dir), true);
  fs.writeFileSync(file, '{broken');
  assert.throws(() => readCompactConfig(dir), /不是有效的 JSON/);
  assert.equal(hasCompactConfigActive(dir), true, 'a broken file keeps remote forwarding available');
});

test('Compact detection recognizes host checkpoints and never ordinary or auxiliary prompts', () => {
  assert.equal(isCompactRequest({ requestType: 'checkpoint', request: {} }), true);
  assert.equal(isCompactRequest({ requestType: 'agent', request: {} }), false);
  const summaryPrompt = 'Please write a continuation summary for a future context window. Do not call any tools.';
  assert.equal(isCompactRequest({ request: { contents: [{ role: 'user', parts: [{ text: summaryPrompt }] }] } }, { geminiRest: true }), true);
  assert.equal(isCompactRequest({ request: { systemInstruction: { parts: [{
    text: "You provide clear, detailed, and accurate summaries of conversations. When asked, you focus on outlining the USER's main goals" }] },
  contents: [] } }, { geminiRest: true }), true);
  // An ordinary request mentioning summaries, or the anchors only in an older turn, is not a checkpoint.
  assert.equal(isCompactRequest({ request: { contents: [{ role: 'user', parts: [{ text: 'Write a continuation summary please' }] }] } }, { geminiRest: true }), false);
  assert.equal(isCompactRequest({ request: { contents: [
    { role: 'user', parts: [{ text: summaryPrompt }] }, { role: 'model', parts: [{ text: 'ok' }] },
    { role: 'user', parts: [{ text: 'continue coding' }] },
  ] } }, { geminiRest: true }), false);
  assert.equal(isCompactRequest({ requestType: 'checkpoint' }, { geminiRest: true }), false);

  assert.equal(isCountableConversationRequest({ requestType: 'agent', request: {} }), true);
  assert.equal(isCountableConversationRequest({ requestType: 'checkpoint', request: {} }), false);
  assert.equal(isCountableConversationRequest({ requestType: 'title_generation', request: {} }), false);
  const review = {
    systemInstruction: { parts: [{ text: 'You are a command safety adjudicator.' }] },
    tools: [{ functionDeclarations: [{ name: 'submit_verdict', parameters: { properties: { reversible: { type: 'BOOLEAN' } } } }] }],
  };
  assert.equal(isCountableConversationRequest({ requestType: 'agent', request: review }), false);
  assert.equal(isCountableConversationRequest({ request: { contents: [] } }, { geminiRest: true }), true);
});

test('Compact controller resolves API, active and pinned ChatGPT connections', async context => {
  const dir = tempDir(context);
  const rows = [
    { id: 'api', model: 'third', baseUrl: 'https://api.example.test/v1' },
    { id: 'sub', model: 'gpt-6.2-sol', baseUrl: 'https://chatgpt.com/backend-api/codex', authType: 'siwc' },
  ];
  const tokens = [];
  const controller = createCompactController({
    directory: dir, listConnections: () => rows,
    getConnection: async id => ({ ...rows.find(row => row.id === id), apiKey: `${id}-key` }),
    getChatgptAccessToken: async (_signal, accountId) => { tokens.push(accountId); return 'pinned-token'; },
    listChatgptAccounts: async () => [{ id: ACCOUNT, active: false, account: { email: 'pinned@example.com' } }],
  });
  assert.equal(await controller.resolve(), null);
  assert.equal(controller.isModelOverrideActive(), false);
  controller.write({ mode: 'connection', connectionId: 'api', effort: 'low', autoCompactEnabled: true, autoCompactThreshold: 7 });
  assert.equal(controller.isModelOverrideActive(), true);
  assert.deepEqual(controller.autoCompactSettings(), { enabled: true, threshold: 7 });
  const api = await controller.resolve();
  assert.equal(api.connection.apiKey, 'api-key');
  assert.equal(api.targetKey, 'connection:api');
  assert.equal(api.variant.effort, 'low');

  const active = await controller.resolve(undefined, { mode: 'connection', connectionId: 'sub' });
  assert.equal(active.connection.apiKey, 'sub-key');
  assert.equal(active.targetKey, 'connection:sub:account:active');

  const pinned = await controller.resolve(undefined, { mode: 'connection', connectionId: 'sub', accountId: ACCOUNT });
  assert.deepEqual(tokens, [ACCOUNT]);
  assert.equal(pinned.connection.apiKey, 'pinned-token');
  assert.equal(pinned.connection.siwcAccountId, ACCOUNT);
  assert.equal(pinned.connection.siwcAccountEmail, 'pinned@example.com');
  assert.equal(pinned.targetKey, `connection:sub:account:${ACCOUNT}`);

  await assert.rejects(controller.resolve(undefined, { mode: 'connection', connectionId: 'gone' }), /已移除/);
  fs.writeFileSync(path.join(dir, COMPACT_CONFIG_FILE), '{broken');
  assert.deepEqual(controller.autoCompactSettings(), { enabled: false, threshold: 100 });
  assert.equal(controller.isModelOverrideActive(), true, 'a broken override is routed locally and falls back');
});

test('Compact probe requires a complete tool-less summary', async () => {
  const run = chunks => probeCompactModel({ connection: {}, generate: async ({ onChunk, request }) => {
    assert.match(JSON.stringify(request), /continuation summary/);
    for (const chunk of chunks) onChunk(chunk);
  } });
  const reply = (parts, finishReason = 'STOP') => [{ candidates: [{ content: { parts }, finishReason }] }];
  assert.deepEqual(await run(reply([{ text: 'Summary ' }, { text: 'done.' }])), {
    ok: true, summary: 'Summary done.', message: 'Compact 模型测试通过。',
  });
  assert.equal((await run(reply([{ functionCall: { name: 'read_file', args: {} } }]))).ok, false);
  assert.equal((await run(reply([{ text: '  ' }]))).ok, false);
  assert.equal((await run(reply([{ text: 'cut' }], 'MAX_TOKENS'))).ok, false);
  assert.equal((await run(reply([{ text: 'private', thought: true }]))).ok, false);
});

test('Compact tracker counts each conversation and model and resets only the compacted model', () => {
  const tracker = createCompactTracker({ maxConversations: 2 });
  const conversation = 'conv-1';
  assert.equal(tracker.recordModelSuccess(conversation, 'A', 3).trigger, false);
  assert.equal(tracker.recordModelSuccess(conversation, 'A', 3).trigger, false);
  assert.equal(tracker.recordModelSuccess(conversation, 'B', 3).count, 1);
  assert.equal(tracker.recordModelSuccess(conversation, 'B', 3).count, 2);
  assert.equal(tracker.willTriggerOnSuccess(conversation, 'B', 3), true);
  assert.deepEqual(tracker.recordModelSuccess(conversation, 'B', 3), { count: 3, trigger: true });
  // The checkpoint can arrive under another (planner) model; the triggering model is reset.
  assert.equal(tracker.recordCompactSuccess(conversation, 'A'), 'B');
  assert.equal(tracker.countOf(conversation, 'B'), 0);
  assert.equal(tracker.countOf(conversation, 'A'), 2);
  assert.equal(tracker.recordModelSuccess(conversation, 'A', 3).trigger, true);
  // A turn on another model before compaction clears the stale trigger attribution.
  tracker.recordModelSuccess(conversation, 'B', 3);
  assert.equal(tracker.recordCompactSuccess(conversation, 'B'), 'B');
  assert.equal(tracker.countOf(conversation, 'A'), 3);
  // A manual Compact resets the model it ran under.
  assert.equal(tracker.recordCompactSuccess(conversation, 'A'), 'A');
  assert.equal(tracker.countOf(conversation, 'A'), 0);
  // Variants of one family are separate model options.
  tracker.recordModelSuccess(conversation, 'agy-ext-x-high', 3);
  assert.equal(tracker.countOf(conversation, 'agy-ext-x-low'), 0);
  assert.equal(tracker.recordModelSuccess(null, 'A', 1).trigger, false, 'no conversation key, no counting');
  assert.equal(tracker.recordCompactSuccess('unknown', 'A'), null);

  tracker.recordModelSuccess('conv-2', 'A', 3);
  tracker.recordModelSuccess('conv-3', 'A', 3);
  assert.equal(tracker.conversationCount(), 2);
  assert.equal(tracker.countOf(conversation, 'B'), 0, 'least recently used conversation is evicted');

  assert.equal(tracker.triggerTokensFor('unknown'), FALLBACK_TRIGGER_TOKENS + TRIGGER_MARGIN);
  tracker.recordCatalogue({ models: { big: { maxTokens: 2_000_000 } } });
  assert.equal(tracker.triggerTokensFor('big'), 2_000_000 + TRIGGER_MARGIN);
  assert.equal(tracker.triggerTokensFor('ext', 1_000_000), 1_128_000 + TRIGGER_MARGIN);
  assert.equal(conversationKeyOf({ cascadeId: 'cascade-1', request: { sessionId: 's' } }), 'cascade-1');
  assert.equal(conversationKeyOf({ request: { sessionId: 's' } }), 's');
  assert.equal(conversationKeyOf({ request: {} }, 'cli-session'), 'cli-session');
});

function cliFixture(context) {
  const dir = tempDir(context);
  const rows = [
    { id: 'api', model: 'third', baseUrl: 'https://api.example.test/v1' },
    { id: 'sub', model: 'gpt-6.2-sol', authType: 'siwc', baseUrl: 'https://chatgpt.com/backend-api/codex' },
  ];
  const output = [];
  let readies = 0;
  const chatgpt = {
    ready: async () => { readies++; },
    accounts: { list: () => [
      { id: 'default', active: true, status: 'connected', sharing: true, account: { email: 'a@example.com' } },
      { id: ACCOUNT, active: false, status: 'connected', sharing: true, account: { email: 'b@example.com' } },
    ] },
    getAccessToken: async () => 'token',
  };
  const connections = {
    listConnections: () => rows,
    getConnection: async id => ({ ...rows.find(row => row.id === id), apiKey: 'key' }),
  };
  const run = (args, probe) => runCompactCommand(args, {
    directory: dir, connections, account: () => chatgpt, print: line => output.push(line), probe,
  });
  return { dir, run, output, readies: () => readies };
}

test('agy-lab compact sets the model and automatic Compact independently', async context => {
  const { dir, run, output, readies } = cliFixture(context);
  await run([]);
  assert.match(output.join('\n'), /原版默认[\s\S]*自动 Compact：关闭，每个模型 100 轮/);
  assert.equal(readies(), 0, 'showing defaults never reads the keychain');
  await run(['auto', 'on', '--rounds', '3']);
  await run(['model', 'agy-ext-api', '--effort', 'high']);
  assert.deepEqual(readCompactConfig(dir), { mode: 'connection', connectionId: 'api', accountId: null, effort: 'high',
    autoCompactEnabled: true, autoCompactThreshold: 3 });
  await assert.rejects(run(['model', 'api', '--account', '1']), /仅适用于 ChatGPT/);
  await run(['model', 'sub', '--account', '2']);
  assert.equal(readCompactConfig(dir).accountId, ACCOUNT);
  await run(['auto', '--rounds=50']);
  assert.deepEqual(readCompactConfig(dir), { mode: 'connection', connectionId: 'sub', accountId: ACCOUNT, effort: null,
    autoCompactEnabled: true, autoCompactThreshold: 50 });
  await run(['auto', 'off']);
  assert.equal(readCompactConfig(dir).autoCompactEnabled, false);
  assert.equal(readCompactConfig(dir).connectionId, 'sub');
  output.length = 0;
  await run(['show']);
  assert.match(output.join('\n'), /gpt-6\.2-sol[\s\S]*固定账号 · b@example\.com[\s\S]*关闭，每个模型 50 轮/);
  for (const bad of [['auto'], ['auto', 'maybe'], ['auto', '--rounds', '0'], ['auto', '--rounds', '10001'],
    ['model'], ['model', 'missing'], ['model', 'api', '--effort', 'huge'], ['unknown']]) {
    await assert.rejects(run(bad), undefined, bad.join(' '));
  }
  await run(['default']);
  assert.deepEqual(readCompactConfig(dir), { mode: 'default', autoCompactEnabled: false, autoCompactThreshold: 50 });
  await assert.rejects(run(['test']), /请先用 agy-lab compact model/);
  await run(['model', 'api']);
  await run(['test'], async ({ connection }) => {
    assert.equal(connection.model, 'third');
    return { ok: true, message: 'Compact 模型测试通过。' };
  });
  assert.match(output.at(-1), /测试通过/);
  await assert.rejects(run(['test'], async () => ({ ok: false, message: '未通过' })), /未通过/);
  fs.writeFileSync(path.join(dir, COMPACT_CONFIG_FILE), '{broken');
  output.length = 0;
  await run(['show']);
  assert.match(output[0], /不是有效的 JSON[\s\S]*compact default/);
  await run(['auto', 'on']);
  assert.deepEqual(readCompactConfig(dir), { mode: 'default', autoCompactEnabled: true, autoCompactThreshold: 100 });
});

// ---- Routing through the native route and the Cloud Code proxy ----

const API = { id: 'api', model: 'compact-model', baseUrl: 'https://api.example.test/v1' };
const LAB = { id: 'labmodel', model: 'lab-chat', baseUrl: 'https://lab.example.test/v1' };
const LAB_MODEL = variantsFor(LAB)[0].id;

function chunk(text) {
  return { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } };
}

async function routeFixture(context, { upstreamReply, providerGenerate } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-compact-route-'));
  const generated = [];
  const google = [];
  const behaviour = { fail: new Set(), empty: false };
  const upstream = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', data => chunks.push(data));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      google.push({ url: request.url, body: body ? JSON.parse(body) : undefined, headers: request.headers });
      if (upstreamReply) return upstreamReply(request, response, body);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ response: chunk('google answer') })}\r\n\r\n`);
      return undefined;
    });
  });
  const upstreamUrl = await listen(upstream);
  const rows = [API, LAB];
  const compact = createCompactController({
    directory: dir, listConnections: () => rows,
    getConnection: async id => ({ ...rows.find(row => row.id === id), apiKey: `${id}-secret` }),
  });
  const compactTracker = createCompactTracker();
  const route = createNativeRoute({
    listConnections: () => rows,
    getConnection: async id => ({ ...rows.find(row => row.id === id), apiKey: `${id}-secret` }),
    signatures: new SignatureStore(path.join(dir, 'signatures.json')),
    stability: new PromptStability(path.join(dir, 'catalog.json')),
    compact, compactTracker,
    generate: async options => {
      const { connection, request, cache, onChunk, onUsage } = options;
      generated.push({ model: connection.model, cache, request: structuredClone(request) });
      if (providerGenerate) return providerGenerate(options);
      if (behaviour.fail.has(connection.model)) throw new Error(`${connection.model} unavailable`);
      if (behaviour.empty) return;
      onUsage?.({ promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 });
      await onChunk(chunk(`${connection.model} answer`));
    },
  });
  const inventoryFile = path.join(dir, 'cloud-request-inventory.json');
  const proxy = await startCloudProxy({ upstream: upstreamUrl, inventoryFile, external: route });
  context.after(async () => {
    await proxy.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const send = async (model, { requestType = 'agent', cascadeId = 'conv-1', text = 'hello' } = {}) => {
    const response = await fetch(proxy.url + '/v1internal:streamGenerateContent', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, requestType, request: { sessionId: 's', labels: { cascade_id: cascadeId },
        contents: [{ role: 'user', parts: [{ text }] }] } }),
    });
    return { status: response.status, text: await response.text() };
  };
  return { dir, compact, compactTracker, route, proxy, send, generated, google, behaviour, inventoryFile, upstreamUrl };
}

function triggerFrames(text) {
  return text.split('\r\n\r\n').filter(Boolean).map(frame => JSON.parse(frame.replace(/^data: /, '')))
    .filter(payload => (payload.response ?? payload).usageMetadata?.promptTokenCount > 1_000_000);
}

test('a checkpoint uses the Compact model, falls back to Google before any response, and resets counts', async context => {
  const f = await routeFixture(context);
  // Default: Google checkpoints go to Google untouched.
  assert.equal((await f.send('gemini-4-neon-low', { requestType: 'checkpoint' })).status, 200);
  assert.equal(f.google.length, 1);
  assert.equal(f.generated.length, 0);

  f.compact.write({ mode: 'connection', connectionId: 'api', autoCompactEnabled: false });
  const routed = await f.send('gemini-4-neon-low', { requestType: 'checkpoint' });
  assert.equal(routed.status, 200);
  assert.match(routed.text, /compact-model answer/);
  assert.equal(f.google.length, 1);
  assert.equal(f.generated.at(-1).cache.key.startsWith('agy-lab-compact-'), true);

  // Provider failure before response headers: the original request reaches Google once.
  f.behaviour.fail.add('compact-model');
  const fallback = await f.send('gemini-4-neon-low', { requestType: 'checkpoint' });
  assert.equal(fallback.status, 200);
  assert.match(fallback.text, /google answer/);
  assert.equal(f.google.length, 2);
  assert.equal(f.google[1].body.model, 'gemini-4-neon-low');
  assert.equal(f.google[1].body.requestType, 'checkpoint');

  // A Lab model checkpoint falls back to the same Lab model, never to Google.
  const labFallback = await f.send(LAB_MODEL, { requestType: 'checkpoint' });
  assert.equal(labFallback.status, 200);
  assert.match(labFallback.text, /lab-chat answer/);
  assert.equal(f.google.length, 2);

  // A removed Compact connection also falls back without touching the Lab model's ID at Google.
  f.compact.write({ mode: 'connection', connectionId: 'gone' });
  f.behaviour.fail.clear();
  assert.match((await f.send(LAB_MODEL, { requestType: 'checkpoint' })).text, /lab-chat answer/);
  assert.equal(f.google.length, 2);
  // Both the Lab model fails and the override fails: an error, still never Google.
  f.behaviour.fail.add('lab-chat');
  assert.equal((await f.send(LAB_MODEL, { requestType: 'checkpoint' })).status, 400);
  assert.equal(f.google.length, 2);
  assert.ok(f.google.every(entry => !JSON.stringify(entry.body).includes('agy-ext-')));

  f.proxy.inventory.flush();
  const calls = JSON.parse(fs.readFileSync(f.inventoryFile)).requests
    .find(row => row.path === '/agy-lab-external/v1internal:streamGenerateContent').recentCalls;
  assert.ok(calls.some(call => call.compact && call.compactFallback));
  assert.doesNotMatch(fs.readFileSync(f.inventoryFile, 'utf8'), /api-secret|labmodel-secret/);
});

test('automatic Compact appends one real SSE usage frame for Lab and Google models and counts each model', async context => {
  const f = await routeFixture(context);
  f.compact.write({ mode: 'default', autoCompactEnabled: true, autoCompactThreshold: 2 });
  // Lab model: A once, Google model B twice (triggers), Lab model A again (triggers).
  let reply = await f.send(LAB_MODEL);
  assert.deepEqual(triggerFrames(reply.text), []);
  reply = await f.send('gemini-4-neon-low');
  assert.deepEqual(triggerFrames(reply.text), []);
  reply = await f.send('gemini-4-neon-low');
  assert.equal(f.google.at(-1).headers['accept-encoding'], undefined, 'the trigger round asks Google for identity');
  assert.ok(reply.text.endsWith('\r\n\r\n'));
  assert.doesNotMatch(reply.text, /\\r\\n/);
  const googleTrigger = triggerFrames(reply.text);
  assert.equal(googleTrigger.length, 1);
  assert.ok(googleTrigger[0].response.usageMetadata.promptTokenCount >= FALLBACK_TRIGGER_TOKENS);
  assert.equal(f.compactTracker.countOf('conv-1', LAB_MODEL), 1);

  reply = await f.send(LAB_MODEL);
  const labTrigger = triggerFrames(reply.text);
  assert.equal(labTrigger.length, 1);
  assert.ok(labTrigger[0].response.usageMetadata);
  assert.match(reply.text, /lab-chat answer/);

  // The Google checkpoint after B's trigger resets only B.
  await f.send('gemini-4-neon-low', { requestType: 'checkpoint' });
  assert.equal(f.compactTracker.countOf('conv-1', 'gemini-4-neon-low'), 2, 'A triggered last, so A is reset');
  assert.equal(f.compactTracker.countOf('conv-1', LAB_MODEL), 0);

  // Empty and failed generations do not count.
  f.behaviour.empty = true;
  await f.send(LAB_MODEL);
  f.behaviour.empty = false;
  f.behaviour.fail.add('lab-chat');
  await f.send(LAB_MODEL);
  assert.equal(f.compactTracker.countOf('conv-1', LAB_MODEL), 0);
  // Auxiliary requests do not count.
  f.behaviour.fail.clear();
  await f.send(LAB_MODEL, { requestType: 'title_generation' });
  assert.equal(f.compactTracker.countOf('conv-1', LAB_MODEL), 0);

  f.proxy.inventory.flush();
  const calls = JSON.parse(fs.readFileSync(f.inventoryFile)).requests
    .find(row => row.path === '/agy-lab-external/v1internal:streamGenerateContent').recentCalls;
  const triggered = calls.filter(call => call.autoCompactTriggered);
  assert.equal(triggered.length, 1);
  assert.equal(triggered[0].promptTokens, 10, 'the inventory keeps real provider usage');
});

test('Google streams that are compressed, failing, or SSE errors are never altered or counted', async context => {
  let mode = 'gzip';
  const f = await routeFixture(context, {
    upstreamReply(_request, response) {
      const body = `data: ${JSON.stringify({ response: chunk('google answer') })}\r\n\r\n`;
      if (mode === 'gzip') {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
        response.end(zlib.gzipSync(body));
      } else if (mode === 'error') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end('data: {"error": {"code": 429, "message": "quota"}}\r\n\r\n');
      } else if (mode === 'status') {
        response.writeHead(429, { 'content-type': 'application/json' });
        response.end('{"error":{"code":429}}');
      } else {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end();
      }
    },
  });
  f.compact.write({ mode: 'default', autoCompactEnabled: true, autoCompactThreshold: 1 });
  const raw = await new Promise((resolve, reject) => {
    const request = http.request(f.proxy.url + '/v1internal:streamGenerateContent', {
      method: 'POST', headers: { 'content-type': 'application/json' },
    }, response => {
      const chunks = [];
      response.on('data', data => chunks.push(data));
      response.on('end', () => resolve({ headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    request.end(JSON.stringify({ model: 'gemini-4-neon-low', requestType: 'agent',
      request: { labels: { cascade_id: 'conv-1' }, contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } }));
  });
  assert.equal(raw.headers['content-encoding'], 'gzip');
  assert.equal(zlib.gunzipSync(raw.body).toString().includes('google answer'), true, 'the compressed stream is intact');
  assert.equal(f.compactTracker.countOf('conv-1', 'gemini-4-neon-low'), 1, 'a complete compressed stream still counts');
  // Reset by a checkpoint, then try negative outcomes.
  f.compactTracker.recordCompactSuccess('conv-1', 'gemini-4-neon-low');
  for (mode of ['error', 'status', 'empty']) {
    const reply = await f.send('gemini-4-neon-low');
    assert.deepEqual(triggerFrames(reply.text), [], mode);
  }
  assert.equal(f.compactTracker.countOf('conv-1', 'gemini-4-neon-low'), 0);
});

test('catalogues are observed for context limits when the route does not rewrite them', async context => {
  const f = await routeFixture(context, {
    upstreamReply(request, response) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ models: { 'gemini-big': { maxTokens: 3_000_000 } } }));
    },
  });
  const { rewriteCatalogue: _unused, ...route } = f.route;
  const proxy = await startCloudProxy({ upstream: f.upstreamUrl, inventoryFile: path.join(f.dir, 'observe.json'), external: route });
  try {
    const body = await (await fetch(proxy.url + '/v1internal:fetchAvailableModels', { method: 'POST', body: '{}' })).json();
    assert.deepEqual(body, { models: { 'gemini-big': { maxTokens: 3_000_000 } } }, 'the catalogue is forwarded unchanged');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.compactTracker.triggerTokensFor('gemini-big'), 3_000_000 + TRIGGER_MARGIN);
  } finally { await proxy.close(); }
});

function chatReply({ text, finished = true, promptTokens = 10, usage = true } = {}) {
  const choices = [{ index: 0, delta: text ? { content: text } : {}, ...(finished ? { finish_reason: 'stop' } : {}) }];
  const event = usage ? { choices, usage: { prompt_tokens: promptTokens, completion_tokens: 2 } } : { choices };
  return new Response(`data: ${JSON.stringify(event)}\n\n`,
    { headers: { 'content-type': 'text/event-stream' } });
}

test('provider internal retries count one successful auto-Compact turn and retain every POST usage', async context => {
  let mode = 'recover', attempt = 0;
  mockUpstream(context, () => {
    attempt++;
    return chatReply({ text: mode === 'recover' && attempt % 2 === 0 ? 'answer' : undefined });
  });
  const f = await routeFixture(context, { providerGenerate: options => generateProvider({ ...options, streamRetryDelay: 0 }) });
  f.compact.write({ mode: 'default', autoCompactEnabled: true, autoCompactThreshold: 2 });
  const first = await f.send(LAB_MODEL);
  assert.match(first.text, /answer/);
  assert.equal(attempt, 2);
  assert.equal(f.compactTracker.countOf('conv-1', LAB_MODEL), 1);
  assert.deepEqual(triggerFrames(first.text), []);
  mode = 'empty';
  assert.equal((await f.send(LAB_MODEL)).status, 400);
  assert.equal(attempt, 4);
  assert.equal(f.compactTracker.countOf('conv-1', LAB_MODEL), 1, 'exhausted empty-output retry does not count');
  mode = 'recover';
  const second = await f.send(LAB_MODEL);
  assert.equal(attempt, 6);
  assert.equal(triggerFrames(second.text).length, 1);
  assert.equal(f.compactTracker.countOf('conv-1', LAB_MODEL), 2);
  f.proxy.inventory.flush();
  const calls = JSON.parse(fs.readFileSync(f.inventoryFile)).requests
    .find(row => row.path === '/agy-lab-external/v1internal:streamGenerateContent').recentCalls;
  assert.deepEqual(calls.map(call => [call.postAttempts, call.usageReports, call.promptTokens]), [[2, 2, 20], [2, 2, 20], [2, 2, 20]]);
  assert.equal(calls.filter(call => call.autoCompactTriggered).length, 1);
});

test('Compact waits for the bounded provider retry budget before one fallback and only resets its model', async context => {
  const posts = [];
  mockUpstream(context, (_url, options) => {
    const payload = JSON.parse(options.body);
    posts.push(payload.model);
    return payload.model === API.model ? chatReply({ finished: false, usage: false }) : chatReply({ text: 'fallback summary' });
  });
  const f = await routeFixture(context, { providerGenerate: options => generateProvider({ ...options, streamRetryDelay: 0 }) });
  f.compact.write({ mode: 'connection', connectionId: API.id });
  f.compactTracker.recordModelSuccess('conv-1', LAB_MODEL, 100);
  f.compactTracker.recordModelSuccess('conv-1', 'another-model', 100);
  const response = await f.send(LAB_MODEL, { requestType: 'checkpoint' });
  assert.equal(response.status, 200);
  assert.match(response.text, /fallback summary/);
  assert.deepEqual(posts, [API.model, API.model, API.model, LAB.model]);
  assert.deepEqual(f.generated.map(call => call.model), [API.model, LAB.model]);
  assert.equal(f.google.length, 0);
  assert.equal(f.compactTracker.countOf('conv-1', LAB_MODEL), 0);
  assert.equal(f.compactTracker.countOf('conv-1', 'another-model'), 1);
});

test('a Compact stream interrupted after output neither retries internally nor falls back or resets counts', async context => {
  let posts = 0;
  mockUpstream(context, () => { posts++; return chatReply({ text: 'partial summary', finished: false }); });
  const f = await routeFixture(context, { providerGenerate: options => generateProvider({ ...options, streamRetryDelay: 0 }) });
  f.compact.write({ mode: 'connection', connectionId: API.id });
  f.compactTracker.recordModelSuccess('conv-1', LAB_MODEL, 100);
  const response = await f.send(LAB_MODEL, { requestType: 'checkpoint' });
  assert.equal(response.status, 200);
  assert.match(response.text, /partial summary/);
  assert.match(response.text, /"code":503/);
  assert.equal(posts, 1);
  assert.deepEqual(f.generated.map(call => call.model), [API.model]);
  assert.equal(f.google.length, 0);
  assert.equal(f.compactTracker.countOf('conv-1', LAB_MODEL), 1);
});

test('native automatic Compact callbacks count one completed round and reset once at checkpoint', async context => {
  const f = await routeFixture(context);
  f.compact.write({ mode: 'default', autoCompactEnabled: true, autoCompactThreshold: 1 });
  const request = { model: LAB_MODEL, requestType: 'agent', cascadeId: 'conv-1' };
  const tracking = f.route.observeNativeGeneration(request);
  assert.equal(tracking.willTrigger, true);
  const trigger = tracking.onSuccess();
  assert.ok(trigger.triggerTokens >= FALLBACK_TRIGGER_TOKENS);
  assert.equal(tracking.onSuccess(), null, 'repeated completion hooks cannot count the same turn twice');
  assert.equal(f.compactTracker.countOf('conv-1', LAB_MODEL), 1);

  const checkpoint = f.route.observeNativeGeneration({ ...request, requestType: 'checkpoint' });
  assert.equal(checkpoint.isCompact, true);
  checkpoint.onSuccess();
  checkpoint.onSuccess();
  assert.equal(f.compactTracker.countOf('conv-1', LAB_MODEL), 0);
});

test('cancelled Compact generation does not retry or fall back to the original model', async () => {
  const { EventEmitter } = require('node:events');
  const response = new EventEmitter();
  const generated = [];
  const tracker = createCompactTracker();
  tracker.recordModelSuccess('cancelled', LAB_MODEL, 100);
  const route = createNativeRoute({
    listConnections: () => [LAB], getConnection: async () => LAB, signatures: new SignatureStore(),
    compactTracker: tracker,
    compact: { isModelOverrideActive: () => true, resolve: async () => ({
      connection: API, variant: { connectionId: API.id }, targetKey: 'connection:api',
    }) },
    generate: async ({ connection, signal }) => {
      generated.push(connection.model);
      response.emit('close');
      signal.throwIfAborted();
    },
  });
  const result = await route.handle({ model: LAB_MODEL, requestType: 'checkpoint',
    request: { sessionId: 'cancelled', contents: [{ role: 'user', parts: [{ text: 'Summarize.' }] }] } }, response);
  assert.equal(result.cancelled, true);
  assert.equal(result.fallbackToUpstream, undefined);
  assert.equal(result.compactFallback, undefined);
  assert.deepEqual(generated, [API.model]);
  assert.equal(tracker.countOf('cancelled', LAB_MODEL), 1);
});

for (const committed of [false, true]) {
  test('Compact ' + (committed ? 'never falls back after heartbeat headers' : 'hands the heartbeat to its fallback once'), async t => {
    const { EventEmitter } = require('node:events');
    t.mock.timers.enable({ apis: ['setInterval'] });
    const writes = [];
    const response = Object.assign(new EventEmitter(), {
      writeHead() { this.headersSent = true; },
      write(block) { writes.push(block); return true; },
      end(block) { if (block) writes.push(block); this.writableEnded = true; },
    });
    const generated = [];
    const tracker = createCompactTracker();
    tracker.recordModelSuccess('heartbeat', LAB_MODEL, 100);
    const route = createNativeRoute({
      listConnections: () => [LAB], getConnection: async () => LAB, signatures: new SignatureStore(),
      compactTracker: tracker,
      compact: { isModelOverrideActive: () => true, resolve: async () => ({
        connection: API, variant: { connectionId: API.id }, targetKey: 'connection:api',
      }) },
      generate: async ({ connection, onChunk }) => {
        generated.push(connection.model);
        if (connection === API) {
          if (committed) t.mock.timers.tick(60_000);
          throw new Error('summary unavailable');
        }
        t.mock.timers.tick(60_000);
        await onChunk(chunk('fallback summary'));
      },
    });
    const result = await route.handle({ model: LAB_MODEL, requestType: 'checkpoint',
      request: { sessionId: 'heartbeat', contents: [{ role: 'user', parts: [{ text: 'Summarize.' }] }] } }, response);
    assert.deepEqual(generated, committed ? [API.model] : [API.model, LAB.model]);
    assert.equal(writes.filter(block => block === '\r\n\r\n').length, 1);
    assert.equal(writes.length, 2);
    assert.match(writes[1], committed ? /summary unavailable/ : /fallback summary/);
    assert.equal(Boolean(result.compactFallback), !committed);
    assert.equal(tracker.countOf('heartbeat', LAB_MODEL), committed ? 1 : 0);
  });
}
