'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { REASONING_EFFORTS } = require('./model-discovery.cjs');
const { SIWC_RESOURCE_URL } = require('./siwc.cjs');

const AUTO_REVIEW_FILE = 'auto-review.json';
const CODEX_AUTO_REVIEW_MODEL = 'codex-auto-review';
const CODEX_REVIEW_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const ACCOUNT_ID_RE = /^(?:default|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

// Match the host's adjudicator protocol, never a model ID or text from user history alone.
function isAutoReviewRequest(request) {
  if (!Array.isArray(request?.tools)) return false;
  const verdictTool = request.tools.some(group => Array.isArray(group?.functionDeclarations) &&
    group.functionDeclarations.some(tool => tool?.name === 'submit_verdict' &&
      /^boolean$/i.test(tool.parameters?.properties?.reversible?.type || '')));
  if (!verdictTool) return false;
  const instruction = request.systemInstruction;
  const text = typeof instruction === 'string' ? instruction
    : Array.isArray(instruction?.parts) ? instruction.parts.map(part => typeof part?.text === 'string' ? part.text : '').join('\n') : '';
  return /command safety adjudicator/i.test(text);
}

function parseAutoReviewConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !['default', 'chatgpt', 'connection'].includes(value.mode)) {
    throw new Error('Auto 审查配置无效。');
  }
  const effort = value.effort === '' || value.effort == null ? null : value.effort;
  if (effort !== null && !REASONING_EFFORTS.includes(effort)) throw new Error('Auto 审查推理档位无效。');
  if (value.mode === 'default') return { mode: 'default' };
  if (value.mode === 'chatgpt') {
    const accountId = value.accountId === '' || value.accountId == null ? null : value.accountId;
    if (accountId !== null && (typeof accountId !== 'string' || !ACCOUNT_ID_RE.test(accountId))) {
      throw new Error('指定的 ChatGPT 账号 ID 无效。');
    }
    return { mode: 'chatgpt', accountId, effort };
  }
  if (typeof value.connectionId !== 'string' || !value.connectionId.trim()) {
    throw new Error('请选择用于 Auto 审查的第三方模型连接。');
  }
  return { mode: 'connection', connectionId: value.connectionId.trim(), effort };
}

function readAutoReviewConfig(directory) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(directory, AUTO_REVIEW_FILE), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { mode: 'default' };
    throw error;
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('Auto 审查配置文件不是有效的 JSON，请重新设置或修复 auto-review.json。');
  }
  return parseAutoReviewConfig(value);
}

function writeAutoReviewConfig(directory, value, withLock) {
  const config = parseAutoReviewConfig(value);
  const file = path.join(directory, AUTO_REVIEW_FILE);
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

function hasAutoReviewOverride(directory) {
  try {
    return readAutoReviewConfig(directory).mode !== 'default';
  } catch {
    // Keep a broken override on the local route, where resolution fails closed.
    return true;
  }
}

function createAutoReviewController({ directory, listConnections, getConnection, getChatgptAccessToken, withLock }) {
  async function resolve(signal, overrideConfig) {
    signal?.throwIfAborted();
    const config = overrideConfig === undefined ? readAutoReviewConfig(directory) : parseAutoReviewConfig(overrideConfig);
    if (config.mode === 'default') return null;
    if (config.mode === 'chatgpt') {
      if (!getChatgptAccessToken) throw new Error('ChatGPT 订阅不可用。');
      const apiKey = await getChatgptAccessToken(signal, config.accountId ?? undefined);
      const targetKey = `chatgpt:${config.accountId || 'active'}`;
      const connectionId = `auto-review:${targetKey}`;
      return {
        config, targetKey,
        connection: { id: connectionId, model: CODEX_AUTO_REVIEW_MODEL, baseUrl: SIWC_RESOURCE_URL, authType: 'siwc', apiKey },
        variant: {
          id: 'agy-auto-review-chatgpt', label: 'ChatGPT 订阅 · codex-auto-review', connectionId,
          ...(config.effort ? { effort: config.effort } : {}),
        },
      };
    }
    const row = listConnections().find(item => item.id === config.connectionId);
    if (!row) throw new Error('指定的 Auto 审查模型连接已移除，请重新选择或切回原版默认。');
    if (row.authType === 'siwc') throw new Error('第三方 API 审查模式仅支持非 ChatGPT 连接。');
    const connection = await getConnection(row.id, signal);
    return {
      config, targetKey: `connection:${row.id}`, connection,
      variant: {
        id: `agy-auto-review-${row.id}`, label: `${connection.model}（Auto 审查）`, connectionId: row.id,
        ...(config.effort ? { effort: config.effort } : {}),
      },
    };
  }
  return {
    isActive: () => hasAutoReviewOverride(directory),
    read: () => readAutoReviewConfig(directory),
    write: value => writeAutoReviewConfig(directory, value, withLock),
    resolve,
  };
}

module.exports = {
  AUTO_REVIEW_FILE, CODEX_AUTO_REVIEW_MODEL, CODEX_REVIEW_EFFORTS,
  isAutoReviewRequest, parseAutoReviewConfig, readAutoReviewConfig, writeAutoReviewConfig,
  hasAutoReviewOverride, createAutoReviewController,
};
