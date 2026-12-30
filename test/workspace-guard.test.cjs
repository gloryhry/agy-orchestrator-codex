'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkspaceGuard, validateBranchName } = require('../lab/workspace-guard.cjs');

test('workspace guard detects conflicts across holders and clears on unregister', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ws-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const guard = createWorkspaceGuard();
  guard.registerTask({ holderId: 'clone-1', label: '分身 1', conversationId: 'conv-1111', workspacePath: dir });

  const conflict = guard.checkConflict(dir, 'clone-2');
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.holders.length, 1);
  assert.equal(conflict.holders[0].holderId, 'clone-1');

  // Same holder never conflicts with itself.
  assert.equal(guard.checkConflict(dir, 'clone-1').conflict, false);

  assert.equal(guard.unregisterTask('conv-1111'), true);
  assert.equal(guard.checkConflict(dir, 'clone-2').conflict, false);
});

test('validateBranchName accepts safe names and rejects unsafe ones', () => {
  assert.equal(validateBranchName('bot/clone-1-12345'), 'bot/clone-1-12345');
  assert.throws(() => validateBranchName('../bad'), /无效/);
  assert.throws(() => validateBranchName('-leading'), /无效/);
  assert.throws(() => validateBranchName('branch..name'), /无效/);
  assert.throws(() => validateBranchName('branch.lock'), /无效/);
});

test('createWorktree and removeWorktree operate on a real temporary git repository', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ws-git-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' });
  git('init');
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n');
  git('add', 'README.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'init');

  const guard = createWorkspaceGuard();
  return guard.createWorktree({
    repoDir,
    branchName: 'bot/clone-1-test',
    worktreeRoot: path.join(root, 'worktrees'),
  }).then(async wt => {
    assert.equal(fs.existsSync(path.join(wt.worktreePath, 'README.md')), true);
    assert.equal(fs.readFileSync(path.join(wt.worktreePath, 'README.md'), 'utf8'), 'hello\n');
    await guard.removeWorktree({ repoDir, worktreePath: wt.worktreePath });
    assert.equal(fs.existsSync(wt.worktreePath), false);
  });
});
