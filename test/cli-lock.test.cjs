'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { withCliLock } = require('../lab/cli-lock.cjs');

test('a new CLI acquires the lock after its owner terminates unexpectedly', { timeout: 10000 }, async t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-lock-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const resource = path.join(state, 'tools.json');
  const child = spawn(process.execPath, ['-e', `
    const { withCliLock } = require(process.argv[1]);
    withCliLock(process.argv[2], () => {
      process.send('acquired');
      return new Promise(resolve => process.once('message', resolve));
    });
  `, require.resolve('../lab/cli-lock.cjs'), resource], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  assert.equal((await once(child, 'message'))[0], 'acquired');
  const exit = once(child, 'exit');
  child.kill('SIGKILL');
  await exit;
  await withCliLock(resource, () => fs.writeFileSync(resource, 'recovered'));
  assert.deepEqual(fs.readdirSync(state), ['tools.json']);
});

test('reclaims an old lock whose process ID now belongs to another process', { timeout: 5000 }, async t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-lock-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const resource = path.join(state, 'tools.json');
  const marker = path.join(resource + '.lock', `${process.pid}-00000000-0000-4000-8000-000000000000`);
  fs.mkdirSync(path.dirname(marker));
  fs.writeFileSync(marker, '');
  await assert.rejects(withCliLock(resource, () => assert.fail('held'), AbortSignal.timeout(200)));
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(marker, old, old);
  assert.equal(await withCliLock(resource, () => 'recovered'), 'recovered');
});
