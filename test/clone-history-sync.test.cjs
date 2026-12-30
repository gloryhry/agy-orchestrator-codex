'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCloneHistorySync } = require('../lab/clone-history-sync.cjs');

function seedConversation(appDir, id, content, mtimeMs) {
  fs.mkdirSync(path.join(appDir, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'brain', id), { recursive: true });
  const pb = path.join(appDir, 'conversations', `${id}.pb`);
  const note = path.join(appDir, 'brain', id, 'notes.txt');
  fs.writeFileSync(pb, `pb:${content}`);
  fs.writeFileSync(note, `brain:${content}`);
  if (mtimeMs != null) {
    fs.utimesSync(pb, mtimeMs / 1000, mtimeMs / 1000);
    fs.utimesSync(note, mtimeMs / 1000, mtimeMs / 1000);
  }
}

test('idle-only commit skips running and active writes, deduplicates hash, and distributes via non-symlink hardlinks', t => {
  const masterDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hist-'));
  t.after(() => fs.rmSync(masterDir, { recursive: true, force: true }));
  let clock = 1_000_000;
  const sync = createCloneHistorySync(masterDir, { now: () => clock, quietWindowMs: 3_000, lockTtlMs: 30_000 });

  const masterApp = path.join(masterDir, 'gemini', 'agy-lab');
  const cloneApp = path.join(masterDir, 'clones', 'clone-1', 'gemini', 'agy-lab');
  seedConversation(masterApp, 'conv_idle_01', 'idle', clock - 10_000);
  seedConversation(masterApp, 'conv_run_002', 'running', clock - 10_000);
  seedConversation(masterApp, 'conv_hot_003', 'hot', clock - 500);

  const first = sync.commitIdleFromInstance({
    instanceId: 'master',
    appDir: masterApp,
    runningIds: ['conv_run_002'],
  });
  assert.deepEqual(first.committed, ['conv_idle_01']);
  assert.ok(first.skipped.includes('conv_run_002'));
  assert.ok(first.skipped.includes('conv_hot_003'));

  // Second commit without changes deduplicates.
  const second = sync.commitIdleFromInstance({
    instanceId: 'master',
    appDir: masterApp,
    runningIds: ['conv_run_002'],
  });
  assert.deepEqual(second.committed, []);

  // Distribute to clone (with clone currently running conv_hot_003 — only idle vault entries go).
  clock += 5_000;
  const dist = sync.syncVaultToInstance({
    instanceId: 'clone-1',
    appDir: cloneApp,
    runningIds: ['conv_hot_003'],
  });
  assert.deepEqual(dist.updated, ['conv_idle_01']);
  assert.equal(fs.existsSync(path.join(cloneApp, 'conversations', 'conv_run_002.pb')), false);
  assert.equal(fs.existsSync(path.join(cloneApp, 'conversations', 'conv_hot_003.pb')), false);
  assert.equal(fs.readFileSync(path.join(cloneApp, 'conversations', 'conv_idle_01.pb'), 'utf8'), 'pb:idle');
  assert.equal(fs.readFileSync(path.join(cloneApp, 'brain', 'conv_idle_01', 'notes.txt'), 'utf8'), 'brain:idle');

  // Verify no POSIX symlinks and no summary db/presence copied.
  const copiedPb = path.join(cloneApp, 'conversations', 'conv_idle_01.pb');
  assert.equal(fs.lstatSync(copiedPb).isSymbolicLink(), false);
  assert.equal(fs.existsSync(path.join(cloneApp, 'conversation_summaries.db')), false);
  assert.equal(fs.existsSync(path.join(cloneApp, 'presence')), false);

  const status = sync.getStatusForInstance(cloneApp, { runningIds: [] });
  assert.equal(status.vaultCount, 1);
  assert.equal(status.pendingUpdates, 0);
});

