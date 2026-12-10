'use strict';

// Independent per-account ChatGPT quota query via OpenAI Codex OAuth PKCE + wham/usage.
// Credentials are stored encrypted in a dedicated file separate from SIWC tokens so
// model inference tokens are never touched. Pure Node (no electron require).
const http = require('node:http');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { proxyFetch } = require('./proxy-transport.cjs');
const { normalizeEmail, normalizePlanType, normalizeWindow } = require('./chatgpt-quota.cjs');
const { createQuotaCredentials } = require('./chatgpt-quota-credentials.cjs');

const CODEX_ISSUER = 'https://auth.openai.com';
const CODEX_AUTHORIZE_URL = `${CODEX_ISSUER}/oauth/authorize`;
const CODEX_TOKEN_URL = `${CODEX_ISSUER}/oauth/token`;
const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_CALLBACK_PORT = 1455;
const WHAM_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const FETCH_COOLDOWN_MS = 2 * 60_000;
const REFRESH_MARGIN_MS = 5 * 60_000;
const DEFAULT_TOKEN_TTL_SEC = 3600;
const REAUTH_CODES = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
]);

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function wait(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || new Error('已取消授权。'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function decodeJwtPayload(token) {
  if (typeof token !== 'string' || token.length > 65536) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(p => !/^[\w-]+$/.test(p))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractJwtMeta(idToken, accessToken) {
  const idClaims = decodeJwtPayload(idToken) || {};
  const accessClaims = decodeJwtPayload(accessToken) || {};
  const authClaims = idClaims['https://api.openai.com/auth']
    || accessClaims['https://api.openai.com/auth']
    || {};
  const profileClaims = idClaims['https://api.openai.com/profile']
    || accessClaims['https://api.openai.com/profile']
    || {};
  const email = normalizeEmail(idClaims.email || profileClaims.email || accessClaims.email);
  const chatgptAccountId = typeof authClaims.chatgpt_account_id === 'string' && authClaims.chatgpt_account_id.trim()
    ? authClaims.chatgpt_account_id.trim() : '';
  const planType = normalizePlanType(authClaims.chatgpt_plan_type);
  const expSec = Number(accessClaims.exp);
  return {
    email,
    chatgptAccountId,
    planType,
    expMs: Number.isFinite(expSec) && expSec > 0 ? expSec * 1000 : null,
  };
}

function parseWhamWindow(raw, nowMs) {
  if (!raw || typeof raw !== 'object') return null;
  const used = Number(raw.used_percent ?? raw.usedPercent);
  if (!Number.isFinite(used)) return null;
  const limitSec = Number(raw.limit_window_seconds ?? raw.limitWindowSeconds);
  const windowMinutes = Number.isFinite(limitSec) && limitSec > 0 ? Math.round(limitSec / 60) : null;
  let resetsAt = raw.reset_at ?? raw.resetAt;
  if (!Number.isFinite(Number(resetsAt)) || Number(resetsAt) <= 0) {
    const afterSec = Number(raw.reset_after_seconds ?? raw.resetAfterSeconds);
    if (Number.isFinite(afterSec) && afterSec > 0) resetsAt = Math.floor(nowMs / 1000 + afterSec);
  }
  return {
    windowMinutes,
    window: normalizeWindow({
      usedPercent: used,
      resetsAt,
      windowMinutes: windowMinutes || undefined,
    }),
  };
}

function parseWhamUsage(body, nowMs = Date.now()) {
  if (!body || typeof body !== 'object') return null;
  const rl = body.rate_limit || body.rateLimit || null;
  const planType = normalizePlanType(body.plan_type ?? body.planType);
  let fiveHour = null;
  let weekly = null;
  const candidates = [rl?.primary_window ?? rl?.primaryWindow, rl?.secondary_window ?? rl?.secondaryWindow];
  for (const raw of candidates) {
    const parsed = parseWhamWindow(raw, nowMs);
    if (!parsed?.window) continue;
    const mins = parsed.windowMinutes;
    if (mins === 300 || (Number.isFinite(mins) && mins > 0 && mins <= 1440)) {
      if (!fiveHour) fiveHour = parsed.window;
    } else if (mins === 10080 || (Number.isFinite(mins) && mins > 1440)) {
      if (!weekly) weekly = parsed.window;
    } else if (!fiveHour) {
      fiveHour = parsed.window;
    } else if (!weekly) {
      weekly = parsed.window;
    }
  }
  if (!fiveHour && !weekly && !planType) return null;
  return {
    planType,
    fiveHour,
    weekly,
    limitReached: Boolean(rl?.limit_reached ?? rl?.limitReached),
    observedAt: nowMs,
  };
}

function extractErrorCode(body) {
  if (!body || typeof body !== 'object') return '';
  if (typeof body.error === 'string') return body.error;
  if (typeof body.error?.code === 'string') return body.error.code;
  if (typeof body.code === 'string') return body.code;
  return '';
}

function createCodeReceiver(state) {
  const { promise: code, resolve, reject } = Promise.withResolvers();
  code.catch(() => {}); // The callback can arrive before the browser opener finishes.
  const scrubScript = 'history.replaceState(null,"","/auth/complete")';
  const scriptHash = crypto.createHash('sha256').update(scrubScript).digest('base64');
  let settled = false;
  const server = http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'sha256-${scriptHash}'; frame-ancestors 'none'; base-uri 'none'`);
    const port = server.address()?.port;
    const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
    if (!allowedHosts.has(req.headers.host)) return res.writeHead(400).end();
    let parsed;
    try { parsed = new URL(req.url, `http://${req.headers.host}`); } catch { return res.writeHead(400).end(); }
    if (settled || req.method !== 'GET' || parsed.pathname !== '/auth/callback') return res.writeHead(404).end();
    const states = parsed.searchParams.getAll('state');
    const received = Buffer.from(states[0] || '');
    if (states.length !== 1 || received.length !== state.length || !crypto.timingSafeEqual(received, Buffer.from(state))) {
      return res.writeHead(400).end('Invalid state');
    }
    settled = true;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><meta charset="utf-8"><title>AGY Lab</title><p>额度查询授权已完成，请返回 AGY Lab。</p><script>${scrubScript}</script>`);
    if (parsed.searchParams.has('error')) {
      const errCode = parsed.searchParams.get('error') || 'access_denied';
      return reject(fail(errCode, errCode === 'access_denied' ? '未完成额度查询授权。' : `额度查询授权失败 (${errCode})。`));
    }
    const codes = parsed.searchParams.getAll('code');
    if (codes.length !== 1 || !codes[0]) return reject(fail('missing_code', '未收到授权码，请重试。'));
    resolve(codes[0]);
  });
  server.on('error', () => reject(fail('callback_error', '本机授权回调中断。')));
  return { server, code };
}

function createChatgptQuotaOAuth({
  storageFile,
  encryption,
  issuer = CODEX_ISSUER,
  authorizeUrl = CODEX_AUTHORIZE_URL,
  tokenUrl = CODEX_TOKEN_URL,
  usageUrl = WHAM_USAGE_URL,
  clientId = CODEX_CLIENT_ID,
  callbackPort = CODEX_CALLBACK_PORT,
  fetch: remote = proxyFetch,
  now = Date.now,
} = {}) {
  const credentials = createQuotaCredentials(storageFile, encryption);
  const sessions = new Map();

  function sessionFor(id) {
    if (!sessions.has(id)) sessions.set(id, { controller: new AbortController(), cached: null, pending: null });
    return sessions.get(id);
  }

  // Work from an old login may still finish after a disconnect or a new authorization.
  function invalidateSession(id) {
    sessions.get(id)?.controller.abort(fail('auth_changed', '额度授权已更改。'));
    sessions.delete(id);
  }

  function disconnect(id) {
    invalidateSession(id);
    credentials.remove(id);
  }

  function authStates(accounts) {
    const out = {};
    for (const [id, rec] of Object.entries(accounts)) {
      if (!rec || typeof rec !== 'object') continue;
      out[id] = {
        status: rec.status === 'connected' && rec.accessToken ? 'connected'
          : (rec.status === 'reauth_required' ? 'reauth_required' : 'disconnected'),
        email: rec.email || '',
        error: sessions.get(id)?.cached?.error || '',
      };
    }
    return out;
  }

  async function postToken(params, signal) {
    const deadline = AbortSignal.timeout(30_000);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await remote(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(params),
      signal: combined,
      redirect: 'error',
    });
    const body = await response.json().catch(() => null);
    combined.throwIfAborted();
    if (!response.ok) {
      const code = extractErrorCode(body);
      if (REAUTH_CODES.has(code) || response.status === 401) {
        throw fail(code || 'reauth_required', '额度授权已失效，请重新授权。');
      }
      throw fail('token_exchange_failed', `换取额度授权令牌失败 (HTTP ${response.status}${code ? `, ${code}` : ''})。`);
    }
    if (typeof body?.access_token !== 'string' || !body.access_token) {
      throw fail('invalid_token_response', 'OpenAI 返回的授权令牌不完整。');
    }
    return body;
  }

  async function authorize(accountId, { expectedEmail = '', openBrowser, signal, onAuthorized } = {}) {
    if (typeof accountId !== 'string' || !accountId) throw fail('invalid_account', '无效的账号标识。');
    if (typeof openBrowser !== 'function') throw fail('no_browser', '无法打开系统浏览器完成授权。');
    const expected = normalizeEmail(expectedEmail);
    if (!expected) throw fail('missing_email', '当前 ChatGPT 账号没有可核对的邮箱，无法绑定额度授权。');
    credentials.checkAvailable();
    const state = crypto.randomBytes(24).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const timeoutSignal = AbortSignal.timeout(600_000);
    const combined = AbortSignal.any([sessionFor(accountId).controller.signal, timeoutSignal, ...(signal ? [signal] : [])]);

    combined.throwIfAborted();
    const { server, code: callbackCode } = createCodeReceiver(state);
    try {
      try {
        server.listen(callbackPort, '127.0.0.1');
        await once(server, 'listening');
      } catch (error) {
        if (error?.code === 'EADDRINUSE') {
          throw fail('port_in_use', `本地 ${callbackPort} 端口正被占用，请先关闭其他 Codex 登录窗口后重试。`);
        }
        throw fail('callback_unavailable', '本机授权回调端口不可用。');
      }
      const actualPort = server.address().port;
      const redirectUri = `http://localhost:${actualPort}/auth/callback`;
      const authUrl = new URL(authorizeUrl);
      if (authUrl.origin !== issuer) throw fail('invalid_issuer', '无效的授权服务器地址。');
      authUrl.search = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: 'openid profile email offline_access',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        id_token_add_organizations: 'true',
        codex_cli_simplified_flow: 'true',
        originator: 'codex_cli_rs',
        state,
        login_hint: expected,
      });

      combined.throwIfAborted();
      await wait(Promise.resolve(openBrowser(authUrl.href)), combined);
      const code = await wait(callbackCode, combined);
      const tokenData = await postToken({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }, combined);

      combined.throwIfAborted();
      const meta = extractJwtMeta(tokenData.id_token, tokenData.access_token);
      if (!meta.email) throw fail('missing_email', 'OpenAI 未返回可核对的邮箱，未绑定额度授权。');
      if (meta.email !== expected) {
        throw fail('account_mismatch', `浏览器登录的是 ${meta.email}，与当前目标账号 ${expected} 不一致，请在浏览器切换账号后重试。`);
      }
      const ttlSec = Number.isFinite(tokenData.expires_in) && tokenData.expires_in > 0
        ? tokenData.expires_in : DEFAULT_TOKEN_TTL_SEC;
      const expiresAt = meta.expMs || (now() + ttlSec * 1000);
      credentials.save(accountId, {
        status: 'connected',
        email: meta.email,
        chatgptAccountId: meta.chatgptAccountId,
        planType: meta.planType,
        accessToken: tokenData.access_token,
        refreshToken: typeof tokenData.refresh_token === 'string' ? tokenData.refresh_token : '',
        expiresAt,
      });
      invalidateSession(accountId);
      onAuthorized?.();
      const session = sessionFor(accountId);
      const snapshot = await fetchUsage(accountId, { force: true });
      session.controller.signal.throwIfAborted();
      return { email: meta.email, snapshot };
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }

  async function refreshToken(accountId, rec, signal) {
    try {
      const tokenData = await postToken({
        grant_type: 'refresh_token',
        refresh_token: rec.refreshToken,
        client_id: clientId,
      }, signal);
      signal.throwIfAborted();
      const meta = extractJwtMeta(tokenData.id_token, tokenData.access_token);
      if (meta.email && meta.email !== rec.email) throw fail('reauth_required', '额度授权的邮箱已更改，请重新授权。');
      const ttlSec = Number.isFinite(tokenData.expires_in) && tokenData.expires_in > 0
        ? tokenData.expires_in : DEFAULT_TOKEN_TTL_SEC;
      const nextRec = {
        ...rec,
        chatgptAccountId: meta.chatgptAccountId || rec.chatgptAccountId,
        planType: meta.planType || rec.planType,
        accessToken: tokenData.access_token,
        refreshToken: typeof tokenData.refresh_token === 'string' && tokenData.refresh_token
          ? tokenData.refresh_token : rec.refreshToken,
        expiresAt: meta.expMs || (now() + ttlSec * 1000),
      };
      credentials.save(accountId, nextRec);
      return nextRec;
    } catch (error) {
      signal.throwIfAborted();
      if (REAUTH_CODES.has(error?.code) || error?.code === 'reauth_required') {
        credentials.save(accountId, { ...rec, status: 'reauth_required', accessToken: '' });
      }
      throw error;
    }
  }

  async function requestWhamUsage(rec, sessionSignal) {
    const headers = {
      Authorization: `Bearer ${rec.accessToken}`,
      Accept: 'application/json',
      'User-Agent': 'codex_cli_rs/0.1.0',
      ...(rec.chatgptAccountId ? { 'ChatGPT-Account-Id': rec.chatgptAccountId } : {}),
    };
    const signal = AbortSignal.any([sessionSignal, AbortSignal.timeout(15_000)]);
    signal.throwIfAborted();
    const response = await remote(usageUrl, {
      method: 'GET',
      headers,
      signal,
      redirect: 'error',
    });
    const body = await response.json().catch(() => null);
    signal.throwIfAborted();
    return { ok: response.ok, status: response.status, body };
  }

  function hasExpiredWindow(snap, at) {
    if (!snap) return false;
    return [snap.fiveHour, snap.weekly].some(w => w?.resetsAt && w.resetsAt * 1000 <= at);
  }

  function fetchRecordUsage(accountId, rec, { force = false } = {}) {
    if (!rec || rec.status !== 'connected' || !rec.accessToken) return null;
    const at = now();
    const session = sessionFor(accountId);
    if (session.pending) return session.pending;
    const cached = session.cached;
    if (!force && cached && at - cached.fetchedAt < FETCH_COOLDOWN_MS &&
        (cached.error || !hasExpiredWindow(cached.snapshot, at))) {
      return cached.snapshot;
    }
    const signal = session.controller.signal;
    session.pending = readUsage(accountId, rec, signal)
      .then(snapshot => {
        if (signal.aborted) return null;
        session.cached = { snapshot, fetchedAt: now(), error: '' };
        return snapshot;
      }).catch(error => {
        if (signal.aborted) return null;
        const snapshot = REAUTH_CODES.has(error.code) || error.code === 'reauth_required' ? null : cached?.snapshot ?? null;
        session.cached = { snapshot, fetchedAt: now(), error: error.message || '查询额度失败' };
        return snapshot;
      }).finally(() => { session.pending = null; });
    return session.pending;
  }

  async function readUsage(accountId, rec, signal) {
    let active = rec;
    if (Number.isFinite(active.expiresAt) && active.expiresAt - now() < REFRESH_MARGIN_MS && active.refreshToken) {
      active = await refreshToken(accountId, active, signal);
    }
    let res = await requestWhamUsage(active, signal);
    if (res.status === 401 && active.refreshToken) {
      signal.throwIfAborted();
      active = await refreshToken(accountId, active, signal);
      res = await requestWhamUsage(active, signal);
    }
    signal.throwIfAborted();
    if (res.status === 401) {
      credentials.save(accountId, { ...active, status: 'reauth_required', accessToken: '' });
      throw fail('reauth_required', '额度授权已失效，请重新授权。');
    }
    if (!res.ok) throw new Error(`查询额度失败 (HTTP ${res.status})`);
    const parsed = parseWhamUsage(res.body, now());
    if (!parsed) throw new Error('接口未返回有效额度窗口');
    return { ...parsed, email: active.email, planType: parsed.planType || active.planType || null };
  }

  async function fetchUsage(accountId, options) {
    return fetchRecordUsage(accountId, credentials.read()[accountId], options);
  }

  function unavailable(accountIds, error) {
    return { snapshots: {}, authStates: Object.fromEntries(accountIds.map(id => [id, { status: 'unavailable', error: error.message }])) };
  }

  async function fetchAll(accountIds, { force = false } = {}) {
    const ids = [...new Set((Array.isArray(accountIds) ? accountIds : []).filter(Boolean))];
    let records;
    try { records = credentials.read(); } catch (error) { return unavailable(ids, error); }
    await Promise.all(ids.map(id => fetchRecordUsage(id, records[id], { force })));
    return peekAll(ids);
  }

  function peekAll(accountIds) {
    let records;
    try { records = credentials.read(); } catch (error) { return unavailable(accountIds ?? [], error); }
    const snapshots = {};
    for (const id of accountIds ?? Object.keys(records)) {
      const snapshot = sessions.get(id)?.cached?.snapshot;
      if (records[id]?.status === 'connected' && snapshot) snapshots[id] = snapshot;
    }
    return { snapshots, authStates: authStates(records) };
  }

  return {
    authorize,
    disconnect,
    fetchUsage,
    fetchAll,
    peekAll,
    getAuthStates: () => authStates(credentials.read()),
  };
}

module.exports = {
  CODEX_AUTHORIZE_URL,
  CODEX_CALLBACK_PORT,
  CODEX_CLIENT_ID,
  CODEX_ISSUER,
  CODEX_TOKEN_URL,
  WHAM_USAGE_URL,
  createChatgptQuotaOAuth,
  extractJwtMeta,
  parseWhamUsage,
};
