'use strict';

// Desktop ChatGPT accounts, encrypted with Electron safeStorage in the Lab data directory.
const { createSiwcAccounts } = require('./siwc-accounts.cjs');
const { createSiwcAuth, SIWC_ISSUER } = require('./siwc.cjs');

// OpenAI publishes these endpoints so desktop sign-in can start in the system browser.
const providerMetadata = {
  issuer: SIWC_ISSUER,
  authorization_endpoint: SIWC_ISSUER + '/api/accounts/authorize',
  token_endpoint: SIWC_ISSUER + '/api/accounts/oauth/token',
  jwks_uri: SIWC_ISSUER + '/.well-known/jwks.json',
  revocation_endpoint: SIWC_ISSUER + '/api/accounts/oauth/revoke',
};

let singleton;
function defaults() {
  if (!singleton) {
    const { app, safeStorage } = require('electron');
    singleton = createSiwcAccounts({
      directory: app.getPath('userData'),
      encryption: require('./credential-storage.cjs').credentialStorage(safeStorage),
      createAuth: options => createSiwcAuth({ ...options, providerMetadata }),
    });
  }
  return singleton;
}
module.exports = Object.fromEntries(['list', 'add', 'signIn', 'setActive', 'remove', 'getAccessToken', 'getActiveAccount', 'getActiveCredentials']
  .map(key => [key, (...args) => defaults()[key](...args)]));
