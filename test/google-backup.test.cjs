'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { preview, verifyBackup } = require('../lab/google-backup.cjs');
const { clientId, configureClient } = require('../lab/google-oauth.cjs');

configureClient({ client_id: 'test-client-id', client_secret: 'test-client-secret' });
const email = 'owner@example.test';
const accessToken = 'access-token-fixture';
const refreshToken = '1//refresh-token-fixture';
const aicode = 'https://www.googleapis.com/auth/aicode';
const complete = { token: { access_token: accessToken, refresh_token: refreshToken }, id_token_email: email };
const identity = payload => 'header.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.signature';
const info = {
  email, sub: 'subject-fixture', aud: clientId(), email_verified: 'true',
  expires_in: '3600', scope: `openid email ${aicode}`,
};
const tokenResponse = {
  access_token: 'new-access-token-fixture', token_type: 'Bearer', expires_in: 3600,
  scope: `openid email ${aicode}`,
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
const verifier = infoResult => async (url, init) => {
  assert.equal(url, 'https://oauth2.googleapis.com/tokeninfo');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.authorization, `Bearer ${accessToken}`);
  assert.equal(init.redirect, 'error');
  assert.doesNotMatch(JSON.stringify(init), /refresh-token-fixture/);
  return json(infoResult);
};

test('previews the selected records locally without exposing refresh tokens', () => {
  const raw = '1//another-refresh-token';
  assert.deepEqual(preview(raw), [{ label: '账号 1' }]);
  assert.deepEqual(preview(JSON.stringify([{ email, refresh_token: raw }])), [{ label: email }]);
  assert.doesNotMatch(JSON.stringify(preview(JSON.stringify([{ email, refresh_token: raw }]))), /another-refresh-token/);
  assert.match(preview(JSON.stringify({ email, refresh_token: 'short' }))[0].error, /格式无效/);
  assert.equal(preview('{"access_token":')[0].error, '无法解析账号 JSON，请检查复制的内容。');
});

test('does not send unrelated credentials in place of a refresh token', async () => {
  const never = () => assert.fail('unrelated credentials must remain local');
  const key = 'sk-fake-example-key';
  for (const text of [key, JSON.stringify(key), JSON.stringify([key]),
    JSON.stringify({ email, refresh_token: key })]) {
    await assert.rejects(verifyBackup(text, 0, { fetchImpl: never }), error => {
      assert.match(error.message, /Refresh Token/);
      assert.doesNotMatch(error.message, /sk-fake-example-key/);
      return true;
    });
  }
  await assert.rejects(verifyBackup(JSON.stringify({ email, refresh_token: '1//fixture', access_token: key }),
    0, { fetchImpl: never }), { message: 'access_token 格式无效。' });
});

test('keeps the existing complete-JSON verification with one tokeninfo request', async () => {
  const id = identity({ iss: 'https://accounts.google.com', aud: clientId(), sub: info.sub });
  const profile = await verifyBackup(JSON.stringify({ ...complete, token: { ...complete.token, id_token: id } }), 0, {
    fetchImpl: verifier(info),
  });
  assert.equal(profile.id_token_email, email);
  assert.equal(profile.id_token, id);
  assert.equal(profile.token.access_token, accessToken);
  assert.equal(profile.token.refresh_token, refreshToken);
  assert.ok(Date.parse(profile.token.expiry) > Date.now());
});

test('only the selected record is verified', async () => {
  const text = JSON.stringify({ accounts: [
    { email: 'other@example.test', refresh_token: '1//other-refresh-token' },
    complete,
  ] });
  assert.deepEqual(preview(text), [{ label: 'other@example.test' }, { label: email }]);
  const profile = await verifyBackup(text, 1, { fetchImpl: verifier(info) });
  assert.equal(profile.id_token_email, email);
});

test('renews an RT-only record and cross-checks the email in the file', async () => {
  const calls = [];
  const profile = await verifyBackup(JSON.stringify({ email, refresh_token: refreshToken }), 0, {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/token')) return json(tokenResponse);
      return json({ email, email_verified: true });
    },
  });
  assert.deepEqual(calls.map(call => call.url), [
    'https://oauth2.googleapis.com/token', 'https://openidconnect.googleapis.com/v1/userinfo',
  ]);
  assert.equal(Object.fromEntries(calls[0].init.body).refresh_token, refreshToken);
  assert.equal(profile.id_token_email, email);
  assert.equal(profile.token.access_token, 'new-access-token-fixture');
  assert.equal(profile.token.refresh_token, refreshToken);
});

test('a bare RT is renewed without a file email to cross-check', async () => {
  const profile = await verifyBackup(refreshToken, 0, {
    fetchImpl: async url => url.endsWith('/token') ? json(tokenResponse) : json({ email, email_verified: true }),
  });
  assert.equal(profile.id_token_email, email);
});

