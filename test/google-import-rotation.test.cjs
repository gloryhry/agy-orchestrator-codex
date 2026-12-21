'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, legacy, payload, encoded, value } = require('./helpers/google-accounts.cjs');
const { AICODE_SCOPE } = require('../lab/google-oauth.cjs');

const email = 'saved@example.test';
const original = '1//original-fixture';
const rotated = '1//rotated-fixture';
const networkForbidden = { client: { client_id: 'test' }, fetchImpl: () => assert.fail('unexpected token exchange') };

test('a duplicate import of the current login does not exchange its refresh token', async t => {
  const { accounts, slot, stored } = fixture(t);
  slot.value = value(email, original);
  assert.deepEqual(await accounts.importBackup(original, 0, networkForbidden), { email, current: true });
  await assert.rejects(accounts.importBackup(JSON.stringify({ email: 'other@example.test', refresh_token: original }),
    0, networkForbidden), /另一个已保存/);
  assert.equal(stored().accounts[0].value, slot.value);
  assert.equal(slot.writes, 0);
});

test('a pending rotation cannot be bound to another account', async t => {
  const { accounts, seedStore, stored } = fixture(t);
  const row = { ...legacy(email, original), pendingRefreshToken: rotated };
  seedStore({ accounts: [row] });
  await assert.rejects(accounts.restore(payload('other@example.test', rotated)), /另一个已保存/);
  await assert.rejects(accounts.importBackup(original, 0, networkForbidden), /刷新令牌已更新/);
  assert.deepEqual(stored().accounts, [row]);
});

test('checkpoints rotation even if the active login temporarily loses its identity', async t => {
  const tokens = [];
  const { accounts, seedStore, stored, slot } = fixture(t, { refresh: async (token, { onRotation }) => {
    tokens.push(token);
    if (token === original) {
      slot.value = encoded({ token: payload(email, 'other').token });
      await onRotation(rotated);
      throw new Error('temporary verification failure');
    }
    return payload(email, token);
  } });
  seedStore({ accounts: [legacy(email, original)] });
  await accounts.renewSavedAccounts();
  assert.equal(stored().accounts[0].pendingRefreshToken, rotated);
  slot.value = undefined;
  await accounts.switchTo(email);
  assert.deepEqual(tokens, [original, rotated]);
});

test('reimport shares an in-flight background exchange instead of submitting the same token', async t => {
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { accounts, seedStore, stored } = fixture(t, { refresh: async (token, { onRotation }) => {
    started.resolve();
    await resume.promise;
    await onRotation(rotated);
    return payload(email, rotated);
  } });
  seedStore({ accounts: [legacy(email, original)] });
  const round = accounts.renewSavedAccounts();
  await started.promise;
  const result = accounts.importBackup(original, 0, networkForbidden);
  await accounts.list();
  resume.resolve();
  assert.deepEqual(await result, { email, current: false });
  await round;
  assert.equal(stored().accounts[0].value, value(email, rotated));
});

test('a reimport checkpoints a rotation before a failed email lookup', async t => {
  const { accounts, seedStore, stored } = fixture(t);
  seedStore({ accounts: [legacy(email, original)] });
  await assert.rejects(accounts.importBackup(original, 0, {
    client: { client_id: 'test' },
    fetchImpl: async url => {
      if (url.endsWith('/token')) return Response.json({
        access_token: 'access-fixture', refresh_token: rotated, token_type: 'Bearer', expires_in: 3600, scope: AICODE_SCOPE,
      });
      throw new Error('offline');
    },
  }), /无法连接/);
  assert.equal(stored().accounts[0].pendingRefreshToken, rotated);
});

test('background renewal skips legacy aliases of the live refresh token before the first list', async t => {
  const calls = [];
  const { accounts, slot, seedStore } = fixture(t, { refresh: async token => {
    calls.push(token);
    return payload(email, rotated);
  } });
  slot.value = value('current@example.test', original);
  seedStore({ accounts: [legacy(email, original)] });
  await accounts.renewSavedAccounts();
  assert.deepEqual(calls, []);
});

test('retains rotation when Google returns an unusable access token lifetime', async t => {
  const { accounts, seedStore, stored } = fixture(t);
  const saved = legacy(email, original);
  seedStore({ accounts: [saved] });
  await assert.rejects(accounts.importBackup(original, 0, {
    client: { client_id: 'test' },
    fetchImpl: async () => Response.json({
      access_token: 'access-fixture', refresh_token: rotated, token_type: 'Bearer', expires_in: 0,
    }),
  }), /访问令牌格式无效/);
  assert.deepEqual(stored().accounts, [{ ...saved, pendingRefreshToken: rotated }]);
});
