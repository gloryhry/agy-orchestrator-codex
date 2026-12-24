'use strict';
const { oauthDetails } = require('./google-oauth-diagnostics.cjs');
const { proxyFetch } = require('./proxy-transport.cjs');

const { recordsOf, fields, preview } = require('./google-import.cjs');
const { googleTokenInfo, googleFailure, AICODE_SCOPE, clientId, exchangeGoogleRefreshToken } = require('./google-oauth.cjs');

function verifyEmail(label, verified) {
  if (label && label.toLowerCase() !== verified.toLowerCase()) {
    throw new Error('备份中的邮箱与 Google 确认的账号不一致。');
  }
}

function verifyIdentity(idToken, info, expected) {
  if (idToken == null || idToken === '') return;
  let identity;
  try {
    identity = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
  } catch {}
  if (!identity?.sub || identity.sub !== info.sub || (expected && identity.aud !== expected) ||
      !['accounts.google.com', 'https://accounts.google.com'].includes(identity.iss)) {
    throw new Error('备份中的身份令牌与 Google 确认的账号不一致。');
  }
}

const CLIENT_MISMATCH = 'GOOGLE_CLIENT_MISMATCH';

function profileFromInfo(accessToken, refreshToken, idToken, info, nativeExchange) {
  // Only a fresh access token from an authenticated, isolated worker may use its
  // Google-reported client instead of the client configured for JSON imports.
  const issuedTo = info.azp ?? info.aud;
  const expected = nativeExchange ? issuedTo : clientId();
  if (nativeExchange && (typeof issuedTo !== 'string' || !issuedTo.trim())) {
    throw googleFailure('identity', 'malformed_response', 'Google 未返回原生登录的客户端信息，请稍后重试。');
  }
  if (!nativeExchange && expected && issuedTo !== expected) {
    const error = new Error('这份授权属于其他应用，请使用 Antigravity 个人账号备份。');
    throw Object.assign(error, { code: CLIENT_MISMATCH });
  }
  if (typeof info.scope !== 'string' || !info.scope.trim()) {
    throw googleFailure('scope', 'missing_scope_data', 'Google 未返回账号授权范围，请稍后重试。');
  }
  if (!info.scope.split(/\s+/).includes(AICODE_SCOPE)) {
    throw googleFailure('scope', 'missing_scope', '这个账号的授权缺少 Antigravity 桌面权限，请通过 Google 重新授权。');
  }
  const expiresIn = Number(info.expires_in);
  if (!Number.isFinite(expiresIn) || expiresIn <= 0 || Date.now() + expiresIn * 1000 > 8640000000000000) {
    throw googleFailure('identity', 'invalid_expiry', 'Google 未返回有效的凭据期限，请稍后重试。');
  }
  verifyIdentity(idToken, info, expected);
  const email = info.email.toLowerCase();
  return {
    auth_method: 'consumer',
    id_token_email: email,
    ...(typeof idToken === 'string' && idToken && { id_token: idToken }),
    token: {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
    },
  };
}

const ACCESS_REJECTED = 'GOOGLE_ACCESS_REJECTED';

async function verifyAccessToken({ accessToken, refreshToken, email, idToken }, options = {}, nativeExchange = false) {
  const { fetchImpl = proxyFetch, signal } = options;
  const { response, body: info } = await googleTokenInfo(accessToken, fetchImpl, signal);
  const { status } = response;
  if (status === 400 || status === 401) {
    if (!refreshToken) {
      const error = googleFailure('identity', 'rejected', 'Google 未接受已保存的访问令牌，请重新登录这个账号。', status);
      throw Object.assign(error, { code: ACCESS_REJECTED, oauth: oauthDetails(response, info) });
    }
    const profile = await exchangeGoogleRefreshToken(refreshToken, options);
    verifyEmail(email, profile.id_token_email);
    return profile;
  }
  if (!response.ok) {
    const error = googleFailure('identity', 'rejected', `Google 验证服务返回 HTTP ${status}，请稍后重试。`, status);
    throw Object.assign(error, { oauth: oauthDetails(response, info) });
  }
  if (typeof info.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(info.email) ||
      ![true, false, 'true', 'false'].includes(info.email_verified)) {
    throw googleFailure('identity', 'malformed_response', 'Google 返回的账号信息不完整，请稍后重试。', status);
  }
  if (![true, 'true'].includes(info.email_verified)) {
    throw googleFailure('identity', 'unverified_email', 'Google 未返回已验证的账号邮箱。', status);
  }
  verifyEmail(email, info.email);
  return profileFromInfo(accessToken, refreshToken, idToken, info, nativeExchange);
}

async function verifyBackup(text, index, options = {}) {
  const rows = recordsOf(text);
  if (!Number.isInteger(index) || index < 0 || index >= rows.length) throw new Error('请选择要导入的账号。');
  const record = fields(rows[index]);
  if (record.accessToken) return verifyAccessToken(record, options);
  const profile = await exchangeGoogleRefreshToken(record.refreshToken, options);
  verifyEmail(record.email, profile.id_token_email);
  return profile;
}

async function verifyRenewedGoogleProfile(profile, email, options) {
  // Check the new access token directly: a rejected token must not trigger a second renewal.
  const verified = await verifyAccessToken({
    accessToken: profile.token.access_token, email, idToken: profile.id_token,
  }, options, options?.nativeExchange === true);
  return { ...profile, id_token_email: verified.id_token_email,
    token: { ...profile.token, expiry: verified.token.expiry } };
}

module.exports = { ACCESS_REJECTED, CLIENT_MISMATCH, preview, verifyBackup, verifyRenewedGoogleProfile };
