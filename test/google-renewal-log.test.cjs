'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRenewalLogger } = require('../lab/google-renewal-log.cjs');

const email = 'private@example.test';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-renewal-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'google-renewal-errors.json');
  return { dir, file, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('renewal log allows only diagnostic fields and locally pseudonymizes accounts across restarts', t => {
  const { dir, file, read } = fixture(t);
  const secret = 'private-bearer-value';
  const retryAt = Date.now() + 30000;
  const error = Object.assign(new Error(secret), {
    renewalHint: email, renewalStage: 'userinfo', renewalReason: 'rate_limit', httpStatus: 429,
  });
  createRenewalLogger(dir)({ email, error, background: true, retryAt, route: 'native' });
  const log = createRenewalLogger(dir);
  log({ email: email.toUpperCase(), route: secret, error: { renewalStage: email, renewalReason: secret, httpStatus: secret }, retryAt: Infinity });
  log({ email: 'second@example.test', error: { code: 'GOOGLE_REAUTH_REQUIRED' } });
  const [first, second, third] = read();
  assert.match(first.account, /^[a-f0-9]{24}$/);
  assert.equal(first.account, second.account);
  assert.notEqual(first.account, third.account);
  assert.deepEqual(first, {
    time: first.time, account: first.account, source: 'background', route: 'native', stage: 'userinfo', reason: 'rate_limit',
    httpStatus: 429, retryAt,
  });
  assert.deepEqual(second, {
    time: second.time, account: first.account, source: 'manual', stage: 'unknown', reason: 'unknown', retryAt: null,
  });
  assert.equal(third.reason, 'reauth_required');
  assert.equal('retryAt' in third, false);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /example\.test|private-bearer-value/i);
  const other = fixture(t);
  createRenewalLogger(other.dir)({ email });
  assert.notEqual(first.account, other.read()[0].account);
  if (process.platform !== 'win32') {
    for (const name of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600);
  }
});

test('retention limits apply on startup and during an extended session', t => {
  const { dir, file, read } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  createRenewalLogger(dir)({ email });
  const [row] = read();
  fs.writeFileSync(file, JSON.stringify(Array.from({ length: 210 }, (_, i) => ({ ...row, time: now - 210 + i }))));
  const log = createRenewalLogger(dir);
  assert.equal(read().length, 200);
  assert.equal(read()[0].time, now - 200);
  log({ email });
  assert.equal(read().length, 200);
  now += 7 * 86400000;
  log({ email });
  assert.equal(read().length, 1);
  now += 7 * 86400000;
  createRenewalLogger(dir);
  assert.deepEqual(read(), []);
});

test('broken history and storage failures cannot interrupt renewal or disclose raw errors', t => {
  const { dir, file, read } = fixture(t);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  fs.writeFileSync(file, email);
  const log = createRenewalLogger(dir);
  log({ email });
  assert.equal(read().length, 1);
  createRenewalLogger(file)({ email });
  assert.ok(warnings.length >= 2);
  assert.doesNotMatch(JSON.stringify(warnings), /example\.test|agy-renewal-log-/);
});
