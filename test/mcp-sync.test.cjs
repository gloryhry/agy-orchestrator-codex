'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const {
  applyMcpMode, getSyncState, prepareMcpSync, readMode, startMcpSync, writeMode,
} = require('../lab/mcp-sync.cjs');

const local = '{"mcpServers":{"local-fixture":{}}}\n';
const oldSource = '{"mcpServers":{"old-fixture":{}}}\n';
const pendingSource = '{"mcpServers":{"pending-fixture":{}}}\n';
const original = '{\r\n  "mcpServers": {\r\n'
  + '    "command-fixture": { "command": "fixture", "env": { "EXAMPLE_ONLY": "synthetic-env-value" } },\r\n'
  + '    "remote-fixture": { "headers": { "X-Fixture": "synthetic-header-value" } }\r\n'
  + '  },\r\n  "extra": { "label": "合成配置", "enabled": true }\r\n}\r\n';
const edited = '{"mcpServers":{"synthetic-lab-edit":{}}}\n';
const invalidText = 'synthetic-invalid-value';

function write(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function exists(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

function digest(content) {
  return content === null ? null : createHash('sha256').update(content).digest('hex');
}

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-sync-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const originalGeminiDir = path.join(root, 'original-gemini');
  const userData = path.join(root, 'lab-user-data');
  const labGeminiDir = path.join(userData, 'gemini');
  const source = path.join(originalGeminiDir, 'config', 'mcp_config.json');
  const target = path.join(labGeminiDir, 'config', 'mcp_config.json');
  const entries = [];
  const record = (...parts) => entries.push(parts.map(part => typeof part === 'string' ? part : JSON.stringify(part)).join(' '));
  const log = { info: record, warn: record, error: record };
  const options = { userData, originalGeminiDir, log };
  return {
    root, originalGeminiDir, labGeminiDir, userData, source, target, entries, options,
    backup: `${target}.lab-local`, state: path.join(userData, 'mcp-sync-state.json'),
    settings: path.join(userData, 'mcp-sync.json'),
    apply: mode => applyMcpMode(userData, originalGeminiDir, mode, { log }),
  };
}

function assertRedacted(...parts) {
  const text = parts.map(part => typeof part === 'string' ? part : JSON.stringify(part)).join('\n');
  assert.doesNotMatch(text, /synthetic-(?:env-value|header-value|invalid-value|lab-edit)/);
}

function seedState(f, { saved = local, managed = null, pending = null }) {
  write(f.state, JSON.stringify({
    version: 1, managed: true, hasBackup: saved !== null,
    backupSha256: digest(saved), managedSha256: digest(managed), pendingSha256: digest(pending),
  }));
}

function assertSeparate(f, expected = local) {
  if (expected === null) assert.equal(exists(f.target), false);
  else assert.equal(read(f.target), expected);
  assert.equal(exists(f.backup), false);
  assert.equal(exists(f.state), false);
}

function dialogFixture() {
  const calls = [];
  let choice = 0;
  return {
    calls,
    choose(value) { choice = value; },
    dialog: {
      showMessageBoxSync(options) { calls.push(options); return choice; },
      showErrorBox(title, message) { calls.push({ title, message }); },
    },
  };
}

test('defaults to separate MCP without accessing or changing the original configuration', context => {
  const f = fixture(context);
  write(f.target, local);
  write(f.source, invalidText);
  assert.equal(readMode(f.userData), 'separate');
  assert.equal(getSyncState(f.userData).mode, 'separate');
  assert.deepEqual(f.apply('separate'), { active: 'separate', sourceStatus: 'separate', serverCount: null });
  assert.equal(startMcpSync(f.options), 'separate');
  assertSeparate(f);
  assert.equal(read(f.source), invalidText);
  assert.equal(exists(f.settings), false);
  assert.throws(() => writeMode(f.userData, 'unsupported'));
  assert.equal(readMode(f.userData), 'separate');
});

for (const [label, locate] of [
  ['user data', f => f.userData],
  ['gemini', f => f.labGeminiDir],
  ['config', f => path.dirname(f.target)],
]) {
  test(`separate startup ignores a linked ${label} directory only until recovery is needed`, context => {
    const f = fixture(context);
    const dialogs = dialogFixture();
    const options = { ...f.options, dialog: dialogs.dialog };
    write(f.target, pendingSource);
    const directory = locate(f);
    const relocated = path.join(f.root, 'relocated');
    fs.renameSync(directory, relocated);
    fs.symlinkSync(relocated, directory, process.platform === 'win32' ? 'junction' : 'dir');

    assert.equal(startMcpSync(options), 'separate');
    assert.deepEqual(dialogs.calls, []);
    assert.equal(exists(f.settings), false);
    assert.equal(exists(f.state), false);

    write(f.backup, local);
    seedState(f, { pending: pendingSource });
    const journal = read(f.state);
    assert.equal(startMcpSync(options), undefined);
    assert.equal(dialogs.calls.length, 1);
    assert.match(dialogs.calls[0].message, /链接/);
    assert.ok(fs.lstatSync(directory).isSymbolicLink());
    assert.equal(read(f.state), journal);
    assert.equal(read(f.backup), local);
    assert.equal(read(f.target), pendingSource);
  });
}

test('a linked user data directory cannot be used to write or ignore sync settings', context => {
  const f = fixture(context);
  const relocated = path.join(f.root, 'relocated');
  fs.mkdirSync(relocated);
  fs.symlinkSync(relocated, f.userData, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => writeMode(f.userData, 'shared'), /链接/);
  assert.deepEqual(fs.readdirSync(relocated), []);

  const setting = '{"mode":"shared"}\n';
  write(f.settings, setting);
  const dialogs = dialogFixture();
  assert.equal(startMcpSync({ ...f.options, dialog: dialogs.dialog }), undefined);
  assert.equal(dialogs.calls.length, 1);
  assert.match(dialogs.calls[0].detail, /链接/);
  assert.equal(read(f.settings), setting);
  assert.deepEqual(fs.readdirSync(relocated), ['mcp-sync.json']);
});

test('copies bytes without interpreting server fields and resyncs without replacing the original Lab backup', context => {
  const f = fixture(context);
  write(f.source, original, 0o644);
  write(f.target, local, 0o644);
  if (process.platform !== 'win32') fs.chmodSync(f.target, 0o644);
  writeMode(f.userData, 'shared');
  assert.equal(readMode(f.userData), 'shared');
  assert.equal(getSyncState(f.userData).mode, 'shared');
  assert.deepEqual(prepareMcpSync(f.options), { active: 'shared', sourceStatus: 'synced', serverCount: 2 });
  assert.deepEqual(fs.readFileSync(f.target), Buffer.from(original));
  assert.deepEqual(fs.readFileSync(f.source), Buffer.from(original));
  assert.equal(read(f.backup), local);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(f.target).mode & 0o777, 0o600);
    assert.equal(fs.statSync(f.backup).mode & 0o777, 0o644);
  }

  const updated = `\uFEFF${pendingSource}`;
  write(f.source, updated);
  assert.deepEqual(f.apply('shared'), { active: 'shared', sourceStatus: 'synced', serverCount: 1 });
  assert.equal(startMcpSync(f.options), 'shared');
  assert.deepEqual(fs.readFileSync(f.target), Buffer.from(pendingSource));
  assert.equal(read(f.backup), local);
  assert.equal(read(f.source), updated);
  assertRedacted(read(f.state), read(f.settings), getSyncState(f.userData), f.entries);

  writeMode(f.userData, 'separate');
  assert.equal(startMcpSync(f.options), 'separate');
  assertSeparate(f);
  assert.equal(read(f.source), updated);
});

