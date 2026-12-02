'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');

const run = promisify(execFile);
const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
const launcher = path.resolve(__dirname, '../lab/cli-launcher.cjs');
const root = '0a000000-0000-4000-8000-000000000001';
const child = '0a000000-0000-4000-8000-000000000002';
const other = '0a000000-0000-4000-8000-000000000003';
const older = '0a000000-0000-4000-8000-000000000004';

async function cliFixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-cli-errors-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const data = path.join(directory, 'cli-data');
  const cwd = path.join(directory, 'reports');
  await fs.mkdir(cwd);
  const env = { HOME: directory, USERPROFILE: directory, PATH: process.env.PATH, AGY_LAB_CLI_HOME: data };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const cli = (...args) => run(process.execPath, [launcher, 'errors', ...args], { cwd, env });
  return { data, cwd, cli };
}

function varint(value) {
  const bytes = [];
  while (value >= 128) {
    bytes.push((value % 128) + 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...bytes, value]);
}

function storedField(number, value) {
  if (typeof value === 'number') return Buffer.concat([varint(number * 8), varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

function writeNativeConversation(directory, { id, time, error }) {
  const db = new DatabaseSync(path.join(directory, id + '.db'));
  try {
    db.exec(`CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER,
        metadata BLOB, error_details BLOB, step_payload BLOB, step_format INTEGER);`);
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(id, id);
    const metadata = storedField(1, storedField(1, time / 1000));
    // Field 24 is the native ErrorMessage step; field 3 wraps the persisted error details.
    const details = Buffer.concat([storedField(3, error), storedField(7, 429)]);
    const payload = storedField(24, storedField(3, details));
    const insert = db.prepare('INSERT INTO steps VALUES (?, ?, 3, ?, NULL, ?, 0)');
    insert.run(0, 14, metadata, storedField(1, 'ordinary conversation text'));
    insert.run(1, 17, metadata, payload);
  } finally {
    db.close();
  }
}

test('CLI exports existing native errors by conversation and redacts the exported text', {
  skip: !DatabaseSync && 'Node SQLite is unavailable',
}, async t => {
  const { data, cwd, cli } = await cliFixture(t);
  const profile = path.join(data, 'gemini', 'agy-lab-cli');
  const conversations = path.join(profile, 'conversations');
  await fs.mkdir(conversations, { recursive: true });
  const now = Math.floor(Date.now() / 1000) * 1000;
  const samples = [
    { id: root, time: now - 180_000, error: 'Root connection reset' },
    { id: child, parent: root, time: now - 60_000,
      error: 'HTTP 429: quota reached\nRequest ID: req_fixture_429\nAuthorization: Bearer synthetic-fixture-token\nRequest body: {"contents":["synthetic private prompt"]}' },
    { id: other, time: now - 120_000, error: 'Other conversation failed' },
    { id: older, time: now - 8 * 24 * 60 * 60 * 1000, error: 'Expired model failure' },
  ];
  const summaries = new DatabaseSync(path.join(profile, 'conversation_summaries.db'));
  try {
    summaries.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, last_modified_time DATETIME)');
    const summarize = summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)');
    for (const sample of samples) {
      summarize.run(sample.id, sample.parent ?? '', new Date(sample.time).toISOString());
      writeNativeConversation(conversations, sample);
    }
  } finally {
    summaries.close();
  }

  const { stdout: listed } = await cli('--list');
  assert.deepEqual(listed.trim().split('\n').slice(1), [
    `${root}\t2\t${new Date(samples[1].time).toISOString()}`,
    `${other}\t1\t${new Date(samples[2].time).toISOString()}`,
  ]);

  await fs.writeFile(path.join(data, 'mode.json'), '{"mode":"google"}');
  const active = new DatabaseSync(path.join(conversations, child + '.db'));
  try {
    // A separate shell must see the last committed step while the chat is still writing in WAL mode.
    active.exec('PRAGMA journal_mode = WAL; UPDATE steps SET idx = 2 WHERE idx = 1; BEGIN IMMEDIATE');
    await cli();
  } finally {
    active.close();
  }
  const [defaultFile] = await fs.readdir(cwd);
  assert.match(defaultFile, /^Antigravity-Lab-CLI-错误-.+\.txt$/);
  const report = await fs.readFile(path.join(cwd, defaultFile), 'utf8');
  assert.ok(report.includes(`会话 ID：${root}`) && report.includes(`子会话 ID：${child}`));
  assert.match(report, /步骤编号：2/);
  assert.match(report, /Root connection reset/);
  assert.match(report, /HTTP 429: quota reached\nRequest ID: req_fixture_429/);
  assert.doesNotMatch(report, /synthetic-fixture-token|synthetic private prompt|ordinary conversation text|Other conversation failed|Expired model failure/);

  const allFile = 'all errors.txt';
  await cli('--all', '--output', allFile);
  const all = await fs.readFile(path.join(cwd, allFile), 'utf8');
  assert.match(all, /Other conversation failed/);
  assert.doesNotMatch(all, /Expired model failure/);
  await assert.rejects(cli(other, '--output', allFile), /文件已存在/);
  assert.equal(await fs.readFile(path.join(cwd, allFile), 'utf8'), all);

  await cli(other, '--output', 'selected.txt');
  const selected = await fs.readFile(path.join(cwd, 'selected.txt'), 'utf8');
  assert.match(selected, /Other conversation failed/);
  assert.doesNotMatch(selected, /Root connection reset|quota reached/);

  await fs.writeFile(path.join(conversations, '0a000000-0000-4000-8000-000000000005.db'), 'incomplete native database');
  const partial = await cli('--all', '--output', 'partial.txt');
  assert.match(partial.stderr, /部分 CLI 会话未能完整读取/);
  const partialReport = await fs.readFile(path.join(cwd, 'partial.txt'), 'utf8');
  assert.match(partialReport, /Root connection reset/);
  assert.match(partialReport, /1 个会话未能完整读取/);
});

test('CLI reports empty error history without creating a report', async t => {
  const { cwd, cli } = await cliFixture(t);
  const { stdout } = await cli('--output', 'absent.txt');
  assert.match(stdout, /没有可导出的 CLI 会话错误/);
  assert.deepEqual(await fs.readdir(cwd), []);
});
