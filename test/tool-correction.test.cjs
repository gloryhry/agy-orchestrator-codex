'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { wireBody } = require('../lab/wire-cache-observer.cjs');
const { Inventory } = require('../lab/cloud-inventory.cjs');

const connection = {
  id: 'fixture-connection', model: 'glm-5.3', baseUrl: 'https://model.example.test/v1',
  apiKey: 'private-key', providerOutputTokens: 4096, contextTokens: 512000,
};
const schema = {
  type: 'object', additionalProperties: false, required: ['CommandLine'],
  properties: {
    CommandLine: { type: 'string', minLength: 1 },
    steps: {
      type: 'array', minItems: 1, items: {
        type: 'object', additionalProperties: false, required: ['content'],
        properties: { content: { type: 'string', minLength: 1 } },
      },
    },
    WaitMsBeforeAsync: { type: 'integer' },
    BypassSandbox: { type: 'boolean' },
  },
};
const runTools = [{ functionDeclarations: [{ name: 'run_command', parametersJsonSchema: schema }] }];
const contents = [{ role: 'user', parts: [{ text: 'fixture task' }] }];

function responseStub() {
  return {
    writes: [], statusCode: undefined, headersSent: false, ended: false, writableFinished: false,
    on(event, handler) { if (event === 'close') this.closeHandler = handler; },
    writeHead(status) { this.statusCode = status; this.headersSent = true; },
    write(chunk) { this.writes.push(String(chunk)); return true; },
    end(chunk) { if (chunk) this.writes.push(String(chunk)); this.ended = true; this.writableFinished = true; },
    close() { if (this.closeHandler) this.closeHandler(); },
  };
}

function hostChunks(response) {
  return response.writes.join('').split(/\r?\n/).filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6))).map(payload => payload.response ?? payload);
}

function hostParts(response) {
  return hostChunks(response).flatMap(chunk => chunk.candidates?.[0]?.content?.parts || []);
}

function createHarness(connectionOverride, scripts) {
  const seen = [];
  let currentResponse;
  const route = createNativeRoute({
    listConnections: () => [connectionOverride], getConnection: () => connectionOverride,
    signatures: new SignatureStore(), stability: new PromptStability(), includeOrchestratorExec: true,
    generate: async options => {
      const index = seen.length;
      seen.push({ request: structuredClone(options.request), connection: options.connection });
      wireBody({ messages: [{ role: 'user', content: 'fixture' }], max_tokens: 4096 }, {}, options.wire);
      await options.onPost();
      const script = scripts[Math.min(index, scripts.length - 1)];
      return script(options, { index, response: currentResponse });
    },
  });
  const model = variantsFor(connectionOverride).find(variant => variant.effort === 'high')?.id ??
    variantsFor(connectionOverride)[0].id;
  return {
    seen,
    async send(extraRequest = {}, { requestType = 'agent', explicitModel = model, response = responseStub() } = {}) {
      currentResponse = response;
      const result = await route.handle({
        model: explicitModel, requestType,
        request: { sessionId: 'fixture-session', contents, ...extraRequest },
      }, response);
      return { response, result };
    },
  };
}

function badCall(id = 'call_bad', args = {}, signature = 'sig-bad') {
  return {
    functionCall: { id, name: 'run_command', args },
    ...(signature ? { thoughtSignature: signature } : {}),
  };
}

function goodCall(id = 'call_ok', args = { CommandLine: 'echo ok', WaitMsBeforeAsync: 1 }) {
  return { functionCall: { id, name: 'run_command', args }, thoughtSignature: 'sig-good' };
}

function finish(parts, reason = 'STOP') {
  return { candidates: [{ content: { role: 'model', parts }, finishReason: reason }] };
}

