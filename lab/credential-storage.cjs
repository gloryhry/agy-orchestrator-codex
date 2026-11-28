'use strict';

function secureStorageAvailable(storage, platform = process.platform) {
  if (!storage.isEncryptionAvailable()) return false;
  if (platform !== 'linux') return true;
  return ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(storage.getSelectedStorageBackend?.());
}

function credentialStorage(storage, platform = process.platform) {
  const isAvailable = () => secureStorageAvailable(storage, platform);
  function requireStorage() {
    if (!isAvailable()) throw new Error('系统密钥存储不可用。Linux 请启动并解锁 GNOME Keyring 或 KWallet，确认桌面 D-Bus 会话可用；不支持 basic_text 凭据存储。');
  }
  return {
    isAvailable,
    encrypt(value) { requireStorage(); return storage.encryptString(value); },
    decrypt(value) { requireStorage(); return storage.decryptString(value); },
  };
}
module.exports = { secureStorageAvailable, credentialStorage };
