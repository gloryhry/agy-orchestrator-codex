'use strict';

// Stabilizes cacheable system/tool prefixes without retaining conversation contents.
// A connection catalogue seeds new API sessions; live sessions only learn their own tools.
// Instruction and availability changes stay pinned to verified history checkpoints.
const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { SEARCH_TOOL } = require('./native-web-search.cjs');
const { contentHashes, commonPrefixLength, prepareInstructions } = require('./prompt-history.cjs');

const TOOL_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const TOOL_SEEN_WRITE_INTERVAL = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 500;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function sameToolSchema(left, right) {
  return isDeepStrictEqual(left.parameters, right.parameters)
    && isDeepStrictEqual(left.parametersJsonSchema, right.parametersJsonSchema);
}

function updateTools(catalog, declarations, now, persistSeen = false) {
  let changed = false;
  for (const declaration of declarations) {
    const entry = catalog.find(item => item.declaration.name === declaration.name);
    if (!entry) {
      catalog.push({ declaration, seenAt: now });
      changed = true;
      continue;
    }
    // Shared catalogues are reloaded on each call. Renew active tools before another
    // terminal expires them, even if their definition has not changed.
    if (persistSeen && now - entry.seenAt >= TOOL_SEEN_WRITE_INTERVAL) changed = true;
    if (!isDeepStrictEqual(entry.declaration, declaration)) {
      entry.declaration = declaration;
      changed = true;
    }
    entry.seenAt = now;
  }
  const entries = catalog.filter(item => now - item.seenAt <= TOOL_TTL_MS);
  return { entries, changed: changed || entries.length !== catalog.length };
}

function sessionKey(key) {
  let parts;
  try { parts = JSON.parse(key); } catch { return; }
  if (!Array.isArray(parts) || parts.length !== 3 || !parts[1]) return;
  // Only the old plan lane has an unambiguous successor. A false/missing lane mixed
  // tool conversations with auxiliary calls; cold-start it rather than copying it to both.
  if (parts[2] === true) parts[2] = 'plan';
  if (!['plan', 'tools', 'plain'].includes(parts[2])) return;
  return JSON.stringify(parts);
}

function allowsCheckpointTools(warmTools, callableTools) {
  if (!warmTools?.length) return false;
  if (!callableTools.length) return true;
  const byName = new Map(warmTools.map(tool => [tool.name, tool]));
  return callableTools.every(tool => {
    const warm = byName.get(tool.name);
    return warm && sameToolSchema(warm, tool);
  });
}

function withoutToolNameFilter(toolConfig, mode) {
  const { allowedFunctionNames, ...calling } = toolConfig?.functionCallingConfig || {};
  return { ...toolConfig, functionCallingConfig: { ...calling, mode } };
}

class PromptStability {
  constructor(file, withLock, { sessionsFile } = {}) {
    this.file = file;
    this.withLock = withLock;
    this.sessionsFile = sessionsFile;
    this.catalogs = this.readCatalogs();
    this.sessions = this.readSessions();
  }

  readCatalogs() {
    return this.file && fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
  }

  readSessions(now = Date.now()) {
    if (!this.sessionsFile || !fs.existsSync(this.sessionsFile)) return new Map();
    const entries = JSON.parse(fs.readFileSync(this.sessionsFile, 'utf8'));
    const sessions = new Map();
    for (const [oldKey, session] of entries) {
      const key = sessionKey(oldKey);
      if (!key || !session || now - (session.updatedAt || 0) > SESSION_TTL_MS) continue;
      // Prefer an explicitly named lane if both it and a legacy alias were persisted.
      if (key !== oldKey && sessions.has(key)) continue;
      sessions.delete(key);
      sessions.set(key, session);
    }
    return new Map([...sessions].slice(-MAX_SESSIONS));
  }

  // Returns the connection seed catalogue, in first-seen order.
  stableTools(connectionId, declarations, now = Date.now()) {
    const { entries, changed } = updateTools(this.catalogs[connectionId] || [], declarations, now, this.withLock);
    this.catalogs[connectionId] = entries;
    if (changed) this.save();
    return entries.map(item => item.declaration);
  }

