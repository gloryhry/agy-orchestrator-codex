'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { screenReply } = require('../lab/unoffered-tools.cjs');
const { signatureFor, signatureFrom } = require('../lab/responses-output.cjs');
const { chatReasoningSignatureFor, chatReasoningSignatureFrom } = require('../lab/provider-wire.cjs');

const call = name => ({ functionCall: { id: `call_${name}`, name, args: {} } });
const signedCall = (name, prefix) => ({
  ...call(name),
  thoughtSignature: signatureFor({ type: 'function_call', call_id: `call_${name}`, name, arguments: '{}' }, prefix),
});
const chunk = parts => ({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] });

test('drops unoffered calls beside offered ones and forwards everything else', () => {
  const reply = screenReply(new Set(['read_file']));
  assert.deepEqual(reply.screen(chunk([{ text: 'a' }])), chunk([{ text: 'a' }]));
  assert.deepEqual(reply.screen(chunk([call('read_file'), call('exit_plan_mode')])), chunk([call('read_file')]));
  assert.deepEqual(reply.screen({ usageMetadata: { totalTokenCount: 1 } }), { usageMetadata: { totalTokenCount: 1 } });
  assert.deepEqual(reply.rejected, []);
  assert.equal(reply.dropped, 1);
});

test('carries reasoning prefix from a dropped leading parallel call onto the next kept call', () => {
  const reply = screenReply(new Set(['read_file']));
  const reasoning = { type: 'reasoning', encrypted_content: 'turn-state' };
  const commentary = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking.' }] };
  const leading = signedCall('write_file', [reasoning, commentary]);
  const trailing = signedCall('read_file', []);
  const screened = reply.screen(chunk([leading, trailing]));
  const [kept] = screened.candidates[0].content.parts;
  assert.equal(kept.functionCall.name, 'read_file');
  assert.deepEqual(signatureFrom(kept.thoughtSignature).prefix, [reasoning, commentary]);
  assert.equal(signatureFrom(kept.thoughtSignature).call.call_id, 'call_read_file');
  assert.equal(reply.dropped, 1);
  assert.equal(reply.rejected.length, 0);

  const alreadyFirst = reply.screen(chunk([signedCall('read_file', [reasoning]), signedCall('write_file', [])]));
  assert.deepEqual(signatureFrom(alreadyFirst.candidates[0].content.parts[0].thoughtSignature).prefix, [reasoning]);
});

test('carries plain DeepSeek reasoning prefix from a dropped leading call onto the next kept call', () => {
  const reply = screenReply(new Set(['read_file']));
  const plainReasoning = { type: 'reasoning', content: [{ type: 'reasoning_text', text: '先读再改' }] };
  const leading = {
    ...call('write_file'),
    thoughtSignature: signatureFor(
      { type: 'function_call', call_id: 'call_write_file', name: 'write_file', arguments: '{}' },
      [plainReasoning],
      { allowPlainReasoning: true },
    ),
  };
  const trailing = signedCall('read_file', []);
  const screened = reply.screen(chunk([leading, trailing]));
  const [kept] = screened.candidates[0].content.parts;
  assert.equal(kept.functionCall.name, 'read_file');
  assert.deepEqual(signatureFrom(kept.thoughtSignature, { allowPlainReasoning: true }).prefix, [plainReasoning]);
  assert.equal(reply.dropped, 1);
});

test('carries Chat Completions reasoning signature from a dropped parallel call onto the next kept call', () => {
  const reply = screenReply(new Set(['read_file']));
  const leading = { ...call('write_file'), thoughtSignature: chatReasoningSignatureFor('先检查写入限制') };
  const trailing = { ...call('read_file'), thoughtSignature: chatReasoningSignatureFor('再读取文件') };
  const screened = reply.screen(chunk([leading, trailing]));
  const [kept] = screened.candidates[0].content.parts;
  assert.equal(kept.functionCall.name, 'read_file');
  assert.equal(chatReasoningSignatureFrom(kept.thoughtSignature), '先检查写入限制再读取文件');
  assert.equal(reply.dropped, 1);
});

test('holds a reply of only unoffered calls and continues it after an error result', () => {
  const reply = screenReply(new Set(['read_file']));
  reply.screen(chunk([{ text: '先退出。' }]));
  assert.equal(reply.screen(chunk([call('exit_plan_mode')])), undefined);
  const request = { sessionId: 's', contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
  assert.deepEqual(reply.continued(request).contents.slice(1), [
    { role: 'model', parts: [{ text: '先退出。' }, call('exit_plan_mode')] },
    { role: 'user', parts: [{ functionResponse: { id: 'call_exit_plan_mode', name: 'exit_plan_mode',
      response: { error: 'Tool exit_plan_mode is not available at this step.' } } }] },
  ]);
  assert.equal(reply.continued(request).sessionId, 's');
});
