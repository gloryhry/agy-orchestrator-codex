'use strict';

const { compareVersions } = require('./update-core.cjs');
const {
  fingerprintOfficialSource,
  inspectOfficialSource,
} = require('./updater-source.cjs');

const OFFICIAL_WATCH_INTERVAL_MS = 3000;
const OFFICIAL_WATCH_TIMEOUT_MS = 30 * 60 * 1000;
const OFFICIAL_WATCH_SETTLE_CHECKS = 2;

function createOfficialSourceWatcher({
  platform = process.platform,
  sourceInspector = inspectOfficialSource,
  sourceFingerprint = fingerprintOfficialSource,
  intervalMs = OFFICIAL_WATCH_INTERVAL_MS,
  timeoutMs = OFFICIAL_WATCH_TIMEOUT_MS,
  settleChecks = OFFICIAL_WATCH_SETTLE_CHECKS,
  now = () => Date.now(),
} = {}) {
  const requiredStable = Math.max(1, Number(settleChecks) || 1);
  let active = null;
  let timer = null;
  let inFlight = null;
  let watchToken = 0;

  function clearTimer() {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
  }

  function stop() {
    watchToken += 1;
    clearTimer();
    active = null;
  }

  function isActive() {
    return active !== null;
  }

  function getState() {
    if (!active) return null;
    return {
      sourcePath: active.sourcePath,
      initialVersion: active.initialVersion,
      observedVersion: active.observedVersion,
      targetAg: active.targetAg,
      startedAt: active.startedAt,
      evaluation: active.evaluation,
    };
  }

  function scheduleNext(token) {
    if (token !== watchToken || !active) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void pollOnce(token);
    }, intervalMs);
    timer.unref?.();
  }

  async function runPoll(token) {
    if (token !== watchToken || !active) return { detected: false, timedOut: false };
    if (now() >= active.deadline) {
      const onTimeout = active.onTimeout;
      stop();
      try { await onTimeout?.(); } catch { /* ignore */ }
      return { detected: false, timedOut: true };
    }

    const sourcePath = active.sourcePath;
    let inspected;
    try {
      inspected = await sourceInspector(sourcePath, platform);
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('[agy-lab:updater] 检查原版安装失败:', error.message);
    }
    if (token !== watchToken || !active) return { detected: false, timedOut: false };

    let fp = null;
    if (inspected?.path === sourcePath && inspected.version) {
      active.observedVersion = inspected.version;
      const reachedTarget = !active.targetAg || compareVersions(inspected.version, active.targetAg) >= 0;
      if (reachedTarget && compareVersions(inspected.version, active.initialVersion) > 0) {
        fp = sourceFingerprint(sourcePath, platform, inspected.version);
      }
    }
    if (!fp) {
      active.lastFingerprint = null;
      active.stableCount = 0;
      scheduleNext(token);
      return { detected: false, timedOut: false };
    }

    if (fp === active.lastFingerprint) {
      active.stableCount += 1;
    } else {
      active.lastFingerprint = fp;
      active.stableCount = 1;
    }

    if (active.stableCount < requiredStable) {
      scheduleNext(token);
      return { detected: false, timedOut: false };
    }

    const { evaluation, onDetected } = active;
    stop();
    try {
      await onDetected?.(inspected, evaluation);
    } catch (error) {
      console.error('[agy-lab:updater] 原版升级接力失败:', error?.message || error);
    }
    return { detected: true, timedOut: false };
  }

  function pollOnce(token = watchToken) {
    if (inFlight?.token === token) return inFlight.promise;
    const promise = runPoll(token).catch(error => {
      console.error('[agy-lab:updater] 监控原版升级失败:', error.message);
      scheduleNext(token);
      return { detected: false, timedOut: false };
    }).finally(() => {
      if (inFlight?.token === token) inFlight = null;
    });
    inFlight = { token, promise };
    return promise;
  }

  function start({ sourcePath, initialVersion, targetAg, evaluation, onDetected, onTimeout }) {
    stop();
    const token = watchToken;
    const startedAt = now();
    active = {
      sourcePath,
      initialVersion,
      observedVersion: initialVersion,
      targetAg,
      startedAt,
      deadline: startedAt + timeoutMs,
      evaluation,
      onDetected,
      onTimeout,
      lastFingerprint: null,
      stableCount: 0,
    };
    scheduleNext(token);
    return getState();
  }

  async function checkNow() {
    if (!active) return { detected: false, timedOut: false };
    clearTimer();
    return pollOnce(watchToken);
  }

  return {
    checkNow,
    getState,
    isActive,
    start,
    stop,
  };
}

module.exports = {
  OFFICIAL_WATCH_INTERVAL_MS,
  OFFICIAL_WATCH_SETTLE_CHECKS,
  OFFICIAL_WATCH_TIMEOUT_MS,
  createOfficialSourceWatcher,
};
