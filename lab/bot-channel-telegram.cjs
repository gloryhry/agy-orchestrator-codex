'use strict';

// Zero-dependency Telegram Bot API long-polling adapter for remote Master Bot control.
// Pure Node module: no Electron or CLI imports.
const MAX_MESSAGE_CHARS = 4000;
const DEFAULT_POLL_INTERVAL_MS = 1_500;
const MAX_BACKOFF_MS = 30_000;

function chunkText(text, maxLen = MAX_MESSAGE_CHARS) {
  const str = String(text || '');
  if (!str) return [];
  const chunks = [];
  for (let i = 0; i < str.length; i += maxLen) chunks.push(str.slice(i, i + maxLen));
  return chunks;
}

function createTelegramAdapter({
  token,
  fetchFn = globalThis.fetch,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  onMessage,
  onStatus,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) throw new Error('缺少 Telegram Bot Token。');
  const baseUrl = `https://api.telegram.org/bot${token.trim()}`;
  let offset = 0;
  let stopped = true;
  let loopPromise = null;
  let abortController = null;
  let lastError = null;

  async function apiCall(method, payload = {}, signal = null) {
    const response = await fetchFn(`${baseUrl}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    let data = null;
    try { data = await response.json(); } catch { /* non-json */ }
    if (!response.ok || !data?.ok) {
      const code = Number(data?.error_code) || response.status;
      const desc = data?.description || response.statusText || 'unknown error';
      const error = new Error(`Telegram ${method} 失败（HTTP ${code}）：${desc}`);
      error.statusCode = code;
      throw error;
    }
    return data.result;
  }

  async function test() {
    const me = await apiCall('getMe', {});
    return { ok: true, botUsername: typeof me?.username === 'string' ? me.username : '' };
  }

  async function send({ chatId, text } = {}) {
    if (!chatId) throw new Error('Telegram 发送缺少 chatId。');
    const chunks = chunkText(text);
    for (const chunk of chunks) {
      await apiCall('sendMessage', {
        chat_id: chatId,
        text: chunk,
        disable_web_page_preview: true,
      });
    }
    return { ok: true, sent: chunks.length };
  }

  async function pollOnce(signal = null) {
    const updates = await apiCall('getUpdates', {
      timeout: 0,
      offset,
      allowed_updates: ['message'],
    }, signal);
    for (const update of (Array.isArray(updates) ? updates : [])) {
      if (Number.isInteger(update?.update_id)) offset = Math.max(offset, update.update_id + 1);
      const msg = update?.message;
      if (!msg || typeof msg.text !== 'string' || !msg.text.trim()) continue;
      const senderId = String(msg.from?.id ?? '');
      const chatId = String(msg.chat?.id ?? '');
      if (!senderId) continue;
      try { await onMessage?.({ senderId, chatId, text: msg.text.trim() }); } catch { /* isolated */ }
    }
    return updates;
  }

  function sleep(ms, signal) {
    return new Promise(resolve => {
      if (signal?.aborted) { resolve(); return; }
      const timer = setTimeout(done, ms);
      timer.unref?.();
      function done() {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', done);
        resolve();
      }
      signal?.addEventListener?.('abort', done, { once: true });
    });
  }

  async function runLoop(signal) {
    let backoff = 2_000;
    while (!stopped && !signal.aborted) {
      try {
        await pollOnce(signal);
        backoff = 2_000;
        lastError = null;
        onStatus?.({ connected: true, lastError: null });
        if (pollIntervalMs > 0) await sleep(pollIntervalMs, signal);
      } catch (error) {
        if (stopped || signal.aborted) break;
        lastError = error?.message || 'Telegram 轮询失败。';
        onStatus?.({ connected: false, lastError });
        if (error?.statusCode === 401 || error?.statusCode === 404) {
          stopped = true;
          break;
        }
        await sleep(backoff, signal);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    abortController = new AbortController();
    loopPromise = runLoop(abortController.signal);
  }

  async function stop() {
    stopped = true;
    abortController?.abort();
    try { await loopPromise; } catch { /* stopping */ }
    loopPromise = null;
  }

  return {
    test,
    send,
    pollOnce,
    start,
    stop,
    getStatus: () => ({ connected: !stopped && !lastError, lastError, offset }),
  };
}

module.exports = { createTelegramAdapter, chunkText };
