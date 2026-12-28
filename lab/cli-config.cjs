'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { normalizeBaseUrl, CACHE_PROFILES } = require('./provider-wire.cjs');
const { REASONING_EFFORTS } = require('./model-discovery.cjs');
const { SIWC_RESOURCE_URL } = require('./siwc.cjs');
const { contextTokensOf } = require('./native-models.cjs');
const { effortsFor, providerOutputTokensOf, WIRE_APIS, isOfficialOpenAI } = require('./reasoning.cjs');
const { SUBSCRIPTION_SPEEDS, supportsSpeed } = require('./subscription-speed.cjs');
const { withCliLock } = require('./cli-lock.cjs');

const CONFIG_FILE = 'connections.json';
const SPEEDS_FILE = 'connection-speeds.json';
const SPEED_FIELDS = SUBSCRIPTION_SPEEDS.map(({ field }) => field);
const FIELDS = new Set(['id', 'model', 'label', 'auth', 'baseUrl', 'apiKeyEnv', 'wireApi', 'contextTokens', 'providerOutputTokens',
  'effortOverride', 'reasoningEfforts', 'supportsImages', ...SPEED_FIELDS, 'cacheProfile', 'reviewOnly']);
const CLI_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// A ChatGPT subscription connection uses the signed-in account instead of an address and key.
const CHATGPT = 'chatgpt';

function configDirectory(env = process.env) {
  return path.resolve(env.AGY_LAB_CLI_HOME || path.join(os.homedir(), '.agy-lab-cli'));
}

function initializeCliConfig(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, CONFIG_FILE);
  const example = [{
    id: 'example',
    label: 'Example model',
    baseUrl: 'https://example.invalid/v1',
    model: 'replace-with-model-name',
    apiKeyEnv: 'AGY_LAB_MODEL_API_KEY',
  }];
  try {
    fs.writeFileSync(file, JSON.stringify(example, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`配置文件已存在：${file}`);
    throw error;
  }
  return file;
}

