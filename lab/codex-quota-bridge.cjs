'use strict';

// Optional read-only bridge to a locally installed official Codex CLI / Desktop binary.
// Never reads ~/.codex/auth.json credentials directly: queries `codex app-server` over stdio
// JSON-RPC (`account/read` + `account/rateLimits/read`) with strict timeouts and cooldowns.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CODEX_QUOTA_TTL_MS, normalizeEmail, normalizePlanType, normalizeWindow } = require('./chatgpt-quota.cjs');

const BINARY_CACHE_TTL_MS = 5 * 60_000;
const RPC_COOLDOWN_MS = 3 * 60_000;
const PROBE_TIMEOUT_MS = 2_000;
const APP_SERVER_TIMEOUT_MS = 6_000;
const SHUTDOWN_GRACE_MS = 250;
const MAX_PROBE_BYTES = 16 * 1024;

const WINDOWS_NPM_TARGETS = {
  x64: { pkg: 'codex-win32-x64', triple: 'x86_64-pc-windows-msvc' },
  arm64: { pkg: 'codex-win32-arm64', triple: 'aarch64-pc-windows-msvc' },
};

function safeExists(targetPath) {
  if (!targetPath) return false;
  try { return fs.existsSync(targetPath); } catch { return false; }
}

function execShort(cmd, args, { env, timeoutMs = PROBE_TIMEOUT_MS, spawnFn = spawn } = {}) {
  return new Promise(resolve => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child;
    let timer;
    let killTimer;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve(result);
    };
    try {
      child = spawnFn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false });
    } catch (error) {
      return finish({ ok: false, code: error?.code || '', stdout: '', stderr: '' });
    }
    timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, SHUTDOWN_GRACE_MS);
      killTimer.unref?.();
      finish({ ok: false, code: 'ETIMEDOUT', stdout, stderr });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => { if (stdout.length < MAX_PROBE_BYTES) stdout += chunk; });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => { if (stderr.length < MAX_PROBE_BYTES) stderr += chunk; });
    child.once('error', error => finish({ ok: false, code: error?.code || '', stdout, stderr }));
    child.once('close', exitCode => finish({ ok: exitCode === 0, code: '', exitCode, stdout, stderr }));
  });
}

function addWindowsNpmCandidates(baseDir, arch, add) {
  if (!baseDir) return;
  const order = arch === 'arm64'
    ? [WINDOWS_NPM_TARGETS.arm64, WINDOWS_NPM_TARGETS.x64]
    : [WINDOWS_NPM_TARGETS.x64, WINDOWS_NPM_TARGETS.arm64];
  for (const { pkg, triple } of order) {
    add(path.join(baseDir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', pkg, 'vendor', triple, 'bin', 'codex.exe'), true);
    add(path.join(baseDir, 'node_modules', '@openai', pkg, 'vendor', triple, 'bin', 'codex.exe'), true);
    add(path.join(baseDir, 'node_modules', '@openai', 'codex', 'vendor', triple, 'bin', 'codex.exe'), true);
  }
}

function isWindowsAppsDenied(binPath, probe) {
  const lower = String(binPath || '').replaceAll('\\', '/').toLowerCase();
  if (!lower.includes('/windowsapps/') || !lower.includes('openai.codex')) return false;
  return probe.code === 'EACCES' || probe.code === 'EPERM' || /access is denied|permission denied/i.test(probe.stderr || '');
}

function buildChildEnv(baseEnv = process.env, extraEnv = {}) {
  const out = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value == null) continue;
    const upper = key.toUpperCase();
    if (upper === 'CODEX_THREAD_ID' || upper === 'CODEX_SESSION_ID') continue;
    out[key] = String(value);
  }
  for (const [key, value] of Object.entries(extraEnv || {})) {
    if (value == null) continue;
    out[key] = String(value);
  }
  out.NO_COLOR = '1';
  return out;
}

