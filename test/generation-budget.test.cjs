'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor, MODEL_PREFIX, ORCHESTRATOR_EXEC_PREFIX } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const provider = require('../lab/provider.cjs');
const responses = require('../lab/responses.cjs');
const anthropic = require('../lab/anthropic.cjs');
const gemini = require('../lab/gemini.cjs');
const { outputTokensFor, parseOutputTokens, outputTokensWithin, fitThinkingBudget } = require('../lab/output-tokens.cjs');

function connectionFor(protocol) {
  const base = { id: 'fixture-connection', apiKey: 'fixture-key', contextTokens: 512000, providerOutputTokens: 4096 };
  if (protocol === 'chat') return { ...base, model: 'glm-5.3', baseUrl: 'https://model.example.test/v1' };
  if (protocol === 'responses') return { ...base, model: 'glm-5.3', baseUrl: 'https://model.example.test/v1', wireApi: 'responses' };
  if (protocol === 'anthropic') return { ...base, model: 'claude-sonnet-4-5', baseUrl: 'https://model.example.test', wireApi: 'anthropic' };
  return { ...base, model: 'gemini-2.5-pro', baseUrl: 'https://generativelanguage.googleapis.com', wireApi: 'gemini' };
}

async function send(connection, hostRequest, { model, requestType = 'agent' } = {}) {
  let captured;
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection,
    signatures: new SignatureStore(), stability: new PromptStability(), includeOrchestratorExec: true,
    generate: async options => {
      captured = { request: structuredClone(options.request), effort: options.reasoningEffort };
      await options.onPost();
      await options.onChunk({ candidates: [{
        content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP',
      }] });
      return {};
    },
  });
  const response = {
    on() {}, writeHead(status) { this.statusCode = status; this.headersSent = true; },
    write() { return true; }, end() { this.ended = true; },
  };
  const id = model ?? variantsFor(connection).find(variant => variant.effort === 'high')?.id ??
    variantsFor(connection)[0].id;
  const result = await route.handle({ model: id, request: hostRequest, requestType }, response);
  assert.equal(response.statusCode, 200);
  return { captured, result };
}

function payloadFor(protocol, connection, captured) {
  if (protocol === 'chat') return provider.requestFor(connection, captured.request, captured.effort);
  if (protocol === 'responses') return responses.requestFor(connection, captured.request, captured.effort);
  if (protocol === 'anthropic') return anthropic.requestFor(connection, captured.request, captured.effort);
  return gemini.requestFor(connection, captured.request, captured.effort);
}

function wireLimit(protocol, payload) {
  if (protocol === 'chat' || protocol === 'anthropic') return payload.max_tokens;
  if (protocol === 'responses') return payload.max_output_tokens;
  return payload.generationConfig?.maxOutputTokens;
}

test('shared output budget helpers preserve smaller explicit values and conservative boundaries', () => {
  assert.equal(parseOutputTokens('2048'), 2048);
  assert.equal(parseOutputTokens(0), undefined);
  assert.equal(parseOutputTokens('private'), undefined);
  assert.equal(outputTokensWithin(undefined, 4096), 4096);
  assert.equal(outputTokensWithin(2048, 4096), 2048);
  assert.equal(outputTokensWithin(6000, 4096), 4096);
  assert.equal(outputTokensWithin('2048', 4096), 2048);
  assert.equal(outputTokensWithin(0, 4096), 0, 'invalid explicit values are not expanded');
  assert.equal(fitThinkingBudget(undefined, 24576), 24576);
  assert.equal(fitThinkingBudget(8192, 24576), 7168);
  assert.equal(fitThinkingBudget(2048, 24576), 1024);
  assert.equal(fitThinkingBudget(1024, 24576), undefined);
  assert.equal(fitThinkingBudget(1536, 24576), 1024);
  const connection = { model: 'gemini-2.5-pro', providerOutputTokens: 4096, contextTokens: 4000 };
  assert.equal(outputTokensFor(connection), 2000);
});

