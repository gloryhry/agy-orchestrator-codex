'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { createSiwcAuth, formatSiwcError, SIWC_ISSUER, SIWC_RESOURCE_URL } = require('../lab/siwc.cjs');
const { generate } = require('../lab/provider.cjs');
const { discoverModels } = require('../lab/model-discovery.cjs');
const { variantsFor } = require('../lab/native-models.cjs');

const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
function fixture(t, options = {}) {
  const issuer = options.issuer ?? 'https://auth.example.test';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-siwc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storageFile = path.join(dir, 'state');
  const key = crypto.randomBytes(32);
  const state = { time: Date.now(), available: true, refreshes: 0 };
  const encryption = {
    isAvailable: () => state.available,
    encrypt(s) {
      const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(s), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]);
    },
    decrypt(b) {
      const cipher = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
      cipher.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([cipher.update(b.subarray(28)), cipher.final()]).toString();
    },
  };
  function jwt(nonce, kid) {
    const encode = x => Buffer.from(JSON.stringify(x)).toString('base64url');
    const data = `${encode({ alg: 'RS256', kid })}.${encode({ iss: issuer, sub: 'account', aud: options.aud || 'assigned', nonce: options.nonce || nonce, iat: Math.floor(state.time / 1000) + (options.skew || 0), exp: Math.floor(state.time / 1000) + (options.skew || 0) + 600 })}`;
    return `${data}.${options.badSignature ? 'AAAA' : crypto.sign('RSA-SHA256', Buffer.from(data), pair.privateKey).toString('base64url')}`;
  }
  async function replyTo(endpoint, body) {
    if (endpoint.startsWith('/.well-known')) return Response.json({ issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', jwks_uri: issuer + '/keys', revocation_endpoint: issuer + '/revoke' });
    if (endpoint === '/keys') return state.keyOutage ? new Response(null, { status: 503 }) : Response.json({ keys: ['initial', 'new'].map(kid => ({ ...pair.publicKey.export({ format: 'jwk' }), kid })).filter(k => state.refreshes || k.kid === 'initial') });
    if (endpoint === '/revoke') { state.revoked = body.get('token'); return new Response(); }
    assert.equal(endpoint, '/token');
    assert.equal(body.get('resource'), SIWC_RESOURCE_URL);
    assert.equal(body.get('client_id'), 'assigned');
    if (body.get('grant_type') === 'refresh_token') {
      ++state.refreshes;
      await state.refreshGate;
      if (state.invalidGrant) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ access_token: 'rotated', refresh_token: 'next-refresh', token_type: 'Bearer', expires_in: 120, id_token: jwt(undefined, 'new') });
    }
    assert.equal(body.get('redirect_uri'), state.callback);
    assert.equal(crypto.createHash('sha256').update(body.get('code_verifier')).digest('base64url'), state.challenge);
    if (options.denyExchange) return new Response(null, { status: 403 });
    return Response.json({ access_token: 'first-token', refresh_token: 'first-refresh', token_type: 'Bearer', expires_in: 120, scope, id_token: jwt(state.nonce, 'initial') });
  }
  const runtime = { issuer, storageFile, encryption, now: () => state.time,
    async fetch(url, init) {
      assert.equal(init.redirect, 'error');
      return replyTo(new URL(url).pathname, init.body);
    },
    async openBrowser(url) {
      const q = new URL(url).searchParams;
      assert.equal(q.get('client_id'), 'dynamic_agent_client');
      assert.equal(q.get('agent_name_hint'), 'AGY Lab');
      assert.equal(q.get('scope'), scope);
      assert.equal(q.get('resource'), SIWC_RESOURCE_URL);
      assert.equal(q.get('code_challenge_method'), 'S256');
      Object.assign(state, { callback: q.get('redirect_uri'), nonce: q.get('nonce'), challenge: q.get('code_challenge') });
      if (options.cancel) return options.cancel.abort();
      const bad = await fetch(`${state.callback}?state=wrong&error=access_denied`);
      assert.equal(bad.status, 400);
      await bad.text();
      const reply = await fetch(`${state.callback}?state=${q.get('state')}&${options.denied ? 'error=access_denied' : 'code=private-code&client_id=assigned'}`);
      assert.equal(reply.status, 200);
      assert.doesNotMatch(await reply.text(), /private-code|assigned|access_denied/);
    },
  };
  return { auth: createSiwcAuth(runtime), runtime, state, storageFile, replyTo };
}

