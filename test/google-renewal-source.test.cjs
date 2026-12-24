'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const native = require('../lab/google-native-refresh.cjs');
const { AICODE_SCOPE, configureClient } = require('../lab/google-oauth.cjs');
const { CLIENT_MISMATCH } = require('../lab/google-backup.cjs');
const { refreshStoredAccount } = require('../lab/google-renewal.cjs');
const { fixture, encoded, payload, legacy, value } = require('./helpers/google-accounts.cjs');

configureClient({ client_id: 'import-fixture' });
const email = 'user@example.test';
const refusal = () => Response.json({ error: 'unauthorized_client' }, { status: 401 });
const mockRefresh = fetchImpl => (token, options) => refreshStoredAccount(token, { ...options, fetchImpl });
const expired = token => {
  const profile = payload(email, token);
  profile.token.expiry = '2000-01-01T00:00:00Z';
  return profile;
};

test('native and imported credentials keep distinct routes through switches and slot updates', async t => {
  const nativeCalls = [];
  const oauthCalls = [];
  t.mock.method(native, 'refreshWithLanguageServer', async token => {
    nativeCalls.push(token);
    return payload(email, 'native-new');
  });
  const refresh = mockRefresh(async (url, request) => {
    if (url.endsWith('/userinfo')) return Response.json({ email, email_verified: true });
    oauthCalls.push(request.body.get('refresh_token'));
    return Response.json({ access_token: 'checked', expires_in: 3600, token_type: 'Bearer', scope: AICODE_SCOPE });
  });
  const { accounts, slot, stored } = fixture(t, { refresh });
  slot.value = encoded(expired('native'));
  await accounts.prepareAdd();
  await accounts.renewSavedAccounts();
  assert.deepEqual(nativeCalls, ['native']);
  assert.equal(stored().accounts[0].renewalSource, 'native');
  await accounts.restore(expired('imported'));
  await accounts.switchTo(email);
  slot.value = encoded(expired('imported'));
  await accounts.prepareAdd();
  await accounts.renewSavedAccounts();
  assert.deepEqual(oauthCalls, ['imported', 'imported']);
  assert.equal(stored().accounts[0].renewalSource, 'oauth');
  slot.value = encoded(expired('new-sign-in'));
  await accounts.prepareAdd();
  await accounts.renewSavedAccounts();
  assert.deepEqual(nativeCalls, ['native', 'new-sign-in']);
  assert.equal(stored().accounts[0].renewalSource, 'native');
});

test('an old 401 unauthorized_client recovers in place and uses native on the next launch', async t => {
  const calls = [];
  const refresh = mockRefresh(async () => { calls.push('oauth'); return refusal(); });
  t.mock.method(native, 'refreshWithLanguageServer', async (token, options) => {
    calls.push(token);
    await options.onRotation('rotated');
    return { kind: 'verified-native-session', profile: expired('rotated') };
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { accounts, slot, stored, seedStore, reopen } = fixture(t, { refresh });
  const current = value('active@example.test', 'other');
  slot.value = current;
  seedStore({ accounts: [legacy(email, 'original')] });
  await accounts.renewSavedAccounts();
  assert.equal(slot.value, current);
  assert.equal(stored().accounts[0].renewalSource, 'native');
  assert.equal(stored().accounts[0].pendingRefreshToken, undefined);
  assert.equal((await accounts.list()).accounts[0].refreshError, undefined);
  now += 46 * 60000;
  await reopen(refresh).switchTo(email);
  assert.deepEqual(calls, ['oauth', 'original', 'rotated']);
  assert.equal(slot.value, encoded(expired('rotated')));
});

test('a recognized unified session bypasses the import client even without source metadata', async t => {
  const refresh = mockRefresh(() => assert.fail('unexpected exchange'));
  const { accounts, seedStore, stored } = fixture(t, { refresh });
  const saved = { ...expired('unified'), unified: true };
  seedStore({ accounts: [{ email, value: encoded(saved) }] });
  t.mock.method(native, 'refreshWithLanguageServer', async (token, { savedProfile }) => {
    assert.equal(savedProfile.unified, true);
    return { ...payload(email, token), unified: true };
  });
  await accounts.renewSavedAccounts();
  assert.equal(stored().accounts[0].renewalSource, 'native');
});

test('other refusals, network failures and explicit imports never trigger a second exchange', async t => {
  const worker = t.mock.method(native, 'refreshWithLanguageServer', () => assert.fail('native fallback'));
  for (const [row, response] of [
    [{ imported: true }, refusal], [{ renewalSource: 'oauth' }, refusal],
    [{}, () => Response.json({}, { status: 401 })],
    [{}, () => Response.json({ error: 'invalid_grant' }, { status: 400 })],
    [{}, () => Response.json({ error: 'unauthorized_client' }, { status: 503 })],
    [{}, () => { throw new Error('offline'); }],
  ]) {
    const state = fixture(t, { refresh: mockRefresh(response) });
    state.seedStore({ accounts: [{ ...legacy(email, 'original'), ...row }] });
    await state.accounts.renewSavedAccounts();
    assert.ok((await state.accounts.list()).accounts[0].refreshError);
  }
  assert.equal(worker.mock.callCount(), 0);
});

test('a replaced authorization cannot start a fallback worker', async t => {
  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const worker = t.mock.method(native, 'refreshWithLanguageServer', () => assert.fail('obsolete'));
  const refresh = mockRefresh(async () => { blocked.resolve(); await release.promise; return refusal(); });
  const { accounts, stored, seedStore } = fixture(t, { refresh });
  seedStore({ accounts: [legacy(email, 'original')] });
  const round = accounts.renewSavedAccounts();
  await blocked.promise;
  await accounts.restore(payload(email, 'replacement'));
  release.resolve();
  await round;
  assert.equal(worker.mock.callCount(), 0);
  assert.equal(stored().accounts[0].value, value(email, 'replacement'));
  assert.equal((await accounts.list()).accounts[0].refreshError, undefined);
});

test('a client mismatch requires a fresh native verification and never relaxes import checks', async t => {
  const worker = t.mock.method(native, 'refreshWithLanguageServer', async () => payload(email, 'renewed'));
  for (const source of ['native', undefined, 'oauth']) {
    const state = fixture(t, {
      refresh: mockRefresh(() => assert.fail('unexpected exchange')), verifyBeforeSwitch: true,
      verifyAccess: async () => { throw Object.assign(new Error('wrong client'), { code: CLIENT_MISMATCH }); },
    });
    state.seedStore({ accounts: [{ email, value: value(email, 'original'), renewalSource: source }] });
    if (source === 'oauth') {
      await assert.rejects(state.accounts.switchTo(email), { code: CLIENT_MISMATCH });
      assert.equal(state.slot.writes, 0);
    } else {
      await state.accounts.switchTo(email);
      assert.equal(state.slot.value, value(email, 'renewed'));
    }
  }
  assert.equal(worker.mock.callCount(), 2);
});
