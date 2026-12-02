'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createGoogleAccounts } = require('../lab/google-accounts.cjs');
const { verifyRenewedGoogleProfile } = require('../lab/google-backup.cjs');
const { clearPreviousRenewal, createNativeRenewal } = require('../lab/google-native-refresh.cjs');
const { AICODE_SCOPE } = require('../lab/google-oauth.cjs');

const readyLog = 'Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set';
const legacyReadyLog = 'Using file-based token storage because SSH session detected';

function profile(name, expiry, refreshToken = `fixture-${name}`) {
  return { auth_method: 'consumer', id_token_email: `${name}@example.test`, token: {
    access_token: 'fixture-access', refresh_token: refreshToken, expiry: new Date(expiry).toISOString(),
  } };
}

function setup(t, { outcome = 'success', legacyFileMode = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-renew-fixture-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const worker = path.join(directory, 'worker.cjs');
  const observation = path.join(directory, 'observation.json');
  fs.writeFileSync(worker, `
    const fs = require('node:fs');
    const path = require('node:path');
    const root = process.cwd();
    const file = path.join(root, '.agy-lab', 'jetski-standalone-oauth-token');
    const gemini = process.argv[process.argv.indexOf('--gemini_dir') + 1];
    fs.writeFileSync(process.argv[2], JSON.stringify({ root, beforeReady: fs.existsSync(file),
      profile: fs.realpathSync(process.env.USERPROFILE), home: fs.realpathSync(process.env.HOME),
      arg: path.join(fs.realpathSync(path.dirname(gemini)), path.basename(gemini)),
      forceFiles: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, sshTerminal: process.env.SSH_TTY }));
    console.log('Listening on random port at 10001 for HTTPS');
    if (process.argv[3] !== 'no-file-mode') {
      console.error(${JSON.stringify(legacyFileMode ? legacyReadyLog : readyLog)});
      console.log('Listening on random port at 10002 for HTTP');
    }
    process.stdin.resume();
  `);
  const observations = () => JSON.parse(fs.readFileSync(observation, 'utf8'));
  const probes = [];
  const refresh = createNativeRenewal({
    userData: directory, executable: process.execPath, args: [worker, observation, outcome], legacyFileMode,
    ...(outcome === 'no-file-mode' && { timeoutMs: 1500 }),
    async requestStatus(port, csrf, signal) {
      signal.throwIfAborted();
      assert.equal(port, 10001);
      assert.ok(csrf);
      const { root } = observations();
      const file = path.join(root, '.agy-lab', 'jetski-standalone-oauth-token');
      const candidate = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(candidate.id_token_email, 'old@example.test');
      assert.ok(Date.parse(candidate.token.expiry) < Date.now());
      probes.push(candidate.token.refresh_token);
      candidate.token.refresh_token = 'fixture-rotated';
      candidate.token.expiry = new Date(Date.now() + 3600000).toISOString();
      candidate.native_metadata = { fixture: true };
      fs.writeFileSync(file, JSON.stringify(candidate));
      return { authResult: { hasValidAuth: outcome !== 'reject-first' || probes.length > 1 } };
    },
    verifyProfile: (profile, email, { signal }) => verifyRenewedGoogleProfile(profile, email, {
      signal,
      fetchImpl: async (url, options) => {
        assert.equal(url, 'https://oauth2.googleapis.com/tokeninfo');
        assert.equal(options.headers.authorization, 'Bearer fixture-access');
        return Response.json({ email: outcome === 'different-email' ? 'another@example.test' : email,
          email_verified: true, scope: AICODE_SCOPE, expires_in: 3600 });
      },
    }),
  });
  const slot = { value: undefined, read: async () => slot.value,
    write: async value => { slot.value = value; }, payloadOf: value => value, valueFromPayload: value => value };
  const encryption = { isAvailable: () => true, encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString() };
  const restarts = [];
  const accounts = createGoogleAccounts({ storageFile: path.join(directory, 'accounts.json'), slot, encryption, refresh,
    restartWith: async action => { restarts.push(slot.value); return action(); } });
  return { accounts, slot, restarts, observations, probes };
}

async function nativeSignIns({ accounts, slot }, expiry) {
  slot.value = JSON.stringify(profile('old', expiry));
  await accounts.list();
  const current = JSON.stringify(profile('current', Date.now() + 3600000));
  slot.value = current;
  await accounts.list();
  return current;
}

test('renews expired and near-expiry native Google accounts before replacing the current slot', async t => {
  for (const remaining of [-60000, 120000]) {
    await t.test(`expiry offset ${remaining}ms`, async t => {
      const state = setup(t);
      const current = await nativeSignIns(state, Date.now() + remaining);
      await state.accounts.switchTo('old@example.test');
      assert.deepEqual(state.probes, ['fixture-old']);
      assert.deepEqual(state.restarts, [current]);
      assert.equal(JSON.parse(state.slot.value).token.refresh_token, 'fixture-rotated');
      assert.deepEqual(JSON.parse(state.slot.value).native_metadata, { fixture: true });
      const { root, home, profile, beforeReady, arg, forceFiles } = state.observations();
      assert.equal(beforeReady, false);
      assert.equal(forceFiles, '1');
      assert.equal(home, root);
      assert.equal(profile, root);
      assert.equal(arg, path.join(root, 'gemini'));
      assert.equal(fs.existsSync(root), false);
    });
  }
});

test('keeps the current session and saves a rotation when native verification fails', async t => {
  const state = setup(t, { outcome: 'reject-first' });
  const current = await nativeSignIns(state, Date.now() - 60000);
  await assert.rejects(state.accounts.switchTo('old@example.test'), /未能验证/);
  assert.equal(state.slot.value, current);
  assert.deepEqual(state.restarts, []);
  assert.equal(fs.existsSync(state.observations().root), false);

  await state.accounts.switchTo('old@example.test');
  assert.deepEqual(state.probes, ['fixture-old', 'fixture-rotated']);
  assert.deepEqual(state.restarts, [current]);
});

test('2.35 native renewal uses the worker-only SSH marker and confirms its file storage message', async t => {
  const state = setup(t, { legacyFileMode: true });
  const current = await nativeSignIns(state, Date.now() - 60000);
  await state.accounts.switchTo('old@example.test');
  const { beforeReady, forceFiles, sshTerminal } = state.observations();
  assert.equal(beforeReady, false);
  assert.equal(forceFiles, undefined);
  assert.equal(sshTerminal, 'agy-lab-google-renewal');
  assert.deepEqual(state.restarts, [current]);
});

test('times out and never stages a credential when the worker does not confirm file-only storage', async t => {
  const state = setup(t, { outcome: 'no-file-mode' });
  await nativeSignIns(state, Date.now() - 60000);
  await assert.rejects(state.accounts.switchTo('old@example.test'), /未能验证/);
  assert.deepEqual(state.probes, []);
  assert.deepEqual(state.restarts, []);
  assert.equal(state.observations().beforeReady, false);
  assert.equal(fs.existsSync(state.observations().root), false);
});

test('rejects a renewed access token whose Google identity differs from the stored account', async t => {
  const state = setup(t, { outcome: 'different-email' });
  const current = await nativeSignIns(state, Date.now() - 60000);
  await assert.rejects(state.accounts.switchTo('old@example.test'), /邮箱与 Google 确认的账号不一致/);
  assert.equal(state.slot.value, current);
  assert.deepEqual(state.restarts, []);
  await assert.rejects(state.accounts.switchTo('old@example.test'), /邮箱与 Google 确认的账号不一致/);
  assert.deepEqual(state.probes, ['fixture-old', 'fixture-rotated']);
});

test('startup cleans only the private directory left by an interrupted renewal', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-renew-fixture-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const interrupted = path.join(directory, 'google-renewal');
  const other = path.join(directory, 'unrelated');
  fs.mkdirSync(interrupted);
  fs.writeFileSync(path.join(interrupted, 'fixture'), 'candidate');
  fs.writeFileSync(other, 'unrelated');
  clearPreviousRenewal(directory);
  assert.equal(fs.existsSync(interrupted), false);
  assert.equal(fs.readFileSync(other, 'utf8'), 'unrelated');
});
