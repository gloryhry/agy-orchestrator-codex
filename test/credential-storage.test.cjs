'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { credentialStorage } = require('../lab/credential-storage.cjs');
for (const backend of ['basic_text', 'unknown', undefined, 'gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']) {
  test(`credential storage: ${backend}`, () => {
    let writes = 0;
    const store = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => backend,
      encryptString: s => { writes++; return Buffer.from(s); }, decryptString: b => b.toString() };
    const api = credentialStorage(store, 'linux');
    if (['basic_text', 'unknown', undefined].includes(backend)) {
      assert.equal(api.isAvailable(), false);
      assert.throws(() => api.encrypt('private'), /密钥存储/);
      assert.throws(() => api.decrypt(Buffer.from('private')), /密钥存储/);
      assert.equal(writes, 0);
    } else assert.equal(api.decrypt(api.encrypt('test')), 'test');
    assert.equal(credentialStorage(store, 'win32').isAvailable(), true);
    store.isEncryptionAvailable = () => false;
    assert.equal(api.isAvailable(), false);
  });
}
