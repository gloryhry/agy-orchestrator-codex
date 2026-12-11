'use strict';

const { isDeepStrictEqual } = require('node:util');
const { digest } = require('./prefix-shape.cjs');
const { orderedJsonObject } = require('./canonical-json.cjs');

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

function exceedsStableChange(history, length, currentParagraphs) {
  const last = history.updates.at(-1);
  const before = last?.after === length
    ? (history.updates.at(-2) ?? history.initial)
    : (last ?? history.initial);
  const baseLength = before.current.paragraphs.length;
  if (!baseLength) return false;
  const change = difference(before.current.paragraphs, currentParagraphs);
  return change.removed.length + change.added.length > 0.5 * baseLength;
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

function validMark(mark) {
  return Number.isSafeInteger(mark?.length) && mark.length >= 0 && typeof mark.key === 'string';
}

function validCurrent(current) {
  return Array.isArray(current?.paragraphs) && current.paragraphs.every(value => typeof value === 'string') &&
    Array.isArray(current.unavailable) && current.unavailable.every(value => typeof value === 'string');
}

function validNotes(notes, limit = Infinity) {
  if (!Array.isArray(notes)) return false;
  let previous = 0;
  return notes.every(note => {
    const valid = Number.isSafeInteger(note?.after) && note.after >= previous && note.after <= limit &&
      typeof note.text === 'string';
    previous = note?.after;
    return valid;
  });
}

// Earlier fork versions stored only the final checkpoint. Reuse those updates only
// after verifying that exact prefix; a rewind before it must establish a new baseline.
// Old non-plan base/pending states have no opening checkpoint and are not reusable.
function migrateHistory(history, contents, keyAt) {
  if (!history || !history.opening || !validNotes(history.updates)) return;
  if (history.initial) {
    if (!validMark(history.initial.mark) || !validCurrent(history.initial.current) ||
        !validNotes(history.previousUpdates || [], history.initial.mark.length)) return;
    let previous = history.initial.mark.length;
    for (const update of history.updates) {
      if (!validMark(update.mark) || !validCurrent(update.current) ||
          update.after !== update.mark.length || update.after < previous) return;
      previous = update.after;
    }
    return history;
  }
  const mark = history.mark;
  if (!validMark(mark) || !validCurrent(history.current) || !validNotes(history.updates, mark.length) ||
      !continues(mark, contents.length, length => historyKey(contents, length, false))) return;
  return {
    opening: history.opening,
    initial: { mark: { length: mark.length, key: keyAt(mark.length) }, current: history.current },
    previousUpdates: history.updates.map(({ after, text }) => ({ after, text })),
    updates: [],
  };
}

function prepareInstructions(session, request, { planTools, unavailable, normalizeToolJson }) {
  const { systemInstruction, contents = [] } = request;
  if (!session) {
    if (!unavailable.length) return { systemInstruction };
    const parts = [...(systemInstruction?.parts || []), { text: '\n\n' + availabilityUpdate(unavailable) }];
    return { systemInstruction: { ...systemInstruction, parts } };
  }
  const length = contents.length;
  const keyAt = size => historyKey(contents, size, normalizeToolJson);
  let history = session.history = migrateHistory(session.history, contents, keyAt);
  // These fields belonged to the removed repetition-based adoption algorithm.
  delete session.base;
  delete session.pending;
  delete session.pendingCount;
  delete session.baseToolNote;
  if (history && !continues(history.updates.at(-1)?.mark ?? history.initial.mark, length, keyAt)) {
    if (!rewind(history, length, keyAt)) history = session.history = undefined;
  }
  const current = { paragraphs: paragraphs(systemInstruction), unavailable };
  if (history && !planTools && exceedsStableChange(history, length, current.paragraphs)) {
    history = session.history = undefined;
  }
  if (!history) {
    // Seed initial tool restrictions into the opening prefix. Subsequent changes stay
    // checkpointed; otherwise a fresh session could offer catalogued-but-unavailable tools.
    const initialNote = unavailable.length ? availabilityUpdate(unavailable) : undefined;
    const opening = planTools ? planOpening(systemInstruction) : systemInstruction;
    history = session.history = {
      opening: initialNote ? withNote(opening, initialNote) : opening,
      updates: [],
      initial: { mark: { length, key: keyAt(length) }, current: { paragraphs: current.paragraphs, unavailable: [...unavailable] } },
    };
  }
  recordUpdate(history, length, keyAt, current);
  const historyUpdates = [...(history.previousUpdates || []), ...history.updates].map(({ after, text }) => ({ after, text }));
  return { systemInstruction: history.opening, historyUpdates };
}

module.exports = { prepareInstructions };
