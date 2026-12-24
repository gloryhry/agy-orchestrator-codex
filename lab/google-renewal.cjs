'use strict';

const { isConfigured, requestGoogleToken, verifyGoogleToken } = require('./google-oauth.cjs');

const REFRESH_MARGIN = 5 * 60 * 1000;
const AUTO_REFRESH_MARGIN = 15 * 60 * 1000;
const NATIVE_VERIFICATION_MAX_AGE = 45 * 60 * 1000;

const RETRY_DELAYS = [30_000, 60_000, 180_000];
const COOLDOWN = 15 * 60_000;

function needsRefresh(credential, margin = REFRESH_MARGIN) {
  if (!credential.hasAccess) return true;
  if (!credential.expiry) return false;
  const expiresAt = Date.parse(credential.expiry);
  return !Number.isFinite(expiresAt) || expiresAt <= Date.now() + margin;
}

function needsSavedRenewal(row, credential, margin) {
  if (row.pendingRefreshToken) return true;
  // Native verification establishes that this login works; it does not change the access token's expiry.
  const age = Date.now() - row.nativeVerifiedAt;
  if (age >= 0 && age < NATIVE_VERIFICATION_MAX_AGE) return false;
  return !credential.expiry || needsRefresh(credential, margin);
}

// Only account-store metadata can select an imported login. Never trust a backup's own flags.
function renewalSource(row) {
  if (row.renewalSource === 'native' || row.renewalSource === 'oauth') return row.renewalSource;
  if (row.imported === true) return 'oauth';
  if (Number.isFinite(row.nativeVerifiedAt)) return 'native';
  return undefined;
}

function matchesRenewal(row, job) {
  return Boolean(row && job && !job.removed && row.value === job.value &&
    row.pendingRefreshToken === job.pendingRefreshToken && row.nativeVerifiedAt === job.nativeVerifiedAt &&
    renewalSource(row) === renewalSource(job));
}
function pausedRenewal(row) {
  if (!row.reauthRequired) return undefined;
  const message = row.reauthRequired === 'missing_scope'
    ? '该账号缺少 Antigravity 桌面权限，请重新授权。' : '请重新登录这个 Google 账号。';
  return { message, retryAt: Infinity };
}

function backgroundPriority(row, credential, failure) {
  if (!failure && !row.pendingRefreshToken) {
    if (row.renewAfter > Date.now() || !needsSavedRenewal(row, credential, AUTO_REFRESH_MARGIN)) return undefined;
  }
  const expiry = Date.parse(credential.expiry);
  return failure?.rejected || !credential.hasAccess || !Number.isFinite(expiry) ? 0 : expiry;
}

function markRenewed(row, credential, verifiedNativeSession) {
  delete row.pendingRefreshToken;
  delete row.reauthRequired;
  delete row.renewAfter;
  const now = Date.now();
  if (verifiedNativeSession) {
    row.nativeVerifiedAt = now;
    return;
  }
  delete row.nativeVerifiedAt;
  // A short-lived token needs a usable period outside the normal 15-minute window.
  const remaining = Date.parse(credential.expiry) - now;
  if (remaining < 2 * AUTO_REFRESH_MARGIN) row.renewAfter = now + Math.floor(remaining / 2);
}

async function refreshStoredAccount(token, options) {
  const native = () => {
    options.onRoute?.('native');
    return require('./google-native-refresh.cjs').refreshWithLanguageServer(token, options);
  };
  const source = options.renewalSource;
  if (!isConfigured() || source === 'native' || (!source && options.savedProfile?.unified === true)) return native();
  options.onRoute?.('oauth');
  // A candidate is local to this exact saved credential. Never install it until both checks pass.
  const pending = options.pendingVerification;
  let candidate = pending;
  if (!(pending?.expiresAt > Date.now() + 60_000)) {
    try {
      candidate = await requestGoogleToken(token, options);
    } catch (error) {
      // Older stores did not record login provenance. Retry only an explicit client refusal,
      // never a transport failure, an invalid grant or a failure after token exchange.
      if (source || error.renewalStage !== 'token' || error.oauth?.format !== 'oauth' ||
          error.oauth.code !== 'unauthorized_client' || ![400, 401].includes(error.httpStatus)) throw error;
      if (!await options.canUseNative?.()) throw error;
      return native();
    }
  }
  try {
    return await verifyGoogleToken(candidate, token, options);
  } catch (error) {
    if (error.retryableRenewal) {
      // A malformed inline scope must be looked up again instead of replaying the same bad field.
      if (error.renewalReason === 'missing_scope_data') delete candidate.token.scope;
      options.onPendingVerification(candidate);
    }
    throw error;
  }
}

function renewalFailure(job, error, previous) {
  const reauth = error.code === 'GOOGLE_REAUTH_REQUIRED';
  const attempts = error.retryableRenewal ? (previous?.attempts || 0) + 1 : 0;
  const delay = RETRY_DELAYS[attempts - 1] ?? COOLDOWN;
  const retryAt = reauth ? Infinity : Date.now() + delay;
  const message = error.renewalHint || (reauth ? '请重新登录这个 Google 账号。' : '自动续期未成功，点「切换」可重试。');
  return {
    renewalSource: renewalSource(job), route: job.route,
    value: job.value, pendingRefreshToken: job.pendingRefreshToken, nativeVerifiedAt: job.nativeVerifiedAt,
    pendingVerification: job.pendingVerification, attempts, retryAt, rejected: job.rejected,
    message: job.background || job.rejected || reauth || previous?.message ? message : undefined,
  };
}

module.exports = {
  REFRESH_MARGIN, needsRefresh, needsSavedRenewal, matchesRenewal, pausedRenewal,
  backgroundPriority, markRenewed, refreshStoredAccount, renewalFailure, renewalSource,
};
