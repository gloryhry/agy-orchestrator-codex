'use strict';

// Tracks active task workspaces across Master and Clones to prevent concurrent edits,
// and creates isolated git worktrees when parallel edits are requested.
// Pure Node module: no Electron or CLI imports.
const { execFile } = require('node:child_process');
const path = require('node:path');

const BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}$/;

function normalizeKey(workspacePath) {
  if (!workspacePath) return '';
  const resolved = path.resolve(String(workspacePath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function validateBranchName(branchName) {
  if (typeof branchName !== 'string' || !BRANCH_RE.test(branchName)) {
    throw new Error('无效的 Git 分支名。');
  }
  if (branchName.includes('..') || branchName.includes('//') || branchName.endsWith('/')
      || branchName.endsWith('.') || branchName.endsWith('.lock')) {
    throw new Error('无效的 Git 分支名。');
  }
  return branchName;
}

function execGit(execFileFn, args) {
  return new Promise((resolve, reject) => {
    execFileFn('git', args, { timeout: 30_000, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || '').trim().slice(0, 300);
        reject(new Error(`git 命令失败：${detail}`));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

function createWorkspaceGuard({ execFileFn = execFile } = {}) {
  const tasksByKey = new Map();
  const taskByConversation = new Map();

  function registerTask({ holderId, label, conversationId, workspacePath } = {}) {
    if (!workspacePath || !conversationId) return;
    if (taskByConversation.has(conversationId)) return;
    const resolved = path.resolve(String(workspacePath));
    const key = normalizeKey(resolved);
    const record = { holderId, label: label || holderId, conversationId, workspacePath: resolved, key };
    taskByConversation.set(conversationId, record);
    let set = tasksByKey.get(key);
    if (!set) { set = new Map(); tasksByKey.set(key, set); }
    set.set(conversationId, record);
  }

  function unregisterTask(conversationId) {
    const record = taskByConversation.get(conversationId);
    if (!record) return false;
    taskByConversation.delete(conversationId);
    const set = tasksByKey.get(record.key);
    if (set) {
      set.delete(conversationId);
      if (!set.size) tasksByKey.delete(record.key);
    }
    return true;
  }

  function unregisterHolder(holderId) {
    const removed = [];
    for (const [convId, record] of [...taskByConversation.entries()]) {
      if (record.holderId === holderId) {
        unregisterTask(convId);
        removed.push(convId);
      }
    }
    return removed;
  }

  function checkConflict(workspacePath, targetHolderId = null) {
    if (!workspacePath) return { conflict: false, holders: [] };
    const set = tasksByKey.get(normalizeKey(workspacePath));
    if (!set) return { conflict: false, holders: [] };
    const holders = [...set.values()]
      .filter(item => item.holderId !== targetHolderId)
      .map(item => ({ holderId: item.holderId, label: item.label, conversationId: item.conversationId }));
    return { conflict: holders.length > 0, holders };
  }

  function listActive() {
    return [...taskByConversation.values()].map(item => ({
      holderId: item.holderId,
      label: item.label,
      conversationId: item.conversationId,
      workspacePath: item.workspacePath,
    }));
  }

  async function createWorktree({ repoDir, branchName, worktreeRoot } = {}) {
    if (!repoDir) throw new Error('创建 worktree 需要提供 git 仓库目录。');
    const branch = validateBranchName(branchName);
    const targetPath = path.resolve(String(worktreeRoot || path.dirname(path.resolve(repoDir))), branch.replace(/\//g, '-'));
    await execGit(execFileFn, ['-C', path.resolve(String(repoDir)), 'worktree', 'add', '-b', branch, targetPath]);
    return { worktreePath: targetPath, branchName: branch };
  }

  async function removeWorktree({ repoDir, worktreePath } = {}) {
    if (!repoDir || !worktreePath) throw new Error('移除 worktree 需要仓库和目录路径。');
    await execGit(execFileFn, ['-C', path.resolve(String(repoDir)), 'worktree', 'remove', '--force', path.resolve(String(worktreePath))]);
    return { removed: true };
  }

  return { registerTask, unregisterTask, unregisterHolder, checkConflict, listActive, createWorktree, removeWorktree };
}

module.exports = { createWorkspaceGuard, validateBranchName, normalizeKey };
