'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { responseOutputDiagnostics } = require('../lab/responses-diagnostics.cjs');

test('distinguishes reasoning-only output from visible output', () => {
  const diagnostics = responseOutputDiagnostics();
  const item = {
    type: 'reasoning', encrypted_content: 'fixture-signature',
    summary: [{ type: 'summary_text', text: 'fixture-summary' }],
  };
  diagnostics.observe('response.output_item.added', { item });
  diagnostics.observe('response.reasoning_summary_text.delta', { delta: 'fixture-thought' });
  diagnostics.observe('response.reasoning_text.done', { text: 'fixture-thought' });
  diagnostics.observe('response.output_item.done', { item });

  assert.equal(diagnostics.describe([item], { outputTokenCount: 17, thoughtsTokenCount: 17 }),
    'output_shape=list;message=0;text=0;refusal=0;tool=0;reasoning=1;other=0;' +
    'visible_deltas=0;blank_deltas=0;visible_done_events=0;tool_done_events=0;reasoning_events=4;' +
    'output_tokens=17;reasoning_tokens=17');
});

test('counts recognizable stream events independently of the terminal list', () => {
  const diagnostics = responseOutputDiagnostics();
  const text = { type: 'output_text', text: 'fixture-text' };
  const refusal = { type: 'refusal', refusal: 'fixture-refusal' };
  const call = { type: 'function_call', call_id: 'fixture-id', arguments: '{"fixture-argument":2}' };
  diagnostics.observe('response.output_text.delta', { delta: 'fixture-text' });
  diagnostics.observe('response.refusal.delta', { delta: 'fixture-refusal' });
  diagnostics.observe('response.output_text.delta', { delta: ' \n' });
  diagnostics.observe('response.refusal.delta', { delta: '' });
  diagnostics.observe('response.output_text.delta', { delta: { text: 'fixture-malformed-delta' } });
  diagnostics.observe('response.output_text.done', { text: text.text });
  diagnostics.observe('response.refusal.done', { refusal: refusal.refusal });
  diagnostics.observe('response.content_part.done', { part: text });
  diagnostics.observe('response.content_part.done', { part: { type: 'summary_text', text: 'fixture-summary' } });
  diagnostics.observe('response.output_item.done', { item: { type: 'message', content: [text, refusal] } });
  diagnostics.observe('response.output_item.done', { item: call });
  diagnostics.observe('response.output_item.added', { item: call });
  diagnostics.observe('fixture-unknown-event', { delta: 'fixture-unknown-data', item: call });

  assert.equal(diagnostics.describe([], { outputTokenCount: 0 }),
    'output_shape=empty;message=0;text=0;refusal=0;tool=0;reasoning=0;other=0;' +
    'visible_deltas=2;blank_deltas=2;visible_done_events=4;tool_done_events=1;reasoning_events=0;' +
    'output_tokens=0;reasoning_tokens=unknown');
  assert.match(diagnostics.describe(undefined, { thoughtsTokenCount: 0 }),
    /^output_shape=missing;.*;output_tokens=unknown;reasoning_tokens=0$/);
  assert.equal(diagnostics.describe(null), diagnostics.describe(undefined));
});

test('summarizes terminal item shapes without copying any upstream strings', () => {
  const output = [
    { type: 'message', id: 'fixture-message-id', content: [
      { type: 'output_text', text: 'fixture-answer' },
      { type: 'output_text', text: ' \t' },
      { type: 'refusal', refusal: 'fixture-refused' },
      { type: 'fixture-unknown-part', text: 'fixture-data' },
    ] },
    { type: 'message', content: [{ type: 'refusal', refusal: '' }] },
    { type: 'function_call', name: 'fixture-tool', arguments: '{"fixture-argument":1}' },
    { type: 'fixture-unknown-item', input: 'fixture-input' },
  ];
  const diagnostics = responseOutputDiagnostics();
  assert.equal(diagnostics.describe(output, { outputTokenCount: 'fixture-tokens', thoughtsTokenCount: -1 }),
    'output_shape=list;message=2;text=1;refusal=1;tool=1;reasoning=0;other=1;' +
    'visible_deltas=0;blank_deltas=0;visible_done_events=0;tool_done_events=0;reasoning_events=0;' +
    'output_tokens=unknown;reasoning_tokens=unknown');
});
