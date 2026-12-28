'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const test = require('node:test');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { openCliConnections } = require('../lab/cli-config.cjs');
const { createKeyringEncryption } = require('../lab/cli-keyring.cjs');
const { runChatgptCommand } = require('../lab/cli-chatgpt.cjs');
const { createModelCatalog, runDiscoverCommand, runSpeedCommand } = require('../lab/cli-models.cjs');

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-cli-models-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function memoryBackend() {
  const store = { writes: 0 };
  return {
    store,
    read: () => store.value,
    write(value) {
      store.writes++;
      store.value = value;
    },
  };
}

test('keychain encryption creates one key, round-trips and rejects tampering', () => {
  const backend = memoryBackend();
  const encryption = createKeyringEncryption('/unused', backend);
  const sealed = encryption.encrypt('refresh-token-fixture');
  assert.doesNotMatch(sealed.toString('latin1'), /refresh-token-fixture/);
  assert.equal(encryption.decrypt(sealed), 'refresh-token-fixture');
  const again = createKeyringEncryption('/unused', backend);
  assert.equal(again.decrypt(sealed), 'refresh-token-fixture');
  assert.equal(backend.store.writes, 1);
  sealed[sealed.length - 1] ^= 1;
  assert.throws(() => again.decrypt(sealed));
});

test('keychain failures are reported with the store error and mark storage unavailable', () => {
  const encryption = createKeyringEncryption('/unused', {
    read() { throw new Error('secret-tool: not found'); },
    write() {},
  });
  assert.equal(encryption.isAvailable(), false);
  assert.throws(() => encryption.masterKey(), /系统钥匙串不可用：secret-tool: not found/);
  const dropping = createKeyringEncryption('/unused', { read: () => undefined, write() {} });
  assert.throws(() => dropping.masterKey(), /写入后无法读回/);
});

test('chatgpt command lists, selects and removes accounts by their listed number', async () => {
  let accounts = [
    { id: 'default', active: true, status: 'connected', sharing: true, account: { email: 'one@example.test' } },
    { id: 'second', active: false, status: 'reauth_required', sharing: false, account: { email: 'two@example.test' } },
  ];
  const calls = [];
  const fake = {
    ready: () => calls.push('ready'),
    openBrowser: () => {},
    accounts: {
      list: () => accounts,
      setActive(id) {
        calls.push(['use', id]);
        accounts = accounts.map(row => ({ ...row, active: row.id === id }));
        return accounts;
      },
      async remove(id) {
        calls.push(['remove', id]);
        accounts = accounts.filter(row => row.id !== id).map(row => ({ ...row, active: true }));
        return { accounts };
      },
    },
  };
  const output = [];
  const print = line => output.push(line);
  await runChatgptCommand([], fake, print);
  assert.match(output[0], /^\* 1\tone@example\.test$/m);
  assert.match(output[0], /^  2\ttwo@example\.test\t需要重新登录$/m);
  await runChatgptCommand(['use', '2'], fake, print);
  assert.match(output[1], /^\* 2\ttwo/m);
  await runChatgptCommand(['logout', '1'], fake, print);
  assert.deepEqual(calls.filter(call => call !== 'ready'), [['use', 'second'], ['remove', 'default']]);
  await assert.rejects(runChatgptCommand(['use', '5'], fake, print), /账号序号/);
  await assert.rejects(runChatgptCommand(['switch'], fake, print), /agy-lab chatgpt/);
});

async function provider(t, models) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: models }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests };
}

