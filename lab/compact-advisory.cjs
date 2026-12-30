'use strict';

// Pure-Node advisory engine for low-quota / pre-switch compaction hints.
// Tracks per-conversation prompt tokens, channel/account ownership, and matching quota state.
// Snapshots contain no emails, credentials, or conversation content.
const CONTEXT_THRESHOLD_TOKENS = 200_000;
const QUOTA_LOW_FRACTION = 0.20;
const GOOGLE_SNAPSHOT_MAX_AGE_MS = 30 * 60 * 1000;
const CONVERSATION_TTL_MS = 6 * 60 * 60 * 1000;
const SWITCH_GUARD_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_CONVERSATIONS = 64;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const GOOGLE_POOL_RE = {
  argon: /argon/i,
  '3p': /claude|gpt|\b3p\b/i,
  gemini: /gemini/i,
};

function googlePoolForModel(model, displayName = '') {
  const text = `${String(model || '')} ${String(displayName || '')}`;
  if (/argon/i.test(text)) return 'argon';
  if (/claude|gpt|\b3p\b|oss/i.test(text)) return '3p';
  if (/gemini|neon|carbon|hydrogen|helium/i.test(text)) return 'gemini';
  return null;
}

function parseResetTimeMs(value) {
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : null;
  }
  if (Number.isFinite(value) && value > 0) {
    return Math.floor(value > 1e11 ? value : value * 1000);
  }
  return null;
}

function bucketDeadlineMs(bucket) {
  if (Number.isFinite(bucket?.expiresAt)) return bucket.expiresAt;
  if (Number.isFinite(bucket?.resetsAt)) return bucket.resetsAt * 1000;
  if (Number.isFinite(bucket?.resetTimeMs)) return bucket.resetTimeMs;
  return Infinity;
}

function matchingGoogleGroup(groups, pool) {
  const re = GOOGLE_POOL_RE[pool];
  if (!re) return null;
  return (groups || []).find(group => re.test(String(group?.displayName || ''))
    || (group?.buckets || []).some(bucket => re.test(String(bucket?.bucketId || '')))) || null;
}

function evaluateChatgptQuota(active, at, quotaThreshold) {
  if (!active) return null;
  const candidates = [];
  for (const [window, bucket] of [['5h', active.fiveHour], ['weekly', active.weekly]]) {
    if (Number.isFinite(bucket?.remainingFraction) && bucketDeadlineMs(bucket) > at) {
      candidates.push({ window, remainingFraction: bucket.remainingFraction });
    }
  }
  const lowest = candidates.sort((a, b) => a.remainingFraction - b.remainingFraction)[0] || null;
  const limitHitActive = Boolean(active.limitHitAt && (!active.limitRetryAt || active.limitRetryAt > at));
  const limitReached = limitHitActive || Boolean(lowest && lowest.remainingFraction === 0);
  if (lowest && lowest.remainingFraction <= quotaThreshold) {
    return {
      remainingFraction: lowest.remainingFraction,
      remainingPercent: Math.round(lowest.remainingFraction * 100),
      window: lowest.window,
      limitReached,
    };
  }
  if (limitReached) {
    return { remainingFraction: 0, remainingPercent: 0, window: 'limit', limitReached: true };
  }
  return null;
}

function evaluateGoogleQuota(activeGoogle, model, googlePool, at, quotaThreshold, catalogueModels) {
  if (activeGoogle && googlePool && Number.isFinite(activeGoogle.syncedAtMs)
      && at - activeGoogle.syncedAtMs <= GOOGLE_SNAPSHOT_MAX_AGE_MS) {
    const group = matchingGoogleGroup(activeGoogle.groups, googlePool);
    if (group) {
      const buckets = (group.buckets || []).filter(bucket => Number.isFinite(bucket?.remainingFraction)
        && !bucket.isReset && !bucket.resetPassed
        && !(Number.isFinite(bucket.resetTimeMs) && bucket.resetTimeMs > 0 && at >= bucket.resetTimeMs));
      if (buckets.length) {
        const lowest = buckets.sort((a, b) => a.remainingFraction - b.remainingFraction)[0];
        if (lowest.remainingFraction <= quotaThreshold) {
          return {
            remainingFraction: lowest.remainingFraction,
            remainingPercent: Math.round(lowest.remainingFraction * 100),
            window: lowest.window === 'weekly' ? 'weekly' : '5h',
            limitReached: lowest.remainingFraction === 0,
          };
        }
        return null;
      }
    }
  }
  const entry = catalogueModels.get(model);
  if (!entry || !Number.isFinite(entry.observedAt) || at - entry.observedAt > GOOGLE_SNAPSHOT_MAX_AGE_MS) return null;
  if (!Number.isFinite(entry.remainingFraction)) return null;
  if (Number.isFinite(entry.resetTimeMs) && entry.resetTimeMs > 0 && at >= entry.resetTimeMs) return null;
  if (entry.remainingFraction <= quotaThreshold) {
    return {
      remainingFraction: entry.remainingFraction,
      remainingPercent: Math.round(entry.remainingFraction * 100),
      window: 'model',
      limitReached: entry.remainingFraction === 0,
    };
  }
  return null;
}