test('desktop completes browser sign-in when the OIDC discovery URL returns 403', async t => {
  const { runtime, storageFile, replyTo } = fixture(t, { issuer: SIWC_ISSUER });
  const electron = {
    app: { getPath: () => path.dirname(storageFile) },
    safeStorage: { isEncryptionAvailable: runtime.encryption.isAvailable,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: runtime.encryption.encrypt, decryptString: runtime.encryption.decrypt },
  };
  const load = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'electron' ? electron : load.call(this, name, ...args);
  });
  const steps = [];
  mockUpstream(t, (url, { body }) => {
    const target = new URL(url);
    assert.equal(target.origin, SIWC_ISSUER);
    steps.push(target.pathname);
    if (target.pathname === '/.well-known/openid-configuration') return new Response(null, { status: 403 });
    if (target.pathname === '/api/accounts/oauth/token') return replyTo('/token', new URLSearchParams(body));
    assert.equal(target.pathname, '/.well-known/jwks.json');
    return replyTo('/keys');
  });
  const accounts = require('../lab/siwc-desktop.cjs');
  const [account] = await accounts.add({ openBrowser(url) {
    const target = new URL(url);
    assert.equal(target.origin, SIWC_ISSUER);
    steps.push(target.pathname);
    return runtime.openBrowser(url);
  } });
  assert.equal(account.sharing, true);
  assert.deepEqual(steps, ['/api/accounts/authorize', '/api/accounts/oauth/token', '/.well-known/jwks.json']);
});

test('identifies a 403 returned by the authorization code exchange', async t => {
  const { auth } = fixture(t, { denyExchange: true });
  await assert.rejects(auth.signIn(), { code: 'siwc_request_failed', message: '用授权码换取登录凭据失败：ChatGPT 拒绝了请求。 (HTTP 403)' });
});

test('reports organization policy denials without disclosing the OAuth response or assuming a plan', async t => {
  const { auth, storageFile } = fixture(t);
  const code = '3p_delegated_access_policy_denied';
  const check = error => {
    assert.equal(error.code, code);
    assert.match(error.message, /组织.*管理员/);
    assert.doesNotMatch(error.message, /private|Team|Plus|Pro/);
    return true;
  };
  for (const params of [{ error: code }, { error: 'access_denied', error_code: code }]) {
    await assert.rejects(auth.signIn({ async openBrowser(target) {
      const query = new URL(target).searchParams;
      const callback = new URL(query.get('redirect_uri'));
      callback.search = new URLSearchParams({ state: query.get('state'), ...params, error_description: 'private' });
      const response = await fetch(callback);
      assert.equal(response.status, 200);
      assert.doesNotMatch(await response.text(), /private|policy_denied/);
    } }), check);
  }
  assert.equal(fs.existsSync(storageFile), false);
  check(formatSiwcError({ error: { code, message: 'private' } }, 403));
  check(formatSiwcError({ error_code: code }, 403));
  check(formatSiwcError({ error: 'access_denied', error_code: code }, 403));
  assert.equal(formatSiwcError({ error: 'access_denied' }, 403).code, 'access_denied');
});