  sessionToolsFor(connectionId, session, offered, now = Date.now(), isolateTools = false, freezeDescription = false) {
    // Auxiliary requests keep their own instructions, without inheriting the catalogue.
    if (!offered.length) return [];
    // Subscription tool schemas belong to this conversation, never to the connection seed.
    const seed = isolateTools ? offered : this.stableTools(connectionId, offered, now);
    if (!session) return seed;
    if (!Array.isArray(session.sessionTools) || Boolean(session.toolsIsolated) !== isolateTools) {
      session.sessionTools = structuredClone(seed);
      session.toolsIsolated = isolateTools;
    } else {
      for (const declaration of offered) {
        const index = session.sessionTools.findIndex(tool => tool.name === declaration.name);
        if (index < 0) session.sessionTools.push(structuredClone(declaration));
        else {
          const previous = session.sessionTools[index];
          if (freezeDescription && sameToolSchema(previous, declaration)) continue;
          if (!isDeepStrictEqual(previous, declaration)) session.sessionTools[index] = structuredClone(declaration);
        }
      }
    }
    return session.sessionTools;
  }

  // CLI processes share one lock for both catalogues and prompt-session metadata,
  // including session-only subscription state that never writes a tool catalogue.
  apply(connectionId, request, options = {}) {
    const apply = () => {
      this.sessionsChanged = false;
      const result = this.applyRequest(connectionId, request, options);
      if (this.sessionsChanged) this.saveSessions();
      return result;
    };
    if (!this.withLock) return apply();
    return this.withLock(this.file, () => {
      this.catalogs = this.readCatalogs();
      if (this.sessionsFile) this.sessions = this.readSessions();
      return apply();
    });
  }

  applyRequest(connectionId, request, {
    describeUnavailable = false, keepToolsWhenEmpty = true, sessionOnly = false, sessionId = request.sessionId, requestType,
    ignorePlainThoughts = sessionOnly, normalizeToolJson = true, isolateTools = Boolean(sessionId),
  } = {}) {
    const offered = (request.tools || []).flatMap(group => group.functionDeclarations || []);
    if ((request.tools || []).some(group => !Array.isArray(group.functionDeclarations))) return { request };
    // Let the wire adapter reject this batch without caching it for subsequent turns.
    if (offered.some(tool => !tool?.name)) return { request };
    const calling = request.toolConfig?.functionCallingConfig;
    const mode = calling?.mode;
    const requested = new Set(calling?.allowedFunctionNames);
    const callableTools = mode === 'NONE' ? [] : offered.filter(tool => !requested.size || requested.has(tool.name));
    const plain = mode === 'NONE' ? {
      request: { ...request, toolConfig: withoutToolNameFilter(request.toolConfig, mode) },
      allowedTools: [],
      ...(describeUnavailable && { offered: new Set() }),
    } : { request };
    if (mode !== 'NONE' && requested.size && !callableTools.length) return plain;

    const allowed = new Set(callableTools.map(tool => tool.name));
    // Lab screens unoffered calls locally for gateways without server-enforced tool allowlists.
    let toolConfig = describeUnavailable && requested.size
      ? withoutToolNameFilter(request.toolConfig, mode) : plain.request.toolConfig;
    const fallback = () => describeUnavailable && requested.size && mode !== 'NONE'
      ? {
          request: { ...request, tools: [{ functionDeclarations: callableTools }], toolConfig },
          allowedTools: [...allowed], offered: allowed,
        }
      : plain;
    if (!sessionId) return fallback();

    const planTools = offered.some(tool => tool.name === 'enter_plan_mode' || tool.name === 'exit_plan_mode');
    // Isolate plan workflows, regular tool conversations, and tool-less auxiliary calls
    // even when they share a host session ID.
    const isCheckpoint = requestType === 'checkpoint';
    const lane = planTools ? 'plan' : offered.length ? 'tools' : 'plain';
    let session, hashes;
    if (isCheckpoint) {
      if (!offered.length && mode && mode !== 'AUTO' && mode !== 'NONE') return plain;
      const prepared = this.checkpointHistoryFor(connectionId, sessionId, lane, request.contents, {
        subscription: sessionOnly, normalizeToolJson, ignorePlainThoughts, isolateTools, callableTools,
      });
      if (!prepared) return fallback();
      ({ session, hashes } = prepared);
      if (!offered.length) toolConfig = withoutToolNameFilter(toolConfig, 'NONE');
    } else {
      session = this.sessionFor(connectionId, sessionId, lane);
      // Persisted catalog-backed lanes can contain definitions from a different project.
      // A move to session-only tools must also retire notes and checksums derived from that catalog.
      if (isolateTools && session?.toolsIsolated === false) {
        delete session.sessionTools;
        delete session.history;
        delete session.lastHashes;
      }
    }

    let tools, unavailable;
    const stable = prepareInstructions(session, request, {
      planTools, subscription: sessionOnly, normalizeToolJson, ignorePlainThoughts, isCheckpoint, hashes,
      unavailableFor: freezeDescription => {
        tools = isCheckpoint ? session.sessionTools
          : this.sessionToolsFor(connectionId, session, offered, Date.now(), isolateTools, freezeDescription);
        unavailable = describeUnavailable ? tools.map(tool => tool.name).filter(name => !allowed.has(name)) : [];
        // A cached tool table must not advertise a different client's search.
        // Keep the unavailable list above so stale calls are still screened.
        if (!allowed.has(SEARCH_TOOL)) tools = tools.filter(tool => tool.name !== SEARCH_TOOL);
        return unavailable;
      },
    });
    if (session && !isCheckpoint) {
      session.updatedAt = Date.now();
      this.sessionsChanged = true;
    }
    return {
      request: {
        ...request, systemInstruction: stable.systemInstruction, toolConfig,
        tools: tools.length ? [{ functionDeclarations: structuredClone(tools) }] : undefined,
      },
      allowedTools: offered.length || keepToolsWhenEmpty || isCheckpoint ? [...allowed] : undefined,
      historyUpdates: stable.historyUpdates,
      offered: describeUnavailable && (planTools || unavailable.length) ? allowed : undefined,
      preserveTools: Boolean(tools.length),
      diagnostics: stable.diagnostics,
    };
  }

