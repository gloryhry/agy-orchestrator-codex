'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { effortsFor, usesResponses, wireApiChoosable } = require('../lab/reasoning.cjs');

const efforts = model => effortsFor({ model });

test('recognises the reasoning levels of each vendor by model name', () => {
  assert.deepEqual(efforts('gpt-5.4'), ['none', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(efforts('glm-5.3'), ['low', 'high', 'max']);
  assert.deepEqual(efforts('zai/GLM-5.4'), ['low', 'high', 'max']);
  assert.deepEqual(efforts('zai/GLM-5.3-Flash'), ['low', 'high', 'max']);
  assert.deepEqual(efforts('glm-5.2'), ['none', 'high', 'max']);
  assert.deepEqual(efforts('deepseek-v4-pro'), ['none', 'low', 'high', 'max']);
  assert.deepEqual(efforts('kimi-k3.1-pro'), ['low', 'high', 'max']);
  assert.deepEqual(efforts('qwen4-max'), ['none', 'low', 'high', 'xhigh']);
  assert.deepEqual(efforts('doubao-seed-2-1-pro-260915'), ['minimal', 'low', 'medium', 'high']);
  assert.deepEqual(efforts('MiniMax/MiniMax-M3.1-Flash'), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(efforts('grok-4.7'), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(efforts('gemini-4-argon'), ['low', 'medium', 'high']);
  for (const model of ['gpt-6.3', 'gpt-6.3-astra', 'openai/GPT-6.3-Astra-2026-12-01', 'gpt-6.3-sol', 'gpt-6.3-codex']) {
    assert.deepEqual(efforts(model), ['low', 'medium', 'high', 'xhigh', 'max'], model);
  }
  assert.deepEqual(efforts('gpt-6.3-astra(high)'), []);
  for (const model of ['glm-5.1', 'glm-4.7', 'kimi-k2.6', 'claude-opus-5-5', 'my-local-model']) {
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
});
