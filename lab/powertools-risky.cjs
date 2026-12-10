'use strict';

const http = require('node:http');

function createSecretEncryption(override) {
  if (override) return override;
  const storage = process.versions.electron ? require('electron').safeStorage : null;
  const isAvailable = () => Boolean(storage?.isEncryptionAvailable()) &&
    (process.platform !== 'linux' || storage.getSelectedStorageBackend() !== 'basic_text');
  function requireStorage() {
    if (!isAvailable()) throw new Error('Secure key storage is unavailable');
    return storage;
  }
  return {
    isAvailable,
    encrypt: text => requireStorage().encryptString(text),
    decrypt: bytes => requireStorage().decryptString(bytes),
  };
}

function createLazyLocalHtmlPreview(createStore) {
  const store = createStore();
  let active = null;
  let origin = '';

  function ensure(isEnabled) {
    if (!isEnabled()) return Promise.reject(new Error('Local HTML preview is disabled'));
    if (active) return active.ready;
    const server = http.createServer((req, res) => {
      if (active?.server === server && store.handleRequest(req, res, isEnabled)) return;
      res.writeHead(404);
      res.end();
    });
    const next = { server, ready: null };
    active = next;
    next.ready = new Promise((resolve, reject) => {
      server.once('close', () => reject(new Error('Local HTML preview was stopped')));
      server.on('error', error => {
        if (active === next) stop();
        reject(error);
      });
      server.listen(0, '127.0.0.1', () => {
        if (active !== next || !isEnabled()) {
          if (active === next) stop();
          reject(new Error('Local HTML preview is disabled'));
          return;
        }
        origin = `http://127.0.0.1:${server.address().port}`;
        resolve(origin);
      });
    });
    return next.ready;
  }

  function stop() {
    const server = active?.server;
    active = null;
    origin = '';
    store.clear();
    server?.close();
    server?.closeAllConnections();
  }

  return { store, ensure, stop, getOrigin: () => origin };
}

module.exports = { createSecretEncryption, createLazyLocalHtmlPreview };
