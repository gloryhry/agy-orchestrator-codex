'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { discoverModels } = require('../lab/model-discovery.cjs');

async function serverFor(handler, context) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  context.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

test('discovers distinct model IDs with only the selected provider credential', async context => {
  let received;
  const baseUrl = await serverFor((request, response) => {
    received = { path: request.url, headers: request.headers };
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [
      { id: 'model-10', context_length: 131072, architecture: { input_modalities: ['text', 'image'] } },
      { id: 'model-2', supported_reasoning_efforts: ['none', 'high', 'unexpected', 'high'] },
      { id: 'model-3', input_modalities: ['text'] },
      { id: 'model-10' }, { id: '' },
    ] }));
  }, context);
  const models = await discoverModels({ baseUrl, apiKey: 'provider-test-key' });
  assert.deepEqual(models, [
    { id: 'model-2', reasoningEfforts: ['none', 'high'] },
    { id: 'model-3', supportsImages: false },
    { id: 'model-10', contextTokens: 131072, providerContextTokens: 131072, supportsImages: true },
  ]);
  assert.equal(received.path, '/v1/models');
  assert.equal(received.headers.authorization, 'Bearer provider-test-key');
  assert.equal(received.headers['x-goog-api-key'], undefined);
});

test('keeps a provider-reported maximum separate from its ordinary window', async context => {
  const baseUrl = await serverFor((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [
      { id: 'defaults', context_window: 500000, max_context_window: 872000 },
      { id: 'local', context_length: 2048, max_context_length: 4096 },
      { id: 'maximum-only', max_context_window: 131072 },
      { id: 'unreported', context_window: '500000', max_context_window: -1 },
    ] }));
  }, context);
  assert.deepEqual(await discoverModels({ baseUrl }), [
    { id: 'defaults', contextTokens: 500000, providerContextTokens: 872000 },
    { id: 'local', contextTokens: 2048, providerContextTokens: 4096 },
    { id: 'maximum-only', providerContextTokens: 131072 },
    { id: 'unreported' },
  ]);
});

test('reports provider errors and rejects unsupported model-list responses', async context => {
  let calls = 0;
  const baseUrl = await serverFor((request, response) => {
    if (++calls === 1) {
      response.writeHead(401);
      response.end();
    } else {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ models: ['unrecognised'] }));
    }
  }, context);
  await assert.rejects(discoverModels({ baseUrl }), /HTTP 401/);
  await assert.rejects(discoverModels({ baseUrl }), /模型列表格式不受支持/);
});

test('discovers reasoning efforts from Codex and proxy metadata fields', async context => {
  const baseUrl = await serverFor((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [
      {
        id: 'gpt-6.3-astra',
        supported_reasoning_levels: [
          { effort: 'low', description: 'Fast' },
          { effort: 'High' },
          { effort: 'auto' },
        ],
      },
      {
        id: 'proxy-thinking',
        thinking: { levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      },
      {
        id: 'fallback-levels',
        supported_reasoning_efforts: [],
        supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }],
      },
    ] }));
  }, context);
  assert.deepEqual(await discoverModels({ baseUrl }), [
    { id: 'fallback-levels', reasoningEfforts: ['medium', 'high'] },
    { id: 'gpt-6.3-astra', reasoningEfforts: ['low', 'high'] },
    { id: 'proxy-thinking', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ]);
});