test('an all-invalid tool batch is corrected locally with bounded replay, preserved signatures and late usage accounting', async () => {
  const scripts = [
    async options => {
      await options.onUsage({ promptTokenCount: 11, outputTokenCount: 7 });
      await options.onChunk({ candidates: [{ content: { role: 'model', parts: [{ text: 'Checking.', thought: true }] } }] });
      await options.onChunk(finish([badCall('call_bad', {
        CommandLine2: 'echo SECRET-VALUE', WaitMsBeforeAsync: 'soon',
        steps: [{ content: '' }], SecretKey: 'SECRET-VALUE',
      })]));
      await options.onUsage({ promptTokenCount: 11, outputTokenCount: 12 });
      await options.onChunk({ usageMetadata: { totalTokenCount: 999, promptTokenCount: 11, candidatesTokenCount: 12 } });
      return {};
    },
    async options => {
      await options.onUsage({ promptTokenCount: 21, outputTokenCount: 6 });
      await options.onChunk(finish([goodCall()]));
      await options.onChunk({ usageMetadata: { totalTokenCount: 27, promptTokenCount: 21, candidatesTokenCount: 6 } });
      return {};
    },
  ];
  const harness = createHarness(connection, scripts);
  const { response, result } = await harness.send({ tools: runTools });
  assert.equal(harness.seen.length, 2);
  assert.equal(result.generations, 2);
  assert.equal(result.postAttempts, 2);
  assert.equal(result.toolCorrectionAttempts, 1);
  assert.equal(result.toolValidationFailures, 1);
  assert.equal(result.unofferedCalls, undefined);
  assert.equal(result.finishCategory, 'tool_call');
  assert.equal(result.usage.promptTokenCount, 32);
  assert.equal(result.usage.outputTokenCount, 18);
  assert.equal(result.wirePrefix.length, 2);
  assert.equal(result.wirePrefix[0].maxOutputTokens, 4096);

  const [first, second] = harness.seen.map(item => item.request);
  assert.deepEqual(second.tools, first.tools, 'the stable tool prefix is not changed by correction');
  const continuationModel = second.contents.at(-2);
  const continuationUser = second.contents.at(-1);
  assert.deepEqual(continuationModel.parts[0], { text: 'Checking.', thought: true });
  assert.equal(continuationModel.parts[1].functionCall.id, 'call_bad');
  assert.equal(continuationModel.parts[1].thoughtSignature, 'sig-bad');
  assert.equal(continuationUser.parts[0].functionResponse.id, 'call_bad');
  const error = continuationUser.parts[0].functionResponse.response.error;
  assert.match(error, /missing_required/);
  assert.match(error, /unexpected_property/);
  assert.match(error, /type_mismatch/);
  assert.match(error, /too_short/);
  assert.doesNotMatch(error, /SECRET-VALUE|SecretKey|CommandLine2|echo SECRET/);

  const host = hostChunks(response);
  const parts = hostParts(response);
  assert.equal(parts.some(part => part.functionCall?.id === 'call_bad'), false);
  assert.equal(parts.some(part => part.functionCall?.id === 'call_ok'), true);
  assert.equal(parts.find(part => part.text === 'Checking.')?.thought, true);
  assert.equal(host.some(chunk => chunk.usageMetadata?.totalTokenCount === 999), false,
    'rejected generation late usage is not forwarded as a host finish trailer');
  assert.equal(host.filter(chunk => chunk.usageMetadata).length, 1);
  assert.doesNotMatch(JSON.stringify(result) + response.writes.join(''), /SECRET-VALUE|CommandLine2/);

  const inventory = new Inventory();
  inventory.externalCall('/agy-lab-external/generate', result);
  assert.doesNotMatch(JSON.stringify(inventory.snapshot()), /SECRET|call_bad|echo ok/);
  inventory.close();
});

test('oversized invalid calls go to native validation without replaying arguments or signatures', async () => {
  const large = 'x'.repeat(300 * 1024);
  for (const calls of [
    [badCall('args', { content: large + large })],
    [badCall('signature', {}, large + large)],
    [badCall('first', { content: large }), badCall('second', {}, large)],
  ]) {
    const harness = createHarness(connection, [options => options.onChunk(finish(structuredClone(calls)))]);
    const { result, response } = await harness.send({ tools: runTools });
    assert.equal(result.postAttempts, 1);
    assert.equal(result.toolCorrectionAttempts, undefined);
    assert.equal(result.toolValidationFailures, calls.length);
    assert.deepEqual(hostParts(response).map(part => part.functionCall), calls.map(part => part.functionCall));
  }
});

