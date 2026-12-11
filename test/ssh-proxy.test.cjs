'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { ForwardStore, routeFromConfig } = require('../lab/ssh-forward-store.cjs');
const { createGate, createSshProxy, FOREIGN_STATUS, UNKNOWN_STATUS } = require('../lab/ssh-proxy.cjs');
const { FORWARD_FUNCTIONS, EXEC_PROXY, bootstrapVars } = require('../lab/ssh.cjs');

const run = promisify(execFile);
const posixOnly = { skip: process.platform === 'win32' };

// Reversible stand-in for safeStorage.
const encryption = {
  isAvailable: () => true,
  encrypt: s => Buffer.from(s.split('').reverse().join('')),
  decrypt: b => b.toString().split('').reverse().join(''),
};

function tempFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ssh-proxy-')), 'ssh-forwards.json');
}

function setup({ connections = 1 } = {}) {
  const file = tempFile();
  const store = new ForwardStore({ file, encryption });
  const seen = [];
  const handle = async (request, response) => {
    seen.push({ url: request.url, headers: request.headers });
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('upstream');
  };
  const gate = createGate({ store, handle: async () => handle });
  test.after(() => {
    gate.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });
  const warnings = [];
  const proxy = createSshProxy({
    store, gate, hasConnections: () => connections > 0, warn: () => warnings.push('port'),
    warnAlias: () => warnings.push('alias'), log: () => {},
  });
  return { file, store, gate, proxy, seen, warnings };
}

test('a host keeps its port and token across connections and restarts of Lab', async () => {
  const { file, proxy } = setup();
  const first = await proxy.prepare('host-a');
  const second = await proxy.prepare('host-a');
  assert.equal(second.port, first.port);
  assert.equal(second.token, first.token);
  assert.notEqual(second.check.path, first.check.path);
  assert.ok(first.port >= 20000 && first.port < 60000);
  assert.match(first.token, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file, 'utf8').includes(first.token), false);
  const reloaded = new ForwardStore({ file, encryption });
  assert.deepEqual(reloaded.get('host-a'), { port: first.port, token: first.token, marker: first.marker });
});

test('a failed route decrypt leaves the original store available for the next read', context => {
  const file = tempFile();
  context.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const initial = JSON.stringify({ version: 1,
    hosts: { old: { port: 34567, token: encryption.encrypt('fixture-token').toString('base64') } },
    routes: [{ route: encryption.encrypt('fixture-route').toString('base64'), hostId: 'old' }] });
  fs.writeFileSync(file, initial);
  let reads = 0;
  const failing = { ...encryption, decrypt(value) {
    if (++reads === 2) throw new Error('fixture decrypt failed');
    return encryption.decrypt(value);
  } };
  const store = new ForwardStore({ file, encryption: failing });
  assert.throws(() => store.get('alias', 'fixture-route'), /fixture decrypt failed/);
  assert.equal(fs.readFileSync(file, 'utf8'), initial);
  const recovered = store.get('alias', 'fixture-route');
  assert.equal(recovered.port, 34567);
  assert.equal(recovered.token, 'fixture-token');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).hosts), ['old']);
});

test('a failed save leaves no partially cached host or route', context => {
  const file = tempFile();
  context.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  let fail = true;
  const failing = { ...encryption, encrypt(value) {
    if (fail && value === 'fixture-route') throw new Error('fixture encrypt failed');
    return encryption.encrypt(value);
  } };
  const store = new ForwardStore({ file, encryption: failing });
  assert.throws(() => store.get('host', 'fixture-route'), /fixture encrypt failed/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(store.has('host', 'fixture-route'), false);
  fail = false;
  const recovered = store.get('host', 'fixture-route');
  assert.equal(recovered.port, store.get('alias', 'fixture-route').port);
});

test('without third-party connections a new host opens nothing, a known host keeps forwarding', async () => {
  const { store, gate } = setup();
  const proxy = createSshProxy({ store, gate, hasConnections: () => false, log: () => {} });
  assert.equal(await proxy.prepare('fresh'), null);
  store.get('known');
  assert.equal(await proxy.prepare('fresh'), null);
  const known = await proxy.prepare('known');
  assert.equal(known.offer, false);
  assert.equal(bootstrapVars(known).includes(known.token), false);
});

test('equivalent ssh -G routes reuse a legacy host record and keep different accounts separate', posixOnly, async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ssh-config-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const config = path.join(directory, 'config');
  fs.writeFileSync(config, [
    'Host first second',
    '  HostName 127.0.0.1',
    '  User alice',
    '  Port 2222',
    '  ProxyJump jump.example.test',
  ].join('\n') + '\n');
  const route = async host => routeFromConfig((await run('ssh', ['-G', '-F', config, host])).stdout);
  const firstRoute = await route('first');
  const secondRoute = await route('alice@second');
  assert.ok(firstRoute);
  assert.equal(secondRoute, firstRoute);
  assert.notEqual(await route('bob@second'), firstRoute);

  const { file, store, proxy } = setup();
  fs.writeFileSync(file, JSON.stringify({ version: 1, hosts: {
    'legacy-first': { port: 34567, token: encryption.encrypt('legacy-fixture').toString('base64') },
  } }));
  const legacy = store.get('legacy-first');
  const migrated = await proxy.prepare('legacy-first', firstRoute);
  const alias = await proxy.prepare('second', secondRoute);
  assert.equal(migrated.port, legacy.port);
  assert.equal(alias.port, legacy.port);
  assert.equal(alias.token, legacy.token);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /jump\.example\.test|127\.0\.0\.1|alice/);
  const reloaded = new ForwardStore({ file, encryption });
  assert.deepEqual(reloaded.get('second', secondRoute), legacy);
  assert.notEqual((await proxy.prepare('second', await route('bob@second'))).token, legacy.token);
  assert.equal(routeFromConfig('hostname host\nuser alice\nport 22\nproxycommand ssh %n\n'), undefined);
});