test('verifies OAuth, encrypts credentials, checkpoints rotation and revokes', async t => {
  const { auth, state, storageFile } = fixture(t);
  assert.deepEqual(await auth.signIn(), { status: 'connected', sharing: true, account: {} });
  assert.equal(auth.getSubject(), 'account');
  if (process.platform !== 'win32') assert.equal(fs.statSync(storageFile).mode & 0o777, 0o600);
  const before = fs.readFileSync(storageFile, 'utf8');
  assert.doesNotMatch(before, /first-token|first-refresh|assigned/);
  state.available = false;
  await assert.rejects(auth.signIn(), /密钥存储/);
  assert.equal(fs.readFileSync(storageFile, 'utf8'), before);
  state.available = true;
  state.time += 61000;
  state.keyOutage = true;
  const results = await Promise.allSettled([auth.getAccessToken(), auth.getAccessToken()]);
  assert.equal(state.refreshes, 1);
  assert.ok(results.every(x => x.reason?.code === 'identity_verification_unavailable'));
  state.keyOutage = false;
  assert.equal(await auth.getAccessToken(), 'rotated');
  assert.equal(state.refreshes, 1);
  assert.equal((await auth.signOut()).remoteRevoked, true);
  assert.equal(state.revoked, 'next-refresh');
  await assert.rejects(auth.getAccessToken(), /请登录/);
});
for (const options of [{ aud: 'wrong' }, { nonce: 'wrong' }, { badSignature: true }, { denied: true }]) {
  test(`rejects invalid OAuth result: ${Object.keys(options)[0]}`, async t => {
    const { auth } = fixture(t, options);
    await assert.rejects(auth.signIn(), error => ['invalid_id_token', 'access_denied'].includes(error.code));
    assert.equal(auth.getStatus().sharing, false);
  });
}
test('accepts tokens from an issuer whose clock is a few minutes ahead', async t => {
  const { auth } = fixture(t, { skew: 120 });
  assert.equal((await auth.signIn()).status, 'connected');
});
test('reports a local clock that is far off instead of an invalid identity', async t => {
  const { auth } = fixture(t, { skew: 400 });
  await assert.rejects(auth.signIn(), error => error.code === 'clock_skew' && /同步系统时间/.test(error.message));
});
test('aborting sign-in closes the callback', async t => {
  const cancel = new AbortController();
  const { auth, state } = fixture(t, { cancel });
  await assert.rejects(auth.signIn({ signal: cancel.signal }), { name: 'AbortError' });
  await assert.rejects(fetch(state.callback));
});
test('invalid refresh grant requires reauthentication', async t => {
  const { auth, state } = fixture(t);
  await auth.signIn();
  state.time += 61000;
  state.invalidGrant = true;
  await assert.rejects(auth.getAccessToken(), { code: 'invalid_grant' });
  assert.equal(auth.getStatus().status, 'reauth_required');
});
test('logout wins against an outstanding token rotation', async t => {
  const { auth, state } = fixture(t);
  await auth.signIn();
  state.time += 61000;
  let release;
  state.refreshGate = new Promise(resolve => { release = resolve; });
  const rejected = assert.rejects(auth.getAccessToken(), /状态已更改/);
  await auth.signOut();
  release();
  await rejected;
  assert.equal(auth.getStatus().status, 'disconnected');
});

test('uses the fixed subscription endpoint for catalog and Responses without API fallback', async t => {
  const connection = { id: 'a', model: 'example', authType: 'siwc', apiKey: 'fixture', baseUrl: 'https://wrong.test' };
  const replies = [Response.json({ models: [{ slug: 'example', display_name: 'Example', visibility: 'list' }, { slug: 'private', visibility: 'hidden' }] }),
    new Response('data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"Done"}]}]}}\n\n'),
    Response.json({ error: { message: 'secret' } }, { status: 401 }),
    Response.json({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }, { status: 429 })];
  const mock = mockUpstream(t, (url, init) => {
    const generating = init.method === 'POST';
    assert.equal(init.method, generating ? 'POST' : 'GET');
    assert.equal(url, SIWC_RESOURCE_URL + (generating ? '/responses' : '/models'));
    assert.equal(init.headers.authorization, 'Bearer fixture');
    if (generating) assert.deepEqual(JSON.parse(init.body), { model: 'example', input: [{ role: 'developer', content: 'Guide' }, { role: 'user', content: 'Hi' }], store: false, stream: true });
    return replies.shift();
  });
  assert.deepEqual(await discoverModels(connection), [{ id: 'example', displayName: 'Example' }]);
  assert.match(variantsFor(connection)[0].label, /ChatGPT 订阅/);
  const run = () => generate({ connection, cacheKey: 'unused', request: { systemInstruction: { parts: [{ text: 'Guide' }] }, contents: [{ role: 'user', parts: [{ text: 'Hi' }] }], generationConfig: { maxOutputTokens: 40 } }, onChunk() {} });
  await run();
  await assert.rejects(run(), /重新登录/);
  await assert.rejects(run(), /额度已达上限/);
  for (const request of [() => discoverModels(connection), run]) {
    replies.push(Response.redirect('https://wrong.test'));
    await assert.rejects(request(), error => error.cause?.code === 'ERR_UNEXPECTED_REDIRECT');
  }
  assert.equal(mock.mock.callCount(), 6);
});