test('one-off Fast and Ultra Fast probes report the tier served without changing saved speeds', async t => {
  const dir = directory(t);
  const file = path.join(dir, 'connections.json');
  const saved = JSON.stringify([{ id: 'sub', model: 'gpt-6-luna', auth: 'chatgpt', effortOverride: ['high'] }]);
  fs.writeFileSync(file, saved);
  const connections = openCliConnections(dir, {}, { chatgptToken: async () => 'fixture' });
  const cases = [
    ['fast', 'priority', 'fast', /已使用 Fast（fast）/],
    ['fast', 'priority', 'priority', /已使用 Fast（priority）/],
    ['fast', 'priority', 'default', /已请求 Fast（服务端已接受，但响应回显 default/],
    ['fast', 'priority', undefined, /未返回档位字段/],
    ['ultra-fast', 'ultrafast', 'ultrafast', /已使用 Ultra Fast（ultrafast）/],
    ['ultra-fast', 'ultrafast', 'priority', /服务端返回档位：priority/],
    ['ultra-fast', 'ultrafast', 'default', /已请求 Ultra Fast（服务端已接受，但响应回显 default/],
    ['ultra-fast', 'ultrafast', undefined, /未返回档位字段/],
  ];
  let probeCase;
  const endpoint = mockUpstream(t, async (url, options) => {
    const [, requestTier, served] = probeCase;
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(options.body);
    assert.equal(body.service_tier, requestTier);
    assert.equal(body.reasoning.effort, 'high');
    const events = [
      { type: 'response.output_text.delta', delta: 'OK' },
      { type: 'response.completed', response: { status: 'completed', service_tier: served } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  for (probeCase of cases) {
    const [command, , , expected] = probeCase;
    const messages = [];
    assert.equal(await runSpeedCommand([command, 'agy-ext-sub-high', 'test'], dir, connections, line => messages.push(line)), true);
    assert.equal(messages.length, 1);
    assert.match(messages[0], expected);
  }
  assert.equal(endpoint.mock.callCount(), cases.length);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
});

test('GPT API CLI Fast probes use priority through official and compatible endpoints', async t => {
  const dir = directory(t);
  const file = path.join(dir, 'connections.json');
  const saved = JSON.stringify([
    { id: 'official', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1', effortOverride: ['high'] },
    { id: 'proxy', model: 'vendor/gpt-6-luna', baseUrl: 'https://proxy.example.test/v1', effortOverride: ['high'] },
    { id: 'plain', model: 'another-model', baseUrl: 'https://proxy.example.test/v1' },
  ]);
  fs.writeFileSync(file, saved);
  const upstream = [];
  mockUpstream(t, (url, options) => {
    const body = JSON.parse(options.body);
    upstream.push([url, body.model, body.service_tier]);
    const events = url.endsWith('/responses') ? [
      { type: 'response.output_text.delta', delta: 'OK' },
      { type: 'response.completed', response: { status: 'completed', service_tier: 'priority' } },
    ] : [{ service_tier: 'priority', choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }] }];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  const open = () => openCliConnections(dir, {});
  const messages = [];
  const print = line => messages.push(line);
  for (const id of ['official', 'proxy']) {
    await runSpeedCommand(['fast', `agy-ext-${id}-high`, 'test'], dir, open(), print);
    assert.match(messages.at(-1), /已使用 Fast（priority）/);
    await assert.rejects(runSpeedCommand(['ultra-fast', id, 'test'], dir, open(), print), /仅适用于 ChatGPT 订阅/);
  }
  await assert.rejects(runSpeedCommand(['fast', 'plain', 'test'], dir, open(), print), /仅适用于 ChatGPT 订阅或 GPT API/);
  assert.deepEqual(upstream, [
    ['https://api.openai.com/v1/responses', 'gpt-6-luna', 'priority'],
    ['https://proxy.example.test/v1/chat/completions', 'vendor/gpt-6-luna', 'priority'],
  ]);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);

  await runSpeedCommand(['fast', 'proxy', 'on'], dir, open(), print);
  assert.match(messages.at(-1), /提供普通版和 Fast 版；选用 Fast 版可能产生更高的 API 费用/);
  await runSpeedCommand(['fast', 'proxy'], dir, open(), print);
  assert.match(messages.at(-1), /提供普通版和 Fast 版/);
  await runSpeedCommand(['fast', 'proxy', 'off'], dir, open(), print);
  assert.match(messages.at(-1), /仅提供普通版/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(saved));
});

test('discover adds provider models with their reported settings and refresh keeps user choices', async t => {
  const dir = directory(t);
  const service = await provider(t, [
    { id: 'vendor/Fast-1', supported_reasoning_efforts: ['low', 'high'], context_length: 200000 },
    { id: 'plain', context_length: 64000 },
  ]);
  const file = path.join(dir, 'connections.json');
  fs.writeFileSync(file, JSON.stringify([
    { id: 'base', model: 'plain', baseUrl: service.baseUrl, apiKeyEnv: 'TEST_KEY', wireApi: 'responses', contextTokens: 32000 },
  ]));
  const open = () => openCliConnections(dir, { TEST_KEY: 'local-test-key' });
  const output = [];
  await runDiscoverCommand(['base'], createModelCatalog(dir, open()), line => output.push(line));
  assert.deepEqual(output, ['plain\t\t64K', 'vendor/Fast-1\tlow/high\t200K']);
  await runDiscoverCommand(['base', '--add', 'vendor/Fast-1'], createModelCatalog(dir, open()), line => output.push(line));
  assert.equal(output.at(-1), '已添加：agy-ext-vendorfast1');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(rows[1], {
    id: 'vendorfast1', model: 'vendor/Fast-1', baseUrl: service.baseUrl, apiKeyEnv: 'TEST_KEY',
    wireApi: 'responses', reasoningEfforts: ['low', 'high'], contextTokens: 200000,
  });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);
  await assert.rejects(createModelCatalog(dir, open()).add('base', ['missing']), /未提供这些模型：missing/);

  rows.push({ id: 'gone', model: 'retired', baseUrl: service.baseUrl, apiKeyEnv: 'TEST_KEY' });
  rows[1].reasoningEfforts = ['medium'];
  fs.writeFileSync(file, JSON.stringify(rows));
  const requests = service.requests.length;
  assert.deepEqual(await createModelCatalog(dir, open()).refresh(), ['gone：服务未列出模型 retired']);
  // Connections with the same address, key, and protocol share a single request.
  assert.equal(service.requests.length, requests + 1);
  assert.ok(service.requests.every(request => request.authorization === 'Bearer local-test-key'));
  const refreshed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(refreshed[0].contextTokens, 32000);
  assert.deepEqual(refreshed[1].reasoningEfforts, ['low', 'high']);
});

test('refresh reports unsupported context sizes without blocking unrelated model updates', async t => {
  const dir = directory(t);
  const service = await provider(t, [
    { id: 'small', context_length: 4096 },
    { id: 'normal', context_length: 64000 },
  ]);
  const file = path.join(dir, 'connections.json');
  fs.writeFileSync(file, JSON.stringify(['small', 'normal'].map(id => ({ id, model: id, baseUrl: service.baseUrl }))));
  const report = await createModelCatalog(dir, openCliConnections(dir, {})).refresh();
  assert.match(report[0], /small.*4096/);
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rows[0].contextTokens, undefined);
  assert.equal(rows[1].contextTokens, 64000);
});

test('a pending refresh preserves concurrent adds, edits, deletions and source changes', async t => {
  const dir = directory(t);
  const replies = [];
  let received;
  const server = http.createServer((req, res) => {
    replies.push(res);
    received?.();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const waitForRequest = async count => {
    while (replies.length < count) await new Promise(resolve => { received = resolve; });
  };
  const respond = index => {
    replies[index].writeHead(200, { 'content-type': 'application/json' });
    replies[index].end(JSON.stringify({ data: [
      { id: 'base-model', supported_reasoning_efforts: ['high'], context_length: 64000, max_output_tokens: 8192, input_modalities: ['text', 'image'] },
      { id: 'changed-model', supported_reasoning_efforts: ['high'] },
      { id: 'new-model', supported_reasoning_efforts: ['low'], context_length: 32000, input_modalities: ['text', 'image'] },
    ] }));
  };
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const file = path.join(dir, 'connections.json');
  fs.writeFileSync(file, JSON.stringify([
    { id: 'base', model: 'base-model', baseUrl, reasoningEfforts: ['low'] },
    { id: 'changed', model: 'changed-model', baseUrl },
    { id: 'deleted', model: 'changed-model', baseUrl },
    { id: 'otherapi', model: 'new-model', baseUrl, wireApi: 'responses' },
  ]));
  const open = () => createModelCatalog(dir, openCliConnections(dir, {}));
  const refresh = open().refresh();
  await waitForRequest(1);
  const addition = open().add('base', ['new-model']);
  await waitForRequest(2);
  respond(1);
  assert.deepEqual(await addition, ['newmodel']);
  const changed = JSON.parse(fs.readFileSync(file, 'utf8')).filter(row => row.id !== 'deleted');
  changed[0].reasoningEfforts = ['medium'];
  changed[0].effortOverride = ['low'];
  changed[0].contextTokens = 24000;
  changed[0].providerOutputTokens = 4096;
  changed[0].supportsImages = false;
  changed[1].model = 'replaced-model';
  fs.writeFileSync(file, JSON.stringify(changed));
  respond(0);
  assert.deepEqual(await refresh, []);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after.map(row => row.id), ['base', 'changed', 'otherapi', 'newmodel']);
  assert.deepEqual(after[0].reasoningEfforts, ['medium']);
  assert.deepEqual(after[0].effortOverride, ['low']);
  assert.equal(after[0].contextTokens, 24000);
  assert.equal(after[0].providerOutputTokens, 4096);
  assert.equal(after[0].supportsImages, false);
  assert.equal(after[1].model, 'replaced-model');
  assert.equal(after[1].reasoningEfforts, undefined);
  assert.equal(after[2].wireApi, 'responses');
  assert.equal(after[3].model, 'new-model');
  assert.equal(openCliConnections(dir, {}).listConnections().find(row => row.id === 'newmodel').supportsImages, true);

  const repeat = open().add('base', ['new-model']);
  await waitForRequest(3);
  respond(2);
  assert.deepEqual(await repeat, ['newmodel']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 4);
});

test('refresh separates OpenAI, Anthropic, and Gemini discovery endpoints on the same address', async t => {
  const dir = directory(t);
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.headers['x-goog-api-key']) {
      res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-pro', inputTokenLimit: 1048576 }] }));
    } else if (req.headers['x-api-key']) {
      res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-5', max_input_tokens: 200000 }], has_more: false }));
    } else {
      res.end(JSON.stringify({ data: [{ id: 'gpt-4o', context_length: 128000 }] }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const file = path.join(dir, 'connections.json');
  fs.writeFileSync(file, JSON.stringify([
    { id: 'oa', model: 'gpt-4o', baseUrl: base, apiKeyEnv: 'MULTI_KEY' },
    { id: 'cl', model: 'claude-sonnet-4-5', baseUrl: base, apiKeyEnv: 'MULTI_KEY', wireApi: 'anthropic' },
    { id: 'gm', model: 'gemini-2.5-pro', baseUrl: base, apiKeyEnv: 'MULTI_KEY', wireApi: 'gemini' },
  ]));
  const report = await createModelCatalog(dir, openCliConnections(dir, { MULTI_KEY: 'key' })).refresh();
  assert.deepEqual(report, []);
  assert.equal(requests.length, 3);
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rows[0].contextTokens, 128000);
  assert.equal(rows[1].contextTokens, 200000);
  assert.equal(rows[2].contextTokens, undefined);
});

test('new CLI models default to 512K unless provider max context is smaller', async t => {
  const dir = directory(t);
  const service = await provider(t, [
    { id: 'gpt-6.3-astra', context_window: 272000, max_context_window: 1000000 },
    { id: 'gemini-1m', context_length: 1048576, max_context_length: 1048576 },
    { id: 'small-max', max_context_window: 131072 },
    { id: 'small-ctx', context_length: 200000 },
  ]);
  const file = path.join(dir, 'connections.json');
  fs.writeFileSync(file, JSON.stringify([{ id: 'c', model: 'seed', baseUrl: service.baseUrl }]));
  const catalog = createModelCatalog(dir, openCliConnections(dir, {}));
  await catalog.add('c', ['gpt-6.3-astra', 'gemini-1m', 'small-max', 'small-ctx']);
  const rows = Object.fromEntries(JSON.parse(fs.readFileSync(file, 'utf8')).map(row => [row.model, row]));
  assert.equal(rows['gpt-6.3-astra'].contextTokens, undefined);
  assert.equal(rows['gemini-1m'].contextTokens, undefined);
  assert.equal(rows['small-max'].contextTokens, 131072);
  assert.equal(rows['small-ctx'].contextTokens, 200000);
});

test('discover refuses to add results if the source changed while fetching', async t => {
  const dir = directory(t);
  let respond;
  let requested;
  const request = new Promise(resolve => { requested = resolve; });
  const server = http.createServer((req, res) => {
    respond = () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'new-model' }] }));
    };
    requested();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const file = path.join(dir, 'connections.json');
  const row = { id: 'base', model: 'base-model', baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
  fs.writeFileSync(file, JSON.stringify([row]));
  const addition = createModelCatalog(dir, openCliConnections(dir, {})).add('base', ['new-model']);
  await request;
  const edited = { ...row, baseUrl: 'http://127.0.0.1:1/v1' };
  fs.writeFileSync(file, JSON.stringify([edited]));
  respond();
  await assert.rejects(addition, /模型连接已更改/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [edited]);
});

test('two CLI processes adding the same model reuse one connection', { timeout: 15000 }, async t => {
  const dir = directory(t);
  const pending = [];
  const server = http.createServer((req, res) => {
    pending.push(res);
    if (pending.length !== 2) return;
    for (const response of pending) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: 'new-model' }] }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const file = path.join(dir, 'connections.json');
  fs.writeFileSync(file, JSON.stringify([
    { id: 'base', model: 'base-model', baseUrl: `http://127.0.0.1:${server.address().port}/v1` },
  ]));
  const source = `
    const { createModelCatalog } = require(process.env.AGY_MODEL_MODULE);
    const { openCliConnections } = require(process.env.AGY_CONFIG_MODULE);
    const dir = process.env.AGY_TEST_DIR;
    createModelCatalog(dir, openCliConnections(dir, {})).add('base', ['new-model'])
      .then(ids => process.stdout.write(JSON.stringify(ids)), error => {
        console.error(error.message);
        process.exitCode = 1;
      });
  `;
  const env = {
    AGY_TEST_DIR: dir,
    AGY_MODEL_MODULE: path.resolve(__dirname, '../lab/cli-models.cjs'),
    AGY_CONFIG_MODULE: path.resolve(__dirname, '../lab/cli-config.cjs'),
  };
  const child = () => spawn(process.execPath, ['-e', source], { env });
  const children = [child(), child()];
  t.after(() => children.forEach(process => process.kill()));
  const results = await Promise.all(children.map(async process => {
    let output = '';
    let error = '';
    process.stdout.on('data', chunk => { output += chunk; });
    process.stderr.on('data', chunk => { error += chunk; });
    const [code] = await once(process, 'close');
    assert.equal(code, 0, error);
    return JSON.parse(output);
  }));
  assert.deepEqual(results, [['newmodel'], ['newmodel']]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map(row => row.id), ['base', 'newmodel']);
});