test('a running server reports its own forward and an alias reconnects with no token', posixOnly, async context => {
  const { gate, proxy, store, warnings } = setup();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ssh-marker-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const discovery = path.join(directory, 'daemon.json');
  const old = await proxy.prepare('old-address', 'route-old');
  const attempt = await proxy.prepare('new-address', 'route-new');
  assert.notEqual(attempt.token, old.token);
  const shell = [
    'set -u',
    'agy_emit() { printf "%s %s\\n" "$1" "$2"; }',
    'agy_holder() { agy_h="fixture-host $1 999"; }',
    bootstrapVars(old),
    FORWARD_FUNCTIONS,
    `agy_disc='${discovery}'`,
    'agy_lab_ok=1',
    'agy_lspid=1234',
    'agy_lab_mark',
    'agy_dpid=1234',
    "agy_c='server --cloud_code_endpoint http://agy-lab-cloud.invalid '",
    `agy_lab_port=${attempt.port}`,
    'agy_lab_attached',
  ].join('\n');
  const opts = { env: { PATH: process.env.PATH, HOME: os.tmpdir() } };
  const output = (await run('sh', ['-c', shell], opts)).stdout.trim();
  const marker = fs.readFileSync(discovery + '.agy-lab-forward', 'utf8');
  assert.equal(marker, `fixture-host 1234 999|${old.port}|${old.marker}\n`);
  assert.doesNotMatch(marker, new RegExp(old.token));
  const reusedPid = shell.replace('agy_dpid=1234', 'agy_dpid=1234\nagy_holder() { agy_h="fixture-host $1 1000"; }');
  assert.equal((await run('sh', ['-c', reusedPid], opts)).stdout.trim(), `STATUS ${UNKNOWN_STATUS}`);
  const status = output.replace(/^STATUS /, '');
  const existing = proxy.statusLine('new-address', status, attempt, 'route-new');
  assert.deepEqual(existing, { port: old.port, marker: old.marker });
  const attached = await proxy.prepare('new-address', 'route-new', existing);
  assert.equal(attached.port, old.port);
  assert.equal(attached.token, '');
  assert.equal(attached.offer, false);
  assert.doesNotMatch(bootstrapVars(attached), new RegExp(old.token));
  assert.equal(store.knows(attempt.token), true);
  const withoutModels = createSshProxy({ store, gate, hasConnections: () => false, log: () => {} });
  assert.equal(await withoutModels.prepare('third-address', 'route-third'), null);
  const resumed = await withoutModels.prepare('third-address', 'route-third', existing);
  assert.equal(resumed.port, old.port);
  assert.equal(resumed.token, '');
  assert.equal(store.has('third-address', 'route-third'), false);
  assert.equal(proxy.statusLine('new-address', FOREIGN_STATUS, attached, 'route-new'), true);
  assert.equal(store.knows(old.token), false);
  assert.equal(store.knows(attempt.token), true);
  assert.equal(proxy.statusLine('new-address', `agy-lab-forward-port:${old.port}:00000000-0000-0000-0000-000000000000`, attempt, 'route-new'), true);
  assert.equal(proxy.statusLine('new-address', UNKNOWN_STATUS, attempt, 'route-new'), true);
  assert.deepEqual(warnings, ['port', 'alias', 'alias']);
});

test('an older proxied server without a marker warns, while a Google-only server does not', posixOnly, async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ssh-marker-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const script = endpoint => [
    'set -u',
    'agy_emit() { printf "%s %s\\n" "$1" "$2"; }',
    'agy_holder() { agy_h="fixture-host $1 999"; }',
    bootstrapVars(null),
    FORWARD_FUNCTIONS,
    `agy_disc='${path.join(directory, 'missing')}'`,
    'agy_dpid=1234',
    `agy_c='server --cloud_code_endpoint ${endpoint} '`,
    'agy_lab_attached',
  ].join('\n');
  const opts = { env: { PATH: process.env.PATH, HOME: os.tmpdir() } };
  assert.equal((await run('sh', ['-c', script('http://agy-lab-cloud.invalid')], opts)).stdout.trim(),
    `STATUS ${UNKNOWN_STATUS}`);
  assert.equal((await run('sh', ['-c', script('https://example.test')], opts)).stdout, '');
});

