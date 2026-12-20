'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { configDirectory, initializeCliConfig, openCliConnections, setCliSpeedMode } = require('../lab/cli-config.cjs');
const { variantsFor } = require('../lab/native-models.cjs');

function directory(context) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-cli-config-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeConnections(directory, rows) {
  fs.writeFileSync(path.join(directory, 'connections.json'), JSON.stringify(rows));
}

test('initializes an independent editable example without overwriting it', async context => {
  const dir = path.join(directory(context), 'settings');
  assert.equal(configDirectory({ AGY_LAB_CLI_HOME: dir }), dir);
  const file = initializeCliConfig(dir);
  assert.equal(file, path.join(dir, 'connections.json'));
  const original = fs.readFileSync(file, 'utf8');
  const connections = openCliConnections(dir, {});
  assert.equal(connections.listConnections()[0].id, 'example');
  await assert.rejects(connections.getConnection('example'), /AGY_LAB_MODEL_API_KEY/);
  assert.throws(() => initializeCliConfig(dir), /配置文件已存在/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);
});

test('resolves only the selected provider credential and preserves independent models', async context => {
  const dir = directory(context);
  const env = { WORK_KEY: 'local-test-key' };
  writeConnections(dir, [
    {
      id: 'work', label: 'Work model', model: 'vendor/example', baseUrl: 'https://example.test/v1/',
      apiKeyEnv: 'WORK_KEY', wireApi: 'responses', contextTokens: 128000,
      effortOverride: ['low', 'high'],
    },
    { id: 'local', model: 'local-model', baseUrl: 'http://127.0.0.1:1234/v1', effortOverride: [] },
    { id: 'other', model: 'missing-key', baseUrl: 'https://example.test/v1', apiKeyEnv: 'OTHER_KEY' },
  ]);
  const connections = openCliConnections(dir, env);
  const rows = connections.listConnections();
  assert.deepEqual(rows[0], {
    id: 'work', label: 'Work model', model: 'vendor/example', baseUrl: 'https://example.test/v1',
    wireApi: 'responses', contextTokens: 128000, effortOverride: ['low', 'high'],
  });
  assert.deepEqual(connections.credentialEnvNames(), ['WORK_KEY', 'OTHER_KEY']);
  assert.equal((await connections.getConnection('work')).apiKey, 'local-test-key');
  assert.equal((await connections.getConnection('local')).apiKey, '');
  await assert.rejects(connections.getConnection('other'), /OTHER_KEY/);
  assert.doesNotMatch(JSON.stringify(rows), /local-test-key/);
  assert.equal(variantsFor(rows[0])[0].id, 'agy-ext-work-low');
  assert.equal(variantsFor(rows[1])[0].id, 'agy-ext-local');
});

