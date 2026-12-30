'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createBotChannelManager } = require('../lab/bot-channels.cjs');
const { createTelegramAdapter, chunkText } = require('../lab/bot-channel-telegram.cjs');
const { createFeishuAdapter, signFeishuWebhook, validateWebhookUrl } = require('../lab/bot-channel-feishu.cjs');

function makeEncryption() {
  const key = crypto.randomBytes(32);
  return {
    isAvailable: () => true,
    encrypt(text) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const out = Buffer.concat([cipher.update(text), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), out]);
    },
    decrypt(buf) {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      decipher.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

function makeBotEngine() {
  const listeners = new Set();
  return {
    async sendMessage({ text }) { return { reply: `echo:${text}`, toolTrace: [] }; },
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    emit(ev) { for (const fn of listeners) fn(ev); },
  };
}

test('channel manager encrypts secrets at rest, hides raw secrets in state, enforces fail-closed whitelist and rate limit', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const botEngine = makeBotEngine();
  const sent = [];
  let fakeAdapter = null;
  const manager = createBotChannelManager({
    masterDir: dir,
    encryption: makeEncryption(),
    botEngine,
    createTelegram: () => {
      fakeAdapter = { start() {}, stop() {}, async send(msg) { sent.push(msg); }, async test() { return { ok: true, botUsername: 'bot' }; } };
      return fakeAdapter;
    },
  });

  await manager.saveChannel('telegram', {
    token: 'secret-token-12345',
    allowedSenders: ['1001'],
    notifyChatIds: ['2002'],
    enabled: true,
  });
  const rawFile = fs.readFileSync(path.join(dir, 'bot-channels.json'), 'utf8');
  assert.equal(rawFile.includes('secret-token-12345'), false);
  const state = manager.getState();
  assert.equal(state.telegram.hasToken, true);
  assert.equal(state.telegram.token, undefined);

  // Updating allowedSenders without token preserves existing token.
  await manager.saveChannel('telegram', { allowedSenders: ['1001', '1002'] });
  assert.equal(manager.getState().telegram.allowedSenders.length, 2);
  assert.equal(manager.getState().telegram.hasToken, true);

  // Unauthorized sender denied and audited.
  const denied = await manager.handleInbound('telegram', { senderId: '9999', chatId: '2002', text: '/help' });
  assert.equal(denied.denied, true);
  assert.equal(sent.length, 0);

  // Fail-closed when whitelist is empty.
  await manager.saveChannel('telegram', { allowedSenders: [] });
  const emptyDenied = await manager.handleInbound('telegram', { senderId: '1001', chatId: '2002', text: '/help' });
  assert.equal(emptyDenied.denied, true);

  // Restore single allowed sender and test routing + rate limit (20 msgs / minute).
  await manager.saveChannel('telegram', { allowedSenders: ['1001'] });
  for (let i = 0; i < 20; i++) {
    const ok = await manager.handleInbound('telegram', { senderId: '1001', chatId: '2002', text: '/help' });
    assert.equal(ok.ok, true);
  }
  const limited = await manager.handleInbound('telegram', { senderId: '1001', chatId: '2002', text: '/help' });
  assert.equal(limited.rateLimited, true);

  // Proactive event forwards to notifyChatIds when enabled.
  botEngine.emit({ type: 'task_completed', cloneId: 'clone-1', cloneName: '分身 1', title: 'Build', conversationId: 'conv-1' });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(sent.some(m => m.chatId === '2002' && /任务完成/.test(m.text)));

  const audit = manager.readAuditLog(50);
  assert.ok(audit.some(a => a.decision === 'denied'));
  assert.ok(audit.some(a => a.decision === 'rate_limited'));
  assert.ok(audit.some(a => a.decision === 'allowed'));
  await manager.dispose();
});

