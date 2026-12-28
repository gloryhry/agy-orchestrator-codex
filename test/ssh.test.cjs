'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ssh = require('../lab/ssh.cjs');

// The repository's lab/ has no linux-server.json: like a build without --linux-server.
test('a build without the Linux server refuses the upload instead of fetching one', () => {
  const { x64, arm64 } = ssh.artifacts('2.36.0');
  assert.match(ssh.uploadSource(x64.url).error, /--linux-server/);
  assert.match(ssh.uploadSource(arm64.url).error, /arm64/);
  assert.match(ssh.uploadSource('https://edgedl.me.gvt1.com/server').error, /Unexpected server URL/);
  assert.equal(ssh.serverTag(), 'missing');
  assert.equal(ssh.serverTag('arm64'), 'missing');
});

test('SSH selects the bundled server and tag for each remote architecture', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ssh-servers-'));
  const resources = path.join(root, 'resources');
  fs.mkdirSync(path.join(resources, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(resources, 'bin', 'server-x64'), 'x64 server');
  fs.writeFileSync(path.join(resources, 'bin', 'server-arm64'), 'arm64 server');
  let metadata = { servers: {
    x64: { file: 'server-x64', sha256: 'a'.repeat(64) },
    arm64: { file: 'server-arm64', sha256: 'b'.repeat(64) },
  } };
  const originalLoad = Module._load;
  const serverModule = require.resolve('../lab/linux-server.cjs');
  Module._load = function(request, parent, ...args) {
    if (parent?.filename === serverModule && request === './linux-server.json') return metadata;
    if (parent?.filename === serverModule && request === 'electron') {
      return { app: { getAppPath: () => path.join(resources, 'app.asar') } };
    }
    return originalLoad.call(this, request, parent, ...args);
  };
  context.after(() => {
    Module._load = originalLoad;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const artifacts = ssh.artifacts('2.39.0');
  for (const [arch, expected, tag] of [['x64', 'x64 server', 'a'.repeat(12)], ['arm64', 'arm64 server', 'b'.repeat(12)]]) {
    const chunks = [];
    for await (const chunk of ssh.uploadSource(artifacts[arch].url).stream()) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), expected);
    assert.equal(ssh.serverTag(arch), tag);
  }
  metadata = { file: 'server-x64', sha256: 'c'.repeat(64) };
  assert.equal(ssh.serverTag('x64'), 'c'.repeat(12));
  assert.equal(ssh.serverTag('arm64'), 'missing');
  assert.match(ssh.uploadSource(artifacts.arm64.url).error, /--linux-server-arm64/);
});

test('SHARE_SCRIPT links rules and Skills under set -u and never fails the bootstrap', { skip: process.platform === 'win32' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ssh-share-'));
  fs.mkdirSync(path.join(home, '.gemini/skills'), { recursive: true });
  const script = `set -u\n${ssh.SHARE_SCRIPT}\necho done`;
  const out = execFileSync('sh', ['-c', script], { env: { ...process.env, HOME: home } }).toString();
  assert.equal(out.trim(), 'done');
  const lab = path.join(home, ssh.GEMINI_DIR);
  assert.equal(fs.readlinkSync(path.join(lab, 'skills')), path.join(home, '.gemini/skills'));
  assert.equal(fs.readlinkSync(path.join(lab, 'config/skills')), path.join(home, '.gemini/config/skills'));
  assert.equal(fs.existsSync(path.join(lab, 'GEMINI.md')), false);
});

test('SSH bootstrap passes AGY_LAB_REVIEW_INTERVAL only above the default 30 invocations', { skip: process.platform === 'win32' }, () => {
  assert.match(ssh.bootstrapVars(null, 30), /agy_lab_review_interval=''/);
  assert.match(ssh.bootstrapVars(null, 45), /agy_lab_review_interval='45'/);
  assert.match(ssh.bootstrapVars(null, 61), /agy_lab_review_interval=''/);
  assert.match(ssh.EXEC_PROXY, /AGY_LAB_REVIEW_INTERVAL="\$agy_lab_review_interval"/);
  assert.match(ssh.EXEC_PROXY, /unset AGY_LAB_REVIEW_INTERVAL/);

  const script45 = `set -u\nagy_lab_ok=1\n${ssh.bootstrapVars(null, 45)}\n${ssh.EXEC_PROXY}\nprintf '%s' "\${AGY_LAB_REVIEW_INTERVAL:-unset}"`;
  const out45 = execFileSync('sh', ['-c', script45], { env: { PATH: process.env.PATH, HOME: os.tmpdir(), AGY_LAB_REVIEW_INTERVAL: '99' } }).toString();
  assert.equal(out45, '45');

  const script30 = `set -u\nagy_lab_ok=1\n${ssh.bootstrapVars(null, 30)}\n${ssh.EXEC_PROXY}\nprintf '%s' "\${AGY_LAB_REVIEW_INTERVAL:-unset}"`;
  const out30 = execFileSync('sh', ['-c', script30], { env: { PATH: process.env.PATH, HOME: os.tmpdir(), AGY_LAB_REVIEW_INTERVAL: '45' } }).toString();
  assert.equal(out30, 'unset');
});