test('reports invalid connection data and preserves a missing configuration', context => {
  const dir = directory(context);
  assert.deepEqual(openCliConnections(dir, {}).listConnections(), []);
  const row = { id: 'model', model: 'example', baseUrl: 'https://example.test/v1' };
  const invalid = [
    [[row, row], /id 不能重复/],
    [[{ ...row, id: 'too-long-model-name' }], /小写字母或数字/],
    [[{ ...row, baseUrl: 'http://example.test/v1' }], /仅限本机和内网地址/],
    [[{ ...row, apiKey: 'test' }], /不支持的字段 apiKey/],
    [[{ ...row, apiKeyEnv: 'BAD-ENV' }], /环境变量名/],
    [[{ ...row, wireApi: 'messages' }], /只支持 chat、responses、anthropic 或 gemini/],
    [[{ ...row, model: 'gpt-5.4', baseUrl: 'https://api.openai.com/v1', wireApi: 'anthropic' }], /官方 OpenAI 地址不支持/],
    [[{ ...row, model: 'claude-sonnet-4-5', wireApi: 'anthropic', fastMode: true }], /fastMode 仅适用于 ChatGPT 订阅或 GPT API/],
    [[{ ...row, model: 'gemini-2.5-pro', wireApi: 'gemini', fastMode: true }], /fastMode 仅适用于 ChatGPT 订阅或 GPT API/],
    [[{ ...row, contextTokens: 100 }], /8000 至 10000000/],
    [[{ ...row, effortOverride: ['high', 'high'] }], /推理档位/],
    [[{ ...row, reasoningEfforts: ['huge'] }], /推理档位/],
    [[{ ...row, auth: 'google' }], /只支持 chatgpt/],
    [[{ ...row, auth: 'chatgpt' }], /不能设置 baseUrl/],
    [[{ id: 'sub', model: 'gpt', auth: 'chatgpt', apiKeyEnv: 'KEY' }], /不能设置 apiKeyEnv/],
    [[{ ...row, fastMode: true }], /fastMode 仅适用于 ChatGPT 订阅或 GPT API/],
    [[{ ...row, model: 'vendor/gpt-6', fastMode: 'true' }], /fastMode 需为 true 或 false/],
    [[{ ...row, model: 'vendor/gpt-6', ultraFastMode: true }], /ultraFastMode 仅适用于 ChatGPT 订阅/],
    [[{ id: 'sub', model: 'gpt', auth: 'chatgpt', fastMode: 'true' }], /fastMode 需为 true 或 false/],
    [[{ ...row, ultraFastMode: false }], /ultraFastMode 仅适用于 ChatGPT 订阅/],
    [[{ id: 'sub', model: 'gpt', auth: 'chatgpt', ultraFastMode: 'true' }], /ultraFastMode 需为 true 或 false/],
  ];
  for (const [rows, message] of invalid) {
    writeConnections(dir, rows);
    assert.throws(() => openCliConnections(dir, {}), message);
  }
  fs.writeFileSync(path.join(dir, 'connections.json'), '{ broken json');
  assert.throws(() => openCliConnections(dir, {}), /不是有效的 JSON/);
});

test('subscription connections take the signed-in token and never an environment key', async context => {
  const dir = directory(context);
  writeConnections(dir, [{ id: 'sub', model: 'gpt-6.2', auth: 'chatgpt', reasoningEfforts: ['low', 'high'] }]);
  const signal = new AbortController().signal;
  const connections = openCliConnections(dir, {}, {
    chatgptToken: async current => {
      assert.equal(current, signal);
      return 'test-subscription-token';
    },
  });
  const [row] = connections.listConnections();
  assert.equal(row.authType, 'siwc');
  assert.equal(row.baseUrl, 'https://api.openai.com/v1');
  assert.deepEqual(connections.credentialEnvNames(), []);
  assert.equal((await connections.getConnection('sub', signal)).apiKey, 'test-subscription-token');
  assert.deepEqual(variantsFor(row).map(variant => variant.id), ['agy-ext-sub-low', 'agy-ext-sub-high']);
  await assert.rejects(openCliConnections(dir, {}).getConnection('sub'), /ChatGPT 订阅不可用/);
});