test('unoffered tools exceeding the remaining replay budget stay blocked without a second POST', async () => {
  const large = 'x'.repeat(300 * 1024);
  const harness = createHarness(connection, [async options => {
    await options.onChunk({ candidates: [{ content: { parts: [{ text: large }] } }] });
    await options.onChunk(finish([{ functionCall: { id: 'blocked', name: 'edit_file', args: { text: large } } }]));
  }]);
  const { result, response } = await harness.send({
    tools: [{ functionDeclarations: [...runTools[0].functionDeclarations, { name: 'edit_file' }] }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['run_command'] } },
  });
  assert.equal(result.postAttempts, 1);
  assert.equal(result.unofferedCalls, 1);
  assert.equal(result.failed, true);
  assert.doesNotMatch(response.writes.join(''), /functionCall|edit_file/);
});

test('mixed valid and invalid same-name parallel calls are handed to native validation without replay', async () => {
  const harness = createHarness(connection, [
    options => options.onChunk(finish([
      goodCall('call_valid'),
      badCall('call_invalid', { CommandLine: '' }, undefined),
    ])),
  ]);
  const { response, result } = await harness.send({ tools: runTools });
  assert.equal(harness.seen.length, 1);
  assert.equal(result.generations, 1);
  assert.equal(result.toolValidationFailures, 1);
  assert.equal(result.toolCorrectionAttempts, undefined);
  assert.equal(result.unofferedCalls, undefined);
  const parts = hostParts(response);
  assert.deepEqual(parts.map(part => part.functionCall.id), ['call_valid', 'call_invalid']);
  assert.equal(parts[1].functionCall.args.CommandLine, '');
});

test('duplicate or missing call IDs and checkpoint requests never trigger schema replay', async () => {
  for (const parts of [
    [badCall('dup', {}), badCall('dup', {})],
    [badCall('', {}), badCall('other', {})],
  ]) {
    const harness = createHarness(connection, [options => options.onChunk(finish(parts))]);
    const { response, result } = await harness.send({ tools: runTools });
    assert.equal(harness.seen.length, 1);
    assert.equal(result.generations, 1);
    assert.equal(result.toolValidationFailures, 2);
    assert.equal(result.toolCorrectionAttempts, undefined);
    assert.equal(hostParts(response).filter(part => part.functionCall).length, 2);
  }
  const checkpoint = createHarness(connection, [options => options.onChunk(finish([badCall('call_checkpoint', {})]))]);
  const sent = await checkpoint.send({ tools: runTools }, { requestType: 'checkpoint' });
  assert.equal(checkpoint.seen.length, 1);
  assert.equal(sent.result.generations, 1);
  assert.equal(sent.result.toolValidationFailures, undefined);
  assert.equal(hostParts(sent.response)[0].functionCall.id, 'call_checkpoint');
});

test('permission checks run before schema validation and never grant writes in a planning turn', async () => {
  const writeTools = [{ functionDeclarations: [
    { name: 'edit_file', parametersJsonSchema: { type: 'object', required: ['Target'], properties: { Target: { type: 'string' } } } },
    { name: 'read_file', parametersJsonSchema: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } } },
  ] }];
  const harness = createHarness(connection, [
    options => options.onChunk(finish([{
      functionCall: { id: 'call_write', name: 'edit_file', args: { bad: 'SECRET' } },
    }])),
    options => options.onChunk(finish([{
      functionCall: { id: 'call_read', name: 'read_file', args: { path: 'a.txt' } },
    }])),
  ]);
  const { response, result } = await harness.send({
    tools: writeTools,
    toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['read_file'] } },
  });
  assert.equal(harness.seen.length, 2);
  assert.equal(result.generations, 2);
  assert.equal(result.unofferedCalls, 1);
  assert.equal(result.toolValidationFailures, undefined);
  assert.equal(result.toolCorrectionAttempts, 1);
  const error = harness.seen[1].request.contents.at(-1).parts[0].functionResponse.response.error;
  assert.match(error, /not available at this step/);
  assert.doesNotMatch(error, /arguments are invalid|SECRET/);
  assert.equal(hostParts(response).some(part => part.functionCall?.name === 'edit_file'), false);
  assert.equal(hostParts(response).some(part => part.functionCall?.id === 'call_read'), true);
});

