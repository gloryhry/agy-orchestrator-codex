'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { credentialStorage } = require('../lab/credential-storage.cjs');

test('desktop account storage rejects Linux plaintext backends after the CLI split', { skip: process.platform !== 'linux' }, () => {
  for (const backend of ['basic_text', undefined, 'gnome_libsecret']) {
    let options;
    let encrypted = 0;
    const safeStorage = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => backend,
      encryptString: value => { encrypted++; return Buffer.from(value); },
      decryptString: value => value.toString(),
    };
    const module = { exports: {} };
    const source = fs.readFileSync(require.resolve('../lab/siwc-desktop.cjs'), 'utf8');
    vm.runInNewContext(source, { module, require(name) {
      if (name === 'electron') return { app: { getPath: () => '/fixture/profile' }, safeStorage };
      if (name === './credential-storage.cjs') return { credentialStorage };
      if (name === './siwc.cjs') return { SIWC_ISSUER: 'https://issuer.invalid', createSiwcAuth() {} };
      if (name === './siwc-accounts.cjs') return { createSiwcAccounts(config) {
        options = config;
        return { list: () => [] };
      } };
      throw new Error('Unexpected module: ' + name);
    } });
    module.exports.list();
    assert.equal(options.encryption.isAvailable(), backend === 'gnome_libsecret');
    if (backend === 'gnome_libsecret') {
      assert.equal(options.encryption.encrypt('fixture').toString(), 'fixture');
      assert.equal(encrypted, 1);
    } else {
      assert.throws(() => options.encryption.encrypt('fixture'), /系统密钥存储不可用/);
      assert.throws(() => options.encryption.decrypt(Buffer.from('fixture')), /系统密钥存储不可用/);
      assert.equal(encrypted, 0);
    }
  }
});

test('desktop quota authorization uses the same Linux keyring policy as saved accounts', { skip: process.platform !== 'linux' }, () => {
  for (const backend of ['basic_text', undefined, 'gnome_libsecret']) {
    let options;
    let encrypted = 0;
    const safeStorage = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => backend,
      encryptString: value => { encrypted++; return Buffer.from(value); },
      decryptString: value => value.toString(),
    };
    const module = { exports: {} };
    const source = fs.readFileSync(require.resolve('../lab/chatgpt-quota-desktop.cjs'), 'utf8');
    vm.runInNewContext(source, { module, require(name) {
      if (name === 'node:path') return require(name);
      if (name === 'electron') return { app: { getPath: () => '/fixture/profile' }, safeStorage };
      if (name === './credential-storage.cjs') return { credentialStorage };
      if (name === './chatgpt-quota.cjs') return { createChatgptQuotaStore: () => ({}) };
      if (name === './chatgpt-quota-oauth.cjs') return { createChatgptQuotaOAuth(config) { options = config; return {}; } };
      if (name === './codex-quota-bridge.cjs') return { createCodexQuotaBridge: () => ({}) };
      if (name === './siwc-desktop.cjs') return { list: () => [] };
      if (name === './proxy-desktop.cjs') return { childProxyEnvFor: () => ({}) };
      throw new Error('Unexpected module: ' + name);
    } });
    module.exports.subscribe(() => {})();
    assert.equal(options.encryption.isAvailable(), backend === 'gnome_libsecret');
    if (backend === 'gnome_libsecret') {
      assert.equal(options.encryption.encrypt('fixture').toString(), 'fixture');
      assert.equal(encrypted, 1);
    } else {
      assert.throws(() => options.encryption.encrypt('fixture'), /系统密钥存储不可用/);
      assert.throws(() => options.encryption.decrypt(Buffer.from('fixture')), /系统密钥存储不可用/);
      assert.equal(encrypted, 0);
    }
  }
});