test('telegram adapter tests getMe, polls updates, advances offset, and chunks long sends', async () => {
  const calls = [];
  const fetchFn = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, body });
    if (url.endsWith('/getMe')) return { ok: true, status: 200, json: async () => ({ ok: true, result: { username: 'agy_lab_bot' } }) };
    if (url.endsWith('/getUpdates')) {
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true,
          result: body.offset === 0 ? [{ update_id: 10, message: { from: { id: 777 }, chat: { id: 777 }, text: '/help' } }] : [],
        }),
      };
    }
    if (url.endsWith('/sendMessage')) return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) };
    return { ok: false, status: 404, json: async () => ({ ok: false, error_code: 404, description: 'not found' }) };
  };
  const received = [];
  const adapter = createTelegramAdapter({
    token: '123:abc', fetchFn, pollIntervalMs: 0,
    onMessage: msg => { received.push(msg); },
  });
  const tested = await adapter.test();
  assert.equal(tested.botUsername, 'agy_lab_bot');

  await adapter.pollOnce();
  assert.deepEqual(received, [{ senderId: '777', chatId: '777', text: '/help' }]);
  // Next poll sends advanced offset=11.
  await adapter.pollOnce();
  assert.equal(calls.filter(c => c.url.endsWith('/getUpdates')).at(-1).body.offset, 11);

  assert.equal(chunkText('a'.repeat(9000)).length, 3);
  const sentRes = await adapter.send({ chatId: '777', text: 'b'.repeat(9000) });
  assert.equal(sentRes.sent, 3);
});

test('feishu adapter validates https domains, signs webhooks, handles url_verification and deduplicates events', async () => {
  assert.throws(() => validateWebhookUrl('http://open.feishu.cn/open-apis/bot/v2/hook/abc'), /HTTPS/);
  assert.throws(() => validateWebhookUrl('https://evil.example/hook'), /官方域名/);
  assert.equal(validateWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc').startsWith('https://'), true);

  const calls = [];
  const fetchFn = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body), headers: opts.headers });
    if (url.includes('tenant_access_token')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't-123', expire: 3600 }) };
    }
    if (url.includes('/im/v1/messages')) return { ok: true, status: 200, json: async () => ({ code: 0 }) };
    return { ok: true, status: 200, json: async () => ({ code: 0 }) };
  };

  // Webhook mode with signing.
  const hookAdapter = createFeishuAdapter({
    mode: 'webhook',
    webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
    secret: 'my-secret',
    fetchFn,
    now: () => 1700000000000,
  });
  await hookAdapter.send({ text: 'hello feishu' });
  assert.equal(calls[0].body.timestamp, '1700000000');
  assert.equal(calls[0].body.sign, signFeishuWebhook('1700000000', 'my-secret'));

  // Open-app mode: token + message send + inbound event dedup + url_verification.
  const received = [];
  const appAdapter = createFeishuAdapter({
    mode: 'open-app',
    appId: 'cli_1',
    appSecret: 'sec_1',
    verificationToken: 'vtok',
    fetchFn,
    onMessage: msg => received.push(msg),
  });
  await appAdapter.send({ chatId: 'oc_1', text: 'hi' });
  assert.ok(calls.some(c => c.url.includes('/im/v1/messages') && c.body.receive_id === 'oc_1'));

  const invokeWebhook = body => new Promise(resolve => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.method = 'POST';
    req.url = '/webhook';
    req.headers = { 'content-type': 'application/json' };
    const res = {
      writeHead(code) { res.status = code; },
      end(payload) { resolve({ status: res.status, body: JSON.parse(payload) }); },
    };
    void appAdapter.handleWebhook(req, res);
  });

  const challenge = await invokeWebhook({ type: 'url_verification', token: 'vtok', challenge: 'ch-1' });
  assert.equal(challenge.status, 200);
  assert.equal(challenge.body.challenge, 'ch-1');
  const badChallenge = await invokeWebhook({ type: 'url_verification', token: 'wrong', challenge: 'ch-1' });
  assert.equal(badChallenge.status, 403);

  const eventBody = {
    header: { token: 'vtok', event_id: 'ev-1', event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_id: { open_id: 'ou_1' } },
      message: { chat_id: 'oc_1', content: JSON.stringify({ text: '@_user_1 /clones' }) },
    },
  };
  const ev1 = await invokeWebhook(eventBody);
  assert.equal(ev1.status, 200);
  assert.deepEqual(received, [{ senderId: 'ou_1', chatId: 'oc_1', text: '/clones' }]);
  // Duplicate event_id is deduplicated.
  await invokeWebhook(eventBody);
  assert.equal(received.length, 1);
});
