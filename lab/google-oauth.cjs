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

const stageNames = { identity: '核实账号身份', token: '刷新令牌', scope: '核实授权范围', userinfo: '核实账号信息' };

function failure(stage, reason, message, status) {
  return Object.assign(new Error(message), {
    renewalStage: stage, renewalReason: reason, renewalHint: stageNames[stage] + '失败。' + message,
    ...(status && { httpStatus: status }),
    ...(['timeout', 'network', 'unavailable', 'rate_limit', 'malformed_response', 'missing_scope_data', 'invalid_token', 'invalid_expiry'].includes(reason) && { retryableRenewal: true }),
    ...(['invalid_grant', 'missing_scope'].includes(reason) && { code: 'GOOGLE_REAUTH_REQUIRED' }),
  });
}

async function googleJson(stage, url, options, fetchImpl, parentSignal) {
  const signal = requestSignal(parentSignal);
  let response;
  let body;
  try {
    signal.throwIfAborted();
    response = await fetchImpl(url, { ...options, signal, redirect: 'error' });
    body = await response.json().catch(error => {
      if (!(error instanceof SyntaxError)) throw error;
      return null;
    });
    signal.throwIfAborted();
  } catch (error) {
    if (signal.aborted) {
      if (signal.reason?.name !== 'TimeoutError') throw signal.reason;
      throw failure(stage, 'timeout', '连接 Google 超时，请检查网络后重试。', response?.status);
    }
    if (stage === 'identity') {
      const reason = error?.name === 'TimeoutError' ? 'timeout' : 'network';
      throw failure(stage, reason, '未能从 Google 取得验证结果，请检查网络后重试。', response?.status);
    }
    throw failure(stage, 'network', '无法连接 Google 或读取响应，请检查网络后重试。', response?.status);
  }
  const { status } = response;
  if (status === 429 || status >= 500 || status === 408) {
    throw failure(stage, status === 429 ? 'rate_limit' : 'unavailable', 'Google 服务暂时不可用，请稍后重试。', status);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw failure(stage, 'malformed_response', 'Google 返回的数据格式异常，请稍后重试。', status);
  }
  return { response, body };
}

function tokenError({ status }, body) {
  if (body?.error === 'invalid_client') return failure('token', 'invalid_client', 'Google 未接受 OAuth 客户端配置。', status);
  if (body?.error === 'invalid_grant' || status === 401) {
    const reason = body?.error === 'invalid_grant' ? 'invalid_grant' : 'unauthorized';
    return failure('token', reason, 'Google 未接受 Refresh Token，授权可能已撤销或需要重新登录。', status);
  }
  return failure('token', 'rejected', `Google 拒绝了令牌请求（HTTP ${status}）。`, status);
}

function googleTokenInfo(accessToken, fetchImpl, signal, stage = 'identity') {
  return googleJson(stage, TOKENINFO_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
  }, fetchImpl, signal);
}

async function requireDesktopScope(token, fetchImpl, signal) {
  let scopes = token.scope;
  let status;
  if (scopes == null) {
    const { response, body } = await googleTokenInfo(token.access_token, fetchImpl, signal, 'scope');
    status = response.status;
    if (!response.ok) throw failure('scope', 'rejected', `无法向 Google 核实账号授权范围（HTTP ${status}），请稍后重试。`, status);
    scopes = body?.scope;
  }
  if (typeof scopes !== 'string' || !scopes.trim()) throw failure('scope', 'missing_scope_data', 'Google 未返回账号授权范围，请稍后重试。', status);
  if (!scopes.split(/\s+/).includes(AICODE_SCOPE)) {
    throw failure('scope', 'missing_scope', '该账号缺少 Antigravity 桌面版所需的 aicode 权限，请使用「添加 Google 账号」重新授权。', status);
  }
}

async function requestGoogleToken(refreshToken, {
  client = desktopClient, fetchImpl = proxyFetch, signal, onRotation,
} = {}) {
  if (typeof refreshToken !== 'string' || !refreshToken) throw failure('token', 'missing_token', '缺少 Refresh Token。');
  if (typeof client?.client_id !== 'string' || !client.client_id) {
    throw failure('token', 'missing_client', '这份构建未配置 Google OAuth 客户端，无法导入 Refresh Token；请使用官方安装器或通过「添加 Google 账号」登录。');
  }
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: client.client_id,
  });
  if (client.client_secret) form.set('client_secret', client.client_secret);
  const { response, body } = await googleJson('token', TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  }, fetchImpl, signal);
  if (!response.ok) throw tokenError(response, body);
  // A successful exchange can invalidate the old refresh token even if the access token is unusable.
  if (onRotation && typeof body.refresh_token === 'string' && body.refresh_token && body.refresh_token !== refreshToken) {
    await onRotation(body.refresh_token);
  }
  if (typeof body?.access_token !== 'string' || !body.access_token ||
      typeof body.token_type !== 'string' || body.token_type.toLowerCase() !== 'bearer' ||
      !Number.isSafeInteger(body.expires_in) || body.expires_in <= 0 ||
      (body.refresh_token !== undefined && (typeof body.refresh_token !== 'string' || !body.refresh_token))) {
    throw failure('token', 'invalid_token', 'Google 返回的访问令牌格式无效。', response.status);
  }
  const expiresAt = Date.now() + body.expires_in * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt > 8640000000000000) {
    throw failure('token', 'invalid_expiry', 'Google 返回的访问令牌有效期无效。', response.status);
  }
  const { access_token, refresh_token, scope, id_token } = body;
  return { token: { access_token, refresh_token, scope, id_token }, expiresAt };
}

async function verifyGoogleToken({ token: body, expiresAt }, refreshToken, {
  fetchImpl = proxyFetch, signal, savedProfile,
} = {}) {
  await requireDesktopScope(body, fetchImpl, signal);
  const info = await googleJson('userinfo', USERINFO_URL, {
    method: 'GET',
    headers: { authorization: `Bearer ${body.access_token}` },
  }, fetchImpl, signal);
  if (!info.response.ok) {
    throw failure('userinfo', 'rejected', '无法读取 Google 账号信息，请使用「添加 Google 账号」重新授权。', info.response.status);
  }
  const email = typeof info.body?.email === 'string' ? info.body.email.trim().toLowerCase() : '';
  if (typeof info.body.email_verified !== 'boolean' || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw failure('userinfo', 'malformed_response', 'Google 未返回已验证的邮箱，账号信息不完整，请稍后重试。', info.response.status);
  }
  if (!info.body.email_verified) {
    throw failure('userinfo', 'unverified_email', 'Google 未返回已验证的邮箱，请使用「添加 Google 账号」重新授权。', info.response.status);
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

async function exchangeGoogleRefreshToken(refreshToken, options) {
  const candidate = await requestGoogleToken(refreshToken, options);
  return verifyGoogleToken(candidate, refreshToken, options);
}

module.exports = { googleTokenInfo, googleFailure: failure, requestGoogleToken, verifyGoogleToken, AICODE_SCOPE, clientId, configureClient, exchangeGoogleRefreshToken, isConfigured };
