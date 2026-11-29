'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseGoogleImport } = require('../lab/google-import.cjs');

const token = n => `1//0g-fixture_${n}`;

test('accepts a bare token with an email and the export shapes of other account managers', () => {
  assert.deepEqual(parseGoogleImport(`  ${token(1)}\n`, ' A@Example.test '), [{ email: 'a@example.test', refreshToken: token(1) }]);
  assert.deepEqual(parseGoogleImport(JSON.stringify({ refresh_token: token(1) }), 'a@example.test'),
    [{ email: 'a@example.test', refreshToken: token(1) }]);
  const exported = [
    { email: 'a@example.test', refresh_token: token(1) },
    { id_token_email: 'b@example.test', token: { refresh_token: token(2) } },
    { email: 'c@example.test', refreshToken: token(3) },
    { email: 'a@example.test', refresh_token: token(4) },
  ];
  const expected = [1, 2, 3].map(n => ({ email: `${'abc'[n - 1]}@example.test`, refreshToken: token(n) }));
  assert.deepEqual(parseGoogleImport(JSON.stringify(exported), 'ignored@example.test'), expected);
  assert.deepEqual(parseGoogleImport(JSON.stringify({ accounts: exported }, null, 2)), expected);
});

test('rejects unusable input without echoing it', () => {
  const cases = [
    [[''], /请粘贴/],
    [[token(1)], /对应的 Google 邮箱/],
    [[token(1), 'not-an-email'], /对应的 Google 邮箱/],
    [['{"refresh_token":'], /无法解析/],
    [['[]'], /没有可导入/],
    [[JSON.stringify({ refresh_token: 'short' }), 'a@example.test'], /有效的 Refresh Token/],
    [[JSON.stringify([{ email: 'a@example.test', refresh_token: token(1) }, { refresh_token: token(2) }])], /第 2 项缺少有效的邮箱/],
    [[JSON.stringify([{ email: 'a@example.test' }, { refresh_token: token(2) }])], /第 1 项缺少有效的 Refresh Token/],
  ];
  for (const [args, message] of cases) {
    assert.throws(() => parseGoogleImport(...args), error => message.test(error.message) && !error.message.includes('1//'));
  }
});
