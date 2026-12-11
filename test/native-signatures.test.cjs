'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { PLACEHOLDER_SIGNATURE, SignatureStore } = require('../lab/native-signatures.cjs');
const { requestFor } = require('../lab/responses.cjs');
const { withCliLock } = require('../lab/cli-lock.cjs');
const { CliSignatures } = require('../lab/cli-signatures.cjs');

const scope = { connectionId: 'fixture-connection', sessionId: 'original-session' };
const connection = { model: 'gpt-6.2-sol', authType: 'siwc' };
const user = { role: 'user', parts: [{ text: 'Summarize the synthetic tool results.' }] };

function signatureFile(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-signatures-'));
  context.after(() => fs.rmSync(directory, { recursive: true }));
  return path.join(directory, 'signatures.json');
}

function toolCall(index, id = `call_${index}`) {
  const call = {
    type: 'function_call', name: 'fixture_tool', call_id: id, arguments: JSON.stringify({ index }),
  };
  const prefix = [{ type: 'reasoning', encrypted_content: `fixture-reasoning-${index}` }];
  return {
    functionCall: { id: call.call_id, name: call.name, args: { index } },
    thoughtSignature: Buffer.from('agy-openai-reasoning-v1:' + JSON.stringify({ call, prefix })).toString('base64'),
  };
}

function recordToolResult(history, part, index) {
  history.push({ role: 'model', parts: [part] }, { role: 'user', parts: [{
    functionResponse: { name: part.functionCall.name, response: { value: `Synthetic result ${index}` } },
  }] });
}

function appendToolResult(store, history, index) {
  const part = toolCall(index);
  const previous = structuredClone(history);
  store.track(scope, previous).conceal([part]);
  delete part.functionCall.id;
  assert.equal(part.thoughtSignature, PLACEHOLDER_SIGNATURE);
  recordToolResult(history, part, index);
}

function requestInput(store, history) {
  const contents = structuredClone(history);
  store.track(scope, contents);
  return requestFor(connection, { contents }).input;
}

function seedLegacy(file) {
  const history = [user];
  const part = toolCall(3);
  const entries = [
    ['v2:id:fe6f43703287147f5f2df7f0acaae0dc9cf406bab6b89dda8a4c9ada7ce7b561:call_3', part.thoughtSignature],
    ['v2:history:c5dd6b8ef0acfe89e09edc961d36ce0a0339750b51b49c9151d79a290d41f1a1', part.thoughtSignature],
  ];
  fs.writeFileSync(file, JSON.stringify(entries));
  recordToolResult(history, { ...part, functionCall: { ...part.functionCall, id: undefined },
    thoughtSignature: PLACEHOLDER_SIGNATURE }, 3);
  const restored = [user];
  recordToolResult(restored, part, 3);
  return { history, originalInput: requestFor(connection, { contents: restored }).input, entries };
}

test('an old desktop conversation replays the same Responses prefix beyond the prior signature limit', context => {
  const file = signatureFile(context);
  const store = new SignatureStore(file);
  const history = [user];
  for (let index = 0; index < 12; index++) appendToolResult(store, history, index);
  const before = requestInput(store, history);
  assert.equal(before.filter(item => item.type === 'reasoning').length, 12);
  const laterCalls = Array.from({ length: 2501 }, (_, index) => toolCall(index + 100));
  store.track({ ...scope, sessionId: 'unrelated-session' }, [user]).conceal(laterCalls);

  const resumed = new SignatureStore(file);
  assert.deepEqual(requestInput(resumed, history), before);
  const following = [...history];
  appendToolResult(resumed, following, 12);
  assert.deepEqual(requestInput(resumed, following).slice(0, before.length), before);
});

