'use strict';

const { providerOutputTokensOf, claudeOutputTokens } = require('./reasoning.cjs');

const DEFAULT_CONTEXT_TOKENS = 512000;
const OUTPUT_TOKENS = 32768;
// OpenAI lists 128K output for GPT-5 and later (GPT-6.2 Sol/Astra checked 2026-11-26).
const GPT_OUTPUT_TOKENS = 128000;
const REASONING_OUTPUT_TOKENS = 65536;

function outputTokensFor(connection, contextTokens = connection.contextTokens ?? DEFAULT_CONTEXT_TOKENS) {
  let limit = providerOutputTokensOf(connection.providerOutputTokens) ?? claudeOutputTokens(connection.model);
  if (limit === undefined) {
    const name = String(connection.model || '').toLowerCase().split('/').pop().replace(/^models\//, '');
    if (/^gpt-([5-9]|\d{2,})(?:[-._]|$)/.test(name)) limit = GPT_OUTPUT_TOKENS;
    else if (/^o(?:3|4-mini)(?:[-._]|$)/.test(name)) limit = 100000;
    else if (/^deepseek-(?:flash|v4)/.test(name) || /^gemini-(?:2\.5|(?:[3-9]|\d{2,})(?:\.\d+)?|helium)(?:-|$)/.test(name) ||
        /^glm-5(?:\.|$|-)/.test(name) || /^kimi-k3(?:[-._]|$)/.test(name) || /^qwen(?:3\.8|4)(?:[-._]|$)/.test(name) ||
        /^minimax-m3(?:\.|$|-)/.test(name) || /^grok-(?:4\.[5-9]|[5-9])(?:[-._]|$)/.test(name) ||
        /^doubao-seed-(?:2|evolving)/.test(name)) {
      limit = REASONING_OUTPUT_TOKENS;
    } else {
      limit = OUTPUT_TOKENS;
    }
  }
  return Math.min(limit, Math.floor(contextTokens / 2));
}

function parseOutputTokens(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
}

// Keep an invalid explicit value intact instead of turning it into an implicit full budget.
function outputTokensWithin(value, ceiling) {
  if (value == null) return ceiling;
  const parsed = parseOutputTokens(value);
  return parsed === undefined ? value : Math.min(parsed, ceiling);
}

// Reserve room for the visible answer; omit a fixed thinking budget when the
// provider's minimum cannot fit instead of sending an invalid combination.
function fitThinkingBudget(limit, target, { minimum = 1024, reserve = 1024 } = {}) {
  if (limit == null) return target;
  if (!Number.isSafeInteger(limit) || limit <= minimum) return undefined;
  return Math.min(target, Math.max(minimum, limit - reserve));
}

module.exports = {
  DEFAULT_CONTEXT_TOKENS, outputTokensFor, parseOutputTokens, outputTokensWithin, fitThinkingBudget,
};
