'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { adaptHistoryAttachments } = require('../lab/history-attachments.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { messagesFor } = require('../lab/provider-wire.cjs');

const user = (...parts) => ({ role: 'user', parts });
const model = (...parts) => ({ role: 'model', parts });
const text = text => ({ text });
const attachment = (mimeType, body) => ({ inlineData: { mimeType, data: Buffer.from(body).toString('base64') } });

async function verifyTextHandoff(supportsImages) {
  const connection = { id: 'a'.repeat(36), baseUrl: 'https://example.test/v1', model: 'fixture', supportsImages };
  const request = {
    tools: [{ functionDeclarations: [{ name: 'read' }] }],
    contents: [
      user(text('first'), attachment('image/png', 'private'), attachment('application/pdf', 'private')),
      model({ functionCall: { name: 'read', id: 'c', args: {} } }),
      model({ functionResponse: { name: 'read', id: 'c', response: { output: 'ok' },
        parts: [attachment('image/png', 'private'), attachment('text/plain', 'kept')] } }),
      model(text('summary')), user(text('continue')),
    ],
  };
  const original = structuredClone(request);
  let tracked, cached, sent;
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection,
    signatures: { track(scope, contents) { tracked = structuredClone(contents); } },
    stability: { apply(id, value) { cached = structuredClone(value); return { request: value }; } },
    generate({ request }) { sent = request; },
  });
  await route.handle({ model: variantsFor(connection)[0].id, request }, { on() {}, end() {}, writeHead() {} });
  assert.deepEqual(request, original);
  assert.deepEqual(tracked, original.contents);
  assert.deepEqual(cached, sent);
  const messages = messagesFor(sent);
  assert.match(messages[0].content, /first.*omitted.*omitted/s);
  assert.equal(messages[2].role, 'tool');
  assert.match(messages[3].content, /omitted.*kept/s);
  assert.equal(messages.at(-1).content, 'continue');
  for (const adapter of ['provider', 'responses', 'anthropic', 'gemini']) {
    const payload = require('../lab/' + adapter + '.cjs').requestFor(connection, sent);
    assert.doesNotMatch(JSON.stringify(payload), /cHJpdmF0ZQ==/);
  }
}

test('text-only and default connections omit unsupported history before caching without changing the host', async () => {
  await verifyTextHandoff(false);
  await verifyTextHandoff(undefined);
});

test('preserves historical images on vision models and leaves current multi-entry prompts intact', () => {
  const image = attachment('IMAGE/JPG; charset=binary', 'img');
  const contents = [
    user(image, { fileData: { fileUri: 'private-uri' } }), model(text('done')),
    user(attachment('application/pdf', 'now')), user(text('current')),
    model({ functionCall: { name: 'tool' } }),
    user({ functionResponse: { name: 'tool', parts: [attachment('application/pdf', 'tool result')] } }),
  ];
  const current = structuredClone(contents.slice(2));
  adaptHistoryAttachments(contents, true);
  assert.deepEqual(contents[0].parts[0], image);
  assert.match(contents[0].parts[1].text, /omitted/);
  assert.deepEqual(contents.slice(2), current);
  assert.throws(() => messagesFor({ contents }), /does not support this message attachment/);
});

test('does not treat a tool result as a new prompt or ignore invalid historical text', () => {
  const contents = [user(attachment('image/png', 'current')), model({ functionCall: { name: 'read' } }),
    user({ functionResponse: { name: 'read', response: 'ok' } })];
  const saved = structuredClone(contents);
  adaptHistoryAttachments(contents, false);
  assert.deepEqual(contents, saved);
  const invalid = [user({ inlineData: { mimeType: 'text/plain', data: '/w==' } }), model(text('done')), user(text('next'))];
  adaptHistoryAttachments(invalid, false);
  assert.throws(() => messagesFor({ contents: invalid }), /invalid encoded bytes/);
});

test('adapts a previous tool result sharing a user entry with the current prompt', () => {
  const current = attachment('application/pdf', 'current');
  const result = { functionResponse: { name: 'read', id: 'a', response: 'ok',
    parts: [attachment('image/png', 'old')] } };
  const contents = [
    user(text('first')), model({ functionCall: { name: 'read', id: 'a' } }),
    user(result, text('continue'), current),
  ];
  adaptHistoryAttachments(contents, false);
  assert.match(result.functionResponse.parts[0].text, /omitted/);
  assert.deepEqual(contents[2].parts.slice(1), [text('continue'), current]);
  assert.throws(() => messagesFor({ contents }), /does not support this message attachment/);
});
