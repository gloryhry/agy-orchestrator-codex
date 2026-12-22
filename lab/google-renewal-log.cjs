'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { safeOAuthDetails } = require('./google-oauth-diagnostics.cjs');
const { readJson } = require('./json-file.cjs');

const RETENTION = 7 * 24 * 60 * 60 * 1000;
const LIMIT = 200;
const STAGES = new Set(['token', 'scope', 'userinfo', 'identity', 'storage', 'native']);
const REASONS = new Set([
  'timeout', 'network', 'unavailable', 'rate_limit', 'invalid_grant', 'missing_scope',
  'invalid_client', 'unauthorized', 'rejected', 'missing_scope_data', 'missing_token',
  'missing_client', 'invalid_token', 'invalid_expiry', 'unverified_email',
  'malformed_response', 'identity_mismatch', 'storage_failed', 'native_failed', 'reauth_required', 'unified_storage_unavailable',
]);

// Keep the key separate so exported diagnostics cannot be used to check guessed addresses.
function accountId(userData, email) {
  const file = path.join(userData, 'google-renewal.salt');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 });
  const key = fs.readFileSync(file);
  if (key.length !== 32) throw new Error('Invalid renewal log key');
  return crypto.createHmac('sha256', key).update(email.trim().toLowerCase()).digest('hex').slice(0, 24);
}

function sanitize({ time, account, source, stage, reason, httpStatus, retryAt, oauth, route }) {
  return {
    time, account, oauth: safeOAuthDetails(oauth),
    route: route === 'native' || route === 'oauth' ? route : undefined,
    source: source === 'background' ? 'background' : 'manual',
    stage: STAGES.has(stage) ? stage : 'unknown',
    reason: REASONS.has(reason) ? reason : 'unknown',
    httpStatus: Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : undefined,
    retryAt: retryAt === null || Number.isSafeInteger(retryAt) ? retryAt : undefined,
  };
}

function readEntries(file, now) {
  const rows = readJson(file);
  if (rows === undefined) return [];
  if (!Array.isArray(rows)) throw new Error('Invalid renewal history');
  return rows.filter(row => Number.isSafeInteger(row?.time) && row.time > now - RETENTION &&
    typeof row.account === 'string' && /^[a-f0-9]{24}$/.test(row.account)).slice(-LIMIT).map(sanitize);
}

function save(file, entries) {
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(entries), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function createRenewalLogger(userData) {
  const file = path.join(userData, 'google-renewal-errors.json');
  let entries = [];
  try {
    entries = readEntries(file, Date.now());
    if (fs.existsSync(file)) save(file, entries);
  } catch {
    console.warn('[agy-lab] 无法加载 Google 续期错误记录。');
  }
  return ({ email, error, background, retryAt, route }) => {
    try {
      const time = Date.now();
      fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
      const entry = sanitize({
        time, account: accountId(userData, email), route,
        source: background ? 'background' : 'manual',
        stage: error?.renewalStage,
        reason: error?.renewalReason ?? (error?.code === 'GOOGLE_REAUTH_REQUIRED' ? 'reauth_required' : undefined),
        httpStatus: error?.httpStatus, oauth: error?.oauth,
        retryAt: retryAt === Infinity ? null : retryAt,
      });
      entries = entries.filter(row => row.time > time - RETENTION).slice(1 - LIMIT);
      entries.push(entry);
      save(file, entries);
    } catch {
      console.warn('[agy-lab] 无法写入 Google 续期错误记录。');
    }
  };
}

module.exports = { createRenewalLogger };
