'use strict';
const { proxyFetch } = require('./proxy-transport.cjs');

const { recordsOf, fields, preview } = require('./google-import.cjs');
const { AICODE_SCOPE, clientId, exchangeGoogleRefreshToken } = require('./google-oauth.cjs');

function verifyEmail(label, verified) {
  if (label && label.toLowerCase() !== verified.toLowerCase()) {
    throw new Error('备份中的邮箱与 Google 确认的账号不一致。');
  }
}

function verifyIdentity(idToken, info) {
  if (idToken == null || idToken === '') return;
  let identity;
  try {
    identity = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
  } catch {}
  const expected = clientId();
  if (!identity?.sub || identity.sub !== info.sub || (expected && identity.aud !== expected) ||
      !['accounts.google.com', 'https://accounts.google.com'].includes(identity.iss)) {
    throw new Error('备份中的身份令牌与 Google 确认的账号不一致。');
  }
}

function profileFromInfo(accessToken, refreshToken, idToken, info) {
  const expected = clientId();
  if (expected && (info.azp ?? info.aud) !== expected) {
    throw new Error('这份授权属于其他应用，请使用 Antigravity 个人账号备份。');
  }
  if (!String(info.scope ?? '').split(/\s+/).includes(AICODE_SCOPE)) {
    throw new Error('这个账号的授权缺少 Antigravity 桌面权限，请通过 Google 重新授权。');
  }
  const expiresIn = Number(info.expires_in);
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error('Google 未返回有效的凭据期限，请重新导出账号。');
  }
  verifyIdentity(idToken, info);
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

async function verifyAccessToken({ accessToken, refreshToken, email, idToken }, { fetchImpl = proxyFetch, signal } = {}) {
  let info;
  try {
    const response = await fetchImpl('https://oauth2.googleapis.com/tokeninfo', {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
    });
    if (response.status === 400 || response.status === 401) {
      if (!refreshToken) {
        throw Object.assign(new Error('这份备份的访问令牌已失效，请重新导出或使用 Google 登录。'), { code: ACCESS_REJECTED });
      }
      const profile = await exchangeGoogleRefreshToken(refreshToken, { fetchImpl, signal });
      verifyEmail(email, profile.id_token_email);
      return profile;
    }
    if (!response.ok) throw new Error(`Google 验证服务返回 HTTP ${response.status}，请稍后重试。`);
    info = await response.json();
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError || error.name === 'TimeoutError') {
      throw new Error('未能从 Google 取得验证结果，请检查网络后重试。');
    }
    throw error;
  }
  if (typeof info?.email !== 'string' || !info.email || ![true, 'true'].includes(info.email_verified)) {
    throw new Error('Google 未返回已验证的账号邮箱。');
  }
  verifyEmail(email, info.email);
  return profileFromInfo(accessToken, refreshToken, idToken, info);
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
  }, options).catch(error => {
    if (error.code !== ACCESS_REJECTED) throw error;
    throw Object.assign(new Error('Google 未接受已保存的访问令牌，请重新登录这个账号。'), { code: ACCESS_REJECTED });
  });
  return { ...profile, id_token_email: verified.id_token_email,
    token: { ...profile.token, expiry: verified.token.expiry } };
}

module.exports = { ACCESS_REJECTED, preview, verifyBackup, verifyRenewedGoogleProfile };
