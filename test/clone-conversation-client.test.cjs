'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const client = require('../lab/clone-conversation-client.cjs');

test('isLoopbackEndpoint accepts loopback http/https and rejects remote or invalid URLs', () => {
  assert.equal(client.isLoopbackEndpoint('http://127.0.0.1:8080'), true);
  assert.equal(client.isLoopbackEndpoint('https://localhost:8443'), true);
  assert.equal(client.isLoopbackEndpoint({ origin: 'http://127.0.0.1', port: 1234, csrfToken: 'x' }), true);
  assert.equal(client.isLoopbackEndpoint('http://example.com:8080'), false);
  assert.equal(client.isLoopbackEndpoint('ftp://127.0.0.1:8080'), false);
  assert.equal(client.isLoopbackEndpoint({ origin: 'http://127.0.0.1', port: 0 }), false);
});

test('ConversationService methods send Connect JSON with CSRF header and parse responses', async () => {
  const calls = [];
  const requestFn = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers, body: JSON.parse(opts.body) });
    if (url.endsWith('/CreateConversation')) return { status: 200, text: JSON.stringify({ conversation: { id: 'conv-1234', annotations: { title: 'T' } } }) };
    if (url.endsWith('/ListConversations')) return { status: 200, text: JSON.stringify({ conversations: [{ id: 'conv-1234' }] }) };
    if (url.endsWith('/GetConversation')) return { status: 200, text: JSON.stringify({ id: 'conv-1234', state: { runState: 'RUN_STATE_IDLE' } }) };
    if (url.endsWith('/UpdateConversation')) return { status: 200, text: JSON.stringify({ id: 'conv-1234' }) };
    if (url.endsWith('/DeleteConversation')) return { status: 200, text: '{}' };
    return { status: 404, text: '{"message":"missing"}' };
  };
  const endpoint = { origin: 'http://127.0.0.1', port: 43210, csrfToken: 'csrf-abc' };
  const conv = await client.createConversation(endpoint, { title: 'Hi', prompt: [{ text: 'hello' }], requestFn });
  assert.equal(conv.id, 'conv-1234');
  const listed = await client.listConversations(endpoint, { pageSize: 5, includeArchived: true, requestFn });
  assert.equal(listed.conversations.length, 1);
  const got = await client.getConversation(endpoint, 'conv-1234', { requestFn });
  assert.equal(got.state.runState, 'RUN_STATE_IDLE');
  await client.updateConversation(endpoint, { conversationId: 'conv-1234', annotations: { archived: true } }, { requestFn });
  await client.deleteConversation(endpoint, 'conv-1234', { requestFn });

  assert.equal(calls.length, 5);
  for (const call of calls) {
    assert.equal(call.url.startsWith('http://127.0.0.1:43210/product.v1.ConversationService/'), true);
    assert.equal(call.headers['Connect-Protocol-Version'], '1');
    assert.equal(call.headers['x-antigravity-csrf-token'], 'csrf-abc');
  }
  await assert.rejects(
    () => client.createConversation(endpoint, { requestFn: async () => ({ status: 500, text: '{"message":"boom"}' }) }),
    /HTTP 500.*boom/,
  );
});

test('readTranscriptTail reads bounded recent entries and rejects bad ids', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-recv-tail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(client.readTranscriptTail(dir, '../evil'), []);
  assert.deepEqual(client.readTranscriptTail(dir, 'conv-1234'), []);

  const logDir = path.join(dir, 'brain', 'conv-1234', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const lines = [];
  for (let i = 0; i < 15; i++) lines.push(JSON.stringify({ role: i % 2 ? 'assistant' : 'user', text: `msg-${i}` }));
  lines.splice(3, 0, '{bad-json');
  fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), lines.join('\n') + '\n');

  const tail = client.readTranscriptTail(dir, 'conv-1234', 4);
  assert.equal(tail.length, 4);
  assert.equal(tail[0].text, 'msg-11');
  assert.equal(tail[3].text, 'msg-14');
});