function parseConnection(value, index) {
  const invalid = message => new Error(`模型配置第 ${index + 1} 项${message}`);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('必须是对象。');
  for (const key of Object.keys(value)) {
    if (!FIELDS.has(key)) throw invalid(`包含不支持的字段 ${key}。`);
  }
  if (typeof value.id !== 'string' || !/^[a-z0-9]{1,12}$/.test(value.id)) {
    throw invalid('的 id 需为 1 至 12 位小写字母或数字。');
  }
  if (typeof value.model !== 'string' || !value.model.trim()) throw invalid('缺少 model。');
  const chatgpt = value.auth === CHATGPT;
  if (value.auth !== undefined && !chatgpt) throw invalid('的 auth 只支持 chatgpt。');
  if (chatgpt) {
    for (const key of ['baseUrl', 'apiKeyEnv', 'wireApi', 'cacheProfile']) {
      if (value[key] !== undefined) throw invalid(`是 ChatGPT 订阅连接，不能设置 ${key}。`);
    }
  } else if (typeof value.baseUrl !== 'string' || !value.baseUrl.trim()) {
    throw invalid('缺少 baseUrl。');
  }
  if (value.reviewOnly !== undefined) {
    if (chatgpt) throw invalid('的 reviewOnly 仅适用于第三方 API 连接。');
    if (typeof value.reviewOnly !== 'boolean') throw invalid('的 reviewOnly 需为 true 或 false。');
  }
  const connection = {
    id: value.id,
    model: value.model.trim(),
    baseUrl: chatgpt ? SIWC_RESOURCE_URL : normalizeBaseUrl(value.baseUrl.trim()),
    ...(chatgpt ? { authType: 'siwc' } : {}),
  };
  if (value.wireApi !== undefined && !WIRE_APIS.includes(value.wireApi)) {
    throw invalid('的 wireApi 只支持 chat、responses、anthropic 或 gemini。');
  }
  if ((value.wireApi === 'anthropic' || value.wireApi === 'gemini') && isOfficialOpenAI(connection)) {
    throw invalid('的官方 OpenAI 地址不支持设置此 wireApi。');
  }
  if (value.wireApi && value.wireApi !== 'chat' && !isOfficialOpenAI(connection)) connection.wireApi = value.wireApi;
  const speeds = {};
  for (const field of SPEED_FIELDS) {
    if (value[field] === undefined) continue;
    if (!supportsSpeed(connection, field)) throw invalid(`的 ${field} ${speedRestriction(field)}`);
    if (typeof value[field] !== 'boolean') throw invalid(`的 ${field} 需为 true 或 false。`);
    if (value[field]) speeds[field] = true;
  }
  if (value.label !== undefined && (typeof value.label !== 'string' || !value.label.trim())) {
    throw invalid('的 label 需为非空文字。');
  }
  if (value.apiKeyEnv !== undefined && (typeof value.apiKeyEnv !== 'string' ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.apiKeyEnv))) {
    throw invalid('的 apiKeyEnv 需为环境变量名。');
  }
  if (value.cacheProfile !== undefined && !CACHE_PROFILES.includes(value.cacheProfile)) {
    throw invalid('的 cacheProfile 只支持 auto、key-only、openai、anthropic、xai 或 off。');
  }
  if (value.contextTokens !== undefined && !contextTokensOf(value.contextTokens)) {
    throw invalid('的 contextTokens 需为 8000 至 10000000 的整数。');
  }
  if (value.providerOutputTokens !== undefined && !providerOutputTokensOf(value.providerOutputTokens)) {
    throw invalid('的 providerOutputTokens 需为 1024 至 1000000 的整数。');
  }
  if (value.supportsImages !== undefined && typeof value.supportsImages !== 'boolean') {
    throw invalid('的 supportsImages 必须是布尔值。');
  }
  for (const key of ['effortOverride', 'reasoningEfforts']) {
    const efforts = value[key];
    if (efforts !== undefined && (!Array.isArray(efforts) || efforts.some(effort => !REASONING_EFFORTS.includes(effort)) ||
        new Set(efforts).size !== efforts.length)) {
      throw invalid(`的 ${key} 包含无效或重复的推理档位。`);
    }
  }
  return {
    ...connection,
    ...speeds,
    ...(value.reviewOnly ? { reviewOnly: true } : {}),
    ...(value.label !== undefined ? { label: value.label.trim() } : {}),
    ...(value.apiKeyEnv !== undefined ? { apiKeyEnv: value.apiKeyEnv } : {}),
    ...(value.cacheProfile && value.cacheProfile !== 'auto' ? { cacheProfile: value.cacheProfile } : {}),
    ...(value.contextTokens !== undefined ? { contextTokens: contextTokensOf(value.contextTokens) } : {}),
    ...(value.providerOutputTokens !== undefined && { providerOutputTokens: value.providerOutputTokens }),
    ...(value.supportsImages !== undefined ? { supportsImages: value.supportsImages } : {}),
    ...(value.effortOverride !== undefined ? { effortOverride: [...value.effortOverride] } : {}),
    ...(value.reasoningEfforts?.length ? { reasoningEfforts: [...value.reasoningEfforts] } : {}),
  };
}

function readRows(directory) {
  const file = path.join(directory, CONFIG_FILE);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  let values;
  try {
    values = JSON.parse(raw);
  } catch {
    throw new Error(`模型配置文件不是有效的 JSON：${file}`);
  }
  if (!Array.isArray(values)) throw new Error(`模型配置文件须是 JSON 数组：${file}`);
  return values;
}

function parseRows(values) {
  const connections = values.map(parseConnection);
  if (new Set(connections.map(row => row.id)).size !== connections.length) {
    throw new Error('模型配置中的 id 不能重复。');
  }
  return connections;
}

// Rewrites the file as the user would: their own entries and fields stay as written.
function writeRows(directory, values) {
  parseRows(values);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, CONFIG_FILE);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(values, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readSpeedSettings(directory) {
  const file = path.join(directory, SPEEDS_FILE);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error(`速度配置文件不是有效的 JSON：${file}`); }
  if (parsed?.version !== 1 || !parsed.connections || typeof parsed.connections !== 'object' || Array.isArray(parsed.connections)) {
    throw new Error(`速度配置文件格式无效：${file}`);
  }
  return parsed.connections;
}

