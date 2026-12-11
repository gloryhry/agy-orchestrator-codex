'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { REASONING_EFFORTS } = require('./model-discovery.cjs');
const { SIWC_RESOURCE_URL } = require('./siwc.cjs');
const { isAutoReviewRequest } = require('./auto-review.cjs');

const COMPACT_CONFIG_FILE = 'compact-config.json';
const DEFAULT_AUTO_COMPACT_THRESHOLD = 100;
const MIN_AUTO_COMPACT_THRESHOLD = 1;
const MAX_AUTO_COMPACT_THRESHOLD = 10000;
const ACCOUNT_ID_RE = /^(?:default|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
const COUNTABLE_REQUEST_TYPES = new Set(['agent', 'plan', 'chat', 'custom_agent']);

function defaultCompactConfig() {
  return {
    mode: 'default',
    autoCompactEnabled: false,
    autoCompactThreshold: DEFAULT_AUTO_COMPACT_THRESHOLD,
  };
}

function parseCompactConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !['default', 'connection'].includes(value.mode)) {
    throw new Error('Compact 配置无效。');
  }
  const autoCompactEnabled = value.autoCompactEnabled === undefined ? false : value.autoCompactEnabled;
  if (typeof autoCompactEnabled !== 'boolean') throw new Error('Compact 自动开关无效。');
  const threshold = value.autoCompactThreshold === undefined
    ? DEFAULT_AUTO_COMPACT_THRESHOLD : value.autoCompactThreshold;
  if (!Number.isInteger(threshold) || threshold < MIN_AUTO_COMPACT_THRESHOLD || threshold > MAX_AUTO_COMPACT_THRESHOLD) {
    throw new Error(`Compact 自动触发轮次需为 ${MIN_AUTO_COMPACT_THRESHOLD} 至 ${MAX_AUTO_COMPACT_THRESHOLD} 的整数。`);
  }
  const base = { autoCompactEnabled, autoCompactThreshold: threshold };
  if (value.mode === 'default') return { mode: 'default', ...base };

  if (typeof value.connectionId !== 'string' || !value.connectionId.trim()) {
    throw new Error('请选择用于 Compact 的模型连接。');
  }
  const accountId = value.accountId === '' || value.accountId == null ? null : value.accountId;
  if (accountId !== null && (typeof accountId !== 'string' || !ACCOUNT_ID_RE.test(accountId))) {
    throw new Error('指定的 ChatGPT 账号 ID 无效。');
  }
  const effort = value.effort === '' || value.effort == null ? null : value.effort;
  if (effort !== null && !REASONING_EFFORTS.includes(effort)) throw new Error('Compact 推理档位无效。');
  return { mode: 'connection', connectionId: value.connectionId.trim(), accountId, effort, ...base };
}

function readCompactConfig(directory) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(directory, COMPACT_CONFIG_FILE), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return defaultCompactConfig();
    throw error;
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('Compact 配置文件不是有效的 JSON，请重新设置或修复 compact-config.json。');
  }
  return parseCompactConfig(value);
}

function writeCompactConfig(directory, value, withLock) {
  const config = parseCompactConfig(value);
  const file = path.join(directory, COMPACT_CONFIG_FILE);
  const write = () => {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    return config;
  };
  return withLock ? withLock(file, write) : write();
}

function hasCompactConfigActive(directory) {
  try {
    const config = readCompactConfig(directory);
    return config.mode !== 'default' || config.autoCompactEnabled;
  } catch {
    return true;
  }
}

function instructionText(instruction) {
  if (typeof instruction === 'string') return instruction;
  if (Array.isArray(instruction?.parts)) {
    return instruction.parts.map(part => typeof part?.text === 'string' ? part.text : '').join('\n');
  }
  return '';
}

function contentText(content) {
  if (!Array.isArray(content?.parts)) return '';
  return content.parts.map(part => typeof part?.text === 'string' ? part.text : '').join('\n');
}