  checkpointHistoryFor(connectionId, sessionId, preferredLane, contents = [], {
    subscription, normalizeToolJson, ignorePlainThoughts, isolateTools, callableTools,
  }) {
    if (!sessionId) return;
    // Tool-less auxiliary calls (including title generation) use a separate history.
    const lanes = new Map(['plan', 'tools'].map(lane => [JSON.stringify([connectionId, sessionId, lane]), lane]));
    let best, hashes, bestLane, bestPrefix = -1;
    for (const [key, session] of this.sessions) {
      const lane = lanes.get(key);
      if (!lane || !session.history?.initial || !Array.isArray(session.lastHashes) ||
          Date.now() - (session.updatedAt || 0) > SESSION_TTL_MS || Boolean(session.toolsIsolated) !== isolateTools ||
          !allowsCheckpointTools(session.sessionTools, callableTools)) continue;
      hashes ??= contentHashes(contents, subscription, normalizeToolJson, ignorePlainThoughts);
      const prefix = commonPrefixLength(session.lastHashes, hashes);
      if (prefix < bestPrefix || (prefix === bestPrefix && bestLane === preferredLane && lane !== preferredLane)) continue;
      best = session;
      bestLane = lane;
      bestPrefix = prefix;
    }
    if (best) return { session: best, hashes };
  }

  sessionFor(connectionId, sessionId, lane) {
    if (!sessionId) return;
    const key = JSON.stringify([connectionId, sessionId, lane]);
    const previous = this.sessions.get(key);
    const session = previous && Date.now() - (previous.updatedAt || 0) <= SESSION_TTL_MS ? previous : {};
    this.sessions.delete(key);
    this.sessions.set(key, session);
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
    return session;
  }

  saveSessions() {
    if (!this.sessionsFile) return;
    const now = Date.now();
    for (const [key, session] of this.sessions) {
      if (now - (session.updatedAt || 0) > SESSION_TTL_MS) this.sessions.delete(key);
    }
    while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
    const temporary = `${this.sessionsFile}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify([...this.sessions]) + '\n', { mode: 0o600 });
      fs.renameSync(temporary, this.sessionsFile);
    } catch (error) {
      console.error('无法保存外部模型提示状态：', error.message);
    }
  }

  save() {
    if (!this.file) return;
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(this.catalogs) + '\n', { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } catch (error) {
      console.error('无法保存外部模型工具目录：', error.message);
    }
  }
}

module.exports = { PromptStability };
