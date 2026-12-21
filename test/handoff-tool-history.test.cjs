'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { requestFor } = require('../lab/responses.cjs');
const { messagesFor, isUnpairedToolHistory } = require('../lab/provider-wire.cjs');

const call = id => ({ role: 'model', parts: [{ functionCall: { id, name: 'read_file' } }] });
const result = (id, response) => ({ role: 'model', parts: [{ functionResponse: { id, name: 'read_file', response } }] });
const replay = contents => requestFor({ model: 'gpt-5.4' }, { contents }).input;

test('split Gemini calls stay paired by ID on handoff even with reversed results', () => {
  const first = call('a');
  first.parts.unshift({ text: 'Reading files.' });
  const history = [first, call('b'), result('b', 'B'), result('a', 'A')];
  assert.deepEqual(replay(history), [
    { role: 'assistant', content: 'Reading files.' },
    { type: 'function_call', call_id: 'a', name: 'read_file', arguments: '{}' },
    { type: 'function_call', call_id: 'b', name: 'read_file', arguments: '{}' },
    { type: 'function_call_output', call_id: 'b', output: 'B' },
    { type: 'function_call_output', call_id: 'a', output: 'A' },
  ]);
});

test('mixed native and external turns keep unique IDs without rewriting previous turns', () => {
  const first = [call(), result(undefined, 'first')];
  const all = replay([...first, call('call_history_1'), result('call_history_1', 'second'), call(), result(undefined, 'third')]);
  assert.deepEqual(all.slice(0, 2), replay(first));
  assert.deepEqual(all.map(item => item.call_id), [1, 1, 2, 2, 3, 3].map(n => 'call_history_' + n));
  assert.deepEqual(all.filter(item => item.output).map(item => item.output), ['first', 'second', 'third']);
});

test('split calls never span user input, results or duplicate ID ambiguity', () => {
  const user = { role: 'user', parts: [{ text: 'new turn' }] };
  const messages = messagesFor({ contents: [call('a'), user, call('b'), result('b', 'B'), result('a', 'A')] });
  assert.deepEqual(messages.filter(m => m.role === 'tool').map(m => m.content), ['B']);
  const duplicate = messagesFor({ contents: [call('a'), call('a'), result('a', 'A')] });
  assert.equal(duplicate.length, 1);
  assert.ok(isUnpairedToolHistory(duplicate[0]));
  const turns = messagesFor({ contents: [call('a'), result('a', 'A'), call('b'), result('b', 'B')] });
  assert.deepEqual(turns.map(m => m.role), ['assistant', 'tool', 'assistant', 'tool']);
});
