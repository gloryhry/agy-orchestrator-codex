'use strict';

// Zero-dependency Feishu/Lark adapter: Custom Bot Webhook (signed) and Open App event/message API.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const http = require('node:http');

const FEISHU_BASE = 'https://open.feishu.cn';
const ALLOWED_WEBHOOK_SUFFIXES = ['.feishu.cn', '.larksuite.com'];
const MAX_SEEN_EVENTS = 512;
const MAX_BODY_BYTES = 256 * 1024;

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function validateWebhookUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(String(rawUrl || '')); } catch { throw new Error('无效的飞书 Webhook 地址。'); }
  if (parsed.protocol !== 'https:') throw new Error('飞书 Webhook 必须使用 HTTPS。');
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_WEBHOOK_SUFFIXES.some(suffix => host === suffix.slice(1) || host.endsWith(suffix))) {
    throw new Error('飞书 Webhook 域名必须属于飞书或 Lark 官方域名。');
  }
  return parsed.toString();
}

function signFeishuWebhook(timestamp, secret) {
  const stringToSign = `${timestamp}\n${secret}`;
  return crypto.createHmac('sha256', stringToSign).update('').digest('base64');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}

function sendHttpJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function createFeishuAdapter({
  mode = 'webhook',
  webhookUrl = '',
  secret = '',
  appId = '',
  appSecret = '',
  verificationToken = '',
  listenPort = 0,
  fetchFn = globalThis.fetch,
  onMessage,
  onStatus,
  now = () => Date.now(),
} = {}) {
  const safeWebhook = webhookUrl ? validateWebhookUrl(webhookUrl) : '';
  const seenEvents = new Set();
  let cachedToken = null;
  let tokenExpiresAt = 0;
  let server = null;
  let lastError = null;

  async function sendWebhook(text) {
    if (!safeWebhook) throw new Error('缺少飞书 Webhook 地址。');
    const payload = { msg_type: 'text', content: { text: String(text || '') } };
    if (secret) {
      const timestamp = String(Math.floor(now() / 1000));
      payload.timestamp = timestamp;
      payload.sign = signFeishuWebhook(timestamp, secret);
    }
    const response = await fetchFn(safeWebhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let data = null;
    try { data = await response.json(); } catch { /* non-json */ }
    const code = data?.code ?? data?.StatusCode;
    if (!response.ok || (code !== undefined && code !== 0)) {
      const error = new Error(`飞书 Webhook 发送失败（HTTP ${response.status}）：${data?.msg || data?.StatusMessage || 'unknown'}`);
      error.statusCode = response.status;
      throw error;
    }
    return { ok: true };
  }

  async function getTenantToken() {
    if (cachedToken && now() < tokenExpiresAt) return cachedToken;
    if (!appId || !appSecret) throw new Error('缺少飞书 App ID 或 App Secret。');
    const response = await fetchFn(`${FEISHU_BASE}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });
    const data = await response.json();
    if (!response.ok || data?.code !== 0 || !data?.tenant_access_token) {
      throw new Error(`获取飞书 tenant_access_token 失败：${data?.msg || response.status}`);
    }
    const ttl = Math.max(60, Number(data.expire) || 3600) - 60;
    cachedToken = data.tenant_access_token;
    tokenExpiresAt = now() + ttl * 1000;
    return cachedToken;
  }

  async function sendOpenMessage(chatId, text) {
    const token = await getTenantToken();
    const response = await fetchFn(`${FEISHU_BASE}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text: String(text || '') }) }),
    });
    const data = await response.json();
    if (!response.ok || data?.code !== 0) {
      throw new Error(`飞书消息发送失败（HTTP ${response.status}）：${data?.msg || 'unknown'}`);
    }
    return { ok: true };
  }

  async function send({ chatId, text } = {}) {
    if (mode === 'webhook') return sendWebhook(text);
    if (!chatId) throw new Error('飞书 App 模式发送缺少 chatId。');
    return sendOpenMessage(chatId, text);
  }

  async function test() {
    if (mode === 'webhook') {
      await sendWebhook('AGY Lab 主控 Bot 连通测试');
      return { ok: true, mode: 'webhook' };
    }
    await getTenantToken();
    return { ok: true, mode: 'open-app' };
  }

  async function handleWebhook(req, res) {
    try {
      const body = await readJsonBody(req);
      if (body?.type === 'url_verification') {
        if (!verificationToken || !safeEqual(body.token, verificationToken)) {
          sendHttpJson(res, 403, { error: 'invalid verification token' });
          return;
        }
        sendHttpJson(res, 200, { challenge: body.challenge });
        return;
      }
      const header = body?.header || {};
      if (!verificationToken || !safeEqual(header.token, verificationToken)) {
        sendHttpJson(res, 403, { error: 'invalid event token' });
        return;
      }
      const eventId = String(header.event_id || '');
      if (eventId) {
        if (seenEvents.has(eventId)) { sendHttpJson(res, 200, { code: 0 }); return; }
        seenEvents.add(eventId);
        if (seenEvents.size > MAX_SEEN_EVENTS) seenEvents.delete(seenEvents.values().next().value);
      }
      if (header.event_type === 'im.message.receive_v1') {
        const event = body.event || {};
        const senderId = String(event.sender?.sender_id?.open_id || event.sender?.sender_id?.user_id || '');
        const chatId = String(event.message?.chat_id || '');
        let text = '';
        try {
          const parsed = JSON.parse(event.message?.content || '{}');
          text = String(parsed?.text || '').replace(/@_user_\d+\s*/g, '').trim();
        } catch { /* non-text or empty */ }
        if (text && senderId) {
          try { await onMessage?.({ senderId, chatId, text }); } catch { /* isolated */ }
        }
      }
      sendHttpJson(res, 200, { code: 0 });
    } catch (error) {
      lastError = error?.message || '飞书回调处理失败。';
      sendHttpJson(res, 400, { error: lastError });
    }
  }

  function start() {
    if (mode === 'open-app' && Number.isInteger(listenPort) && listenPort > 0 && !server) {
      server = http.createServer((req, res) => { void handleWebhook(req, res); });
      server.listen(listenPort, '127.0.0.1', () => {
        lastError = null;
        onStatus?.({ connected: true, port: server.address()?.port || listenPort, lastError: null });
      });
      server.on('error', error => {
        lastError = error.message;
        onStatus?.({ connected: false, lastError });
      });
    } else if (safeWebhook || appId) {
      onStatus?.({ connected: true, lastError: null });
    }
  }

  function stop() {
    if (!server) return;
    const current = server;
    server = null;
    try { current.close(); } catch { /* closing */ }
  }

  return {
    test,
    send,
    handleWebhook,
    start,
    stop,
    getStatus: () => ({ connected: Boolean(server) || mode === 'webhook', lastError }),
  };
}

module.exports = { createFeishuAdapter, signFeishuWebhook, validateWebhookUrl };
