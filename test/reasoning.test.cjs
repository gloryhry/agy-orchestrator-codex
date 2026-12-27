'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { effortsFor, usesResponses, usesAnthropic, usesGemini, wireApiChoosable, needsGeminiThoughtSignature } = require('../lab/reasoning.cjs');

const efforts = model => effortsFor({ model });

test('recognises the reasoning levels of each vendor by model name', () => {
  assert.deepEqual(efforts('gpt-5.4'), ['none', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(efforts('gpt-5.4-mini'), ['none', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(efforts('gpt-5.4-pro'), ['medium', 'high', 'xhigh']);
  assert.deepEqual(efforts('gpt-5.2-codex'), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(efforts('gpt-5.3-codex'), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(efforts('gpt-5.1'), ['none', 'low', 'medium', 'high']);
  assert.deepEqual(efforts('gpt-5.1-codex'), ['low', 'medium', 'high']);
  assert.deepEqual(efforts('gpt-5.1-codex-max'), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(efforts('gpt-6.2'), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(efforts('o1'), ['low', 'medium', 'high']);
  assert.deepEqual(efforts('o3-pro'), ['low', 'medium', 'high']);
  assert.deepEqual(efforts('codex-mini-latest'), ['low', 'medium', 'high']);
  assert.deepEqual(efforts('glm-5'), ['none', 'high', 'max']);
  assert.deepEqual(efforts('glm-5.1'), ['none', 'high', 'max']);
  assert.deepEqual(efforts('glm-5.2'), ['none', 'high', 'max']);
  assert.deepEqual(efforts('glm-5.3'), ['low', 'high', 'max']);
  assert.deepEqual(efforts('glm-5.4'), ['low', 'high', 'max']);
  assert.deepEqual(efforts('zai/GLM-5.4'), ['low', 'high', 'max']);
  assert.deepEqual(efforts('zai/GLM-5.3-Flash'), ['low', 'high', 'max']);
  assert.deepEqual(efforts('deepseek-v4.1-flash'), ['none', 'low', 'high', 'max']);
  assert.deepEqual(efforts('deepseek/deepseek-v4.1-flash:free'), ['none', 'low', 'high', 'max']);
  assert.deepEqual(efforts('deepseek-flash'), ['none', 'low', 'high', 'max']);
  assert.deepEqual(efforts('deepseek-v4-pro'), ['none', 'low', 'high', 'max']);
  assert.deepEqual(efforts('kimi-k3.1-pro'), ['low', 'high', 'max']);
  assert.deepEqual(efforts('qwen4'), ['none', 'low', 'high', 'xhigh']);
  assert.deepEqual(efforts('qwen4-max'), ['none', 'low', 'high', 'xhigh']);
  assert.deepEqual(efforts('qwen3.5-plus'), ['none', 'low', 'medium', 'xhigh']);
  assert.deepEqual(efforts('qwen3.8'), ['none', 'low', 'medium', 'xhigh']);
  assert.deepEqual(efforts('doubao-seed-2.0-pro'), ['minimal', 'low', 'medium', 'high']);
  assert.deepEqual(efforts('doubao-seed-2.1-pro'), ['minimal', 'low', 'medium', 'high']);
  assert.deepEqual(efforts('doubao-seed-2-1-pro-260915'), ['minimal', 'low', 'medium', 'high']);
  assert.deepEqual(efforts('minimax-m3'), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(efforts('minimax-m3.1'), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(efforts('MiniMax/MiniMax-M3.1-Flash'), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(efforts('grok-3-mini'), ['low', 'high']);
  assert.deepEqual(efforts('grok-4.3'), ['none', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(efforts('grok-4.5'), ['low', 'medium', 'high']);
  assert.deepEqual(efforts('grok-4.7'), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(efforts('hy4'), ['none', 'high']);
  assert.deepEqual(efforts('hy4-flash'), ['none', 'high']);
  assert.deepEqual(efforts('hunyuan-hy4-preview'), ['none', 'high']);
  assert.deepEqual(efforts('gemini-4.1-neon'), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(efforts('gemini-4-argon'), ['low', 'medium', 'high']);
  assert.deepEqual(efforts('gemini-2.5-flash-lite'), ['none', 'low', 'medium', 'high']);
  assert.deepEqual(efforts('gemini-3.1-flash-lite'), ['minimal', 'low', 'medium', 'high']);
  assert.deepEqual(efforts('gemini-helium'), ['minimal', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(efforts('google/gemini-helium-001'), ['minimal', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(efforts('gemini-4-helium'), ['minimal', 'low', 'medium', 'high', 'xhigh']);
  for (const model of [
    'gpt-6.3', 'gpt-6.3-astra', 'openai/GPT-6.3-Astra-2026-12-01', 'gpt-6.3-sol', 'gpt-6.3-codex',
    'claude-sonnet-4-6', 'claude-opus-4-7', 'claude-opus-5-5', 'anthropic/claude-opus-4.7',
    'us.anthropic.claude-sonnet-4-6-v1:0', 'claude-sonnet-4-5@20250929',
  ]) {
    const expected = model === 'claude-sonnet-4-6' || model.startsWith('us.anthropic.claude-sonnet-4-6')
      ? ['low', 'medium', 'high', 'max']
      : model.startsWith('claude-sonnet-4-5')
        ? ['low', 'medium', 'high']
        : ['low', 'medium', 'high', 'xhigh', 'max'];
    assert.deepEqual(efforts(model), expected, model);
    assert.deepEqual(effortsFor({ model, wireApi: 'anthropic' }), expected, `${model} anthropic`);
  }
  assert.deepEqual(effortsFor({ model: 'claude-opus-4-7', wireApi: 'chat' }), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(effortsFor({ model: 'claude-sonnet-4-6', wireApi: 'chat' }), ['low', 'medium', 'high', 'max']);
  assert.deepEqual(effortsFor({ model: 'claude-sonnet-4-5', wireApi: 'chat' }), ['low', 'medium', 'high']);
  assert.deepEqual(efforts('gpt-6.3-astra(high)'), []);
  for (const model of [
    'glm-4.7', 'kimi-k2.6', 'claude-3-5-sonnet', 'gpt-4o', 'gpt-5-chat-latest', 'o1-mini', 'deepseek-chat', 'my-local-model',
  ]) {
    assert.deepEqual(efforts(model), [], model);
  }
});

test('prefers the user\'s levels, then the reported ones, then the model name', () => {
  assert.deepEqual(effortsFor({ model: 'glm-5.3', reasoningEfforts: ['high'] }), ['high']);
  assert.deepEqual(effortsFor({ model: 'glm-5.3', reasoningEfforts: ['high'], effortOverride: ['low'] }), ['low']);
  assert.deepEqual(effortsFor({ model: 'glm-5.3', effortOverride: [] }), []);
  assert.deepEqual(effortsFor({ model: 'my-local-model', effortOverride: ['low', 'high'] }), ['low', 'high']);
});

test('uses Responses for official OpenAI models and for providers the user switched', () => {
  const request = { tools: [{}] };
  const glm = { model: 'glm-5.3', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' };
  assert.equal(usesResponses({ model: 'gpt-5.4', baseUrl: 'https://api.openai.com/v1' }, request, 'high'), true);
  assert.equal(usesResponses({ model: 'gpt-6.3-astra', baseUrl: 'https://api.openai.com/v1' }, request, 'high'), true);
  assert.equal(usesResponses({ model: 'gpt-5.4', baseUrl: 'https://api.openai.com/v1', wireApi: 'responses' }, {}, undefined), false);
  assert.equal(usesResponses(glm, request, 'high'), false);
  assert.equal(usesResponses({ ...glm, wireApi: 'responses' }, {}, undefined), true);
  assert.equal(wireApiChoosable(glm), true);
  assert.equal(wireApiChoosable({ model: 'gpt-5.4', baseUrl: 'https://api.openai.com/v1' }), false);
  assert.equal(wireApiChoosable({ model: 'gpt-5.4', baseUrl: 'https://chatgpt.com/backend-api/codex', authType: 'siwc' }), false);
  assert.equal(usesAnthropic({ ...glm, wireApi: 'anthropic' }), true);
  assert.equal(usesAnthropic({ ...glm, wireApi: 'anthropic', baseUrl: 'https://api.openai.com/v1' }), false);
  assert.equal(usesGemini({ ...glm, wireApi: 'gemini' }), true);
  assert.equal(usesGemini({ ...glm, wireApi: 'gemini', authType: 'siwc' }), false);
  assert.deepEqual(effortsFor({ model: 'claude-sonnet-4-5', wireApi: 'anthropic' }), ['low', 'medium', 'high']);
  assert.deepEqual(effortsFor({ model: 'claude-opus-4-5', wireApi: 'anthropic' }), ['low', 'medium', 'high']);
  assert.deepEqual(effortsFor({ model: 'claude-sonnet-4-6', wireApi: 'anthropic' }), ['low', 'medium', 'high', 'max']);
  assert.deepEqual(effortsFor({ model: 'claude-opus-4-7', wireApi: 'anthropic' }), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(effortsFor({ model: 'claude-sonnet-5-5', wireApi: 'anthropic' }), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(effortsFor({ model: 'gemini-3.1-pro', wireApi: 'gemini' }), ['low', 'medium', 'high']);
});

test('requires Gemini thought signatures for minor versions but not Gemini 2.5', () => {
  for (const model of ['gemini-3-flash', 'gemini-3.1-pro', 'gemini-3.0-flash', 'gemini-4.1-neon',
    'gemini-helium', 'models/gemini-helium', 'gemini-4-helium',
    'models/gemini-3.1-pro', 'vendor/gemini-3.0-pro-latest', 'GEMINI-10-pro']) {
    assert.equal(needsGeminiThoughtSignature(model), true, model);
  }
  for (const model of ['gemini-2.5-pro', 'models/gemini-2.5-flash', 'gemini-2.9-pro', 'gemini-3x-pro']) {
    assert.equal(needsGeminiThoughtSignature(model), false, model);
  }
});
