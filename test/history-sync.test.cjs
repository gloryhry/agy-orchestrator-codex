'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readMode, writeMode, applyHistoryMode, originalRunning } = require('../lab/history-sync.cjs');

const quiet = { info() {}, error(message) { throw new Error(message); } };

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-history-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = path.join(root, 'original');
  const lab = path.join(root, 'lab');
  fs.mkdirSync(path.join(original, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(original, 'conversations', 'o.db'), 'original');
  fs.mkdirSync(path.join(lab, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(lab, 'conversations', 'l.db'), 'lab');
  fs.writeFileSync(path.join(lab, 'conversation_summaries.db'), 'lab index');
  return { root, original, lab };
}

test('defaults to separate history and rejects unknown modes', context => {
  const { root } = fixture(context);
  assert.equal(readMode(root), 'separate');
  assert.equal(writeMode(root, 'shared'), 'shared');
  assert.equal(readMode(root), 'shared');
  assert.throws(() => writeMode(root, 'merged'), /模式无效/);
});

test('shares the history directories, keeps the Lab history aside and restores it', context => {
  const { original, lab } = fixture(context);
  applyHistoryMode(lab, original, 'shared', { log: quiet });
  applyHistoryMode(lab, original, 'shared', { log: quiet });

  assert.deepEqual(fs.readdirSync(path.join(lab, 'conversations')), ['o.db']);
  assert.deepEqual(fs.readdirSync(path.join(lab, 'conversations.lab-local')), ['l.db']);
  // The original side gets empty directories, never the Lab's history.
  assert.deepEqual(fs.readdirSync(path.join(original, 'brain')), []);
  assert.ok(fs.lstatSync(path.join(lab, 'presence')).isSymbolicLink());
  // The summary database stays the Lab's own.
  assert.equal(fs.readFileSync(path.join(lab, 'conversation_summaries.db'), 'utf8'), 'lab index');
  assert.equal(fs.existsSync(path.join(original, 'conversation_summaries.db')), false);

  fs.writeFileSync(path.join(lab, 'conversations', 'new.db'), 'made in Lab');
  assert.ok(fs.existsSync(path.join(original, 'conversations', 'new.db')));

  applyHistoryMode(lab, original, 'separate', { log: quiet });
  assert.deepEqual(fs.readdirSync(path.join(lab, 'conversations')), ['l.db']);
  assert.equal(fs.existsSync(path.join(lab, 'conversations.lab-local')), false);
  assert.equal(fs.existsSync(path.join(lab, 'brain')), false);
  assert.deepEqual(fs.readdirSync(path.join(original, 'conversations')).sort(), ['new.db', 'o.db']);
});

test('detects the original app by its own executable only', () => {
  const run = (status, stdout = '') => () => ({ status, stdout });
  assert.equal(originalRunning('darwin', run(0)), true);
  assert.equal(originalRunning('linux', run(1)), false);
  assert.equal(originalRunning('win32', run(0, '"Antigravity.exe","1234","Console"')), true);
  assert.equal(originalRunning('win32', run(0, 'INFO: No tasks are running')), false);
  assert.equal(originalRunning('darwin', () => ({ error: new Error('missing') })), false);
});
