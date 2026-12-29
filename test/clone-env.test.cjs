'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  isValidCloneId,
  parseCloneContext,
  supportsCloneCredHome,
  applyCloneCredentialEnv,
  clearCloneCredentialEnv,
} = require('../lab/clone-env.cjs');

test('isValidCloneId accepts safe slugs and rejects master/invalid ids', () => {
  assert.equal(isValidCloneId('clone-1'), true);
  assert.equal(isValidCloneId('a'), true);
  assert.equal(isValidCloneId('project-a-2'), true);
  assert.equal(isValidCloneId('master'), false);
  assert.equal(isValidCloneId('Clone-1'), false);
  assert.equal(isValidCloneId('../evil'), false);
  assert.equal(isValidCloneId('-bad'), false);
  assert.equal(isValidCloneId('a'.repeat(25)), false);
});

test('parseCloneContext returns master mode when clone flag is absent', () => {
  const ctx = parseCloneContext(['electron', '.'], {}, '/tmp/master');
  assert.equal(ctx.isClone, false);
  assert.equal(ctx.masterDir, path.resolve('/tmp/master'));
});

test('parseCloneContext parses valid clone arguments and rejects invalid ones', () => {
  const ctx = parseCloneContext(
    ['electron', '--agy-lab-clone=clone-2', '--agy-lab-master-dir=/tmp/master'],
    {
      AGY_LAB_CONTROL_URL: 'http://127.0.0.1:45555',
      AGY_LAB_CLONE_TOKEN: 'tok',
      AGY_LAB_CLONE_EPOCH: '7',
      AGY_LAB_CLONE_PROXY_URL: 'http://127.0.0.1:45556',
      AGY_LAB_CLONE_EMAIL: 'b@example.test',
      AGY_LAB_CLONE_LABEL: '分身 2',
      AGY_LAB_CLONE_COLOR: '#10b981',
    },
  );
  assert.equal(ctx.isClone, true);
  assert.equal(ctx.cloneId, 'clone-2');
  assert.equal(ctx.label, '分身 2');
  assert.equal(ctx.color, '#10b981');
  assert.equal(ctx.epoch, 7);
  assert.equal(ctx.assignedEmail, 'b@example.test');
  assert.equal(ctx.credHomeDir, path.join(path.resolve('/tmp/master'), 'clones', 'clone-2', 'cred-home'));
  assert.throws(() => parseCloneContext(['electron', '--agy-lab-clone=master', '--agy-lab-master-dir=/tmp/m'], {}), /无效的分身标识/);
  assert.throws(() => parseCloneContext(['electron', '--agy-lab-clone=../x', '--agy-lab-master-dir=/tmp/m'], {}), /无效的分身标识/);
  assert.throws(() => parseCloneContext(['electron', '--agy-lab-clone=clone-1'], {}), /缺少主体数据目录/);
});

test('supportsCloneCredHome reads build-info.json flag', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-clone-env-'));
  try {
    assert.equal(supportsCloneCredHome(dir), false);
    fs.writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify({ cloneCredHome: true }));
    assert.equal(supportsCloneCredHome(dir), true);
    fs.writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify({ cloneCredHome: false }));
    assert.equal(supportsCloneCredHome(dir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('applyCloneCredentialEnv isolates credential home without changing HOME or USERPROFILE', () => {
  const env = {
    HOME: '/Users/alice',
    USERPROFILE: 'C:\\Users\\alice',
    agy_cli_force_file_token_storage: 'false',
    Agy_Lab_Cred_Home: '/old',
  };
  applyCloneCredentialEnv(env, '/master/clones/clone-1/cred-home');
  assert.equal(env.HOME, '/Users/alice');
  assert.equal(env.USERPROFILE, 'C:\\Users\\alice');
  assert.equal(env.agy_cli_force_file_token_storage, undefined);
  assert.equal(env.Agy_Lab_Cred_Home, undefined);
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  assert.equal(env.AGY_LAB_CRED_HOME, '/master/clones/clone-1/cred-home');
});

test('clearCloneCredentialEnv removes inherited credential-home overrides in Master', () => {
  const env = { AGY_LAB_CRED_HOME: '/leaked', agy_lab_cred_home: '/leaked2', KEEP: '1' };
  clearCloneCredentialEnv(env);
  assert.equal(env.AGY_LAB_CRED_HOME, undefined);
  assert.equal(env.agy_lab_cred_home, undefined);
  assert.equal(env.KEEP, '1');
});