test('only another user holding the port rotates the host to a new port and token', async () => {
  const { proxy, warnings } = setup();
  const before = await proxy.prepare('host-a');
  assert.equal(proxy.statusLine('host-a', 'checking'), false);
  assert.equal(proxy.statusLine('host-a', FOREIGN_STATUS), true);
  const after = await proxy.prepare('host-a');
  assert.notEqual(after.token, before.token);
  assert.equal(warnings.length, 1);
});

async function shellForward(lab) {
  const script = [
    'set -u',
    'agy_emit() { printf "%s %s\\n" "$1" "$2"; }',
    bootstrapVars(lab),
    FORWARD_FUNCTIONS,
    'agy_lab_forward',
    'set --',
    EXEC_PROXY,
    'printf "ok=%s args=%s proxy=%s\\n" "$agy_lab_ok" "$*" "${HTTP_PROXY:-}"',
  ].join('\n');
  const { stdout } = await run('sh', ['-c', script], { env: { PATH: process.env.PATH, HOME: os.tmpdir() } });
  return stdout.trim();
}

test('the bootstrap trusts the forward only after its one-time check, then points the server at it', posixOnly, async () => {
  const { gate, proxy } = setup();
  const lab = await proxy.prepare('host-a');
  // The forward itself is ssh's job: aim the check straight at the gate.
  lab.port = await gate.port();
  const out = await shellForward(lab);
  assert.equal(out, `ok=1 args=--cloud_code_endpoint http://agy-lab-cloud.invalid proxy=http://lab:${lab.token}@127.0.0.1:${lab.port}`);
  // The answer was single-use: a replay finds nothing to trust.
  assert.match(await shellForward(lab), /^ok= args= proxy=$/m);
});

test('the gate passes only authenticated Cloud Code requests as origin-form paths', posixOnly, async () => {
  const { gate, proxy, seen } = setup();
  const lab = await proxy.prepare('host-a');
  const port = await gate.port();
  const via = token => ['-sS', '-o', '/dev/null', '-w', '%{http_code}', '-x', `http://lab:${token}@127.0.0.1:${port}`];
  const status = async args => (await run('curl', args)).stdout;

  assert.equal(await status([...via(lab.token), 'http://agy-lab-cloud.invalid/v1internal:loadCodeAssist?alt=sse']), '200');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/v1internal:loadCodeAssist?alt=sse');

  assert.equal(await status([...via('0'.repeat(64)), 'http://agy-lab-cloud.invalid/v1internal:x']), '407');
  assert.equal(await status([...via(lab.token), 'http://example.com/']), '403');
  // Origin-form requests (another user talking to the port directly) never reach the proxy.
  assert.equal(await status(['-sS', '-o', '/dev/null', '-w', '%{http_code}', `http://127.0.0.1:${port}/v1internal:x`]), '400');
  assert.equal(seen.length, 1);
});


test('a review-only override opens SSH forwarding even without saved conversation connections', async context => {
  const { hasAutoReviewOverride, writeAutoReviewConfig } = require('../lab/auto-review.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-forward-'));
  const { store, gate } = setup({ connections: 0 });
  const connections = [];
  const proxy = createSshProxy({ store, gate, log: () => {},
    hasConnections: () => connections.length > 0 || hasAutoReviewOverride(directory),
  });
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.equal(await proxy.prepare('without-review'), null);
  writeAutoReviewConfig(directory, { mode: 'chatgpt' });
  const prepared = await proxy.prepare('review-only');
  assert.ok(prepared.port);
  assert.equal(prepared.offer, true);
  assert.ok(prepared.token);
  writeAutoReviewConfig(directory, { mode: 'default' });
  assert.equal(await proxy.prepare('another-host'), null);
});

test('a Compact model or automatic Compact opens SSH forwarding without saved connections', async context => {
  const { hasCompactConfigActive, writeCompactConfig } = require('../lab/compact-config.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-compact-forward-'));
  const { store, gate } = setup({ connections: 0 });
  const proxy = createSshProxy({ store, gate, log: () => {}, hasConnections: () => hasCompactConfigActive(directory) });
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.equal(await proxy.prepare('without-compact'), null);
  writeCompactConfig(directory, { mode: 'default', autoCompactEnabled: true });
  assert.equal((await proxy.prepare('auto-compact')).offer, true);
  writeCompactConfig(directory, { mode: 'connection', connectionId: 'api' });
  assert.equal((await proxy.prepare('compact-model')).offer, true);
  writeCompactConfig(directory, { mode: 'default' });
  assert.equal(await proxy.prepare('another-host'), null);
});