test('sets supported speeds independently for subsequent CLI sessions', async context => {
  const dir = directory(context);
  const sub = { id: 'sub', model: 'gpt-6-luna', auth: 'chatgpt', effortOverride: ['high'] };
  const sibling = { id: 'other', model: 'gpt-6-sol', auth: 'chatgpt', fastMode: false, ultraFastMode: false };
  const official = { id: 'api', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1', effortOverride: ['high'] };
  const proxy = { id: 'proxy', model: 'vendor/gpt-6-luna', baseUrl: 'https://proxy.example.test/v1', effortOverride: ['high'] };
  writeConnections(dir, [sub, sibling, official, proxy]);
  const open = () => openCliConnections(dir, {}, { chatgptToken: async () => 'test-subscription-token' });
  const current = open();
  const modes = ({ fastMode, ultraFastMode }) => [fastMode, ultraFastMode];
  assert.ok(current.listConnections().every(row => !row.fastMode && !row.ultraFastMode));

  for (const row of [official, proxy]) {
    await assert.rejects(setCliSpeedMode(dir, row.id, 'ultraFastMode', true), /仅适用于 ChatGPT 订阅/);
    await setCliSpeedMode(dir, row.id, 'fastMode', true);
  }
  await setCliSpeedMode(dir, 'sub', 'fastMode', true);
  await setCliSpeedMode(dir, 'sub', 'ultraFastMode', true);
  const next = open();
  assert.deepEqual(modes(await next.getConnection('sub')), [true, true]);
  for (const { id } of [official, proxy]) {
    const connection = await next.getConnection(id);
    assert.deepEqual(modes(connection), [true, undefined]);
    assert.deepEqual(variantsFor(connection).map(({ id }) => id), [`agy-ext-${id}-high`, `agy-ext-${id}-fast-high`]);
  }
  assert.ok(current.listConnections().every(row => !row.fastMode && !row.ultraFastMode));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'connections.json'), 'utf8')), [
    { ...sub, fastMode: true, ultraFastMode: true }, sibling, official, proxy,
  ]);
  const speedFile = path.join(dir, 'connection-speeds.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(speedFile, 'utf8')), {
    version: 1, connections: { api: { fastMode: true }, proxy: { fastMode: true } },
  });
  if (process.platform !== 'win32') assert.equal(fs.statSync(speedFile).mode & 0o077, 0);

  await setCliSpeedMode(dir, 'sub', 'fastMode', false);
  assert.deepEqual(modes(await open().getConnection('sub')), [undefined, true]);
  await setCliSpeedMode(dir, 'sub', 'ultraFastMode', false);
  await setCliSpeedMode(dir, 'api', 'fastMode', false);
  assert.deepEqual(modes(await open().getConnection('sub')), [undefined, undefined]);
  assert.deepEqual(modes(await open().getConnection('api')), [undefined, undefined]);
  assert.deepEqual(modes(await open().getConnection('proxy')), [true, undefined]);
  await setCliSpeedMode(dir, 'proxy', 'fastMode', false);
  assert.equal(fs.existsSync(speedFile), false);
});

test('API Fast writes remain readable by the old CLI and migrate legacy speed fields', async context => {
  const dir = directory(context);
  const api = { id: 'api', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1' };
  const subscription = { id: 'sub', model: 'gpt-6-luna', auth: 'chatgpt', fastMode: true };
  writeConnections(dir, [api, subscription]);
  await setCliSpeedMode(dir, 'api', 'fastMode', true);
  const rows = JSON.parse(fs.readFileSync(path.join(dir, 'connections.json'), 'utf8'));
  const oldFields = new Set(['id', 'model', 'label', 'auth', 'baseUrl', 'apiKeyEnv', 'wireApi', 'contextTokens',
    'effortOverride', 'reasoningEfforts', 'supportsImages', 'fastMode', 'ultraFastMode']);
  for (const row of rows) {
    assert.ok(Object.keys(row).every(field => oldFields.has(field)));
    if (row.auth !== 'chatgpt') {
      assert.equal(row.fastMode, undefined);
      assert.equal(row.ultraFastMode, undefined);
    }
  }
  assert.equal(openCliConnections(dir).listConnections()[0].fastMode, true);

  writeConnections(dir, [{ ...api, fastMode: true }, subscription]);
  await setCliSpeedMode(dir, 'api', 'fastMode', true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'connections.json'), 'utf8')), [api, subscription]);
  assert.equal(openCliConnections(dir).listConnections()[0].fastMode, true);
  await setCliSpeedMode(dir, 'api', 'fastMode', false);
  assert.equal(openCliConnections(dir).listConnections()[0].fastMode, undefined);
  assert.equal(fs.existsSync(path.join(dir, 'connection-speeds.json')), false);
});

test('the CLI shows only reasoning levels its model picker folds into one family', context => {
  const dir = directory(context);
  writeConnections(dir, [
    { id: 'luna', model: 'gpt-6.2-luna', baseUrl: 'https://api.openai.com/v1', reasoningEfforts: ['none', 'minimal', 'low', 'high'] },
    { id: 'plain', model: 'local', baseUrl: 'http://127.0.0.1:1/v1', effortOverride: ['high'] },
  ]);
  const [luna, plain] = openCliConnections(dir, {}).listConnections();
  assert.deepEqual(variantsFor(luna).map(variant => variant.id), ['agy-ext-luna-low', 'agy-ext-luna-high']);
  assert.deepEqual(plain.effortOverride, ['high']);
});


