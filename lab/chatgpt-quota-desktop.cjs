'use strict';

// Desktop coordinator for ChatGPT subscription quota: merges local SIWC stats with an
// optional read-only local Codex CLI bridge and notifies Connections UI & Powertools.
const path = require('node:path');
const { CHATGPT_USAGE_URL, createChatgptQuotaStore } = require('./chatgpt-quota.cjs');
const { createChatgptQuotaOAuth } = require('./chatgpt-quota-oauth.cjs');
const { createCodexQuotaBridge } = require('./codex-quota-bridge.cjs');
const siwcAccounts = require('./siwc-desktop.cjs');
const { childProxyEnvFor } = require('./proxy-desktop.cjs');

const CODEX_ORIGINS = ['https://chatgpt.com', 'https://auth.openai.com'];

let singleton;

function createDesktopChatgptQuota({
  store,
  bridge,
  quotaOAuth = null,
  listAccounts = () => siwcAccounts.list(),
} = {}) {
  const listeners = new Set();

  function emit(detail) {
    for (const listener of [...listeners]) {
      try { listener(detail); } catch { /* Listener errors stay isolated. */ }
    }
  }

  function safeAccounts() {
    try { return listAccounts(); } catch { return []; }
  }

  function buildSnapshot(accounts, { snapshot, status }, bridgeEnabled, oauthData = null) {
    return {
      bridgeEnabled,
      bridgeStatus: bridgeEnabled ? status : 'disabled',
      usageUrl: CHATGPT_USAGE_URL,
      accounts: store.summarizeAll(accounts, bridgeEnabled ? snapshot : null, undefined, oauthData),
    };
  }

  function buildOverviewQuota(snapshotData) {
    const active = snapshotData.accounts.find(item => item.active && item.status === 'connected' && item.sharing);
    if (!active) return null;
    return {
      accountId: active.accountId,
      email: active.email,
      source: active.source,
      planType: active.planType,
      planLabel: active.planLabel,
      fiveHour: active.fiveHour,
      weekly: active.weekly,
      observedAt: active.observedAt,
      limitHitAt: active.limitHitAt,
      limitRetryAt: active.limitRetryAt,
      codexAccountMismatch: active.codexAccountMismatch,
      quotaAuthStatus: active.quotaAuthStatus,
      localUsage: active.localUsage,
      bridgeEnabled: snapshotData.bridgeEnabled,
      bridgeStatus: snapshotData.bridgeStatus,
      usageUrl: CHATGPT_USAGE_URL,
    };
  }

  async function readBridge(accounts, force, oauthData) {
    const { codexBridgeEnabled } = store.getSettings();
    const connected = accounts.filter(item => item.status === 'connected' && item.sharing);
    const needsBridge = connected.some(item => !oauthData?.snapshots?.[item.id]);
    if (!codexBridgeEnabled || !connected.length) {
      return { bridgeEnabled: codexBridgeEnabled, result: { snapshot: null, status: connected.length ? 'disabled' : 'idle' } };
    }
    if (!needsBridge) {
      return { bridgeEnabled: true, result: { snapshot: null, status: 'idle' } };
    }
    const result = await bridge.read({ force });
    return { bridgeEnabled: true, result };
  }

  function peekSnapshot() {
    const accounts = safeAccounts();
    const { codexBridgeEnabled } = store.getSettings();
    const peeked = codexBridgeEnabled ? bridge.peek() : { snapshot: null, status: 'disabled' };
    const oauthData = quotaOAuth ? quotaOAuth.peekAll(accounts.map(item => item.id)) : null;
    return buildSnapshot(accounts, peeked, codexBridgeEnabled, oauthData);
  }

  async function getSnapshot({ force = false } = {}) {
    const accounts = safeAccounts();
    const connectedIds = accounts.filter(item => item.status === 'connected' && item.sharing).map(item => item.id);
    const oauthData = quotaOAuth ? await quotaOAuth.fetchAll(connectedIds, { force }) : null;
    const { bridgeEnabled, result } = await readBridge(accounts, force, oauthData);
    return buildSnapshot(accounts, result, bridgeEnabled, oauthData);
  }

  async function getOverviewQuota({ force = false } = {}) {
    return buildOverviewQuota(await getSnapshot({ force }));
  }

  async function setCodexBridgeEnabled(enabled) {
    store.setCodexBridgeEnabled(enabled);
    const snapshot = await getSnapshot({ force: Boolean(enabled) });
    emit({ overview: buildOverviewQuota(snapshot), snapshot });
    return snapshot;
  }

  async function authorizeQuota(accountId, options = {}) {
    if (!quotaOAuth) throw new Error('额度授权模块不可用。');
    const target = safeAccounts().find(item => item.id === accountId);
    if (!target) throw new Error('该 ChatGPT 账号已移除。');
    await quotaOAuth.authorize(accountId, {
      ...options,
      expectedEmail: target.account?.email || '',
    });
    const snapshot = await getSnapshot({ force: false });
    emit({ overview: buildOverviewQuota(snapshot), snapshot });
    return snapshot;
  }

  async function disconnectQuota(accountId) {
    quotaOAuth?.disconnect(accountId);
    const snapshot = await getSnapshot({ force: false });
    emit({ overview: buildOverviewQuota(snapshot), snapshot });
    return snapshot;
  }

  function refreshInBackground(previous) {
    const hasOauth = previous.accounts.some(account => account.quotaAuthStatus === 'connected');
    if (!store.getSettings().codexBridgeEnabled && !hasOauth) return;
    const prevKey = JSON.stringify([previous.bridgeStatus, previous.accounts.map(a => [a.accountId, a.observedAt, a.source, a.quotaAuthStatus])]);
    void getSnapshot({ force: false }).then(fresh => {
      const nextKey = JSON.stringify([fresh.bridgeStatus, fresh.accounts.map(a => [a.accountId, a.observedAt, a.source, a.quotaAuthStatus])]);
      if (nextKey !== prevKey) emit({ overview: buildOverviewQuota(fresh), snapshot: fresh });
    }).catch(() => {});
  }

  function recordGeneration(event) {
    const accountId = event?.accountId || safeAccounts().find(item => item.active)?.id;
    if (!accountId) return;
    store.recordGeneration({ ...event, accountId });
    const immediate = peekSnapshot();
    emit({ overview: buildOverviewQuota(immediate), snapshot: immediate });
    // After a request finishes, opportunistically refresh wham/usage or Codex bridge (subject to cooldown).
    refreshInBackground(immediate);
  }

  function removeAccount(accountId) {
    quotaOAuth?.disconnect(accountId);
    store.removeAccount(accountId);
    notifyChanged();
  }

  function notifyChanged() {
    const immediate = peekSnapshot();
    emit({ overview: buildOverviewQuota(immediate), snapshot: immediate });
    refreshInBackground(immediate);
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    getSnapshot,
    getOverviewQuota,
    peekSnapshot,
    setCodexBridgeEnabled,
    authorizeQuota,
    disconnectQuota,
    recordGeneration,
    removeAccount,
    notifyChanged,
    subscribe,
  };
}

function defaults() {
  if (!singleton) {
    const { app, safeStorage } = require('electron');
    const userData = app.getPath('userData');
    singleton = createDesktopChatgptQuota({
      store: createChatgptQuotaStore({ file: path.join(userData, 'chatgpt-quota.json') }),
      quotaOAuth: createChatgptQuotaOAuth({
        storageFile: path.join(userData, 'chatgpt-quota-auth.json'),
        encryption: require('./credential-storage.cjs').credentialStorage(safeStorage),
      }),
      bridge: createCodexQuotaBridge({ getProxyEnv: () => childProxyEnvFor(CODEX_ORIGINS) }),
    });
  }
  return singleton;
}

const METHODS = [
  'getSnapshot', 'getOverviewQuota', 'peekSnapshot', 'setCodexBridgeEnabled',
  'authorizeQuota', 'disconnectQuota', 'recordGeneration', 'removeAccount', 'notifyChanged', 'subscribe',
];

module.exports = {
  createDesktopChatgptQuota,
  ...Object.fromEntries(METHODS.map(key => [key, (...args) => defaults()[key](...args)])),
};
