'use strict';

// Stabilizes cacheable system/tool prefixes without retaining conversation contents.
// A connection catalogue seeds new API sessions; live sessions only learn their own tools.
// Instruction and availability changes stay pinned to verified history checkpoints.
const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { prepareInstructions } = require('./prompt-history.cjs');

const TOOL_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const TOOL_SEEN_WRITE_INTERVAL = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 500;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function sameDeclaration(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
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

  sessionToolsFor(connectionId, session, offered, now = Date.now(), isolateTools = false) {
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
        else if (!sameDeclaration(session.sessionTools[index], declaration)) {
          session.sessionTools[index] = structuredClone(declaration);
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
    describeUnavailable = false, keepToolsWhenEmpty = true, sessionOnly = false, sessionId = request.sessionId,
    normalizeToolJson = sessionOnly, isolateTools = sessionOnly,
  } = {}) {
    const offered = (request.tools || []).flatMap(group => group.functionDeclarations || []);
    if ((request.tools || []).some(group => !Array.isArray(group.functionDeclarations))) return { request };
    const planTools = offered.some(tool => tool.name === 'enter_plan_mode' || tool.name === 'exit_plan_mode');
    if (sessionOnly && !sessionId) return { request };
    const calling = request.toolConfig?.functionCallingConfig;
    let allowedTools = offered.map(tool => tool.name);
    let toolConfig = request.toolConfig;
    if (describeUnavailable && calling?.allowedFunctionNames?.length) {
      allowedTools = allowedTools.filter(name => calling.allowedFunctionNames.includes(name));
      if (!allowedTools.length) return { request };
      // Lab enforces this intersection locally. Forwarding the list as well would filter
      // Chat's definitions a second time or send an unsupported allowed_tools to a gateway.
      const { allowedFunctionNames, ...rest } = calling;
      toolConfig = { ...toolConfig, functionCallingConfig: rest };
    }
    if (describeUnavailable && calling?.mode === 'NONE') allowedTools = [];
    // Host session IDs may be shared by plan workflows, tool conversations and
    // tool-less auxiliary generations. Neither instructions nor tool snapshots cross lanes.
    const lane = planTools ? 'plan' : offered.length ? 'tools' : 'plain';
    const session = this.sessionFor(connectionId, sessionId, lane);
    // A tool-less request never acquires declarations from the connection catalogue.
    // keepToolsWhenEmpty only preserves the explicit empty allowed-tools constraint.
    const tools = offered.length
      ? this.sessionToolsFor(connectionId, session, offered, Date.now(), isolateTools) : [];
    const allowed = new Set(allowedTools);
    const unavailable = describeUnavailable ? tools.map(tool => tool.name).filter(name => !allowed.has(name)) : [];
    const stable = prepareInstructions(session, request, { planTools, unavailable, normalizeToolJson });
    if (session) {
      session.updatedAt = Date.now();
      this.sessionsChanged = true;
    }
    return {
      request: {
        ...request, systemInstruction: stable.systemInstruction, toolConfig,
        tools: tools.length ? [{ functionDeclarations: structuredClone(tools) }] : undefined,
      },
      allowedTools: offered.length || keepToolsWhenEmpty ? allowedTools : undefined,
      historyUpdates: stable.historyUpdates,
      offered: describeUnavailable && (planTools || unavailable.length) ? allowed : undefined,
      preserveTools: Boolean(tools.length),
    };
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
