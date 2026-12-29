'use strict';

// Exclusive Google account leases and monotonic epochs stored under <masterDir>/clones/leases.json.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isValidCloneId } = require('./clone-env.cjs');

const DEFAULT_HEARTBEAT_TTL_MS = 30_000;

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

const emailKey = email => String(email || '').trim().toLowerCase();

function createCloneLeases(masterDir, {
  isPidAlive = defaultIsPidAlive,
  now = () => Date.now(),
  heartbeatTtlMs = DEFAULT_HEARTBEAT_TTL_MS,
} = {}) {
  const file = path.join(masterDir, 'clones', 'leases.json');

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const nextEpoch = Number.isSafeInteger(parsed?.nextEpoch) && parsed.nextEpoch >= 0 ? parsed.nextEpoch : 0;
      const googleLeases = parsed?.googleLeases && typeof parsed.googleLeases === 'object' ? parsed.googleLeases : {};
      const runtimes = parsed?.runtimes && typeof parsed.runtimes === 'object' ? parsed.runtimes : {};
      return { version: 1, nextEpoch, googleLeases, runtimes };
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, nextEpoch: 0, googleLeases: {}, runtimes: {} };
      throw new Error(`无法读取分身租约表：${error.message}`, { cause: error });
    }
  }

  function save(data) {
    writeJsonAtomic(file, data);
  }

  function isHolderAlive(holder) {
    if (!holder || holder.holderId === 'master') return true;
    if (!isPidAlive(holder.pid)) return false;
    const hb = Number(holder.heartbeatAt);
    if (Number.isFinite(hb) && now() - hb > heartbeatTtlMs) return false;
    return true;
  }

  function reapDead() {
    const data = load();
    const reaped = [];
    for (const [cloneId, rt] of Object.entries(data.runtimes)) {
      if (!isHolderAlive({ holderId: cloneId, pid: rt.pid, heartbeatAt: rt.heartbeatAt })) {
        delete data.runtimes[cloneId];
      }
    }
    for (const [key, lease] of Object.entries(data.googleLeases)) {
      if (!isHolderAlive(lease)) {
        delete data.googleLeases[key];
        reaped.push({ cloneId: lease.holderId, email: lease.email || key });
      }
    }
    if (reaped.length) save(data);
    return reaped;
  }

  function acquireGoogleLease({ email, holderId, pid, label, status = 'starting' } = {}) {
    const key = emailKey(email);
    if (!key || !email) throw new Error('缺少要分配的 Google 账号。');
    if (holderId !== 'master' && !isValidCloneId(holderId)) throw new Error('无效的分身标识。');
    reapDead();
    const data = load();
    const existing = data.googleLeases[key];
    if (existing && existing.holderId !== holderId) {
      throw new Error(`该 Google 账号正被「${existing.label || existing.holderId}」使用，不能同时在多个窗口登录。`);
    }
    data.nextEpoch += 1;
    const stamp = now();
    const lease = {
      email,
      holderId,
      label: label || holderId || '主体',
      pid: pid || process.pid,
      epoch: data.nextEpoch,
      leasedAt: stamp,
      heartbeatAt: stamp,
    };
    data.googleLeases[key] = lease;
    if (holderId !== 'master') {
      data.runtimes[holderId] = {
        cloneId: holderId,
        label: lease.label,
        pid: lease.pid,
        epoch: lease.epoch,
        status,
        lsAddress: null,
        connected: false,
        startedAt: stamp,
        heartbeatAt: stamp,
      };
    }
    save(data);
    return { ...lease };
  }

  function updateHolderPid(holderId, pid) {
    if (!Number.isInteger(pid) || pid <= 0) return;
    const data = load();
    let changed = false;
    for (const lease of Object.values(data.googleLeases)) {
      if (lease.holderId === holderId) {
        lease.pid = pid;
        changed = true;
      }
    }
    if (data.runtimes[holderId]) {
      data.runtimes[holderId].pid = pid;
      changed = true;
    }
    if (changed) save(data);
  }

  function heartbeat(cloneId, details = {}) {
    reapDead();
    const data = load();
    const rt = data.runtimes[cloneId];
    if (!rt) return null;
    if (details.epoch !== undefined && rt.epoch !== details.epoch) return null;
    const stamp = now();
    rt.heartbeatAt = stamp;
    if (details.status !== undefined) rt.status = details.status;
    if (details.lsAddress !== undefined) rt.lsAddress = details.lsAddress;
    if (details.connected !== undefined) rt.connected = Boolean(details.connected);
    for (const lease of Object.values(data.googleLeases)) {
      if (lease.holderId === cloneId && (details.epoch === undefined || lease.epoch === details.epoch)) {
        lease.heartbeatAt = stamp;
      }
    }
    save(data);
    return { ...rt };
  }

  function markCloneConnected(cloneId, { pid, lsAddress, epoch } = {}) {
    const data = load();
    const rt = data.runtimes[cloneId];
    if (!rt || (epoch !== undefined && rt.epoch !== epoch)) return null;
    if (Number.isInteger(pid) && pid > 0) rt.pid = pid;
    if (lsAddress) rt.lsAddress = lsAddress;
    rt.connected = true;
    rt.heartbeatAt = now();
    save(data);
    return { ...rt };
  }

  function releaseGoogleLease({ email, holderId, epoch } = {}) {
    const key = emailKey(email);
    const data = load();
    const existing = data.googleLeases[key];
    if (!existing) return false;
    if (holderId && existing.holderId !== holderId) return false;
    if (epoch !== undefined && existing.epoch !== epoch) return false;
    delete data.googleLeases[key];
    save(data);
    return true;
  }

  function releaseClone(cloneId) {
    const data = load();
    let changed = false;
    if (data.runtimes[cloneId]) {
      delete data.runtimes[cloneId];
      changed = true;
    }
    for (const [key, lease] of Object.entries(data.googleLeases)) {
      if (lease.holderId === cloneId) {
        delete data.googleLeases[key];
        changed = true;
      }
    }
    if (changed) save(data);
    return changed;
  }

  function validateReturnToken({ email, holderId, epoch } = {}, { checkLiveness = true } = {}) {
    if (checkLiveness) reapDead();
    const data = load();
    const lease = data.googleLeases[emailKey(email)];
    if (!lease) return false;
    if (lease.holderId !== holderId) return false;
    if (!Number.isSafeInteger(epoch) || epoch !== lease.epoch) return false;
    return checkLiveness ? isHolderAlive(lease) : true;
  }

  function isLeasedByClone(email) {
    reapDead();
    const data = load();
    const lease = data.googleLeases[emailKey(email)];
    if (!lease || lease.holderId === 'master') return null;
    return { cloneId: lease.holderId, label: lease.label, epoch: lease.epoch, pid: lease.pid };
  }

  function getRuntime(cloneId) {
    reapDead();
    const rt = load().runtimes[cloneId];
    return rt ? { ...rt } : null;
  }

  function snapshot() {
    reapDead();
    const data = load();
    const googleLeases = {};
    for (const [key, lease] of Object.entries(data.googleLeases)) googleLeases[key] = { ...lease };
    const runtimes = {};
    for (const [id, rt] of Object.entries(data.runtimes)) runtimes[id] = { ...rt };
    return { nextEpoch: data.nextEpoch, googleLeases, runtimes };
  }

  return {
    reapDead,
    acquireGoogleLease,
    updateHolderPid,
    heartbeat,
    markCloneConnected,
    releaseGoogleLease,
    releaseClone,
    validateReturnToken,
    isLeasedByClone,
    getRuntime,
    snapshot,
  };
}

module.exports = { createCloneLeases, DEFAULT_HEARTBEAT_TTL_MS };
