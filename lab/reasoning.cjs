'use strict';

const STANDARD = ['low', 'medium', 'high'];
const EXTENDED = [...STANDARD, 'xhigh'];
const MAXIMUM = [...EXTENDED, 'max'];

// Levels each vendor documents for `reasoning_effort` (or Claude / Gemini effort controls).
// Only genuinely supported levels are listed, not compatibility aliases that map onto another tier.
const VENDOR_EFFORTS = [
  [/^glm-5\.[3-9](?:[-.]|$)/, ['low', 'high', 'max']],
  [/^glm-5(?:\.[0-2])?(?:[-.]|$)/, ['none', 'high', 'max']],
  [/^deepseek-(?:flash|v4)(?:[-.]|$)/, ['none', 'low', 'high', 'max']],
  [/^kimi-k3(?:\.\d+)?(?:[-.]|$)/, ['low', 'high', 'max']],
  [/^qwen4(?:\.\d+)?(?:[-.]|$)/, ['none', 'low', 'high', 'xhigh']],
  [/^qwen3\.[5-9](?:[-.]|$)/, ['none', 'low', 'medium', 'xhigh']],
  [/^doubao-seed-(?:2[.-][01]|evolving)(?:[-.]|$)/, ['minimal', ...STANDARD]],
  [/^minimax-m3(?:\.\d+)?(?:[-.]|$)/, MAXIMUM],
  [/^grok-4\.[6-9](?:[-.]|$)/, EXTENDED],
  [/^grok-4\.5(?:[-.]|$)/, STANDARD],
  [/^grok-4\.3(?:[-.]|$)/, ['none', ...EXTENDED]],
  [/^grok-3-mini(?:[-.]|$)/, ['low', 'high']],
  [/^(?:hunyuan-)?hy4(?:\.\d+)?(?:[-.]|$)/, ['none', 'high']],
  [/^gemini-(?:4-)?helium(?:-|$)/, ['minimal', ...EXTENDED]],
  [/^gemini-4(?:\.\d+)?-(neon|hydrogen)(?:[-.]|$)/, EXTENDED],
  [/^gemini-4(?:\.\d+)?-(carbon|argon)(?:[-.]|$)/, STANDARD],
  [/^gemini-3\.1-pro(?:[-.]|$)/, STANDARD],
  [/^gemini-3(?:\.0)?-pro(?:[-.]|$)/, ['low', 'high']],
  [/^gemini-3(?:\.\d+)?-flash(?:[-.]|$)/, ['minimal', ...STANDARD]],
  [/^gemini-2\.5-flash(?:[-.]|$)/, ['none', ...STANDARD]],
  [/^gemini-2\.5-pro(?:[-.]|$)/, STANDARD],
];

const WIRE_APIS = Object.freeze(['chat', 'responses', 'anthropic', 'gemini']);

const BEDROCK_VENDOR_PREFIX = /^(?:(?:us|eu|ap|global)\.)?(?:anthropic|openai|deepseek|google|meta|mistral|cohere|qwen|moonshot|zhipu|minimax|xai)\./;
const ROUTE_SUFFIX = /:(?:free|nitro|floor|exacto|extended|beta|\d+)$/;

function normalizedModelName(model) {
  return typeof model === 'string' ? model.toLowerCase().split('/').pop() : '';
}

function effortLookupName(model) {
  let name = normalizedModelName(model);
  if (BEDROCK_VENDOR_PREFIX.test(name)) {
    name = name.replace(BEDROCK_VENDOR_PREFIX, '').replace(/-v\d+(?::\d+)?$/, '');
  }
  return name.replace(ROUTE_SUFFIX, '');
}

function isOpenAIModel(model) {
  return /^(?:gpt-[456]|o[134]|chatgpt-|codex-)/.test(normalizedModelName(model));
}

function isDeepSeekModel(model) {
  return /(?:^|[/:.])deepseek(?:[-_.:]|v?\d|$)/i.test(String(model || ''));
}

function isClaudeModel(model) {
  return /^claude(?:[-.]|$)/.test(normalizedModelName(model));
}

function isClaudeAdaptiveModel(model) {
  return /^claude-(?:(?:opus|sonnet|haiku)-(?:[5-9]|4[.-][6-9])|(?:[5-9]|4[.-][6-9])[.-](?:opus|sonnet|haiku))/.test(normalizedModelName(model));
}

function providerOutputTokensOf(value) {
  return Number.isSafeInteger(value) && value >= 1024 && value <= 1000000 ? value : undefined;
}

function claudeOutputTokens(model) {
  const name = normalizedModelName(model);
  if (/^claude-3[-.]5(?:[-.]|$)/.test(name)) return 8192;
  if (/^claude-3(?:[-.]0)?-(?:opus|sonnet|haiku)(?:[-.]|$)/.test(name)) return 4096;
  if (/^claude-(?:opus-(?:4[.-][6-9]|[5-9])|(?:4[.-][6-9]|[5-9])[.-]opus|(?:sonnet|haiku)-(?:4[.-][7-9]|[5-9])|(?:4[.-][7-9]|[5-9])[.-](?:sonnet|haiku))(?:[-.]|$)/.test(name)) {
    return 128000;
  }
  if (/^claude-(?:3[.-]7|(?:sonnet|haiku)-4|4(?:[.-]\d+)?[.-](?:sonnet|haiku)|opus-4[.-][2-5]|4[.-][2-5][.-]opus)(?:[-.]|$)/.test(name)) {
    return 64000;
  }
  if (/^claude-(?:opus-4|4(?:[.-][01])?[.-]opus)(?:[-.]|$)/.test(name)) return 32000;
  return undefined;
}