test('discover additions inherit cache profiles and keep OpenRouter caching disabled when off', async t => {
  const { requestFor } = require('../lab/provider.cjs');
  const baseUrl = 'https://openrouter.ai/api/v1';
  const model = 'anthropic/claude-new';
  mockUpstream(t, async url => {
    assert.equal(String(url), baseUrl + '/models');
    return Response.json({ data: [{ id: model }] });
  });
  for (const cacheProfile of ['off', 'openai', 'anthropic', 'xai', 'auto']) {
    const dir = directory(t);
    const file = path.join(dir, 'connections.json');
    const source = { id: 'base', model: 'anthropic/claude-base', baseUrl, apiKeyEnv: 'TEST_KEY', cacheProfile };
    fs.writeFileSync(file, JSON.stringify([source]));
    const open = () => openCliConnections(dir, { TEST_KEY: 'local-test-key' });
    const [id] = await createModelCatalog(dir, open()).add('base', [model]);
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(rows[0], source);
    assert.equal(rows[1].id, id);
    assert.equal(rows[1].model, model);
    assert.equal(rows[1].cacheProfile, cacheProfile);
    assert.equal(rows[1].apiKeyEnv, 'TEST_KEY');
    const connection = await open().getConnection(id);
    assert.equal(connection.cacheProfile, cacheProfile === 'auto' ? undefined : cacheProfile);
    if (cacheProfile === 'off') {
      const request = {
        systemInstruction: { parts: [{ text: 'Host rules.' }] },
        contents: [{ role: 'user', parts: [{ text: 'Hello.' }] }],
      };
      assert.doesNotMatch(JSON.stringify(requestFor(connection, request)), /cache_control/);
      assert.match(JSON.stringify(requestFor({ ...connection, cacheProfile: undefined }, request)), /cache_control/,
        'the same OpenRouter model in auto mode would receive cache breakpoints');
    }
  }
});

