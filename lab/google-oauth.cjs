'use strict';
const { proxyFetch } = require('./proxy-transport.cjs');

const fs = require('node:fs');
const path = require('node:path');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const AICODE_SCOPE = 'https://www.googleapis.com/auth/aicode';
const CLIENT_FILE = path.join(__dirname, 'google-oauth-client.json');

// The installed-app client is written next to this module at build time. It never
// belongs in the source tree, so source builds without it can still sign in natively.
function loadClient() {
  try {
    const config = JSON.parse(fs.readFileSync(CLIENT_FILE, 'utf8'));
    const client = config?.installed ?? config;
    if (typeof client?.client_id !== 'string' || !client.client_id) return null;
    return {
      client_id: client.client_id,
      ...(typeof client.client_secret === 'string' && client.client_secret && { client_secret: client.client_secret }),
    };
  } catch {
    return null;
  }
}

let desktopClient = loadClient();
const clientId = () => desktopClient?.client_id ?? null;
const isConfigured = () => desktopClient !== null;

function configureClient(client) {
  desktopClient = client && typeof client.client_id === 'string' && client.client_id ? client : null;
}

function requestSignal(signal) {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000);
}

function temporaryFailure(message) {
  return Object.assign(new Error(message), { retryableRenewal: true, renewalHint: message });
}

async function googleJson(url, options, fetchImpl, signal) {
  let response;
  let body;
  try {
    response = await fetchImpl(url, { ...options, signal, redirect: 'error' });
    body = await response.json().catch(() => null);
    signal.throwIfAborted();
  } catch (error) {
    if (signal.aborted) {
      if (signal.reason?.name === 'TimeoutError') throw temporaryFailure('连接 Google 超时，请检查网络后重试。');
      throw error;
    }
    throw temporaryFailure('无法连接 Google 或读取响应，请检查网络后重试。');
  }
  return { response, body };
}

function tokenError(response, body) {
  if (body?.error === 'invalid_grant') {
    return Object.assign(new Error('Google 未接受 Refresh Token，授权可能已撤销或需要重新登录。'), {
      code: 'GOOGLE_REAUTH_REQUIRED',
    });
  }
  if (body?.error === 'invalid_client') return new Error('Google 未接受 OAuth 客户端配置。');
  if (response.status === 401) {
    return new Error('Google 未接受 Refresh Token，授权可能已撤销或需要重新登录。');
  }
  if (response.status === 429 || response.status >= 500) {
    return temporaryFailure('Google 服务暂时不可用，请稍后重试。');
  }
  return new Error(`Google 拒绝了令牌请求（HTTP ${response.status}）。`);
}

async function requireDesktopScope(token, fetchImpl, signal) {
  let scopes = token.scope;
  if (scopes == null) {
    const { response, body } = await googleJson(TOKENINFO_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token.access_token}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
    }, fetchImpl, signal);
    if (response.status === 429 || response.status >= 500) {
      throw temporaryFailure('Google 服务暂时不可用，请稍后重试。');
    }
    if (!response.ok) throw new Error(`无法向 Google 核实账号授权范围（HTTP ${response.status}），请稍后重试。`);
    scopes = body?.scope;
  }
  if (typeof scopes !== 'string') throw new Error('Google 未返回账号授权范围，请稍后重试。');
  if (!scopes.split(/\s+/).includes(AICODE_SCOPE)) {
    throw new Error('该账号缺少 Antigravity 桌面版所需的 aicode 权限，请使用「添加 Google 账号」重新授权。');
  }
}

async function exchangeGoogleRefreshToken(refreshToken, {
  client = desktopClient, fetchImpl = proxyFetch, signal, onRotation, savedProfile,
} = {}) {
  if (typeof refreshToken !== 'string' || !refreshToken) throw new Error('缺少 Refresh Token。');
  if (typeof client?.client_id !== 'string' || !client.client_id) {
    throw new Error('这份构建未配置 Google OAuth 客户端，无法导入 Refresh Token；请使用官方安装器或通过「添加 Google 账号」登录。');
  }
  const combined = requestSignal(signal);
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: client.client_id,
  });
  if (client.client_secret) form.set('client_secret', client.client_secret);
  const { response, body } = await googleJson(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  }, fetchImpl, combined);
  if (!response.ok) throw tokenError(response, body);
  if (typeof body?.access_token !== 'string' || !body.access_token ||
      typeof body.token_type !== 'string' || body.token_type.toLowerCase() !== 'bearer' ||
      !Number.isSafeInteger(body.expires_in) || body.expires_in <= 0 ||
      (body.refresh_token !== undefined && (typeof body.refresh_token !== 'string' || !body.refresh_token))) {
    throw new Error('Google 返回的访问令牌格式无效。');
  }
  const expiresAt = Date.now() + body.expires_in * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt > 8640000000000000) {
    throw new Error('Google 返回的访问令牌有效期无效。');
  }
  // The old token may already be invalid while the account's identity checks are still pending.
  if (onRotation && body.refresh_token && body.refresh_token !== refreshToken) {
    await onRotation(body.refresh_token);
  }
  await requireDesktopScope(body, fetchImpl, combined);
  const info = await googleJson(USERINFO_URL, {
    method: 'GET',
    headers: { authorization: `Bearer ${body.access_token}` },
  }, fetchImpl, combined);
  if (!info.response.ok) {
    if (info.response.status === 429 || info.response.status >= 500) {
      throw temporaryFailure('Google 服务暂时不可用，请稍后重试。');
    }
    throw new Error('无法读取 Google 账号信息，请使用「添加 Google 账号」重新授权。');
  }
  const email = typeof info.body?.email === 'string' ? info.body.email.trim().toLowerCase() : '';
  if (info.body?.email_verified !== true || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new Error('Google 未返回已验证的邮箱，请使用「添加 Google 账号」重新授权。');
  }
  const token = {
    access_token: body.access_token,
    refresh_token: body.refresh_token || refreshToken,
    token_type: 'Bearer',
    expiry: new Date(expiresAt).toISOString(),
  };
  if (savedProfile && typeof savedProfile === 'object') {
    const { writer_id: _writerId, id_token: _idToken, ...profile } = savedProfile;
    return { ...profile, auth_method: profile.auth_method || 'consumer', id_token_email: email, token };
  }
  return {
    token,
    auth_method: 'consumer',
    id_token_email: email,
    ...(typeof body.id_token === 'string' && body.id_token && { id_token: body.id_token }),
  };
}

module.exports = { AICODE_SCOPE, clientId, configureClient, exchangeGoogleRefreshToken, isConfigured };
