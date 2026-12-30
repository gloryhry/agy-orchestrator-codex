'use strict';

// Loopback control bus between Master and running Clones.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const http = require('node:http');
const { isValidCloneId } = require('./clone-env.cjs');

const MAX_BODY = 256 * 1024;
const PATH_RE = /^\/v1\/clones\/([a-z0-9][a-z0-9-]{0,23})\/(register|heartbeat|token-report|reauth-required|accounts|request-switch|open-master-login|history-commit|history-status|history-sync|conversation-lock|conversation-unlock)$/;

function tokensEqual(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!total) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('Invalid JSON object'), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    connection: 'close',
  });
  res.end(body);
}

function createCloneControlBus({
  cloneLeases,
  onRegister,
  onHeartbeat,
  onTokenReport,
  onReauthRequired,
  onGetAccounts,
  onSwitchRequested,
  onOpenMasterLogin,
  onHistoryCommit,
  onHistoryStatus,
  onHistorySync,
  onConversationLock,
  onConversationUnlock,
} = {}) {
  const tokens = new Map();
  let server;
  let port = 0;
  let url = '';

  function registerClone(cloneId, token) {
    if (!isValidCloneId(cloneId) || typeof token !== 'string' || token.length < 16) {
      throw new Error('无效的分身控制令牌。');
    }
    tokens.set(cloneId, token);
  }

  function unregisterClone(cloneId) {
    tokens.delete(cloneId);
  }

  function checkAuth(req, cloneId) {
    const expected = tokens.get(cloneId);
    if (!expected) return false;
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
    return tokensEqual(expected, header.slice(7));
  }

  async function handleAction(cloneId, action, body) {
    if (action === 'register') {
      const epoch = Number(body.epoch);
      const rt = cloneLeases.markCloneConnected(cloneId, {
        pid: Number.isInteger(body.pid) ? body.pid : undefined,
        lsAddress: typeof body.lsAddress === 'string' ? body.lsAddress : undefined,
        epoch,
      });
      if (!rt) return { status: 409, payload: { error: { code: 409, message: '租约已失效或版本号不匹配。' } } };
      const lease = cloneLeases.snapshot().googleLeases[(body.email || '').toLowerCase()] || null;
      const info = onRegister ? await onRegister(cloneId, body) : {};
      return {
        status: 200,
        payload: {
          ok: true,
          clone: info.clone || { id: cloneId, label: rt.label },
          googleEmail: info.googleEmail || lease?.email || body.email || '',
          proxyUrl: info.proxyUrl || '',
        },
      };
    }
    if (action === 'heartbeat') {
      const epoch = Number(body.epoch);
      const rt = cloneLeases.heartbeat(cloneId, {
        epoch,
        status: typeof body.status === 'string' ? body.status : undefined,
        lsAddress: typeof body.lsAddress === 'string' ? body.lsAddress : undefined,
      });
      if (!rt) return { status: 409, payload: { error: { code: 409, message: '分身租约已过期。' } } };
      onHeartbeat?.(cloneId, body);
      return { status: 200, payload: { ok: true } };
    }
    if (action === 'token-report') {
      const email = typeof body.email === 'string' ? body.email : '';
      const epoch = Number(body.epoch);
      if (!cloneLeases.validateReturnToken({ email, holderId: cloneId, epoch })) {
        return { status: 409, payload: { error: { code: 409, message: '令牌回传版本号已过期。' } } };
      }
      await onTokenReport?.(cloneId, email, body.value, epoch);
      return { status: 200, payload: { ok: true } };
    }
    if (action === 'reauth-required') {
      const email = typeof body.email === 'string' ? body.email : '';
      const epoch = Number(body.epoch);
      if (!cloneLeases.validateReturnToken({ email, holderId: cloneId, epoch })) {
        return { status: 409, payload: { error: { code: 409, message: '租约版本号已过期。' } } };
      }
      await onReauthRequired?.(cloneId, email, epoch);
      return { status: 200, payload: { ok: true } };
    }
    if (action === 'accounts') {
      const result = onGetAccounts ? await onGetAccounts(cloneId) : { accounts: [] };
      return { status: 200, payload: { ok: true, ...result } };
    }
    if (action === 'request-switch') {
      const email = typeof body.email === 'string' ? body.email : '';
      if (!email) return { status: 400, payload: { error: { code: 400, message: '缺少目标 Google 账号。' } } };
      const result = onSwitchRequested ? await onSwitchRequested(cloneId, email) : null;
      return { status: 200, payload: { ok: true, ...(result || {}) } };
    }
    if (action === 'open-master-login') {
      await onOpenMasterLogin?.(cloneId);
      return { status: 200, payload: { ok: true } };
    }
    if (action === 'history-commit') {
      const epoch = Number(body.epoch);
      if (!cloneLeases.heartbeat(cloneId, { epoch })) {
        return { status: 409, payload: { error: { code: 409, message: '租约版本号已过期。' } } };
      }
      const result = onHistoryCommit
        ? await onHistoryCommit(cloneId, { runningIds: Array.isArray(body.runningIds) ? body.runningIds : [] })
        : { committed: [], skipped: [] };
      return { status: 200, payload: { ok: true, ...result } };
    }
    if (action === 'history-status') {
      const result = onHistoryStatus ? await onHistoryStatus(cloneId) : { vaultCount: 0, pendingUpdates: 0 };
      return { status: 200, payload: { ok: true, ...result } };
    }
    if (action === 'history-sync') {
      const epoch = Number(body.epoch);
      if (!cloneLeases.heartbeat(cloneId, { epoch })) {
        return { status: 409, payload: { error: { code: 409, message: '租约版本号已过期。' } } };
      }
      const result = onHistorySync
        ? await onHistorySync(cloneId, { runningIds: Array.isArray(body.runningIds) ? body.runningIds : [] })
        : { updated: [], removed: [], skipped: [] };
      return { status: 200, payload: { ok: true, ...result } };
    }
    if (action === 'conversation-lock') {
      const epoch = Number(body.epoch);
      if (!cloneLeases.heartbeat(cloneId, { epoch })) {
        return { status: 409, payload: { error: { code: 409, message: '租约版本号已过期。' } } };
      }
      await onConversationLock?.(cloneId, String(body.conversationId || ''), epoch);
      return { status: 200, payload: { ok: true } };
    }
    if (action === 'conversation-unlock') {
      const epoch = Number(body.epoch);
      if (!cloneLeases.heartbeat(cloneId, { epoch })) {
        return { status: 409, payload: { error: { code: 409, message: '租约版本号已过期。' } } };
      }
      await onConversationUnlock?.(cloneId, String(body.conversationId || ''), epoch);
      return { status: 200, payload: { ok: true } };
    }
    return { status: 404, payload: { error: { code: 404, message: 'Unknown action' } } };
  }

  async function handle(req, res, { expectedHost } = {}) {
    try {
      const host = req.headers.host;
      const allowedHost = expectedHost ?? (port > 0 ? `127.0.0.1:${port}` : '127.0.0.1:0');
      if (host !== allowedHost || req.headers.origin) {
        sendJson(res, 403, { error: { code: 403, message: 'Forbidden host or origin.' } });
        return;
      }
      const parsed = new URL(req.url || '/', `http://${allowedHost}`);
      const match = PATH_RE.exec(parsed.pathname);
      if (!match) {
        sendJson(res, 404, { error: { code: 404, message: 'Not found.' } });
        return;
      }
      const [, cloneId, action] = match;
      if (!checkAuth(req, cloneId)) {
        sendJson(res, 401, { error: { code: 401, message: 'Unauthorized.' } });
        return;
      }
      const isGet = action === 'accounts' || action === 'history-status';
      if (isGet && req.method !== 'GET') {
        sendJson(res, 405, { error: { code: 405, message: 'Method not allowed.' } });
        return;
      }
      if (!isGet && req.method !== 'POST') {
        sendJson(res, 405, { error: { code: 405, message: 'Method not allowed.' } });
        return;
      }
      const body = isGet ? {} : await readJsonBody(req);
      const result = await handleAction(cloneId, action, body);
      sendJson(res, result.status, result.payload);
    } catch (error) {
      const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      sendJson(res, status, { error: { code: status, message: error?.message || 'Internal error' } });
    }
  }

  function start() {
    return new Promise((resolve, reject) => {
      server = http.createServer((req, res) => void handle(req, res));
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        port = addr.port;
        url = `http://127.0.0.1:${port}`;
        resolve({ url, port });
      });
    });
  }

  function close() {
    unregisterAll();
    if (!server) return Promise.resolve();
    const current = server;
    server = undefined;
    return new Promise(resolve => current.close(() => resolve()));
  }

  function unregisterAll() {
    tokens.clear();
  }

  return { start, close, handle, registerClone, unregisterClone, unregisterAll, get url() { return url; }, get port() { return port; } };
}

module.exports = { createCloneControlBus };