test('falls back to the RT when the access token has expired', async () => {
  const urls = [];
  const profile = await verifyBackup(JSON.stringify(complete), 0, {
    fetchImpl: async (url, init) => {
      urls.push(url);
      if (url.endsWith('/tokeninfo')) return json({ error: 'invalid_token' }, 401);
      if (url.endsWith('/token')) {
        assert.equal(Object.fromEntries(init.body).refresh_token, refreshToken);
        return json(tokenResponse);
      }
      return json({ email, email_verified: true });
    },
  });
  assert.deepEqual(urls, [
    'https://oauth2.googleapis.com/tokeninfo',
    'https://oauth2.googleapis.com/token',
    'https://openidconnect.googleapis.com/v1/userinfo',
  ]);
  assert.equal(profile.token.access_token, 'new-access-token-fixture');
});

test('reports an email mismatch for both verified access tokens and renewed RTs', async () => {
  await assert.rejects(verifyBackup(JSON.stringify(complete), 0, {
    fetchImpl: verifier({ ...info, email: 'different@example.test' }),
  }), /邮箱与 Google 确认的账号不一致/);
  await assert.rejects(verifyBackup(JSON.stringify({ email, refresh_token: refreshToken }), 0, {
    fetchImpl: async url => url.endsWith('/token')
      ? json(tokenResponse) : json({ email: 'different@example.test', email_verified: true }),
  }), /邮箱与 Google 确认的账号不一致/);
});

test('rejects another app, an unverified email, a missing grant, and a missing expiry', async () => {
  for (const [patch, message] of [
    [{ aud: 'another-client' }, /其他应用/],
    [{ email_verified: 'false' }, /已验证/],
    [{ scope: 'openid email' }, /桌面权限/],
    [{ expires_in: 0 }, /期限/],
  ]) {
    await assert.rejects(verifyBackup(JSON.stringify(complete), 0, {
      fetchImpl: verifier({ ...info, ...patch }),
    }), message);
  }
  await assert.rejects(verifyBackup(JSON.stringify({
    ...complete, token: { ...complete.token, id_token: 'malformed' },
  }), 0, { fetchImpl: verifier(info) }), /身份令牌/);
});

test('surfaces revoked grants, missing aicode scope, and network failures distinctly', async () => {
  await assert.rejects(verifyBackup(JSON.stringify({ refresh_token: refreshToken }), 0, {
    fetchImpl: async () => json({ error: 'invalid_grant' }, 400),
  }), /已撤销或需要重新登录/);
  await assert.rejects(verifyBackup(JSON.stringify({ refresh_token: refreshToken }), 0, {
    fetchImpl: async () => json({ ...tokenResponse, scope: 'openid email' }),
  }), /缺少.*aicode/);
  await assert.rejects(verifyBackup(JSON.stringify({ refresh_token: refreshToken }), 0, {
    fetchImpl: async () => { throw new TypeError('network fixture'); },
  }), /无法连接 Google/);
  await assert.rejects(verifyBackup(JSON.stringify(complete), 0, {
    fetchImpl: async () => { throw new TypeError(`failed ${refreshToken}`); },
  }), error => {
    assert.equal(error.message, '未能从 Google 取得验证结果，请检查网络后重试。');
    assert.doesNotMatch(error.message, /refresh-token-fixture/);
    return true;
  });
});

test('expired access fallback records rotation before email verification fails', async () => {
  const rotations = [];
  await assert.rejects(verifyBackup(JSON.stringify(complete), 0, {
    onRotation: value => rotations.push(value),
    fetchImpl: async url => {
      if (url.endsWith('/tokeninfo')) return json({}, 401);
      if (url.endsWith('/token')) return json({ ...tokenResponse, refresh_token: 'rotated' });
      return new Response('proxy page');
    },
  }), { renewalReason: 'malformed_response', retryableRenewal: true });
  assert.deepEqual(rotations, ['rotated']);
});

test('native profile checks distinguish temporary failures from missing permission', async () => {
  const { verifyRenewedGoogleProfile } = require('../lab/google-backup.cjs');
  for (const [fetchImpl, reason] of [
    [async () => json({}, 503), 'unavailable'],
    [async () => { throw new Error('offline'); }, 'network'],
    [async () => new Response('proxy page'), 'malformed_response'],
    [verifier({ ...info, scope: undefined }), 'missing_scope_data'],
    [verifier({ ...info, scope: 'email' }), 'missing_scope'],
  ]) {
    const expected = reason === 'missing_scope' ? { code: 'GOOGLE_REAUTH_REQUIRED' } : { retryableRenewal: true };
    await assert.rejects(verifyRenewedGoogleProfile(complete, email, { fetchImpl }), { renewalReason: reason, ...expected });
  }
});

test('import cannot request the isolated native client check', async () => {
  const options = { nativeExchange: true, fetchImpl: verifier({ ...info, azp: 'other-client' }) };
  await assert.rejects(verifyBackup(JSON.stringify(complete), 0, options), { code: 'GOOGLE_CLIENT_MISMATCH' });
});
