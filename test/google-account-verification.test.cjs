'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGoogleAccounts } = require('../lab/google-accounts.cjs');
const { verifyRenewedGoogleProfile } = require('../lab/google-backup.cjs');
const { AICODE_SCOPE } = require('../lab/google-oauth.cjs');
const { payload, encoded, value, legacy, fixture } = require('./helpers/google-accounts.cjs');

test('switches A → B → A when the native service verifies A without replacing its expired access token', async t => {
  const expired = payload('first@example.test', 'fixture-first');
  expired.token.expiry = '2000-01-01T00:00:00Z';
  const first = encoded(expired);
  const second = value('second@example.test', 'fixture-second');
  const handoffs = [];
  const { accounts, slot, restart } = fixture(t, { refresh: async (token, { savedProfile }) => {
    handoffs.push(token);
    assert.deepEqual(savedProfile, expired);
    return { kind: 'verified-native-session', profile: savedProfile };
  } });
  slot.value = second;
  await accounts.list();
  slot.value = first;

  await accounts.switchTo('second@example.test');
  assert.equal(slot.value, second);
  await accounts.renewSavedAccounts();
  assert.equal(slot.value, second);
  assert.deepEqual((await accounts.list()).accounts[1], { email: expired.id_token_email, current: false });

  const switched = await accounts.switchTo(expired.id_token_email);
  assert.deepEqual(handoffs, ['fixture-first']);
  assert.equal(restart.count, 2);
  assert.equal(slot.value, first);
  assert.deepEqual(switched.accounts[1], { email: expired.id_token_email, current: true });
});

