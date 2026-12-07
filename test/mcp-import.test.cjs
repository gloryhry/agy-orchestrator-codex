'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectMcpJson, importMcpJson, ensureMcpConfigDir } = require('../lab/mcp-import.cjs');

const wrap = mcpServers => JSON.stringify({ mcpServers });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'Lab');
  const directory = path.join(profile, 'gemini', 'config');
  return { root, profile, directory, file: path.join(directory, 'mcp_config.json') };
}

test('preview exposes only metadata; selected imports preserve existing settings', t => {
  const { file, profile, directory } = fixture(t);
  fs.mkdirSync(directory, { recursive: true });
  const existing = { mcpServers: { existing: { command: 'original' } }, otherSetting: true };
  fs.writeFileSync(file, JSON.stringify(existing));
  const local = { command: 'npx', args: ['mcp-fixture-package'], env: { EMPTY: '', FIXTURE: '${env:MY_VARIABLE}' } };
  const remote = { url: 'https://service.invalid/mcp', headers: { 'X-Example': '${SOME_VARIABLE}' } };
  const text = wrap({ local, remote, existing: { command: 'replacement' } });
  const { servers, contentId } = inspectMcpJson(text, profile);
  assert.deepEqual(servers, [
    { name: 'local', transport: 'npx', existsInLab: false, defaultSelected: true },
    { name: 'remote', transport: 'https://service.invalid', existsInLab: false, defaultSelected: true },
    { name: 'existing', transport: 'replacement', existsInLab: true, defaultSelected: false },
  ]);
  assert.throws(() => importMcpJson(text, contentId, ['local', 'existing'], profile), /不会覆盖/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), existing);
  assert.deepEqual(importMcpJson(text, contentId, ['remote', 'local'], profile), { imported: ['remote', 'local'] });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...existing, mcpServers: { ...existing.mcpServers, remote, local } });
  assert.deepEqual(fs.readdirSync(directory), ['mcp_config.json']);
});

test('unsafe values are blocked without echoing the values', t => {
  const { file, profile } = fixture(t);
  const inputs = [
    { command: 'tool', env: { FIXTURE: 'example-literal' } },
    { url: 'https://service.invalid/mcp', headers: { 'X-Example': 'example-literal' } },
    { url: 'https://fixture:example-literal@service.invalid' },
    { url: 'https://service.invalid?example-literal' },
    { url: 'https://service.invalid#example-literal' },
    { command: 'tool', args: ['--api-key', 'example-literal'] },
    { command: 'tool', args: ['--token=example-literal'] },
    { command: 'tool', auth: { example: 'example-literal' } },
    { command: 'tool', alwaysAllow: ['action'] },
  ];
  for (const entry of inputs) {
    const text = wrap({ sample: entry });
    const summary = inspectMcpJson(text, profile);
    assert.ok(summary.servers[0].blockedReason);
    assert.doesNotMatch(JSON.stringify(summary), /example-literal/);
    assert.throws(() => importMcpJson(text, summary.contentId, ['sample'], profile));
    assert.equal(fs.existsSync(file), false);
  }
});

test('same service names and preview summaries cannot commit different MCP commands', t => {
  const { file, profile } = fixture(t);
  const first = wrap({ sample: { command: 'tool', args: ['previewed'] }, omitted: { command: 'other' } });
  const second = first.replace('previewed', 'new-file');
  const preview = inspectMcpJson(first, profile);
  assert.deepEqual(inspectMcpJson(second, profile).servers, preview.servers);
  assert.throws(() => importMcpJson(second, preview.contentId, ['sample'], profile), /重新预览/);
  assert.equal(fs.existsSync(profile), false);

  importMcpJson(first, preview.contentId, ['sample'], profile);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    mcpServers: { sample: { command: 'tool', args: ['previewed'] } },
  });
});

