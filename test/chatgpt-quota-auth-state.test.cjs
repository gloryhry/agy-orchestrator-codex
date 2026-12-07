'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createChatgptQuotaOAuth } = require('../lab/chatgpt-quota-oauth.cjs');

const email = 'first@example.test';
const usage = { rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18000 } } };

function fixture(t, fetch) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-quota-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'quota.json');
  let now = 1_800_000_000_000;
  const encryption = { isAvailable: () => true, encrypt: text => Buffer.from(text), decrypt: buf => buf.toString() };
  function seedAccounts(first = {}) {
    const record = { status: 'connected', email, accessToken: 'first-access', refreshToken: 'first-refresh', expiresAt: now + 3_600_000 };
    const accounts = { first: { ...record, ...first }, second: { ...record, email: 'second@example.test', accessToken: 'second-access' } };
    const encrypted = encryption.encrypt(JSON.stringify({ version: 1, accounts })).toString('base64');
    fs.writeFileSync(file, JSON.stringify({ version: 1, encrypted }));
  }
  const oauth = createChatgptQuotaOAuth({ storageFile: file, encryption, now: () => now, fetch, callbackPort: 0 });
  return { file, oauth, encryption, seedAccounts, advance: ms => { now += ms; } };
}

test('unreadable quota credentials are reported, not discarded on a new authorization or disconnect', async t => {
  const { file, oauth, encryption, seedAccounts } = fixture(t, () => assert.fail('unexpected network request'));
  seedAccounts();
  const original = fs.readFileSync(file);
  const decrypt = encryption.decrypt;
  // ENOENT from the key store is not a missing credentials file.
  encryption.decrypt = () => { throw Object.assign(new Error('missing key'), { code: 'ENOENT' }); };
  let opened = false;
  await assert.rejects(oauth.authorize('third', { expectedEmail: email, openBrowser: () => { opened = true; } }),
    { code: 'quota_store_unreadable' });
  assert.equal(opened, false);
  assert.throws(() => oauth.disconnect('first'), { code: 'quota_store_unreadable' });
  assert.equal((await oauth.fetchAll(['first'])).authStates.first.status, 'unavailable');
  assert.deepEqual(fs.readFileSync(file), original);
  encryption.decrypt = decrypt;
  assert.deepEqual(Object.keys(oauth.getAuthStates()).sort(), ['first', 'second']);
});

test('a store that becomes unreadable during token rotation is not overwritten', async t => {
  const reply = Promise.withResolvers();
  const { file, oauth, encryption, seedAccounts } = fixture(t, () => reply.promise);
  seedAccounts({ expiresAt: 0 });
  const original = fs.readFileSync(file);
  const pending = oauth.fetchUsage('first');
  encryption.decrypt = () => { throw new Error('key unavailable'); };
  reply.resolve(Response.json({ access_token: 'rotated', refresh_token: 'new-refresh' }));
  assert.equal(await pending, null);
  assert.deepEqual(fs.readFileSync(file), original);
});

for (const [label, status] of [['success', 200], ['invalid grant', 400]]) {
  test(`a late refresh (${label}) cannot restore a disconnected account`, async t => {
    const reply = Promise.withResolvers();
    let tokenReads = 0;
    const { oauth, seedAccounts } = fixture(t, url => {
      assert.ok(url.endsWith('/oauth/token'), 'must not query usage after disconnect');
      tokenReads++;
      return reply.promise;
    });
    seedAccounts({ expiresAt: 0 });
    const pending = oauth.fetchUsage('first');
    assert.equal(tokenReads, 1);
    oauth.disconnect('first');
    reply.resolve(Response.json(status === 200 ? { access_token: 'rotated' } : { error: 'invalid_grant' }, { status }));
    assert.equal(await pending, null);
    assert.deepEqual(Object.keys(oauth.getAuthStates()), ['second']);
    assert.deepEqual(oauth.peekAll().snapshots, {});
    assert.equal(tokenReads, 1);
  });
}

test('first quota failure cools down automatic reads; manual refresh and subsequent recovery still work', async t => {
  let calls = 0;
  const { oauth, seedAccounts, advance } = fixture(t, () => {
    calls++;
    return Promise.resolve(calls < 3 ? Response.json({}, { status: 429 }) : Response.json(usage));
  });
  seedAccounts();
  assert.equal(await oauth.fetchUsage('first'), null);
  assert.match(oauth.getAuthStates().first.error, /429/);
  assert.equal(await oauth.fetchUsage('first'), null);
  assert.equal(calls, 1);
  assert.equal(await oauth.fetchUsage('first', { force: true }), null);
  advance(119_999);
  assert.equal(await oauth.fetchUsage('first'), null);
  assert.equal(calls, 2);
  advance(1);
  assert.equal((await oauth.fetchUsage('first')).fiveHour.remainingFraction, 0.8);
  assert.equal(oauth.getAuthStates().first.error, '');
  assert.equal(calls, 3);
});
