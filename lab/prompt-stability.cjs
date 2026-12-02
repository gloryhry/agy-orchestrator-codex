'use strict';

// Keeps the cacheable prefix of OpenAI requests stable while AGY changes it between steps.
// OpenAI (GPT-5.6 and later) looks cached prefixes up only at the end of the opening
// developer block and at later message endings, and any tool-list change invalidates them.
// AGY swaps one tool and a few system-prompt paragraphs when the agent enters or leaves plan
// mode, which re-bills the whole history. Following OpenAI's guidance, this module:
// - sends one stable tool list per connection (every tool AGY has offered, in first-seen
//   order) and names the tools AGY offers this time, for `allowed_tools`;
// - sends a one-off prompt change after the history. When the host repeats the new
//   instructions, they become the prefix so subsequent history can grow past it.
const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');

const TOOL_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const TOOL_SEEN_WRITE_INTERVAL = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 100;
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

// Describes how `current` differs from `base` as one contiguous replaced block, or returns
// undefined when the prompts are too different to describe as an update.
function systemDifference(base, current) {
  let start = 0;
  while (start < base.length && start < current.length && base[start] === current[start]) start++;
  let end = 0;
  while (end < base.length - start && end < current.length - start &&
         base[base.length - 1 - end] === current[current.length - 1 - end]) end++;
  const removed = base.slice(start, base.length - end);
  const added = current.slice(start, current.length - end);
  if (removed.length + added.length > MAX_CHANGED_SHARE * base.length) return undefined;
  return { removed, added };
}

function stableSystem(session, systemInstruction) {
  if (!session) return { systemInstruction };
  const current = paragraphs(systemInstruction);
  // A second consecutive copy of a changed prompt is cheaper to adopt than to keep
  // appending the same delta. A return to the base cancels the pending change.
  if (session.base && !isDeepStrictEqual(current, session.pending)) {
    const difference = systemDifference(session.base.paragraphs, current);
    if (difference) {
      const { removed, added } = difference;
      const changed = removed.length > 0 || added.length > 0;
      session.pending = changed ? current : undefined;
      return {
        systemInstruction: session.base.systemInstruction,
        update: changed ? updateText(removed, added) : undefined,
      };
    }
  }
  session.base = { systemInstruction, paragraphs: current };
  session.pending = undefined;
  return { systemInstruction };
}

// Compatible APIs cannot restrict the stable tool catalogue with allowed_tools. Put a
// repeated restriction before the history; discard it immediately when the tools return.
function describeToolAvailability(session, stable, unavailable) {
  const note = unavailable.length
    ? `These tools are not available at this step; do not call them: ${unavailable.join(', ')}.` : undefined;
  const repeated = !session || note === session.toolNote;
  if (session) session.toolNote = note;
  if (!note) return;
  if (repeated) {
    const instruction = stable.systemInstruction;
    stable.systemInstruction = { ...instruction, parts: [...(instruction?.parts || []), { text: '\n\n' + note }] };
  } else {
    stable.update = stable.update ? `${stable.update}\n\n${note}` : `Note from the host application. ${note}`;
  }
}

class PromptStability {
  constructor(file, withLock) {
    this.file = file;
    this.withLock = withLock;
    this.catalogs = this.readCatalogs();
    this.sessions = new Map();
  }

  readCatalogs() {
    return this.file && fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
  }

  // Returns the stable tool list for a connection after merging the tools of this request.
  stableTools(connectionId, declarations, now = Date.now()) {
    const catalog = (this.catalogs[connectionId] ||= []);
    let changed = false;
    for (const declaration of declarations) {
      const entry = catalog.find(item => item.declaration.name === declaration.name);
      if (!entry) {
        catalog.push({ declaration, seenAt: now });
        changed = true;
      } else {
        // Shared catalogues reload from disk. Renew active tools once a day even when
        // their schema is unchanged, so another terminal won't expire them after 14 days.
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

  // Rewrites a Gemini-format request for OpenAI's cache and returns what the provider
  // request needs: the tool names AGY offered and the optional system update.
  apply(connectionId, request, options = {}) {
    if (!this.withLock) return this.applyRequest(connectionId, request, options);
    return this.withLock(this.file, () => {
      // Separate terminal processes share tool order, but each keeps its own live conversations.
      this.catalogs = this.readCatalogs();
      return this.applyRequest(connectionId, request, options);
    });
  }

  applyRequest(connectionId, request, { describeUnavailable = false, sessionId = request.sessionId }) {
    const offered = (request.tools || []).flatMap(group => group.functionDeclarations || []);
    if ((request.tools || []).some(group => !Array.isArray(group.functionDeclarations))) return { request };
    const tools = this.stableTools(connectionId, offered);
    const session = this.sessionFor(connectionId, sessionId);
    const stable = stableSystem(session, request.systemInstruction);
    const allowedTools = offered.map(declaration => declaration.name);
    let offeredNames;
    if (describeUnavailable) {
      const allowed = new Set(allowedTools);
      const unavailable = tools.map(tool => tool.name).filter(name => !allowed.has(name));
      if (unavailable.length) offeredNames = allowed;
      describeToolAvailability(session, stable, unavailable);
    }
    return {
      request: {
        ...request, systemInstruction: stable.systemInstruction,
        tools: tools.length ? [{ functionDeclarations: tools }] : undefined,
      },
      allowedTools, systemUpdate: stable.update, offered: offeredNames,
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