for (const existingProfile of [undefined, 'auto']) {
  test(`discover separates off from ${existingProfile ?? 'default'} and reuses the matching profile`, async t => {
    const dir = directory(t);
    const service = await provider(t, [{ id: 'new-model' }]);
    const file = path.join(dir, 'connections.json');
    const source = { id: 'base', model: 'base-model', baseUrl: service.baseUrl, cacheProfile: 'off' };
    const existing = { id: 'existing', model: 'new-model', baseUrl: service.baseUrl,
      ...(existingProfile ? { cacheProfile: existingProfile } : {}) };
    fs.writeFileSync(file, JSON.stringify([source, existing]));
    const open = () => createModelCatalog(dir, openCliConnections(dir, {}));
    const [id] = await open().add('base', ['new-model']);
    assert.notEqual(id, 'existing');
    const saved = fs.readFileSync(file, 'utf8');
    const rows = JSON.parse(saved);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.slice(0, 2), [source, existing]);
    assert.equal(rows[2].cacheProfile, 'off');
    assert.deepEqual(await open().add('base', ['new-model']), [id]);
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
  });
}

test('discover treats explicit auto and omitted cacheProfile as the same connection', async t => {
  const dir = directory(t);
  const service = await provider(t, [{ id: 'new-model' }]);
  const file = path.join(dir, 'connections.json');
  const saved = JSON.stringify([
    { id: 'base', model: 'base-model', baseUrl: service.baseUrl, cacheProfile: 'auto' },
    { id: 'existing', model: 'new-model', baseUrl: service.baseUrl },
  ]);
  fs.writeFileSync(file, saved);
  assert.deepEqual(await createModelCatalog(dir, openCliConnections(dir, {})).add('base', ['new-model']), ['existing']);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
});

