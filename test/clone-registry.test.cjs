'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCloneRegistry, MAX_CLONES } = require('../lab/clone-registry.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-clone-registry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('creates, persists across instances, updates, and removes clones atomically', t => {
  const dir = tempDir(t);
  const reg = createCloneRegistry(dir);
  const first = reg.create({ name: '项目 A', preferredGoogleEmail: 'a@example.test' });
  const second = reg.create({ name: '项目 B', preferredGoogleEmail: 'b@example.test' });
  assert.equal(first.id, 'clone-1');
  assert.equal(second.id, 'clone-2');
  assert.notEqual(first.color, second.color);

  const reloaded = createCloneRegistry(dir);
  assert.deepEqual(reloaded.list().map(row => row.id), ['clone-1', 'clone-2']);
  assert.equal(reloaded.get('clone-1').name, '项目 A');

  const updated = reloaded.update('clone-1', { name: '项目 A2', preferredGoogleEmail: 'c@example.test' });
  assert.equal(updated.name, '项目 A2');
  assert.equal(updated.preferredGoogleEmail, 'c@example.test');

  reloaded.remove('clone-2');
  assert.deepEqual(reloaded.list().map(row => row.id), ['clone-1']);
  const storeFile = path.join(dir, 'clones', 'registry.json');
  assert.equal(fs.statSync(storeFile).mode & 0o777, 0o600);
});

test('validates names, colors, emails, and enforces max clone cap', t => {
  const dir = tempDir(t);
  const reg = createCloneRegistry(dir);
  assert.throws(() => reg.create({ name: '   ' }), /1 至 32/);
  assert.throws(() => reg.create({ name: 'x', color: 'red' }), /色标/);
  assert.throws(() => reg.create({ name: 'x', preferredGoogleEmail: 'not-an-email' }), /Google 账号无效/);
  for (let i = 0; i < MAX_CLONES; i++) reg.create({ name: `分身 ${i + 1}` });
  assert.throws(() => reg.create({ name: '超出上限' }), /最多只能创建/);
});
