'use strict';

// Stabilizes cacheable system/tool prefixes without retaining conversation contents.
// A connection catalogue seeds new sessions; live sessions only learn their own tools.
// Plan-mode switches stay pinned at the turn they happened; outside plan mode, small
// instruction edits apply after the history with cost-aware adoption.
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
    return new Map(entries.filter(([, session]) => now - (session?.updatedAt || 0) <= SESSION_TTL_MS).slice(-MAX_SESSIONS));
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

  // CLI processes share one lock for both catalogues and prompt-session metadata.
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
    describeUnavailable = false, keepToolsWhenEmpty = true, planOnly = false, sessionId = request.sessionId,
    normalizeToolJson = planOnly, isolateTools = planOnly,
  } = {}) {
    const offered = (request.tools || []).flatMap(group => group.functionDeclarations || []);
    if ((request.tools || []).some(group => !Array.isArray(group.functionDeclarations))) return { request };
    const planTools = offered.some(tool => tool.name === 'enter_plan_mode' || tool.name === 'exit_plan_mode');
    if (planOnly && !(sessionId && planTools)) return { request };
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
    // Auxiliary generations can share an executor's session ID and omit both mode tools.
    const session = this.sessionFor(connectionId, sessionId, planTools);
    const useTools = offered.length > 0 || keepToolsWhenEmpty;
    const tools = useTools ? this.sessionToolsFor(connectionId, session, offered, Date.now(), isolateTools) : [];
    const allowed = new Set(allowedTools);
    const unavailable = describeUnavailable && useTools && tools.length
      ? tools.map(tool => tool.name).filter(name => !allowed.has(name)) : [];
    const stable = prepareInstructions(session, request, {
      planTools, unavailable, normalizeToolJson,
      retainToolNote: describeUnavailable && !useTools,
    });
    if (session) {
      session.updatedAt = Date.now();
      this.sessionsChanged = true;
    }
    return {
      request: {
        ...request, systemInstruction: stable.systemInstruction, toolConfig,
        tools: tools.length ? [{ functionDeclarations: structuredClone(tools) }] : undefined,
      },
      allowedTools: useTools ? allowedTools : undefined,
      systemUpdate: stable.update,
      historyUpdates: stable.historyUpdates,
      offered: describeUnavailable && useTools && (planTools || unavailable.length) ? allowed : undefined,
      preserveTools: Boolean(useTools && tools.length),
    };
  }

  sessionFor(connectionId, sessionId, planTools = false) {
    if (!sessionId) return;
    const key = JSON.stringify([connectionId, sessionId, planTools]);
    const session = this.sessions.get(key) || {};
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
