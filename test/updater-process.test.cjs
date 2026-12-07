'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const test = require('node:test');
const { DESKTOP_ASSETS, evaluateDesktopUpdate, verifyExtractedLabVersion } = require('../lab/update-core.cjs');
const { runUpdateBuild } = require('../lab/updater-swap.cjs');

function fixtureDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-update-process-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('rejects a verified archive whose package version differs from the release', t => {
  const dir = fixtureDirectory(t);
  const file = path.join(dir, 'package.json');
  assert.throws(() => verifyExtractedLabVersion(dir, '0.9.7-test.1'), /package\.json/);
  fs.writeFileSync(file, JSON.stringify({ version: '0.9.6' }));
  assert.throws(() => verifyExtractedLabVersion(dir, '0.9.7-test.1'), /0\.9\.6.*0\.9\.7-test\.1/);
  fs.writeFileSync(file, JSON.stringify({ version: '0.9.7-test.1' }));
  assert.doesNotThrow(() => verifyExtractedLabVersion(dir, 'v0.9.7-test.1'));
});

test('requires the matching Linux language service for a Windows WSL-only update', () => {
  const asset = { name: DESKTOP_ASSETS.full, sha256: 'a'.repeat(64) };
  const options = {
    buildInfo: { labVersion: '0.9.6', antigravityVersion: '2.37.0', platform: 'win32', arch: 'x64', ssh: false, wsl: true },
    release: { labVersion: '0.9.7', supportedAntigravity: { 'win32-x64': ['2.37.0', '2.38.0'] },
      sshServerVersion: '2.38.0', assets: { [asset.name]: asset } },
    localSource: { path: '/official', version: '2.37.0' },
  };
  const missing = evaluateDesktopUpdate(options);
  assert.equal(missing.asset, asset);
  assert.equal(missing.sshServerMismatch, true);
  assert.equal(missing.canUpdateLabOnly, false);
  const cached = evaluateDesktopUpdate({ ...options, hasCachedLinuxServer: true });
  assert.equal(cached.sshServerMismatch, false);
  assert.equal(cached.canUpdateLabOnly, true);
});

test('cancelling a desktop build stops the child that holds the build log open', { timeout: 8000 }, async t => {
  const script = path.join(fixtureDirectory(t), 'build.cjs');
  fs.writeFileSync(script, `
    const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', \`
      console.log(JSON.stringify({stage: 'fixture-ready', pid: process.pid}));
      setInterval(() => {}, 1000);
    \`], {stdio: 'inherit'});
  `);
  const controller = new AbortController();
  const log = new Writable({ write(_data, _encoding, callback) { callback(); } });
  let workerPid;
  let stopped = false;
  t.after(() => {
    log.end();
    if (!stopped && workerPid) {
      try { process.kill(workerPid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  });
  const cancelled = new Error('cancel fixture');
  const run = runUpdateBuild({ command: process.execPath, args: [] }, script, [], process.env, log, {
    signal: controller.signal,
    onStage(event) {
      if (event.stage !== 'fixture-ready') return;
      workerPid = event.pid;
      controller.abort(cancelled);
    },
  });
  await assert.rejects(run, error => error === cancelled);
  assert.ok(workerPid);
  stopped = true;
});
