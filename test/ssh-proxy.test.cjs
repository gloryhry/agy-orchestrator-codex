'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { ForwardStore, createGate, createSshProxy, FOREIGN_STATUS } = require('../lab/ssh-proxy.cjs');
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
  test.after(() => gate.close());
  const warnings = [];
  const proxy = createSshProxy({
    store, gate, hasConnections: () => connections > 0, warn: () => warnings.push(1), log: () => {},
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
  assert.deepEqual(reloaded.get('host-a'), { port: first.port, token: first.token });
});

test('without third-party connections a new host gets nothing, a known host keeps forwarding', async () => {
  const { store, gate } = setup();
  store.get('known');
  const proxy = createSshProxy({ store, gate, hasConnections: () => false, log: () => {} });
  assert.equal(await proxy.prepare('fresh'), null);
  const known = await proxy.prepare('known');
  assert.equal(known.offer, false);
  assert.equal(bootstrapVars(known).includes(known.token), false);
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
