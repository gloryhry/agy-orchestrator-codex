'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createCloneControlBus } = require('../lab/clone-control-bus.cjs');
const { createCloneLeases } = require('../lab/clone-leases.cjs');

function invoke(bus, { method = 'POST', url, headers = {}, body = null }) {
  const req = Readable.from(body !== null ? [Buffer.from(JSON.stringify(body))] : []);
  req.method = method;
  req.url = url;
  req.headers = headers;
  return new Promise(resolve => {
    const res = {
      destroyed: false,
      writableEnded: false,
      writeHead(code) { res.status = code; },
      end(payload) {
        res.writableEnded = true;
        resolve({ status: res.status, body: payload ? JSON.parse(payload) : null });
      },
    };
    void bus.handle(req, res);
  });
}

test('control bus enforces host/origin/token checks and CAS epoch validation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bus-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const leases = createCloneLeases(dir, { isPidAlive: () => true });
  const lease = leases.acquireGoogleLease({ email: 'a@example.test', holderId: 'clone-1', pid: process.pid, label: '分身 1' });
  const tokens = [];
  const switches = [];
  let logins = 0;

  const bus = createCloneControlBus({
    cloneLeases: leases,
    onRegister: () => ({ clone: { id: 'clone-1', label: '分身 1' }, googleEmail: 'a@example.test', proxyUrl: 'http://127.0.0.1:9999' }),
    onTokenReport: (_id, email, val) => { tokens.push({ email, val }); },
    onReauthRequired: () => {},
    onGetAccounts: () => ({ supported: true, accounts: [{ email: 'a@example.test' }] }),
    onSwitchRequested: (_id, email) => { switches.push(email); return { email, switching: true }; },
    onOpenMasterLogin: () => { logins++; },
  });

  const token = 't'.repeat(32);
  bus.registerClone('clone-1', token);
  const auth = {
    host: '127.0.0.1:0',
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };

  // Reject bad host or browser Origin header.
  const badHost = await invoke(bus, { method: 'GET', url: '/v1/clones/clone-1/accounts', headers: { ...auth, host: 'evil.test' } });
  assert.equal(badHost.status, 403);
  const withOrigin = await invoke(bus, { method: 'GET', url: '/v1/clones/clone-1/accounts', headers: { ...auth, origin: 'https://evil.example' } });
  assert.equal(withOrigin.status, 403);

  // Reject missing / wrong token.
  const noAuth = await invoke(bus, { method: 'GET', url: '/v1/clones/clone-1/accounts', headers: { host: '127.0.0.1:0' } });
  assert.equal(noAuth.status, 401);
  const badAuth = await invoke(bus, { method: 'GET', url: '/v1/clones/clone-1/accounts', headers: { host: '127.0.0.1:0', authorization: 'Bearer wrong' } });
  assert.equal(badAuth.status, 401);

  // Register + heartbeat with valid epoch.
  const reg = await invoke(bus, {
    url: '/v1/clones/clone-1/register',
    headers: auth,
    body: { pid: process.pid, epoch: lease.epoch, email: 'a@example.test' },
  });
  assert.equal(reg.status, 200);
  assert.equal(reg.body.proxyUrl, 'http://127.0.0.1:9999');

  const hbOk = await invoke(bus, { url: '/v1/clones/clone-1/heartbeat', headers: auth, body: { epoch: lease.epoch } });
  assert.equal(hbOk.status, 200);

  const hbStale = await invoke(bus, { url: '/v1/clones/clone-1/heartbeat', headers: auth, body: { epoch: lease.epoch + 10 } });
  assert.equal(hbStale.status, 409);

  // Token report: valid epoch accepted, stale epoch rejected with 409.
  const tokOk = await invoke(bus, {
    url: '/v1/clones/clone-1/token-report',
    headers: auth,
    body: { email: 'a@example.test', epoch: lease.epoch, value: 'v1' },
  });
  assert.equal(tokOk.status, 200);
  assert.deepEqual(tokens, [{ email: 'a@example.test', val: 'v1' }]);

  const tokStale = await invoke(bus, {
    url: '/v1/clones/clone-1/token-report',
    headers: auth,
    body: { email: 'a@example.test', epoch: lease.epoch - 1, value: 'v0' },
  });
  assert.equal(tokStale.status, 409);
  assert.equal(tokens.length, 1);

  // Reauth required with valid epoch.
  const reauth = await invoke(bus, {
    url: '/v1/clones/clone-1/reauth-required',
    headers: auth,
    body: { email: 'a@example.test', epoch: lease.epoch },
  });
  assert.equal(reauth.status, 200);

  // Accounts, switch request, open master login.
  const accts = await invoke(bus, { method: 'GET', url: '/v1/clones/clone-1/accounts', headers: auth });
  assert.equal(accts.status, 200);
  assert.equal(accts.body.accounts.length, 1);

  const sw = await invoke(bus, {
    url: '/v1/clones/clone-1/request-switch',
    headers: auth,
    body: { email: 'b@example.test' },
  });
  assert.equal(sw.status, 200);
  assert.deepEqual(switches, ['b@example.test']);

  const login = await invoke(bus, { url: '/v1/clones/clone-1/open-master-login', headers: auth, body: {} });
  assert.equal(login.status, 200);
  assert.equal(logins, 1);

  // Unregister revokes token immediately.
  bus.unregisterClone('clone-1');
  const revoked = await invoke(bus, { method: 'GET', url: '/v1/clones/clone-1/accounts', headers: auth });
  assert.equal(revoked.status, 401);
});
