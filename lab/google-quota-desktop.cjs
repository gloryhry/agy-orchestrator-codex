'use strict';

// Desktop coordinator for AGY Lab's saved Google accounts' passive quota snapshots.
const path = require('node:path');
const { createGoogleQuotaCache } = require('./google-quota-cache.cjs');
const googleAccounts = require('./google-accounts.cjs');

let singleton;

function createDesktopGoogleQuota({
  cache,
  listGoogle = () => googleAccounts.list(),
} = {}) {
  const listeners = new Set();

  function emit() {
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* Listener errors stay isolated. */ }
    }
  }

  async function getSnapshot() {
    let result;
    try {
      result = await listGoogle();
    } catch {
      return { supported: false, accounts: [] };
    }
    if (!result?.supported) return { supported: false, accounts: [] };
    return {
      supported: true,
      accounts: cache.mergeAccounts(result.accounts || []),
    };
  }

  async function listEmails() {
    const snapshot = await getSnapshot();
    return snapshot.accounts.map(item => String(item.email || '').trim().toLowerCase()).filter(Boolean);
  }

  function recordSnapshot(payload) {
    const saved = cache.recordSnapshot(payload);
    if (saved) emit();
    return saved;
  }

  function removeAccount(email) {
    cache.removeAccount(email);
    emit();
  }

  function notifyChanged() {
    emit();
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return { getSnapshot, listEmails, recordSnapshot, removeAccount, notifyChanged, subscribe };
}

function defaults() {
  if (!singleton) {
    const { app } = require('electron');
    singleton = createDesktopGoogleQuota({
      cache: createGoogleQuotaCache({ file: path.join(app.getPath('userData'), 'google-quota-cache.json') }),
    });
  }
  return singleton;
}

const METHODS = ['getSnapshot', 'listEmails', 'recordSnapshot', 'removeAccount', 'notifyChanged', 'subscribe'];

module.exports = {
  createDesktopGoogleQuota,
  ...Object.fromEntries(METHODS.map(key => [key, (...args) => defaults()[key](...args)])),
};
