'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRunHasher, wirePayloadDescriptor } = require('../lab/cache-diagnostics.cjs');

test('computes stable wire prefix checkpoints across turns and distinguishes retries from new turns', () => {
  const hasher = createRunHasher('fixed-test-secret');
  const connection = { model: 'gpt-6-astra', baseUrl: 'https://gateway.example.test/v1', wireApi: 'responses' };
  const headers = { 'x-session-id': 'agy-lab-session-a', 'session-id': 'agy-lab-session-a' };
  const basePayload = {
    model: 'gpt-6-astra',
    prompt_cache_key: 'agy-lab-cache-a',
    tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }],
    input: [
      { role: 'system', content: 'System rules.' },
      { role: 'user', content: 'Turn 1' },
      { role: 'assistant', content: 'Reply 1' },
      { role: 'user', content: 'Turn 2' },
    ],
  };

  const first = wirePayloadDescriptor({ wireApi: 'responses', connection, payload: basePayload, headers });
  const retry = wirePayloadDescriptor({ wireApi: 'responses', connection, payload: structuredClone(basePayload), headers });
  assert.deepEqual(retry, first);
  assert.equal(first.wireApi, 'responses');
  assert.equal(first.cacheKeySent, true);
  assert.equal(first.sessionHeaderSent, true);
  assert.equal(first.xSessionHeaderSent, true);
  assert.equal(first.itemCount, 4);
  assert.equal(first.toolCount, 1);
  assert.deepEqual(Object.keys(first.prefixCheckpoints), ['1', '2', '4']);
  assert.equal(first.prefixCheckpointsTruncated, undefined);

  // Appending a new turn changes bodyIdentityHash but keeps system, tools, and earlier checkpoints identical.
  const nextTurn = {
    ...basePayload,
    input: [...basePayload.input, { role: 'assistant', content: 'Reply 2' }, { role: 'user', content: 'Turn 3' }],
  };
  const second = wirePayloadDescriptor({ wireApi: 'responses', connection, payload: nextTurn, headers });
  assert.equal(second.wireSystemHash, first.wireSystemHash);
  assert.equal(second.wireToolsHash, first.wireToolsHash);
  assert.equal(second.prefixCheckpoints['1'], first.prefixCheckpoints['1']);
  assert.equal(second.prefixCheckpoints['2'], first.prefixCheckpoints['2']);
  assert.equal(second.prefixCheckpoints['4'], first.prefixCheckpoints['4']);
  assert.notEqual(second.bodyIdentityHash, first.bodyIdentityHash);

  // Mutating item 2 changes checkpoints from 2 onward while keeping checkpoint 1 and system/tools intact.
  const mutated = structuredClone(basePayload);
  mutated.input[1].content = 'Mutated turn 1';
  const altered = wirePayloadDescriptor({ wireApi: 'responses', connection, payload: mutated, headers });
  assert.equal(altered.wireSystemHash, first.wireSystemHash);
  assert.equal(altered.wireToolsHash, first.wireToolsHash);
  assert.equal(altered.prefixCheckpoints['1'], first.prefixCheckpoints['1']);
  assert.notEqual(altered.prefixCheckpoints['2'], first.prefixCheckpoints['2']);
  assert.notEqual(altered.prefixCheckpoints['4'], first.prefixCheckpoints['4']);
});

test('bounds checkpoints at 256 items and isolates ephemeral per-run HMAC keys', () => {
  const payload = {
    model: 'fixture',
    messages: Array.from({ length: 260 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `m${index}` })),
  };
  const runA = wirePayloadDescriptor({
    wireApi: 'chat',
    connection: { model: 'fixture', baseUrl: 'https://gateway.example.test/v1' },
    payload,
    headers: {},
    hasher: createRunHasher(),
  });
  const runB = wirePayloadDescriptor({
    wireApi: 'chat',
    connection: { model: 'fixture', baseUrl: 'https://gateway.example.test/v1' },
    payload,
    headers: {},
    hasher: createRunHasher(),
  });
  assert.equal(runA.prefixCheckpointsTruncated, true);
  assert.equal(Object.keys(runA.prefixCheckpoints).length, 9);
  assert.notEqual(runA.bodyIdentityHash, runB.bodyIdentityHash);
  assert.notEqual(runA.prefixCheckpoints['1'], runB.prefixCheckpoints['1']);
});

test('never leaks prompt text, credentials, headers, tool arguments or raw cache keys', () => {
  const sentinels = [
    'SENTINEL_API_KEY_12345',
    'SENTINEL_SYSTEM_PROMPT',
    'SENTINEL_USER_SECRET',
    'SENTINEL_TOOL_ARG_PATH',
    'SENTINEL_TOOL_OUTPUT',
    'SENTINEL_RAW_CACHE_KEY',
    'SENTINEL_RAW_SESSION_ID',
    'SENTINEL_ENCRYPTED_REASONING',
  ];
  const payload = {
    model: 'gpt-6-astra',
    prompt_cache_key: 'SENTINEL_RAW_CACHE_KEY',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'SENTINEL_SYSTEM_PROMPT', cache_control: { type: 'ephemeral' } }] },
      { role: 'user', content: 'SENTINEL_USER_SECRET' },
      { role: 'assistant', content: null, reasoning_content: 'SENTINEL_ENCRYPTED_REASONING', tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"SENTINEL_TOOL_ARG_PATH"}' } },
      ] },
      { role: 'tool', tool_call_id: 'c1', content: 'SENTINEL_TOOL_OUTPUT' },
    ],
  };
  const descriptor = wirePayloadDescriptor({
    wireApi: 'chat',
    connection: {
      model: 'gpt-6-astra',
      baseUrl: 'https://gateway.example.test/v1',
      apiKey: 'SENTINEL_API_KEY_12345',
      cacheProfile: 'anthropic',
    },
    payload,
    headers: {
      authorization: 'Bearer SENTINEL_API_KEY_12345',
      'x-session-id': 'SENTINEL_RAW_SESSION_ID',
      'session-id': 'SENTINEL_RAW_SESSION_ID',
    },
  });
  const serialized = JSON.stringify(descriptor);
  assert.equal(descriptor.cacheControlCount, 1);
  assert.equal(descriptor.cacheKeySent, true);
  assert.equal(descriptor.sessionHeaderSent, true);
  for (const secret of sentinels) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  }
});
