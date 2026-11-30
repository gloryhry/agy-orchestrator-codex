'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MAX_BYTES, fields, preview, recordsOf } = require('../lab/google-import.cjs');

const refreshToken = '1//fixture-refresh-token';
const accessToken = 'fixture-access-token';

test('accepts a bare refresh token without treating it as JSON', () => {
  assert.deepEqual(recordsOf(`  ${refreshToken}\n`), [{ refresh_token: refreshToken }]);
  assert.deepEqual(fields(recordsOf(refreshToken)[0]), {
    refreshToken, accessToken: undefined, email: undefined, idToken: undefined,
  });
  assert.deepEqual(preview(refreshToken), [{ label: '账号 1' }]);
  assert.deepEqual(preview('1/fixture-legacy-refresh-token'), [{ label: '账号 1' }]);
});

test('does not interpret unrelated text as an untyped refresh token', () => {
  for (const input of ['sk-fake-example-key', 'AIza-fake-example-key', 'ordinary-password']) {
    for (const text of [input, JSON.stringify(input), JSON.stringify([input])]) {
      const result = preview(text);
      assert.match(result[0].error, /无法识别为 Google Refresh Token/);
      assert.doesNotMatch(JSON.stringify(result), new RegExp(input));
    }
  }
});

test('rejects recognizable non-refresh credentials even in a refresh_token field', () => {
  for (const input of ['sk-fake-example-key', 'AIza-fake-example-key', 'ya29.fake-access-token']) {
    const result = preview(JSON.stringify({ email: 'owner@example.test', refresh_token: input }));
    assert.match(result[0].error, /Refresh Token 格式无效/);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(input));
  }
});

test('accepts native Antigravity profiles and wrapped account lists', () => {
  const native = {
    token: { access_token: accessToken, refresh_token: refreshToken, expiry: '2030-01-01T00:00:00Z' },
    auth_method: 'consumer', id_token_email: 'Owner@Example.test', id_token: 'fixture-id-token',
  };
  assert.deepEqual(fields(native), {
    refreshToken, accessToken, email: 'owner@example.test', idToken: 'fixture-id-token',
  });
  assert.deepEqual(preview(JSON.stringify({ accounts: [native] })), [{ label: 'owner@example.test' }]);
  assert.deepEqual(preview(JSON.stringify(native)), [{ label: 'owner@example.test' }]);
});

test('accepts Cockpit email and refresh-token records with either key spelling', () => {
  const text = JSON.stringify([
    { email: 'one@example.test', refresh_token: refreshToken },
    { email: 'two@example.test', refreshToken: '2//second-refresh-token' },
  ]);
  assert.deepEqual(preview(text), [
    { label: 'one@example.test' }, { label: 'two@example.test' },
  ]);
  assert.equal(fields(recordsOf(text)[1]).refreshToken, '2//second-refresh-token');
});

test('reports each unusable record without quoting credentials', () => {
  const rows = [
    { refresh_token: refreshToken },
    { email: 'cancelled@example.test', pending_oauth: true },
    { email: 'work@example.test', auth_method: 'enterprise', refresh_token: '3//enterprise-token' },
    { email: 'short@example.test', refresh_token: 'short' },
    { email: 'alias@example.test', refresh_token: 'not a token with spaces' },
  ];
  const result = preview(JSON.stringify(rows));
  assert.equal(result.length, rows.length);
  assert.match(result[1].error, /待授权账号/);
  assert.match(result[2].error, /仅支持个人 Google 账号/);
  assert.match(result[3].error, /格式无效/);
  assert.match(result[4].error, /格式无效/);
  assert.doesNotMatch(JSON.stringify(result), /fixture-refresh|enterprise-token|not a token/);
});

test('reports empty, malformed, oversized, and tokenless input per record', () => {
  assert.deepEqual(preview('   '), [{ error: '请粘贴 Refresh Token 或账号 JSON。' }]);
  assert.deepEqual(preview('{"access_token":'), [{ error: '无法解析账号 JSON，请检查复制的内容。' }]);
  assert.deepEqual(preview('a'.repeat(MAX_BYTES + 1)), [{ error: '请使用 1 MB 以内的账号资料。' }]);
  assert.match(preview('{"email":"owner@example.test"}')[0].error, /缺少 refresh_token/);
  assert.match(preview('{"email":"bad email","refresh_token":"' + refreshToken + '"}')[0].error, /邮箱格式无效/);
  assert.equal(preview('[]')[0].error, '这份 JSON 中没有账号。');
});
