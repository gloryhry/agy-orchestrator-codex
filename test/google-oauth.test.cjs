'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { configureClient, exchangeGoogleRefreshToken, isConfigured, requestGoogleToken, verifyGoogleToken } = require('../lab/google-oauth.cjs');

const DESKTOP_CLIENT = { client_id: 'test-client-id', client_secret: 'test-client-secret' };
configureClient(DESKTOP_CLIENT);
const refreshToken = '1//refresh-token-fixture';
const accessToken = 'access-token-fixture';
const aicode = 'https://www.googleapis.com/auth/aicode';
const tokenResponse = {
  access_token: accessToken, token_type: 'Bearer', expires_in: 3600, scope: `openid email ${aicode}`,
};
const userinfo = { email: ' User@Example.test ', email_verified: true };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });

test('reports whether the desktop client is configured', () => {
  assert.equal(isConfigured(), true);
  configureClient(null);
  assert.equal(isConfigured(), false);
  configureClient(DESKTOP_CLIENT);
  assert.equal(isConfigured(), true);
});

test('renews an RT with the public desktop client and verifies the email', async () => {
  const calls = [];
  const started = Date.now();
  const result = await exchangeGoogleRefreshToken(refreshToken, {
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return calls.length === 1 ? json(tokenResponse) : json(userinfo);
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  const form = Object.fromEntries(calls[0].options.body);
  assert.equal(form.grant_type, 'refresh_token');
  assert.equal(form.refresh_token, refreshToken);
  assert.equal(form.client_id, DESKTOP_CLIENT.client_id);
  assert.equal(form.client_secret, DESKTOP_CLIENT.client_secret);
  assert.equal(calls[1].url, 'https://openidconnect.googleapis.com/v1/userinfo');
  assert.equal(calls[1].options.headers.authorization, `Bearer ${accessToken}`);
  for (const call of calls) {
    assert.equal(call.options.redirect, 'error');
    assert.ok(call.options.signal instanceof AbortSignal);
  }
  assert.deepEqual(result, {
    token: {
      access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer',
      expiry: result.token.expiry,
    },
    auth_method: 'consumer', id_token_email: 'user@example.test',
  });
  const remaining = Date.parse(result.token.expiry) - started;
  assert.ok(remaining > 3595000 && remaining < 3605000);
});

test('keeps a rotated refresh token and identity token when importing without a saved profile', async () => {
  const result = await exchangeGoogleRefreshToken(refreshToken, {
    fetchImpl: async url => url.endsWith('/token')
      ? json({ ...tokenResponse, token_type: 'bearer', refresh_token: '1//rotated', id_token: 'identity' })
      : json(userinfo),
  });
  assert.equal(result.token.refresh_token, '1//rotated');
  assert.equal(result.token.token_type, 'Bearer');
  assert.equal(result.id_token, 'identity');
});

test('renews a saved OAuth profile with fresh credentials and retains native metadata', async () => {
  const savedProfile = {
    auth_method: 'native-fixture-method', id_token_email: 'User@Example.test',
    id_token: 'stale-identity-fixture', writer_id: 'previous-writer-fixture',
    native_metadata: { fixture: true },
    token: {
      access_token: 'stale-access-fixture', refresh_token: refreshToken, token_type: 'Bearer',
      expiry: '2000-01-01T00:00:00.000Z', native_token_field: 'stale-field-fixture',
    },
  };
  const rotated = '1//rotated-fixture';
  const renewed = await exchangeGoogleRefreshToken(refreshToken, {
    savedProfile,
    fetchImpl: async url => url.endsWith('/token')
      ? json({ ...tokenResponse, refresh_token: rotated, id_token: 'fresh-identity-fixture' })
      : json(userinfo),
  });
  assert.deepEqual(renewed, {
    auth_method: 'native-fixture-method', id_token_email: 'user@example.test',
    native_metadata: { fixture: true },
    token: { access_token: accessToken, refresh_token: rotated, token_type: 'Bearer', expiry: renewed.token.expiry },
  });
  assert.ok(Date.parse(renewed.token.expiry) > Date.now());
});

test('checks the aicode grant at Google when the token response omits scopes', async () => {
  for (const scope of [aicode, 'openid email', undefined]) {
    let calls = 0;
    const result = exchangeGoogleRefreshToken(refreshToken, { fetchImpl: async url => {
      if (url.endsWith('/token')) return json({ ...tokenResponse, scope: undefined });
      if (url.endsWith('/tokeninfo')) {
        assert.equal(++calls, 1);
        return json({ scope });
      }
      return json(userinfo);
    } });
    if (scope === aicode) assert.equal((await result).id_token_email, 'user@example.test');
    else await assert.rejects(result, scope === undefined ? /未返回账号授权范围/ : /缺少.*aicode/);
  }
});

test('checkpoints a saved account rotation before a subsequent verification request can fail', async () => {
  const events = [];
  const rotated = '1//rotated-fixture';
  await assert.rejects(exchangeGoogleRefreshToken(refreshToken, {
    client: { client_id: 'fixture' },
    fetchImpl: async url => {
      if (url.endsWith('/token')) return json({ ...tokenResponse, scope: undefined, refresh_token: rotated });
      events.push('verification');
      throw new Error('offline');
    },
    onRotation: async next => {
      assert.equal(next, rotated);
      await Promise.resolve();
      events.push('checkpoint');
    },
  }), /无法连接 Google/);
  assert.deepEqual(events, ['checkpoint', 'verification']);
});

test('distinguishes revoked grants, missing desktop permission, and outages', async () => {
  const cases = [
    [() => json({ error: 'invalid_grant', error_description: refreshToken }, 400), /已撤销或需要重新登录/, 'GOOGLE_REAUTH_REQUIRED'],
    [() => json({ error: 'invalid_client' }, 401), /客户端配置/],
    [() => json({ error: 'temporarily_unavailable' }, 503), /暂时不可用/],
    [() => json({ ...tokenResponse, scope: 'openid email' }), /缺少.*aicode/, 'GOOGLE_REAUTH_REQUIRED'],
  ];
  for (const [respond, message, code] of cases) {
    await assert.rejects(exchangeGoogleRefreshToken(refreshToken, { fetchImpl: async () => respond() }), error => {
      assert.match(error.message, message);
      assert.equal(error.code, code);
      assert.doesNotMatch(error.message, /refresh-token-fixture|access-token-fixture/);
      return true;
    });
  }
});

test('rejects malformed token responses and unverified identities', async () => {
  for (const patch of [
    { access_token: '' }, { token_type: 'mac' }, { expires_in: 0 }, { expires_in: '3600' },
    { refresh_token: '' },
  ]) {
    await assert.rejects(exchangeGoogleRefreshToken(refreshToken, {
      fetchImpl: async () => json({ ...tokenResponse, ...patch }),
    }), /访问令牌格式无效/);
  }
  for (const info of [
    { email: 'user@example.test', email_verified: false },
    { email: 'user@example.test' },
    { email: 'not-an-email', email_verified: true },
  ]) {
    let calls = 0;
    await assert.rejects(exchangeGoogleRefreshToken(refreshToken, {
      fetchImpl: async () => calls++ === 0 ? json(tokenResponse) : json(info),
    }), /未返回已验证的邮箱/);
  }
});

test('reports network failures without copying credentials or the fetch error', async () => {
  await assert.rejects(exchangeGoogleRefreshToken(refreshToken, {
    fetchImpl: async () => { throw new Error(`failed with ${refreshToken}`); },
  }), error => {
    assert.equal(error.message, '无法连接 Google 或读取响应，请检查网络后重试。');
    assert.doesNotMatch(error.message, /refresh-token-fixture/);
    return true;
  });
});

test('retries only verification with independent request deadlines and preserves original expiry', async () => {
  const signals = new Set();
  let attempts = 0;
  const options = { fetchImpl: async (url, { signal }) => {
    signals.add(signal);
    if (url.endsWith('/token')) return json({ ...tokenResponse, scope: undefined });
    if (url.endsWith('/tokeninfo')) return json({ scope: aicode });
    return ++attempts === 1 ? json({ error: accessToken }, 429) : json(userinfo);
  } };
  const candidate = await requestGoogleToken(refreshToken, options);
  await assert.rejects(verifyGoogleToken(candidate, refreshToken, options), error => {
    assert.equal(error.renewalStage, 'userinfo');
    assert.equal(error.renewalReason, 'rate_limit');
    assert.equal(error.httpStatus, 429);
    assert.equal(error.retryableRenewal, true);
    assert.match(error.renewalHint, /核实账号信息/);
    assert.doesNotMatch(JSON.stringify(error), /access-token-fixture/);
    return true;
  });
  const profile = await verifyGoogleToken(candidate, refreshToken, options);
  assert.equal(Date.parse(profile.token.expiry), candidate.expiresAt);
  assert.equal(signals.size, 5);
});

test('classifies scope failures and honors caller cancellation before the next request', async () => {
  const candidate = { token: { ...tokenResponse, scope: undefined }, expiresAt: Date.now() + 3600000 };
  await assert.rejects(verifyGoogleToken(candidate, refreshToken, {
    fetchImpl: async () => json({ scope: 'email' }),
  }), { renewalStage: 'scope', renewalReason: 'missing_scope', code: 'GOOGLE_REAUTH_REQUIRED', httpStatus: 200 });
  let calls = 0;
  await assert.rejects(verifyGoogleToken(candidate, refreshToken, {
    fetchImpl: async () => { calls++; }, signal: AbortSignal.abort(),
  }), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('malformed Google responses never request reauthorization', async () => {
  for (const stage of ['token', 'scope', 'userinfo']) {
    for (const invalid of [new Response('<html>Proxy error</html>'), json({})]) {
      const fetchImpl = async url => {
        if (url.endsWith('/token') && stage !== 'token') {
          return json({ ...tokenResponse, scope: stage === 'scope' ? undefined : aicode });
        }
        return invalid;
      };
      await assert.rejects(exchangeGoogleRefreshToken(refreshToken, { fetchImpl }), error => {
        assert.equal(error.renewalStage, stage);
        assert.equal(error.retryableRenewal, true);
        assert.doesNotMatch(error.renewalHint, /重新授权|重新登录|Proxy error/);
        return true;
      });
    }
  }
});