test('desktop replays indexed legacy records and preserves interleaved writes from separate stores', context => {
  const file = signatureFile(context);
  const { history, originalInput: before, entries } = seedLegacy(file);
  const left = new SignatureStore(file);
  const right = new SignatureStore(file);
  assert.deepEqual(requestInput(left, history), before);
  assert.deepEqual(requestInput(right, history), before);

  appendToolResult(left, history, 4);
  appendToolResult(right, history, 5);
  assert.deepEqual(requestInput(new SignatureStore(file), history).filter(item => item.type === 'reasoning')
    .map(item => item.encrypted_content), ['fixture-reasoning-3', 'fixture-reasoning-4', 'fixture-reasoning-5']);

  const unrelated = structuredClone(history);
  left.track({ ...scope, sessionId: 'different-session' }, unrelated);
  assert.equal(requestFor(connection, { contents: unrelated }).input.some(item => item.type === 'reasoning'), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), entries);

  fs.renameSync(file + '.sqlite3', file + '.offline');
  assert.deepEqual(requestInput(left, history.slice(0, 3)), before);
});

test('Google-mode CLI shares migrated and newer signatures while rejecting ambiguous history positions', async context => {
  const file = signatureFile(context);
  const { history, originalInput, entries } = seedLegacy(file);
  const input = async (store, history, context = scope) => {
    const contents = structuredClone(history);
    await store.track(context, contents);
    return requestFor(connection, { contents }).input;
  };
  const open = () => new SignatureStore(file, { cliStore: new CliSignatures(file, withCliLock) });
  const left = open();
  const right = open();
  assert.deepEqual(await Promise.all([input(left, history), input(right, history)]), [originalInput, originalInput]);
  // An interruption before the marker can leave some or all of the index files installed.
  fs.unlinkSync(path.join(file + '.entries', 'migrated'));
  assert.deepEqual(await input(open(), history), originalInput);
  const partA = toolCall(7, 'call_7a');
  const partB = toolCall(7, 'call_7b');
  const [trackA, trackB] = await Promise.all([
    left.track(scope, structuredClone(history)),
    right.track(scope, structuredClone(history)),
  ]);
  await Promise.all([trackA.conceal([partA]), trackB.conceal([partB])]);
  const restarted = open();
  for (const part of [partA, partB]) {
    const continuation = [...history];
    recordToolResult(continuation, part, 7);
    assert.deepEqual((await input(restarted, continuation)).filter(item => item.type === 'function_call').map(item => item.call_id),
      ['call_3', part.functionCall.id]);
    delete part.functionCall.id;
    assert.equal((await input(restarted, continuation)).filter(item => item.type === 'reasoning').length, 1);
  }
  assert.equal((await input(restarted, history, { ...scope, sessionId: 'different' }))
    .some(item => item.type === 'reasoning'), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), entries);
});

for (const mode of ['google', 'local']) {
  test(`CLI ${mode} preserves the first tool-state prefix after unrelated conversations and restart`, async context => {
    const file = signatureFile(context);
    const local = mode === 'local';
    const open = () => (local
      ? new SignatureStore(undefined, { cliDirectory: file + '.references' })
      : new SignatureStore(file, { cliStore: new CliSignatures(file, withCliLock) }));
    const earlier = open();
    const signatureScope = { ...scope, cliReferences: local };
    const history = [user];
    for (let index = 0; index < 12; index++) {
      const part = toolCall(index);
      const tracker = await earlier.track(signatureScope, structuredClone(history));
      await tracker.conceal([part]);
      if (!local) delete part.functionCall.id;
      recordToolResult(history, part, index);
    }
    const input = async store => {
      const contents = structuredClone(history);
      await store.track(signatureScope, contents);
      return requestFor(connection, { contents }).input;
    };
    const before = await input(earlier);
    assert.equal(before.filter(item => item.type === 'reasoning').length, 12);
    const toolCount = local ? 5120 : 2501;
    const other = await open().track({ ...signatureScope, sessionId: 'unrelated-session' }, [user]);
    await other.conceal(Array.from({ length: toolCount }, (_, index) => toolCall(index + 100)));
    const after = await input(open());
    const kept = after.filter(item => item.type === 'reasoning').length;
    assert.equal(kept, 12);
    assert.deepEqual(after, before);
  });
}