test('discover refuses additions when the source cache profile changes during the fetch', async t => {
  const dir = directory(t);
  const baseUrl = 'https://openrouter.ai/api/v1';
  const file = path.join(dir, 'connections.json');
  const source = { id: 'base', model: 'anthropic/claude-base', baseUrl, cacheProfile: 'off' };
  fs.writeFileSync(file, JSON.stringify([source]));
  const requested = Promise.withResolvers();
  const reply = Promise.withResolvers();
  mockUpstream(t, async url => {
    assert.equal(String(url), baseUrl + '/models');
    requested.resolve();
    return reply.promise;
  });
  const addition = createModelCatalog(dir, openCliConnections(dir, {})).add('base', ['anthropic/claude-new']);
  await requested.promise;
  const edited = JSON.stringify([{ ...source, cacheProfile: 'anthropic' }]);
  fs.writeFileSync(file, edited);
  reply.resolve(Response.json({ data: [{ id: 'anthropic/claude-new' }] }));
  await assert.rejects(addition, /模型连接已更改/);
  assert.equal(fs.readFileSync(file, 'utf8'), edited);
});

test('CLI preserves discovered output limits across add, refresh and reload', async t => {
  const dir = directory(t);
  const file = path.join(dir, 'connections.json');
  const base = { id: 'source', model: 'source', baseUrl: 'https://relay.example/v1', apiKeyEnv: 'KEY', wireApi: 'anthropic' };
  fs.writeFileSync(file, JSON.stringify([base]));
  let limit = 8192;
  const model = 'claude-sonnet-4-5';
  mockUpstream(t, async () => Response.json({ data: [{ id: base.model }, { id: model, max_tokens: limit }] }));
  const open = () => openCliConnections(dir, { KEY: 'test' });
  const [id] = await createModelCatalog(dir, open()).add('source', [model]);
  const { requestFor } = require('../lab/anthropic.cjs');
  async function check(expected) {
    const connection = await open().getConnection(id);
    assert.equal(connection.providerOutputTokens, expected);
    assert.equal(requestFor(connection, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'high').max_tokens, expected);
  }
  await check(8192);
  limit = 4096;
  assert.deepEqual(await createModelCatalog(dir, open()).refresh(), []);
  await check(4096);
  limit = undefined;
  await createModelCatalog(dir, open()).refresh();
  await check(4096);
  fs.writeFileSync(file, JSON.stringify([{ ...base, providerOutputTokens: 10 }]));
  assert.throws(open, /providerOutputTokens/);
});
