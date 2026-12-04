'use strict';

const { isDeepStrictEqual } = require('node:util');
const { digest } = require('./prefix-shape.cjs');
const { orderedJsonObject } = require('./canonical-json.cjs');

const SHORT_HISTORY_CHARS = 24000;
const MAX_ADOPTION_STEPS = 20;
// A change larger than this share of the paragraphs is treated as a new prompt, not an update.
const MAX_CHANGED_SHARE = 0.5;

function paragraphs(instruction) {
  const text = (instruction?.parts || []).map(part => part.text || '').join('\n\n');
  return text.split(/\n\s*\n/).filter(paragraph => paragraph.trim());
}

function uniquePositions(paragraphs, start, end) {
  const positions = new Map();
  for (let index = start; index < end; index++) {
    const paragraph = paragraphs[index];
    positions.set(paragraph, positions.has(paragraph) ? -1 : index);
  }
  return positions;
}

function difference(base, current) {
  let start = 0;
  while (start < base.length && start < current.length && base[start] === current[start]) start++;
  let end = 0;
  while (end < base.length - start && end < current.length - start &&
         base[base.length - 1 - end] === current[current.length - 1 - end]) end++;
  const baseEnd = base.length - end;
  const currentEnd = current.length - end;
  const oldPositions = uniquePositions(base, start, baseEnd);
  const newPositions = uniquePositions(current, start, currentEnd);
  const removed = [];
  const added = [];
  let oldStart = start;
  let newStart = start;
  function addChange(oldEnd, newEnd) {
    removed.push(...base.slice(oldStart, oldEnd));
    added.push(...current.slice(newStart, newEnd));
  }
  // An unchanged, uniquely matched paragraph separates edits. Repeating the entire span
  // between two small changes would resend any long project instructions in that span twice.
  // Crossing matches are a reorder, so keep all moved rules together in the replacement.
  const matches = [];
  for (const [paragraph, oldIndex] of oldPositions) {
    const newIndex = newPositions.get(paragraph);
    if (oldIndex >= 0 && newIndex >= 0) matches.push({ oldIndex, newIndex });
  }
  let nextLowest = currentEnd;
  for (let index = matches.length - 1; index >= 0; index--) {
    const match = matches[index];
    match.nextLowest = nextLowest;
    nextLowest = Math.min(match.newIndex, nextLowest);
  }
  let previousHighest = start - 1;
  for (const { oldIndex, newIndex, nextLowest } of matches) {
    const inOrder = newIndex > previousHighest && newIndex < nextLowest;
    previousHighest = Math.max(previousHighest, newIndex);
    if (!inOrder) continue;
    addChange(oldIndex, newIndex);
    oldStart = oldIndex + 1;
    newStart = newIndex + 1;
  }
  addChange(baseEnd, currentEnd);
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

function orderedToolPart(part) {
  if (part.functionCall) {
    const { functionCall } = part;
    return { ...part, functionCall: { ...functionCall, args: orderedJsonObject(functionCall.args) } };
  }
  if (part.functionResponse) {
    const { functionResponse } = part;
    return { ...part, functionResponse: { ...functionResponse, response: orderedJsonObject(functionResponse.response) } };
  }
  return part;
}

// Checkpoint the actual order-dependent parts of the history, matching the subscription
// formatter's treatment of tool objects. Arrays, plain text and reasoning states keep their order.
function historyKey(contents, length, normalizeToolJson) {
  const prefix = contents.slice(0, length);
  return digest(normalizeToolJson
    ? prefix.map(item => ({ ...item, parts: item.parts?.map(orderedToolPart) }))
    : prefix);
}

function continues(mark, length, keyAt) {
  return mark.length <= length && keyAt(mark.length) === mark.key;
}

function rewind(history, length, keyAt) {
  if (!continues(history.initial.mark, length, keyAt)) return false;
  // The checkpoints are prefix-ordered by construction. When the host edits or rewinds,
  // keep the earlier matching updates; a newer update belongs to the discarded branch.
  let first = 0;
  let end = history.updates.length;
  while (first < end) {
    const middle = Math.floor((first + end) / 2);
    if (continues(history.updates[middle].mark, length, keyAt)) first = middle + 1;
    else end = middle;
  }
  history.updates.length = first;
  return true;
}

function retainParagraphs(current, previous) {
  const unchanged = new Map(previous.map(paragraph => [paragraph, paragraph]));
  // Retain the changed paragraphs alone: a substring from the parsed host prompt can
  // otherwise keep its entire backing text alive at every checkpoint.
  return current.map(paragraph => unchanged.get(paragraph) ?? structuredClone(paragraph));
}

function recordUpdate(history, length, keyAt, current) {
  const last = history.updates.at(-1);
  if (isDeepStrictEqual(current, (last ?? history.initial).current)) return;
  // A retry or another mode selection at the same history boundary replaces a pending note.
  if (last?.after === length) history.updates.pop();
  const before = history.updates.at(-1) ?? history.initial;
  const notes = [instructionUpdate(difference(before.current.paragraphs, current.paragraphs))];
  if (!isDeepStrictEqual(before.current.unavailable, current.unavailable)) notes.push(availabilityUpdate(current.unavailable));
  const text = notes.filter(Boolean).join('\n\n');
  if (!text) return;
  const mark = length === before.mark.length ? before.mark : { length, key: keyAt(length) };
  current.paragraphs = retainParagraphs(current.paragraphs, before.current.paragraphs);
  history.updates.push({ after: length, text, mark, current });
}

// Older fork releases persisted only the last checkpoint, so earlier updates can be
// replayed but cannot be independently rewound. Preserve them behind that checkpoint;
// rewinding farther back safely starts a new baseline instead of inventing old state.
function migrateHistory(history, contents, keyAt) {
  if (history.initial) return history;
  const mark = history.mark;
  if (!mark || !history.current || !Array.isArray(history.updates) ||
      !continues(mark, contents.length, length => historyKey(contents, length, false))) return;
  return {
    opening: history.opening,
    initial: { mark: { length: mark.length, key: keyAt(mark.length) }, current: history.current },
    previousUpdates: history.updates.map(({ after, text }) => ({ after, text })),
    updates: [],
  };
}

function prepareInstructions(session, request, {
  planTools, unavailable, normalizeToolJson = false, retainToolNote = false,
}) {
  const { systemInstruction, contents = [] } = request;
  if (!session) {
    if (!unavailable.length) return { systemInstruction };
    return { systemInstruction: withNote(systemInstruction, availabilityUpdate(unavailable)) };
  }
  const length = contents.length;
  const keyAt = size => historyKey(contents, size, normalizeToolJson);
  let history = session.history;
  if (history) {
    history = session.history = migrateHistory(history, contents, keyAt);
    if (!history || !continues(history.updates.at(-1)?.mark ?? history.initial.mark, length, keyAt)) {
      if (!history || !rewind(history, length, keyAt)) {
        history = session.history = undefined;
        session.baseToolNote = undefined;
      }
      session.base = undefined;
      session.pending = undefined;
      session.pendingCount = 0;
    }
  }
  const historyChars = historyCharsOf(contents);
  const stable = planTools ? { systemInstruction } : stableSystem(session, systemInstruction, historyChars);
  if (retainToolNote) {
    return { ...stable, systemInstruction: withNote(stable.systemInstruction, session.baseToolNote) };
  }
  if (!planTools && !unavailable.length && !history) return stable;
  const current = { paragraphs: planTools ? paragraphs(systemInstruction) : [], unavailable };
  if (!history) {
    // Keep initial restrictions in the opening prefix, rather than moving a trailing
    // availability update when the next host request arrives.
    const initialNote = unavailable.length ? availabilityUpdate(unavailable) : undefined;
    if (!planTools) session.baseToolNote = initialNote;
    history = session.history = {
      opening: planTools ? withNote(planOpening(systemInstruction), initialNote) : undefined,
      updates: [],
      initial: { mark: { length, key: keyAt(length) },
        current: { paragraphs: current.paragraphs, unavailable: [...unavailable] } },
    };
  }
  recordUpdate(history, length, keyAt, current);
  const historyUpdates = [...(history.previousUpdates || []), ...history.updates].map(({ after, text }) => ({ after, text }));
  const opening = planTools ? history.opening : withNote(stable.systemInstruction, session.baseToolNote);
  return { ...stable, systemInstruction: opening, historyUpdates };
}

module.exports = { prepareInstructions };
