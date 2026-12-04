'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { app, safeStorage } = require('electron');
const { normalizeBaseUrl } = require('./provider.cjs');
const { REASONING_EFFORTS, discoverModels: fetchModels, normalizeReasoningEfforts } = require('./model-discovery.cjs');
const { effortsFor, wireApiChoosable } = require('./reasoning.cjs');
const { SUBSCRIPTION_SPEEDS, subscriptionSpeed } = require('./subscription-speed.cjs');

const siwc = require('./siwc.cjs');
const credentials = require('./credential-storage.cjs').credentialStorage(safeStorage);
const accounts = require('./siwc-desktop.cjs');
const { DEFAULT_CONTEXT_TOKENS, contextTokensOf } = require('./native-models.cjs');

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

function publicRow(row) {
  const { id, model, baseUrl, reasoningEfforts, effortOverride, authType, contextTokens, wireApi, orchestratorOnly } = row;
  const result = {
    id, model, baseUrl: authType === 'siwc' ? siwc.SIWC_RESOURCE_URL : baseUrl,
    contextTokens: contextTokens || DEFAULT_CONTEXT_TOKENS,
    ...(wireApi ? { wireApi } : {}),
    ...(orchestratorOnly ? { orchestratorOnly } : {}),
    ...(reasoningEfforts?.length ? { reasoningEfforts } : {}),
    ...(effortOverride ? { effortOverride } : {}),
  };
  if (authType === 'siwc') {
    result.authType = authType;
    for (const { field } of SUBSCRIPTION_SPEEDS) {
      if (row[field] === true) result[field] = true;
    }
  }
  return result;
}

function listConnections() {
  return records().map(publicRow);
}

function getConnection(id) {
  const row = records().find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  if (row.authType === 'siwc') throw new Error('ChatGPT 订阅连接需要异步获取令牌。');
  const apiKey = row.key ? credentials.decrypt(Buffer.from(row.key, 'base64')) : '';
  return { ...publicRow(row), apiKey };
}

// The language server reads the catalogue at startup, so a new size applies after a restart.
function setContextTokens(id, value) {
  const contextTokens = contextTokensOf(value);
  if (!contextTokens) throw new Error('上下文大小需在 8K 到 10M 之间。');
  const rows = records();
  const row = rows.find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  row.contextTokens = contextTokens;
  write(rows);
  return publicRow(row);
}

// What the connections window shows: the levels in effect and whether the user chose them.
function describeConnections() {
  return listConnections().map(row => ({
    ...row, efforts: effortsFor(row), customEfforts: Boolean(row.effortOverride), wireApiChoosable: wireApiChoosable(row),
    ...(row.authType === 'siwc' && {
      speedOptions: SUBSCRIPTION_SPEEDS.map(({ id, field, label }) => ({ id, label, enabled: row[field] === true })),
    }),
  }));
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
  if (value !== 'chat' && value !== 'responses') throw new Error('接口格式无效。');
  const rows = records();
  const row = rows.find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  if (!wireApiChoosable(row)) throw new Error('该连接的接口格式不可更改。');
  if (value === 'responses') row.wireApi = value;
  else delete row.wireApi;
  write(rows);
  return publicRow(row);
}

// Offers a model as an Orchestrator role only, without listing it in the conversation picker.
// The catalogue picks it up on restart.
function setOrchestratorOnly(id, enabled) {
  if (typeof enabled !== 'boolean') throw new Error('模型显示位置无效。');
  const rows = records();
  const row = rows.find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  if (enabled) row.orchestratorOnly = true;
  else delete row.orchestratorOnly;
  write(rows);
  return publicRow(row);
}

function setSubscriptionSpeed(id, selection, enabled) {
  const speed = subscriptionSpeed(selection);
  if (!speed || typeof enabled !== 'boolean') throw new Error('速度档位设置无效。');
  const rows = records();
  const row = rows.find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  if (row.authType !== 'siwc') throw new Error('此设置仅适用于 ChatGPT 订阅连接。');
  if (enabled) row[speed.field] = true;
  else delete row[speed.field];
  write(rows);
  return publicRow(row);
}

function removeConnection(id) {
  write(records().filter(item => item.id !== id));
}

async function resolveConnection(id, signal) {
  const row = records().find(item => item.id === id);
  if (!row) throw new Error('该连接已移除。');
  if (row.authType !== 'siwc') return getConnection(id);
  return { ...publicRow(row), apiKey: await accounts.getAccessToken(signal) };
}

async function discoverModels(input, signal) {
  const connection = input.connectionId ? await resolveConnection(input.connectionId, signal)
    : input.authType === 'siwc' ? { authType: 'siwc', baseUrl: siwc.SIWC_RESOURCE_URL, apiKey: await accounts.getAccessToken(signal) } : input;
  return fetchModels(connection, signal);
}

function saveDiscoveredModels({ connectionId, baseUrl, apiKey, models, authType }) {
  if (!Array.isArray(models) || !models.length ||
      models.some(model => typeof model?.id !== 'string' || !model.id.trim())) {
    throw new Error('请选择要添加的模型。');
  }
  const rows = records();
  let key;
  let isSiwc = authType === 'siwc';
  if (connectionId) {
    const source = rows.find(row => row.id === connectionId);
    if (!source) throw new Error('该连接已移除，请重新选择。');
    baseUrl = source.baseUrl;
    isSiwc = source.authType === 'siwc';
    key = source.key;
  } else if (!isSiwc) {
    baseUrl = normalizeBaseUrl(baseUrl.trim());
    if (apiKey) {
      key = credentials.encrypt(apiKey).toString('base64');
    }
  }

  if (isSiwc) { baseUrl = siwc.SIWC_RESOURCE_URL; key = undefined; }
  const saved = [];
  const uniqueModels = new Map(models.map(model => [model.id.trim(), model]));
  for (const [model, details] of uniqueModels) {
    let row = rows.find(item => item.baseUrl === baseUrl && item.model === model && (item.authType === 'siwc') === isSiwc);
    if (!row) {
      row = { id: randomUUID(), baseUrl, model };
      rows.push(row);
    }
    // A size the service reports fills only an unset one, so a user's choice survives a refetch.
    const reported = contextTokensOf(details.contextTokens);
    if (reported && !row.contextTokens) row.contextTokens = reported;
    if (isSiwc) row.authType = 'siwc';
    if (key) row.key = key;
    else delete row.key;
    const reasoningEfforts = normalizeReasoningEfforts(details.reasoningEfforts);
    if (reasoningEfforts.length) row.reasoningEfforts = reasoningEfforts;
    else delete row.reasoningEfforts;
    saved.push(publicRow(row));
  }
  write(rows);
  return saved;
}

module.exports = {
  listConnections, describeConnections, getConnection, resolveConnection, removeConnection, setContextTokens,
  setReasoningEfforts, setWireApi, setOrchestratorOnly, setSubscriptionSpeed,
  discoverModels, saveDiscoveredModels,
};
