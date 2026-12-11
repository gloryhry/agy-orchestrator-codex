'use strict';

const { extractConversationId } = require('./external-activity.cjs');

const MAX_CONVERSATIONS = 2000;
const FALLBACK_TRIGGER_TOKENS = 1_048_576;
const TRIGGER_MARGIN = 16_384;
const EXTERNAL_CONTEXT_MARGIN = 128_000;

function conversationKeyOf(envelope, cacheSessionId) {
  return extractConversationId(envelope) ||
    (typeof envelope?.request?.sessionId === 'string' && envelope.request.sessionId) ||
    (typeof cacheSessionId === 'string' && cacheSessionId) || null;
}

function createCompactTracker({ maxConversations = MAX_CONVERSATIONS } = {}) {
  const modelMaxTokens = new Map();
  const conversations = new Map();

  function touch(key) {
    let state = conversations.get(key);
    if (!state) state = { counts: new Map(), lastActiveModel: null, lastTriggeredModel: null };
    conversations.delete(key);
    conversations.set(key, state);
    while (conversations.size > maxConversations) conversations.delete(conversations.keys().next().value);
    return state;
  }

  function recordCatalogue(catalogue) {
    for (const [id, entry] of Object.entries(catalogue?.models || {})) {
      if (Number.isFinite(entry?.maxTokens) && entry.maxTokens > 0) modelMaxTokens.set(id, entry.maxTokens);
    }
  }

  function countOf(conversationKey, modelId) {
    return conversations.get(conversationKey)?.counts.get(modelId) ?? 0;
  }

  function willTriggerOnSuccess(conversationKey, modelId, threshold) {
    return Boolean(conversationKey && modelId && Number.isInteger(threshold) && threshold >= 1 &&
      countOf(conversationKey, modelId) + 1 >= threshold);
  }

  function recordModelSuccess(conversationKey, modelId, threshold) {
    if (!conversationKey || !modelId) return { count: 0, trigger: false };
    const state = touch(conversationKey);
    const count = (state.counts.get(modelId) || 0) + 1;
    const trigger = Number.isInteger(threshold) && threshold >= 1 && count >= threshold;
    state.counts.set(modelId, count);
    state.lastActiveModel = modelId;
    if (trigger) state.lastTriggeredModel = modelId;
    else if (state.lastTriggeredModel && state.lastTriggeredModel !== modelId) state.lastTriggeredModel = null;
    return { count, trigger };
  }

  function recordCompactSuccess(conversationKey, modelId) {
    if (!conversationKey) return null;
    const state = conversations.get(conversationKey);
    if (!state) return null;
    let target;
    if (state.lastTriggeredModel && state.counts.has(state.lastTriggeredModel)) target = state.lastTriggeredModel;
    else if (modelId && state.counts.has(modelId)) target = modelId;
    else if (state.lastActiveModel && state.counts.has(state.lastActiveModel)) target = state.lastActiveModel;
    else target = null;
    if (target) {
      state.counts.set(target, 0);
      if (state.lastTriggeredModel === target) state.lastTriggeredModel = null;
      conversations.delete(conversationKey);
      conversations.set(conversationKey, state);
    }
    return target;
  }

  function triggerTokensFor(modelId, fallbackContextTokens) {
    const catalogTokens = modelMaxTokens.get(modelId) || 0;
    const externalEstimate = Number.isFinite(fallbackContextTokens) && fallbackContextTokens > 0
      ? fallbackContextTokens + EXTERNAL_CONTEXT_MARGIN : 0;
    return Math.max(catalogTokens, externalEstimate, FALLBACK_TRIGGER_TOKENS) + TRIGGER_MARGIN;
  }

  return {
    recordCatalogue, countOf, willTriggerOnSuccess, recordModelSuccess, recordCompactSuccess, triggerTokensFor,
    conversationCount: () => conversations.size,
    modelMaxTokens,
  };
}

module.exports = {
  EXTERNAL_CONTEXT_MARGIN, FALLBACK_TRIGGER_TOKENS, MAX_CONVERSATIONS, TRIGGER_MARGIN,
  conversationKeyOf, createCompactTracker,
};
