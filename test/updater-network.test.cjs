'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { downloadVerifiedFile, fetchWithAllowlist } = require('../lab/update-core.cjs');
const { createUpdaterNetwork, isUpdateNetworkError } = require('../lab/updater-network.cjs');

test('custom updater snapshots its route across redirects without changing the default session', async () => {
  const sessions = new Map();
  const session = {
    fromPartition(id) {
      if (!sessions.has(id)) sessions.set(id, {
        async setProxy(options) { this.options = options; },
        async closeAllConnections() { this.closed = true; },
        async resolveProxy() { return 'DIRECT'; },
      });
      return sessions.get(id);
    },
  };
  const requests = [];
  const net = {
    request(options) {
      requests.push(options);
      const request = new EventEmitter();
      request.setHeader = request.abort = () => {};
      request.end = () => {
        if (requests.length === 1) {
          request.emit('redirect', 302, 'GET', 'https://release-assets.githubusercontent.com/file');
          return;
        }
        request.emit('response', Object.assign(Readable.from([Buffer.from('{}')]), { statusCode: 200 }));
      };
      return request;
    },
  };
  let proxy = 'http://proxy.test:8080';
  const create = createUpdaterNetwork(net, session, () => proxy, {});
  const first = create();
  proxy = 'http://new.test:8888';
  const { response } = await fetchWithAllowlist('https://github.com/start', first);
  assert.deepEqual(await response.json(), {});
  assert.equal(requests.length, 2);
  const custom = requests[0].session;
  assert.equal(requests[1].session, custom);
  assert.equal(custom.options.proxyRules, 'http://proxy.test:8080');
  const system = first.retrySystem();
  assert.equal(system.retrySystem, undefined);
  assert.equal((await system.resolveProxy('https://github.com', { signal: new AbortController().signal })).type, 'direct');
  assert.equal(sessions.size, 2);
  await create().fetchImpl('https://github.com/next');
  assert.equal(custom.closed, true);
  assert.equal(custom.options.proxyRules, proxy);
  assert.equal(createUpdaterNetwork(net, session, () => proxy, { HTTPS_PROXY: 'http://env.test:1234' })(), undefined);
  proxy = undefined;
  assert.equal(create(), undefined);
});

test('update verification failures do not trigger a system retry', () => {
  assert.equal(isUpdateNetworkError(new Error('更新包 SHA-256 校验不匹配')), false);
  assert.equal(isUpdateNetworkError(new Error('更新包缺少有效的 SHA-256 校验值，已拒绝下载。')), false);
});

test('update retry recognizes interrupted downloads with and without a Chromium prefix', () => {
  for (const error of [
    new Error('响应连接已提前关闭。'),
    new Error('ERR_CONNECTION_RESET'),
    new Error('ERR_TUNNEL_CONNECTION_FAILED'),
    Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }),
  ]) assert.equal(isUpdateNetworkError(error), true, error.message);
  assert.equal(isUpdateNetworkError(new Error('net::ERR_ABORTED')), false);
  assert.equal(isUpdateNetworkError(new Error('net::ERR_INVALID_URL')), false);
});

test('only a timed-out download offers a system retry, not a user cancellation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-transfer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['AbortError', 'TimeoutError']) {
    const controller = new AbortController();
    await assert.rejects(downloadVerifiedFile('https://github.com/update.zip', path.join(dir, 'update.zip'), {
      expectedSha256: '0'.repeat(64), signal: controller.signal,
      fetchImpl: async () => new Response('partial data'),
      onProgress: () => controller.abort(new DOMException('transfer stopped', name)),
    }), error => {
      assert.equal(error.name, name);
      assert.equal(isUpdateNetworkError(error), name === 'TimeoutError', name);
      return true;
    });
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});
