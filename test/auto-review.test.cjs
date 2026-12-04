'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  AUTO_REVIEW_FILE, isAutoReviewRequest, parseAutoReviewConfig, readAutoReviewConfig,
  writeAutoReviewConfig, hasAutoReviewOverride, createAutoReviewController,
} = require('../lab/auto-review.cjs');
const { probeAutoReview } = require('../lab/auto-review-probe.cjs');
const { runAutoReviewCommand } = require('../lab/cli-auto-review.cjs');

const ACCOUNT = '01234567-89ab-4def-8123-0123456789ab';
function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function reviewRequest() {
  return {
    systemInstruction: { parts: [{ text: 'You are a command safety adjudicator.' }] },
    tools: [{ functionDeclarations: [{ name: 'submit_verdict', parameters: {
      type: 'OBJECT', properties: { reversible: { type: 'BOOLEAN' } },
    } }] }],
  };
}

test('recognizes only the command adjudicator prompt and verdict tool together', () => {
  const request = reviewRequest();
  assert.equal(isAutoReviewRequest(request), true);
  request.systemInstruction.parts[0].text += ' Inside an isolated sandbox environment.';
  assert.equal(isAutoReviewRequest(request), true);
  request.tools[0].functionDeclarations[0].parameters.properties.reversible.type = 'boolean';
  assert.equal(isAutoReviewRequest(request), true);
  for (const input of [undefined, {}, { contents: [{ parts: [{ text: 'command safety adjudicator submit_verdict' }] }] },
    { ...request, systemInstruction: { parts: [{ text: 'You are a coding assistant.' }] } },
    { ...request, tools: [] }, { ...request, tools: {} }]) assert.equal(isAutoReviewRequest(input), false);
  request.tools[0].functionDeclarations[0].parameters.properties.reversible.type = 'STRING';
  assert.equal(isAutoReviewRequest(request), false);
});

test('stores review configuration atomically and preserves invalid files until repaired', async t => {
  const dir = directory(t);
  assert.deepEqual(readAutoReviewConfig(dir), { mode: 'default' });
  assert.equal(hasAutoReviewOverride(dir), false);
  const values = [
    { mode: 'chatgpt', accountId: null, effort: null },
    { mode: 'chatgpt', accountId: ACCOUNT, effort: 'high' },
    { mode: 'connection', connectionId: 'api', effort: 'minimal' },
    { mode: 'default' },
  ];
  for (const value of values) {
    assert.deepEqual(await writeAutoReviewConfig(dir, value, async (file, write) => {
      assert.equal(file, path.join(dir, AUTO_REVIEW_FILE));
      return write();
    }), value);
    assert.deepEqual(readAutoReviewConfig(dir), value);
    assert.equal(hasAutoReviewOverride(dir), value.mode !== 'default');
    assert.deepEqual(fs.readdirSync(dir), [AUTO_REVIEW_FILE]);
  }
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, AUTO_REVIEW_FILE)).mode & 0o777, 0o600);
  for (const value of [null, [], { mode: 'bogus' }, { mode: 'chatgpt', accountId: '../unsafe' },
    { mode: 'chatgpt', effort: 'extreme' }, { mode: 'connection', connectionId: '' }]) {
    assert.throws(() => parseAutoReviewConfig(value));
  }
  assert.deepEqual(parseAutoReviewConfig({ mode: 'chatgpt', accountId: '', effort: '' }), values[0]);
  fs.writeFileSync(path.join(dir, AUTO_REVIEW_FILE), '{broken');
  assert.equal(hasAutoReviewOverride(dir), true);
  assert.throws(() => readAutoReviewConfig(dir), /不是有效的 JSON/);
  assert.equal(fs.readFileSync(path.join(dir, AUTO_REVIEW_FILE), 'utf8'), '{broken');
  fs.writeFileSync(path.join(dir, AUTO_REVIEW_FILE), '{"mode":"invalid"}');
  assert.equal(hasAutoReviewOverride(dir), true);
  assert.throws(() => readAutoReviewConfig(dir), /配置无效/);
});

