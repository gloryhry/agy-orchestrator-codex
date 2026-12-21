'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AICODE_SCOPE, configureClient } = require('../lab/google-oauth.cjs');
const { refreshStoredAccount } = require('../lab/google-renewal.cjs');
const { fixture, payload, encoded, legacy } = require('./helpers/google-accounts.cjs');

configureClient({ client_id: 'fixture' });
const email = 'saved@example.test';
const granted = { access_token: 'candidate', token_type: 'Bearer', expires_in: 3600, scope: AICODE_SCOPE };
const verified = { email, email_verified: true };

function setup(t, fetchImpl) {
  let now = Date.parse('2026-12-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const state = fixture(t, { refresh: (token, options) => refreshStoredAccount(token, { ...options, fetchImpl }) });
  state.seedStore({ accounts: [legacy(email, 'original')] });
  return { ...state, advance: ms => { now += ms; } };
}

test('starts 15 minutes early, retries at 30s, 1m and 3m, then slows down', async t => {
  let attempts = 0;
  const { accounts, seedStore, advance } = setup(t, async () => {
    attempts++;
    return Response.json({}, { status: 503 });
  });
  const saved = payload(email, 'original');
  saved.token.expiry = new Date(Date.now() + 900_001).toISOString();
  seedStore({ accounts: [{ email, value: encoded(saved) }] });
  const deadlines = [];
  accounts.onRenewalChange(at => { if (at) deadlines.push(at); });
  await accounts.renewSavedAccounts();
  assert.equal(attempts, 0);
  advance(1);
  await accounts.renewSavedAccounts();
  for (const [index, delay] of [30_000, 60_000, 180_000, 900_000].entries()) {
    assert.equal(deadlines[index], Date.now() + delay);
    advance(delay - 1);
    await accounts.renewSavedAccounts();
    assert.equal(attempts, index + 1);
    advance(1);
    await accounts.renewSavedAccounts();
    assert.equal(attempts, index + 2);
  }
});

test('retries verification without exchanging twice, even after rotation', async t => {
  const calls = [];
  const { accounts, stored, slot, advance } = setup(t, async (url, opts) => {
    calls.push(url.split('/').pop());
    if (url.endsWith('/token')) return Response.json({ ...granted, refresh_token: 'rotated' });
    assert.equal(opts.headers.authorization, 'Bearer candidate');
    if (calls.length === 2) throw new Error('offline');
    return Response.json(verified);
  });
  await accounts.renewSavedAccounts();
  assert.match((await accounts.list()).accounts[0].refreshError, /核实账号信息/);
  assert.equal(stored().accounts[0].pendingRefreshToken, 'rotated');
  assert.doesNotMatch(JSON.stringify(stored()), /candidate/);
  assert.equal(slot.writes, 0);
  advance(30_000);
  await accounts.renewSavedAccounts();
  assert.deepEqual(calls, ['token', 'userinfo', 'userinfo']);
  assert.equal((await accounts.list()).accounts[0].refreshError, undefined);
  assert.equal(stored().accounts[0].pendingRefreshToken, undefined);
  await accounts.switchTo(email);
  const installed = JSON.parse(slot.payloadOf(slot.value));
  assert.equal(installed.id_token_email, email);
  assert.equal(installed.token.access_token, 'candidate');
  assert.equal(installed.token.refresh_token, 'rotated');
  assert.equal(Date.parse(installed.token.expiry), Date.now() + 3570000);
});

test('does not reuse an expired or superseded candidate', async t => {
  for (const scenario of ['expire', 'replace', 'remove']) {
    await t.test(scenario, async t => {
      const tokens = [];
      const { accounts, advance } = setup(t, async (url, opts) => {
        if (!url.endsWith('/token')) throw new Error('offline');
        tokens.push(opts.body.get('refresh_token'));
        return Response.json(granted);
      });
      await accounts.renewSavedAccounts();
      if (scenario === 'expire') advance(3600000);
      else {
        if (scenario === 'remove') await accounts.remove(email);
        const replacement = payload(email, scenario === 'remove' ? 'original' : 'new');
        replacement.token.expiry = new Date(Date.now() - 1).toISOString();
        await accounts.restore(replacement);
      }
      await accounts.renewSavedAccounts();
      assert.deepEqual(tokens, ['original', scenario === 'replace' ? 'new' : 'original']);
    });
  }
});

test('missing scope pauses background renewal and identifies the permission', async t => {
  let attempts = 0;
  const { accounts, advance } = setup(t, async () => {
    attempts++;
    return Response.json({ ...granted, scope: 'email' });
  });
  await accounts.renewSavedAccounts();
  assert.match((await accounts.list()).accounts[0].refreshError, /aicode.*重新授权/);
  advance(3600000);
  await accounts.renewSavedAccounts();
  assert.equal(attempts, 1);
});

test('a due retry starts while an unrelated slow account is still pending', async t => {
  const release = Promise.withResolvers();
  const failed = Promise.withResolvers();
  let attempts = 0;
  const { accounts, advance, seedStore } = setup(t, async (url, request) => {
    if (url.endsWith('/userinfo')) return Response.json(verified);
    if (request.body.get('refresh_token') === 'slow') {
      await release.promise;
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    if (++attempts === 1) throw new Error('offline');
    return Response.json(granted);
  });
  seedStore({ accounts: [legacy(email, 'original'), legacy('slow@example.test', 'slow')] });
  accounts.onRenewalChange(at => { if (Number.isFinite(at)) failed.resolve(); });
  const round = accounts.renewSavedAccounts();
  await failed.promise;
  advance(30_000);
  assert.equal(accounts.renewSavedAccounts(), round);
  await new Promise(setImmediate);
  try {
    assert.equal(attempts, 2);
    assert.equal((await accounts.list()).accounts[0].refreshError, undefined);
  } finally {
    release.resolve();
    await round;
  }
});

test('short-lived tokens get a usable interval even across restarts', async t => {
  let count = 0;
  const refresh = async () => {
    count++;
    const saved = payload(email, 'original');
    saved.token.expiry = new Date(Date.now() + 900_000).toISOString();
    return saved;
  };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { accounts, seedStore, reopen } = fixture(t, { refresh });
  seedStore({ accounts: [legacy(email, 'original')] });
  await accounts.renewSavedAccounts();
  const restarted = reopen(refresh);
  for (let i = 0; i < 7; i++) {
    now += 60_000;
    await restarted.renewSavedAccounts();
  }
  assert.equal(count, 1);
  now += 30_000;
  await restarted.renewSavedAccounts();
  assert.equal(count, 2);
});

test('a revoked grant stays paused after restart until authorization is replaced', async t => {
  let calls = 0;
  const refresh = async token => {
    calls++;
    if (token === 'revoked') throw Object.assign(new Error('revoked'), { code: 'GOOGLE_REAUTH_REQUIRED' });
    return payload(email, 'renewed');
  };
  const { accounts, reopen, seedStore } = fixture(t, { refresh });
  seedStore({ accounts: [legacy(email, 'revoked')] });
  await accounts.renewSavedAccounts();
  const restarted = reopen(refresh);
  await restarted.renewSavedAccounts();
  assert.equal(calls, 1);
  assert.match((await restarted.list()).accounts[0].refreshError, /重新登录/);
  const saved = payload(email, 'replacement');
  saved.token.expiry = new Date(Date.now() + 60000).toISOString();
  await restarted.restore(saved);
  await restarted.renewSavedAccounts();
  assert.equal(calls, 2);
  assert.equal((await restarted.list()).accounts[0].refreshError, undefined);
});

test('a manual renewal takes the next free slot without exceeding the limit or stranding the queue', async t => {
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers());
  const calls = [];
  let active = 0;
  let peak = 0;
  const { accounts, seedStore, slot } = fixture(t, { refresh: async token => {
    calls.push(token);
    peak = Math.max(peak, ++active);
    try {
      await gates[Number(token)]?.promise;
      return payload(token + '@example.test', token);
    } finally { active--; }
  } });
  seedStore({ accounts: ['0', '1', '2', '3', '4'].map(id => legacy(id + '@example.test', id)) });
  const round = accounts.renewSavedAccounts();
  await new Promise(setImmediate);
  const switching = accounts.switchTo('4@example.test');
  await new Promise(setImmediate);
  assert.deepEqual(calls, ['0', '1', '2']);
  gates[1].resolve();
  await switching;
  assert.equal(calls[3], '4');
  gates[0].resolve();
  gates[2].resolve();
  await round;
  assert.deepEqual(calls, ['0', '1', '2', '4', '3']);
  assert.equal(peak, 3);
  assert.equal(slot.value, encoded(payload('4@example.test', '4')));
});

test('an incomplete inline scope is rechecked with Google without exchanging again', async t => {
  const calls = [];
  const { accounts, advance } = setup(t, async url => {
    calls.push(url.split('/').pop());
    if (url.endsWith('/token')) return Response.json({ ...granted, scope: '' });
    if (url.endsWith('/tokeninfo')) return Response.json({ scope: AICODE_SCOPE });
    return Response.json(verified);
  });
  await accounts.renewSavedAccounts();
  advance(30_000);
  await accounts.renewSavedAccounts();
  assert.deepEqual(calls, ['token', 'tokeninfo', 'userinfo']);
  assert.equal((await accounts.list()).accounts[0].refreshError, undefined);
});
