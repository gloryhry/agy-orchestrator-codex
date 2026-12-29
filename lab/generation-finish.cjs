'use strict';

// Classify one provider POST from protocol terminal evidence and reported usage.
// No text, arguments, provider prose or arbitrary reasons are retained.
const FINISH_CATEGORIES = new Set([
  'completed', 'tool_call', 'empty_output', 'output_truncated', 'tool_truncated',
  'reasoning_exhausted', 'context_exhausted', 'safety', 'unknown_incomplete',
]);
const RECOVERY_REASONS = new Set(['no_continuation_signal']);
const TERMINAL_REASONS = new Set(['stop', 'max_output_tokens', 'content_filter', 'context_exhausted', 'unknown_incomplete']);
const SAFE_REASONS = new Map([
  [undefined, undefined],
  ['stop', 'stop'], ['STOP', 'stop'], ['tool_calls', 'stop'], ['end_turn', 'stop'], ['stop_sequence', 'stop'],
  ['tool_use', 'stop'], ['completed', 'stop'],
  ['max_tokens', 'max_output_tokens'], ['max_output_tokens', 'max_output_tokens'], ['length', 'max_output_tokens'],
  ['MAX_TOKENS', 'max_output_tokens'],
  ['model_context_window_exceeded', 'context_exhausted'], ['context_length_exceeded', 'context_exhausted'],
  ['content_filter', 'content_filter'], ['refusal', 'content_filter'], ['SAFETY', 'content_filter'], ['safety', 'content_filter'],
  ['pause_turn', 'unknown_incomplete'], ['incomplete', 'unknown_incomplete'], ['cancelled', 'unknown_incomplete'],
]);

function terminalReason(reason) {
  return SAFE_REASONS.get(reason);
}

function visibleText(parts) {
  return Array.isArray(parts) && parts.some(part =>
    !part?.thought && typeof part?.text === 'string' && part.text.trim());
}

function reasoningText(parts) {
  return Array.isArray(parts) && parts.some(part =>
    part?.thought && typeof part?.text === 'string' && part.text.trim());
}

function createAttemptFinish() {
  let reason;
  let visibleOutput = false;
  let reasoningOutput = false;
  let toolStarted = false;
  let outputTokens;
  let reasoningTokens;
  let finalized;

  function collectParts(parts) {
    if (!Array.isArray(parts)) return;
    if (visibleText(parts)) visibleOutput = true;
    if (reasoningText(parts)) reasoningOutput = true;
    if (parts.some(part => part?.functionCall)) toolStarted = true;
  }

  function observeChunk(chunk) {
    const candidates = Array.isArray(chunk?.candidates) ? chunk.candidates : [];
    for (const candidate of candidates) {
      collectParts(candidate?.content?.parts);
      if (reason === undefined && candidate?.finishReason) {
        reason = terminalReason(candidate.finishReason) ?? 'unknown_incomplete';
      }
    }
  }

  function terminal(nextReason, evidence = {}) {
    const normalized = TERMINAL_REASONS.has(nextReason) ? nextReason : terminalReason(nextReason);
    if (normalized !== undefined) reason = normalized;
    if (evidence.visibleOutput === true) visibleOutput = true;
    if (evidence.reasoning === true) reasoningOutput = true;
    if (evidence.toolStarted === true) toolStarted = true;
  }

  function observeUsage(counts) {
    if (!counts || typeof counts !== 'object') return;
    if (Number.isSafeInteger(counts.outputTokenCount) && counts.outputTokenCount >= 0) {
      outputTokens = counts.outputTokenCount;
    }
    if (Number.isSafeInteger(counts.thoughtsTokenCount) && counts.thoughtsTokenCount >= 0) {
      reasoningTokens = counts.thoughtsTokenCount;
    }
  }

  function finish() {
    if (finalized) return finalized;
    let finishCategory;
    if (reason === 'context_exhausted') finishCategory = 'context_exhausted';
    else if (reason === 'max_output_tokens') {
      if (toolStarted) finishCategory = 'tool_truncated';
      else if (visibleOutput) finishCategory = 'output_truncated';
      else if (reasoningOutput || (reasoningTokens ?? 0) > 0) finishCategory = 'reasoning_exhausted';
      else finishCategory = 'unknown_incomplete';
    } else if (reason === 'content_filter') finishCategory = 'safety';
    else if (reason === 'stop') {
      if (toolStarted) finishCategory = 'tool_call';
      else if (visibleOutput) finishCategory = 'completed';
      else finishCategory = 'empty_output';
    } else if (reason === 'unknown_incomplete') finishCategory = 'unknown_incomplete';
    if (!FINISH_CATEGORIES.has(finishCategory)) return finalized = {};
    finalized = {
      finishCategory,
      visibleOutput,
      reasoningOutput,
      ...(toolStarted && { toolStarted }),
      ...(outputTokens !== undefined && { outputTokens }),
      ...(reasoningTokens !== undefined && { reasoningTokens }),
      ...(finishCategory === 'reasoning_exhausted' && {
        recoveryApplied: false, recoveryReason: 'no_continuation_signal',
      }),
    };
    return finalized;
  }

  return { observeChunk, terminal, observeUsage, finish };
}

module.exports = { createAttemptFinish, FINISH_CATEGORIES, RECOVERY_REASONS };
