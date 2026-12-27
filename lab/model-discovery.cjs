'use strict';
const { providerOutputTokensOf } = require('./reasoning.cjs');
const { proxyFetch } = require('./proxy-transport.cjs');

const { normalizeBaseUrl, clientHeaders } = require('./provider-wire.cjs');
const { anthropicBaseUrl, ANTHROPIC_VERSION } = require('./anthropic.cjs');
const { geminiBaseUrl } = require('./gemini.cjs');

const { SIWC_RESOURCE_URL, formatSiwcError } = require('./siwc.cjs');

const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const DISCOVERY_MAX_PAGES = 10;

function normalizeReasoningEfforts(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .map(item => (typeof item === 'string' ? item : (item && typeof item === 'object' && typeof item.effort === 'string' ? item.effort : '')))
    .map(item => item.trim().toLowerCase())
    .filter(effort => REASONING_EFFORTS.includes(effort)))];
}

function reportedReasoningEfforts(model) {
  for (const value of [
    model.supported_reasoning_efforts,
    model.reasoning_efforts,
    model.supported_reasoning_levels,
    model.thinking?.levels,
  ]) {
    const efforts = normalizeReasoningEfforts(value);
    if (efforts.length) return efforts;
  }
  return [];
}

function providerContextTokensOf(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function reportedOutput(model) {
  const outputTokens = [
    model.max_output_tokens,
    model.max_completion_tokens,
    model.top_provider?.max_completion_tokens,
  ].find(providerOutputTokensOf);
  return outputTokens !== undefined ? { providerOutputTokens: outputTokens } : {};
}

// Use the ordinary window as the connection's initial setting. Keep any separately
// reported maximum for a planner-driven execution window, such as Codex's larger override.
function reportedContext(model) {
  const { context_window, context_length, max_context_window, max_context_length } = model;
  const contextTokens = [context_window, context_length, max_context_length].find(providerContextTokensOf);
  const providerContextTokens = [max_context_window, max_context_length, contextTokens].find(providerContextTokensOf);
  return {
    ...(contextTokens !== undefined && { contextTokens }),
    ...(providerContextTokens !== undefined && { providerContextTokens }),
  };
}

function reportedImageSupport(model) {
  if (typeof model.supports_vision === 'boolean') return { supportsImages: model.supports_vision };
  const modalities = model.input_modalities ?? model.architecture?.input_modalities;
  return Array.isArray(modalities) ? { supportsImages: modalities.includes('image') } : {};
}

async function discoverAnthropicModels({ baseUrl, apiKey }, signal) {
  const models = new Map();
  let afterId;
  for (let page = 0; page < DISCOVERY_MAX_PAGES; page++) {
    const url = new URL(`${anthropicBaseUrl(baseUrl.trim())}/models`);
    url.searchParams.set('limit', '1000');
    if (afterId) url.searchParams.set('after_id', afterId);
    const headers = {
      accept: 'application/json',
      'anthropic-version': ANTHROPIC_VERSION,
      ...clientHeaders({ baseUrl, wireApi: 'anthropic' }),
    };
    if (apiKey) headers['x-api-key'] = apiKey;
    const response = await proxyFetch(url.href, { headers, signal, redirect: 'error' });
    if (!response.ok) throw new Error(`获取模型失败：服务返回 HTTP ${response.status}`);
    const result = await response.json();
    if (!Array.isArray(result?.data)) throw new Error('服务返回的模型列表格式不受支持。');
    for (const model of result.data) {
      if (typeof model?.id !== 'string' || !model.id.trim() || model.id.length > 200 || models.has(model.id)) continue;
      const rawName = typeof model.display_name === 'string' ? model.display_name.trim() : '';
      const displayName = rawName.length <= 200 ? rawName : '';
      const reasoningEfforts = reportedReasoningEfforts(model);
      const context = reportedContext(model);
      const contextTokens = context.contextTokens ?? providerContextTokensOf(model.max_input_tokens);
      const providerContextTokens = context.providerContextTokens ?? providerContextTokensOf(model.max_input_tokens);
      const imageInput = model.capabilities?.image_input?.supported;
      const imageSupport = typeof imageInput === 'boolean' ? { supportsImages: imageInput } : reportedImageSupport(model);
      const providerOutputTokens = [model.max_tokens, model.max_output_tokens, model.max_completion_tokens].find(providerOutputTokensOf);
      models.set(model.id, {
        id: model.id,
        ...(displayName ? { displayName } : {}),
        ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(providerContextTokens !== undefined ? { providerContextTokens } : {}),
        ...(providerOutputTokens !== undefined ? { providerOutputTokens } : {}),
        ...imageSupport,
      });
    }
    if (!result.has_more || typeof result.last_id !== 'string' || !result.last_id || result.last_id === afterId) break;
    afterId = result.last_id;
  }
  return [...models.values()].sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true }));
}

