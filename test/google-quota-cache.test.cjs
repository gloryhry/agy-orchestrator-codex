'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createGoogleQuotaCache } = require('../lab/google-quota-cache.cjs');
const { createDesktopGoogleQuota } = require('../lab/google-quota-desktop.cjs');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-google-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('createGoogleQuotaCache persists snapshots, projects expired inactive resets, and removes accounts', t => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'google-quota-cache.json');
  let now = 1_800_000_000_000;
  const cache = createGoogleQuotaCache({ file, now: () => now });

  assert.equal(cache.recordSnapshot({ email: 'not-an-email', groups: [] }), null);
  const savedA = cache.recordSnapshot({
    email: 'Alpha@Example.com',
    planName: 'Google AI Pro',
    syncedAtMs: now,
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.42, resetTimeMs: now + 3 * 86_400_000 },
          { bucketId: 'gemini-5h', remaining: { case: 'remainingFraction', value: 0.65 }, resetTimeMs: now + 3_600_000 },
          { bucketId: 'disabled-bucket', disabled: true, remainingFraction: 0.1 },
        ],
      },
    ],
  });
  assert.ok(savedA);
  assert.equal(savedA.groups[0].buckets.length, 2);

  const savedB = cache.recordSnapshot({
    email: 'beta@example.com',
    planName: 'Google AI Ultra',
    syncedAtMs: now,
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.2, resetTimeMs: now + 1_800_000 },
        ],
      },
    ],
  });
  assert.ok(savedB);

  // Advance clock past beta's 5h reset, while beta is inactive and alpha is active.
  now += 2_000_000;
  const merged = cache.mergeAccounts([
    { email: 'beta@example.com', current: false, needsRefresh: true },
    { email: 'Alpha@Example.com', current: true },
    { email: 'gamma@example.com', current: false },
  ], now);

  // Current account is sorted first.
  assert.equal(merged[0].email, 'Alpha@Example.com');
  assert.equal(merged[0].current, true);
  assert.equal(merged[0].planName, 'Google AI Pro');
  assert.equal(merged[0].groups[0].buckets[1].isReset, false);
  assert.equal(merged[0].groups[0].buckets[1].effectiveFraction, 0.65);

  // Inactive beta passed resetTimeMs -> projected to effectiveFraction = 1, isReset = true.
  const betaRow = merged.find(r => r.email === 'beta@example.com');
  assert.equal(betaRow.needsRefresh, true);
  assert.equal(betaRow.groups[0].buckets[0].isReset, true);
  assert.equal(betaRow.groups[0].buckets[0].effectiveFraction, 1);
  assert.equal(betaRow.groups[0].buckets[0].remainingFraction, 0.2);

  // If beta is active (current: true), never fabricate isReset.
  const activeBeta = cache.mergeAccounts([{ email: 'beta@example.com', current: true }], now);
  assert.equal(activeBeta[0].groups[0].buckets[0].isReset, false);
  assert.equal(activeBeta[0].groups[0].buckets[0].effectiveFraction, 0.2);

  // Never-synced gamma has empty groups and null syncedAtMs.
  const gammaRow = merged.find(r => r.email === 'gamma@example.com');
  assert.deepEqual(gammaRow.groups, []);
  assert.equal(gammaRow.syncedAtMs, null);

  // Removing an account clears only its cached snapshot.
  cache.removeAccount('BETA@example.com');
  const afterRemove = cache.mergeAccounts([{ email: 'beta@example.com', current: false }], now);
  assert.deepEqual(afterRemove[0].groups, []);
  assert.equal(afterRemove[0].planName, '');
});

test('createDesktopGoogleQuota merges saved accounts, normalizes emails, and notifies listeners', async t => {
  const dir = makeTempDir(t);
  const cache = createGoogleQuotaCache({ file: path.join(dir, 'google-quota-cache.json') });
  let savedList = {
    supported: true,
    accounts: [
      { email: 'Second@Example.com', current: false },
      { email: 'First@Example.com', current: true },
    ],
  };
  const desktop = createDesktopGoogleQuota({
    cache,
    listGoogle: async () => savedList,
  });

  let events = 0;
  const off = desktop.subscribe(() => { events += 1; });

  desktop.recordSnapshot({
    email: 'first@example.com',
    planName: 'Google AI Pro',
    groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.5 }] }],
  });
  assert.equal(events, 1);

  const emails = await desktop.listEmails();
  assert.deepEqual(emails, ['first@example.com', 'second@example.com']);

  const snap = await desktop.getSnapshot();
  assert.equal(snap.supported, true);
  assert.equal(snap.accounts[0].email, 'First@Example.com');
  assert.equal(snap.accounts[0].planName, 'Google AI Pro');

  desktop.notifyChanged();
  assert.equal(events, 2);
  desktop.removeAccount('first@example.com');
  assert.equal(events, 3);
  off();

  savedList = { supported: false, accounts: [] };
  assert.deepEqual(await desktop.getSnapshot(), { supported: false, accounts: [] });
});