test('parses CLI gateway profiles and ignores redundant official OpenAI wireApi', () => {
  const { parseRows } = require('../lab/cli-config.cjs');
  const base = { id: 'gateway', model: 'fixture', baseUrl: 'https://gateway.example.test/v1' };
  for (const cacheProfile of ['auto', 'key-only', 'openai', 'anthropic', 'xai', 'off']) {
    const [row] = parseRows([{ ...base, cacheProfile }]);
    assert.equal(row.cacheProfile, cacheProfile === 'auto' ? undefined : cacheProfile);
  }
  const [official] = parseRows([{ ...base, baseUrl: 'https://api.openai.com/v1/', wireApi: 'responses' }]);
  assert.equal(official.baseUrl, 'https://api.openai.com/v1');
  assert.equal(official.wireApi, undefined);
  const [proxy] = parseRows([{ ...base, wireApi: 'responses', cacheProfile: 'openai' }]);
  assert.equal(proxy.wireApi, 'responses');
  assert.equal(proxy.cacheProfile, 'openai');
  for (const cacheProfile of ['invalid', null, 1]) {
    assert.throws(() => parseRows([{ ...base, cacheProfile }]), /cacheProfile 只支持/);
  }
  assert.throws(() => parseRows([{ id: 'sub', model: 'gpt-fixture', auth: 'chatgpt', cacheProfile: 'auto' }]),
    /不能设置 cacheProfile/);
});


test('review-only connections keep credentials but expose no conversation variants', async context => {
  const dir = directory(context);
  const row = { id: 'review', model: 'review-model', baseUrl: 'https://example.test/v1', apiKeyEnv: 'REVIEW_KEY', reviewOnly: true };
  writeConnections(dir, [row]);
  const connections = openCliConnections(dir, { REVIEW_KEY: 'secret-review-key' });
  assert.equal(connections.listConnections()[0].reviewOnly, true);
  assert.deepEqual(variantsFor(connections.listConnections()[0]), []);
  assert.equal((await connections.getConnection('review')).apiKey, 'secret-review-key');
  for (const invalid of [{ ...row, reviewOnly: 'true' }, { id: 'sub', model: 'gpt', auth: 'chatgpt', reviewOnly: true }]) {
    writeConnections(dir, [invalid]);
    assert.throws(() => openCliConnections(dir, {}), /reviewOnly/);
  }
  writeConnections(dir, [{ id: 'sub', model: 'gpt', auth: 'chatgpt' }]);
  const signal = new AbortController().signal;
  const withAccounts = openCliConnections(dir, {}, { chatgptToken: async (current, id) => {
    assert.equal(current, signal); assert.equal(id, 'default'); return 'pinned-token';
  } });
  assert.equal(await withAccounts.chatgptToken(signal, 'default'), 'pinned-token');
});


test('preserves fork cacheProfile and reviewOnly fields while sidecar speeds restore API variants', async context => {
  const dir = directory(context);
  const api = {
    id: 'review', model: 'gpt-6-luna', baseUrl: 'https://proxy.example.test/v1',
    cacheProfile: 'openai', reviewOnly: true, effortOverride: ['high'],
  };
  writeConnections(dir, [api]);
  await setCliSpeedMode(dir, 'review', 'fastMode', true);
  const opened = openCliConnections(dir, {});
  const [row] = opened.listConnections();
  assert.equal(row.cacheProfile, 'openai');
  assert.equal(row.reviewOnly, true);
  assert.equal(row.fastMode, true);
  assert.deepEqual(variantsFor(row), [], 'review-only must remain excluded despite restored speed settings');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'connection-speeds.json'), 'utf8'));
  assert.deepEqual(saved.connections.review, { fastMode: true });
  await setCliSpeedMode(dir, 'review', 'fastMode', false);
  assert.equal(fs.existsSync(path.join(dir, 'connection-speeds.json')), false);
});