test('restores secondary parallel call signatures even when the host omits their thoughtSignature', async context => {
  const file = signatureFile(context);
  const parallelBatch = () => {
    const first = toolCall(1, 'call_p1');
    const secondCall = { type: 'function_call', id: 'fc_p2', name: 'fixture_tool', call_id: 'call_p2', arguments: '{"index":2}' };
    const thirdCall = { type: 'function_call', id: 'fc_p3', name: 'fixture_tool', call_id: 'call_p3', arguments: '{"index":3}' };
    return [
      first,
      {
        functionCall: { id: 'call_p2', name: 'fixture_tool', args: { index: 2 } },
        thoughtSignature: Buffer.from('agy-openai-reasoning-v1:' + JSON.stringify({ call: secondCall, prefix: [] })).toString('base64'),
      },
      {
        functionCall: { id: 'call_p3', name: 'fixture_tool', args: { index: 3 } },
        thoughtSignature: Buffer.from('agy-openai-reasoning-v1:' + JSON.stringify({
          call: thirdCall, prefix: [{ type: 'reasoning', encrypted_content: 'fixture-reasoning-3' }],
        })).toString('base64'),
      },
    ];
  };

  for (const [label, open] of [
    ['desktop', () => new SignatureStore(file)],
    ['google-cli', () => new SignatureStore(file + '.cli', { cliStore: new CliSignatures(file + '.cli', withCliLock) })],
    ['local-cli', () => new SignatureStore(undefined, { cliDirectory: file + '.local' })],
  ]) {
    const local = label === 'local-cli';
    const signatureScope = local ? { ...scope, sessionId: undefined, cliReferences: true } : scope;
    const store = open();
    const parts = parallelBatch();
    const tracker = await store.track(signatureScope, [user]);
    await tracker.conceal(parts);

    // Host mirrors Gemini's parallel convention: only the first call keeps the placeholder signature.
    const hostParts = structuredClone(parts);
    delete hostParts[1].thoughtSignature;
    delete hostParts[2].thoughtSignature;
    // Also verify recovery when the host replaces call IDs while keeping call/result pairing intact.
    const rewrittenParts = structuredClone(hostParts);
    rewrittenParts.forEach((part, index) => { part.functionCall.id = `host_${index + 1}`; });

    const mixedParts = structuredClone(parts);
    delete mixedParts[2].thoughtSignature;
    for (const batch of local ? [hostParts, mixedParts] : [hostParts, rewrittenParts]) {
      const history = [
        user,
        { role: 'model', parts: batch },
        { role: 'model', parts: [
          { functionResponse: { id: batch[2].functionCall.id, name: 'fixture_tool', response: { ok: 3 } } },
          { functionResponse: { id: batch[0].functionCall.id, name: 'fixture_tool', response: { ok: 1 } } },
          { functionResponse: { id: batch[1].functionCall.id, name: 'fixture_tool', response: { ok: 2 } } },
        ] },
      ];
      const resumed = open();
      await resumed.track(signatureScope, history);
      const input = requestFor(connection, { contents: history }).input;
      assert.deepEqual(input.filter(item => item.type === 'function_call').map(item => item.call_id),
        ['call_p1', 'call_p2', 'call_p3'], `${label}: restores all parallel call IDs`);
      assert.deepEqual(input.filter(item => item.type === 'function_call_output').map(item => item.call_id),
        ['call_p3', 'call_p1', 'call_p2'], `${label}: pairs out-of-order results to original call IDs`);
      assert.deepEqual(input.filter(item => item.type === 'reasoning').map(item => item.encrypted_content),
        ['fixture-reasoning-1', 'fixture-reasoning-3'], `${label}: restores encrypted reasoning`);
    }

    // Native calls without signatures from another model in the same session are left untouched.
    const nativeOnly = [user, { role: 'model', parts: [{ functionCall: { id: 'native_1', name: 'other_tool', args: {} } }] }];
    await open().track(signatureScope, nativeOnly);
    assert.equal(nativeOnly[1].parts[0].thoughtSignature, undefined);

    if (local) {
      // An invalid CLI reference must not fall through to an otherwise matching scoped signature.
      const scopedPart = toolCall(42, 'call_scoped');
      await (await store.track(scope, [user])).conceal([scopedPart]);
      const invalid = { functionCall: scopedPart.functionCall, thoughtSignature: parts[0].thoughtSignature };
      await store.track({ ...scope, cliReferences: true }, [user, { role: 'model', parts: [invalid] }]);
      assert.equal(invalid.thoughtSignature, undefined);
    }
  }
});