function writeSpeedSettings(directory, connections) {
  const file = path.join(directory, SPEEDS_FILE);
  if (!Object.keys(connections).length) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ version: 1, connections }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function speedRestriction(field) {
  return field === 'fastMode' ? '仅适用于 ChatGPT 订阅或 GPT API 连接。' : '仅适用于 ChatGPT 订阅连接。';
}

function setCliSpeedMode(directory, id, field, enabled) {
  if (!SPEED_FIELDS.includes(field)) throw new Error('不支持此速度设置。');
  return withCliLock(path.join(directory, CONFIG_FILE), () => {
    const values = readRows(directory);
    const connections = parseRows(values);
    const index = connections.findIndex(row => row.id === id);
    if (index < 0) throw new Error(`没有 ID 为 ${id} 的连接。`);
    if (!supportsSpeed(connections[index], field)) throw new Error(`此设置${speedRestriction(field)}`);
    const row = values[index];
    if (row.auth === CHATGPT) {
      if (enabled) row[field] = true;
      else delete row[field];
      writeRows(directory, values);
      return;
    }
    const speeds = readSpeedSettings(directory);
    const entry = speeds[id] && typeof speeds[id] === 'object' && !Array.isArray(speeds[id]) ? speeds[id] : {};
    if (enabled) entry[field] = true;
    else delete entry[field];
    if (Object.keys(entry).length) speeds[id] = entry;
    else delete speeds[id];
    if (row[field] !== undefined) {
      delete row[field];
      writeRows(directory, values);
    }
    writeSpeedSettings(directory, speeds);
  });
}

function openCliConnections(directory, env = process.env, { chatgptToken, chatgptCredentials, listChatgptAccounts } = {}) {
  const values = readRows(directory);
  const speedSettings = readSpeedSettings(directory);
  const connections = parseRows(values).map((row, index) => {
    const saved = speedSettings[row.id];
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return row;
    for (const field of SPEED_FIELDS) {
      if (values[index][field] === undefined && saved[field] === true && supportsSpeed(row, field)) row[field] = true;
    }
    return row;
  });
  const publicConnection = ({ apiKeyEnv, ...row }) => {
    // The CLI picker folds a model family only by these suffixes; others would show as separate models.
    const efforts = effortsFor(row);
    const shown = efforts.filter(effort => CLI_EFFORTS.includes(effort));
    return shown.length === efforts.length ? { ...row } : { ...row, effortOverride: shown };
  };
  const subscriptionToken = (signal, accountId) => {
    if (chatgptToken) return chatgptToken(signal, accountId);
    if (chatgptCredentials) return chatgptCredentials(signal, accountId).then(item => item.accessToken);
    throw new Error('ChatGPT 订阅不可用。');
  };
  return {
    listConnections() {
      return connections.map(publicConnection);
    },
    async getConnection(id, signal) {
      const row = connections.find(connection => connection.id === id);
      if (!row) throw new Error('该模型连接已移除。');
      if (row.authType === 'siwc') {
        if (chatgptCredentials) {
          const { accessToken, accountId, email } = await chatgptCredentials(signal);
          return {
            ...publicConnection(row),
            apiKey: accessToken,
            ...(accountId ? { siwcAccountId: accountId } : {}),
            ...(email ? { siwcAccountEmail: email } : {}),
          };
        }
        return { ...publicConnection(row), apiKey: await subscriptionToken(signal) };
      }
      const apiKey = row.apiKeyEnv ? env[row.apiKeyEnv] : '';
      if (row.apiKeyEnv && !apiKey) throw new Error(`请先设置模型密钥环境变量 ${row.apiKeyEnv}。`);
      return { ...publicConnection(row), apiKey };
    },
    chatgptToken: subscriptionToken,
    // Lazy: the keychain is only read when a pinned Compact account needs its email.
    listChatgptAccounts: listChatgptAccounts ?? (async () => []),
    credentialEnvNames() {
      return [...new Set(connections.map(row => row.apiKeyEnv).filter(Boolean))];
    },
  };
}

module.exports = { CHATGPT, configDirectory, initializeCliConfig, openCliConnections, parseRows, readRows, writeRows, setCliSpeedMode, speedRestriction };