function isCompactRequest(envelope, { geminiRest = false } = {}) {
  if (!geminiRest) return envelope?.requestType === 'checkpoint';
  const request = envelope?.request || envelope;
  const system = instructionText(request?.systemInstruction);
  if (/You provide clear,\s*detailed,\s*and accurate summaries of conversations\.\s*When asked,\s*you focus on outlining the USER's main goals/i.test(system)) {
    return true;
  }
  const contents = Array.isArray(request?.contents) ? request.contents : [];
  const lastUser = [...contents].reverse().find(content => content?.role === 'user');
  const text = contentText(lastUser).replace(/\s+/g, ' ');
  return /write a continuation summary/i.test(text) && /future context window/i.test(text) &&
    /do not call any tools/i.test(text);
}

function isCountableConversationRequest(envelope, { geminiRest = false } = {}) {
  if (isCompactRequest(envelope, { geminiRest })) return false;
  if (isAutoReviewRequest(envelope?.request || envelope)) return false;
  if (!geminiRest && typeof envelope?.requestType === 'string' && envelope.requestType) {
    return COUNTABLE_REQUEST_TYPES.has(envelope.requestType);
  }
  return true;
}

function createCompactController({
  directory, listConnections, getConnection, getChatgptAccessToken, listChatgptAccounts, withLock,
}) {
  async function resolve(signal, overrideConfig) {
    signal?.throwIfAborted();
    const config = overrideConfig === undefined ? readCompactConfig(directory) : parseCompactConfig(overrideConfig);
    if (config.mode !== 'connection') return null;
    const row = listConnections().find(item => item.id === config.connectionId);
    if (!row) throw new Error('指定的 Compact 模型连接已移除，请重新选择或切回原版默认。');
    let connection;
    let targetKey = `connection:${row.id}`;
    if (row.authType === 'siwc' && config.accountId) {
      if (!getChatgptAccessToken) throw new Error('ChatGPT 订阅不可用。');
      const apiKey = await getChatgptAccessToken(signal, config.accountId);
      let account;
      try { account = (await listChatgptAccounts?.()).find(item => item.id === config.accountId); } catch { /* optional */ }
      const email = account?.account?.email || account?.email;
      connection = {
        ...row, baseUrl: SIWC_RESOURCE_URL, authType: 'siwc', apiKey,
        siwcAccountId: config.accountId,
        ...(email ? { siwcAccountEmail: email } : {}),
      };
      targetKey += `:account:${config.accountId}`;
    } else {
      connection = await getConnection(row.id, signal);
      if (row.authType === 'siwc') targetKey += ':account:active';
    }
    return {
      config, targetKey, connection,
      variant: {
        id: `agy-compact-${row.id}`,
        label: `${connection.model}（Compact）`,
        connectionId: row.id,
        ...(config.effort ? { effort: config.effort } : {}),
      },
    };
  }
  return {
    read: () => readCompactConfig(directory),
    write: value => writeCompactConfig(directory, value, withLock),
    isActive: () => hasCompactConfigActive(directory),
    isModelOverrideActive() {
      try { return readCompactConfig(directory).mode === 'connection'; } catch { return true; }
    },
    autoCompactSettings() {
      try {
        const config = readCompactConfig(directory);
        return { enabled: config.autoCompactEnabled, threshold: config.autoCompactThreshold };
      } catch {
        return { enabled: false, threshold: DEFAULT_AUTO_COMPACT_THRESHOLD };
      }
    },
    resolve,
  };
}

module.exports = {
  ACCOUNT_ID_RE, COMPACT_CONFIG_FILE, COUNTABLE_REQUEST_TYPES,
  DEFAULT_AUTO_COMPACT_THRESHOLD, MAX_AUTO_COMPACT_THRESHOLD, MIN_AUTO_COMPACT_THRESHOLD,
  defaultCompactConfig, parseCompactConfig, readCompactConfig, writeCompactConfig, hasCompactConfigActive,
  isCompactRequest, isCountableConversationRequest, createCompactController,
};
