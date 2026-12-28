'use strict';

const { isDeepStrictEqual } = require('node:util');
const { digest } = require('./prefix-shape.cjs');
const { orderedJsonValue, orderedJsonObject } = require('./canonical-json.cjs');
const { upstreamModelParts, plainSystemInstructionText, modelThoughtKind, chatReasoningSignatureFrom } = require('./provider-wire.cjs');

function paragraphs(instruction) {
  const parts = instruction?.parts || [];
  const text = plainSystemInstructionText(parts) ?? parts.map(part => part.text || '').join('\n\n');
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

const LARGE_SPAN_CHARS = 1024;
const MAX_REFINED_RATIO = 0.6;

function diffSpans(base, current) {
  let start = 0;
  while (start < base.length && start < current.length && base[start] === current[start]) start++;
  let end = 0;
  while (end < base.length - start && end < current.length - start &&
         base[base.length - 1 - end] === current[current.length - 1 - end]) end++;
  const baseEnd = base.length - end;
  const currentEnd = current.length - end;
  const oldPositions = uniquePositions(base, start, baseEnd);
  const newPositions = uniquePositions(current, start, currentEnd);
  const spans = [];
  let oldStart = start;
  let newStart = start;
  function addChange(oldEnd, newEnd) {
    const removed = base.slice(oldStart, oldEnd);
    const added = current.slice(newStart, newEnd);
    if (removed.length || added.length) spans.push({ removed, added });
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
  return spans;
}

function difference(base, current) {
  const removed = [];
  const added = [];
  for (const span of diffSpans(base, current)) {
    removed.push(...span.removed);
    added.push(...span.added);
  }
  return { removed, added };
}

function spanChars(items) {
  let total = 0;
  for (const item of items) total += item.length;
  return total;
}

function refineSpan(removed, added) {
  if (!removed.length || !added.length) return { removed, added };
  const originalChars = spanChars(removed) + spanChars(added);
  if (originalChars < LARGE_SPAN_CHARS) return { removed, added };
  const oldLines = removed.flatMap(text => text.split('\n')).filter(line => line.trim());
  const newLines = added.flatMap(text => text.split('\n')).filter(line => line.trim());
  if (!oldLines.length || !newLines.length || (oldLines.length <= 1 && newLines.length <= 1)) {
    return { removed, added };
  }
  const subSpans = diffSpans(oldLines, newLines);
  const refinedRemoved = [];
  const refinedAdded = [];
  for (const span of subSpans) {
    if (span.removed.length) refinedRemoved.push(span.removed.join('\n'));
    if (span.added.length) refinedAdded.push(span.added.join('\n'));
  }
  const refinedChars = spanChars(refinedRemoved) + spanChars(refinedAdded);
  if (refinedChars < MAX_REFINED_RATIO * originalChars) {
    return { removed: refinedRemoved, added: refinedAdded };
  }
  return { removed, added };
}

function instructionDifference(base, current) {
  const removed = [];
  const added = [];
  for (const span of diffSpans(base, current)) {
    const refined = refineSpan(span.removed, span.added);
    removed.push(...refined.removed);
    added.push(...refined.added);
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

function exceedsParagraphChange(baseParagraphs, currentParagraphs) {
  if (!baseParagraphs.length) return false;
  const change = difference(baseParagraphs, currentParagraphs);
  return change.removed.length + change.added.length > 0.5 * baseParagraphs.length;
}

function exceedsStableChange(history, length, currentParagraphs) {
  const last = history.updates.at(-1);
  const before = last?.after === length
    ? (history.updates.at(-2) ?? history.initial)
    : (last ?? history.initial);
  return exceedsParagraphChange(before.current.paragraphs, currentParagraphs);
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

function orderedKeys(value, mapValue) {
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, mapValue(key, value[key])]));
}

function orderedToolPart(part) {
  if (part.functionCall) {
    const call = { ...part.functionCall, args: orderedJsonObject(part.functionCall.args) };
    return { ...part, functionCall: call };
  }
  if (part.functionResponse) {
    const result = { ...part.functionResponse, response: orderedJsonObject(part.functionResponse.response) };
    return { ...part, functionResponse: result };
  }
  return part;
}

function orderedToolItem(item) {
  return { ...item, parts: item.parts?.map(part => orderedToolPart(part)) };
}

function canonicalPart(part, ignorePlainThoughts) {
  if (!ignorePlainThoughts && part.functionCall && Object.hasOwn(part, 'thoughtSignature')) {
    const { thoughtSignature: _ignored, ...rest } = part;
    return orderedJsonValue(rest);
  }
  if (part.functionResponse && Array.isArray(part.functionResponse.response)) {
    return orderedKeys(part, (key, value) => key !== 'functionResponse'
      ? orderedJsonValue(value)
      : orderedKeys(value, (field, item) => field === 'response' ? item : orderedJsonValue(item)));
  }
  return orderedJsonValue(part);
}

function canonicalChatParts(item, parts) {
  if (item?.role !== 'model' || !parts?.length) return parts;
  if (parts.some(part => modelThoughtKind(part) === 'text' && part.text)) return parts;
  let restored;
  for (const part of parts) {
    const reasoning = part.functionCall && chatReasoningSignatureFrom(part.thoughtSignature);
    if (reasoning) {
      restored = reasoning;
      break;
    }
  }
  if (!restored) return parts;
  return [{ text: restored, thought: true }, ...parts.filter(part => modelThoughtKind(part) !== 'text')];
}

function canonicalItem(item, ignorePlainThoughts) {
  // Keep the host's content boundaries for instruction updates; use the same model-part
  // filtering as provider-wire so hidden thoughts cannot alter tool batching and leave hashes stale.
  let parts = item.parts ? upstreamModelParts(item, ignorePlainThoughts) : undefined;
  if (parts && !ignorePlainThoughts) parts = canonicalChatParts(item, parts);
  return orderedKeys(item, (key, value) =>
    key === 'parts' ? parts?.map(part => canonicalPart(part, ignorePlainThoughts)) : orderedJsonValue(value));
}

function contentHashes(contents, subscription, normalizeToolJson = subscription, ignorePlainThoughts = subscription) {
  return contents.map(item => digest(normalizeToolJson ? canonicalItem(item, ignorePlainThoughts) : item));
}

function commonPrefixLength(previous, current) {
  let index = 0;
  while (index < previous.length && index < current.length && previous[index] === current[index]) index++;
  return index;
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
  const notes = [instructionUpdate(instructionDifference(before.current.paragraphs, current.paragraphs))];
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
function migrateHistory(history, contents, keyAt, legacyKeyAt) {
  if (!history || !validNotes(history.updates)) return;
  if (history.initial) {
    if (!validMark(history.initial.mark) || !validCurrent(history.initial.current) ||
        !validNotes(history.previousUpdates || [], history.initial.mark.length)) return;
    let previous = history.initial.mark.length;
    for (const update of history.updates) {
      if (!validMark(update.mark) || !validCurrent(update.current) ||
          update.after !== update.mark.length || update.after < previous) return;
      previous = update.after;
    }
    if (legacyKeyAt) {
      // The previous fork hashed the whole prefix. Only re-key the branch we can verify.
      if (!rewind(history, contents.length, legacyKeyAt)) return;
      for (const { mark } of [history.initial, ...history.updates]) mark.key = keyAt(mark.length);
    }
    return history;
  }
  const mark = history.mark;
  if (!history.opening || !validMark(mark) || !validCurrent(history.current) || !validNotes(history.updates, mark.length) ||
      !continues(mark, contents.length, length => digest(contents.slice(0, length)))) return;
  return {
    opening: history.opening,
    initial: { mark: { length: mark.length, key: keyAt(mark.length) }, current: history.current },
    previousUpdates: history.updates.map(({ after, text }) => ({ after, text })),
    updates: [],
  };
}

function statelessInstructions(systemInstruction, unavailable) {
  return { systemInstruction: unavailable.length ? withNote(systemInstruction, availabilityUpdate(unavailable)) : systemInstruction };
}

function updatesFor(history) {
  return [...(history.previousUpdates || []), ...history.updates].map(({ after, text }) => ({ after, text }));
}

function prepareCheckpoint(history, systemInstruction, length, keyAt, current, matchedPrefixCount) {
  // Checkpoint compaction is a one-off call against the warm history. Never mutate session state
  // so a cancelled or retried checkpoint leaves the active conversation prefix intact.
  const working = { ...history, updates: [...history.updates] };
  let stabilityResetReason;
  if (!continues(working.updates.at(-1)?.mark ?? working.initial.mark, length, keyAt)
      && !rewind(working, length, keyAt)) {
    const matched = matchedPrefixCount ?? 0;
    const kept = working.updates.filter(update => update.after <= matched);
    const baseline = kept.at(-1) ?? working.initial;
    if (!matched && exceedsParagraphChange(baseline.current.paragraphs, current.paragraphs)) {
      return {
        ...statelessInstructions(systemInstruction, current.unavailable),
        diagnostics: { contentsCount: length, matchedPrefixCount, stabilityResetReason: 'checkpoint_reset' },
      };
    }
    // A legacy checkpoint only verifies previous notes as a single unit.
    delete working.previousUpdates;
    working.updates = kept;
    stabilityResetReason = 'checkpoint_partial';
  }
  recordUpdate(working, length, keyAt, current);
  return {
    systemInstruction: working.opening,
    historyUpdates: updatesFor(working),
    diagnostics: {
      contentsCount: length,
      ...(matchedPrefixCount !== undefined ? { matchedPrefixCount } : {}),
      ...(stabilityResetReason ? { stabilityResetReason } : {}),
    },
  };
}

function prepareInstructions(session, request, {
  planTools, unavailable = [], unavailableFor = () => unavailable, subscription, isCheckpoint, hashes,
  normalizeToolJson = subscription, ignorePlainThoughts = subscription,
}) {
  const { systemInstruction, contents = [] } = request;
  const length = contents.length;
  if (!session) {
    return {
      ...statelessInstructions(systemInstruction, unavailableFor(false)),
      diagnostics: { contentsCount: length },
    };
  }
  hashes ??= contentHashes(contents, subscription, normalizeToolJson, ignorePlainThoughts);
  const matchedPrefixCount = Array.isArray(session.lastHashes) ? commonPrefixLength(session.lastHashes, hashes) : undefined;
  const keyAt = size => digest(hashes.slice(0, size));
  const current = { paragraphs: paragraphs(systemInstruction, subscription) };
  const legacyKeyAt = size => {
    const prefix = contents.slice(0, size);
    return digest(normalizeToolJson ? prefix.map(orderedToolItem) : prefix);
  };
  let history = migrateHistory(session.history, contents, keyAt,
    !isCheckpoint && matchedPrefixCount === undefined ? legacyKeyAt : undefined);
  if (isCheckpoint) {
    current.unavailable = unavailableFor(Boolean(history));
    if (!history) return statelessInstructions(systemInstruction, current.unavailable);
    return prepareCheckpoint(history, systemInstruction, length, keyAt, current, matchedPrefixCount);
  }
  session.history = history;
  // Remove obsolete repetition-based adoption state from persisted CLI sessions.
  delete session.base;
  delete session.pending;
  delete session.pendingCount;
  delete session.baseToolNote;
  let stabilityResetReason;
  if (history && !continues(history.updates.at(-1)?.mark ?? history.initial.mark, length, keyAt)) {
    if (!rewind(history, length, keyAt)) {
      history = session.history = undefined;
      stabilityResetReason = 'rewind_failed';
    }
  }
  if (history && !planTools && exceedsStableChange(history, length, current.paragraphs)) {
    history = session.history = undefined;
    stabilityResetReason = 'large_system_change';
  }
  current.unavailable = unavailableFor(Boolean(history));
  if (!history) {
    // Seed initial tool restrictions into the opening prefix. Subsequent changes stay
    // checkpointed; otherwise a fresh session could offer catalogued-but-unavailable tools.
    const opening = planTools ? planOpening(systemInstruction) : systemInstruction;
    history = session.history = {
      opening: statelessInstructions(opening, current.unavailable).systemInstruction,
      updates: [],
      initial: { mark: { length, key: keyAt(length) }, current },
    };
  }
  recordUpdate(history, length, keyAt, current);
  session.lastHashes = hashes;
  return {
    systemInstruction: history.opening,
    historyUpdates: updatesFor(history),
    diagnostics: {
      contentsCount: length,
      ...(matchedPrefixCount !== undefined ? { matchedPrefixCount } : {}),
      ...(stabilityResetReason ? { stabilityResetReason } : {}),
    },
  };
}

module.exports = { contentHashes, commonPrefixLength, prepareInstructions };