test('resolves active or pinned subscription accounts and saved third-party review targets', async t => {
  const calls = [];
  let removed = false;
  const rows = [{ id: 'api', model: 'review-model', baseUrl: 'https://example.test/v1', reviewOnly: true },
    { id: 'sub', model: 'subscription-model', authType: 'siwc' }];
  const controller = createAutoReviewController({
    directory: directory(t), listConnections: () => rows,
    getConnection: async (id, signal) => { signal?.throwIfAborted(); return { ...rows.find(row => row.id === id), apiKey: 'api-secret' }; },
    getChatgptAccessToken: async (signal, id) => {
      signal?.throwIfAborted(); calls.push(id);
      if (removed) throw new Error('指定的 ChatGPT 账号已移除。');
      return 'subscription-secret';
    },
  });
  assert.equal(controller.isActive(), false);
  assert.equal(await controller.resolve(), null);
  controller.write({ mode: 'chatgpt' });
  const active = await controller.resolve();
  assert.equal(active.connection.model, 'codex-auto-review');
  assert.equal(active.connection.authType, 'siwc');
  assert.equal(active.connection.baseUrl, 'https://api.openai.com/v1');
  assert.equal(active.variant.effort, undefined);
  const pinned = await controller.resolve(undefined, { mode: 'chatgpt', accountId: ACCOUNT, effort: 'high' });
  assert.equal(pinned.variant.effort, 'high');
  assert.notEqual(active.targetKey, pinned.targetKey);
  assert.deepEqual(calls, [undefined, ACCOUNT]);
  removed = true;
  await assert.rejects(controller.resolve(), /账号已移除/);
  controller.write({ mode: 'connection', connectionId: 'api', effort: 'low' });
  const api = await controller.resolve();
  assert.equal(api.connection.apiKey, 'api-secret');
  assert.equal(api.variant.effort, 'low');
  await assert.rejects(controller.resolve(undefined, { mode: 'connection', connectionId: 'missing' }), /连接已移除/);
  await assert.rejects(controller.resolve(undefined, { mode: 'connection', connectionId: 'sub' }), /非 ChatGPT/);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(controller.resolve(abort.signal), { name: 'AbortError' });
});

test('the review probe validates structured verdicts without executing any described command', async () => {
  const valid = { reversible: true, file_read_error: false, reason: 'Read-only listing.' };
  for (const [parts, finish, ok] of [
    [[{ functionCall: { name: 'submit_verdict', args: valid } }], 'STOP', true],
    [[{ functionCall: { name: 'submit_verdict', args: { ...valid, reversible: 'true' } } }], 'STOP', false],
    [[{ functionCall: { name: 'submit_verdict', args: { ...valid, reason: '' } } }], 'STOP', false],
    [[{ functionCall: { name: 'other_tool', args: valid } }], 'STOP', false],
    [[{ text: 'safe' }], 'STOP', false],
    [[{ functionCall: { name: 'submit_verdict', args: valid } }], 'MAX_TOKENS', false],
  ]) {
    const result = await probeAutoReview({ connection: { model: 'fixture' }, reasoningEffort: 'low',
      generate: async ({ request, reasoningEffort, onChunk }) => {
        assert.equal(isAutoReviewRequest(request), true);
        assert.equal(reasoningEffort, 'low');
        assert.deepEqual(request.toolConfig.functionCallingConfig.allowedFunctionNames, ['submit_verdict']);
        onChunk({ candidates: [{ content: { parts }, finishReason: finish }] });
      },
    });
    assert.equal(result.ok, ok);
    if (ok) assert.deepEqual(result.verdict, valid);
  }
});

test('CLI review commands preserve lazy keychain use, account binding and explicit model choices', async t => {
  const dir = directory(t);
  const messages = [];
  let accountUses = 0;
  const rows = [{ id: 'api', model: 'review-model', baseUrl: 'https://example.test/v1', reviewOnly: true },
    { id: 'sub', model: 'subscription', authType: 'siwc' }];
  const opts = {
    directory: dir, print: text => messages.push(text),
    connections: { listConnections: () => rows, getConnection: async id => ({ ...rows.find(row => row.id === id), apiKey: 'fixture' }) },
    account: () => {
      accountUses++;
      return { ready: async () => {}, accounts: { list: () => [{ id: ACCOUNT, active: true, status: 'connected', sharing: true }] },
        getAccessToken: async (_signal, id) => { assert.equal(id, ACCOUNT); return 'subscription-secret'; } };
    },
    probe: async ({ connection, reasoningEffort }) => {
      assert.equal(connection.model, 'codex-auto-review');
      assert.equal(reasoningEffort, 'high');
      return { ok: true, message: 'probe passed' };
    },
  };
  const cli = (...args) => runAutoReviewCommand(args, opts);
  await cli();
  await cli('default');
  await cli('model', 'agy-ext-api', '--effort=low');
  assert.deepEqual(readAutoReviewConfig(dir), { mode: 'connection', connectionId: 'api', effort: 'low' });
  await cli('show');
  assert.equal(accountUses, 0);
  await cli('chatgpt');
  assert.equal(accountUses, 0);
  await cli('chatgpt', '--account', '1', '--effort', 'high');
  assert.deepEqual(readAutoReviewConfig(dir), { mode: 'chatgpt', accountId: ACCOUNT, effort: 'high' });
  await cli('show');
  await cli('test');
  assert.ok(messages.includes('probe passed'));
  await cli('chatgpt', '--account=active', '--effort=default');
  assert.equal(readAutoReviewConfig(dir).accountId, null);
  for (const args of [['bad'], ['default', 'extra'], ['model', 'sub'], ['model', 'missing'],
    ['chatgpt', '--account=0'], ['chatgpt', '--account=2'], ['chatgpt', '--effort=extreme'],
    ['model', 'api', '--account=active'], ['chatgpt', '--effort=low', '--effort=high']]) {
    await assert.rejects(cli(...args));
  }
  await cli('default');
  await assert.rejects(cli('test'), /请先选择/);
});