test('discovers Anthropic and Gemini models with protocol headers, pagination, and filtering', async context => {
  const anthropicRequests = [];
  const anthropicUrl = await serverFor((request, response) => {
    anthropicRequests.push({ url: request.url, headers: request.headers });
    response.setHeader('content-type', 'application/json');
    if (!request.url.includes('after_id=')) {
      response.end(JSON.stringify({
        data: [{
          id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5', max_input_tokens: 200000,
          capabilities: { image_input: { supported: true } },
        }],
        has_more: true, last_id: 'claude-sonnet-4-5',
      }));
    } else {
      response.end(JSON.stringify({
        data: [{ id: 'claude-opus-4-7', display_name: 'Claude Opus 4.7', max_input_tokens: 1000000 }],
        has_more: false,
      }));
    }
  }, context);
  const anthropicModels = await discoverModels({ baseUrl: anthropicUrl, apiKey: 'sk-ant-key', wireApi: 'anthropic' });
  assert.equal(anthropicRequests[0].url, '/v1/models?limit=1000');
  assert.equal(anthropicRequests[1].url, '/v1/models?limit=1000&after_id=claude-sonnet-4-5');
  assert.equal(anthropicRequests[0].headers['x-api-key'], 'sk-ant-key');
  assert.equal(anthropicRequests[0].headers['anthropic-version'], '2023-06-01');
  assert.equal(anthropicRequests[0].headers.authorization, undefined);
  assert.deepEqual(anthropicModels, [
    { id: 'claude-opus-4-7', displayName: 'Claude Opus 4.7', contextTokens: 1000000, providerContextTokens: 1000000 },
    { id: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5', contextTokens: 200000, providerContextTokens: 200000, supportsImages: true },
  ]);

  const geminiRequests = [];
  const geminiUrl = await serverFor((request, response) => {
    geminiRequests.push({ url: request.url, headers: request.headers });
    response.setHeader('content-type', 'application/json');
    if (!request.url.includes('pageToken=page2')) {
      response.end(JSON.stringify({
        models: [
          { name: 'models/gemini-3-flash', displayName: 'Gemini 3 Flash', inputTokenLimit: 1048576, supportedGenerationMethods: ['generateContent', 'countTokens'] },
          { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
        ],
        nextPageToken: 'page2',
      }));
    } else {
      response.end(JSON.stringify({
        models: [
          { name: 'models/gemini-4-neon', displayName: 'Gemini 4 Neon', inputTokenLimit: 1048576, supportedGenerationMethods: ['streamGenerateContent'] },
        ],
      }));
    }
  }, context);
  const geminiModels = await discoverModels({
    baseUrl: geminiUrl.replace(/\/v1$/, ''), apiKey: 'AIza-key', wireApi: 'gemini',
  });
  assert.equal(geminiRequests[0].url, '/v1beta/models?pageSize=1000');
  assert.equal(geminiRequests[1].url, '/v1beta/models?pageSize=1000&pageToken=page2');
  assert.equal(geminiRequests[0].headers['x-goog-api-key'], 'AIza-key');
  assert.equal(geminiRequests[0].headers.authorization, undefined);
  assert.deepEqual(geminiModels, [
    { id: 'gemini-3-flash', displayName: 'Gemini 3 Flash', contextTokens: 1048576, providerContextTokens: 1048576 },
    { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', contextTokens: 1048576, providerContextTokens: 1048576 },
  ]);
});

test('discovers provider-reported output token limits across OpenAI, Anthropic, and Gemini', async context => {
  const openAiUrl = await serverFor((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [
      { id: 'direct', max_output_tokens: 65536 },
      { id: 'completion', max_completion_tokens: 128000 },
      { id: 'openrouter', top_provider: { max_completion_tokens: 64000 } },
      { id: 'invalid-low', max_output_tokens: 256 },
      { id: 'invalid-high', max_output_tokens: 5000000 },
      { id: 'invalid-type', max_output_tokens: '65536' },
    ] }));
  }, context);
  assert.deepEqual(await discoverModels({ baseUrl: openAiUrl }), [
    { id: 'completion', providerOutputTokens: 128000 },
    { id: 'direct', providerOutputTokens: 65536 },
    { id: 'invalid-high' },
    { id: 'invalid-low' },
    { id: 'invalid-type' },
    { id: 'openrouter', providerOutputTokens: 64000 },
  ]);

  const anthropicUrl = await serverFor((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [
      { id: 'claude-opus-4-6', max_tokens: 128000, max_input_tokens: 1000000 },
      { id: 'claude-3-5-sonnet', max_output_tokens: 8192 },
    ], has_more: false }));
  }, context);
  assert.deepEqual(await discoverModels({ baseUrl: anthropicUrl, wireApi: 'anthropic' }), [
    { id: 'claude-3-5-sonnet', providerOutputTokens: 8192 },
    { id: 'claude-opus-4-6', contextTokens: 1000000, providerContextTokens: 1000000, providerOutputTokens: 128000 },
  ]);

  const geminiUrl = await serverFor((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ models: [
      { name: 'models/gemini-3-flash', inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ['streamGenerateContent'] },
      { name: 'models/gemini-old', inputTokenLimit: 128000, outputTokenLimit: 100, supportedGenerationMethods: ['generateContent'] },
    ] }));
  }, context);
  assert.deepEqual(await discoverModels({
    baseUrl: geminiUrl.replace(/\/v1$/, ''), wireApi: 'gemini',
  }), [
    { id: 'gemini-3-flash', contextTokens: 1048576, providerContextTokens: 1048576, providerOutputTokens: 65536 },
    { id: 'gemini-old', contextTokens: 128000, providerContextTokens: 128000 },
  ]);
});