async function detectCodexBinary({
  platform = process.platform,
  arch = process.arch,
  home = os.homedir(),
  env = process.env,
  spawnFn = spawn,
  existsFn = safeExists,
} = {}) {
  const candidates = [];
  const seen = new Set();
  const add = (binPath, checkExists) => {
    const clean = typeof binPath === 'string' ? binPath.trim() : '';
    if (!clean) return;
    const key = platform === 'win32' ? clean.toLowerCase() : clean;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ path: clean, checkExists });
  };
  const childEnv = buildChildEnv(env);
  if (platform === 'win32') {
    const found = await execShort('where.exe', ['codex'], { env: childEnv, spawnFn });
    if (found.ok) {
      const lines = found.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      lines.sort((a, b) => (a.toLowerCase().endsWith('.exe') ? 0 : 1) - (b.toLowerCase().endsWith('.exe') ? 0 : 1));
      for (const line of lines) {
        if (/\.(?:exe|com)$/i.test(line)) add(line, false);
        else addWindowsNpmCandidates(path.win32.dirname(line), arch, add);
      }
    }
    const localAppData = (typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) || path.join(home, 'AppData', 'Local');
    const appData = (typeof env?.APPDATA === 'string' && env.APPDATA.trim()) || path.join(home, 'AppData', 'Roaming');
    add(path.join(localAppData, 'Programs', 'Codex', 'resources', 'codex.exe'), true);
    addWindowsNpmCandidates(path.join(appData, 'npm'), arch, add);
  } else {
    const found = await execShort('which', ['codex'], { env: childEnv, spawnFn });
    if (found.ok) {
      for (const line of found.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) add(line, false);
    }
    if (platform === 'darwin') {
      add('/Applications/Codex.app/Contents/Resources/codex', true);
      add(path.join(home, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'), true);
      add('/opt/homebrew/bin/codex', true);
      add('/usr/local/bin/codex', true);
      add(path.join(home, '.local', 'bin', 'codex'), true);
      add(path.join(home, '.npm-global', 'bin', 'codex'), true);
      add(path.join(home, '.bun', 'bin', 'codex'), true);
      add(path.join(home, '.volta', 'bin', 'codex'), true);
      add(path.join(home, 'Library', 'pnpm', 'codex'), true);
    } else {
      add(path.join(home, '.local', 'bin', 'codex'), true);
      add(path.join(home, '.npm-global', 'bin', 'codex'), true);
    }
  }
  let blockedStore = false;
  for (const candidate of candidates) {
    if (candidate.checkExists && !existsFn(candidate.path)) continue;
    const probe = await execShort(candidate.path, ['--version'], { env: childEnv, spawnFn });
    if (probe.ok) return { available: true, path: candidate.path, status: 'ready' };
    if (platform === 'win32' && isWindowsAppsDenied(candidate.path, probe)) blockedStore = true;
  }
  return { available: false, path: '', status: blockedStore ? 'store_blocked' : 'not_found' };
}

function normalizeRateLimits(limits) {
  if (!limits || typeof limits !== 'object') return null;
  const result = {};
  for (const window of [limits.primary, limits.secondary]) {
    if (!window || typeof window !== 'object') continue;
    const minutes = Number(window.window_minutes ?? window.windowDurationMins);
    const used = Number(window.used_percent ?? window.usedPercent);
    const resetsAt = window.resets_at ?? window.resetsAt;
    if (!Number.isFinite(used)) continue;
    const key = minutes === 300 ? 'fiveHour'
      : minutes === 10080 ? 'weekly'
        : (Number.isFinite(minutes) && minutes > 0 && minutes <= 1440 && !result.fiveHour ? 'fiveHour'
          : (Number.isFinite(minutes) && minutes > 1440 && !result.weekly ? 'weekly' : ''));
    if (!key || result[key]) continue;
    result[key] = normalizeWindow({
      usedPercent: used,
      resetsAt,
      windowMinutes: Number.isFinite(minutes) && minutes > 0 ? minutes : undefined,
    });
  }
  return result.fiveHour || result.weekly ? result : null;
}

function parseAccountReadResult(result) {
  const account = result?.account && typeof result.account === 'object' ? result.account : result;
  if (!account || typeof account !== 'object') return { email: '', planType: null };
  return {
    email: normalizeEmail(account.email),
    planType: normalizePlanType(account.planType ?? account.plan_type),
  };
}

function parseRateLimitsResult(result) {
  if (!result || typeof result !== 'object') return null;
  const { rateLimits, rateLimitsByLimitId } = result;
  const legacy = rateLimits?.limitId == null || rateLimits.limitId === 'codex' ? rateLimits : null;
  const target = rateLimitsByLimitId?.codex ?? legacy;
  const windows = normalizeRateLimits(target);
  const planType = normalizePlanType(target?.planType ?? target?.plan_type);
  return windows ? { ...windows, ...(planType ? { planType } : {}) } : null;
}

function queryCodexAppServer({
  binPath,
  env = process.env,
  spawnFn = spawn,
  timeoutMs = APP_SERVER_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  return new Promise(resolve => {
    let settled = false;
    let shuttingDown = false;
    let buffer = '';
    let gotAccount = false;
    let gotLimits = false;
    let accountInfo = { email: '', planType: null };
    let limitsInfo = null;
    let child = null;
    let timeoutTimer;
    let shutdownTimer;
    let killTimer;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(shutdownTimer);
      if (!child || child.exitCode !== null || child.signalCode !== null) clearTimeout(killTimer);
    };

    const buildOutput = () => {
      if (!limitsInfo && !accountInfo.email) return null;
      return {
        email: accountInfo.email,
        planType: accountInfo.planType || limitsInfo?.planType || null,
        fiveHour: limitsInfo?.fiveHour || null,
        weekly: limitsInfo?.weekly || null,
        observedAt: now(),
      };
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(buildOutput());
    };

    const forceKill = () => {
      if (!child || child.killed || child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        if (child && child.exitCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, SHUTDOWN_GRACE_MS);
      killTimer.unref?.();
    };

    const beginShutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      try { child?.stdin?.end(); } catch {}
      shutdownTimer = setTimeout(() => {
        forceKill();
        finish();
      }, SHUTDOWN_GRACE_MS);
      shutdownTimer.unref?.();
    };

    try {
      child = spawnFn(binPath, ['app-server', '--listen', 'stdio://'], {
        env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false,
      });
    } catch {
      return finish();
    }

    const send = payload => {
      try {
        if (child?.stdin?.writable && !child.stdin.destroyed) {
          child.stdin.write(JSON.stringify(payload) + '\n');
        }
      } catch {}
    };

    child.stdin?.on('error', () => {});
    child.stderr?.on('data', () => {});

    timeoutTimer = setTimeout(() => {
      forceKill();
      finish();
    }, timeoutMs);
    timeoutTimer.unref?.();

    const handleLine = line => {
      if (!line || shuttingDown) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.id === 1) {
        if (msg.error) return beginShutdown();
        send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
        send({ jsonrpc: '2.0', id: 2, method: 'account/read', params: {} });
        send({ jsonrpc: '2.0', id: 3, method: 'account/rateLimits/read', params: {} });
        return;
      }
      if (msg.id === 2) {
        gotAccount = true;
        if (!msg.error && msg.result) accountInfo = parseAccountReadResult(msg.result);
        if (gotLimits) beginShutdown();
        return;
      }
      if (msg.id === 3) {
        gotLimits = true;
        if (!msg.error && msg.result) limitsInfo = parseRateLimitsResult(msg.result);
        if (gotAccount) beginShutdown();
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) handleLine(line.trim());
    });
    child.once('exit', () => clearTimeout(killTimer));
    child.once('error', finish);
    child.once('close', () => {
      const tail = buffer.trim();
      if (tail && !shuttingDown) handleLine(tail);
      finish();
    });

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'agy-lab', version: '1.0.0' }, capabilities: { experimentalApi: true } },
    });
  });
}