function createCompactAdvisory({
  now = Date.now,
  contextThreshold = CONTEXT_THRESHOLD_TOKENS,
  quotaThreshold = QUOTA_LOW_FRACTION,
} = {}) {
  const conversations = new Map();
  const dismissed = new Map();
  const catalogueModels = new Map();
  const listeners = new Set();
  let chatgptQuota = null;
  let googleQuota = null;
  let lastSerialized = '';

  function activeGoogleAccount() {
    return googleQuota?.accounts?.find(account => account.current) || null;
  }

  function activeChatgptAccount() {
    return chatgptQuota?.accounts?.find(account => account.active && account.status === 'connected' && account.sharing) || null;
  }

  function accountKeyFor(channel) {
    if (channel === 'chatgpt') return activeChatgptAccount()?.accountId || null;
    const email = activeGoogleAccount()?.email;
    return email ? String(email).trim().toLowerCase() : 'active';
  }

  function pruneExpired(at) {
    let changed = false;
    for (const [id, entry] of conversations) {
      if (at - entry.updatedAt > CONVERSATION_TTL_MS) {
        conversations.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  function getSnapshot() {
    const at = now();
    pruneExpired(at);
    const activeChatgpt = activeChatgptAccount();
    const activeGoogle = activeGoogleAccount();
    const outConversations = {};

    for (const entry of conversations.values()) {
      if (entry.promptTokens < contextThreshold) continue;
      let low = null;
      if (entry.channel === 'chatgpt') {
        if (!activeChatgpt || (entry.accountId && entry.accountId !== activeChatgpt.accountId)) continue;
        low = evaluateChatgptQuota(activeChatgpt, at, quotaThreshold);
      } else if (entry.channel === 'google') {
        low = evaluateGoogleQuota(activeGoogle, entry.model, entry.googlePool, at, quotaThreshold, catalogueModels);
      }
      if (!low) continue;
      const accountKey = accountKeyFor(entry.channel);
      const dismissal = dismissed.get(entry.conversationId);
      const isDismissed = Boolean(dismissal && dismissal.channel === entry.channel && dismissal.accountKey === accountKey);
      outConversations[entry.conversationId] = {
        conversationId: entry.conversationId,
        channel: entry.channel,
        promptTokens: entry.promptTokens,
        remainingFraction: low.remainingFraction,
        remainingPercent: low.remainingPercent,
        window: low.window,
        limitReached: low.limitReached,
        dismissed: isDismissed,
        updatedAt: entry.updatedAt,
      };
    }

    const switchGuard = { chatgpt: null, google: null };
    for (const channel of ['chatgpt', 'google']) {
      if (channel === 'chatgpt' && !activeChatgpt) continue;
      const matched = [...conversations.values()].filter(entry => entry.channel === channel
        && at - entry.updatedAt <= SWITCH_GUARD_TTL_MS
        && entry.promptTokens >= contextThreshold
        && (channel !== 'chatgpt' || !entry.accountId || entry.accountId === activeChatgpt.accountId));
      if (matched.length) {
        switchGuard[channel] = {
          count: matched.length,
          maxPromptTokens: Math.max(...matched.map(entry => entry.promptTokens)),
        };
      }
    }

    return {
      thresholds: { contextTokens: contextThreshold, quotaFraction: quotaThreshold },
      conversations: outConversations,
      switchGuard,
    };
  }

  function emitIfChanged() {
    const snapshot = getSnapshot();
    const serialized = JSON.stringify(snapshot);
    if (serialized === lastSerialized) return;
    lastSerialized = serialized;
    for (const listener of [...listeners]) {
      try { listener(snapshot); } catch { /* Listener errors stay isolated. */ }
    }
  }

  function recordContext({
    conversationId, channel, accountId = null, model = '', requestType, promptTokens, completed = true,
  } = {}) {
    if (typeof conversationId !== 'string' || !SAFE_ID.test(conversationId)) return;
    if (requestType === 'checkpoint') {
      if (completed === true) {
        const hadConversation = conversations.delete(conversationId);
        const hadDismissal = dismissed.delete(conversationId);
        if (hadConversation || hadDismissal) emitIfChanged();
      }
      return;
    }
    if (channel !== 'chatgpt' && channel !== 'google') {
      const hadConversation = conversations.delete(conversationId);
      const hadDismissal = dismissed.delete(conversationId);
      if (hadConversation || hadDismissal) emitIfChanged();
      return;
    }
    if (!Number.isSafeInteger(promptTokens) || promptTokens < 0) return;
    const at = now();
    pruneExpired(at);
    const normalizedAccountId = channel === 'chatgpt' && typeof accountId === 'string' && accountId ? accountId : null;
    const normalizedModel = typeof model === 'string' ? model.slice(0, 200) : '';
    const googlePool = channel === 'google'
      ? googlePoolForModel(normalizedModel, catalogueModels.get(normalizedModel)?.displayName)
      : null;
    conversations.delete(conversationId);
    conversations.set(conversationId, {
      conversationId,
      channel,
      accountId: normalizedAccountId,
      model: normalizedModel,
      googlePool,
      promptTokens,
      updatedAt: at,
    });
    while (conversations.size > MAX_CONVERSATIONS) {
      conversations.delete(conversations.keys().next().value);
    }
    if (promptTokens < contextThreshold) dismissed.delete(conversationId);
    emitIfChanged();
  }

  function recordCatalogue(catalogue) {
    const models = catalogue?.models;
    if (!models || typeof models !== 'object' || Array.isArray(models)) return;
    const at = now();
    let changed = false;
    for (const [key, entry] of Object.entries(models)) {
      if (!key || key.startsWith('agy-ext-') || !entry || typeof entry !== 'object') continue;
      const displayName = typeof entry.displayName === 'string' ? entry.displayName.slice(0, 200) : '';
      const quota = entry.quotaInfo && typeof entry.quotaInfo === 'object' ? entry.quotaInfo : null;
      const rawFraction = quota?.remainingFraction;
      const remainingFraction = Number.isFinite(rawFraction)
        ? Math.max(0, Math.min(1, Number(rawFraction))) : null;
      const resetTimeMs = parseResetTimeMs(quota?.resetTime);
      if (remainingFraction === null && !displayName) continue;
      catalogueModels.set(key, { displayName, remainingFraction, resetTimeMs, observedAt: at });
      changed = true;
      for (const rec of conversations.values()) {
        if (rec.channel === 'google' && rec.model === key && !rec.googlePool) {
          rec.googlePool = googlePoolForModel(rec.model, displayName);
        }
      }
    }
    if (changed) emitIfChanged();
  }

  function updateChatgptQuota(snapshot) {
    chatgptQuota = snapshot && typeof snapshot === 'object' ? snapshot : null;
    emitIfChanged();
  }

  function updateGoogleQuota(snapshot) {
    googleQuota = snapshot && typeof snapshot === 'object' ? snapshot : null;
    emitIfChanged();
  }

  function onAccountSwitched(channel) {
    let changed = false;
    if (channel === 'google') {
      for (const [id, entry] of conversations) {
        if (entry.channel === 'google') {
          conversations.delete(id);
          changed = true;
        }
      }
      for (const [id, entry] of dismissed) {
        if (entry.channel === 'google') {
          dismissed.delete(id);
          changed = true;
        }
      }
      if (catalogueModels.size) {
        catalogueModels.clear();
        changed = true;
      }
    } else if (channel === 'chatgpt') {
      for (const [id, entry] of dismissed) {
        if (entry.channel === 'chatgpt') {
          dismissed.delete(id);
          changed = true;
        }
      }
    }
    if (changed) emitIfChanged();
  }

  function dismiss(conversationId) {
    if (typeof conversationId !== 'string' || !SAFE_ID.test(conversationId)) return;
    const snapshot = getSnapshot();
    const item = snapshot.conversations[conversationId];
    if (!item) return;
    const accountKey = accountKeyFor(item.channel);
    const previous = dismissed.get(conversationId);
    if (previous && previous.channel === item.channel && previous.accountKey === accountKey) return;
    dismissed.set(conversationId, { channel: item.channel, accountKey });
    emitIfChanged();
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    recordContext,
    recordCatalogue,
    updateChatgptQuota,
    updateGoogleQuota,
    onAccountSwitched,
    dismiss,
    getSnapshot,
    subscribe,
  };
}

module.exports = {
  CONTEXT_THRESHOLD_TOKENS,
  QUOTA_LOW_FRACTION,
  GOOGLE_SNAPSHOT_MAX_AGE_MS,
  CONVERSATION_TTL_MS,
  SWITCH_GUARD_TTL_MS,
  MAX_CONVERSATIONS,
  googlePoolForModel,
  createCompactAdvisory,
};
