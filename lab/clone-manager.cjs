'use strict';

// Master-side clone lifecycle manager: coordinates registry, leases, per-clone proxy,
// loopback control bus, isolated credential delivery, and child Electron windows.
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cloneEnv = require('./clone-env.cjs');
const { createCloneRegistry } = require('./clone-registry.cjs');
const { createCloneLeases } = require('./clone-leases.cjs');
const { createCloneControlBus } = require('./clone-control-bus.cjs');
const { createCloneCredentialSlot, readLogin } = require('./google-credential-slot.cjs');
const { createCloneHistoryBridge } = require('./clone-history-bridge.cjs');
const cloneProcess = require('./clone-process.cjs');
const sharedConfig = require('./shared-config.cjs');
const { removeEntryNoFollow } = require('./safe-remove.cjs');

const DEFAULT_OFFICIAL_ENDPOINT = 'https://daily-cloudcode-pa.sandbox.googleapis.com';

function createCloneManager({
  masterDir,
  google,
  cloudDesktop,
  electronApp = null,
  officialEndpoint = DEFAULT_OFFICIAL_ENDPOINT,
  errorBackends = null,
  registry = createCloneRegistry(masterDir),
  leases = createCloneLeases(masterDir),
  historyBridge = createCloneHistoryBridge({ masterDir, errorBackends }),
  spawnFn = spawn,
  labDir = __dirname,
  execPath = process.execPath,
  onOpenMasterLogin = null,
} = {}) {
  const events = new EventEmitter();
  const running = new Map();
  let disposed = false;
  let startPromise = null;

  const controlBus = createCloneControlBus({
    cloneLeases: leases,
    onRegister: (cloneId, body) => {
      historyBridge.onRegister(cloneId, body);
      const clone = registry.get(cloneId);
      const entry = running.get(cloneId);
      return {
        clone: clone ? { id: clone.id, label: clone.name, color: clone.color } : { id: cloneId, label: cloneId },
        googleEmail: entry?.email || body?.email || '',
        proxyUrl: entry?.proxyUrl || '',
      };
    },
    onHeartbeat: (cloneId, body) => {
      historyBridge.onHeartbeat(cloneId, body);
    },
    onTokenReport: async (cloneId, email, value, epoch) => {
      await google.ingestCloneCredential(email, value);
      events.emit('change');
    },
    onReauthRequired: async (cloneId, email) => {
      await google.ingestCloneCredential(email, null, { reauthRequired: true });
      events.emit('change');
    },
    onGetAccounts: async () => google.list(),
    onSwitchRequested: async (cloneId, newEmail) => {
      const clone = registry.get(cloneId);
      if (!clone) throw new Error('分身不存在。');
      const snapshot = await google.list();
      const exists = snapshot.accounts?.some(row => row.email.toLowerCase() === String(newEmail).toLowerCase());
      if (!exists) throw new Error('该 Google 账号未保存在主体账号池中。');
      setImmediate(() => { void switchCloneAccount(cloneId, newEmail).catch(() => {}); });
      return { email: newEmail, switching: true };
    },
    onOpenMasterLogin: async cloneId => {
      if (typeof onOpenMasterLogin === 'function') await onOpenMasterLogin(cloneId);
    },
    onHistoryCommit: async (cloneId, options) => {
      const res = historyBridge.onHistoryCommit(cloneId, options);
      events.emit('change');
      return res;
    },
    onHistoryStatus: async cloneId => historyBridge.onHistoryStatus(cloneId),
    onHistorySync: async (cloneId, options) => {
      const res = historyBridge.onHistorySync(cloneId, options);
      events.emit('change');
      return res;
    },
    onConversationLock: (cloneId, conversationId, epoch) => {
      const label = running.get(cloneId)?.label || registry.get(cloneId)?.name || cloneId;
      historyBridge.acquireConversationLock(cloneId, conversationId, label, epoch);
    },
    onConversationUnlock: (cloneId, conversationId) => {
      historyBridge.releaseConversationLock(cloneId, conversationId);
    },
  });

  function emitChange() {
    events.emit('change');
  }

  function clonePaths(cloneId) {
    const cloneDir = path.join(masterDir, 'clones', cloneId);
    return { cloneDir, credHomeDir: path.join(cloneDir, 'cred-home') };
  }

  async function finalizeExit(cloneId) {
    const entry = running.get(cloneId);
    if (!entry) return;
    running.delete(cloneId);
    const { credHomeDir } = clonePaths(cloneId);
    const cloneSlot = createCloneCredentialSlot(credHomeDir);
    try {
      const validLease = leases.validateReturnToken(
        { email: entry.email, holderId: cloneId, epoch: entry.epoch },
        { checkLiveness: false },
      );
      if (validLease) {
        const login = await readLogin(cloneSlot).catch(() => undefined);
        if (login?.hasAccess && login.email.toLowerCase() === entry.email.toLowerCase()) {
          await google.ingestCloneCredential(entry.email, login.value).catch(() => {});
        }
      }
    } finally {
      await cloneSlot.remove().catch(() => {});
      await historyBridge.finalizeCloneExit(cloneId).catch(() => {});
      await cloudDesktop.closeCloneProxy?.(cloneId).catch(() => {});
      controlBus.unregisterClone(cloneId);
      leases.releaseClone(cloneId);
      emitChange();
    }
  }

  async function launchClone(cloneId, { googleEmail } = {}) {
    if (disposed) throw new Error('主体正在退出。');
    if (!cloneEnv.supportsCloneCredHome(labDir)) {
      throw new Error('当前语言服务二进制尚未支持分身凭据隔离，无法启动分身。');
    }
    const clone = registry.get(cloneId);
    if (!clone) throw new Error('分身不存在。');
    if (running.has(cloneId)) return { alreadyRunning: true, cloneId, email: running.get(cloneId).email };
    const email = googleEmail || clone.preferredGoogleEmail;
    if (!email) throw new Error('请先为分身选择要绑定的 Google 账号。');
    await ensureStarted();

    const lease = leases.acquireGoogleLease({ email, holderId: cloneId, pid: process.pid, label: clone.name });
    const { cloneDir, credHomeDir } = clonePaths(cloneId);
    try {
      const checked = await google.checkoutForClone(email, { allowedCloneId: cloneId });
      fs.mkdirSync(credHomeDir, { recursive: true, mode: 0o700 });
      const cloneSlot = createCloneCredentialSlot(credHomeDir);
      await cloneSlot.write(checked.value);
      const verified = await readLogin(cloneSlot);
      if (!verified || verified.email.toLowerCase() !== email.toLowerCase()) {
        throw new Error('分身凭据槽校验失败，已中止启动。');
      }
      fs.mkdirSync(path.join(cloneDir, 'gemini'), { recursive: true, mode: 0o700 });
      sharedConfig.linkSharedConfig(path.join(cloneDir, 'gemini'), path.join(os.homedir(), '.gemini'));
      cloneProcess.snapshotMasterMcp(masterDir, cloneDir);
      await historyBridge.prepareForLaunch(cloneId);

      const resolvedEndpoint = typeof officialEndpoint === 'function' ? officialEndpoint() : officialEndpoint;
      const proxyInfo = await cloudDesktop.createCloneProxy({
        cloneId,
        officialEndpoint: resolvedEndpoint || DEFAULT_OFFICIAL_ENDPOINT,
        cloneDir,
      });
      const token = crypto.randomBytes(32).toString('hex');
      controlBus.registerClone(cloneId, token);
      const busUrl = controlBus.url;
      const args = cloneProcess.buildSpawnArgs({ electronApp, cloneId, masterDir });
      const env = cloneProcess.buildSpawnEnv({ masterDir, clone, email, token, epoch: lease.epoch, busUrl, proxyUrl: proxyInfo.url });
      const child = spawnFn(execPath, args, { env, stdio: 'ignore', detached: false });
      if (!child?.pid && child?.once) {
        // Allow synchronous test doubles without pid immediately.
      }
      if (Number.isInteger(child?.pid)) leases.updateHolderPid(cloneId, child.pid);
      const entry = { child, token, email, epoch: lease.epoch, proxyUrl: proxyInfo.url, label: clone.name, stopping: false };
      running.set(cloneId, entry);
      registry.update(cloneId, { preferredGoogleEmail: email, lastLaunchedAt: new Date().toISOString() });
      child.once?.('exit', () => { void finalizeExit(cloneId); });
      child.once?.('error', () => { void finalizeExit(cloneId); });
      emitChange();
      return { cloneId, email, epoch: lease.epoch, proxyUrl: proxyInfo.url };
    } catch (error) {
      await createCloneCredentialSlot(credHomeDir).remove().catch(() => {});
      await cloudDesktop.closeCloneProxy?.(cloneId).catch(() => {});
      controlBus.unregisterClone(cloneId);
      leases.releaseClone(cloneId);
      throw error;
    }
  }

  async function stopClone(cloneId) {
    const entry = running.get(cloneId);
    if (!entry) {
      leases.releaseClone(cloneId);
      return { stopped: true };
    }
    entry.stopping = true;
    await cloneProcess.waitForChildExit(entry.child);
    await finalizeExit(cloneId);
    return { stopped: true };
  }

  async function switchCloneAccount(cloneId, newEmail) {
    const clone = registry.get(cloneId);
    if (!clone) throw new Error('分身不存在。');
    const snapshot = await google.list();
    const exists = snapshot.accounts?.some(row => row.email.toLowerCase() === String(newEmail).toLowerCase());
    if (!exists) throw new Error('该 Google 账号未保存在主体账号池中。');
    if (running.has(cloneId)) {
      await stopClone(cloneId);
      return launchClone(cloneId, { googleEmail: newEmail });
    }
    const updated = registry.update(cloneId, { preferredGoogleEmail: newEmail });
    emitChange();
    return updated;
  }

  function createClone(input) {
    const row = registry.create(input);
    emitChange();
    return row;
  }

  function updateClone(cloneId, patch) {
    const row = registry.update(cloneId, patch);
    emitChange();
    return row;
  }

  async function deleteClone(cloneId) {
    if (running.has(cloneId)) throw new Error('请先停止该分身再删除。');
    registry.remove(cloneId);
    leases.releaseClone(cloneId);
    const { cloneDir } = clonePaths(cloneId);
    try { removeEntryNoFollow(cloneDir); } catch { /* non-fatal */ }
    emitChange();
    return { deleted: true };
  }

  async function getState() {
    const snap = leases.snapshot();
    const list = registry.list().map(row => {
      const rt = snap.runtimes[row.id];
      const lease = Object.values(snap.googleLeases).find(item => item.holderId === row.id) || null;
      return {
        ...row,
        running: Boolean(rt || running.has(row.id)),
        connected: Boolean(rt?.connected),
        status: rt?.status || 'stopped',
        leasedEmail: lease?.email || null,
        epoch: lease?.epoch || null,
        lsAddress: rt?.lsAddress || null,
      };
    });
    let accounts = [];
    try {
      const res = await google.list();
      accounts = (res?.accounts || []).map(row => {
        const lease = snap.googleLeases[row.email.toLowerCase()];
        const leasedBy = lease && lease.holderId !== 'master' ? { cloneId: lease.holderId, label: lease.label } : row.leasedBy;
        return leasedBy ? { ...row, leasedBy } : row;
      });
    } catch { /* account list unavailable */ }
    return { supported: cloneEnv.supportsCloneCredHome(labDir), clones: list, accounts };
  }

  function hasRunningClones() {
    return running.size > 0;
  }

  async function stopAllClones() {
    await Promise.all([...running.keys()].map(id => stopClone(id).catch(() => {})));
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    await stopAllClones();
    await controlBus.close().catch(() => {});
    await cloudDesktop.closeAllCloneProxies?.().catch(() => {});
  }

  function ensureStarted() {
    if (!startPromise) startPromise = controlBus.start();
    return startPromise;
  }

  function start() {
    return ensureStarted();
  }

  return {
    start,
    onChange: listener => {
      events.on('change', listener);
      return () => events.off('change', listener);
    },
    isAccountLeased: email => leases.isLeasedByClone(email),
    getState,
    createClone,
    updateClone,
    deleteClone,
    launchClone,
    stopClone,
    switchCloneAccount,
    hasRunningClones,
    stopAllClones,
    dispose,
    leases,
    registry,
    historySync: historyBridge.historySync,
    getCloneEndpoint: cloneId => historyBridge.getCloneEndpoint(cloneId),
    getMasterEndpoint: () => historyBridge.getMasterEndpoint(),
    setMasterRunningIdsProvider: fn => historyBridge.setMasterRunningIdsProvider(fn),
    syncHistory: options => historyBridge.syncHistory({ ...options, activeCloneIds: [...running.keys()] }),
    getHistoryStatus: () => historyBridge.getHistoryStatus({ activeCloneIds: [...running.keys()] }),
  };
}

module.exports = { createCloneManager };
