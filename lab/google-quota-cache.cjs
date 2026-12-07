'use strict';

// Passive per-account quota snapshot cache for AGY Lab's saved Google accounts (pure Node).
// Stores only non-sensitive quota metadata (email, plan name, groups/buckets, syncedAtMs);
// never stores tokens or initiates background Google API requests.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function normalizeEmail(value) {
  if (typeof value !== 'string') return '';
  const clean = value.trim().toLowerCase();
  return clean.includes('@') && clean.length <= 254 ? clean : '';
}

function normalizeBucket(bucket) {
  if (!bucket || typeof bucket !== 'object' || bucket.disabled === true) return null;
  const bucketId = typeof bucket.bucketId === 'string' ? bucket.bucketId.slice(0, 128) : '';
  const window = bucket.window === 'weekly' || /weekly/i.test(bucketId) ? 'weekly' : '5h';
  const rawFrac = bucket.remaining?.case === 'remainingFraction'
    ? bucket.remaining.value : bucket.remainingFraction;
  const remainingFraction = typeof rawFrac === 'number' && Number.isFinite(rawFrac)
    ? Math.max(0, Math.min(1, rawFrac)) : null;
  const resetTimeMs = typeof bucket.resetTimeMs === 'number' && Number.isFinite(bucket.resetTimeMs) && bucket.resetTimeMs > 0
    ? Math.floor(bucket.resetTimeMs) : null;
  if (remainingFraction === null && resetTimeMs === null) return null;
  return { bucketId, window, remainingFraction, resetTimeMs };
}

function normalizeGroups(groups) {
  if (!Array.isArray(groups)) return [];
  const out = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const displayName = typeof group.displayName === 'string' ? group.displayName.trim().slice(0, 120) : '';
    const buckets = (Array.isArray(group.buckets) ? group.buckets : []).map(normalizeBucket).filter(Boolean);
    if (!buckets.length) continue;
    out.push({ displayName: displayName || 'Models', buckets });
  }
  return out;
}

function projectGroups(groups, syncedAtMs, nowMs, isCurrent) {
  return (Array.isArray(groups) ? groups : []).map(group => ({
    displayName: group.displayName,
    buckets: (Array.isArray(group.buckets) ? group.buckets : []).map(bucket => {
      const hasReset = Number.isFinite(bucket.resetTimeMs) && bucket.resetTimeMs > 0;
      const snapshotAfterReset = Number.isFinite(syncedAtMs) && hasReset && syncedAtMs >= bucket.resetTimeMs;
      const isReset = Boolean(!isCurrent && hasReset && !snapshotAfterReset && nowMs >= bucket.resetTimeMs
        && bucket.remainingFraction != null && bucket.remainingFraction < 1);
      return {
        ...bucket,
        effectiveFraction: isReset ? 1 : bucket.remainingFraction,
        isReset,
      };
    }),
  }));
}

function createGoogleQuotaCache({ file, now = Date.now } = {}) {
  function emptyState() {
    return { version: 1, accounts: {} };
  }

  function readState() {
    if (!file) return emptyState();
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed?.version !== 1 || !parsed.accounts || typeof parsed.accounts !== 'object') return emptyState();
      return parsed;
    } catch {
      return emptyState();
    }
  }

  function writeState(state) {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  function recordSnapshot({ email, planName = '', groups, syncedAtMs = now() } = {}) {
    const key = normalizeEmail(email);
    const normalized = normalizeGroups(groups);
    if (!key || !normalized.length) return null;
    const state = readState();
    const record = {
      email: String(email).trim(),
      planName: typeof planName === 'string' ? planName.trim().slice(0, 80) : '',
      groups: normalized,
      syncedAtMs: Number.isFinite(syncedAtMs) ? Math.floor(syncedAtMs) : now(),
    };
    state.accounts[key] = record;
    writeState(state);
    return record;
  }

  function removeAccount(email) {
    const key = normalizeEmail(email);
    if (!key) return;
    const state = readState();
    if (!Object.hasOwn(state.accounts, key)) return;
    delete state.accounts[key];
    writeState(state);
  }

  function mergeAccounts(savedAccounts = [], nowMs = now()) {
    const state = readState();
    const rows = (Array.isArray(savedAccounts) ? savedAccounts : []).map(item => {
      const key = normalizeEmail(item?.email);
      const cached = key ? state.accounts[key] : null;
      const current = Boolean(item?.current);
      return {
        email: item.email,
        current,
        ...(item.needsRefresh ? { needsRefresh: true } : {}),
        ...(item.refreshing ? { refreshing: true } : {}),
        ...(item.refreshError ? { refreshError: item.refreshError } : {}),
        planName: cached?.planName || '',
        syncedAtMs: cached?.syncedAtMs ?? null,
        groups: cached ? projectGroups(cached.groups, cached.syncedAtMs, nowMs, current) : [],
      };
    });
    rows.sort((a, b) => Number(b.current) - Number(a.current));
    return rows;
  }

  return { recordSnapshot, removeAccount, mergeAccounts, readState };
}

module.exports = {
  createGoogleQuotaCache,
  normalizeGroups,
};
