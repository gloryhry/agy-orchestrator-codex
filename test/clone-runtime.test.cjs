'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initCloneRuntime, prepareLanguageServerEnv } = require('../lab/clone-runtime.cjs');
const { createCloneCredentialSlot } = require('../lab/google-credential-slot.cjs');
const { value } = require('./helpers/google-accounts.cjs');

function makeCtx(t, email = 'a@example.test') {
  const masterDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-clone-runtime-'));
  t.after(() => fs.rmSync(masterDir, { recursive: true, force: true }));
  const cloneDir = path.join(masterDir, 'clones', 'clone-1');
  const credHomeDir = path.join(cloneDir, 'cred-home');
  fs.mkdirSync(credHomeDir, { recursive: true, mode: 0o700 });
  return {
    isClone: true,
    cloneId: 'clone-1',
    label: '分身 1',
    color: '#3b82f6',
    masterDir,
    cloneDir,
    credHomeDir,
    controlUrl: 'http://127.0.0.1:45555',
    controlToken: 't'.repeat(32),
    epoch: 3,
    proxyUrl: 'http://127.0.0.1:45556',
    assignedEmail: email,
  };
}

const mockFetch = () => Promise.resolve({
  ok: true,
  status: 200,
  json: async () => ({ ok: true }),
});

test('prepareLanguageServerEnv fails closed before init and after dispose, and injects isolated cred home', async t => {
  assert.throws(() => prepareLanguageServerEnv({}), /分身运行时未初始化/);

  const ctx = makeCtx(t);
  const cloneSlot = createCloneCredentialSlot(ctx.credHomeDir);
  await cloneSlot.write(value('a@example.test', 'refresh-a'));

  const runtime = initCloneRuntime(ctx, { app: { on() {}, quit() {} }, fetchFn: mockFetch });
  t.after(() => runtime.dispose());

  const env = { HOME: '/Users/alice', USERPROFILE: 'C:\\Users\\alice', AGY_LAB_CRED_HOME: '/stale' };
  prepareLanguageServerEnv(env);
  assert.equal(env.HOME, '/Users/alice');
  assert.equal(env.USERPROFILE, 'C:\\Users\\alice');
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  assert.equal(env.AGY_LAB_CRED_HOME, ctx.credHomeDir);
  assert.equal(runtime.getBadge().isClone, true);
  assert.equal(runtime.getBadge().email, 'a@example.test');

  runtime.dispose();
  assert.throws(() => prepareLanguageServerEnv({}), /分身运行时未初始化/);
});

test('prepareLanguageServerEnv rejects empty or mismatched credential slot', async t => {
  const ctxEmpty = makeCtx(t);
  const runtimeEmpty = initCloneRuntime(ctxEmpty, { app: { on() {}, quit() {} }, fetchFn: mockFetch });
  t.after(() => runtimeEmpty.dispose());
  assert.throws(() => prepareLanguageServerEnv({}), /凭据槽为空/);
  runtimeEmpty.dispose();

  const ctxMismatch = makeCtx(t, 'expected@example.test');
  const slotMismatch = createCloneCredentialSlot(ctxMismatch.credHomeDir);
  await slotMismatch.write(value('other@example.test', 'refresh-other'));
  const runtimeMismatch = initCloneRuntime(ctxMismatch, { app: { on() {}, quit() {} }, fetchFn: mockFetch });
  t.after(() => runtimeMismatch.dispose());
  assert.throws(() => prepareLanguageServerEnv({}), /不一致/);
});
