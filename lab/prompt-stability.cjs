'use strict';

// Stabilizes cacheable system/tool prefixes without retaining conversation contents.
// A connection catalogue seeds new sessions; live sessions only learn their own tools.
// Small instruction changes apply immediately after the history. Short histories adopt
// repeated changes quickly; long histories defer rebuilding their opening prefix.
const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');

const TOOL_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const TOOL_SEEN_WRITE_INTERVAL = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 500;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SHORT_HISTORY_CHARS = 24000;
const MAX_ADOPTION_STEPS = 20;
// A change larger than this share of the paragraphs is treated as a new prompt, not an update.
const MAX_CHANGED_SHARE = 0.5;

function paragraphs(systemInstruction) {
  const text = (systemInstruction?.parts || []).map(part => part.text || '').join('\n\n');
  return text.split(/\n\s*\n/).filter(paragraph => paragraph.trim());
}

function sameDeclaration(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function updateText(removed, added) {
  const sections = ['System instructions update from the host application. It takes precedence over ' +
    'the system instructions at the start of this conversation.'];
  if (removed.length) sections.push('These paragraphs of the system instructions no longer apply:', ...removed);
  if (added.length) sections.push(removed.length ? 'They are replaced by:' : 'Additional system instructions:', ...added);
  return sections.join('\n\n');
}

// Count actual paragraph changes, not the unchanged span between two separate edits.
// Bound the LCS work for unusually large prompts and conservatively replace that span.
function systemDifference(base, current) {
  let start = 0;
  while (start < base.length && start < current.length && base[start] === current[start]) start++;
  let end = 0;
  while (end < base.length - start && end < current.length - start &&
         base[base.length - 1 - end] === current[current.length - 1 - end]) end++;
  const left = base.slice(start, base.length - end);
  const right = current.slice(start, current.length - end);
  let removed = [], added = [];
  if (left.length * right.length > 250000) {
    removed = left;
    added = right;
  } else {
    const lengths = Array.from({ length: left.length + 1 }, () => new Uint32Array(right.length + 1));
    for (let i = left.length - 1; i >= 0; i--) {
      for (let j = right.length - 1; j >= 0; j--) {
        lengths[i][j] = left[i] === right[j] ? lengths[i + 1][j + 1] + 1
          : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < left.length || j < right.length) {
      if (i < left.length && j < right.length && left[i] === right[j]) {
        i++;
        j++;
      } else if (i < left.length && (j === right.length || lengths[i + 1][j] >= lengths[i][j + 1])) {
        removed.push(left[i++]);
      } else {
        added.push(right[j++]);
      }
    }
  }
  if (removed.length + added.length > MAX_CHANGED_SHARE * base.length) return undefined;
  return { removed, added };
}

function historyCharsOf(contents) {
  let length = 0;
  for (const content of contents || []) {
    for (const part of content.parts || []) {
      if (typeof part.text === 'string') length += part.text.length;
      if (part.functionCall) length += JSON.stringify(part.functionCall).length;
      if (part.functionResponse) length += JSON.stringify(part.functionResponse).length;
    }
  }
  return length;
}

// Character counts are a heuristic, not a tokenizer or a provider billing estimate.
function adoptionThreshold(historyChars, updateChars) {
  if (historyChars <= SHORT_HISTORY_CHARS) return 2;
  return Math.max(2, Math.min(MAX_ADOPTION_STEPS, Math.ceil(historyChars / Math.max(updateChars * 4, 2000))));
}

function withToolNote(systemInstruction, note) {
  if (!note) return systemInstruction;
  return { ...systemInstruction, parts: [...(systemInstruction?.parts || []), { text: '\n\n' + note }] };
}

function stableSystem(session, systemInstruction, historyChars) {
  if (!session) return { systemInstruction, isNew: true, adopted: false };
  const current = paragraphs(systemInstruction);
  if (!session.base) {
    session.base = { systemInstruction, paragraphs: current };
    session.pending = undefined;
    session.pendingCount = 0;
    return { systemInstruction, isNew: true, adopted: false };
  }
  const difference = systemDifference(session.base.paragraphs, current);
  if (difference) {
    const { removed, added } = difference;
    if (!removed.length && !added.length) {
      session.pending = undefined;
      session.pendingCount = 0;
      return { systemInstruction: session.base.systemInstruction, isNew: false, adopted: false };
    }
    const update = updateText(removed, added);
    if (isDeepStrictEqual(current, session.pending)) session.pendingCount = (session.pendingCount || 0) + 1;
    else {
      session.pending = current;
      session.pendingCount = 1;
    }
    if (session.pendingCount < adoptionThreshold(historyChars, update.length)) {
      return { systemInstruction: session.base.systemInstruction, update, isNew: false, adopted: false };
    }
  }
  session.base = { systemInstruction, paragraphs: current };
  session.pending = undefined;
  session.pendingCount = 0;
  return { systemInstruction, isNew: false, adopted: true };
}

// Option A for subscriptions/compatible APIs: text restrictions plus local call screening.
// Initial restrictions belong to the baseline immediately, never moving on the second turn.
function describeToolAvailability(session, stable, unavailable, historyChars) {
  const note = unavailable.length
    ? `These tools are not available at this step; do not call them: ${unavailable.join(', ')}.` : undefined;
  if (!session) {
    stable.systemInstruction = withToolNote(stable.systemInstruction, note);
    return;
  }
  if (stable.isNew || stable.adopted || note === session.baseToolNote ||
      (!note && historyChars <= SHORT_HISTORY_CHARS)) {
    session.baseToolNote = note;
    session.pendingToolNote = undefined;
    session.pendingToolNoteCount = 0;
    stable.systemInstruction = withToolNote(stable.systemInstruction, note);
    return;
  }
  if (session.pendingToolNote === note) session.pendingToolNoteCount = (session.pendingToolNoteCount || 0) + 1;
  else {
    session.pendingToolNote = note;
    session.pendingToolNoteCount = 1;
  }
  const deltaText = session.baseToolNote
    ? note ? `Tool availability changed (this overrides earlier tool-availability notes). ${note}`
      : 'All previously restricted tools are now available again.'
    : note;
  if (session.pendingToolNoteCount >= adoptionThreshold(historyChars, deltaText.length)) {
    session.baseToolNote = note;
    session.pendingToolNote = undefined;
    session.pendingToolNoteCount = 0;
    stable.systemInstruction = withToolNote(stable.systemInstruction, note);
    return;
  }
  stable.systemInstruction = withToolNote(stable.systemInstruction, session.baseToolNote);
  stable.update = stable.update ? `${stable.update}\n\n${deltaText}` : `Note from the host application. ${deltaText}`;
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
    const catalog = (this.catalogs[connectionId] ||= []);
    let changed = false;
    for (const declaration of declarations) {
      const entry = catalog.find(item => item.declaration.name === declaration.name);
      if (!entry) {
        catalog.push({ declaration, seenAt: now });
        changed = true;
      } else {
        // Renew active shared tools at least daily so another terminal won't expire them.
        if (this.withLock && now - entry.seenAt >= TOOL_SEEN_WRITE_INTERVAL) changed = true;
        if (!sameDeclaration(entry.declaration, declaration)) {
          entry.declaration = declaration;
          changed = true;
        }
        entry.seenAt = now;
      }
    }
    const kept = catalog.filter(item => now - item.seenAt <= TOOL_TTL_MS);
    if (kept.length !== catalog.length) changed = true;
    this.catalogs[connectionId] = kept;
    if (changed) this.save();
    return kept.map(item => item.declaration);
  }

  sessionToolsFor(connectionId, session, offered, now = Date.now()) {
    const seed = this.stableTools(connectionId, offered, now);
    if (!session) return seed;
    if (!Array.isArray(session.sessionTools)) session.sessionTools = structuredClone(seed);
    else {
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
    describeUnavailable = false, keepToolsWhenEmpty = true, sessionId = request.sessionId,
  } = {}) {
    if ((request.tools || []).some(group => !Array.isArray(group.functionDeclarations))) return { request };
    const offered = (request.tools || []).flatMap(group => group.functionDeclarations || []);
    let allowedTools = offered.map(declaration => declaration.name);
    const callingAllowed = request.toolConfig?.functionCallingConfig?.allowedFunctionNames;
    if (callingAllowed?.length) allowedTools = allowedTools.filter(name => callingAllowed.includes(name));
    const session = this.sessionFor(connectionId, sessionId);
    const useTools = offered.length > 0 || keepToolsWhenEmpty;
    const tools = useTools ? this.sessionToolsFor(connectionId, session, offered) : [];
    const historyChars = historyCharsOf(request.contents);
    const stable = stableSystem(session, request.systemInstruction, historyChars);
    let offeredNames;
    if (describeUnavailable && useTools && tools.length) {
      const allowed = new Set(allowedTools);
      const unavailable = tools.map(tool => tool.name).filter(name => !allowed.has(name));
      if (unavailable.length) offeredNames = allowed;
      describeToolAvailability(session, stable, unavailable, historyChars);
    } else if (describeUnavailable && session?.baseToolNote) {
      stable.systemInstruction = withToolNote(stable.systemInstruction, session.baseToolNote);
    }
    if (session) {
      session.updatedAt = Date.now();
      this.sessionsChanged = true;
    }
    return {
      request: {
        ...request, systemInstruction: stable.systemInstruction,
        tools: tools.length ? [{ functionDeclarations: structuredClone(tools) }] : undefined,
      },
      allowedTools: useTools ? allowedTools : undefined,
      systemUpdate: stable.update, offered: offeredNames,
      preserveTools: Boolean(useTools && tools.length),
    };
  }

  sessionFor(connectionId, sessionId) {
    if (!sessionId) return;
    const key = JSON.stringify([connectionId, sessionId]);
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
      // The catalogue only improves caching; a failed write must not interrupt the request.
      console.error('无法保存外部模型工具目录：', error.message);
    }
  }
}

module.exports = { PromptStability };
