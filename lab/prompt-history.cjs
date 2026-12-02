'use strict';

const { isDeepStrictEqual } = require('node:util');
const { digest } = require('./prefix-shape.cjs');

const SHORT_HISTORY_CHARS = 24000;
const MAX_ADOPTION_STEPS = 20;
// A change larger than this share of the paragraphs is treated as a new prompt, not an update.
const MAX_CHANGED_SHARE = 0.5;

function paragraphs(instruction) {
  const text = (instruction?.parts || []).map(part => part.text || '').join('\n\n');
  return text.split(/\n\s*\n/).filter(paragraph => paragraph.trim());
}

// Count actual paragraph changes, not the unchanged span between two separate edits.
// Bound the LCS work for unusually large prompts and conservatively replace that span.
function difference(base, current) {
  let start = 0;
  while (start < base.length && start < current.length && base[start] === current[start]) start++;
  let end = 0;
  while (end < base.length - start && end < current.length - start &&
         base[base.length - 1 - end] === current[current.length - 1 - end]) end++;
  const left = base.slice(start, base.length - end);
  const right = current.slice(start, current.length - end);
  if (left.length * right.length > 250000) return { removed: left, added: right };
  const lengths = Array.from({ length: left.length + 1 }, () => new Uint32Array(right.length + 1));
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      lengths[i][j] = left[i] === right[j] ? lengths[i + 1][j + 1] + 1
        : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const removed = [];
  const added = [];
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
  return { removed, added };
}

function instructionUpdate({ removed, added }) {
  if (!removed.length && !added.length) return;
  const sections = ['System instructions update from the host application. It supersedes the earlier instructions it changes.'];
  if (removed.length) sections.push('These paragraphs of the system instructions no longer apply:', ...removed);
  if (added.length) sections.push(removed.length ? 'They are replaced by:' : 'Additional system instructions:', ...added);
  return sections.join('\n\n');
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

// Outside plan-mode workflows, short histories adopt repeated edits on the second request;
// long histories defer rebuilding their opening prefix according to a bounded cost heuristic.
function stableSystem(session, systemInstruction, historyChars) {
  const current = paragraphs(systemInstruction);
  if (session.base) {
    const change = difference(session.base.paragraphs, current);
    if (change.removed.length + change.added.length <= MAX_CHANGED_SHARE * session.base.paragraphs.length) {
      const update = instructionUpdate(change);
      if (!update) {
        session.pending = undefined;
        session.pendingCount = 0;
        return { systemInstruction: session.base.systemInstruction };
      }
      if (isDeepStrictEqual(current, session.pending)) session.pendingCount = (session.pendingCount || 0) + 1;
      else {
        session.pending = current;
        session.pendingCount = 1;
      }
      if (session.pendingCount < adoptionThreshold(historyChars, update.length)) {
        return { systemInstruction: session.base.systemInstruction, update };
      }
    }
  }
  session.base = { systemInstruction, paragraphs: current };
  session.pending = undefined;
  session.pendingCount = 0;
  return { systemInstruction };
}

function availabilityUpdate(unavailable) {
  const status = unavailable.length
    ? 'These tools are not available at this step; do not call them: ' + unavailable.join(', ') + '.'
    : 'The previous list of unavailable tools no longer applies.';
  return 'Tool availability update from the host application. This replaces the previous availability notice. ' + status;
}

function withNote(instruction, note) {
  if (!note) return instruction;
  return { ...instruction, parts: [...(instruction?.parts || []), { text: '\n\n' + note }] };
}

function planOpening(instruction) {
  const text = '\n\nThe mode instructions above describe the starting step. When the host changes plan mode, ' +
    'follow its updated mode instructions and tool availability from that step onward. Other instructions still apply.';
  return { ...instruction, parts: [...(instruction?.parts || []), { text }] };
}

// A checkpoint distinguishes an append from a rewind, edit or compaction without retaining
// the conversation text. A match covers every earlier insertion, even if tool results repeat.
function checkpoint(contents) {
  return { length: contents.length, key: digest(contents) };
}

function continues(mark, contents) {
  return mark.length <= contents.length && digest(contents.slice(0, mark.length)) === mark.key;
}

function recordUpdate(history, contents, current) {
  if (isDeepStrictEqual(current, history.current)) return;
  // A retry or another mode selection at the same history boundary replaces a pending note.
  const samePosition = history.updates.at(-1)?.after === contents.length;
  const before = samePosition ? history.beforeLast : history.current;
  const notes = [instructionUpdate(difference(before.paragraphs, current.paragraphs))];
  if (!isDeepStrictEqual(before.unavailable, current.unavailable)) notes.push(availabilityUpdate(current.unavailable));
  const text = notes.filter(Boolean).join('\n\n');
  const previous = samePosition ? history.updates.slice(0, -1) : history.updates;
  history.updates = text ? [...previous, { after: contents.length, text }] : previous;
  history.beforeLast = before;
  history.current = current;
  if (contents.length !== history.mark.length) history.mark = checkpoint(contents);
}

function prepareInstructions(session, request, planTools, unavailable, { retainToolNote = false } = {}) {
  const { systemInstruction, contents = [] } = request;
  if (!session) {
    if (!unavailable.length) return { systemInstruction };
    return { systemInstruction: withNote(systemInstruction, availabilityUpdate(unavailable)) };
  }
  let history = session.history;
  if (history && !continues(history.mark, contents)) {
    history = undefined;
    session.history = undefined;
    session.base = undefined;
    session.pending = undefined;
    session.pendingCount = 0;
    session.baseToolNote = undefined;
  }
  const historyChars = historyCharsOf(contents);
  const stable = planTools ? { systemInstruction } : stableSystem(session, systemInstruction, historyChars);
  if (retainToolNote) {
    return { ...stable, systemInstruction: withNote(stable.systemInstruction, session.baseToolNote) };
  }
  if (!planTools && !unavailable.length && !history) return stable;
  const current = { paragraphs: planTools ? paragraphs(systemInstruction) : [], unavailable };
  if (!history) {
    // Initial tool restrictions belong to the opening baseline immediately so the first turn
    // does not carry a trailing update or shift prefix on the second turn.
    const initialNote = unavailable.length ? availabilityUpdate(unavailable) : undefined;
    if (!planTools) session.baseToolNote = initialNote;
    history = session.history = {
      opening: planTools ? withNote(planOpening(systemInstruction), initialNote) : undefined,
      mark: checkpoint(contents),
      updates: [],
      current: { paragraphs: current.paragraphs, unavailable: [...unavailable] },
    };
  }
  recordUpdate(history, contents, current);
  const opening = planTools ? history.opening : withNote(stable.systemInstruction, session.baseToolNote);
  return { ...stable, systemInstruction: opening, historyUpdates: history.updates };
}

module.exports = { prepareInstructions };
