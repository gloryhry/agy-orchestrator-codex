'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { ForwardStore, routeFromConfig } = require('../lab/ssh-forward-store.cjs');
const {
  createGate,
  createSshProxy,
  FOREIGN_STATUS,
  UNKNOWN_STATUS,
  UNAVAILABLE_STATUS,
  FORWARD_RETRY_DELAYS_MS,
  forwardRetryDelay,
  stderrForClassification,
} = require('../lab/ssh-proxy.cjs');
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

test('unavailable forward status triggers retry only for a known live forward record', async () => {
  const { proxy } = setup();
  const lab = await proxy.prepare('host-retry', 'route-retry');
  assert.deepEqual(proxy.statusLine('host-retry', UNAVAILABLE_STATUS, lab, 'route-retry'), { retry: 'forward' });
  // Unknown or missing forward records are ignored rather than retried.
  assert.equal(proxy.statusLine('host-retry', UNAVAILABLE_STATUS, null, 'route-retry'), true);
  assert.equal(proxy.statusLine('host-retry', UNAVAILABLE_STATUS, { port: lab.port, marker: '00000000-0000-0000-0000-000000000000' }, 'route-retry'), true);
  // Once a foreign process triggers rotation, the old record is revoked and must not retry.
  assert.equal(proxy.statusLine('host-retry', FOREIGN_STATUS, lab, 'route-retry'), true);
  assert.equal(proxy.statusLine('host-retry', UNAVAILABLE_STATUS, lab, 'route-retry'), true);
  assert.deepEqual(FORWARD_RETRY_DELAYS_MS, [1000, 2000, 4000, 8000, 15000]);
  assert.equal(forwardRetryDelay(0), 1000);
  assert.equal(forwardRetryDelay(4), 15000);
  assert.equal(forwardRetryDelay(5), undefined);
  assert.equal(forwardRetryDelay(1, { labForwardRetryDelaysMs: [15, 30] }), 30);
  assert.equal(forwardRetryDelay(2, { labForwardRetryDelaysMs: [15, 30] }), undefined);
});

test('attaching to a proxied server fails with unavailable status until its forward check succeeds', posixOnly, async context => {
  const { proxy } = setup();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ssh-unavailable-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const discovery = path.join(directory, 'daemon.json');
  const lab = await proxy.prepare('host-a', 'route-a');

  const runAttached = async ({ ok = '', foreign = '', nocheck = '', marker = lab.marker, endpoint = 'http://agy-lab-cloud.invalid' } = {}) => {
    const script = [
      'set -u',
      'agy_emit() { printf "%s %s\\n" "$1" "$2"; }',
      'agy_holder() { agy_h="fixture-host $1 999"; }',
      bootstrapVars(lab),
      FORWARD_FUNCTIONS,
      `agy_disc='${discovery}'`,
      'agy_lab_ok=1',
      'agy_lspid=1234',
      'agy_lab_mark',
      'agy_dpid=1234',
      `agy_c='server --cloud_code_endpoint ${endpoint} '`,
      `agy_lab_ok='${ok}'`,
      `agy_lab_foreign='${foreign}'`,
      `agy_lab_nocheck='${nocheck}'`,
      `agy_lab_marker='${marker}'`,
      'agy_lab_attached',
      'agy_emit STATUS attached',
    ].join('\n');
    try {
      const { stdout } = await run('sh', ['-c', script], { env: { PATH: process.env.PATH, HOME: os.tmpdir() } });
      return { code: 0, stdout: stdout.trim() };
    } catch (error) {
      return { code: error.code, stdout: (error.stdout || '').trim() };
    }
  };

  // Forward failed (stale session or unbound port): must abort before STATUS attached.
  assert.deepEqual(await runAttached({ ok: '' }), { code: 1, stdout: `STATUS ${UNAVAILABLE_STATUS}` });
  // Forward verified: attaches normally.
  assert.deepEqual(await runAttached({ ok: '1' }), { code: 0, stdout: 'STATUS attached' });
  // Foreign user already reported: keeps existing warn-and-attach path so the user can stop the server.
  assert.deepEqual(await runAttached({ ok: '', foreign: '1' }), { code: 0, stdout: 'STATUS attached' });
  // No curl/wget available: does not enter a futile retry loop.
  assert.deepEqual(await runAttached({ ok: '', nocheck: '1' }), { code: 0, stdout: 'STATUS attached' });
  // Google-only running server does not depend on the reverse forward.
  assert.deepEqual(await runAttached({ ok: '', endpoint: 'https://example.test' }), { code: 0, stdout: 'STATUS attached' });
  // Same port but rotated/different marker triggers alias verification instead of unavailable retry.
  assert.deepEqual(
    await runAttached({ ok: '', marker: '11111111-1111-1111-1111-111111111111' }),
    { code: 0, stdout: `STATUS agy-lab-forward-port:${lab.port}:${lab.marker}\nSTATUS attached` },
  );
});

