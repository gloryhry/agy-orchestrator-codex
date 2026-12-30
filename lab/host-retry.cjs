'use strict';

const { performance } = require('node:perf_hooks');

const MAX_HOST_STREAM_RETRIES = 2;
const HOST_RETRY_WINDOW_MS = 120_000;
const MAX_TRACKED_RETRY_KEYS = 256;

// Bounds host-suggested replay of the same request fingerprint. The quiet window
// starts a fresh budget after expired idle records; active records keep their
// first replay deadline across immediate host retries.
function createHostStreamRetryLedger({
  now = () => performance.now(),
  maxRetries = MAX_HOST_STREAM_RETRIES,
  windowMs = HOST_RETRY_WINDOW_MS,
  maxKeys = MAX_TRACKED_RETRY_KEYS,
} = {}) {
  const records = new Map();

  function prune(current) {
    for (const [key, record] of records) {
      if (!record.active && record.expiresAt <= current) records.delete(key);
    }
  }

  function attach(fingerprint) {
    if (!records.size) return undefined;
    prune(now());
    const record = records.get(fingerprint);
    if (!record) return undefined;
    record.active++;
    return { fingerprint, record };
  }

  function release(attached, { terminal = false } = {}) {
    if (!attached) return;
    const { fingerprint, record } = attached;
    record.active = Math.max(0, record.active - 1);
    // A terminal failure ends automatic replay. A manual retry gets a fresh
    // deadline, but still shares the fingerprint's rolling retry count.
    if (terminal && !record.active) delete record.replayDeadlineAt;
    if (!record.active && record.expiresAt <= now() && records.get(fingerprint) === record) {
      records.delete(fingerprint);
    }
  }

  function clear(fingerprint) {
    const record = records.get(fingerprint);
    if (!record) return;
    record.count = 0;
    record.expiresAt = 0;
    delete record.replayDeadlineAt;
    if (!record.active) records.delete(fingerprint);
  }

  function allow(fingerprint, replayDeadlineAt) {
    const current = now();
    prune(current);
    const record = records.get(fingerprint);
    if (record) {
      record.expiresAt = current + windowMs;
      if (record.count >= maxRetries) return false;
      record.count++;
      if (replayDeadlineAt !== undefined && record.replayDeadlineAt === undefined) {
        record.replayDeadlineAt = replayDeadlineAt;
      }
      return true;
    }
    if (records.size >= maxKeys) return false;
    records.set(fingerprint, {
      count: 1,
      expiresAt: current + windowMs,
      active: 0,
      ...(replayDeadlineAt !== undefined ? { replayDeadlineAt } : {}),
    });
    return true;
  }

  return {
    attach,
    release,
    clear,
    allow,
    get size() { return records.size; },
  };
}

module.exports = { createHostStreamRetryLedger, MAX_HOST_STREAM_RETRIES, HOST_RETRY_WINDOW_MS };