test('complex schemas fail open and schema changes are validated against the current step', async () => {
  const complexTools = [{ functionDeclarations: [{
    name: 'run_command',
    parametersJsonSchema: { type: 'object', anyOf: [{ required: ['CommandLine'] }, { required: ['Command'] }] },
  }] }];
  const open = createHarness(connection, [options => options.onChunk(finish([badCall('call_complex', { CommandLine: 123 })]))]);
  const openRun = await open.send({ tools: complexTools });
  assert.equal(open.seen.length, 1);
  assert.equal(openRun.result.toolValidationFailures, undefined);
  assert.equal(hostParts(openRun.response)[0].functionCall.id, 'call_complex');

  const v1 = { type: 'object', additionalProperties: false, required: ['label'], properties: { label: { type: 'string' } } };
  const v2 = { type: 'object', additionalProperties: false, required: ['path'], properties: { path: { type: 'string' } } };
  const changed = createHarness(connection, [
    options => options.onChunk(finish([{ functionCall: { id: 'call_v1', name: 'run_command', args: { label: 'ok' } } }])),
    options => options.onChunk(finish([{ functionCall: { id: 'call_v2_bad', name: 'run_command', args: { label: 'stale' } } }])),
    options => options.onChunk(finish([{ functionCall: { id: 'call_v2_ok', name: 'run_command', args: { path: 'new' } } }])),
  ]);
  const first = await changed.send({ tools: [{ functionDeclarations: [{ name: 'run_command', parametersJsonSchema: v1 }] }] });
  assert.equal(first.result.generations, 1);
  const second = await changed.send({ tools: [{ functionDeclarations: [{ name: 'run_command', parametersJsonSchema: v2 }] }] });
  assert.equal(changed.seen.length, 3);
  assert.equal(second.result.generations, 2);
  assert.equal(second.result.toolValidationFailures, 1);
  assert.equal(second.result.toolCorrectionAttempts, 1);
  assert.deepEqual(changed.seen[0].request.tools[0].functionDeclarations[0].parametersJsonSchema.required, ['label']);
  assert.deepEqual(changed.seen[1].request.tools[0].functionDeclarations[0].parametersJsonSchema.required, ['path']);
  const error = changed.seen[2].request.contents.at(-1).parts[0].functionResponse.response.error;
  assert.match(error, /missing_required at \$\.path/);
  assert.match(error, /unexpected_property/);
});

test('subscription correction shares the two-generation limit and stops with a clear error', async () => {
  const subscription = { ...connection, id: 'subscription', model: 'gpt-6.3-astra', authType: 'siwc' };
  const harness = createHarness(subscription, [
    options => options.onChunk(finish([badCall('call_subscription_bad', {})])),
  ]);
  const { response, result } = await harness.send({ tools: runTools });
  assert.equal(harness.seen.length, 2);
  assert.equal(result.generations, 2);
  assert.equal(result.toolCorrectionAttempts, 1);
  assert.equal(result.toolValidationFailures, 2);
  assert.equal(result.unofferedCalls, undefined);
  assert.equal(response.statusCode, 400);
  assert.match(JSON.stringify(result), /"failed":true/);
  const body = response.writes.join('');
  assert.match(body, /已停止自动纠正/);
  assert.doesNotMatch(body, /call_subscription_bad|functionCall/);
});

