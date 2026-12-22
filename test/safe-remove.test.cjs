'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeEntryNoFollow } = require('../lab/safe-remove.cjs');
const { replaceWithLink } = require('../lab/shared-config.cjs');
const { applyHistoryMode } = require('../lab/history-sync.cjs');

const type = process.platform === 'win32' ? 'junction' : 'dir';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cleanup-'));
  t.after(() => removeEntryNoFollow(root));
  const original = path.join(root, 'original');
  fs.mkdirSync(original);
  fs.writeFileSync(path.join(original, 'keep'), 'original data');
  // Stock Node may handle junctions correctly even when the packaged Electron fails.
  t.mock.method(fs, 'rmSync', () => assert.fail('unexpected rmSync'));
  return { root, original, check: () => assert.equal(fs.readFileSync(path.join(original, 'keep'), 'utf8'), 'original data') };
}

test('removing a directory link or a missing entry leaves the destination intact', t => {
  const { root, original, check } = fixture(t);
  const link = path.join(root, 'link');
  fs.symlinkSync(original, link, type);
  removeEntryNoFollow(link);
  assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined);
  removeEntryNoFollow(link);
  check();
});

test('nested cleanup unlinks dangling and directory links without traversing them', t => {
  const { root, original, check } = fixture(t);
  const tree = path.join(root, 'tree');
  const nested = path.join(tree, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'file'), 'local');
  fs.symlinkSync(original, path.join(nested, 'shared'), type);
  fs.symlinkSync(path.join(root, 'missing'), path.join(tree, 'dangling'), type);
  removeEntryNoFollow(tree);
  assert.equal(fs.existsSync(tree), false);
  check();
});

test('history separation cleans up staged links without touching original data', t => {
  const { root, original, check } = fixture(t);
  const lab = path.join(root, 'lab', 'agy-lab');
  const app = path.join(original, 'antigravity');
  const file = path.join(app, 'brain', 'keep');
  const log = { info() {} };
  const localProjects = path.join(root, 'lab', 'config', 'projects');
  fs.mkdirSync(localProjects, { recursive: true });
  fs.writeFileSync(path.join(localProjects, 'first.json'), JSON.stringify({ id: 'first' }));
  applyHistoryMode(lab, app, 'shared', { log });
  fs.writeFileSync(file, 'shared data');
  applyHistoryMode(lab, app, 'separate', { log });
  assert.equal(fs.readFileSync(file, 'utf8'), 'shared data');
  assert.equal(fs.readdirSync(lab).some(name => name.startsWith('.agy-history-')), false);
  check();
});

for (const fail of [true, false]) {
  test(`cross-volume Skills move protects links during ${fail ? 'failed copy cleanup' : 'source removal'}`, t => {
    const { root, original, check } = fixture(t);
    const from = path.join(root, 'skills');
    const to = path.join(root, 'destination');
    fs.mkdirSync(from);
    fs.symlinkSync(original, path.join(from, 'nested'), type);
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (source, target) => {
      if (source === from && target === to) throw Object.assign(new Error('different volumes'), { code: 'EXDEV' });
      return rename(source, target);
    });
    t.mock.method(fs, 'cpSync', (source, staged) => {
      assert.equal(source, from);
      fs.mkdirSync(staged);
      fs.symlinkSync(original, path.join(staged, 'nested'), type);
      if (fail) throw new Error('incomplete copy');
    });
    const move = () => replaceWithLink(from, to, true, process.platform, true);
    if (fail) assert.throws(move, /incomplete copy/);
    else move();
    assert.equal(fs.lstatSync(from).isSymbolicLink(), !fail);
    assert.equal(fs.existsSync(to), !fail);
    assert.equal(fs.existsSync(to + '.agy-lab-copy'), false);
    check();
  });
}
