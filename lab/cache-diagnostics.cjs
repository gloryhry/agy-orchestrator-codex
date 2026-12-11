'use strict';

// Privacy-safe diagnostics for the final serialized wire payload sent to a model provider.
// All fingerprints use an ephemeral per-run HMAC key kept only in memory so digests can be
// compared within one run without persisting prompt text, secrets, or cross-run linkable hashes.
const { createHmac, randomBytes } = require('node:crypto');
const { cacheProfileFor } = require('./provider-wire.cjs');

const DIAGNOSTIC_SCHEMA_VERSION = 1;
const CHECKPOINT_COUNTS = [1, 2, 4, 8, 16, 32, 64, 128, 256];
const CHECKPOINT_SET = new Set(CHECKPOINT_COUNTS);
const MAX_CHECKPOINT = CHECKPOINT_COUNTS[CHECKPOINT_COUNTS.length - 1];

function createRunHasher(secret = randomBytes(32)) {
  const key = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret));
  function hmac(text) {
    return createHmac('sha256', key).update(String(text)).digest('hex').slice(0, 16);
  }
  function hmacJson(value) {
    return hmac(JSON.stringify(value ?? null));
  }
  function hmacParts(parts) {
    const mac = createHmac('sha256', key);
    for (const part of parts) mac.update(String(part)).update('\0');
    return mac.digest('hex').slice(0, 16);
  }
  return { hmac, hmacJson, hmacParts };
}

const defaultHasher = createRunHasher();

function leadingSystemItems(items) {
  const leading = [];
  for (const item of items) {
    if (item && (item.role === 'system' || item.role === 'developer')) leading.push(item);
    else break;
  }
  return leading;
}

function countCacheControlBlocks(messages) {
  let count = 0;
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) {
      if (part && typeof part === 'object' && part.cache_control) count++;
    }
  }
  return count;
}

function prefixCheckpointsOf(items, hasher) {
  const checkpoints = {};
  const limit = Math.min(items.length, MAX_CHECKPOINT);
  let acc = 'prefix-v1';
  for (let index = 0; index < limit; index++) {
    acc = hasher.hmacParts([acc, JSON.stringify(items[index] ?? null)]);
    const count = index + 1;
    if (CHECKPOINT_SET.has(count)) checkpoints[String(count)] = acc;
  }
  return {
    prefixCheckpoints: checkpoints,
    prefixCheckpointsTruncated: items.length > MAX_CHECKPOINT,
  };
}

function wirePayloadDescriptor({ wireApi, connection, payload, headers, body, hasher = defaultHasher }) {
  const api = wireApi === 'responses' ? 'responses' : 'chat';
  const items = api === 'responses'
    ? (Array.isArray(payload?.input) ? payload.input : [])
    : (Array.isArray(payload?.messages) ? payload.messages : []);
  const serialized = typeof body === 'string' ? body : JSON.stringify(payload ?? {});
  const cacheKey = typeof payload?.prompt_cache_key === 'string' && payload.prompt_cache_key.length > 0
    ? payload.prompt_cache_key
    : undefined;
  const leading = leadingSystemItems(items);
  const systemBasis = api === 'responses'
    ? (payload?.instructions !== undefined || leading.length
      ? { instructions: payload?.instructions ?? null, leading }
      : null)
    : (leading.length ? leading : null);
  const toolsBasis = payload?.tools !== undefined || payload?.tool_choice !== undefined
    ? { tools: payload?.tools ?? null, tool_choice: payload?.tool_choice ?? null }
    : null;
  const { prefixCheckpoints, prefixCheckpointsTruncated } = prefixCheckpointsOf(items, hasher);
  const cacheControlCount = api === 'chat' ? countCacheControlBlocks(items) : 0;

  return {
    schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
    wireApi: api,
    configuredCacheProfile: typeof connection?.cacheProfile === 'string' ? connection.cacheProfile : 'auto',
    effectiveCacheProfile: cacheProfileFor(connection),
    cacheKeySent: Boolean(cacheKey),
    ...(cacheKey ? { cacheKeyHash: hasher.hmac(cacheKey) } : {}),
    sessionHeaderSent: Boolean(headers?.['session-id']),
    xSessionHeaderSent: Boolean(headers?.['x-session-id']),
    ...(headers?.['x-grok-conv-id'] ? { grokConvHeaderSent: true } : {}),
    ...(cacheControlCount ? { cacheControlCount } : {}),
    payloadBytes: Buffer.byteLength(serialized),
    itemCount: items.length,
    toolCount: Array.isArray(payload?.tools) ? payload.tools.length : 0,
    wireSystemHash: hasher.hmacJson(systemBasis),
    wireToolsHash: hasher.hmacJson(toolsBasis),
    prefixCheckpoints,
    ...(prefixCheckpointsTruncated ? { prefixCheckpointsTruncated: true } : {}),
    bodyIdentityHash: hasher.hmac(serialized),
  };
}

module.exports = {
  DIAGNOSTIC_SCHEMA_VERSION,
  CHECKPOINT_COUNTS,
  createRunHasher,
  wirePayloadDescriptor,
};