test('a temporarily occupied port fails forward check, then recovers once released to the gate', posixOnly, async context => {
  const http = require('node:http');
  const { gate, proxy } = setup();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ssh-recover-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const discovery = path.join(directory, 'daemon.json');

  // Simulate a stale sshd holding a loopback port (returns 502 / non-matching body, owned by same user).
  const stale = http.createServer((_req, res) => {
    res.writeHead(502);
    res.end('stale');
  });
  await new Promise(resolve => stale.listen(0, '127.0.0.1', resolve));
  const stalePort = stale.address().port;
  context.after(async () => {
    if (stale.listening) await new Promise(resolve => stale.close(() => resolve()));
  });

  const runAttempt = async (lab, port) => {
    const script = [
      'set -u',
      'agy_emit() { printf "%s %s\\n" "$1" "$2"; }',
      'agy_holder() { agy_h="fixture-host $1 999"; }',
      bootstrapVars({ ...lab, port }),
      FORWARD_FUNCTIONS,
      `agy_disc='${discovery}'`,
      'agy_lab_ok=1',
      'agy_lspid=1234',
      'agy_lab_mark',
      'agy_dpid=1234',
      "agy_c='server --cloud_code_endpoint http://agy-lab-cloud.invalid '",
      'agy_lab_forward',
      'agy_lab_attached',
      'agy_emit STATUS attached',
    ].join('\n');
    try {
      const { stdout } = await run('sh', ['-c', script], { env: { PATH: process.env.PATH, HOME: os.tmpdir() } });
      return { code: 0, stdout: stdout.trim() };
    } catch (error) {
      return { code: error.code, stdout: (error.stdout || '').trim() };
    }
  };

  const first = await proxy.prepare('host-recover', 'route-recover');
  const failed = await runAttempt(first, stalePort);
  assert.deepEqual(failed, { code: 1, stdout: `STATUS ${UNAVAILABLE_STATUS}` });

  // Stale listener closes; next connection forwards to the real gate and succeeds.
  await new Promise(resolve => stale.close(() => resolve()));
  const second = await proxy.prepare('host-recover', 'route-recover');
  const recovered = await runAttempt(second, await gate.port());
  assert.deepEqual(recovered, { code: 0, stdout: 'STATUS attached' });
});

