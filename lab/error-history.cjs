'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hasErrorDetails, redactErrorText } = require('./error-report.cjs');

const HOUR = 60 * 60 * 1000;
const RETENTION = 7 * 24 * HOUR;
const MAX_RECORDS = 500;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MESSAGE_LIMITS = { userErrorMessage: 768, shortError: 768, fullError: 3000 };
const TRUNCATED = '\n[内容已截断]';

function safeId(value) {
  return typeof value === 'string' && ID.test(value) && redactErrorText(value) === value ? value : undefined;
}

function isoTime(value) {
  if (!(value instanceof Date) && !(typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value))) return undefined;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) ? time.toISOString() : undefined;
}

function normalize(snapshot, observedAt) {
  const conversationId = safeId(snapshot?.conversationId);
  if (!conversationId) return null;
  const { stepIndex, errorCode } = snapshot;
  const occurredAt = isoTime(snapshot.occurredAt);
  const record = {
    conversationId,
    parentConversationId: safeId(snapshot.parentConversationId),
    rootConversationId: safeId(snapshot.rootConversationId),
    trajectoryId: safeId(snapshot.trajectoryId),
    errorId: safeId(snapshot.errorId),
    stepIndex: Number.isSafeInteger(stepIndex) && stepIndex >= 0 ? stepIndex : undefined,
    occurredAt,
    timeSource: occurredAt && snapshot.timeSource === 'summary' ? 'summary' : undefined,
    observedAt,
    model: redactErrorText(snapshot.model).split('\n', 1)[0].slice(0, 160) || undefined,
    errorCode: Number.isSafeInteger(errorCode) ? errorCode : safeId(errorCode),
  };
  for (const [field, limit] of Object.entries(MESSAGE_LIMITS)) {
    const message = redactErrorText(snapshot[field]);
    if (message) record[field] = message.length <= limit ? message : message.slice(0, limit - TRUNCATED.length) + TRUNCATED;
  }
  return hasErrorDetails(record) ? record : null;
}

function effectiveTime(record) {
  const observed = Date.parse(record.observedAt);
  return record.occurredAt ? Math.min(observed, Date.parse(record.occurredAt)) : observed;
}

function retained(entries, now) {
  return entries.filter(record => effectiveTime(record) > now - RETENTION)
    .sort((left, right) => effectiveTime(right) - effectiveTime(left))
    .slice(0, MAX_RECORDS);
}

function sameError(left, right) {
  if (left.conversationId !== right.conversationId) return false;
  if (left.errorId && right.errorId) return left.errorId === right.errorId;
  // Some native error updates carry only the step at first. The step can only be matched
  // within its trajectory, and a later occurrence at the same step can be a separate failure.
  const sameStep = left.trajectoryId && left.trajectoryId === right.trajectoryId &&
    left.stepIndex !== undefined && left.stepIndex === right.stepIndex;
  const distinctTimes = left.occurredAt && right.occurredAt && left.occurredAt !== right.occurredAt &&
    !left.timeSource && !right.timeSource;
  return Boolean(sameStep && !distinctTimes);
}

function addDetails(existing, incoming) {
  const merged = { ...existing };
  for (const [field, value] of Object.entries(incoming)) {
    if (field !== 'occurredAt' && field !== 'timeSource' && merged[field] === undefined) merged[field] = value;
  }
  if (incoming.occurredAt && (!existing.occurredAt || (existing.timeSource === 'summary' && !incoming.timeSource))) {
    merged.occurredAt = incoming.occurredAt;
    merged.timeSource = incoming.timeSource;
  }
  for (const field of Object.keys(MESSAGE_LIMITS)) {
    const message = incoming[field];
    const previous = existing[field];
    if (hasErrorDetails({ [field]: message }) &&
        (!hasErrorDetails({ [field]: previous }) || message.length > previous.length)) {
      merged[field] = message;
    }
  }
  return merged;
}

function readHistory(file) {
  let contents;
  try {
    contents = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  try {
    const rows = JSON.parse(contents);
    if (Array.isArray(rows)) {
      const entries = rows.map(row => {
        const observedAt = isoTime(row?.observedAt);
        return observedAt ? normalize(row, observedAt) : null;
      });
      if (entries.every(Boolean)) return entries;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new Error('无法读取本机错误记录：文件格式无效。');
}

function createErrorHistory(directory) {
  const file = path.join(directory, 'model-errors.json');
  const pending = file + '.tmp';
  fs.rmSync(pending, { force: true });
  let entries = readHistory(file);

  function save(next) {
    if (next.length === entries.length && next.every((entry, index) => entry === entries[index])) return false;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    // Lab's single-instance main process owns the file and its staging path.
    try {
      fs.writeFileSync(pending, JSON.stringify(next) + '\n', { mode: 0o600 });
      fs.renameSync(pending, file);
    } finally {
      fs.rmSync(pending, { force: true });
    }
    entries = next;
    return true;
  }

  const prune = () => save(retained(entries, Date.now()));
  prune();
  const timer = setInterval(() => {
    try {
      prune();
    } catch (error) {
      console.error('[agy-lab] 无法清理本机错误记录：', error.code ?? error.name);
    }
  }, HOUR);
  timer.unref();

  function record(snapshot) {
    const now = Date.now();
    const incoming = normalize(snapshot, new Date(now).toISOString());
    if (!incoming || effectiveTime(incoming) <= now - RETENTION) return false;
    const index = entries.findIndex(entry => sameError(entry, incoming));
    if (index < 0) return save(retained([incoming, ...entries], now));
    const existing = entries[index];
    const merged = addDetails(existing, incoming);
    if (Object.keys(merged).every(field => merged[field] === existing[field])) return false;
    const updated = entries.slice();
    updated[index] = merged;
    return save(retained(updated, now));
  }

  return {
    record,
    list() {
      prune();
      return entries.map(entry => ({ ...entry }));
    },
    close: () => clearInterval(timer),
  };
}

module.exports = { createErrorHistory };
