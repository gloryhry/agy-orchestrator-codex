'use strict';

// Desktop coordinator connecting ChatGPT/Google quota snapshots to the pure-Node compact advisory engine.
const { createCompactAdvisory, CONTEXT_THRESHOLD_TOKENS, QUOTA_LOW_FRACTION } = require('./compact-advisory.cjs');

let singleton;

function emptySnapshot() {
  return {
    thresholds: { contextTokens: CONTEXT_THRESHOLD_TOKENS, quotaFraction: QUOTA_LOW_FRACTION },
    conversations: {},
    switchGuard: { chatgpt: null, google: null },
  };
}

function createDesktopCompactAdvisory({
  advisory = createCompactAdvisory(),
  chatgptQuota = null,
  googleQuota = null,
} = {}) {
  let googleRefreshRevision = 0;
  let disposed = false;

  const offChatgpt = chatgptQuota?.subscribe
    ? chatgptQuota.subscribe(event => {
      if (disposed) return;
      try {
        advisory.updateChatgptQuota(event?.snapshot ?? chatgptQuota.peekSnapshot?.() ?? null);
      } catch { /* Keep advisory isolated. */ }
    })
    : null;

  const offGoogle = googleQuota?.subscribe
    ? googleQuota.subscribe(() => { if (!disposed) void refreshGoogle(); })
    : null;

  async function refreshGoogle() {
    if (disposed || typeof googleQuota?.getSnapshot !== 'function') return;
    const revision = ++googleRefreshRevision;
    try {
      const snapshot = await googleQuota.getSnapshot();
      if (!disposed && revision === googleRefreshRevision) advisory.updateGoogleQuota(snapshot);
    } catch { /* Keep the previous snapshot when refresh fails. */ }
  }

  function refresh() {
    if (disposed) return;
    try {
      if (chatgptQuota?.peekSnapshot) advisory.updateChatgptQuota(chatgptQuota.peekSnapshot());
    } catch { /* Best-effort hydration. */ }
    void refreshGoogle();
  }

  return {
    getSnapshot: () => advisory.getSnapshot(),
    recordContext: event => advisory.recordContext(event),
    recordCatalogue: catalogue => advisory.recordCatalogue(catalogue),
    onAccountSwitched(channel) {
      if (disposed) return;
      advisory.onAccountSwitched(channel);
      if (channel === 'google') {
        void refreshGoogle();
      } else if (channel === 'chatgpt' && chatgptQuota?.peekSnapshot) {
        try {
          advisory.updateChatgptQuota(chatgptQuota.peekSnapshot());
        } catch { /* Best-effort hydration. */ }
      }
    },
    dismiss: conversationId => advisory.dismiss(conversationId),
    refresh,
    subscribe: listener => advisory.subscribe(listener),
    dispose() {
      disposed = true;
      offChatgpt?.();
      offGoogle?.();
    },
  };
}

function defaults() {
  if (!singleton) {
    const chatgptQuota = require('./chatgpt-quota-desktop.cjs');
    const googleQuota = require('./google-quota-desktop.cjs');
    singleton = createDesktopCompactAdvisory({ chatgptQuota, googleQuota });
  }
  return singleton;
}

const METHODS = ['getSnapshot', 'recordContext', 'recordCatalogue', 'onAccountSwitched', 'dismiss', 'refresh', 'subscribe', 'dispose'];

module.exports = {
  createDesktopCompactAdvisory,
  emptySnapshot,
  ...Object.fromEntries(METHODS.map(key => [key, (...args) => defaults()[key](...args)])),
};
