'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hasErrorDetails, redactErrorText } = require('./error-report.cjs');
const { stepMetadata, errorDetails, trajectoryParents } = require('./cli-error-proto.cjs');

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 500;
const CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function nativeId(value) {
  return typeof value === 'string' && CONVERSATION_ID.test(value) ? value.toLowerCase() : undefined;
}

function listConversations(directory) {
  const files = new Map();
  if (!fs.statSync(directory, { throwIfNoEntry: false })) return files;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
    const id = nativeId(entry.name.slice(0, -3));
    if (id) files.set(id, path.join(directory, entry.name));
  }
  return files;
}

function sqliteClass() {
  try {
    return require('node:sqlite').DatabaseSync;
  } catch (error) {
    if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
    throw new Error('CLI 错误导出需要 Node.js 22.13 或更新版本。请升级 Node.js 后重试。', { cause: error });
  }
}

function readDatabase(DatabaseSync, file, read) {
  if (!fs.statSync(file, { throwIfNoEntry: false })) return undefined;
  let database;
  try {
    database = new DatabaseSync(file, { readOnly: true });
    database.exec('PRAGMA busy_timeout = 1000');
    return read(database);
  } catch (error) {
    // The native CLI can delete a conversation while an export is in progress.
    if (!database && !fs.statSync(file, { throwIfNoEntry: false })) return undefined;
    throw error;
  } finally {
    database?.close();
  }
}

function readFailure(file, error) {
  return `无法读取 CLI 会话数据（${path.basename(file)}）：${error.message}`;
}

function readSummaries(DatabaseSync, profile) {
  const file = path.join(profile, 'conversation_summaries.db');
  try {
    return readDatabase(DatabaseSync, file, database => {
      const rows = database.prepare(
        'SELECT conversation_id, parent_conversation_id, last_modified_time FROM conversation_summaries',
      ).all();
      return new Map(rows.map(row => [
        nativeId(row.conversation_id),
        { parent: nativeId(row.parent_conversation_id), time: Date.parse(row.last_modified_time) },
      ]));
    }) ?? new Map();
  } catch (error) {
    throw new Error(readFailure(file, error), { cause: error });
  }
}

function indexedRoot(id, summaries) {
  const visited = new Set();
  while (summaries.has(id)) {
    const parent = summaries.get(id).parent;
    if (!parent) return { id, complete: true };
    if (visited.has(id)) throw new Error('CLI 主子会话关系无效。');
    visited.add(id);
    id = parent;
  }
  return { id, complete: false };
}

function nativeRelations(database, id, summaries) {
  const row = database.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
  const { parent, root } = trajectoryParents(row?.data);
  const parentId = nativeId(parent) ?? summaries.get(id)?.parent;
  return {
    parentConversationId: parentId,
    rootConversationId: nativeId(root) ?? indexedRoot(parentId ?? id, summaries).id,
  };
}

function scopedRoot(scope, summaries, files, readConversation) {
  const root = indexedRoot(scope, summaries);
  const file = files.get(scope);
  if (root.complete || !file) return root.id;
  const relations = readConversation(scope, file, database => nativeRelations(database, scope, summaries));
  return relations?.rootConversationId ?? root.id;
}

function changedRecently(file, cutoff) {
  return [file, file + '-wal'].some(filename =>
    (fs.statSync(filename, { throwIfNoEntry: false })?.mtimeMs ?? 0) > cutoff);
}

function redactDetails(details) {
  if (!details) return undefined;
  const { userErrorMessage, shortError, fullError, ...identity } = details;
  return {
    ...identity,
    userErrorMessage: redactErrorText(userErrorMessage),
    shortError: redactErrorText(shortError),
    fullError: redactErrorText(fullError),
  };
}

function* conversationErrors(database, id, summaries, scope, cutoff) {
  const rows = database.prepare(`
    SELECT idx, metadata, error_details,
      CASE WHEN length(error_details) > 0 THEN NULL ELSE step_payload END AS step_payload
    FROM steps
    WHERE step_type = 17 OR length(error_details) > 0
  `);
  let identity;
  for (const row of rows.iterate()) {
    const { time, model, trajectoryId } = stepMetadata(row.metadata);
    const occurred = time ?? summaries.get(id)?.time;
    if (occurred <= cutoff) continue;
    const details = redactDetails(errorDetails(row));
    if (!details || !hasErrorDetails(details)) continue;
    if (!Number.isFinite(occurred)) throw new Error('CLI 会话错误步骤缺少有效时间。');

    identity ??= nativeRelations(database, id, summaries);
    if (scope && identity.rootConversationId !== scope) return;
    const trajectory = nativeId(trajectoryId) ?? nativeId(database.prepare(
      'SELECT trajectory_id FROM trajectory_meta WHERE cascade_id = ?',
    ).get(id)?.trajectory_id);
    yield {
      ...details,
      ...identity,
      conversationId: id,
      trajectoryId: trajectory,
      stepIndex: row.idx,
      occurredAt: new Date(occurred).toISOString(),
      ...(time === undefined && { timeSource: 'summary' }),
      model: redactErrorText(model).split('\n', 1)[0].slice(0, 160),
    };
  }
}

function keepNewest(records) {
  records.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt));
  if (records.length > MAX_RECORDS) records.length = MAX_RECORDS;
}

function readCliErrors(stateDir, scope) {
  const profile = path.join(stateDir, 'gemini', 'agy-lab-cli');
  const files = listConversations(path.join(profile, 'conversations'));
  if (!files.size) return { records: [], warnings: [] };
  const DatabaseSync = sqliteClass();
  const summaries = readSummaries(DatabaseSync, profile);
  const cutoff = Date.now() - RETENTION_MS;
  const records = [];
  const warnings = new Map();

  function readConversation(id, file, read, recentOnly = false) {
    if (warnings.has(file)) return undefined;
    try {
      if (recentOnly && summaries.get(id)?.time <= cutoff && !changedRecently(file, cutoff)) {
        return undefined;
      }
      return readDatabase(DatabaseSync, file, read);
    } catch (error) {
      warnings.set(file, readFailure(file, error));
      return undefined;
    }
  }

  const selectedGroup = scope && scopedRoot(scope.toLowerCase(), summaries, files, readConversation);

  for (const [id, file] of files) {
    const indexed = indexedRoot(id, summaries);
    if (selectedGroup && indexed.complete && indexed.id !== selectedGroup) continue;
    readConversation(id, file, database => {
      for (const record of conversationErrors(database, id, summaries, selectedGroup, cutoff)) {
        records.push(record);
        if (records.length >= MAX_RECORDS * 2) keepNewest(records);
      }
    }, true);
  }

  keepNewest(records);
  return { records, warnings: [...warnings.values()] };
}

module.exports = { readCliErrors };