function geminiModelName(model) {
  return normalizedModelName(model).replace(/^models\//, '');
}

function usesGeminiThinkingBudget(model) {
  return /^gemini-2\.5(?:-|$)/.test(geminiModelName(model));
}

function needsGeminiThoughtSignature(model) {
  return /^gemini-(?:(?:[3-9]|\d{2,})(?:\.\d+)?|helium)(?:-|$)/.test(geminiModelName(model));
}

function anthropicEfforts(name) {
  if (/^claude-(?:opus|sonnet)-(?:[5-9]|4[.-][7-9])|^claude-(?:[5-9]|4[.-][7-9])[.-](?:opus|sonnet)/.test(name)) {
    return MAXIMUM;
  }
  if (/^claude-(?:opus|sonnet)-4[.-]6|^claude-4[.-]6[.-](?:opus|sonnet)/.test(name)) {
    return [...STANDARD, 'max'];
  }
  if (/^claude-(?:3[.-]7|(?:opus|sonnet|haiku)-4|4)(?:[.-]|$)/.test(name)) return STANDARD;
  return [];
}

// The standard OpenAI model list does not include reasoning capabilities, so levels are
// recognised by model name. Aggregators prefix the vendor (`zai/glm-5.3`) and vary the case.
function knownEfforts(model) {
  const name = effortLookupName(model);
  const base = name.replace(/(?:-\d{4}-\d{2}-\d{2}|[-@]\d{8})$/, '');
  switch (base) {
    case 'gpt-6.3':
    case 'gpt-6.3-astra':
    case 'gpt-6.3-sol':
    case 'gpt-6.3-codex':
    case 'gpt-6.3-pro':
    case 'gpt-6.2':
    case 'gpt-6.2-astra':
    case 'gpt-6.2-sol':
    case 'gpt-6.2-codex':
    case 'gpt-6.2-pro':
    case 'gpt-6.1':
    case 'gpt-6.1-sol':
    case 'gpt-6.1-codex':
    case 'gpt-6':
    case 'gpt-6-astra':
    case 'gpt-6-codex': return MAXIMUM;
    case 'gpt-6.1-terra':
    case 'gpt-6-sol':
    case 'gpt-6-luna':
    case 'gpt-5.6':
    case 'gpt-5.6-sol':
    case 'gpt-5.6-terra':
    case 'gpt-5.6-luna': return ['none', ...MAXIMUM];
    case 'gpt-5.5':
    case 'gpt-5.4':
    case 'gpt-5.4-mini':
    case 'gpt-5.4-nano':
    case 'gpt-5.2': return ['none', ...EXTENDED];
    case 'gpt-5.4-pro':
    case 'gpt-5.2-pro': return ['medium', 'high', 'xhigh'];
    case 'gpt-5.4-codex':
    case 'gpt-5.3-codex':
    case 'gpt-5.2-codex':
    case 'gpt-5.1-codex-max': return EXTENDED;
    case 'gpt-5.1': return ['none', ...STANDARD];
    case 'gpt-5':
    case 'gpt-5-mini':
    case 'gpt-5-nano': return ['minimal', ...STANDARD];
    case 'gpt-5.1-codex':
    case 'gpt-5.1-codex-mini':
    case 'gpt-5-codex':
    case 'o1':
    case 'o1-pro':
    case 'o3':
    case 'o3-mini':
    case 'o3-pro':
    case 'o4-mini':
    case 'codex-mini-latest': return STANDARD;
    default: {
      const vendor = VENDOR_EFFORTS.find(([pattern]) => pattern.test(name))?.[1];
      if (vendor) return vendor;
      return anthropicEfforts(base);
    }
  }
}

// The user's own choice wins (an empty list means the plain model), then the levels the
// service reported, then the ones known for the model name.
function effortsFor(connection) {
  return connection.effortOverride ?? connection.reasoningEfforts ?? knownEfforts(connection.model, connection.wireApi);
}

const OPENAI_ORIGIN = 'https://api.openai.com';

function isOfficialOpenAI(connection) {
  if (!connection?.baseUrl) return false;
  try {
    return new URL(connection.baseUrl).origin === OPENAI_ORIGIN;
  } catch {
    return false;
  }
}

// The subscription only speaks Responses and the official API picks its format per request,
// so only other compatible providers let the user choose.
function wireApiChoosable(connection) {
  return connection.authType !== 'siwc' && !isOfficialOpenAI(connection);
}

function usesResponses(connection, request, effort) {
  if (connection?.authType === 'siwc') return true;
  if (!isOfficialOpenAI(connection)) return connection.wireApi === 'responses';
  return knownEfforts(connection.model).length > 0 &&
    (effort !== undefined || request.tools?.length > 0);
}

function usesAnthropic(connection) {
  return connection?.authType !== 'siwc' && !isOfficialOpenAI(connection) && connection?.wireApi === 'anthropic';
}

function usesGemini(connection) {
  return connection?.authType !== 'siwc' && !isOfficialOpenAI(connection) && connection?.wireApi === 'gemini';
}

module.exports = {
  WIRE_APIS, effortsFor, usesResponses, usesAnthropic, usesGemini, isOfficialOpenAI, wireApiChoosable,
  isOpenAIModel, isDeepSeekModel, isClaudeModel, isClaudeAdaptiveModel, providerOutputTokensOf, claudeOutputTokens, usesGeminiThinkingBudget, needsGeminiThoughtSignature,
};