function createCodexQuotaBridge({
  now = Date.now,
  env = process.env,
  getProxyEnv,
  detectBinary = detectCodexBinary,
  queryServer = queryCodexAppServer,
} = {}) {
  let cachedBinary = null;
  let lastRpcAt = -Infinity;
  let snapshot = null;
  let status = 'idle';
  let inFlight = null;

  function liveSnapshot(at) {
    if (!snapshot || at - snapshot.observedAt >= CODEX_QUOTA_TTL_MS) return null;
    return snapshot;
  }

  function hasExpiredWindow(at) {
    if (!snapshot) return false;
    return [snapshot.fiveHour, snapshot.weekly].some(w => w?.resetsAt && w.resetsAt * 1000 <= at);
  }

  async function resolveBinary(at, force) {
    if (!force && cachedBinary && at - cachedBinary.at < BINARY_CACHE_TTL_MS) return cachedBinary.value;
    const value = await detectBinary({ env });
    cachedBinary = { at, value };
    return value;
  }

  function peek() {
    return { snapshot: liveSnapshot(now()), status };
  }

  function finish(snapshotValue, nextStatus) {
    snapshot = snapshotValue;
    status = nextStatus;
    lastRpcAt = now();
    return { snapshot, status };
  }

  async function runRead({ force = false }, currentRead) {
    const at = now();
    const current = liveSnapshot(at);
    if (!force && at - lastRpcAt < RPC_COOLDOWN_MS) {
      if (status !== 'ready' || (current && !hasExpiredWindow(at))) return peek();
    }
    const binary = await resolveBinary(at, force);
    if (inFlight !== currentRead) return peek();
    if (!binary?.available || !binary.path) return finish(null, binary?.status || 'not_found');
    let childEnv;
    try {
      childEnv = buildChildEnv(env, await getProxyEnv?.());
    } catch (error) {
      // An unresolved proxy route is not permission to connect directly.
      if (inFlight !== currentRead) return peek();
      return finish(null, error?.code === 'AGY_LAB_PROXY_ROUTE_CONFLICT' ? 'proxy_conflict' : 'error');
    }
    if (inFlight !== currentRead) return peek();
    const fetched = await queryServer({ binPath: binary.path, env: childEnv, now });
    if (inFlight !== currentRead) return peek();
    if (fetched && (fetched.fiveHour || fetched.weekly)) return finish(fetched, 'ready');
    return finish(null, fetched?.email ? 'no_limits' : 'unauthenticated');
  }

  return {
    peek,
    invalidate({ clear = false } = {}) {
      inFlight = null;
      if (!clear) return;
      snapshot = null;
      status = 'idle';
      lastRpcAt = -Infinity;
    },
    read(options = {}) {
      if (inFlight) return inFlight.promise;
      const currentRead = {};
      inFlight = currentRead;
      currentRead.promise = runRead(options, currentRead)
        .catch(() => inFlight === currentRead ? finish(null, 'error') : peek())
        .finally(() => { if (inFlight === currentRead) inFlight = null; });
      return currentRead.promise;
    },
  };
}

module.exports = {
  buildChildEnv,
  createCodexQuotaBridge,
  detectCodexBinary,
  normalizeRateLimits,
  parseAccountReadResult,
  parseRateLimitsResult,
  queryCodexAppServer,
};
