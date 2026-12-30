'use strict';

// Coordinates endpoint tracking and Phase 2 history synchronization between Master and Clones.
// Pure Node module: no Electron or CLI imports.
const path = require('node:path');
const { createCloneHistorySync } = require('./clone-history-sync.cjs');

function parseLsAddress(lsAddress) {
  if (typeof lsAddress !== 'string' || !lsAddress.trim()) return null;
  const cleaned = lsAddress.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf(':');
  if (idx <= 0) return null;
  const port = Number(cleaned.slice(idx + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: cleaned.slice(0, idx), port };
}

function createCloneHistoryBridge({
  masterDir,
  historySync = createCloneHistorySync(masterDir),
  errorBackends = null,
} = {}) {
  const lsEndpoints = new Map();
  let getMasterRunningIds = null;

  const masterAppDir = () => path.join(masterDir, 'gemini', 'agy-lab');
  const cloneAppDir = cloneId => path.join(masterDir, 'clones', cloneId, 'gemini', 'agy-lab');
  const masterProjectsDir = () => path.join(masterDir, 'gemini', 'config', 'projects');
  const cloneProjectsDir = cloneId => path.join(masterDir, 'clones', cloneId, 'gemini', 'config', 'projects');

  function recordEndpoint(cloneId, body = {}) {
    const parsed = parseLsAddress(body.lsAddress);
    const port = parsed ? parsed.port : Number(body.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
    lsEndpoints.set(cloneId, {
      origin: typeof body.lsOrigin === 'string' && body.lsOrigin ? body.lsOrigin : 'http://',
      port,
      csrfToken: typeof body.csrfToken === 'string' ? body.csrfToken : '',
    });
    return true;
  }

  function getCloneEndpoint(cloneId) {
    const ep = lsEndpoints.get(cloneId);
    return ep ? { ...ep } : null;
  }

  function getMasterEndpoint() {
    return typeof errorBackends?.getLocalEndpoint === 'function' ? errorBackends.getLocalEndpoint() : null;
  }

  async function masterRunningIds() {
    if (typeof getMasterRunningIds !== 'function') return [];
    try { return await getMasterRunningIds(); } catch { return []; }
  }

  async function prepareForLaunch(cloneId) {
    try {
      const masterRunning = await masterRunningIds();
      historySync.commitIdleFromInstance({ instanceId: 'master', appDir: masterAppDir(), runningIds: masterRunning });
      historySync.syncVaultToInstance({ instanceId: cloneId, appDir: cloneAppDir(cloneId), runningIds: [] });
      historySync.syncProjects(masterProjectsDir(), cloneProjectsDir(cloneId));
    } catch { /* best-effort pre-launch sync */ }
  }

  function onRegister(cloneId, body) {
    recordEndpoint(cloneId, body);
  }

  function onHeartbeat(cloneId, body) {
    recordEndpoint(cloneId, body);
  }

  function onHistoryCommit(cloneId, { runningIds = [] } = {}) {
    return historySync.commitIdleFromInstance({
      instanceId: cloneId,
      appDir: cloneAppDir(cloneId),
      runningIds,
    });
  }

  function onHistoryStatus(cloneId) {
    return historySync.getStatusForInstance(cloneAppDir(cloneId));
  }

  function onHistorySync(cloneId, { runningIds = [] } = {}) {
    const committed = historySync.commitIdleFromInstance({
      instanceId: cloneId,
      appDir: cloneAppDir(cloneId),
      runningIds,
    });
    const distributed = historySync.syncVaultToInstance({
      instanceId: cloneId,
      appDir: cloneAppDir(cloneId),
      runningIds,
    });
    historySync.syncProjects(masterProjectsDir(), cloneProjectsDir(cloneId));
    return {
      committed: committed.committed,
      updated: distributed.updated,
      removed: distributed.removed,
    };
  }

  function acquireConversationLock(cloneId, conversationId, label, epoch = 0) {
    if (!conversationId) return null;
    return historySync.acquireLock({ conversationId, holderId: cloneId, label: label || cloneId, epoch });
  }

  function releaseConversationLock(cloneId, conversationId) {
    if (!conversationId) return false;
    return historySync.releaseLock({ conversationId, holderId: cloneId });
  }

  async function finalizeCloneExit(cloneId) {
    try {
      historySync.commitIdleFromInstance({ instanceId: cloneId, appDir: cloneAppDir(cloneId), runningIds: [] });
      const masterRunning = await masterRunningIds();
      historySync.syncVaultToInstance({ instanceId: 'master', appDir: masterAppDir(), runningIds: masterRunning });
      historySync.syncProjects(masterProjectsDir(), cloneProjectsDir(cloneId));
    } catch { /* best-effort exit sync */ }
    historySync.releaseLocksForHolder(cloneId);
    lsEndpoints.delete(cloneId);
  }

  async function syncHistory({ cloneId = null, activeCloneIds = [] } = {}) {
    const committedAll = [];
    const masterRunning = await masterRunningIds();
    const masterCommit = historySync.commitIdleFromInstance({
      instanceId: 'master',
      appDir: masterAppDir(),
      runningIds: masterRunning,
    });
    committedAll.push(...masterCommit.committed);
    const targets = cloneId ? [cloneId] : [...new Set(activeCloneIds)];
    for (const id of targets) {
      if (!cloneId) {
        const c = historySync.commitIdleFromInstance({
          instanceId: id,
          appDir: cloneAppDir(id),
          runningIds: [],
        });
        committedAll.push(...c.committed);
      }
    }
    const updatedAll = [];
    const removedAll = [];
    const masterDist = historySync.syncVaultToInstance({
      instanceId: 'master',
      appDir: masterAppDir(),
      runningIds: masterRunning,
    });
    updatedAll.push(...masterDist.updated);
    removedAll.push(...masterDist.removed);
    for (const id of targets) {
      const dist = historySync.syncVaultToInstance({
        instanceId: id,
        appDir: cloneAppDir(id),
        runningIds: [],
      });
      updatedAll.push(...dist.updated);
      removedAll.push(...dist.removed);
      historySync.syncProjects(masterProjectsDir(), cloneProjectsDir(id));
    }
    return { committed: committedAll, updated: updatedAll, removed: removedAll };
  }

  async function getHistoryStatus({ activeCloneIds = [] } = {}) {
    const masterRunning = await masterRunningIds();
    const masterStatus = historySync.getStatusForInstance(masterAppDir(), { runningIds: masterRunning });
    const clones = {};
    for (const id of activeCloneIds) {
      const st = historySync.getStatusForInstance(cloneAppDir(id), { runningIds: [] });
      clones[id] = { pendingUpdates: st.pendingUpdates };
    }
    return {
      vaultCount: masterStatus.vaultCount,
      pendingUpdates: masterStatus.pendingUpdates,
      activeLocks: masterStatus.activeLocks,
      clones,
    };
  }

  return {
    historySync,
    setMasterRunningIdsProvider: fn => { getMasterRunningIds = typeof fn === 'function' ? fn : null; },
    recordEndpoint,
    getCloneEndpoint,
    getMasterEndpoint,
    prepareForLaunch,
    onRegister,
    onHeartbeat,
    onHistoryCommit,
    onHistoryStatus,
    onHistorySync,
    acquireConversationLock,
    releaseConversationLock,
    finalizeCloneExit,
    syncHistory,
    getHistoryStatus,
    masterAppDir,
    cloneAppDir,
  };
}

module.exports = { createCloneHistoryBridge, parseLsAddress };
