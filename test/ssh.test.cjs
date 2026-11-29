'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ssh = require('../lab/ssh.cjs');

// The repository's lab/ has no linux-server.json: like a build without --linux-server.
test('a build without the Linux server refuses the upload instead of fetching one', () => {
  const { x64, arm64 } = ssh.artifacts('2.36.0');
  assert.match(ssh.uploadSource(x64.url).error, /--linux-server/);
  assert.match(ssh.uploadSource(arm64.url).error, /arm64/);
  assert.match(ssh.uploadSource('https://edgedl.me.gvt1.com/server').error, /Unexpected server URL/);
  assert.equal(ssh.serverTag(), 'missing');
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
