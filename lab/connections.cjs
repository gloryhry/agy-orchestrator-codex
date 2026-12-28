'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { app, safeStorage } = require('electron');
const { normalizeBaseUrl } = require('./provider.cjs');
const { CACHE_PROFILES, cacheProfileFor, sendsPromptCacheKey } = require('./provider-wire.cjs');
const { REASONING_EFFORTS, discoverModels: fetchModels, normalizeReasoningEfforts, providerContextTokensOf, providerOutputTokensOf } = require('./model-discovery.cjs');
const { effortsFor, WIRE_APIS, wireApiChoosable, isOfficialOpenAI } = require('./reasoning.cjs');
const { speedsFor, subscriptionSpeed, supportsSpeed } = require('./subscription-speed.cjs');

const siwc = require('./siwc.cjs');
const credentials = require('./credential-storage.cjs').credentialStorage(safeStorage);
const accounts = require('./siwc-desktop.cjs');
const { DEFAULT_CONTEXT_TOKENS, connectionLabel, contextTokensOf, initialContextTokens } = require('./native-models.cjs');

function filename() {
  return path.join(app.getPath('userData'), 'model-connections.json');
}

function records() {
  const file = filename();
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
}

function write(rows) {
  const file = filename();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(rows), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

function protocolFamily(wireApi) {
  return wireApi === 'anthropic' || wireApi === 'gemini' ? wireApi : 'openai';
}

function publicRow(row) {
  const {
    id, model, baseUrl, reasoningEfforts, effortOverride, authType,
    contextTokens, orchestratorContextTokens, wireApi, cacheProfile, orchestratorOnly, reviewOnly, supportsImages,
  } = row;
  const providerContextTokens = providerContextTokensOf(row.providerContextTokens);
  const providerOutputTokens = providerOutputTokensOf(row.providerOutputTokens);
  const result = {
    id, model, baseUrl: authType === 'siwc' ? siwc.SIWC_RESOURCE_URL : baseUrl,
    contextTokens: contextTokens || DEFAULT_CONTEXT_TOKENS,
    ...(orchestratorContextTokens != null && { orchestratorContextTokens }),
    ...(providerContextTokens !== undefined && { providerContextTokens }),
    ...(providerOutputTokens !== undefined && { providerOutputTokens }),
    ...(wireApi ? { wireApi } : {}),
    ...(cacheProfile && cacheProfile !== 'auto' && CACHE_PROFILES.includes(cacheProfile) ? { cacheProfile } : {}),
    ...(reviewOnly ? { reviewOnly: true } : orchestratorOnly ? { orchestratorOnly } : {}),
    ...(typeof supportsImages === 'boolean' ? { supportsImages } : {}),
    ...(reasoningEfforts?.length ? { reasoningEfforts } : {}),
    ...(effortOverride ? { effortOverride } : {}),
  };
  if (authType === 'siwc') result.authType = authType;
  for (const { field } of speedsFor(result)) {
    if (row[field] === true) result[field] = true;
  }
  return result;
}

function listConnections() {
  const rows = records().map(publicRow);
  // Both pickers index by label. Gateways can expose the same model on different
  // paths, which may contain private information, so use the saved connection ID.
  for (const [label, group] of Map.groupBy(rows, connectionLabel)) {
    if (group.length < 2) continue;
    const short = new Set(group.map(row => row.id.slice(0, 6))).size === group.length;
    for (const row of group) row.label = `${label} #${short ? row.id.slice(0, 6) : row.id}`;
  }
  return rows;
}

function decryptKey(key) {
  return key ? credentials.decrypt(Buffer.from(key, 'base64')) : '';
}

function sameStoredKey(saved, candidate, canReplace) {
  if (saved === candidate) return true;
  const next = decryptKey(candidate);
  try {
    return decryptKey(saved) === next;
  } catch (error) {
    if (!canReplace) throw error;
    // A newly supplied key can repair unreadable storage, with the same explicit approval as a rotation.
    return false;
  }
}

function getConnection(id) {
  const row = records().find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  if (row.authType === 'siwc') throw new Error('ChatGPT 订阅连接需要异步获取令牌。');
  const apiKey = decryptKey(row.key);
  return { ...publicRow(row), apiKey };
}

// The language server reads the catalogue at startup, so a new size applies after a restart.
function updateContextField(id, field, value) {
  const follow = field === 'orchestratorContextTokens' && value === null;
  const tokens = contextTokensOf(value);
  if (!follow && !tokens) throw new Error('上下文大小需在 8K 到 10M 之间。');
  const rows = records();
  const row = rows.find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  if (follow) delete row[field];
  else row[field] = tokens;
  write(rows);
  return publicRow(row);
}

function setContextTokens(id, value) {
  return updateContextField(id, 'contextTokens', value);
}

function setOrchestratorContextTokens(id, value) {
  return updateContextField(id, 'orchestratorContextTokens', value);
}

// What the connections window shows: the levels in effect and whether the user chose them.
function describeConnections() {
  return listConnections().map(row => {
    const speedOptions = speedsFor(row).map(({ id, field, label }) => ({ id, label, enabled: row[field] === true }));
    const effectiveWire = row.authType === 'siwc' || isOfficialOpenAI(row) ? 'responses' : row.wireApi || 'chat';
    return {
      ...row,
      efforts: effortsFor(row),
      customEfforts: Boolean(row.effortOverride),
      wireApiChoosable: wireApiChoosable(row),
      cacheProfileChoosable: row.authType !== 'siwc',
      effectiveCacheProfile: cacheProfileFor(row),
      sendsPromptCacheKey: sendsPromptCacheKey(row, effectiveWire),
      ...(speedOptions.length && { speedOptions }),
    };
  });
}

// Sets the user's own levels for a connection, in the standard order; `null` returns to the
// reported or built-in ones. Like the context size, the catalogue picks it up on restart.
function setReasoningEfforts(id, value) {
  if (value !== null && (!Array.isArray(value) || value.some(item => !REASONING_EFFORTS.includes(item)))) {
    throw new Error('推理档位无效。');
  }
  const rows = records();
  const row = rows.find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  if (value) row.effortOverride = REASONING_EFFORTS.filter(effort => value.includes(effort));
  else delete row.effortOverride;
  write(rows);
  return publicRow(row);
}

// Chooses the request format for a compatible provider; it applies from the next request.
// The subscription and the official OpenAI API keep their fixed rules.
function setWireApi(id, value) {
  if (!WIRE_APIS.includes(value)) throw new Error('接口格式无效。');
  const rows = records();
  const row = rows.find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  if (!wireApiChoosable(row)) throw new Error('该连接的接口格式不可更改。');
  if (value === 'chat') delete row.wireApi;
  else row.wireApi = value;
  write(rows);
  return publicRow(row);
}

// Chooses the prompt-cache profile for an API connection; applies from the next request.
// ChatGPT subscriptions manage their own cache routing and cannot be overridden.
function setCacheProfile(id, value) {
  if (!CACHE_PROFILES.includes(value)) throw new Error('缓存策略无效。');
  const rows = records();
  const row = rows.find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  if (row.authType === 'siwc') throw new Error('ChatGPT 订阅连接的缓存策略由系统管理，不可更改。');
  if (value === 'auto') delete row.cacheProfile;
  else row.cacheProfile = value;
  write(rows);
  return publicRow(row);
}

// Catalogue placement applies after restart. Review-only connections keep their credentials
// available to the reviewer without consuming conversation or Orchestrator model slots.
function setPlacement(id, placement) {
  if (!['all', 'orchestrator', 'review'].includes(placement)) throw new Error('模型显示位置无效。');
  const rows = records();
  const row = rows.find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  if (placement === 'review' && row.authType === 'siwc') {
    throw new Error('仅审查模式仅适用于第三方 API 连接。');
  }
  delete row.orchestratorOnly;
  delete row.reviewOnly;
  if (placement === 'review') row.reviewOnly = true;
  if (placement === 'orchestrator') row.orchestratorOnly = true;
  write(rows);
  return publicRow(row);
}

function setOrchestratorOnly(id, enabled) {
  if (typeof enabled !== 'boolean') throw new Error('模型显示位置无效。');
  return setPlacement(id, enabled ? 'orchestrator' : 'all');
}

function setImageSupport(id, enabled) {
  if (typeof enabled !== 'boolean') throw new Error('图片支持设置无效。');
  const rows = records();
  const row = rows.find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  row.supportsImages = enabled;
  write(rows);
  return publicRow(row);
}

function setSubscriptionSpeed(id, selection, enabled) {
  const speed = subscriptionSpeed(selection);
  if (!speed || typeof enabled !== 'boolean') throw new Error('速度档位设置无效。');
  const rows = records();
  const row = rows.find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  if (!supportsSpeed(row, speed.id)) throw new Error(`该连接不支持 ${speed.label} 版。`);
  if (enabled) row[speed.field] = true;
  else delete row[speed.field];
  write(rows);
  return publicRow(row);
}

function removeConnection(id) {
  write(records().filter(item => item.id !== id));
}

async function subscriptionCredentials(signal) {
  const { accountId, email, accessToken } = await accounts.getActiveCredentials(signal);
  return {
    apiKey: accessToken, siwcAccountId: accountId,
    ...(email ? { siwcAccountEmail: email } : {}),
  };
}

async function resolveConnection(id, signal) {
  const row = records().find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  if (row.authType !== 'siwc') return getConnection(id);
  return { ...publicRow(row), ...await subscriptionCredentials(signal) };
}

function activeSiwcId() {
  try { return accounts.getActiveAccount?.()?.id; } catch { return undefined; }
}

function discoveryBucket(input) {
  if (input.authType === 'siwc') return 'siwc';
  if (input.connectionId && records().find(row => row.id === input.connectionId)?.authType === 'siwc') return 'siwc';
  return 'api';
}

async function discoverModels(input, signal) {
  let connection = input;
  if (input.connectionId) {
    connection = await resolveConnection(input.connectionId, signal);
  } else if (input.authType === 'siwc') {
    connection = { authType: 'siwc', baseUrl: siwc.SIWC_RESOURCE_URL, ...await subscriptionCredentials(signal) };
  } else {
    if (input.wireApi !== undefined && !WIRE_APIS.includes(input.wireApi)) throw new Error('接口格式无效。');
    if (input.wireApi && input.wireApi !== 'chat') {
      const checked = { baseUrl: normalizeBaseUrl((input.baseUrl || '').trim()) };
      if (!wireApiChoosable(checked)) throw new Error('该连接的接口格式不可更改。');
    }
  }
  const models = await fetchModels(connection, signal);
  if (connection.authType !== 'siwc') return models;
  const { siwcAccountId } = connection;
  if (activeSiwcId() !== siwcAccountId) {
    throw new Error('当前 ChatGPT 账号已变更，请重新获取订阅模型。');
  }
  // Keep the supplying account with each selection across windows. This local
  // identifier is only for the save check, never part of a saved connection.
  return models.map(model => ({ ...model, siwcAccountId }));
}

function createDiscoveryCoordinator(discover = discoverModels, { timeoutMs = 30000 } = {}) {
  const pending = new Map();
  function abort(bucket) {
    for (const [key, controller] of pending) {
      if (bucket && key !== bucket) continue;
      controller.abort();
      pending.delete(key);
    }
  }
  return {
    async run(input) {
      const bucket = discoveryBucket(input);
      abort(bucket);
      const controller = new AbortController();
      pending.set(bucket, controller);
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
        return await discover(input, signal);
      } finally {
        if (pending.get(bucket) === controller) pending.delete(bucket);
      }
    },
    abort,
  };
}

