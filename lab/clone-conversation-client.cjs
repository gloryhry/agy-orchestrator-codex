'use strict';

// Loopback client for native product.v1.ConversationService and transcript helpers.
// Pure Node module: no Electron or CLI imports.
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const VALID_CONV_ID = /^[a-zA-Z0-9_-]{4,128}$/;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TAIL_BYTES = 256 * 1024;
const MAX_TEXT_LEN = 800;

function validateLoopbackUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error('无效的本地语言服务地址。'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error('ConversationService 仅允许访问本机回环地址。');
  }
  return parsed;
}

function resolveEndpoint(endpoint) {
  if (typeof endpoint === 'string') {
    const parsed = validateLoopbackUrl(endpoint);
    return { baseUrl: parsed.origin, csrfToken: '' };
  }
  if (!endpoint || typeof endpoint !== 'object') throw new Error('缺少本地语言服务端点。');
  const origin = String(endpoint.origin || 'http://127.0.0.1').replace(/\/+$/, '');
  const port = Number(endpoint.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('无效的语言服务端口。');
  const parsed = validateLoopbackUrl(`${origin}:${port}`);
  return { baseUrl: parsed.origin, csrfToken: typeof endpoint.csrfToken === 'string' ? endpoint.csrfToken : '' };
}

function defaultHttpPost(urlString, { headers, body, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const target = validateLoopbackUrl(urlString);
    const mod = target.protocol === 'https:' ? https : http;
    const req = mod.request(target, { method: 'POST', headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        text: Buffer.concat(chunks).toString('utf8'),
        contentType: String(res.headers['content-type'] || ''),
      }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('语言服务请求超时。')));
    req.on('error', reject);
    if (signal) {
      if (signal.aborted) { req.destroy(new Error('请求已取消。')); return; }
      signal.addEventListener('abort', () => req.destroy(new Error('请求已取消。')), { once: true });
    }
    req.end(body);
  });
}

async function callConversationMethod(endpoint, method, payload = {}, options = {}) {
  const { baseUrl, csrfToken } = resolveEndpoint(endpoint);
  const url = `${baseUrl}/product.v1.ConversationService/${method}`;
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(body)),
    'Connect-Protocol-Version': '1',
    ...(csrfToken ? { 'x-antigravity-csrf-token': csrfToken } : {}),
  };
  const requestFn = options.requestFn || defaultHttpPost;
  const response = await requestFn(url, {
    method: 'POST',
    headers,
    body,
    signal: options.signal,
    timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
  });
  if (response.status < 200 || response.status >= 300) {
    let detail = response.text || '';
    try { detail = JSON.parse(response.text)?.message || detail; } catch { /* raw */ }
    throw new Error(`ConversationService/${method} 失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`);
  }
  if (!response.text) return {};
  try { return JSON.parse(response.text); } catch { throw new Error(`ConversationService/${method} 返回了无效 JSON。`); }
}

function createConversation(endpoint, options = {}) {
  const payload = {};
  for (const key of ['projectId', 'environmentId', 'title', 'model', 'tags', 'prompt']) {
    if (options[key] !== undefined && options[key] !== null) payload[key] = options[key];
  }
  return callConversationMethod(endpoint, 'CreateConversation', payload, options).then(res => res.conversation || res);
}

function listConversations(endpoint, options = {}) {
  const payload = {
    pageSize: options.pageSize || 20,
    includeArchived: Boolean(options.includeArchived),
  };
  if (options.pageToken) payload.pageToken = options.pageToken;
  if (options.projectId) payload.projectId = options.projectId;
  if (options.parentConversationId !== undefined) payload.parentConversationId = options.parentConversationId;
  if (Array.isArray(options.tags) && options.tags.length) payload.tags = options.tags;
  return callConversationMethod(endpoint, 'ListConversations', payload, options);
}

function getConversation(endpoint, conversationId, options = {}) {
  return callConversationMethod(endpoint, 'GetConversation', { conversationId }, options);
}

function updateConversation(endpoint, { conversationId, annotations }, options = {}) {
  return callConversationMethod(endpoint, 'UpdateConversation', { conversationId, annotations }, options);
}

function deleteConversation(endpoint, conversationId, options = {}) {
  return callConversationMethod(endpoint, 'DeleteConversation', { conversationId }, options);
}

function compactTranscriptText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.slice(0, MAX_TEXT_LEN);
  if (Array.isArray(value)) {
    const joined = value.map(item => compactTranscriptText(item?.text ?? item?.content ?? item)).filter(Boolean).join('\n');
    return joined.slice(0, MAX_TEXT_LEN);
  }
  if (typeof value === 'object') return JSON.stringify(value).slice(0, MAX_TEXT_LEN);
  return String(value).slice(0, MAX_TEXT_LEN);
}

function readTranscriptTail(appDir, conversationId, maxEntries = 12) {
  if (!VALID_CONV_ID.test(String(conversationId || ''))) return [];
  const file = path.join(appDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  let stat;
  try { stat = fs.statSync(file); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (!stat.isFile() || stat.size <= 0) return [];
  const length = Math.min(stat.size, MAX_TAIL_BYTES);
  const start = stat.size - length;
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buffer, 0, length, start); } finally { fs.closeSync(fd); }
  const lines = buffer.toString('utf8').split(/\r?\n/);
  if (start > 0) lines.shift();
  const entries = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (!parsed || typeof parsed !== 'object') continue;
    const role = String(parsed.role || parsed.type || parsed.source || 'entry');
    const text = compactTranscriptText(
      parsed.text ?? parsed.content ?? parsed.message ?? parsed.output ?? parsed.response ?? parsed.summary ?? '',
    );
    entries.push({ role, text });
  }
  return entries.slice(-Math.max(1, maxEntries));
}

module.exports = {
  isLoopbackEndpoint: endpoint => { try { resolveEndpoint(endpoint); return true; } catch { return false; } },
  createConversation,
  listConversations,
  getConversation,
  updateConversation,
  deleteConversation,
  readTranscriptTail,
  VALID_CONV_ID,
};
