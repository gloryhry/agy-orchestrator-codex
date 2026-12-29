'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createGoogleAccounts } = require('../lab/google-accounts.cjs');
const { createCloneLeases } = require('../lab/clone-leases.cjs');
const { createCloneCredentialSlot, readLogin } = require('../lab/google-credential-slot.cjs');
const { payload, encoded, value, legacy } = require('./helpers/google-accounts.cjs');

function makeFixture(t, { refresh, isAccountLeased } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-clone-google-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storageFile = path.join(dir, 'google-accounts.json');
  const key = crypto.randomBytes(32);
  const encryption = {
    isAvailable: () => true,
    encrypt(text) {
      const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(text), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    },
    decrypt(data) {
      const cipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      cipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString();
    },
  };
  const slot = {
    value: undefined, writes: 0, removals: 0,
    payloadOf: v => Buffer.from(v.slice('go-keyring-base64:'.length), 'base64').toString('utf8'),
    valueFromPayload: p => 'go-keyring-base64:' + Buffer.from(p, 'utf8').toString('base64'),
    async read() { return this.value; },
    async write(next) { this.writes++; this.value = next; },
    async remove() { this.removals++; this.value = undefined; },
  };
  const restart = { count: 0 };
  const restartWith = async action => { restart.count++; return action(); };
  const accounts = createGoogleAccounts({
    storageFile, encryption, slot, restartWith, refresh,
    verifyBeforeSwitch: false, isAccountLeased,
  });
  const seedStore = data => fs.writeFileSync(storageFile, JSON.stringify({
    version: 1, encrypted: encryption.encrypt(JSON.stringify(data)).toString('base64'),
  }));
  return { accounts, slot, restart, storageFile, seedStore, dir };
}

test('Master skips leased accounts during background renewal and locks them against switch/remove', async t => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const renewed = [];
  const leasesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-leases-'));
  t.after(() => fs.rmSync(leasesDir, { recursive: true, force: true }));
  const leases = createCloneLeases(leasesDir, { isPidAlive: () => true, now: () => now });
  leases.acquireGoogleLease({ email: 'leased@example.test', holderId: 'clone-1', pid: 999, label: '分身 1' });

  const active = payload('master@example.test', 'master');
  const leased = payload('leased@example.test', 'leased');
  leased.token.expiry = new Date(now).toISOString(); // expired, would normally renew
  const free = payload('free@example.test', 'free');
  free.token.expiry = new Date(now).toISOString();

  const { accounts, slot, restart, seedStore } = makeFixture(t, {
    isAccountLeased: email => leases.isLeasedByClone(email),
    refresh: async token => {
      renewed.push(token);
      return payload(`${token}@example.test`, `${token}-new`);
    },
  });
  seedStore({ accounts: [
    { email: active.id_token_email, value: encoded(active) },
    { email: leased.id_token_email, value: encoded(leased) },
    { email: free.id_token_email, value: encoded(free) },
  ] });
  slot.value = encoded(active);

  const listed = await accounts.list();
  const leasedRow = listed.accounts.find(a => a.email === 'leased@example.test');
  assert.deepEqual(leasedRow.leasedBy, { cloneId: 'clone-1', label: '分身 1' });

  await accounts.renewSavedAccounts();
  assert.deepEqual(renewed, ['free']);
  await assert.rejects(() => accounts.switchTo('leased@example.test'), /正被「分身 1」使用/);
  await assert.rejects(() => accounts.remove('leased@example.test'), /正被「分身 1」使用/);
  assert.equal(restart.count, 0);
});

test('checkoutForClone rejects Master active account, renews expired account, strips writer_id, and isolates file slot', async t => {
  const leasesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-leases-'));
  t.after(() => fs.rmSync(leasesDir, { recursive: true, force: true }));
  const leases = createCloneLeases(leasesDir, { isPidAlive: () => true });
  leases.acquireGoogleLease({ email: 'target@example.test', holderId: 'clone-1', pid: 999, label: '分身 1' });

  const master = payload('master@example.test', 'master');
  const expired = payload('target@example.test', 'target-old');
  expired.token.expiry = '2020-01-01T00:00:00Z';
  expired.writer_id = 'old-writer';

  const { accounts, slot, restart, seedStore, dir } = makeFixture(t, {
    isAccountLeased: email => leases.isLeasedByClone(email),
    refresh: async () => {
      const fresh = payload('target@example.test', 'target-new');
      fresh.writer_id = 'stale-writer';
      return fresh;
    },
  });
  seedStore({ accounts: [
    { email: master.id_token_email, value: encoded(master) },
    { email: expired.id_token_email, value: encoded(expired) },
  ] });
  slot.value = encoded(master);

  await assert.rejects(() => accounts.checkoutForClone('master@example.test'), /正由主体使用/);

  const checked = await accounts.checkoutForClone('target@example.test', { allowedCloneId: 'clone-1' });
  assert.equal(checked.email, 'target@example.test');
  // Master slot & language server untouched.
  assert.equal(slot.value, encoded(master));
  assert.equal(restart.count, 0);

  // Write into isolated clone file slot under temp dir and verify no writer_id.
  const credHome = path.join(dir, 'clone-cred-home');
  const cloneSlot = createCloneCredentialSlot(credHome);
  await cloneSlot.write(checked.value);
  const parsed = JSON.parse(cloneSlot.payloadOf(checked.value));
  assert.equal(parsed.writer_id, undefined);
  assert.equal(parsed.token.refresh_token, 'target-new');
  const login = await readLogin(cloneSlot);
  assert.equal(login.email, 'target@example.test');
  assert.equal(login.hasAccess, true);
  // File slot is written with 0600 permissions.
  const tokenFile = path.join(credHome, '.agy-lab', 'jetski-standalone-oauth-token');
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
});

test('ingestCloneCredential validates payload and records reauthRequired cleanly', async t => {
  const { accounts, seedStore, slot } = makeFixture(t);
  const active = payload('master@example.test', 'master');
  const target = payload('clone@example.test', 'clone-old');
  seedStore({ accounts: [
    { email: active.id_token_email, value: encoded(active) },
    { email: target.id_token_email, value: encoded(target) },
  ] });
  slot.value = encoded(active);

  const rotated = payload('clone@example.test', 'clone-rotated');
  rotated.writer_id = 'clone-writer';
  const res = await accounts.ingestCloneCredential('clone@example.test', encoded(rotated));
  assert.equal(res.updated, true);

  const fresh = await accounts.checkoutForClone('clone@example.test');
  assert.equal(JSON.parse(slot.payloadOf(fresh.value)).token.refresh_token, 'clone-rotated');
  assert.equal(JSON.parse(slot.payloadOf(fresh.value)).writer_id, undefined);

  // Mismatched email or tokenless payload rejected.
  await assert.rejects(
    () => accounts.ingestCloneCredential('clone@example.test', value('other@example.test')),
    /不一致/,
  );
  await assert.rejects(
    () => accounts.ingestCloneCredential('clone@example.test', encoded({ token: null, id_token_email: 'clone@example.test' })),
    /无法识别/,
  );

  // reauthRequired marks the account cleanly.
  const reauth = await accounts.ingestCloneCredential('clone@example.test', null, { reauthRequired: true });
  assert.equal(reauth.reauthRequired, true);
});