test('active conversation lock prevents concurrent resume and expires after TTL', t => {
  const masterDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hist-lock-'));
  t.after(() => fs.rmSync(masterDir, { recursive: true, force: true }));
  let clock = 10_000;
  const sync = createCloneHistorySync(masterDir, { now: () => clock, lockTtlMs: 30_000 });

  sync.acquireLock({ conversationId: 'conv_lock_01', holderId: 'clone-1', label: '分身 1', epoch: 1 });
  assert.throws(
    () => sync.acquireLock({ conversationId: 'conv_lock_01', holderId: 'clone-2', label: '分身 2', epoch: 2 }),
    /不能同时在多个窗口继续同一会话/,
  );
  assert.deepEqual(sync.releaseLocksForHolder('clone-2'), []);
  assert.equal(sync.releaseLocksForHolder('clone-1').length, 1);
  const acquired = sync.acquireLock({ conversationId: 'conv_lock_01', holderId: 'clone-2', label: '分身 2', epoch: 2 });
  assert.equal(acquired.holderId, 'clone-2');

  // Advance past TTL -> stale lock expires.
  clock += 35_000;
  const taken = sync.acquireLock({ conversationId: 'conv_lock_01', holderId: 'clone-1', label: '分身 1', epoch: 3 });
  assert.equal(taken.holderId, 'clone-1');
});

test('deletion tombstone prevents resurrection and removes local clone copy', t => {
  const masterDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hist-del-'));
  t.after(() => fs.rmSync(masterDir, { recursive: true, force: true }));
  let clock = 1_000_000;
  const sync = createCloneHistorySync(masterDir, { now: () => clock, quietWindowMs: 1_000 });
  const masterApp = path.join(masterDir, 'gemini', 'agy-lab');
  const cloneApp = path.join(masterDir, 'clones', 'clone-1', 'gemini', 'agy-lab');

  seedConversation(masterApp, 'conv_del_0001', 'v1', clock - 10_000);
  sync.commitIdleFromInstance({ instanceId: 'master', appDir: masterApp });
  sync.syncVaultToInstance({ instanceId: 'clone-1', appDir: cloneApp });
  assert.equal(fs.existsSync(path.join(cloneApp, 'conversations', 'conv_del_0001.pb')), true);

  // Mark deleted on Master; clone's stale copy must not resurrect it.
  clock += 2_000;
  sync.markDeleted('conv_del_0001', { holderId: 'master' });
  const resent = sync.commitIdleFromInstance({ instanceId: 'clone-1', appDir: cloneApp });
  assert.deepEqual(resent.committed, []);

  clock += 2_000;
  const cleaned = sync.syncVaultToInstance({ instanceId: 'clone-1', appDir: cloneApp });
  assert.deepEqual(cleaned.removed, ['conv_del_0001']);
  assert.equal(fs.existsSync(path.join(cloneApp, 'conversations', 'conv_del_0001.pb')), false);
  assert.equal(fs.existsSync(path.join(cloneApp, 'brain', 'conv_del_0001')), false);
});

test('syncProjects preserves IDs and resolves display name collisions bidirectionally', t => {
  const masterDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hist-proj-'));
  t.after(() => fs.rmSync(masterDir, { recursive: true, force: true }));
  const sync = createCloneHistorySync(masterDir);
  const masterProj = path.join(masterDir, 'gemini', 'config', 'projects');
  const cloneProj = path.join(masterDir, 'clones', 'clone-1', 'gemini', 'config', 'projects');
  fs.mkdirSync(masterProj, { recursive: true });
  fs.mkdirSync(cloneProj, { recursive: true });
  fs.writeFileSync(path.join(masterProj, 'id-master.json'), JSON.stringify({ id: 'id-master', name: 'Project' }));
  fs.writeFileSync(path.join(cloneProj, 'id-clone.json'), JSON.stringify({ id: 'id-clone', name: 'Project' }));

  sync.syncProjects(masterProj, cloneProj);
  assert.equal(fs.existsSync(path.join(masterProj, 'id-clone.json')), true);
  assert.equal(fs.existsSync(path.join(cloneProj, 'id-master.json')), true);
  const merged = JSON.parse(fs.readFileSync(path.join(masterProj, 'id-clone.json'), 'utf8'));
  assert.equal(merged.id, 'id-clone');
  assert.match(merged.name, /Project 2/);
});
