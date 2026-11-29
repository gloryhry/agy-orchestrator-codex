'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { screenReply } = require('../lab/unoffered-tools.cjs');

const call = name => ({ functionCall: { id: `call_${name}`, name, args: {} } });
const chunk = parts => ({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] });

test('drops unoffered calls beside offered ones and forwards everything else', () => {
  const reply = screenReply(new Set(['read_file']));
  assert.deepEqual(reply.screen(chunk([{ text: 'a' }])), chunk([{ text: 'a' }]));
  assert.deepEqual(reply.screen(chunk([call('read_file'), call('exit_plan_mode')])), chunk([call('read_file')]));
  assert.deepEqual(reply.screen({ usageMetadata: { totalTokenCount: 1 } }), { usageMetadata: { totalTokenCount: 1 } });
  assert.deepEqual(reply.rejected, []);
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
