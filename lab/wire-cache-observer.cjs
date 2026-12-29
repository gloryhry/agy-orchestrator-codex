'use strict';

const { createHmac, randomBytes } = require('node:crypto');

const { cacheReadFields } = require('./provider-usage.cjs');
const { createAttemptFinish } = require('./generation-finish.cjs');

const SESSION_HEADERS = ['session-id', 'x-session-id', 'x-session-affinity', 'x-opencode-session', 'x-grok-conv-id'];
const MAX_SESSIONS = 64;
const MAX_ITEMS = 4096;

// Use the same objects and key order as the serializer, after tool pairing and signature replay.
// No authorization headers or request/response text may escape into the inventory.
function wireBody(payload, headers, wire) {
  const body = JSON.stringify(payload);
  if (wire) wire.prepare(payload, SESSION_HEADERS.map(name => headers[name]), body);
  return body;
}

function historyOf(payload) {
  if (Array.isArray(payload.input)) return 'input';
  if (Array.isArray(payload.messages)) return 'messages';
  if (Array.isArray(payload.contents)) return 'contents';
}

function compare(previous, items, prefix) {
  if (!previous) return {};
  const limit = Math.min(previous.hashes.length, items.length);
  let matched = 0;
  while (matched < limit && previous.hashes[matched] === items[matched]) matched++;
  const changes = Object.keys(prefix).filter(key => prefix[key] !== previous.prefix[key]);
  if (matched < previous.count && matched < MAX_ITEMS) changes.push('history');
  // An empty list means no observed changes, not a provider cache guarantee.
  return { previous: previous.id, previousCount: previous.count, matched, prefixChanges: changes,
    ...(matched === MAX_ITEMS && previous.count > matched && { truncated: true }) };
}

function createWireCacheObserver() {
  const secret = randomBytes(32);
  const sessions = new Map();
  let sequence = 0;
  const fingerprint = text => createHmac('sha256', secret).update(text).digest('hex').slice(0, 24);
  const hash = value => fingerprint(JSON.stringify(value ?? null));

  function snapshot(payload, headers, scope, remember) {
    const field = historyOf(payload);
    if (!field) return;
    const { [field]: items, tools, prompt_cache_key: key, tool_choice, toolConfig, ...options } = payload;
    const hashes = items.slice(0, MAX_ITEMS).map(hash);
    const id = ++sequence;
    const previous = scope && sessions.get(scope);
    const prefix = {
      field,
      tools: hash(tools), choice: hash([tool_choice, toolConfig]), options: hash(options),
      routing: hash([key, headers]),
    };
    const record = { id, count: items.length, ...prefix, ...compare(previous, hashes, prefix) };
    const limit = payload.max_output_tokens ?? payload.max_completion_tokens ?? payload.max_tokens ??
      payload.generationConfig?.maxOutputTokens;
    if (Number.isSafeInteger(limit) && limit > 0) record.maxOutputTokens = limit;
    const thinkingBudget = payload.thinking?.type === 'enabled' ? payload.thinking.budget_tokens
      : payload.generationConfig?.thinkingConfig?.thinkingBudget;
    if (Number.isSafeInteger(thinkingBudget) && thinkingBudget >= 0) record.thinkingBudget = thinkingBudget;
    if (scope && remember) {
      sessions.delete(scope);
      sessions.set(scope, { id, count: items.length, hashes, prefix });
      if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    }
    return record;
  }

  return function observe(result, scope, recordsKey = "wire") {
    let pending, attempt, finish;
    const settle = () => {
      if (!attempt || !finish) return;
      const outcome = finish.finish();
      Object.assign(attempt, outcome);
      finish = undefined;
    };
    return {
      prepare(payload, headers, body) {
        // Compare checkpoints and corrective generations without replacing the main history.
        const remember = (!result.requestType || result.requestType === 'agent') && result.generations === 1;
        pending = snapshot(payload, headers, scope, remember);
        if (pending) pending.body = fingerprint(body);
      },
      post() {
        if (!pending) return;
        settle();
        attempt = { ...pending, attempt: result.postAttempts, generation: result.generations };
        if ((result[recordsKey]?.length ?? 0) < 16) (result[recordsKey] ??= []).push(attempt);
        finish = createAttemptFinish();
      },
      finish: settle,
      usage(counts) {
        finish?.observeUsage(counts);
      },
      terminal(reason, evidence) {
        finish?.terminal(reason, evidence);
      },
      headers(headers) {
        if (!attempt || !headers?.get) return;
        const requestId = headers.get('x-request-id') || headers.get('request-id');
        const provider = headers.get('x-provider') || headers.get('x-upstream-provider');
        if (requestId) attempt.requestId = hash(requestId);
        if (provider) attempt.provider = hash(provider);
      },
      // Distinguish a terminal zero from a placeholder followed by missing usage.
      responseUsage(usage, terminal) {
        if (!attempt || (!terminal && !usage)) return;
        const values = cacheReadFields(usage ?? {});
        const valid = Number.isSafeInteger(values[0]) && values[0] >= 0;
        if (valid) {
          attempt.cacheReports = (attempt.cacheReports ?? 0) + 1;
          if (values.some(value => value !== values[0])) attempt.cacheConflict = true;
        }
        if (terminal) attempt.terminalCachedTokens = valid ? values[0] : null;
      },
      chunk(chunk) {
        if (!attempt) return;
        finish?.observeChunk(chunk);
        if (chunk.candidates?.some(candidate => candidate.finishReason === 'MAX_TOKENS')) {
          attempt.outputLimitReached = true;
        }
        if (!attempt.responseId && chunk.responseId) attempt.responseId = hash(chunk.responseId);
        if (!attempt.model && chunk.modelVersion) attempt.model = hash(chunk.modelVersion);
      },
    };
  };
}

module.exports = { wireBody, createWireCacheObserver };