test('wget fallback caps retries with -t 1 and skips check on BusyBox wget without --no-proxy', posixOnly, async context => {
  const { proxy } = setup();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ssh-wget-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const binDir = path.join(directory, 'bin');
  fs.mkdirSync(binDir);
  const discovery = path.join(directory, 'daemon.json');
  const lab = await proxy.prepare('host-wget', 'route-wget');

  // Provide only sh basics (printf, awk, id, sleep, mv, rm) plus a controlled fake wget and NO curl.
  for (const tool of ['awk', 'id', 'sleep', 'mv', 'rm']) {
    const resolved = (await run('sh', ['-c', `command -v ${tool}`])).stdout.trim();
    if (resolved) fs.symlinkSync(resolved, path.join(binDir, tool));
  }
  const wgetPath = path.join(binDir, 'wget');
  const argsLog = path.join(directory, 'wget.args');

  const runWithWget = async (wgetBody) => {
    fs.writeFileSync(wgetPath, `#!/bin/sh\n${wgetBody}\n`, { mode: 0o755 });
    const script = [
      'set -u',
      'agy_emit() { printf "%s %s\\n" "$1" "$2"; }',
      'agy_holder() { agy_h="fixture-host $1 999"; }',
      bootstrapVars(lab),
      FORWARD_FUNCTIONS,
      `agy_disc='${discovery}'`,
      'agy_lab_ok=1',
      'agy_lspid=1234',
      'agy_lab_mark',
      'agy_dpid=1234',
      "agy_c='server --cloud_code_endpoint http://agy-lab-cloud.invalid '",
      'agy_lab_forward',
      'agy_lab_attached',
      'printf "ok=%s nocheck=%s\\n" "$agy_lab_ok" "$agy_lab_nocheck"',
    ].join('\n');
    const { stdout } = await run('/bin/sh', ['-c', script], { env: { PATH: binDir, HOME: os.tmpdir() } });
    return stdout.trim();
  };

  // GNU wget: advertises --no-proxy in --help, receives -t 1 and --no-proxy, verifies check value.
  const gnuOut = await runWithWget(
    `if [ "$1" = --help ]; then echo "GNU Wget --no-proxy --tries=NUMBER"; exit 0; fi\n` +
    `printf '%s\\n' "$*" > '${argsLog}'\n` +
    `printf '%s' '${lab.check.value}'`,
  );
  assert.equal(gnuOut, 'ok=1 nocheck=');
  const passedArgs = fs.readFileSync(argsLog, 'utf8').trim();
  assert.match(passedArgs, /-T 2/);
  assert.match(passedArgs, /-t 1/);
  assert.match(passedArgs, /--no-proxy/);

  // BusyBox wget: no --no-proxy in --help -> marks nocheck=1 and does not trigger unavailable retry loop.
  const busyboxOut = await runWithWget(
    `if [ "$1" = --help ]; then echo "BusyBox wget [-q] [-O FILE] URL"; exit 0; fi\n` +
    `exit 1`,
  );
  assert.equal(busyboxOut, 'ok= nocheck=1');
});

test('stderrForClassification strips only Lab forward port warnings for the active attempt port', () => {
  // LF and CRLF, with or without "Warning:" prefix, case-insensitive.
  assert.equal(
    stderrForClassification('Warning: remote port forwarding failed for listen port 43210\r\nConnection closed by UNKNOWN port 65535\r\n', 43210),
    'Connection closed by UNKNOWN port 65535\n',
  );
  assert.equal(
    stderrForClassification('remote port forwarding failed for listen port 43210\nConnection reset by 10.0.0.1 port 22', 43210),
    'Connection reset by 10.0.0.1 port 22',
  );
  assert.equal(
    stderrForClassification('Warning: Remote Port Forwarding Failed For Listen Port 43210\nPermission denied (publickey).', 43210),
    'Permission denied (publickey).',
  );

  // Other ports and prefix-colliding ports are preserved verbatim.
  const otherPort = 'Warning: remote port forwarding failed for listen port 9999\nConnection closed by UNKNOWN port 65535';
  assert.equal(stderrForClassification(otherPort, 43210), otherPort);
  const prefixPort = 'Warning: remote port forwarding failed for listen port 432100\nConnection closed by UNKNOWN port 65535';
  assert.equal(stderrForClassification(prefixPort, 43210), prefixPort);

  // Invalid/missing port or empty stderr leaves text untouched.
  assert.equal(stderrForClassification(otherPort, undefined), otherPort);
  assert.equal(stderrForClassification(otherPort, 0), otherPort);
  assert.equal(stderrForClassification(otherPort, 70000), otherPort);
  assert.equal(stderrForClassification(otherPort, 43210.5), otherPort);
  assert.equal(stderrForClassification('', 43210), '');
});
