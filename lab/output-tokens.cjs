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

module.exports = { DEFAULT_CONTEXT_TOKENS, outputTokensFor };