for (const missing of ['original directory', 'original config directory', 'original MCP file']) {
  test(`treats a missing ${missing} as an empty MCP configuration`, context => {
    const f = fixture(context);
    if (missing === 'original config directory') fs.mkdirSync(f.originalGeminiDir);
    if (missing === 'original MCP file') fs.mkdirSync(path.dirname(f.source), { recursive: true });
    assert.deepEqual(f.apply('shared'), { active: 'shared', sourceStatus: 'missing', serverCount: 0 });
    assert.deepEqual(JSON.parse(read(f.target)), { mcpServers: {} });
    assert.equal(exists(f.source), false);
    assert.equal(exists(f.backup), false);
    f.apply('separate');
    assertSeparate(f, null);
  });
}

test('clears the managed snapshot when the original MCP file disappears and restores the unsynced Lab file later', context => {
  const f = fixture(context);
  write(f.source, original);
  write(f.target, local);
  f.apply('shared');
  fs.unlinkSync(f.source);
  assert.deepEqual(f.apply('shared'), { active: 'shared', sourceStatus: 'missing', serverCount: 0 });
  assert.deepEqual(JSON.parse(read(f.target)), { mcpServers: {} });
  assert.equal(read(f.backup), local);
  f.apply('separate');
  assertSeparate(f);
});