test('checks a saved native verification again after 45 minutes, including across app restarts', async t => {
  let now = Date.parse('2026-12-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const saved = payload('first@example.test', 'fixture-first');
  saved.token.expiry = new Date(now - 60000).toISOString();
  const savedValue = encoded(saved);
  const checks = [];
  const refresh = async (token, { savedProfile }) => {
    checks.push(token);
    return { kind: 'verified-native-session', profile: savedProfile };
  };
  const { accounts, seedStore, slot, reopen } = fixture(t, { refresh });
  seedStore({ accounts: [{ email: saved.id_token_email, value: savedValue }] });
  await accounts.renewSavedAccounts();
  const restarted = reopen(refresh);
  const checkedAt = now;
  now -= 60000;
  assert.equal((await restarted.list()).accounts[0].needsRefresh, true);

  now = checkedAt + 44 * 60 * 1000;
  await restarted.renewSavedAccounts();
  assert.deepEqual(checks, ['fixture-first']);
  assert.equal((await restarted.list()).accounts[0].needsRefresh, undefined);

  now += 60 * 1000;
  assert.equal((await restarted.list()).accounts[0].needsRefresh, true);
  await restarted.switchTo(saved.id_token_email);
  assert.deepEqual(checks, ['fixture-first', 'fixture-first']);
  assert.equal(slot.value, savedValue);
});

test('reimporting the same expired backup requires checking the restored login again', async t => {
  const saved = payload('first@example.test', 'fixture-first');
  saved.token.expiry = '2000-01-01T00:00:00Z';
  const { accounts, seedStore, slot, restart } = fixture(t, { refresh: async (token, { savedProfile }) => {
    if (slot.value) throw new Error('verification refused');
    return { kind: 'verified-native-session', profile: savedProfile };
  } });
  seedStore({ accounts: [{ email: saved.id_token_email, value: encoded(saved) }] });
  await accounts.renewSavedAccounts();
  assert.equal((await accounts.list()).accounts[0].needsRefresh, undefined);

  const current = value('current@example.test');
  slot.value = current;
  await accounts.restore(saved);
  assert.equal((await accounts.list()).accounts[0].needsRefresh, true);
  await assert.rejects(accounts.switchTo(saved.id_token_email), /verification refused/);
  assert.equal(slot.value, current);
  assert.equal(restart.count, 0);
});

test('selects a refresh-only backup only after verification of the exact native login', async t => {
  const saved = legacy('first@example.test', 'fixture-first');
  const { accounts, seedStore, slot } = fixture(t, { refresh: async (token, { savedProfile }) => ({
    kind: 'verified-native-session',
    profile: savedProfile,
  }) });
  seedStore({ accounts: [saved] });
  slot.value = saved.value;
  assert.equal((await accounts.list()).accounts[0].current, false);

  const switched = await accounts.switchTo(saved.email);
  assert.equal(slot.value, saved.value);
  assert.deepEqual(switched.accounts, [{ email: saved.email, current: true }]);
  slot.value = legacy(saved.email, 'different-unverified-fixture').value;
  assert.equal((await accounts.list()).accounts[0].current, false);
});

test('does not use a native verification that returns another identity', async t => {
  const saved = legacy('first@example.test', 'fixture-first');
  const current = value('current@example.test');
  const { accounts, seedStore, slot, restart } = fixture(t, { refresh: async () => ({
    kind: 'verified-native-session',
    profile: payload('other@example.test', 'fixture-other'),
  }) });
  seedStore({ accounts: [saved] });
  slot.value = current;
  await assert.rejects(accounts.switchTo(saved.email), /账号与已保存的账号不一致/);
  assert.equal(slot.value, current);
  assert.equal(restart.count, 0);
});

test('a background failure shows its safe account hint and preserves the current login', async t => {
  const saved = legacy('first@example.test', 'fixture-first');
  const current = value('current@example.test');
  const { accounts, seedStore, slot } = fixture(t, { refresh: async () => {
    throw Object.assign(new Error('details'), { renewalHint: '无法连接 Google，点「切换」可重试。' });
  } });
  seedStore({ accounts: [saved] });
  slot.value = current;
  await accounts.renewSavedAccounts();
  assert.equal((await accounts.list()).accounts[0].refreshError, '无法连接 Google，点「切换」可重试。');
  assert.equal(slot.value, current);
});

test('switches with the same verified access token after temporary foreground or background renewal failure', async t => {
  for (const { minutes, background } of [{ minutes: 3, background: false }, { minutes: 7, background: true }]) {
    await t.test(background ? 'joins background renewal' : 'attempts foreground renewal', async t => {
      const saved = payload('first@example.test', 'fixture-first');
      saved.token.expiry = new Date(Date.now() + minutes * 60000).toISOString();
      const first = encoded(saved);
      const current = value('current@example.test');
      const renewalStarted = Promise.withResolvers();
      const failRenewal = Promise.withResolvers();
      let verificationRequests = 0;
      const { accounts, seedStore, slot, restart } = fixture(t, {
        refresh: async () => {
          renewalStarted.resolve();
          if (background) await failRenewal.promise;
          throw Object.assign(new Error('temporary failure'), { retryableRenewal: true });
        },
        verifyAccess: (profile, email, options) => verifyRenewedGoogleProfile(profile, email, {
          ...options,
          fetchImpl: async (url, request) => {
            verificationRequests++;
            assert.equal(url, 'https://oauth2.googleapis.com/tokeninfo');
            assert.equal(request.headers.authorization, 'Bearer access-fixture');
            return Response.json({ email, email_verified: true, scope: AICODE_SCOPE, expires_in: 60 });
          },
        }),
      });
      seedStore({ accounts: [{ email: saved.id_token_email, value: first }] });
      slot.value = current;
      const round = background ? accounts.renewSavedAccounts() : undefined;
      if (background) await renewalStarted.promise;
      const switching = accounts.switchTo(saved.id_token_email);
      if (background) {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(verificationRequests, 0);
        failRenewal.resolve();
      }
      await Promise.all([switching, round]);
      assert.equal(verificationRequests, 1);
      assert.equal(slot.value, first);
      assert.equal(restart.count, 1);
    });
  }
});

test('a temporary renewal failure never switches using expired, rotated, or unverified saved access', async t => {
  for (const scenario of ['expired', 'rotated', 'revoked', 'wrong identity']) {
    await t.test(scenario, async t => {
      const saved = payload('first@example.test', 'fixture-first');
      saved.token.expiry = new Date(Date.now() + (scenario === 'expired' ? -60000 : 180000)).toISOString();
      const current = value('current@example.test');
      const failure = Object.assign(new Error('renewal failure'), {
        retryableRenewal: scenario !== 'revoked',
        ...(scenario === 'revoked' && { code: 'GOOGLE_REAUTH_REQUIRED' }),
      });
      let verificationRequests = 0;
      const { accounts, seedStore, slot, restart } = fixture(t, {
        refresh: async (token, { onRotation }) => {
          if (scenario === 'rotated') await onRotation('rotated-fixture');
          throw failure;
        },
        verifyAccess: (profile, email, options) => verifyRenewedGoogleProfile(profile, email, {
          ...options,
          fetchImpl: async () => {
            verificationRequests++;
            return Response.json({ email: 'other@example.test', email_verified: true, scope: AICODE_SCOPE, expires_in: 60 });
          },
        }),
      });
      seedStore({ accounts: [{ email: saved.id_token_email, value: encoded(saved) }] });
      slot.value = current;
      await assert.rejects(accounts.switchTo(saved.id_token_email),
        scenario === 'wrong identity' ? /与 Google 确认的账号不一致/ : failure);
      assert.equal(verificationRequests, scenario === 'wrong identity' ? 1 : 0);
      assert.equal(slot.value, current);
      assert.equal(restart.count, 0);
    });
  }
});

test('treats a signed-out login with a null token as no login', async t => {
  const { accounts, seedStore, slot, restart } = fixture(t);
  const saved = value('saved@example.test');
  seedStore({ accounts: [{ email: 'saved@example.test', value: saved }] });
  slot.value = encoded({ token: null, project_id: 'fixture' });
  assert.deepEqual((await accounts.list()).accounts, [{ email: 'saved@example.test', current: false }]);
  await accounts.prepareAdd();
  assert.equal(restart.count, 0);
  await accounts.switchTo('saved@example.test');
  assert.equal(slot.value, saved);
});

test('preparing another login keeps a credential renewed just before the restart', async t => {
  const { accounts, slot, restart, stored } = fixture(t);
  slot.value = value('a@example.test', 'before');
  await accounts.list();
  restart.gate = Promise.resolve().then(() => { slot.value = value('a@example.test', 'rotated'); });
  await accounts.prepareAdd();
  assert.equal(slot.value, undefined);
  assert.deepEqual(stored().accounts.map(row => row.value), [value('a@example.test', 'rotated')]);
});

test('a temporary renewal failure keeps a login the user completed for that account meanwhile', async t => {
  const saved = payload('first@example.test', 'saved');
  saved.token.expiry = new Date(Date.now() + 180000).toISOString();
  const signedIn = value('first@example.test', 'native');
  const { accounts, seedStore, slot, restart, stored } = fixture(t, {
    refresh: async () => {
      slot.value = signedIn;
      throw Object.assign(new Error('temporary failure'), { retryableRenewal: true });
    },
    verifyAccess: async profile => profile,
  });
  seedStore({ accounts: [{ email: 'first@example.test', value: encoded(saved) }] });
  slot.value = value('current@example.test');
  const { accounts: listed } = await accounts.switchTo('first@example.test');
  assert.equal(listed.find(row => row.current).email, 'first@example.test');
  assert.equal(restart.count, 0);
  assert.equal(slot.value, signedIn);
  assert.equal(stored().accounts.find(row => row.email === 'first@example.test').value, signedIn);
});

async function preflightFixture(t, { fetchImpl, refresh }) {
  const { slot, storageFile, restart } = fixture(t);
  const accounts = createGoogleAccounts({
    storageFile, slot, refresh, verifyBeforeSwitch: true,
    encryption: { isAvailable: () => true, encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString() },
    async restartWith(action) { restart.count++; return action(); },
    verifyAccess: (profile, email, options) => verifyRenewedGoogleProfile(profile, email, { ...options, fetchImpl }),
  });
  const saved = payload('saved@example.test', 'saved-fixture');
  const current = value('current@example.test', 'current-fixture');
  await accounts.restore(saved);
  slot.value = current;
  return { accounts, slot, restart, saved, current };
}

const acceptedAccess = expiresIn => Response.json({
  email: 'saved@example.test', email_verified: true, scope: AICODE_SCOPE, expires_in: expiresIn,
});

test('verifies cached access with Google before replacing the current login', async t => {
  let checks = 0;
  const { accounts, slot, restart, saved, current } = await preflightFixture(t, {
    refresh: () => assert.fail('valid cached access does not need renewal'),
    fetchImpl: async (_url, request) => {
      checks++;
      assert.equal(request.headers.authorization, 'Bearer access-fixture');
      assert.equal(slot.value, current);
      assert.equal(restart.count, 0);
      return acceptedAccess(3600);
    },
  });
  await accounts.switchTo(saved.id_token_email);
  assert.equal(checks, 1);
  assert.equal(slot.value, encoded(saved));
  assert.equal(restart.count, 1);
});

test('renews rejected or nearly expired cached access before switching', async t => {
  for (const scenario of ['rejected', 'near expiry', 'authorization expired']) {
    await t.test(scenario, async t => {
      let checks = 0;
      let renewals = 0;
      const replacement = payload('saved@example.test', 'renewed-fixture');
      const reauth = Object.assign(new Error('请重新登录'), { code: 'GOOGLE_REAUTH_REQUIRED' });
      const { accounts, slot, restart, saved, current } = await preflightFixture(t, {
        fetchImpl: async () => {
          checks++;
          return scenario === 'near expiry' ? acceptedAccess(240) : Response.json({}, { status: 401 });
        },
        refresh: async token => {
          renewals++;
          assert.equal(token, 'saved-fixture');
          assert.equal(slot.value, current);
          assert.equal(restart.count, 0);
          if (scenario === 'authorization expired') throw reauth;
          return replacement;
        },
      });
      if (scenario === 'authorization expired') {
        await assert.rejects(accounts.switchTo(saved.id_token_email), { code: 'GOOGLE_REAUTH_REQUIRED' });
        assert.equal(slot.value, current);
        assert.equal(restart.count, 0);
      } else {
        await accounts.switchTo(saved.id_token_email);
        assert.equal(slot.value, encoded(replacement));
        assert.equal(restart.count, 1);
      }
      assert.equal(checks, 1);
      assert.equal(renewals, 1);
    });
  }
});

test('renews a saved login without an expiry before writing it to the active slot', async t => {
  const saved = payload('saved@example.test', 'undated-fixture');
  const replacement = payload(saved.id_token_email, 'dated-fixture');
  delete saved.token.expiry;
  const { accounts, slot, seedStore } = fixture(t, { refresh: async token => {
    assert.equal(token, 'undated-fixture');
    return replacement;
  } });
  seedStore({ accounts: [{ email: saved.id_token_email, value: encoded(saved) }] });
  assert.equal((await accounts.list()).accounts[0].needsRefresh, true);
  await accounts.switchTo(saved.id_token_email);
  assert.equal(slot.value, encoded(replacement));
});

test('does not inherit a previous process writer when switching to a saved login', async t => {
  const { accounts, slot, seedStore } = fixture(t);
  const saved = { ...payload('saved@example.test', 'saved-fixture'), project_id: 'fixture-project' };
  seedStore({ accounts: [{ email: saved.id_token_email, value: encoded({ ...saved, writer_id: 'old-writer' }) }] });
  await accounts.switchTo(saved.id_token_email);
  assert.equal(slot.value, encoded(saved));
});

test('explains a timed-out or rejected check of a saved access token', async () => {
  const profile = payload('first@example.test', 'fixture');
  const check = fetchImpl => verifyRenewedGoogleProfile(profile, profile.id_token_email, { fetchImpl });
  await assert.rejects(check(async () => { throw new DOMException('timed out', 'TimeoutError'); }), /未能从 Google 取得验证结果/);
  await assert.rejects(check(async () => Response.json({}, { status: 400 })), {
    message: /请重新登录这个账号/, code: 'GOOGLE_ACCESS_REJECTED',
  });
});

test('a rejected access token cannot suppress a scheduled retry or be used as fallback', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let checks = 0;
  let attempts = 0;
  const { accounts, slot, current, saved } = await preflightFixture(t, {
    fetchImpl: async () => {
      checks++;
      return Response.json({}, { status: 401 });
    },
    refresh: async () => {
      if (++attempts === 1) throw Object.assign(new Error('offline'), { retryableRenewal: true });
      return payload('saved@example.test', 'renewed');
    },
  });
  await assert.rejects(accounts.switchTo(saved.id_token_email), /offline/);
  assert.equal(checks, 1);
  assert.equal(slot.value, current);
  now += 30_000;
  await accounts.renewSavedAccounts();
  assert.equal(attempts, 2);
  assert.equal((await accounts.list()).accounts[0].refreshError, undefined);
  assert.equal(slot.value, current);
});