async function discoverGeminiModels({ baseUrl, apiKey }, signal) {
  const models = new Map();
  let pageToken;
  for (let page = 0; page < DISCOVERY_MAX_PAGES; page++) {
    const url = new URL(`${geminiBaseUrl(baseUrl.trim())}/models`);
    url.searchParams.set('pageSize', '1000');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const headers = {
      accept: 'application/json',
      ...clientHeaders({ baseUrl, wireApi: 'gemini' }),
    };
    if (apiKey) headers['x-goog-api-key'] = apiKey;
    const response = await proxyFetch(url.href, { headers, signal, redirect: 'error' });
    if (!response.ok) throw new Error(`获取模型失败：服务返回 HTTP ${response.status}`);
    const result = await response.json();
    if (!Array.isArray(result?.models) ||
        (result.models.length > 0 && result.models.every(model => typeof model?.name !== 'string'))) {
      throw new Error('服务返回的模型列表格式不受支持。');
    }
    for (const model of result.models) {
      if (typeof model?.name !== 'string') continue;
      const id = model.name.trim().replace(/^models\//, '');
      if (!id || id.length > 200 || models.has(id)) continue;
      if (Array.isArray(model.supportedGenerationMethods) &&
          !model.supportedGenerationMethods.some(method => method === 'generateContent' || method === 'streamGenerateContent')) {
        continue;
      }
      const rawName = typeof model.displayName === 'string' ? model.displayName.trim() : '';
      const displayName = rawName.length <= 200 ? rawName : '';
      const reasoningEfforts = reportedReasoningEfforts(model);
      const contextTokens = providerContextTokensOf(model.inputTokenLimit);
      const providerOutputTokens = providerOutputTokensOf(model.outputTokenLimit);
      models.set(id, {
        id,
        ...(displayName ? { displayName } : {}),
        ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(contextTokens !== undefined ? { providerContextTokens: contextTokens } : {}),
        ...(providerOutputTokens !== undefined ? { providerOutputTokens } : {}),
        ...reportedImageSupport(model),
      });
    }
    if (typeof result.nextPageToken !== 'string' || !result.nextPageToken || result.nextPageToken === pageToken) break;
    pageToken = result.nextPageToken;
  }
  return [...models.values()].sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true }));
}

async function discoverModels({ baseUrl, apiKey, authType, wireApi }, signal) {
  if (authType !== 'siwc' && wireApi === 'anthropic') return discoverAnthropicModels({ baseUrl, apiKey }, signal);
  if (authType !== 'siwc' && wireApi === 'gemini') return discoverGeminiModels({ baseUrl, apiKey }, signal);
  const url = (authType === 'siwc' ? SIWC_RESOURCE_URL : normalizeBaseUrl(baseUrl.trim())) + '/models';
  const headers = { accept: 'application/json', ...clientHeaders({ baseUrl, authType }) };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const response = await proxyFetch(url, { headers, signal, redirect: 'error' });
  if (authType === 'siwc') {
    const body = await response.json().catch(() => null);
    if (!response.ok) throw formatSiwcError(body, response.status);
    if (!Array.isArray(body?.models)) throw new Error('ChatGPT 订阅返回的模型列表格式不受支持。');
    const entries = new Map();
    for (const model of body.models) {
      if (model?.visibility !== 'list' || typeof model.slug !== 'string' || !model.slug.trim() || model.slug.length > 200 || entries.has(model.slug)) continue;
      const displayName = typeof model.display_name === 'string' && model.display_name.length <= 200 ? model.display_name.trim() : '';
      const reasoningEfforts = reportedReasoningEfforts(model);
      entries.set(model.slug, {
        id: model.slug, ...(displayName ? { displayName } : {}),
        ...(reasoningEfforts.length ? { reasoningEfforts } : {}), ...reportedContext(model), ...reportedOutput(model), ...reportedImageSupport(model),
      });
    }
    return [...entries.values()].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  }
  if (!response.ok) throw new Error(`获取模型失败：服务返回 HTTP ${response.status}`);
  const result = await response.json();
  if (!Array.isArray(result.data)) throw new Error('服务返回的模型列表格式不受支持。');
  const models = new Map();
  for (const model of result.data) {
    if (typeof model?.id !== 'string' || !model.id.trim() || models.has(model.id)) continue;
    const reasoningEfforts = reportedReasoningEfforts(model);
    models.set(model.id, {
      id: model.id, ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
      ...reportedContext(model), ...reportedOutput(model), ...reportedImageSupport(model),
    });
  }
  return [...models.values()].sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true }));
}

module.exports = { REASONING_EFFORTS, discoverModels, normalizeReasoningEfforts, providerContextTokensOf, providerOutputTokensOf };