for (const [label, content, expectedBytes, expectedCount] of [
  ['empty file', '', '{\n  "mcpServers": {}\n}\n', 0],
  ['whitespace only', '  \r\n\t ', '{\n  "mcpServers": {}\n}\n', 0],
  ['BOM only', '\uFEFF', '{\n  "mcpServers": {}\n}\n', 0],
  ['comment only', '// disabled\n/* none */\n', '{\n  "mcpServers": {}\n}\n', 0],
  ['empty object', '{}', '{}', 0],
  ['null server map', '{"mcpServers":null}', '{"mcpServers":null}', 0],
  [
    'JSONC with comments, trailing commas, and URL strings',
    '\uFEFF{\r\n  // line comment\r\n  "mcpServers": {\r\n'
      + '    "remote-fixture": { "url": "https://service.invalid/a//b/*keep*/", "args": ["escaped \\" // ok",], },\r\n'
      + '    /* block comment */\r\n'
      + '    // "disabled-fixture": { "command": "npx" }\r\n'
      + '  },\r\n}\r\n',
    '{\r\n  // line comment\r\n  "mcpServers": {\r\n'
      + '    "remote-fixture": { "url": "https://service.invalid/a//b/*keep*/", "args": ["escaped \\" // ok",], },\r\n'
      + '    /* block comment */\r\n'
      + '    // "disabled-fixture": { "command": "npx" }\r\n'
      + '  },\r\n}\r\n',
    1,
  ],
]) {
  test(`accepts native MCP input (${label})`, context => {
    const f = fixture(context);
    write(f.target, local);
    write(f.source, content);
    assert.deepEqual(f.apply('shared'), { active: 'shared', sourceStatus: 'synced', serverCount: expectedCount });
    assert.equal(read(f.target), expectedBytes);
    assert.equal(read(f.backup), local);
    assert.equal(read(f.source), content);
    assert.deepEqual(f.apply('shared'), { active: 'shared', sourceStatus: 'synced', serverCount: expectedCount });
    f.apply('separate');
    assertSeparate(f);
  });
}

for (const [label, content] of [
  ['malformed', `{"mcpServers":${invalidText}}`],
  ['non-object root array', '[]'],
  ['non-object root null', 'null'],
  ['invalid server map', `{"mcpServers":["${invalidText}"]}`],
  ['unterminated block comment', `{"mcpServers":{} /* ${invalidText}`],
  ['leading comma', '{,}'],
  ['double comma', `{"mcpServers":{"a":{"args":["${invalidText}",,]}}}`],
  ['double UTF-8 BOM', Buffer.from('\uFEFF\uFEFF{"mcpServers":{}}')],
  ['double UTF-8 BOM with only whitespace', Buffer.from('\uFEFF\uFEFF\r\n')],
  ['invalid UTF-8', Buffer.from([0x7b, 0xff, 0x7d])],
  ['oversized', `{"mcpServers":{},"extra":"${invalidText}${' '.repeat(1024 * 1024)}"}`],
]) {
  test(`rejects original MCP input (${label}) before changing Lab files`, context => {
    const f = fixture(context);
    write(f.target, local);
    write(f.source, content);
    assert.throws(() => f.apply('shared'), error => {
      assertRedacted(error.message, error.stack, error.cause?.message);
      return true;
    });
    assertSeparate(f);
    assertRedacted(f.entries, getSyncState(f.userData));
  });
}

for (const [label, locate, directory] of [
  ['original directory', f => f.originalGeminiDir, true],
  ['original config directory', f => path.dirname(f.source), true],
  ['original MCP file', f => f.source, false],
  ['Lab user data directory', f => f.userData, true],
  ['Lab gemini directory', f => f.labGeminiDir, true],
  ['Lab config directory', f => path.dirname(f.target), true],
  ['Lab MCP file', f => f.target, false],
  ['Lab backup', f => f.backup, false],
  ['Lab state marker', f => f.state, false],
]) {
  test(`rejects a symlink at the ${label} without modifying its destination`, {
    skip: process.platform === 'win32',
  }, context => {
    const f = fixture(context);
    const link = locate(f);
    const destination = path.join(f.root, 'outside');
    const sentinel = directory ? path.join(destination, 'sentinel') : destination;
    write(sentinel, local);
    if (!label.startsWith('original')) write(f.source, original);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(destination, link, directory ? 'dir' : 'file');

    assert.throws(() => f.apply('shared'));
    assert.equal(fs.readlinkSync(link), destination);
    assert.equal(read(sentinel), local);
    if (directory) assert.deepEqual(fs.readdirSync(destination), ['sentinel']);
    if (link !== f.target) assert.equal(exists(f.target), false);
  });
}

test('cannot read or overwrite a linked sync setting', { skip: process.platform === 'win32' }, context => {
  const f = fixture(context);
  const destination = path.join(f.root, 'other-setting.json');
  const sourceSetting = '{"mode":"shared"}\n';
  write(destination, sourceSetting);
  fs.mkdirSync(f.userData);
  fs.symlinkSync(destination, f.settings, 'file');
  assert.throws(() => readMode(f.userData), /链接/);
  assert.throws(() => writeMode(f.userData, 'separate'), /链接/);
  assert.equal(read(destination), sourceSetting);
});

