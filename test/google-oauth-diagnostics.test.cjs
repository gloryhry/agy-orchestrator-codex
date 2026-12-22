'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { requestGoogleToken } = require('../lab/google-oauth.cjs');
const { createRenewalLogger } = require('../lab/google-renewal-log.cjs');

const email = 'person@example.test';
const secret = 'fixture-secret';
async function rejection(body, headers = {}, status = 401) {
  const error = await requestGoogleToken(secret, {
    client: { client_id: 'fixture' },
    fetchImpl: async () => Response.json(body, { status, headers }),
  }).catch(error => error);
  assert.equal(error.httpStatus, status);
  assert.equal(error.renewalStage, 'token');
  assert.doesNotMatch(JSON.stringify(error) + error.message, /fixture-secret|person@example/);
  return error;
}

test('401 distinguishes OAuth client, grant, reauth, challenge and nested API failures', async () => {
  const denied = await rejection({ error: 'unauthorized_client', error_description: secret });
  assert.equal(denied.oauth.code, 'unauthorized_client');
  assert.match(denied.renewalHint, /客户端.*HTTP 401.*unauthorized_client/);
  assert.equal(denied.code, undefined);
  const reauth = await rejection({ error: 'invalid_grant', error_subtype: 'invalid_rapt',
    error_description: 'reauth related error: ' + secret }, {}, 400);
  assert.match(reauth.message, /验证身份.*invalid_rapt/);
  assert.equal(reauth.code, 'GOOGLE_REAUTH_REQUIRED');
  assert.equal(reauth.oauth.detail, 'reauth_required');
  const nested = await rejection({ error: { code: 401, status: 'UNAUTHENTICATED', message: email } });
  assert.deepEqual(nested.oauth, { format: 'nested', status: 'unauthenticated' });
  const header = await rejection({}, { 'www-authenticate': 'Bearer realm="fixture-secret", error="invalid_token"' });
  assert.equal(header.oauth.challenge, 'invalid_token');
  assert.equal(header.code, undefined);
  assert.equal(header.retryableRenewal, undefined);
});

test('missing and unrecognized codes do not imply revoked authorization', async () => {
  for (const body of [{}, { error: secret, error_subtype: email, error_description: secret }]) {
    const error = await rejection(body);
    assert.match(error.message, /没有可识别.*HTTP 401/);
    assert.doesNotMatch(error.message, /撤销|重新登录/);
    assert.equal(error.renewalReason, 'unauthorized');
    assert.equal(error.code, undefined);
  }
  const ambiguous = await rejection({ error_description: 'Token has been expired or revoked. ' + email });
  assert.equal(ambiguous.oauth.detail, 'expired_or_revoked');
  assert.equal(ambiguous.code, undefined);
});

test('only allowlisted fields and reconstructed descriptions survive log writes and reload', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-oauth-diag-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'google-renewal-errors.json');
  const error = await rejection({ error: 'unauthorized_client', error_description: 'Client is unauthorized ' + secret });
  const log = createRenewalLogger(dir);
  log({ email, error, background: true });
  log({ email, error: { oauth: { code: email, subtype: secret, description: secret, status: '__proto__', other: secret } } });
  const read = () => fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(read(), /fixture-secret|person@example|__proto__/);
  const rows = JSON.parse(read());
  rows[0].oauth.description = secret;
  rows[0].oauth.raw = email;
  fs.writeFileSync(file, JSON.stringify(rows));
  createRenewalLogger(dir);
  assert.doesNotMatch(read(), /fixture-secret|person@example/);
  assert.deepEqual(JSON.parse(read())[0].oauth, {
    code: 'unauthorized_client', format: 'oauth', detail: 'client_not_authorized',
    description: '客户端未获准使用此授权方式。',
  });
});
