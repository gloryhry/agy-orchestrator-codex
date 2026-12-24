'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createGoogleAccounts } = require('../../lab/google-accounts.cjs');
const { createKeychainSlot } = require('../../lab/google-credential-slot.cjs');

function payload(email, refreshToken) {
  return { token: { refresh_token: refreshToken, access_token: 'access-fixture', token_type: 'Bearer',
    expiry: '2030-01-01T00:00:00Z' }, id_token_email: email };
}
function encoded(data) {
  return 'go-keyring-base64:' + Buffer.from(JSON.stringify(data)).toString('base64');
}
function value(email, token = 'refresh-fixture') {
  return encoded(payload(email, token));
}
function legacy(email, token) {
  return { email, value: encoded({ token: { refresh_token: token }, id_token_email: email }) };
}
function fixture(t, { refresh, verifyAccess, verifyBeforeSwitch, logFailure } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-google-accounts-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storageFile = path.join(directory, 'google-accounts.json');
  const key = crypto.randomBytes(32);
  let writes = 0;
  const encryption = {
    isAvailable: () => true,
    encrypt(text) {
      writes++;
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
    payloadOf: createKeychainSlot({ service: 'test', account: 'test' }).payloadOf,
    valueFromPayload: createKeychainSlot({ service: 'test', account: 'test' }).valueFromPayload,
    async read() { return this.value; },
    async write(next) { this.writes++; this.value = next; },
    async remove() { this.removals++; this.value = undefined; },
  };
  const restart = { count: 0, gate: undefined };
  const restartWith = async action => { restart.count++; await restart.gate; return action(); };
  const accounts = createGoogleAccounts({ storageFile, encryption, slot, restartWith, refresh, verifyAccess, verifyBeforeSwitch, logFailure });
  const stored = () => JSON.parse(encryption.decrypt(Buffer.from(JSON.parse(fs.readFileSync(storageFile)).encrypted, 'base64')));
  const seedStore = data => fs.writeFileSync(storageFile, JSON.stringify({
    version: 1, encrypted: encryption.encrypt(JSON.stringify(data)).toString('base64'),
  }));
  const reopen = nextRefresh => createGoogleAccounts({ storageFile, encryption, slot, restartWith, refresh: nextRefresh });
  return { accounts, slot, restart, storageFile, stored, seedStore, reopen, writes: () => writes };
}

module.exports = { payload, encoded, value, legacy, fixture };