test('does not overwrite or use a Lab backup with no ownership marker', context => {
  const f = fixture(context);
  write(f.source, original);
  write(f.target, local);
  write(f.backup, oldSource);
  assert.throws(() => f.apply('shared'));
  assert.throws(() => f.apply('separate'), /缺少对应的同步状态/);
  assert.equal(read(f.target), local);
  assert.equal(read(f.backup), oldSource);
  assert.equal(exists(f.state), false);
});

test('a failed startup can exit or switch to separate without leaking config input', context => {
  const f = fixture(context);
  const dialogs = dialogFixture();
  const options = { ...f.options, dialog: dialogs.dialog };
  write(f.target, local);
  write(f.source, `{"mcpServers":{"${invalidText}":`);
  writeMode(f.userData, 'shared');

  assert.equal(prepareMcpSync(options), undefined);
  assert.equal(readMode(f.userData), 'shared');
  assertSeparate(f);
  assert.equal(dialogs.calls.length, 1);

  dialogs.choose(1);
  assert.equal(startMcpSync(options), 'separate');
  assert.equal(readMode(f.userData), 'separate');
  assert.equal(getSyncState(f.userData).mode, 'separate');
  assertSeparate(f);
  assert.equal(dialogs.calls.length, 2);
  assertRedacted(dialogs.calls, f.entries, read(f.settings), getSyncState(f.userData));
});

test('reports invalid ownership in independent mode without changing existing files', context => {
  const f = fixture(context);
  const dialogs = dialogFixture();
  write(f.target, local);
  write(f.backup, oldSource);
  write(f.state, 'null');
  assert.equal(prepareMcpSync({ ...f.options, dialog: dialogs.dialog }), undefined);
  assert.equal(dialogs.calls.length, 1);
  assert.match(dialogs.calls[0].message, /同步状态无效/);
  assert.equal(read(f.target), local);
  assert.equal(read(f.backup), oldSource);
  assert.equal(read(f.state), 'null');
});

test('protects both an edited Lab snapshot and the separate backup until the edit is moved aside', context => {
  const f = fixture(context);
  write(f.target, local);
  write(f.source, original);
  f.apply('shared');
  const managedState = read(f.state);
  write(f.target, edited);
  write(f.source, pendingSource);

  assert.throws(() => f.apply('shared'));
  assert.throws(() => f.apply('separate'));
  assert.equal(read(f.target), edited);
  assert.equal(read(f.backup), local);
  assert.equal(read(f.source), pendingSource);
  assert.equal(read(f.state), managedState);
  assertRedacted(f.entries, getSyncState(f.userData));

  const moved = path.join(f.root, 'saved-edit.json');
  fs.renameSync(f.target, moved);
  assert.equal(f.apply('separate').active, 'separate');
  assertSeparate(f);
  assert.equal(read(moved), edited);
});

test('keeps an edited Lab snapshot as the separate configuration if there was no backup', context => {
  const f = fixture(context);
  write(f.source, original);
  f.apply('shared');
  write(f.target, edited);

  assert.throws(() => f.apply('shared'));
  assert.equal(f.apply('separate').active, 'separate');
  assertSeparate(f, edited);
  assert.equal(read(f.source), original);
  assertRedacted(f.entries, getSyncState(f.userData));
});

for (const [phase, target, backup, managed] of [
  ['pending before backup', local, false, null],
  ['pending after backup', null, true, null],
  ['pending after first overwrite', pendingSource, true, null],
  ['resync before overwrite', oldSource, true, oldSource],
  ['resync after overwrite', pendingSource, true, oldSource],
]) {
  for (const mode of ['separate', 'shared']) {
    test(`recovers to ${mode} after interruption at ${phase}`, context => {
      const f = fixture(context);
      if (target !== null) write(f.target, target);
      if (backup) write(f.backup, local);
      seedState(f, { managed, pending: pendingSource });
      if (mode === 'shared') write(f.source, original);

      const result = f.apply(mode);
      assert.equal(result.active, mode);
      if (mode === 'shared') {
        assert.equal(read(f.target), original);
        assert.equal(read(f.backup), local);
        const state = JSON.parse(read(f.state));
        assert.equal(state.backupSha256, digest(local));
        assert.equal(state.managedSha256, digest(original));
        assert.equal(state.pendingSha256, null);
        f.apply('separate');
      }
      assertSeparate(f);
    });
  }
}

for (const saved of [local, null]) {
  test(`retries separate after ${saved === null ? 'removing managed config' : 'restoring the Lab backup'} before clearing state`, context => {
    const f = fixture(context);
    if (saved !== null) write(f.target, saved);
    seedState(f, { saved, managed: oldSource });
    assert.equal(f.apply('separate').active, 'separate');
    assertSeparate(f, saved);
  });
}