test('subscription correction deadline stops before incrementing started corrections or posting again', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const subscription = { ...connection, id: 'subscription-deadline', model: 'gpt-6.3-astra', authType: 'siwc' };
  const harness = createHarness(subscription, [
    async options => {
      await options.onChunk(finish([badCall('call_deadline', {})]));
      now += 6 * 60_000;
    },
  ]);
  const { response, result } = await harness.send({ tools: runTools });
  assert.equal(harness.seen.length, 1);
  assert.equal(result.generations, 1);
  assert.equal(result.toolValidationFailures, 1);
  assert.equal(result.toolCorrectionAttempts, undefined);
  assert.equal(response.statusCode, 400);
  assert.match(response.writes.join(''), /超过等待时限/);
});

test('a terminal subscription timeout lets a manual retry start a fresh correction window', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const subscription = { ...connection, id: 'manual-retry', model: 'gpt-6.3-astra', authType: 'siwc' };
  const interrupt = elapsed => async options => {
    await options.onChunk({ candidates: [{ content: { parts: [{ text: 'partial' }] } }] });
    now += elapsed;
    throw Object.assign(new Error('interrupted'), { transientStreamFailure: true });
  };
  const harness = createHarness(subscription, [
    interrupt(240_000), interrupt(70_000),
    options => options.onChunk(finish([badCall()])),
    options => options.onChunk(finish([goodCall()])),
  ]);
  const send = () => harness.send({ tools: runTools });
  assert.equal((await send()).result.hostRetryHint, true);
  const stopped = await send();
  assert.equal(stopped.result.hostRetryHint, undefined);
  assert.match(stopped.response.writes.join(''), /已停止自动重试，可手动重试/);
  const manual = await send();
  assert.equal(manual.result.postAttempts, 2);
  assert.equal(manual.result.toolCorrectionAttempts, 1);
  assert.equal(hostParts(manual.response)[0].functionCall.id, 'call_ok');
});

test('cancelling a subscription replay lets the next manual retry proceed immediately', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const subscription = { ...connection, id: 'cancel-manual-retry', model: 'gpt-6.3-astra', authType: 'siwc' };
  const interrupt = elapsed => async options => {
    await options.onChunk({ candidates: [{ content: { parts: [{ text: 'partial' }] } }] });
    now += elapsed;
    throw Object.assign(new Error('interrupted'), { transientStreamFailure: true });
  };
  const harness = createHarness(subscription, [
    interrupt(240_000),
    async (options, { response }) => {
      await options.onChunk({ candidates: [{ content: { parts: [{ text: 'partial' }] } }] });
      now += 70_000;
      response.close();
      options.signal.throwIfAborted();
    },
    options => options.onChunk(finish([badCall()])),
    options => options.onChunk(finish([goodCall()])),
  ]);
  const send = () => harness.send({ tools: runTools });
  assert.equal((await send()).result.hostRetryHint, true);
  const cancelled = await send();
  assert.equal(harness.seen.length, 2);
  assert.equal(cancelled.result.cancelled, true);
  assert.equal(cancelled.result.failed, undefined);
  assert.equal(cancelled.result.hostRetryHint, undefined);
  const manual = await send();
  assert.equal(harness.seen.length, 4);
  assert.equal(manual.result.postAttempts, 2);
  assert.equal(manual.result.toolCorrectionAttempts, 1);
  assert.equal(manual.result.failed, undefined);
  assert.equal(hostParts(manual.response)[0].functionCall.id, 'call_ok');
});

test('host cancellation during a held correction prevents another generation', async () => {
  const harness = createHarness(connection, [
    async (options, { response }) => {
      await options.onChunk(finish([badCall('call_cancelled', {})]));
      response.close();
    },
  ]);
  const { response, result } = await harness.send({ tools: runTools });
  assert.equal(harness.seen.length, 1);
  assert.equal(result.generations, 1);
  assert.equal(result.cancelled, true);
  assert.equal(result.toolValidationFailures, 1);
  assert.equal(result.toolCorrectionAttempts, undefined);
  assert.equal(response.statusCode, undefined);
  assert.doesNotMatch(response.writes.join(''), /call_cancelled/);
});
