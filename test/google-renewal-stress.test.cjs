'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: yieldTurn } = require('node:timers/promises');
const { AICODE_SCOPE, configureClient } = require('../lab/google-oauth.cjs');
const { refreshStoredAccount } = require('../lab/google-renewal.cjs');
const { fixture, payload, encoded } = require('./helpers/google-accounts.cjs');

const ids = Array.from({ length: 100 }, (_, i) => i);
const email = id => `account-${id}@example.test`;

function mockGoogle() {
  const exchanges = [];
  const lookups = [];
  const tokenAttempts = new Map();
  const lookupAttempts = new Map();

  async function fetchImpl(url, request) {
    await yieldTurn();
    if (url.endsWith('/token')) {
      const token = request.body.get('refresh_token');
      const id = Number(token.replace(/^(original|reauthorized)-/, ''));
      exchanges.push(id);
      const attempt = (tokenAttempts.get(id) || 0) + 1;
      tokenAttempts.set(id, attempt);
      if (id < 10 && attempt === 1) throw new Error('offline');
      if (id >= 20 && id < 25 && attempt <= 2) return Response.json({}, { status: 429 });
      if (id >= 95 && token !== `reauthorized-${id}`) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({
        access_token: `new-${id}`, refresh_token: `rotated-${id}`,
        token_type: 'Bearer', expires_in: 3600, scope: AICODE_SCOPE,
      });
    }
    assert.ok(url.endsWith('/userinfo'));
    const id = Number(request.headers.authorization.replace(/^Bearer new-/, ''));
    lookups.push(id);
    const attempt = (lookupAttempts.get(id) || 0) + 1;
    lookupAttempts.set(id, attempt);
    if (id >= 10 && id < 20 && attempt === 1) return Response.json({}, { status: 503 });
    return Response.json({ email: email(id), email_verified: true });
  }
  return { exchanges, lookups, fetchImpl };
}

test('100 simultaneous Google renewals prioritize expiry, isolate rotations and retry transient failures', async t => {
  configureClient({ client_id: 'stress-fixture' });
  t.after(() => configureClient(null));
  let now = Date.parse('2026-12-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const { exchanges, lookups, fetchImpl } = mockGoogle();
  let active = 0;
  let peak = 0;
  const { accounts, slot, seedStore, stored } = fixture(t, {
    async refresh(token, options) {
      peak = Math.max(peak, ++active);
      try { return await refreshStoredAccount(token, { ...options, fetchImpl }); }
      finally { active--; }
    },
  });
  const rows = ids.map(id => {
    const profile = payload(email(id), `original-${id}`);
    profile.token.expiry = new Date(now + 120_000 + id * 1000).toISOString();
    return { email: email(id), value: encoded(profile) };
  });
  seedStore({ accounts: rows.toReversed() });
  const start = performance.now();
  async function sweep(elapsed, expectedErrors) {
    now += elapsed;
    await Promise.all(Array.from({ length: 4 }, () => accounts.renewSavedAccounts()));
    const errors = (await accounts.list()).accounts.filter(row => row.refreshError);
    assert.equal(errors.length, expectedErrors);
    assert.equal(active, 0);
  }
  await sweep(0, 30);
  assert.equal(peak, 3);
  assert.deepEqual(exchanges, ids);
  const pending = new Map(stored().accounts.map(row => [row.email, row.pendingRefreshToken]));
  for (const id of ids.slice(10, 20)) assert.equal(pending.get(email(id)), `rotated-${id}`);
  await sweep(29_999, 30);
  assert.equal(exchanges.length, 100);
  assert.equal(lookups.length, 80);
  await sweep(1, 10);
  await sweep(60_000, 5);
  await sweep(900_000, 5);
  const final = new Map(stored().accounts.map(row => [row.email, row]));
  assert.equal(final.size, 100);
  for (const id of ids) {
    const row = final.get(email(id));
    const profile = JSON.parse(slot.payloadOf(row.value));
    assert.equal(profile.id_token_email, email(id));
    assert.equal(row.pendingRefreshToken, undefined);
    if (id >= 95) assert.equal(row.value, rows[id].value);
    else {
      assert.equal(profile.token.refresh_token, `rotated-${id}`);
      assert.equal(profile.token.access_token, `new-${id}`);
    }
  }
  assert.equal(slot.writes, 0);
  assert.equal(exchanges.length, 120);
  assert.equal(lookups.length, 105);
  for (const id of ids.slice(95)) {
    const replacement = payload(email(id), `reauthorized-${id}`);
    replacement.token.expiry = new Date(now + 120_000).toISOString();
    await accounts.restore(replacement);
  }
  await sweep(0, 0);
  assert.equal(exchanges.length, 125);
  assert.equal(lookups.length, 110);
  assert.equal(slot.writes, 0);
  const recovered = new Map(stored().accounts.map(row => [row.email, row]));
  for (const id of ids) {
    const row = recovered.get(email(id));
    const profile = JSON.parse(slot.payloadOf(row.value));
    assert.equal(row.reauthRequired, undefined);
    assert.equal(profile.id_token_email, email(id));
    assert.equal(profile.token.refresh_token, `rotated-${id}`);
    assert.equal(profile.token.access_token, `new-${id}`);
    assert.ok(Date.parse(profile.token.expiry) > now);
  }
  t.diagnostic(`100 accounts, peak ${peak}, ${exchanges.length} exchanges, ${lookups.length} lookups, ` +
    `95 renewed automatically, 5 recovered after reauthorization, ${Math.round(performance.now() - start)} ms wall time (simulated clock and network)`);
});