async function confirmAndSave({ previous, rows, saved, replacements, baseUrl }, confirmReplacement) {
  const approved = await confirmReplacement({ host: new URL(baseUrl).host, models: replacements });
  if (approved !== true) return null;
  // Another window may have edited credentials or model settings while the dialog was open.
  if (!isDeepStrictEqual(records(), previous)) {
    throw new Error('确认期间模型连接已变更。本次未保存，请重新核对后再保存。');
  }
  write(rows);
  return saved;
}

function saveDiscoveredModels({ connectionId, baseUrl, apiKey, models, authType, siwcAccountId, wireApi, manual }, confirmReplacement) {
  if (!Array.isArray(models) || !models.length ||
      models.some(model => typeof model?.id !== 'string' || !model.id.trim())) {
    throw new Error('请选择要添加的模型。');
  }
  if (wireApi !== undefined && !WIRE_APIS.includes(wireApi)) throw new Error('接口格式无效。');
  const previous = records();
  const rows = previous.map(row => ({ ...row }));
  const replacements = [];
  let key;
  let isSiwc = authType === 'siwc';
  let effectiveWireApi = wireApi && wireApi !== 'chat' ? wireApi : undefined;
  if (connectionId) {
    const source = rows.find(row => row.id === connectionId);
    if (!source) throw new Error('该连接已移除，请重新选择。');
    baseUrl = source.baseUrl;
    isSiwc = source.authType === 'siwc';
    key = source.key;
    effectiveWireApi = source.wireApi;
  } else if (!isSiwc) {
    baseUrl = normalizeBaseUrl(baseUrl.trim());
    if (effectiveWireApi && !wireApiChoosable({ baseUrl })) throw new Error('该连接的接口格式不可更改。');
    if (apiKey?.trim()) {
      key = credentials.encrypt(apiKey).toString('base64');
    }
  }

  if (isSiwc) {
    const active = activeSiwcId();
    const stale = id => id !== undefined && id !== active;
    if (stale(siwcAccountId) || models.some(model => stale(model.siwcAccountId))) {
      throw new Error('当前 ChatGPT 账号已变更，请重新获取订阅模型。');
    }
    baseUrl = siwc.SIWC_RESOURCE_URL;
    key = undefined;
  }
  const canReplace = !connectionId && Boolean(key) && typeof confirmReplacement === 'function';
  const saved = [];
  const uniqueModels = new Map(models.map(model => [model.id.trim(), model]));
  for (const [model, details] of uniqueModels) {
    let row = rows.find(item => item.baseUrl === baseUrl && item.model === model && (item.authType === 'siwc') === isSiwc);
    if (!row) {
      // Leave effortOverride unset so new models default to all genuinely supported levels
      // (provider-reported reasoningEfforts or built-in knownEfforts). Refetches preserve
      // any later user override, including an explicit empty selection.
      row = { id: randomUUID(), baseUrl, model };
      if (effectiveWireApi) row.wireApi = effectiveWireApi;
      if (key) row.key = key;
      rows.push(row);
    } else if (!isSiwc) {
      if (manual || protocolFamily(effectiveWireApi) !== protocolFamily(row.wireApi)) {
        throw new Error(`模型 ${model} 已存在于此地址，请在原连接行修改接口格式或复用该连接。本次未保存。`);
      }
      if (!sameStoredKey(row.key, key, canReplace)) {
        if (!canReplace) {
          throw new Error(`模型 ${model} 已使用此地址的另一套 API 凭据。本次未保存。请复用该模型的连接，或在新连接中输入要替换的 API Key。`);
        }
        replacements.push(model);
        row.key = key;
      }
    }
    // Default to 512K unless the provider's reported maximum context is smaller;
    // a user's manual choice always survives a refetch.
    const initial = initialContextTokens(details);
    if (initial && !row.contextTokens) row.contextTokens = initial;
    const providerContextTokens = providerContextTokensOf(details.providerContextTokens);
    if (providerContextTokens !== undefined) row.providerContextTokens = providerContextTokens;
    const providerOutputTokens = providerOutputTokensOf(details.providerOutputTokens);
    if (providerOutputTokens !== undefined) row.providerOutputTokens = providerOutputTokens;
    if (row.supportsImages === undefined && typeof details.supportsImages === 'boolean') row.supportsImages = details.supportsImages;
    if (isSiwc) row.authType = 'siwc';
    const reasoningEfforts = normalizeReasoningEfforts(details.reasoningEfforts);
    if (reasoningEfforts.length) row.reasoningEfforts = reasoningEfforts;
    else delete row.reasoningEfforts;
    saved.push(publicRow(row));
  }
  if (replacements.length) return confirmAndSave({ previous, rows, saved, replacements, baseUrl }, confirmReplacement);
  write(rows);
  return saved;
}

module.exports = {
  listConnections, describeConnections, getConnection, resolveConnection, removeConnection,
  setContextTokens, setOrchestratorContextTokens,
  setReasoningEfforts, setWireApi, setCacheProfile, setPlacement, setOrchestratorOnly, setImageSupport, setSubscriptionSpeed,
  discoverModels, saveDiscoveredModels, createDiscoveryCoordinator,
};
