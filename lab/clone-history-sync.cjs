'use strict';

// Idle-only conversation history synchronization between Master and Clones.
// Uses canonical history vault + no-symlink hardlink distribution + active conversation locks.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { removeEntryNoFollow } = require('./safe-remove.cjs');
const { mergeProjects } = require('./history-projects.cjs');
const files = require('./clone-history-files.cjs');

const VALID_CONV_ID = files.VALID_CONV_ID;
const DEFAULT_QUIET_MS = 3_000;
const DEFAULT_LOCK_TTL_MS = 30_000;
const DEFAULT_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function createCloneHistorySync(masterDir, {
  now = () => Date.now(),
  quietWindowMs = DEFAULT_QUIET_MS,
  lockTtlMs = DEFAULT_LOCK_TTL_MS,
  tombstoneTtlMs = DEFAULT_TOMBSTONE_TTL_MS,
} = {}) {
  const vaultDir = path.join(masterDir, 'history-vault');
  const entriesDir = path.join(vaultDir, 'entries');
  const indexFile = path.join(vaultDir, 'sync-index.json');

  function loadIndex() {
    try {
      const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      return {
        version: 1,
        conversations: parsed?.conversations && typeof parsed.conversations === 'object' ? parsed.conversations : {},
        activeLocks: parsed?.activeLocks && typeof parsed.activeLocks === 'object' ? parsed.activeLocks : {},
      };
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, conversations: {}, activeLocks: {} };
      throw new Error(`无法读取历史同步索引：${error.message}`, { cause: error });
    }
  }

  function pruneState(data) {
    const stamp = now();
    let changed = false;
    for (const [id, lock] of Object.entries(data.activeLocks)) {
      if (stamp - Number(lock.heartbeatAt || 0) > lockTtlMs) {
        delete data.activeLocks[id];
        changed = true;
      }
    }
    for (const [id, meta] of Object.entries(data.conversations)) {
      if (meta?.deletedAt && stamp - meta.deletedAt > tombstoneTtlMs) {
        delete data.conversations[id];
        const dir = path.join(entriesDir, id);
        if (fs.lstatSync(dir, { throwIfNoEntry: false })) removeEntryNoFollow(dir);
        changed = true;
      }
    }
    return changed;
  }

  function acquireLock({ conversationId, holderId, label, epoch = 0 } = {}) {
    if (!VALID_CONV_ID.test(String(conversationId || ''))) throw new Error('无效的会话标识。');
    const data = loadIndex();
    pruneState(data);
    const existing = data.activeLocks[conversationId];
    if (existing && existing.holderId !== holderId) {
      throw new Error(`该历史会话正被「${existing.label || existing.holderId}」运行，不能同时在多个窗口继续同一会话。`);
    }
    const stamp = now();
    data.activeLocks[conversationId] = {
      conversationId,
      holderId,
      label: label || holderId,
      epoch,
      acquiredAt: existing?.acquiredAt || stamp,
      heartbeatAt: stamp,
    };
    files.writeJsonAtomic(indexFile, data);
    return { ...data.activeLocks[conversationId] };
  }

  function heartbeatLock({ conversationId, holderId, epoch } = {}) {
    const data = loadIndex();
    const changed = pruneState(data);
    const lock = data.activeLocks[conversationId];
    if (!lock || lock.holderId !== holderId || (epoch !== undefined && lock.epoch !== epoch)) {
      if (changed) files.writeJsonAtomic(indexFile, data);
      return false;
    }
    lock.heartbeatAt = now();
    files.writeJsonAtomic(indexFile, data);
    return true;
  }

  function releaseLock({ conversationId, holderId } = {}) {
    const data = loadIndex();
    const lock = data.activeLocks[conversationId];
    if (!lock || (holderId && lock.holderId !== holderId)) return false;
    delete data.activeLocks[conversationId];
    files.writeJsonAtomic(indexFile, data);
    return true;
  }

  function releaseLocksForHolder(holderId) {
    const data = loadIndex();
    const removed = [];
    for (const [id, lock] of Object.entries(data.activeLocks)) {
      if (lock.holderId === holderId) {
        delete data.activeLocks[id];
        removed.push(id);
      }
    }
    if (removed.length) files.writeJsonAtomic(indexFile, data);
    return removed;
  }

  function getActiveLocks() {
    const data = loadIndex();
    if (pruneState(data)) files.writeJsonAtomic(indexFile, data);
    return { ...data.activeLocks };
  }

  function commitSingle(data, appDir, id, instanceId, stamp) {
    const entries = files.collectConversationEntries(appDir, id);
    if (!entries.length) return false;
    const maxMtime = Math.max(...entries.map(e => e.mtimeMs));
    if (maxMtime > stamp - quietWindowMs) return false;
    const existing = data.conversations[id];
    if (existing?.deletedAt && existing.deletedAt >= maxMtime) return false;
    const hash = files.computeEntriesHash(entries);
    if (existing && !existing.deletedAt && existing.contentHash === hash) return false;
    const staging = path.join(vaultDir, `.staging-${crypto.randomUUID()}`);
    const entryTarget = path.join(entriesDir, id);
    try {
      for (const entry of entries) {
        const dest = path.join(staging, entry.rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        fs.copyFileSync(entry.abs, dest);
      }
      const backup = `${entryTarget}.old-${crypto.randomUUID()}`;
      fs.mkdirSync(entriesDir, { recursive: true, mode: 0o700 });
      if (fs.lstatSync(entryTarget, { throwIfNoEntry: false })) fs.renameSync(entryTarget, backup);
      try {
        fs.renameSync(staging, entryTarget);
      } catch (error) {
        if (fs.lstatSync(backup, { throwIfNoEntry: false })) fs.renameSync(backup, entryTarget);
        throw error;
      }
      if (fs.lstatSync(backup, { throwIfNoEntry: false })) removeEntryNoFollow(backup);
    } finally {
      if (fs.lstatSync(staging, { throwIfNoEntry: false })) removeEntryNoFollow(staging);
    }
    data.conversations[id] = {
      id,
      revision: (existing?.revision || 0) + 1,
      contentHash: hash,
      updatedAt: new Date(stamp).toISOString(),
      ownerId: existing?.ownerId || instanceId,
      deletedAt: null,
    };
    return true;
  }

  function commitIdleFromInstance({ instanceId = 'master', appDir, runningIds = [] } = {}) {
    const running = new Set(runningIds);
    const data = loadIndex();
    pruneState(data);
    const committed = [];
    const skipped = [];
    let convDir;
    try { convDir = fs.readdirSync(path.join(appDir, 'conversations')); } catch { return { committed, skipped }; }
    const stamp = now();
    for (const file of convDir.sort()) {
      if (!file.endsWith('.pb')) continue;
      const id = file.slice(0, -3);
      if (!VALID_CONV_ID.test(id)) continue;
      if (running.has(id) || data.activeLocks[id]) { skipped.push(id); continue; }
      if (commitSingle(data, appDir, id, instanceId, stamp)) {
        files.writeJsonAtomic(indexFile, data);
        committed.push(id);
      } else {
        skipped.push(id);
      }
    }
    return { committed, skipped };
  }

  function syncVaultToInstance({ appDir, runningIds = [] } = {}) {
    const running = new Set(runningIds);
    const data = loadIndex();
    if (pruneState(data)) files.writeJsonAtomic(indexFile, data);
    const updated = [];
    const removed = [];
    const skipped = [];
    for (const [id, meta] of Object.entries(data.conversations)) {
      if (running.has(id) || data.activeLocks[id]) { skipped.push(id); continue; }
      if (meta.deletedAt) {
        if (files.removeLocalConversation(appDir, id)) removed.push(id);
        continue;
      }
      const entryRoot = path.join(entriesDir, id);
      const vaultFiles = [];
      files.listVaultEntryFiles(entryRoot, '', vaultFiles);
      if (!vaultFiles.length) continue;
      const localEntries = files.collectConversationEntries(appDir, id);
      if (localEntries.length && localEntries.some(e => e.rel === `conversations/${id}.pb`)) {
        try {
          if (files.computeEntriesHash(localEntries) === meta.contentHash) { skipped.push(id); continue; }
        } catch { /* copy fresh */ }
      }
      for (const file of vaultFiles) {
        const rel = file.rel.replace(/^\/+/, '');
        files.installFileHardlinkOrCopy(file.abs, path.join(appDir, rel));
      }
      updated.push(id);
    }
    return { updated, removed, skipped };
  }

  function markDeleted(conversationId, { holderId = 'master' } = {}) {
    if (!VALID_CONV_ID.test(String(conversationId || ''))) throw new Error('无效的会话标识。');
    const data = loadIndex();
    pruneState(data);
    const lock = data.activeLocks[conversationId];
    if (lock && lock.holderId !== holderId) {
      throw new Error(`该会话正被「${lock.label || lock.holderId}」运行，不能删除。`);
    }
    const existing = data.conversations[conversationId];
    const entryDir = path.join(entriesDir, conversationId);
    if (fs.lstatSync(entryDir, { throwIfNoEntry: false })) removeEntryNoFollow(entryDir);
    const stamp = now();
    data.conversations[conversationId] = {
      id: conversationId,
      revision: (existing?.revision || 0) + 1,
      contentHash: '',
      updatedAt: new Date(stamp).toISOString(),
      ownerId: existing?.ownerId || holderId,
      deletedAt: stamp,
    };
    files.writeJsonAtomic(indexFile, data);
    return true;
  }

  function getStatusForInstance(appDir, { runningIds = [] } = {}) {
    const running = new Set(runningIds);
    const data = loadIndex();
    if (pruneState(data)) files.writeJsonAtomic(indexFile, data);
    let vaultCount = 0;
    let pendingUpdates = 0;
    for (const [id, meta] of Object.entries(data.conversations)) {
      if (meta.deletedAt) continue;
      vaultCount += 1;
      if (running.has(id) || data.activeLocks[id]) continue;
      const entryRoot = path.join(entriesDir, id);
      if (!fs.lstatSync(entryRoot, { throwIfNoEntry: false })) continue;
      const localEntries = files.collectConversationEntries(appDir, id);
      const hasPb = localEntries.some(e => e.rel === `conversations/${id}.pb`);
      if (!hasPb || files.computeEntriesHash(localEntries) !== meta.contentHash) pendingUpdates += 1;
    }
    return { vaultCount, pendingUpdates, activeLocks: Object.keys(data.activeLocks) };
  }

  function syncProjects(masterProjectsDir, cloneProjectsDir) {
    fs.mkdirSync(masterProjectsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(cloneProjectsDir, { recursive: true, mode: 0o700 });
    mergeProjects(cloneProjectsDir, masterProjectsDir, []);
    mergeProjects(masterProjectsDir, cloneProjectsDir, []);
    return { ok: true };
  }

  return {
    acquireLock, heartbeatLock, releaseLock, releaseLocksForHolder, getActiveLocks,
    commitIdleFromInstance, syncVaultToInstance, markDeleted, getStatusForInstance,
    syncProjects, vaultDir,
  };
}

module.exports = { createCloneHistorySync, VALID_CONV_ID };