test('imports cleanly when Lab has a 0-byte native config file and accepts JSONC input', t => {
  const { file, profile, directory } = fixture(t);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(file, '');
  const jsonc = '\uFEFF{\n  // comment\n  "mcpServers": {\n    "sample": { "command": "npx", "args": ["pkg",], /* keep */ },\n  },\n}\n';
  const preview = inspectMcpJson(jsonc, profile);
  assert.deepEqual(preview.servers, [
    { name: 'sample', transport: 'npx', existsInLab: false, defaultSelected: true },
  ]);
  assert.deepEqual(importMcpJson(jsonc, preview.contentId, ['sample'], profile), { imported: ['sample'] });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    mcpServers: { sample: { command: 'npx', args: ['pkg'] } },
  });
});

test('inserts into the current Lab JSONC map without rewriting comments or other options', t => {
  const { file, profile, directory } = fixture(t);
  fs.mkdirSync(directory, { recursive: true });
  const prefix = '\uFEFF{\r\n  "extra": {"mcpServers": {"nested": {}}},\r\n  "mcp\\u0053ervers": {';
  const suffix = '\r\n    // Existing service note\r\n    "old" : {"command":"keep"},\r\n  },\r\n}\r\n';
  fs.writeFileSync(file, prefix + suffix);
  for (const name of ['first', 'second']) {
    const input = wrap({ [name]: { command: 'npx' } });
    const { contentId } = inspectMcpJson(input, profile);
    importMcpJson(input, contentId, [name], profile);
  }
  const after = fs.readFileSync(file, 'utf8');
  assert.ok(after.startsWith(prefix));
  assert.ok(after.endsWith(suffix));
  assert.equal(inspectMcpJson(wrap({ first: { command: 'test' }, second: { command: 'test' }, old: { command: 'test' } }), profile)
    .servers.every(server => server.existsInLab), true);
});

for (const [label, before, unchanged] of [
  ['comment-only', '// no services yet', '// no services yet\n{'],
  ['blank with a comment', '\u3000// keep\u3000note', '// keep\u3000note\n{'],
  ['missing server map', '{\n  "extra": "retain this value",\n}', '\n  "extra": "retain this value",\n}'],
  ['null server map', '{"mcpServers": /* empty */ null, "extra": "retain this value",}', '}, "extra": "retain this value",}'],
]) {
  test('preserves the surrounding Lab configuration when its server map is ' + label, t => {
    const { file, profile, directory } = fixture(t);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(file, before);
    const input = wrap({ imported: { command: 'npx' } });
    const { contentId } = inspectMcpJson(input, profile);
    importMcpJson(input, contentId, ['imported'], profile);
    assert.ok(fs.readFileSync(file, 'utf8').includes(unchanged));
    assert.equal(inspectMcpJson(input, profile).servers[0].existsInLab, true);
  });
}

test('opening the local config folder creates no MCP configuration', t => {
  const { directory, file, profile } = fixture(t);
  assert.equal(ensureMcpConfigDir(profile), directory);
  assert.equal(fs.statSync(directory).isDirectory(), true);
  assert.equal(fs.existsSync(file), false);
});

for (const location of ['', 'gemini', 'gemini/config', 'gemini/config/mcp_config.json']) {
  test(`preview, import and folder opening reject a link at ${location || 'the Lab profile'}`,
    { skip: process.platform === 'win32' }, t => {
      const { root, profile } = fixture(t);
      const text = wrap({ sample: { command: 'tool' } });
      const { contentId } = inspectMcpJson(text, profile);
      const external = path.join(root, 'external');
      fs.mkdirSync(external);
      const isFile = location.endsWith('.json');
      const target = isFile ? path.join(external, 'fixture.json') : external;
      if (isFile) fs.writeFileSync(target, wrap({}));
      const link = path.join(profile, location);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(target, link);

      assert.throws(() => inspectMcpJson(text, profile), /包含链接/);
      assert.throws(() => importMcpJson(text, contentId, ['sample'], profile), /包含链接/);
      assert.throws(() => ensureMcpConfigDir(profile), /包含链接/);
      assert.deepEqual(fs.readdirSync(external), isFile ? ['fixture.json'] : []);
      if (isFile) assert.equal(fs.readFileSync(target, 'utf8'), wrap({}));
    });
}