for (const protocol of ['chat', 'responses', 'anthropic', 'gemini']) {
  test(`${protocol} route and wire share the effective output and thinking budget`, async () => {
    const connection = connectionFor(protocol);
    const contents = [{ role: 'user', parts: [{ text: 'hello' }] }];
    for (const [explicit, expected] of [[undefined, 4096], [2048, 2048], [6000, 4096], ['2048', 2048]]) {
      const request = explicit === undefined ? { contents } : { contents, generationConfig: { maxOutputTokens: explicit } };
      const original = structuredClone(request);
      const { captured, result } = await send(connection, request);
      assert.equal(captured.request.generationConfig?.maxOutputTokens, expected);
      assert.deepEqual(request, original, 'host envelope is not mutated');
      assert.equal(result.effectiveOutputLimit, expected);
      assert.equal(result.providerOutputLimit, 4096);
      if (explicit === undefined) assert.equal(result.hostOutputLimit, undefined);
      else assert.equal(result.hostOutputLimit, Number(explicit));
      const payload = payloadFor(protocol, connection, captured);
      assert.equal(wireLimit(protocol, payload), expected);
      if (protocol === 'anthropic') {
        assert.equal(payload.thinking.budget_tokens, Math.min(24576, expected - 1024));
      }
      if (protocol === 'gemini') {
        assert.equal(payload.generationConfig.thinkingConfig.thinkingBudget, expected - 1024);
        assert.equal(payload.generationConfig.thinkingConfig.includeThoughts, true);
      }
      if (protocol === 'chat') {
        assert.equal('thinking' in payload, false);
        assert.equal('reasoning' in payload, false);
      }
      if (protocol === 'responses') {
        assert.equal(payload.reasoning?.effort, 'high');
        assert.equal('thinkingBudget' in payload, false);
      }
    }
  });

  test(`${protocol} execution slots keep the ordinary shared budget ceiling`, async () => {
    const connection = connectionFor(protocol);
    const base = variantsFor(connection).find(variant => variant.effort === 'high');
    const execId = ORCHESTRATOR_EXEC_PREFIX + base.id.slice(MODEL_PREFIX.length);
    const contents = [{ role: 'user', parts: [{ text: 'hello' }] }];
    const { captured } = await send(connection, { contents }, { model: execId });
    assert.equal(captured.request.generationConfig.maxOutputTokens, 4096);
    const explicit = await send(connection, { contents, generationConfig: { maxOutputTokens: 6000 } }, { model: execId });
    assert.equal(explicit.captured.request.generationConfig.maxOutputTokens, 4096);
  });

  test(`${protocol} checkpoint and subscription requests are not newly filled`, async () => {
    const connection = connectionFor(protocol);
    const contents = [{ role: 'user', parts: [{ text: 'hello' }] }];
    const checkpoint = await send(connection, { contents }, { requestType: 'checkpoint' });
    assert.equal(checkpoint.captured.request.generationConfig, undefined);
    const explicit = await send(connection, { contents, generationConfig: { maxOutputTokens: 6000 } }, { requestType: 'checkpoint' });
    assert.equal(explicit.captured.request.generationConfig.maxOutputTokens, 6000);
    if (protocol !== 'anthropic') {
      const payload = payloadFor(protocol, connection, explicit.captured);
      assert.equal(wireLimit(protocol, payload), 6000);
    }

    const subscription = {
      id: 'subscription', model: 'gpt-6.3-astra', authType: 'siwc', apiKey: 'fixture',
      providerOutputTokens: 4096, contextTokens: 512000,
    };
    const silent = await send(subscription, { contents });
    assert.equal(silent.captured.request.generationConfig, undefined);
    const larger = await send(subscription, { contents, generationConfig: { maxOutputTokens: 6000 } });
    assert.equal(larger.captured.request.generationConfig.maxOutputTokens, 6000);
    assert.equal(larger.result.effectiveOutputLimit, undefined);
    const subscriptionPayload = responses.requestFor(subscription, larger.captured.request, 'high');
    assert.equal('max_output_tokens' in subscriptionPayload, false);
  });
}

test('small reported catalogue limits and small context still leave thinking room', async () => {
  const connection = { ...connectionFor('gemini'), providerOutputTokens: 1024 };
  const contents = [{ role: 'user', parts: [{ text: 'hello' }] }];
  const { captured } = await send(connection, { contents });
  assert.equal(captured.request.generationConfig.maxOutputTokens, 1024);
  const payload = gemini.requestFor(connection, captured.request, captured.effort);
  assert.equal(payload.generationConfig.thinkingConfig.thinkingBudget, 128);
  assert.equal(payload.generationConfig.thinkingConfig.includeThoughts, true);
  const tiny = gemini.requestFor(connection, {
    contents, generationConfig: { maxOutputTokens: 128 },
  }, captured.effort);
  assert.deepEqual(tiny.generationConfig.thinkingConfig, { includeThoughts: true });
  const anthropicSmall = anthropic.requestFor({ ...connectionFor('anthropic'), providerOutputTokens: 1536 },
    { contents, generationConfig: { maxOutputTokens: 1536 } }, 'high');
  assert.equal(anthropicSmall.thinking.budget_tokens, 1024);
  const anthropicConnection = { ...connectionFor('anthropic'), providerOutputTokens: 1024 };
  const anth = await send(anthropicConnection, { contents });
  const anthPayload = anthropic.requestFor(anthropicConnection, anth.captured.request, anth.captured.effort);
  assert.equal(anthPayload.max_tokens, 1024);
  assert.equal(anthPayload.thinking, undefined);
  const adaptiveConnection = { ...connectionFor('anthropic'), model: 'claude-sonnet-4-7', providerOutputTokens: 4096 };
  const adaptive = await send(adaptiveConnection, { contents, generationConfig: { maxOutputTokens: 2048 } });
  const adaptivePayload = anthropic.requestFor(adaptiveConnection, adaptive.captured.request, adaptive.captured.effort);
  assert.deepEqual(adaptivePayload.thinking, { type: 'adaptive', display: 'summarized' });
  assert.equal('budget_tokens' in adaptivePayload.thinking, false);
});

test('execution slots keep their larger context budget while ordinary slots stay capped', async () => {
  const connection = {
    id: 'context-fixture', model: 'glm-5.3', baseUrl: 'https://model.example.test/v1', apiKey: 'fixture',
    providerOutputTokens: 16000, contextTokens: 8192, orchestratorContextTokens: 64000,
  };
  const contents = [{ role: 'user', parts: [{ text: 'hello' }] }];
  const ordinary = await send(connection, { contents });
  assert.equal(ordinary.captured.request.generationConfig.maxOutputTokens, 4096);
  const base = variantsFor(connection).find(variant => variant.effort === 'high');
  const execId = ORCHESTRATOR_EXEC_PREFIX + base.id.slice(MODEL_PREFIX.length);
  const execution = await send(connection, { contents }, { model: execId });
  assert.equal(execution.captured.request.generationConfig.maxOutputTokens, 16000);
  assert.equal(provider.requestFor(connection, ordinary.captured.request, ordinary.captured.effort).max_tokens, 4096);
  assert.equal(provider.requestFor(connection, execution.captured.request, execution.captured.effort).max_tokens, 16000);
});
