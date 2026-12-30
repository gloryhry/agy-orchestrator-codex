'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { startCloudProxy } = require('../lab/cloud-proxy.cjs');
const { generate } = require('../lab/provider.cjs');
const {
  MODEL_PREFIX, OPENAI_ICON_DETAILS, ORCHESTRATOR_EXEC_PREFIX, SlotTable, SUPPORTED_MIME_TYPES, injectCatalogue, resolveVariant, variantsFor,
} = require('../lab/native-models.cjs');
const { PROVIDER_ICONS, iconDetailsFor } = require('../lab/native-model-icons.cjs');
const { PLACEHOLDER_SIGNATURE, SignatureStore } = require('../lab/native-signatures.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { requestFor } = require('../lab/responses.cjs');
const { formatErrorReport } = require('../lab/error-report.cjs');
const { normalizeBaseUrl } = require('../lab/provider-wire.cjs');

const CONNECTION_ID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const GROUP = 'agy-ext-0f1e2d3c4b5a';

function officialCatalogue() {
  return {
    models: { 'gemini-4-neon-low': { displayName: 'Gemini 4 Neon (Low)', model: 'MODEL_PLACEHOLDER_M1200' } },
    groupedModels: { 'gemini-4-neon': { displayName: 'Gemini 4 Neon' } },
    agentModelSorts: [{ displayName: 'Recommended', groups: [{ modelIds: ['gemini-4-neon-low'] }] }],
    defaultAgentModelId: 'gemini-4-neon-low',
  };
}

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

function temporaryDirectory(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-route-test-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('adds each reasoning effort as a grouped model on an unused placeholder', context => {
  const file = path.join(temporaryDirectory(context), 'slots.json');
  const connection = { id: CONNECTION_ID, model: 'o3', baseUrl: 'https://api.example.test/v1' };
  const { catalogue } = injectCatalogue(officialCatalogue(), [connection], new SlotTable(file));
  const ids = ['low', 'medium', 'high'].map(effort => `${GROUP}-${effort}`);
  assert.deepEqual(ids.map(id => catalogue.models[id].model),
    ['MODEL_PLACEHOLDER_M1201', 'MODEL_PLACEHOLDER_M1202', 'MODEL_PLACEHOLDER_M1203']);
  assert.equal(catalogue.models[ids[1]].displayName, 'o3 · api.example.test (Medium)');
  assert.deepEqual(catalogue.groupedModels[GROUP].supportedThinkingLevels.map(level => level.thinkingSuffix),
    ['low', 'medium', 'high']);
  assert.deepEqual(catalogue.agentModelSorts[0].groups, [{ modelIds: ['gemini-4-neon-low', ...ids] }]);
  assert.equal(catalogue.models['gemini-4-neon-low'].model, 'MODEL_PLACEHOLDER_M1200');
  assert.equal(catalogue.defaultAgentModelId, 'gemini-4-neon-low');

  // Bindings survive a restart, and only a number the official catalogue now uses moves.
  const later = officialCatalogue();
  later.models['gemini-new'] = { model: 'MODEL_PLACEHOLDER_M1202' };
  const again = injectCatalogue(later, [connection], new SlotTable(file)).catalogue;
  assert.equal(again.models[ids[0]].model, 'MODEL_PLACEHOLDER_M1201');
  assert.equal(again.models[ids[1]].model, 'MODEL_PLACEHOLDER_M1204');
  assert.equal(again.models[ids[2]].model, 'MODEL_PLACEHOLDER_M1203');
  // The host compacts at maxTokens - max(maxOutputTokens, 40000): that is the connection's size.
  assert.equal(again.models[ids[0]].maxTokens, 512000 + 100000);
  assert.equal(again.models[ids[0]].maxOutputTokens, 100000);
  for (const [modelName, expectedOutput] of [
    ['deepseek-v4.1-flash', 65536], ['deepseek/deepseek-v4', 65536],
    ['openai/gpt-6.2-sol', 128000], ['gemini-4-neon', 65536],
    ['google/gemini-helium', 65536], ['o3', 100000],
    ['claude-3-opus', 4096], ['claude-3-5-sonnet', 8192], ['claude-opus-4-1', 32000],
    ['claude-sonnet-4-5', 64000], ['claude-opus-4-6', 128000], ['claude-sonnet-4-7', 128000],
    ['zai/glm-5.3', 65536], ['moonshotai/kimi-k3', 65536], ['qwen4-max', 65536],
    ['minimax-m3.1-flash', 65536], ['grok-4.6', 65536], ['doubao-seed-2-1', 65536],
    ['custom-model', 32768],
  ]) {
    const row = { ...connection, id: 'b'.repeat(36), model: modelName };
    const built = injectCatalogue(officialCatalogue(), [row], new SlotTable(file)).catalogue;
    const entry = built.models[variantsFor(row)[0].id];
    assert.equal(entry.maxOutputTokens, expectedOutput, modelName);
    assert.equal(entry.maxTokens - Math.max(entry.maxOutputTokens, 40000), 512000, modelName);
  }
  const reportedOutputRow = { ...connection, id: 'd'.repeat(36), model: 'custom-model', providerOutputTokens: 96000 };
  const reportedBuilt = injectCatalogue(officialCatalogue(), [reportedOutputRow], new SlotTable(file)).catalogue;
  assert.equal(reportedBuilt.models[variantsFor(reportedOutputRow)[0].id].maxOutputTokens, 96000);

  const small = injectCatalogue(officialCatalogue(), [{ ...connection, contextTokens: 32000 }], new SlotTable(file)).catalogue;
  assert.equal(small.models[ids[0]].maxTokens, 32000 + 40000);
  assert.equal(small.models[ids[0]].maxOutputTokens, 16000);

  const gpt = { ...connection, model: 'gpt-6.2-sol' };
  const gptIds = variantsFor(gpt).map(variant => variant.id);
  const gptCatalogue = injectCatalogue(officialCatalogue(), [gpt], new SlotTable(file)).catalogue;
  assert.equal(gptCatalogue.models[gptIds[0]].maxOutputTokens, 128000);
  assert.equal(gptCatalogue.models[gptIds[0]].maxTokens, 512000 + 128000);
  // GPT / OpenAI models carry light + dark inline SVG iconDetails for the 2.38+ model picker.
  const gptIcon = gptCatalogue.models[gptIds[0]].iconDetails;
  assert.ok(gptIcon && /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/.test(gptIcon.uri));
  assert.ok(/^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/.test(gptIcon.darkUri));
  assert.notEqual(gptIcon.uri, gptIcon.darkUri);
  const gptSvg = Buffer.from(gptIcon.uri.split(',')[1], 'base64').toString('utf8');
  assert.match(gptSvg, /<svg[^>]+viewBox="0 0 24 24"/);
  assert.match(gptSvg, /M22\.2819 9\.8211/);
  // o3 also matches OpenAI reasoning models; DeepSeek models receive the authentic DeepSeek icon.
  assert.deepEqual(catalogue.models[ids[0]].iconDetails, gptIcon);
  const deepseek = { ...connection, id: 'c'.repeat(36), model: 'deepseek-r1', baseUrl: 'https://api.deepseek.com/v1' };
  const deepseekCatalogue = injectCatalogue(officialCatalogue(), [deepseek], new SlotTable(file)).catalogue;
  assert.deepEqual(deepseekCatalogue.models[variantsFor(deepseek)[0].id].iconDetails, PROVIDER_ICONS.deepseek);
  // Unrecognized custom models still carry no iconDetails.
  const custom = { ...connection, id: 'e'.repeat(36), model: 'my-local-model', baseUrl: 'https://api.example.test/v1' };
  const customCatalogue = injectCatalogue(officialCatalogue(), [custom], new SlotTable(file)).catalogue;
  assert.equal(customCatalogue.models[variantsFor(custom)[0].id].iconDetails, undefined);
  // ChatGPT subscription connections always carry the OpenAI icon regardless of custom model name.
  const siwcConn = { id: 'd'.repeat(36), model: 'codex-custom', authType: 'siwc' };
  const siwcCatalogue = injectCatalogue(officialCatalogue(), [siwcConn], new SlotTable(file)).catalogue;
  assert.deepEqual(siwcCatalogue.models[variantsFor(siwcConn)[0].id].iconDetails, gptIcon);
});

test('maps common AI providers to authentic light/dark model picker icons', () => {
  const adaptiveProviders = new Set(['openai', 'grok', 'zai', 'qwen', 'kimi']);
  assert.deepEqual(Object.keys(PROVIDER_ICONS).sort(), [
    'claude', 'cohere', 'deepseek', 'doubao', 'gemini', 'grok', 'hunyuan', 'kimi',
    'meta', 'minimax', 'mistral', 'openai', 'perplexity', 'qwen', 'stepfun', 'zai',
  ]);
  assert.equal(OPENAI_ICON_DETAILS, PROVIDER_ICONS.openai);
  for (const [provider, icon] of Object.entries(PROVIDER_ICONS)) {
    for (const key of ['uri', 'darkUri']) {
      assert.match(icon[key], /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/, `${provider}.${key}`);
      const svg = Buffer.from(icon[key].split(',')[1], 'base64').toString('utf8');
      assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 24 24">/, `${provider}.${key} root`);
      assert.doesNotMatch(svg, /currentColor|<image/i, `${provider}.${key} must not rely on currentColor or embedded raster images`);
    }
    if (adaptiveProviders.has(provider)) assert.notEqual(icon.uri, icon.darkUri, `${provider} must adapt to light/dark`);
    else assert.equal(icon.uri, icon.darkUri, `${provider} brand mark keeps consistent brand colors`);
  }
  // Representative model names and aggregator prefixes map to exact provider icons.
  const cases = [
    ['gpt-6.2-sol', PROVIDER_ICONS.openai],
    ['anthropic/claude-opus-4-6', PROVIDER_ICONS.claude],
    ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', PROVIDER_ICONS.claude],
    ['google/gemini-3.1-pro', PROVIDER_ICONS.gemini],
    ['gemini-helium', PROVIDER_ICONS.gemini],
    ['deepseek/deepseek-v4.1-flash-1214', PROVIDER_ICONS.deepseek],
    ['x-ai/grok-4.6', PROVIDER_ICONS.grok],
    ['Qwen/Qwen4-Max', PROVIDER_ICONS.qwen],
    ['z-ai/glm-5.3', PROVIDER_ICONS.zai],
    ['moonshotai/kimi-k3', PROVIDER_ICONS.kimi],
    ['MiniMax-M3.1-Flash', PROVIDER_ICONS.minimax],
    ['doubao-seed-2-1', PROVIDER_ICONS.doubao],
    ['meta-llama/llama-4-maverick', PROVIDER_ICONS.meta],
    ['muse-ember-1.1', PROVIDER_ICONS.meta],
    ['muse-spark-1.3', PROVIDER_ICONS.meta],
    ['muse-wonder-1.0', PROVIDER_ICONS.meta],
    ['muse-glimmer', PROVIDER_ICONS.meta],
    ['meta/muse-ember-1.1', PROVIDER_ICONS.meta],
    ['mistralai/codestral-latest', PROVIDER_ICONS.mistral],
    ['cohere/command-a', PROVIDER_ICONS.cohere],
    ['perplexity/sonar-pro', PROVIDER_ICONS.perplexity],
    ['step-3', PROVIDER_ICONS.stepfun],
    ['step-r1-v-mini', PROVIDER_ICONS.stepfun],
    ['tencent/hunyuan-turbos', PROVIDER_ICONS.hunyuan],
    ['hy4-flash', PROVIDER_ICONS.hunyuan],
    ['hy4', PROVIDER_ICONS.hunyuan],
    ['hy3', PROVIDER_ICONS.hunyuan],
    ['hy-2.0-think', PROVIDER_ICONS.hunyuan],
    ['hy-3d-3.1', PROVIDER_ICONS.hunyuan],
    ['hy-world2-scene', PROVIDER_ICONS.hunyuan],
    ['tencent/hy4-flash', PROVIDER_ICONS.hunyuan],
    ['Tencent-Hunyuan/Hy4-flash', PROVIDER_ICONS.hunyuan],
    ['hy4-flash:fp8', PROVIDER_ICONS.hunyuan],
    // Additional official model identifiers, tags/dates, fine-tune prefixes, and variants.
    ['ft:gpt-4o-mini:org::abc', PROVIDER_ICONS.openai],
    ['gpt4o', PROVIDER_ICONS.openai],
    ['o3:high', PROVIDER_ICONS.openai],
    ['claude4-opus', PROVIDER_ICONS.claude],
    ['claude-sonnet-4-5@20250929', PROVIDER_ICONS.claude],
    ['gemini2.5-pro', PROVIDER_ICONS.gemini],
    ['deepseekv4', PROVIDER_ICONS.deepseek],
    ['grok4', PROVIDER_ICONS.grok],
    ['open-mistral-nemo', PROVIDER_ICONS.mistral],
    ['mistral:latest', PROVIDER_ICONS.mistral],
    ['codellama-70b-instruct', PROVIDER_ICONS.meta],
    ['seed-2.0-pro', PROVIDER_ICONS.doubao],
    ['command-r7b-12-2024', PROVIDER_ICONS.cohere],
    ['aya-expanse-32b', PROVIDER_ICONS.cohere],
    ['qwen:14b', PROVIDER_ICONS.qwen],
  ];
  for (const [model, expected] of cases) {
    assert.equal(iconDetailsFor({ model, baseUrl: 'https://openrouter.ai/api/v1' }), expected, model);
  }
  // Leaf family rules take precedence over vendor namespaces (no cross-vendor prefix misattribution).
  const precedenceCases = [
    ['openai/claude-sonnet-4-5', PROVIDER_ICONS.claude],
    ['google/llama-4-maverick', PROVIDER_ICONS.meta],
    ['Pro/deepseek-ai/DeepSeek-R1-Distill-Qwen-32B', PROVIDER_ICONS.deepseek],
    ['accounts/fireworks/models/qwen3-235b', PROVIDER_ICONS.qwen],
    ['us.meta.llama4-maverick-17b-instruct-v1:0', PROVIDER_ICONS.meta],
    ['us.deepseek.r1-v1:0', PROVIDER_ICONS.deepseek],
    ['perplexity/r1-1776', PROVIDER_ICONS.perplexity],
    ['ZhipuAI/GLM-4.5', PROVIDER_ICONS.zai],
    ['ZhipuAI/custom-model', PROVIDER_ICONS.zai],
  ];
  for (const [model, expected] of precedenceCases) {
    assert.equal(iconDetailsFor({ model, baseUrl: 'https://openrouter.ai/api/v1' }), expected, model);
  }
  // False-positive guards: generic prefixes must not misidentify unknown models.
  for (const model of [
    'hybrid-v1', 'hydrogen', 'hyper-7b', 'hy-custom', 'command-line-bot',
    'step-helper', 'groq-custom', 'autogpt', 'museum-7b', 'my-local-model',
  ]) {
    assert.equal(iconDetailsFor({ model, baseUrl: 'https://api.example.test/v1' }), undefined, model);
  }
  // Model name takes precedence over gateway host (e.g. DeepSeek via Anthropic wire or Volcengine Ark host).
  assert.equal(iconDetailsFor({ model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com/anthropic', wireApi: 'anthropic' }), PROVIDER_ICONS.deepseek);
  assert.equal(iconDetailsFor({ model: 'deepseek-r1', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' }), PROVIDER_ICONS.deepseek);
  assert.equal(iconDetailsFor({ model: 'hy4-flash', baseUrl: 'https://api.tokenhub.tencentcloudmaas.com/v1' }), PROVIDER_ICONS.hunyuan);
  // Official single-vendor host fallback applies when the model ID is opaque.
  assert.equal(iconDetailsFor({ model: 'ep-20261218-test', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' }), PROVIDER_ICONS.doubao);
  assert.equal(iconDetailsFor({ model: 'custom-alias', baseUrl: 'https://api.anthropic.com/v1' }), PROVIDER_ICONS.claude);
  assert.equal(iconDetailsFor({ model: 'my-deploy', baseUrl: 'https://myorg.openai.azure.com/openai/deployments/my-deploy' }), PROVIDER_ICONS.openai);
  assert.equal(iconDetailsFor({ model: 'my-alias', baseUrl: 'https://api.kimi.com/coding/v1' }), PROVIDER_ICONS.kimi);
  assert.equal(iconDetailsFor({ model: 'my-alias', baseUrl: 'https://dashscope-us.aliyuncs.com/compatible-mode/v1' }), PROVIDER_ICONS.qwen);
  // Multi-vendor hubs must never guess a vendor from host alone.
  assert.equal(iconDetailsFor({ model: 'my-alias', baseUrl: 'https://api.tokenhub.tencentcloudmaas.com/v1' }), undefined);
});

test('advertises images only for opted-in external models and leaves Google models unchanged', () => {
  const official = officialCatalogue();
  const connections = [
    { id: CONNECTION_ID, model: 'o3', baseUrl: 'https://api.openai.com/v1' },
    { id: 'b'.repeat(36), model: 'compatible', baseUrl: 'https://api.example.test/v1' },
    { id: 'c'.repeat(36), model: 'compatible', baseUrl: 'https://api.example.test/v1', wireApi: 'responses', supportsImages: false },
    { id: 'd'.repeat(36), model: 'gpt-6.2-sol', authType: 'siwc', fastMode: true, supportsImages: true },
  ];
  const { catalogue, variants } = injectCatalogue(official, connections, new SlotTable());
  assert.equal(new Set([...variants.values()].map(variant => variant.connectionId)).size, connections.length);
  for (const [id, { connectionId }] of variants) {
    const { supportsImages, supportedMimeTypes } = catalogue.models[id];
    const vision = connectionId === 'd'.repeat(36);
    assert.equal(supportsImages, vision, id);
    assert.equal(supportedMimeTypes['text/plain'], true, id);
    if (vision) assert.deepEqual(supportedMimeTypes, SUPPORTED_MIME_TYPES, id);
    else assert.equal(Object.keys(supportedMimeTypes).some(mime => mime.startsWith('image/')), false, id);
    for (const excluded of ['application/pdf', 'audio/*', 'video/*', 'image/*']) {
      assert.equal(Object.hasOwn(supportedMimeTypes, excluded), false, excluded);
    }
  }
  assert.deepEqual(catalogue.models['gemini-4-neon-low'], official.models['gemini-4-neon-low']);
});

test('keeps Orchestrator-only models out of the group the conversation picker shows', context => {
  const file = path.join(temporaryDirectory(context), 'slots.json');
  const listed = { id: CONNECTION_ID, model: 'plain', baseUrl: 'https://api.example.test/v1' };
  const hidden = { ...listed, id: 'b'.repeat(36), model: 'worker', orchestratorOnly: true };
  const { catalogue, variants } = injectCatalogue(officialCatalogue(), [listed, hidden], new SlotTable(file));
  const [listedId] = variantsFor(listed).map(variant => variant.id);
  const [hiddenId] = variantsFor(hidden).map(variant => variant.id);
  assert.deepEqual(catalogue.agentModelSorts[0].groups, [
    { modelIds: ['gemini-4-neon-low', listedId] }, { modelIds: [hiddenId] },
  ]);
  assert.ok(catalogue.models[hiddenId]);
  assert.ok(variants.has(hiddenId));
});

test('native checkpoints keep ordinary slots, manual executor limits and hidden planner windows separate', context => {
  const file = path.join(temporaryDirectory(context), 'slots.json');
  const gpt = {
    id: CONNECTION_ID, model: 'gpt-6.2-sol', authType: 'siwc', effortOverride: ['high'], fastMode: true,
  };
  const equal = {
    id: 'b'.repeat(36), model: 'o3', baseUrl: 'https://api.example.test/v1',
    effortOverride: ['high'], contextTokens: 400000, orchestratorContextTokens: 400000,
  };
  const small = {
    id: 'c'.repeat(36), model: 'deepseek-r1', baseUrl: 'https://api.example.test/v1',
    effortOverride: ['high'], contextTokens: 128000,
  };
  // Default (CLI) does not allocate hidden execution companions.
  const withoutExec = injectCatalogue(officialCatalogue(), [gpt, equal, small], new SlotTable(file));
  assert.equal(Object.keys(withoutExec.catalogue.models).some(id => id.startsWith(ORCHESTRATOR_EXEC_PREFIX)), false);

  // The base slot also covers older catalogues without a known planner limit.
  const { catalogue, variants } = injectCatalogue(
    officialCatalogue(), [gpt, equal, small], new SlotTable(file), { includeOrchestratorExec: true },
  );
  const regularId = `${GROUP}-high`;
  const regularFastId = `${GROUP}-fast-high`;
  const execId = `${ORCHESTRATOR_EXEC_PREFIX}${GROUP.slice('agy-ext-'.length)}-high`;
  const execFastId = `${ORCHESTRATOR_EXEC_PREFIX}${GROUP.slice('agy-ext-'.length)}-fast-high`;
  const equalId = variantsFor(equal)[0].id;
  const equalExecId = `${ORCHESTRATOR_EXEC_PREFIX}${equalId.slice('agy-ext-'.length)}`;
  const smallId = variantsFor(small)[0].id;
  const smallExecId = `${ORCHESTRATOR_EXEC_PREFIX}${smallId.slice('agy-ext-'.length)}`;

  assert.equal(catalogue.models[regularId].maxTokens, 512000 + 128000);
  for (const [id, limit] of [[execId, 512000], [equalExecId, 400000], [smallExecId, 128000]]) {
    const entry = catalogue.models[id];
    const checkpoint = entry.maxTokens - Math.max(40000, entry.maxOutputTokens);
    assert.equal(checkpoint, limit);
    assert.equal(variants.get(id).contextTokens, limit);
  }
  const custom = { ...gpt, orchestratorContextTokens: 353000 };
  const overridden = injectCatalogue(officialCatalogue(), [custom], new SlotTable(file), { includeOrchestratorExec: true });
  assert.equal(overridden.catalogue.models[regularId].maxTokens, 512000 + 128000);
  assert.equal(overridden.catalogue.models[execId].maxTokens, 353000 + 128000);
  assert.equal(overridden.catalogue.models[execFastId].maxTokens, 353000 + 128000);
  assert.equal(overridden.catalogue.models[execId].model, catalogue.models[execId].model);
  assert.equal(catalogue.models[execId].displayName, catalogue.models[regularId].displayName);
  assert.notEqual(catalogue.models[execId].model, catalogue.models[regularId].model);
  assert.ok(catalogue.models[execFastId]);
  // Hidden companions stay out of groupedModels and the first picker group.
  assert.equal(Object.keys(catalogue.groupedModels).some(id => id.startsWith(ORCHESTRATOR_EXEC_PREFIX)), false);
  assert.deepEqual(catalogue.agentModelSorts[0].groups, [
    { modelIds: ['gemini-4-neon-low', regularId, regularFastId, equalId, smallId] },
    { modelIds: [execId, execFastId, equalExecId, smallExecId,
      execId + '--ctx128000', execId + '--ctx400000', execFastId + '--ctx128000', execFastId + '--ctx400000',
      smallExecId + '--ctx400000', smallExecId + '--ctx512000'] },
  ]);
  assert.ok(variants.has(execId));

  // resolveVariant maps hidden execution ids back to the same connection and effort/speed with orchestratorContextTokens.
  const resolved = resolveVariant(execFastId, [custom]);
  assert.equal(resolved.connectionId, gpt.id);
  assert.equal(resolved.effort, 'high');
  assert.equal(resolved.serviceTier, 'fast');
  assert.equal(resolved.contextTokens, 353000);
  assert.equal(resolved.orchestratorExec, true);

  // Regular visible variants always take slot priority over hidden execution companions when slots run low.
  const nearlyFull = officialCatalogue();
  for (let slot = 800; slot <= 1648; slot++) nearlyFull.models[`g-${slot}`] = { model: `MODEL_PLACEHOLDER_M${slot}` };
  const tight = injectCatalogue(
    nearlyFull, [gpt], new SlotTable(path.join(temporaryDirectory(context), 'tight.json')),
    { includeOrchestratorExec: true },
  );
  assert.ok(tight.catalogue.models[regularId]);
  assert.ok(tight.catalogue.models[regularFastId]);
  assert.equal(tight.catalogue.models[execId], undefined);
  assert.equal(tight.skipped.map(v => v.id).includes(execId), true);
});

test('never reuses a retired Lab placeholder for a new subscription speed or effort', context => {
  const file = path.join(temporaryDirectory(context), 'slots.json');
  const nextCatalogue = new SlotTable(file);
  const standard = {
    id: CONNECTION_ID, model: 'gpt-6.2-sol', authType: 'siwc', effortOverride: ['low', 'high'],
  };
  const lowId = GROUP + '-low';
  const saved = injectCatalogue(officialCatalogue(), [standard], new SlotTable(file)).catalogue.models[lowId].model;
  // The native Orchestrator remembers this numeric value, even after the Low option is hidden.
  const fast = { ...standard, fastMode: true, ultraFastMode: true, effortOverride: ['high'] };
  const hidden = injectCatalogue(officialCatalogue(), [fast], nextCatalogue).catalogue.models;
  assert.ok(hidden[GROUP + '-fast-high']);
  assert.ok(hidden[GROUP + '-ultrafast-high']);
  assert.equal(Object.values(hidden).some(model => model.model === saved), false);

  const restored = injectCatalogue(officialCatalogue(), [
    { ...fast, effortOverride: ['low', 'high'] },
  ], new SlotTable(file)).catalogue.models;
  assert.equal(restored[lowId].model, saved);
  assert.equal(restored[GROUP + '-fast-high'].model, hidden[GROUP + '-fast-high'].model);
});

test('never offers a placeholder that an earlier official catalogue reserved', context => {
  const file = path.join(temporaryDirectory(context), 'slots.json');
  const connection = { id: CONNECTION_ID, model: 'gpt-6.2-sol', authType: 'siwc', effortOverride: ['low'] };
  const lowId = GROUP + '-low';
  fs.writeFileSync(file, JSON.stringify({ [lowId]: 1200 }));
  const official = officialCatalogue();
  official.models['gemini-new'] = { model: 'MODEL_PLACEHOLDER_M1201' };
  assert.deepEqual(injectCatalogue(official, [], new SlotTable(file)).catalogue, official);
  const occupied = injectCatalogue(official, [connection], new SlotTable(file)).catalogue.models;
  assert.equal(occupied['gemini-4-neon-low'].model, 'MODEL_PLACEHOLDER_M1200');
  assert.equal(occupied[lowId].model, 'MODEL_PLACEHOLDER_M1202');

  const released = injectCatalogue({}, [
    { ...connection, fastMode: true },
  ], new SlotTable(file)).catalogue.models;
  assert.equal(released[lowId].model, 'MODEL_PLACEHOLDER_M1202');
  assert.equal(released[GROUP + '-fast-low'].model, 'MODEL_PLACEHOLDER_M1203');
});

test('keeps legacy bindings when no new placeholders remain', context => {
  const file = path.join(temporaryDirectory(context), 'slots.json');
  const retired = Array.from({ length: 850 }, (_, i) => ['agy-ext-retired' + i, 800 + i]);
  const active = 'agy-ext-still';
  const legacy = Object.fromEntries([...retired, [active, 1650]]);
  fs.writeFileSync(file, JSON.stringify(legacy));
  const table = new SlotTable(file);
  assert.deepEqual(table.assign(['agy-ext-new-high', active], [1200]), { [active]: 1650 });

  const original = officialCatalogue();
  assert.deepEqual(injectCatalogue(original, [], new SlotTable(file)).catalogue, original);
  const { officialSlots, ...bindings } = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(bindings, legacy);
  assert.deepEqual(officialSlots, [1200]);
  assert.deepEqual(new SlotTable(file).assign([retired[1][0], active], []), {
    [retired[1][0]]: 801, [active]: 1650,
  });
});

test('publishes only assigned Standard and Fast variants when placeholders run out', context => {
  const slots = new SlotTable();
  const original = officialCatalogue();
  for (let slot = 800; slot <= 1647; slot++) original.models[`official-${slot}`] = { model: `MODEL_PLACEHOLDER_M${slot}` };
  const standard = { id: 'luna', model: 'gpt-6-luna', authType: 'siwc', effortOverride: ['low', 'high'] };
  const before = injectCatalogue(original, [standard], slots).catalogue;
  const omitted = { id: 'extra', model: 'coder', baseUrl: 'https://models.example.test', effortOverride: ['high'] };
  const enabled = { ...standard, fastMode: true };
  const errors = context.mock.method(console, 'error', () => {});
  const { catalogue, variants, skipped } = injectCatalogue(original, [enabled, omitted], slots);

  const standardIds = ['agy-ext-luna-low', 'agy-ext-luna-high'];
  const ids = [...standardIds, 'agy-ext-luna-fast-low'];
  for (const id of standardIds) assert.deepEqual(catalogue.models[id], before.models[id]);
  assert.equal(catalogue.models['agy-ext-luna-fast-low'].model, 'MODEL_PLACEHOLDER_M1650');
  assert.equal(catalogue.models['agy-ext-luna-fast-high'], undefined);
  assert.equal(catalogue.models['agy-ext-extra-high'], undefined);
  assert.deepEqual(catalogue.groupedModels['agy-ext-luna'], before.groupedModels['agy-ext-luna']);
  assert.deepEqual(catalogue.groupedModels['agy-ext-luna-fast'].supportedThinkingLevels,
    [{ thinkingSuffix: 'low', thinkingDisplayName: 'Low' }]);
  assert.equal(catalogue.groupedModels['agy-ext-extra'], undefined);
  assert.deepEqual([...variants.keys()], ids);
  assert.deepEqual(skipped.map(item => [item.connectionId, item.id]), [
    ['luna', 'agy-ext-luna-fast-high'], ['extra', 'agy-ext-extra-high'],
  ]);
  assert.deepEqual(catalogue.agentModelSorts[0].groups[0].modelIds, ['gemini-4-neon-low', ...ids]);
  assert.match(errors.mock.calls[0].arguments[0], /agy-ext-luna-fast-high.*agy-ext-extra-high/);
});

test('keeps signatures scoped to the call history, connection and session', context => {
  const file = path.join(temporaryDirectory(context), 'signatures.json');
  const scope = { connectionId: 'connection', sessionId: 'session' };
  let store = new SignatureStore(file);
  const user = { role: 'user', parts: [{ text: 'Read this file twice.' }] };
  const call = (id, signature) => ({ functionCall: { id, name: 'read_file', args: { Path: 'a', offset: 0 } }, thoughtSignature: signature });
  const first = call('first', 'first-state');
  store.track(scope, [user]).conceal([first]);
  assert.equal(first.thoughtSignature, PLACEHOLDER_SIGNATURE);

  const firstHistory = { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { offset: 0, Path: 'a' } },
    thoughtSignature: 'skip/thought/signature/validator' }] };
  const result = { functionResponse: { name: 'read_file', response: { output: 'sample' } } };
  const firstTurn = [user, firstHistory, { role: 'model', parts: [result] }];
  const second = call('second', 'second-state');
  store.track(scope, structuredClone(firstTurn)).conceal([second]);
  store = new SignatureStore(file);
  const history = [...structuredClone(firstTurn), { role: 'model', parts: [{
    functionCall: { name: 'read_file', args: { Path: 'a', offset: 0 } }, thoughtSignature: PLACEHOLDER_SIGNATURE,
  }] }, { role: 'user', parts: [result] }];
  history[2].role = 'user';
  store.track(scope, history);
  assert.equal(history[1].parts[0].thoughtSignature, 'first-state');
  assert.equal(history[3].parts[0].thoughtSignature, 'second-state');
  for (const saved of fs.readdirSync(path.dirname(file))) {
    assert.doesNotMatch(fs.readFileSync(path.join(path.dirname(file), saved), 'utf8'), /Read this file twice|sample/);
  }

  for (const other of [{ ...scope, sessionId: 'other' }, { ...scope, connectionId: 'other' },
    { connectionId: scope.connectionId }]) {
    const unrelated = structuredClone(firstTurn);
    store.track(other, unrelated);
    assert.equal(unrelated[1].parts[0].thoughtSignature, undefined);
  }
});

test('does not guess between regenerated calls or unscoped legacy signatures', context => {
  const file = path.join(temporaryDirectory(context), 'signatures.json');
  fs.writeFileSync(file, JSON.stringify([['id:call', 'legacy-state']]));
  const store = new SignatureStore(file);
  const scope = { connectionId: 'connection', sessionId: 'session' };
  const user = { role: 'user', parts: [{ text: 'Read the file.' }] };
  const createCall = (id, signature) => ({ functionCall: { id, name: 'read_file', args: {} }, thoughtSignature: signature });
  store.track(scope, [user]).conceal([createCall('first', 'first-state')]);
  store.track(scope, [user]).conceal([createCall('second', 'second-state')]);
  const history = [user, { role: 'model', parts: [createCall(undefined, PLACEHOLDER_SIGNATURE)] }];
  store.track(scope, history);
  assert.equal(history[1].parts[0].thoughtSignature, undefined);
  history.push({ role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { output: 'sample' } } }] });
  const payload = requestFor({ model: 'fixture', wireApi: 'responses' }, { contents: history });
  assert.equal(payload.input.find(item => item.type === 'function_call').call_id, 'call_history_1');
  assert.equal(payload.input.find(item => item.type === 'function_call_output').call_id, 'call_history_1');

  const withId = [user, { role: 'model', parts: [createCall('first', PLACEHOLDER_SIGNATURE)] }];
  store.track(scope, withId);
  assert.equal(withId[1].parts[0].thoughtSignature, 'first-state');
  const legacy = [user, { role: 'model', parts: [createCall('call', PLACEHOLDER_SIGNATURE)] }];
  store.track({ connectionId: 'another', sessionId: 'session' }, legacy);
  assert.equal(legacy[1].parts[0].thoughtSignature, undefined);
});

async function nativeFixture(context, providerReplies, siwc = false, stability = undefined, onSiwcGeneration) {
  const google = [];
  const upstream = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    google.push({ url: request.url, body: Buffer.concat(chunks) });
    if (request.url.startsWith('/v1internal:fetchAvailableModels')) {
      response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      response.end(zlib.gzipSync(JSON.stringify(officialCatalogue())));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\r\n\r\n');
  });
  const provider = [];
  const providerServer = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    provider.push({ method: request.method, headers: request.headers, payload: JSON.parse(Buffer.concat(chunks)) });
    const reply = providerReplies[provider.length - 1] ?? { status: 500, body: 'Unexpected fixture request' };
    if (reply.status) {
      response.writeHead(reply.status, reply.headers);
      response.end(reply.body);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', ...reply.headers });
    response.end(reply.events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');
  });
  const origin = await listen(upstream);
  const providerUrl = await listen(providerServer);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-route-test-'));
  const connection = siwc ? { id: CONNECTION_ID, model: 'gpt-5.4', baseUrl: 'https://api.openai.com/v1', authType: 'siwc' }
    : { id: CONNECTION_ID, model: 'local-coder', baseUrl: providerUrl + '/v1' };
  const connections = [connection];
  const external = createNativeRoute({
    listConnections: () => connections,
    getConnection: siwc ? async (_, signal) => {
      assert.ok(signal instanceof AbortSignal);
      await new Promise(resolve => setImmediate(resolve));
      return { ...connection, apiKey: 'test-oauth-token' };
    } : () => ({ ...connection, apiKey: 'provider-key' }),
    generate: options => generate({ ...options, streamRetryDelay: 0 }),
    slotTable: new SlotTable(path.join(directory, 'slots.json')),
    signatures: new SignatureStore(path.join(directory, 'signatures.json')),
    stability,
    onSiwcGeneration,
  });
  const proxy = await startCloudProxy({ upstream: origin, inventoryFile: path.join(directory, 'inventory.json'), external });
  context.after(async () => {
    await proxy.close();
    for (const server of [upstream, providerServer]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { proxy, google, provider, providerUrl, connections };
}

function generation(proxy, envelope) {
  return fetch(proxy.url + '/v1internal:streamGenerateContent?alt=sse', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer google-token', 'x-goog-api-client': 'agy' },
    body: JSON.stringify(envelope),
  });
}

function events(text) {
  return text.split('\r\n\r\n').filter(Boolean).map(event => JSON.parse(event.slice(6)));
}

test('counts the last cumulative usage report for each upstream POST', async () => {
  const connection = { id: CONNECTION_ID, model: 'local-coder', baseUrl: 'https://provider.example.test/v1' };
  const route = createNativeRoute({
    listConnections: () => [connection],
    getConnection: () => connection,
    signatures: { track: async () => ({ conceal: async () => {} }) },
    async generate({ onPost, onUsage }) {
      onPost();
      onUsage({ promptTokenCount: 100, outputTokenCount: 4, cachedContentTokenCount: 30 }, 5);
      onUsage({ promptTokenCount: 120, outputTokenCount: 10, cachedContentTokenCount: 40 }, 7);
      onPost();
      onUsage({ promptTokenCount: 80, outputTokenCount: 6, cachedContentTokenCount: 20 }, 3);
      onUsage({ promptTokenCount: 90, outputTokenCount: 8, cachedContentTokenCount: 25 }, 4);
    },
  });
  const response = { on() {}, end() {}, writeHead() {} };
  const result = await route.handle({ model: GROUP, request: { contents: [] } }, response);
  assert.deepEqual([result.postAttempts, result.usageReports], [2, 2]);
  assert.deepEqual(result.usage, { promptTokenCount: 210, outputTokenCount: 18, cachedContentTokenCount: 65 });
  assert.deepEqual(result.cacheUsage, { promptTokens: 210, cachedTokens: 65 });
  assert.equal(result.cacheWriteTokens, 11);
});

test('reports upstream HTTP and partial-stream errors in the same Cloud Code generation', async context => {
  const { proxy } = await nativeFixture(context, [
    {
      status: 429,
      headers: { 'content-type': 'application/json', 'x-request-id': 'req-limited' },
      body: JSON.stringify({
        error: { code: 'rate_limit_exceeded', type: 'throttled', message: 'Limit reached for provider-key' },
        request: { messages: ['private-prompt'] },
      }),
    },
    { events: [
      { choices: [{ index: 0, delta: { content: 'Partial reply' } }] },
      { error: { code: 'overloaded', message: 'Service is overloaded', request_id: 'req-partial' } },
    ] },
  ]);
  const envelope = { model: GROUP, request: { contents: [{ role: 'user', parts: [{ text: 'private-prompt' }] }] } };

  const rejected = await generation(proxy, envelope);
  assert.equal(rejected.status, 400);
  const { error } = await rejected.json();
  assert.equal(error.status, 'FAILED_PRECONDITION');
  assert.match(error.message, /local-coder.*HTTP 429.*code=rate_limit_exceeded.*type=throttled.*request_id=req-limited.*Limit reached/);
  assert.doesNotMatch(error.message, /provider-key|private-prompt/);

  const interrupted = await generation(proxy, envelope);
  assert.equal(interrupted.status, 200);
  const [chunk, block, final] = (await interrupted.text()).split('\r\n\r\n');
  assert.match(chunk, /^data: .*Partial reply/);
  assert.equal(final, '');
  const failure = JSON.parse(block).error;
  assert.equal(failure.status, 'FAILED_PRECONDITION');
  assert.match(failure.message, /local-coder.*HTTP 200.*code=overloaded.*request_id=req-partial.*Service is overloaded/);
  const { statuses, recentCalls } = proxy.inventory.snapshot().find(row => row.path.startsWith('/agy-lab-external/'));
  assert.deepEqual(statuses, { 200: 1, 400: 1 });
  assert.deepEqual(recentCalls.map(call => call.failed), [true, true]);
  assert.deepEqual(recentCalls.map(call => [call.postAttempts, call.usageReports, call.promptTokens]),
    [[1, 0, undefined], [1, 0, undefined]]);
});

const streamedReply = { candidates: [{ content: { role: 'model', parts: [{ text: 'Partial reply' }] } }] };
const terminalCall = { id: 'call_terminal', name: 'read_file', args: { path: 'example.txt' } };

async function hostStreamFixture(context, geminiRest) {
  const connection = { id: CONNECTION_ID, model: 'local-coder', baseUrl: 'https://provider.example.test/v1' };
  let mode;
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, signatures: new SignatureStore(),
    async generate({ onChunk }) {
      if (mode !== 'exhausted') await onChunk(structuredClone(streamedReply));
      if (mode === 'success') return;
      if (mode === 'terminal') {
        await onChunk({ candidates: [{ finishReason: 'STOP', content: {
          role: 'model', parts: [{ functionCall: terminalCall }],
        } }] });
      }
      if (mode === 'business') throw new Error('Provider rejected the reply');
      if (mode === 'downstream') {
        // A local failure while forwarding a later chunk must not look like a provider read error.
        const part = { get functionCall() {
          throw Object.assign(new Error('Local write failed'), { code: 'ECONNRESET' });
        } };
        return onChunk({ candidates: [{ content: { parts: [part] } }] });
      }
      throw Object.assign(new Error('Provider stream interrupted'), { code: 'ECONNRESET', transientStreamFailure: true });
    },
  });
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const envelope = JSON.parse(Buffer.concat(chunks));
    await route.handle(envelope, response, { geminiRest, cacheSessionId: 'same-session' });
  });
  const url = await listen(server);
  context.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return (prompt, nextMode) => {
    mode = nextMode;
    return fetch(url, { method: 'POST', body: JSON.stringify({ model: GROUP, request: {
      sessionId: 'same-session', contents: [{ role: 'user', parts: [{ text: prompt }] }],
    } }) });
  };
}

for (const geminiRest of [false, true]) {
  test(`bounds host stream recovery by prompt and success (${geminiRest ? 'Gemini REST' : 'Cloud Code'})`, async context => {
    const send = await hostStreamFixture(context, geminiRest);
    const expectedStatus = { 400: 'FAILED_PRECONDITION', 503: 'UNAVAILABLE' };
    const expectedMessage = {
      interrupted: /Provider stream interrupted/, exhausted: /Provider stream interrupted/,
      terminal: /Provider stream interrupted/,
      business: /Provider rejected the reply/, downstream: /Local write failed/,
    };
    for (const [prompt, mode, code] of [
      ['A', 'interrupted', 503], ['A', 'interrupted', 503],
      ['B', 'interrupted', 503], ['A', 'interrupted', 400], ['B', 'interrupted', 503],
      ['A', 'success'], ['A', 'interrupted', 503], ['B', 'interrupted', 400],
      ['C', 'business', 400], ['C', 'downstream', 400], ['A', 'exhausted', 400], ['D', 'terminal', 400],
    ]) {
      const response = await send(prompt, mode);
      const label = `${prompt}: ${mode}`;
      if (mode === 'exhausted') {
        assert.equal(response.status, 400, label);
        const { error } = await response.json();
        assert.equal(error.code, 400, label);
        assert.equal(error.status, expectedStatus[400], label);
        assert.match(error.message, expectedMessage[mode], label);
        continue;
      }
      assert.equal(response.status, 200, label);
      const [chunk, ...tail] = (await response.text()).split('\r\n\r\n');
      assert.match(chunk, /^data: /, label);
      assert.deepEqual(JSON.parse(chunk.slice(6)), geminiRest ? streamedReply : { response: streamedReply }, label);
      if (mode === 'terminal') {
        const terminal = tail.shift();
        assert.match(terminal, /^data: /, label);
        const frame = JSON.parse(terminal.slice(6));
        const [candidate] = (geminiRest ? frame : frame.response).candidates;
        assert.equal(candidate.finishReason, 'STOP', label);
        assert.deepEqual(candidate.content.parts[0].functionCall, terminalCall, label);
      }
      const [errorBlock, end] = tail;
      if (mode === 'success') {
        assert.equal(errorBlock, '', label);
        assert.equal(end, undefined, label);
        continue;
      }
      assert.match(errorBlock, geminiRest ? /^data: \{/ : /^\{/, label);
      const { error } = JSON.parse(geminiRest ? errorBlock.slice(6) : errorBlock);
      assert.equal(error.code, code, label);
      assert.equal(error.status, expectedStatus[code], label);
      assert.match(error.message, expectedMessage[mode], label);
      assert.equal(end, '', label);
    }
  });
}

test('keeps the 2-minute host stream retry limit across long-running retries and active in-flight attempts', async context => {
  let now = 100_000;
  context.mock.method(performance, 'now', () => now);

  const connection = { id: CONNECTION_ID, model: 'local-coder', baseUrl: 'https://provider.example.test/v1' };
  let nextRun;
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, signatures: new SignatureStore(),
    async generate({ onChunk }) {
      const run = nextRun;
      if (run.mode === 'deferred') {
        run.started.resolve();
        await run.release.promise;
      }
      await onChunk(structuredClone(streamedReply));
      if (run.advanceMs) now += run.advanceMs;
      if (run.mode === 'success') {
        await onChunk({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'Done' }] } }] });
        return;
      }
      if (run.mode === 'business') throw new Error('Provider rejected the reply');
      throw Object.assign(new Error('Provider stream interrupted'), { code: 'ECONNRESET', transientStreamFailure: true });
    },
  });
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const envelope = JSON.parse(Buffer.concat(chunks));
    await route.handle(envelope, response, { geminiRest: false, cacheSessionId: 'same-session' });
  });
  const url = await listen(server);
  context.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));

  const send = (prompt, run) => {
    nextRun = run;
    return fetch(url, { method: 'POST', body: JSON.stringify({ model: GROUP, request: {
      sessionId: 'same-session', contents: [{ role: 'user', parts: [{ text: prompt }] }],
    } }) });
  };
  const FIFTEEN_MINUTES = 15 * 60_000;
  const assertInterrupted = async (response, expectedCode) => {
    assert.equal(response.status, 200);
    const [, block] = (await response.text()).split('\r\n\r\n');
    const { error } = JSON.parse(block);
    assert.equal(error.code, expectedCode);
    assert.equal(error.status, expectedCode === 503 ? 'UNAVAILABLE' : 'FAILED_PRECONDITION');
  };
  const assertSuccess = async response => {
    assert.equal(response.status, 200);
    const blocks = (await response.text()).split('\r\n\r\n');
    assert.deepEqual(blocks.slice(0, -1).map(block => JSON.parse(block.slice(6)).response), [
      streamedReply,
      { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'Done' }] } }] },
    ]);
    assert.equal(blocks.at(-1), '');
  };

  // Attempt 1 times out after 15 minutes -> 503.
  await assertInterrupted(await send('long', { mode: 'interrupted', advanceMs: FIFTEEN_MINUTES }), 503);

  // Attempt 2 starts within 2 minutes and stays in flight for 15 minutes while another request prunes.
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  now += 5_000;
  const attempt2 = send('long', { mode: 'deferred', advanceMs: FIFTEEN_MINUTES, started, release });
  await started.promise;
  now += 5 * 60_000;
  await assertInterrupted(await send('other', { mode: 'interrupted', advanceMs: FIFTEEN_MINUTES }), 503);
  now += 10 * 60_000;
  release.resolve();
  await assertInterrupted(await attempt2, 503);

  // Attempt 3 hits the retry cap -> 400, even after another 15-minute wait.
  now += 5_000;
  await assertInterrupted(await send('long', { mode: 'interrupted', advanceMs: FIFTEEN_MINUTES }), 400);

  // Attempt 4 still rejected inside the quiet window.
  now += 5_000;
  await assertInterrupted(await send('long', { mode: 'interrupted', advanceMs: FIFTEEN_MINUTES }), 400);

  // Attempt 5 after 2 minutes of quiet gets a fresh retry budget -> 503.
  now += 2 * 60_000 + 1;
  await assertInterrupted(await send('long', { mode: 'interrupted', advanceMs: FIFTEEN_MINUTES }), 503);

  // A long-running retry that succeeds clears the retry count.
  await assertInterrupted(await send('recover-success', { mode: 'interrupted', advanceMs: FIFTEEN_MINUTES }), 503);
  now += 5_000;
  await assertSuccess(await send('recover-success', { mode: 'success', advanceMs: FIFTEEN_MINUTES }));
  now += 5_000;
  await assertInterrupted(await send('recover-success', { mode: 'interrupted', advanceMs: FIFTEEN_MINUTES }), 503);

  // A long-running retry that fails with a non-retryable error releases its active lock and lets the expired record prune.
  await assertInterrupted(await send('recover-business', { mode: 'interrupted', advanceMs: FIFTEEN_MINUTES }), 503);
  now += 5_000;
  await assertInterrupted(await send('recover-business', { mode: 'business', advanceMs: FIFTEEN_MINUTES }), 400);
  now += 5_000;
  await assertInterrupted(await send('recover-business', { mode: 'interrupted', advanceMs: FIFTEEN_MINUTES }), 503);
});

test('preserves the ChatGPT subscription error and its upstream request ID', async context => {
  const { proxy } = await nativeFixture(context, [], true);
  mockUpstream(context, url => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    return Response.json({
      error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'Shared usage reached its limit' },
    }, { status: 429, headers: { 'x-request-id': 'req-subscription' } });
  });
  const response = await generation(proxy, {
    model: `${GROUP}-medium`,
    request: { contents: [{ role: 'user', parts: [{ text: 'Try this model' }] }] },
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error.message,
    /ChatGPT 订阅共享额度已达上限.*HTTP 429.*request_id=req-subscription.*Shared usage reached its limit/);
});

const emptySuccessEvents = {
  chat: [
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 125, completion_tokens: 18 } },
  ],
  responses: [
    { type: 'synthetic-unrecognized-event', delta: 'synthetic-private-payload' },
    { type: 'response.completed', response: {
      status: 'completed', output: [{ type: 'reasoning', encrypted_content: 'synthetic-private-reasoning' }],
      usage: { input_tokens: 125, output_tokens: 18, output_tokens_details: { reasoning_tokens: 18 } },
    } },
  ],
};

for (const [wireApi, emptyEvents] of Object.entries(emptySuccessEvents)) {
  test(`rejects a second empty ${wireApi} success without falling back to Google`, async context => {
    const emptyReply = { events: emptyEvents, headers: { 'x-request-id': 'req-empty-output' } };
    const { proxy, google, provider, connections } = await nativeFixture(context, [emptyReply, emptyReply]);
    if (wireApi === 'responses') connections[0].wireApi = wireApi;
    const response = await generation(proxy, {
      model: GROUP,
      request: { contents: [{ role: 'user', parts: [{ text: 'Try this model' }] }] },
    });

    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.equal(error.code, 400);
    assert.equal(error.status, 'FAILED_PRECONDITION');
    assert.match(error.message, /The model returned no text or tool calls/i);
    assert.match(error.message, /\bMODEL_OUTPUT_EMPTY\b/);
    if (wireApi === 'responses') {
      const report = formatErrorReport([{ conversationId: 'synthetic-conversation',
        fullError: JSON.stringify({ error }) }]);
      assert.match(report, /end=empty_output · output_shape=list;.*\btext=0;.*\breasoning=1;.*\boutput_tokens=18;reasoning_tokens=18/);
      assert.match(report, /request_id=req-empty-output/);
      assert.doesNotMatch(error.message + '\n' + report, /synthetic-private|synthetic-unrecognized/);
    } else {
      assert.doesNotMatch(error.message, /output_shape=/);
    }
    assert.deepEqual(provider.map(call => call.method), ['POST', 'POST']);
    assert.deepEqual(google, []);
    const [row] = proxy.inventory.snapshot();
    const [call] = row.recentCalls;
    assert.equal(call.failed, true);
    assert.deepEqual([call.postAttempts, call.usageReports, call.promptTokens, call.outputTokens], [2, 2, 250, 36]);
    const [firstFailure] = call.transportFailures;
    assert.equal(firstFailure.stage, 'response_stream');
    assert.equal(firstFailure.retry, 'empty_output');
  });

  test(`silently recovers an empty ${wireApi} success using the second reply`, async context => {
    const text = 'Recovered on the second attempt.';
    const successEvents = wireApi === 'chat'
      ? [{ choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] }]
      : [{ type: 'response.completed', response: {
        status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
      } }];
    const { proxy, google, provider, connections } = await nativeFixture(context, [
      { events: emptyEvents }, { events: successEvents },
    ]);
    if (wireApi === 'responses') connections[0].wireApi = wireApi;
    const response = await generation(proxy, {
      model: GROUP,
      request: { contents: [{ role: 'user', parts: [{ text: 'Try this model' }] }] },
    });

    assert.equal(response.status, 200);
    const chunks = events(await response.text()).map(event => event.response);
    assert.ok(chunks.every(chunk => !chunk.usageMetadata));
    const candidates = chunks.flatMap(chunk => chunk.candidates ?? []);
    assert.deepEqual(candidates.flatMap(candidate => candidate.content?.parts ?? []).map(part => part.text), [text]);
    assert.deepEqual(candidates.map(candidate => candidate.finishReason).filter(Boolean), ['STOP']);
    assert.deepEqual(provider.map(call => call.method), ['POST', 'POST']);
    assert.deepEqual(google, []);
  });
}

test('retains reported usage and keeps private output out of errors for failed Responses events', async context => {
  const { proxy, connections } = await nativeFixture(context, [{ events: [
    { type: 'response.failed', response: { status: 'failed', output: [{ text: 'private-output' }],
      usage: { input_tokens: 125, output_tokens: 18, output_tokens_details: { reasoning_tokens: 12 } } } },
  ] }]);
  connections[0].wireApi = 'responses';
  const response = await generation(proxy, {
    model: GROUP,
    request: { contents: [{ role: 'user', parts: [{ text: 'Try this model' }] }] },
  });
  assert.equal(response.status, 400);
  const { error } = await response.json();
  assert.match(error.message, /reported a response error.*HTTP 200/);
  assert.doesNotMatch(error.message, /private-output|"response"|output_shape=/);
  const [row] = proxy.inventory.snapshot();
  const [call] = row.recentCalls;
  assert.equal(call.failed, true);
  assert.deepEqual([call.usageReports, call.promptTokens, call.outputTokens, call.reasoningTokens], [1, 125, 18, 12]);
  assert.equal(call.cachedTokens, undefined);
  assert.equal(row.cache.hitRate, null);
  assert.equal(call.unreportedPromptTokens, 125);
  assert.doesNotMatch(JSON.stringify(row), /private-output/);
});

test('recovers pre-output Responses server_error by retry and returns 503 UNAVAILABLE after partial output', async context => {
  const recovery = await nativeFixture(context, [
    { events: [{ type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'Network connection lost.' } } }] },
    { events: [{ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Recovered' }] }] } }] },
  ]);
  recovery.connections[0].wireApi = 'responses';
  const recovered = await generation(recovery.proxy, {
    model: GROUP,
    request: { contents: [{ role: 'user', parts: [{ text: 'Try this model' }] }] },
  });
  assert.equal(recovered.status, 200);
  const chunks = events(await recovered.text()).map(event => event.response);
  assert.deepEqual(chunks.flatMap(chunk => chunk.candidates?.[0]?.content?.parts ?? []).map(part => part.text), ['Recovered']);
  assert.equal(recovery.provider.length, 2);

  const partial = await nativeFixture(context, [{
    events: [
      { type: 'response.output_text.delta', delta: 'Partial reply' },
      { type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'Network connection lost.' } } },
    ],
  }]);
  partial.connections[0].wireApi = 'responses';
  const interrupted = await generation(partial.proxy, {
    model: GROUP,
    request: { contents: [{ role: 'user', parts: [{ text: 'Try this model' }] }] },
  });
  assert.equal(interrupted.status, 200);
  const [chunk, tail] = (await interrupted.text()).split('\r\n\r\n');
  assert.match(chunk, /^data: .*Partial reply/);
  const failure = JSON.parse(tail).error;
  assert.equal(failure.code, 503);
  assert.equal(failure.status, 'UNAVAILABLE');
  assert.match(failure.message, /code=server_error.*Network connection lost/);
  assert.equal(partial.provider.length, 1);
  const [callRow] = partial.proxy.inventory.snapshot().find(row => row.path.startsWith('/agy-lab-external/')).recentCalls;
  assert.equal(callRow.hostRetryHint, true);
  assert.equal(callRow.postAttempts, 1);
});

test('rejects a cached external model locally after its effort or connection is removed', async context => {
  const { proxy, connections, google, provider } = await nativeFixture(context, []);
  connections[0].effortOverride = ['low', 'high'];
  const catalogue = await (await fetch(proxy.url + '/v1internal:fetchAvailableModels')).json();
  assert.ok(catalogue.models[GROUP + '-high']);

  const request = { contents: [{ role: 'user', parts: [{ text: 'continue' }] }] };
  connections[0].effortOverride = ['low'];
  const disabled = await generation(proxy, { model: GROUP + '-high', request });
  assert.equal(disabled.status, 400);
  assert.match((await disabled.json()).error.message, /重新选择/);
  connections.pop();
  const removed = await generation(proxy, { model: GROUP + '-low', request });
  assert.equal(removed.status, 400);
  assert.deepEqual(google.map(call => call.url), ['/v1internal:fetchAvailableModels']);
  assert.equal(provider.length, 0);
});

test('serves external models natively and keeps Google traffic unchanged', async context => {
  const { proxy, google, provider, providerUrl } = await nativeFixture(context, [
    { events: [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read_file', arguments: '{"Path":"/w/a.txt"}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }] },
    { events: [{ id: 'chatcmpl-native-2', model: 'local-coder-2026-12-01', choices: [{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102, prompt_tokens_details: { cached_tokens: 80 } } }] },
    { status: 503 },
  ]);
  const catalogue = await (await fetch(proxy.url + '/v1internal:fetchAvailableModels', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"project":"p"}' })).json();
  assert.equal(catalogue.models[GROUP].displayName, `local-coder · ${new URL(providerUrl).host}`);

  const tools = [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: { Path: { type: 'STRING' } } } }] }];
  const first = await generation(proxy, {
    project: 'p', model: GROUP, userAgent: 'antigravity', requestType: 'agent',
    request: { contents: [{ role: 'user', parts: [{ text: 'read a.txt' }] }], tools,
      sessionId: 'session-1', labels: { cascade_id: 'c' }, systemInstruction: { role: 'user', parts: [{ text: 'You are AGY.' }] } },
  });
  assert.equal(first.status, 200);
  const firstEvents = events(await first.text());
  const call = firstEvents.at(-1).response.candidates[0].content.parts[0];
  assert.deepEqual(call.functionCall, { id: 'call_a', name: 'read_file', args: { Path: '/w/a.txt' } });
  assert.equal(call.thoughtSignature, PLACEHOLDER_SIGNATURE);
  assert.equal(provider[0].headers.authorization, 'Bearer provider-key');
  assert.equal(provider[0].headers['x-goog-api-client'], undefined);
  assert.doesNotMatch(JSON.stringify(provider[0].payload), /google-token|cascade_id|"project"|session-1|prompt_cache_key/);
  assert.equal(provider[0].payload.messages[0].content, 'You are AGY.');
  assert.equal(provider[0].payload.tools[0].function.parameters.properties.Path.type, 'string');

  const second = await generation(proxy, {
    model: GROUP, request: { tools, contents: [
      { role: 'user', parts: [{ text: 'read a.txt' }] },
      { role: 'model', parts: [call] },
      { role: 'user', parts: [{ functionResponse: { id: 'call_a', name: 'read_file', response: { output: 'A' } } }] },
    ] },
  });
  const secondEvents = events(await second.text());
  const text = secondEvents.flatMap(event => event.response.candidates?.[0]?.content?.parts || [])
    .map(part => part.text || '').join('');
  assert.equal(text, 'done');
  assert.equal(secondEvents.at(-1).response.modelVersion, 'local-coder-2026-12-01');
  assert.equal(secondEvents.at(-1).response.responseId, 'chatcmpl-native-2');
  assert.deepEqual(provider[1].payload.messages.at(-1), { role: 'tool', tool_call_id: 'call_a', content: '{"output":"A"}' });

  const failed = await generation(proxy, { model: GROUP, request: { contents: [{ role: 'user', parts: [{ text: 'x' }] }] } });
  assert.equal(failed.status, 400);
  assert.match((await failed.json()).error.message, /local-coder.*HTTP 503/);

  const official = JSON.stringify({ model: 'gemini-4-neon-low', request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } });
  await (await generation(proxy, JSON.parse(official))).text();
  assert.equal(provider.length, 3);
  const generations = google.filter(row => row.url.startsWith('/v1internal:streamGenerateContent'));
  assert.equal(generations.length, 1);
  assert.equal(generations[0].body.toString(), official);
  await proxy.close();
  const rows = Object.fromEntries(proxy.inventory.snapshot().map(row => [row.path, row]));
  assert.deepEqual(rows['/agy-lab-external/v1internal:streamGenerateContent'].statuses, { 200: 2, 400: 1 });
  assert.equal(rows['/v1internal:streamGenerateContent'].modelNamesInBody[GROUP], undefined);
  const externalRow = rows['/agy-lab-external/v1internal:streamGenerateContent'];
  assert.deepEqual(externalRow.cache, { promptTokens: 100, cachedTokens: 80, hitRate: 0.8 });
  assert.equal(externalRow.recentCalls.length, 3);
  assert.equal(externalRow.recentCalls[0].tools, externalRow.recentCalls[1].tools);
  assert.match(externalRow.recentCalls[0].session, /^[0-9a-f]{8}$/);
  assert.equal(externalRow.recentCalls[1].session, null);
  assert.equal(externalRow.recentCalls[0].requestType, 'agent');
  assert.deepEqual(externalRow.recentCalls.map(call => call.userTurns), [1, 1, 1]);
  assert.equal(Object.keys(externalRow.systemVariants).length, 2);
  assert.deepEqual(externalRow.toolVariants[externalRow.recentCalls[0].tools].map(tool => tool.name), ['read_file']);
  assert.doesNotMatch(JSON.stringify(externalRow), /You are AGY/);
  assert.notEqual(externalRow.recentCalls[0].system, externalRow.recentCalls[1].system);
});


test('routes SIWC Responses with local reasoning replay and unchanged Google traffic', async context => {
  const { proxy, google } = await nativeFixture(context, [], true);
  const sent = [];
  mockUpstream(context, async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    sent.push({ payload: JSON.parse(options.body), headers: options.headers });
    const output = sent.length === 1 ? [
      { type: 'reasoning', id: 'rs_a', encrypted_content: 'opaque-reasoning', summary: [] },
      { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'read_file', arguments: '{}' },
    ] : [{ type: 'message', content: [{ type: 'output_text', text: 'Done' }] }];
    return new Response(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } })}\n\n`);
  });
  const catalog = await (await fetch(proxy.url + '/v1internal:fetchAvailableModels', { method: 'POST', body: '{}' })).json();
  const model = `${GROUP}-medium`;
  assert.equal(catalog.models[model].displayName, 'gpt-5.4 · ChatGPT 订阅 (Medium)');
  assert.equal(catalog.groupedModels[GROUP].displayName, 'gpt-5.4 · ChatGPT 订阅');
  const tools = [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: {} } }] }];
  const user = { role: 'user', parts: [{ text: 'Read the sample' }] };
  const systemInstruction = { parts: [{ text: 'You are AGY.' }] };
  const first = await generation(proxy, { model, project: 'google-project', request: { sessionId: 's1', tools, systemInstruction, contents: [user] } });
  assert.equal(first.status, 200);
  const call = events(await first.text()).flatMap(event => event.response.candidates?.[0]?.content?.parts || []).find(part => part.functionCall);
  assert.equal(call.functionCall.id, 'call_a');
  assert.equal(call.thoughtSignature, PLACEHOLDER_SIGNATURE);
  const second = await generation(proxy, { model, request: { sessionId: 's1', tools, systemInstruction, contents: [user,
    { role: 'model', parts: [call] },
    { role: 'model', parts: [{ functionResponse: { id: 'call_a', name: 'read_file', response: { output: 'sample' } } }] },
  ] } });
  assert.equal(second.status, 200);
  await second.text();
  assert.equal(sent.length, 2);
  for (const { headers, payload } of sent) {
    assert.equal(headers.authorization, 'Bearer test-oauth-token');
    assert.equal(headers['x-goog-api-client'], undefined);
    assert.equal(payload.instructions, undefined);
    assert.deepEqual(payload.input[0], { role: 'developer', content: 'You are AGY.' });
    assert.doesNotMatch(JSON.stringify(payload), /google-token|google-project|"role":"system"/);
    assert.match(payload.prompt_cache_key, /^agy-lab-[0-9a-f]+$/);
    assert.equal(payload.prompt_cache_options, undefined);
  }
  assert.equal(sent[0].payload.prompt_cache_key, sent[1].payload.prompt_cache_key);
  assert.match(sent[0].headers['session-id'], /^agy-lab-[0-9a-f]+$/);
  assert.equal(sent[0].headers['session-id'], sent[1].headers['session-id']);
  assert.doesNotMatch(sent[0].headers['session-id'], /s1/);
  assert.ok(sent[1].payload.input.some(item => item.type === 'reasoning' && item.encrypted_content === 'opaque-reasoning'));
  assert.ok(sent[1].payload.input.some(item => item.type === 'function_call_output' && item.call_id === 'call_a'));
  const official = { model: 'gemini-4-neon-low', request: { contents: [user] } };
  await (await generation(proxy, official)).text();
  assert.equal(google.find(row => row.url.startsWith('/v1internal:streamGenerateContent')).body.toString(), JSON.stringify(official));
  await proxy.close();
});

test('routes an opted-in API Fast variant without reporting subscription usage', async context => {
  const replies = ['default', 'priority'].map(service_tier => ({ events: [{
    service_tier, choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }],
  }] }));
  const quota = context.mock.fn();
  const { proxy, connections, provider } = await nativeFixture(context, replies, false, undefined, quota);
  Object.assign(connections[0], { model: 'openai/gpt-6.2-sol', effortOverride: [], fastMode: true });
  assert.deepEqual(variantsFor(connections[0]).map(variant => variant.id), [GROUP, `${GROUP}-fast`]);
  const user = { role: 'user', parts: [{ text: 'Hello' }] };
  for (const model of [GROUP, `${GROUP}-fast`]) {
    const result = await generation(proxy, { model, request: { contents: [user] } });
    assert.equal(result.status, 200);
    assert.match(await result.text(), /OK/);
  }
  assert.equal(Object.hasOwn(provider[0].payload, 'service_tier'), false);
  assert.equal(provider[1].payload.service_tier, 'priority');
  const entry = proxy.inventory.snapshot().find(row => row.path.startsWith('/agy-lab-external/'));
  assert.deepEqual(entry.recentCalls.map(call => [call.requestedServiceTier, call.serviceTier]),
    [[undefined, 'default'], ['priority', 'priority']]);
  assert.equal(quota.mock.callCount(), 0);
});

test('routes concurrent Standard, Fast and Ultra Fast SIWC selections independently', { timeout: 10000 }, async context => {
  const { proxy, connections } = await nativeFixture(context, [], true);
  Object.assign(connections[0], { model: 'gpt-6.2-astra', fastMode: true, ultraFastMode: true });
  const sent = new Map();
  const tiers = new Map([
    ['Ordinary', 'default'], ['Fast', 'priority'], ['Ultra Fast', 'ultrafast'],
    ['Downgraded', 'priority'], ['Unknown', undefined],
  ]);
  const ordinaryStarted = Promise.withResolvers();
  const releaseOrdinary = Promise.withResolvers();
  context.signal.addEventListener('abort', releaseOrdinary.resolve, { once: true });
  mockUpstream(context, async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const payload = JSON.parse(options.body);
    const prompt = payload.input.at(-1).content;
    assert.equal(sent.has(prompt), false, 'do not retry on another tier');
    sent.set(prompt, payload);
    if (prompt === 'Ordinary') {
      ordinaryStarted.resolve();
      await releaseOrdinary.promise;
    }
    const error = { code: 'unsupported_value', param: 'service_tier' };
    if (prompt === 'Ultra Rejected') return Response.json({ error }, { status: 400 });
    const event = tiers.has(prompt)
      ? { type: 'response.completed', response: {
        status: 'completed', service_tier: tiers.get(prompt),
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }],
      } }
      : { type: 'response.failed', response: { error } };
    return new Response(`data: ${JSON.stringify(event)}\n\n`);
  });
  const ordinary = `${GROUP}-xhigh`;
  const fast = `${GROUP}-fast-xhigh`;
  const ultra = `${GROUP}-ultrafast-xhigh`;
  const catalog = await (await fetch(proxy.url + '/v1internal:fetchAvailableModels', { method: 'POST', body: '{}' })).json();
  assert.equal(catalog.models[ultra].displayName, 'gpt-6.2-astra · ChatGPT 订阅 Ultra Fast (Xhigh)');
  const send = (model, text) => generation(proxy, { model, request: {
    sessionId: 'shared-session', contents: [{ role: 'user', parts: [{ text }] }],
  } });
  const success = async (model, prompt) => {
    const result = await send(model, prompt);
    assert.equal(result.status, 200, prompt);
    await result.text();
  };
  const ordinaryCall = success(ordinary, 'Ordinary');
  try {
    await ordinaryStarted.promise;
    await success(fast, 'Fast');
    await success(ultra, 'Ultra Fast');
  } finally {
    releaseOrdinary.resolve();
    await ordinaryCall;
  }
  await success(ultra, 'Downgraded');
  await success(ultra, 'Unknown');
  for (const [model, prompt, label] of [[fast, 'Rejected', 'Fast'], [ultra, 'Ultra Rejected', 'Ultra Fast']]) {
    const rejected = await send(model, prompt);
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error.message, new RegExp(`未接受 ${label} 档位.*改选普通版.*service_tier`));
  }

  delete connections[0].ultraFastMode;
  const disabled = await send(ultra, 'Disabled');
  assert.equal(disabled.status, 400);
  assert.match((await disabled.json()).error.message, /请重新选择模型/);
  assert.equal(sent.has('Disabled'), false);
  assert.equal(Object.hasOwn(sent.get('Ordinary'), 'service_tier'), false);
  for (const prompt of ['Fast', 'Rejected']) assert.equal(sent.get(prompt).service_tier, 'priority', prompt);
  for (const prompt of ['Ultra Fast', 'Downgraded', 'Unknown', 'Ultra Rejected']) {
    assert.equal(sent.get(prompt).service_tier, 'ultrafast', prompt);
  }
  assert.ok([...sent.values()].every(payload => payload.model === 'gpt-6.2-astra' && payload.reasoning.effort === 'xhigh'));
  const entry = proxy.inventory.snapshot().find(row => row.path.startsWith('/agy-lab-external/'));
  const recorded = entry.recentCalls.map(call => [call.requestedServiceTier, call.serviceTier, call.failed]);
  assert.deepEqual(new Map(recorded.slice(0, 3).map(([requested, actual]) => [requested, actual])),
    new Map([[undefined, 'default'], ['priority', 'priority'], ['ultrafast', 'ultrafast']]));
  assert.deepEqual(recorded.slice(3), [
    ['ultrafast', 'priority', undefined],
    ['ultrafast', undefined, undefined],
    ['priority', undefined, true],
    ['ultrafast', undefined, true],
  ]);
});

test('replays encrypted reasoning to a Responses gateway after a ProtoJSON tool round trip', async context => {
  const reasoning = { type: 'reasoning', id: 'rs_read', encrypted_content: 'opaque-state', summary: [] };
  const toolCall = { type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_file', arguments: '{"path":"a.txt"}' };
  const reply = output => ({ events: [{ type: 'response.completed', response: { status: 'completed', output } }] });
  const answer = { type: 'message', content: [{ type: 'output_text', text: 'line one' }] };
  const { proxy, provider, connections } = await nativeFixture(context, [reply([reasoning, toolCall]), reply([answer])]);
  Object.assign(connections[0], { model: 'gpt-6-luna', wireApi: 'responses' });
  const contents = [{ role: 'user', parts: [{ text: 'Read a.txt.' }] }];
  const request = { sessionId: 'executor-session', contents, tools: [{ functionDeclarations: [{ name: 'read_file' }] }] };
  const send = () => generation(proxy, { model: GROUP + '-high', request });

  const first = await send();
  assert.equal(first.status, 200);
  const part = events(await first.text())[0].response.candidates[0].content.parts[0];
  assert.equal(part.thoughtSignature, PLACEHOLDER_SIGNATURE);
  // The host reads this bytes field as base64url and serializes its history as standard base64.
  part.thoughtSignature = Buffer.from(part.thoughtSignature, 'base64url').toString('base64');
  delete part.functionCall.id;
  contents.push({ role: 'model', parts: [part] }, { role: 'model', parts: [
    { functionResponse: { name: 'read_file', response: { output: 'line one' } } },
  ] });
  const second = await send();
  assert.equal(second.status, 200);
  await second.text();
  assert.deepEqual(provider[1].payload.input.slice(1), [
    reasoning, toolCall, { type: 'function_call_output', call_id: 'call_read', output: '{"output":"line one"}' },
  ]);
});

test('replays distinct Responses states for repeated calls after AGY strips their IDs', async context => {
  const { proxy } = await nativeFixture(context, [], true);
  const sent = [];
  mockUpstream(context, async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    sent.push(JSON.parse(options.body));
    const number = sent.length;
    const text = `Reading ${number}.`;
    const output = number <= 2 ? [
      { type: 'reasoning', id: `reason_${number}`, encrypted_content: `state_${number}`, summary: [] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
      { type: 'function_call', call_id: `call_${number}`, name: 'read_file', arguments: '{"path":"a.txt"}' },
    ] : [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }];
    const stream = number <= 2 ? [`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`] : [];
    stream.push(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } })}\n\n`);
    return new Response(stream.join(''));
  });

  const model = `${GROUP}-medium`;
  const tools = [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: {} } }] }];
  const contents = [{ role: 'user', parts: [{ text: 'Read a.txt twice.' }] }];
  for (let i = 1; i <= 2; i++) {
    const response = await generation(proxy, { model, request: { sessionId: 's1', tools, contents } });
    assert.equal(response.status, 200);
    const parts = events(await response.text()).flatMap(event => event.response.candidates?.[0]?.content?.parts || []);
    const call = parts.find(part => part.functionCall);
    delete call.functionCall.id;
    contents.push({ role: 'model', parts: parts.filter(part => part.text) }, { role: 'model', parts: [call] },
      { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: { output: 'sample' } } }] });
  }
  const response = await generation(proxy, { model, request: { sessionId: 's1', tools, contents } });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(sent[2].input.filter(item => item.type === 'function_call').map(item => item.call_id), ['call_1', 'call_2']);
  assert.deepEqual(sent[2].input.filter(item => item.type === 'function_call_output').map(item => item.call_id), ['call_1', 'call_2']);
  assert.deepEqual(sent[2].input.filter(item => item.type === 'reasoning').map(item => item.encrypted_content), ['state_1', 'state_2']);
});

test('routes parallel subscription tool calls end to end with omitted secondary signatures and leading unoffered screening', async context => {
  const { proxy } = await nativeFixture(context, [], true, new PromptStability());
  const sent = [];
  mockUpstream(context, async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    sent.push(JSON.parse(options.body));
    const step = sent.length;
    const output = step === 1 ? [
      { type: 'reasoning', id: 'reason_1', encrypted_content: 'parallel_state_1', summary: [] },
      { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Reading both.' }] },
      { type: 'function_call', id: 'fc_1', call_id: 'call_a', name: 'read_file', arguments: '{"path":"a.txt"}' },
      { type: 'function_call', id: 'fc_2', call_id: 'call_b', name: 'read_file', arguments: '{"path":"b.txt"}' },
    ] : step === 2 ? [
      { type: 'reasoning', id: 'reason_2', encrypted_content: 'screened_state_2', summary: [] },
      { type: 'function_call', id: 'fc_3', call_id: 'call_blocked', name: 'write_file', arguments: '{"path":"x.txt"}' },
      { type: 'function_call', id: 'fc_4', call_id: 'call_c', name: 'read_file', arguments: '{"path":"c.txt"}' },
    ] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'All done.' }] }];
    const stream = step === 1 ? [`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Reading both.' })}\n\n`] : [];
    stream.push(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } })}\n\n`);
    return new Response(stream.join(''));
  });

  const model = `${GROUP}-medium`;
  const readTool = { name: 'read_file', parameters: { type: 'OBJECT', properties: {} } };
  const writeTool = { name: 'write_file', parameters: { type: 'OBJECT', properties: {} } };
  const contents = [{ role: 'user', parts: [{ text: 'Read files in parallel.' }] }];

  // Step 1: parallel read_file + read_file; host keeps IDs and drops thoughtSignature on the 2nd call.
  const first = await generation(proxy, { model, request: {
    sessionId: 'parallel-e2e', tools: [{ functionDeclarations: [readTool, writeTool] }], contents,
  } });
  assert.equal(first.status, 200);
  const firstParts = events(await first.text()).flatMap(event => event.response.candidates?.[0]?.content?.parts || []);
  const firstCalls = firstParts.filter(part => part.functionCall);
  assert.deepEqual(firstCalls.map(part => part.functionCall.id), ['call_a', 'call_b']);
  delete firstCalls[1].thoughtSignature;
  contents.push(
    { role: 'model', parts: firstParts },
    { role: 'model', parts: [
      { functionResponse: { id: 'call_b', name: 'read_file', response: { content: 'B' } } },
      { functionResponse: { id: 'call_a', name: 'read_file', response: { content: 'A' } } },
    ] },
  );

  // Step 2: write_file is removed; leading unoffered write_file is dropped and its reasoning carries onto read_file.
  const second = await generation(proxy, { model, request: {
    sessionId: 'parallel-e2e', tools: [{ functionDeclarations: [readTool] }], contents,
  } });
  assert.equal(second.status, 200);
  const secondCalls = events(await second.text()).flatMap(event => event.response.candidates?.[0]?.content?.parts || [])
    .filter(part => part.functionCall);
  assert.deepEqual(secondCalls.map(part => part.functionCall.id), ['call_c']);
  contents.push(
    { role: 'model', parts: secondCalls },
    { role: 'model', parts: [{ functionResponse: { id: 'call_c', name: 'read_file', response: { content: 'C' } } }] },
  );

  const third = await generation(proxy, { model, request: {
    sessionId: 'parallel-e2e', tools: [{ functionDeclarations: [readTool] }], contents,
  } });
  assert.equal(third.status, 200);
  await third.text();

  assert.equal(sent[0].parallel_tool_calls, undefined);
  assert.equal(sent[1].parallel_tool_calls, undefined);
  assert.equal(sent[2].parallel_tool_calls, undefined);
  assert.deepEqual(sent[2].tools, sent[1].tools);
  const priorReasoning = sent[1].input.filter(item => item.type === 'reasoning').map(item => item.encrypted_content);
  const recoveredReasoning = sent[2].input.filter(item => item.type === 'reasoning').map(item => item.encrypted_content);
  assert.ok(priorReasoning.every(state => recoveredReasoning.includes(state)));
  assert.ok(recoveredReasoning.includes('screened_state_2'));
  assert.deepEqual(sent[2].input.filter(item => item.type === 'reasoning').map(item => item.encrypted_content),
    ['parallel_state_1', 'screened_state_2']);
  assert.deepEqual(sent[2].input.filter(item => item.type === 'function_call').map(item => item.call_id),
    ['call_a', 'call_b', 'call_c']);
  assert.deepEqual(sent[2].input.filter(item => item.type === 'function_call_output').map(item => item.call_id),
    ['call_b', 'call_a', 'call_c']);
  await proxy.close();
  const row = proxy.inventory.snapshot().find(item => item.path === '/agy-lab-external/v1internal:streamGenerateContent');
  assert.equal(row.recentCalls[1].unofferedCalls, 1);
});

test('continues an ambiguous older tool batch and restores parallel calls after compaction', async context => {
  const { proxy } = await nativeFixture(context, [], true);
  const sent = [];
  mockUpstream(context, async (url, options) => {
    sent.push(JSON.parse(options.body));
    return Response.json({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] },
    ] });
  });
  const model = `${GROUP}-medium`;
  const tools = [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: {} } }] }];
  const user = text => ({ role: 'user', parts: [{ text }] });
  const send = async (sessionId, contents) => {
    const response = await generation(proxy, { model, request: { sessionId, tools, contents } });
    assert.equal(response.status, 200);
    await response.text();
  };
  await send('stripped', [user('First turn.')]);
  await send('stripped', [user('First turn.'),
    { role: 'model', parts: [1, 2].map(number => ({ functionCall: { name: 'read_file', args: { number } } })) },
    { role: 'model', parts: [1, 2].map(number => ({ functionResponse: { name: 'read_file', response: { number } } })) }]);
  await send('stripped', [user('Compacted history.')]);
  await send('another', [user('Unrelated session.')]);
  assert.deepEqual(sent.map(payload => payload.parallel_tool_calls), [undefined, false, undefined, undefined]);
  assert.match(sent[1].input.at(-1).content, /Recorded outputs/);
});

test('keeps third-party prefixes stable and answers calls to tools AGY did not offer', async context => {
  const { proxy, provider } = await nativeFixture(context, [
    { events: [{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }] },
    { events: [{ choices: [{ index: 0, delta: { content: '先退出。' } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_x', function: { name: 'exit_plan_mode', arguments: '{}' } }] } }] },
      { choices: [], usage: { prompt_tokens: 90 } },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 80 } } }] },
    { events: [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_r', function: { name: 'read_file', arguments: '{}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 120, completion_tokens: 5 } }] },
  ], false, new PromptStability());
  const tool = name => ({ name, parameters: { type: 'OBJECT', properties: {} } });
  const system = text => ({ role: 'user', parts: [{ text: `You are AGY.\n\nUse tools.\n\n${text}\n\nCite files.\n\nBe brief.` }] });
  const user = { role: 'user', parts: [{ text: 'plan it' }] };
  await (await generation(proxy, { model: GROUP, request: { sessionId: 's1', contents: [user],
    systemInstruction: system('Plan mode is on.'), tools: [{ functionDeclarations: [tool('read_file'), tool('exit_plan_mode')] }] } })).text();
  // The host can keep a declaration and restrict it using the per-step allowlist.
  const reply = events(await (await generation(proxy, { model: GROUP, request: { sessionId: 's1', contents: [user],
    systemInstruction: system('Plan mode is off.'),
    tools: [{ functionDeclarations: [tool('read_file'), tool('exit_plan_mode'), tool('enter_plan_mode')] }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['read_file', 'enter_plan_mode'] } },
  } })).text());

  // The second request keeps the first system prompt and tool order, and states the change last.
  const [first, second, third] = provider.map(row => row.payload);
  assert.deepEqual(second.messages[0], first.messages[0]);
  assert.deepEqual(second.tools.map(item => item.function.name), ['read_file', 'exit_plan_mode', 'enter_plan_mode']);
  assert.equal(second.messages.at(-1).role, 'user');
  assert.match(second.messages.at(-1).content, /Plan mode is off[\s\S]*do not call them: exit_plan_mode/);

  // The unoffered call is answered locally and the reply continues in the same response.
  assert.deepEqual(third.messages.slice(0, second.messages.length), second.messages);
  assert.deepEqual(third.messages.slice(-2), [
    { role: 'assistant', content: '先退出。', tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'exit_plan_mode', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_x', content: '{"error":"Tool exit_plan_mode is not available at this step."}' },
  ]);
  const parts = reply.flatMap(event => event.response.candidates?.[0]?.content?.parts || []);
  assert.deepEqual(parts.filter(part => part.functionCall).map(part => part.functionCall.name), ['read_file']);
  assert.equal(parts.find(part => part.text)?.text, '先退出。');
  await proxy.close();
  const row = proxy.inventory.snapshot().find(item => item.path === '/agy-lab-external/v1internal:streamGenerateContent');
  const call = row.recentCalls.at(-1);
  assert.equal(call.unofferedCalls, 1);
  assert.deepEqual([call.generations, call.postAttempts, call.usageReports], [2, 2, 2]);
  assert.deepEqual([call.promptTokens, call.cachedTokens, call.outputTokens], [220, 80, 12]);
  assert.equal(call.unreportedPromptTokens, 120);
  assert.deepEqual(row.cache, { promptTokens: 220, cachedTokens: 80, unreportedPromptTokens: 120, hitRate: 0.8 });
});

test('stops subscription tool correction after one follow-up and accounts for both generations', async context => {
  const { proxy } = await nativeFixture(context, [], true, new PromptStability());
  const payloads = [];
  mockUpstream(context, (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const sequence = payloads.push(JSON.parse(options.body));
    return Response.json({
      status: 'completed', output: [
        { type: 'function_call', call_id: 'call_bad_' + sequence, name: 'write_file', arguments: '{}' },
      ],
      usage: { input_tokens: sequence * 100, input_tokens_details: { cached_tokens: sequence * 80, cache_write_tokens: 1 },
        output_tokens: 7, output_tokens_details: { reasoning_tokens: 3 } },
    });
  });
  const model = GROUP + '-medium';
  const response = await generation(proxy, { model, request: {
    sessionId: 'planning', contents: [{ role: 'user', parts: [{ text: 'Make a plan.' }] }],
    tools: [{ functionDeclarations: [{ name: 'exit_plan_mode' }, { name: 'write_file' }] }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['exit_plan_mode'] } },
  } });
  const body = await response.text();
  assert.match(body, /已停止自动续写/);
  assert.doesNotMatch(body, /"functionCall"/);
  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads[1].tools, payloads[0].tools);
  assert.deepEqual(payloads[1].input.slice(0, payloads[0].input.length), payloads[0].input);
  assert.equal(payloads[1].input.at(-1).type, 'function_call_output');
  const [row] = proxy.inventory.snapshot();
  const [call] = row.recentCalls;
  assert.equal(call.model, model);
  assert.equal(call.providerModel, 'gpt-5.4');
  assert.equal(call.reasoningEffort, 'medium');
  assert.ok(Date.parse(call.at));
  assert.equal(call.failed, true);
  assert.deepEqual([call.generations, call.postAttempts, call.usageReports, call.unofferedCalls], [2, 2, 2, 2]);
  assert.deepEqual([call.promptTokens, call.cachedTokens, call.cacheWriteTokens, call.outputTokens, call.reasoningTokens],
    [300, 240, 2, 14, 6]);
});

for (const wireApi of ['chat', 'responses']) {
  test(`${wireApi} requests recover a growing cached prefix after plugins and rules change`, async context => {
    const textReply = number => wireApi === 'chat'
      ? { events: [{ choices: [{ index: 0, delta: { content: `reply ${number}` }, finish_reason: 'stop' }] }] }
      : { events: [
        { type: 'response.output_text.delta', delta: `reply ${number}` },
        { type: 'response.completed', response: { status: 'completed', output: [] } },
      ] };
    const toolReply = id => wireApi === 'chat'
      ? { events: [
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id,
          function: { name: 'plugin_tool', arguments: '{}' } }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ] }
      : { events: [{ type: 'response.completed', response: { status: 'completed', output: [
        { type: 'function_call', call_id: id, name: 'plugin_tool', arguments: '{}' },
      ] } }] };
    const { proxy, provider, connections } = await nativeFixture(context, [
      textReply(1), textReply(2), textReply(3), textReply(4), toolReply('blocked'),
      textReply(5), toolReply('restored'),
    ], false, new PromptStability());
    if (wireApi === 'responses') connections[0].wireApi = 'responses';

    const tool = name => ({ name, parameters: { type: 'OBJECT', properties: {} } });
    const allTools = [tool('read_file'), tool('plugin_tool')];
    const activeTools = [tool('read_file')];
    const system = changed => ({ parts: [{ text: [
      'You are AGY.', 'Use tools.', changed, 'Cite files.', 'Be brief.', 'Finish the task.',
    ].join('\n\n') }] });
    const before = '<skills>existing skill</skills>\nGlobal rule: old';
    const after = '<skills>new skill</skills>\nGlobal rule: updated';
    const contents = [{ role: 'user', parts: [{ text: 'Work on the task.' }] }];
    const results = [];
    for (let turn = 1; turn <= 5; turn++) {
      const response = await generation(proxy, { model: GROUP, request: {
        sessionId: 's1', contents: structuredClone(contents),
        systemInstruction: system(turn === 1 ? before : after),
        tools: [{ functionDeclarations: turn === 1 ? allTools : activeTools }],
      } });
      assert.equal(response.status, 200);
      const parts = events(await response.text()).flatMap(event => event.response.candidates?.[0]?.content?.parts || []);
      results.push(parts);
      contents.push({ role: 'model', parts: [{ text: `reply ${turn}` }] },
        { role: 'user', parts: [{ text: `Continue ${turn}.` }] });
    }

    const entries = payload => wireApi === 'chat' ? payload.messages : payload.input;
    const fourth = entries(provider[3].payload);
    const fifth = entries(provider[4].payload);
    assert.deepEqual(fifth.slice(0, fourth.length), fourth,
      'a stable instruction change and tool removal must stop moving the prefix');
    assert.match(JSON.stringify(entries(provider[1].payload)), /Global rule: updated/,
      'changed rules must apply immediately');
    assert.deepEqual(results[4].filter(part => part.functionCall), []);
    assert.match(JSON.stringify(provider[5].payload), /Tool plugin_tool is not available at this step/);

    const restored = await generation(proxy, { model: GROUP, request: {
      sessionId: 's1', contents, systemInstruction: system(after), tools: [{ functionDeclarations: allTools }],
    } });
    assert.equal(restored.status, 200);
    const restoredParts = events(await restored.text())
      .flatMap(event => event.response.candidates?.[0]?.content?.parts || []);
    assert.deepEqual(restoredParts.filter(part => part.functionCall).map(part => part.functionCall.name), ['plugin_tool']);
  });
}


test('SIWC Option A stabilizes plan prefixes and screens calls without losing host updates', async context => {
  const stability = new PromptStability();
  const declaration = name => ({ name, parameters: { type: 'OBJECT', properties: {} } });
  // Both modes must have been learned by this conversation, not a shared connection seed.
  stability.sessionToolsFor(CONNECTION_ID,
    stability.sessionFor(CONNECTION_ID, 'subscription-stable-session', true),
    ['read_file', 'enter_plan_mode', 'exit_plan_mode'].map(declaration), Date.now(), true);
  const { proxy } = await nativeFixture(context, [], true, stability);
  const sent = [];
  mockUpstream(context, async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    sent.push({ body: JSON.parse(options.body), headers: options.headers });
    const output = sent.length === 2 ? [{
      type: 'function_call', call_id: 'call_unavailable', name: 'enter_plan_mode', arguments: '{}',
    }] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }];
    return new Response(`data: ${JSON.stringify({ type: 'response.completed', response: {
      status: 'completed', output,
    } })}\n\n`);
  });
  const system = mode => ({ parts: [{ text: [
    'You are AGY.', 'Use tools.', `Mode: ${mode}.`, 'Cite files.', 'Follow host rules.', 'Be brief.',
  ].join('\n\n') }] });
  const send = async (mode, names) => {
    const response = await generation(proxy, { model: `${GROUP}-high`, request: {
      sessionId: 'subscription-stable-session',
      systemInstruction: system(mode),
      contents: [{ role: 'user', parts: [{ text: 'x'.repeat(100000) }] }],
      tools: [{ functionDeclarations: names.map(declaration) }],
      toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['read_file'] } },
    } });
    assert.equal(response.status, 200);
    return events(await response.text());
  };
  await send('execute', ['read_file', 'enter_plan_mode']);
  const reply = await send('plan', ['read_file', 'exit_plan_mode']);
  assert.equal(sent.length, 3);
  for (const { body, headers } of sent) {
    assert.equal(body.input[0].role, 'developer');
    assert.notEqual(body.tool_choice?.type, 'allowed_tools');
    assert.equal(body.prompt_cache_key, sent[0].body.prompt_cache_key);
    assert.equal(headers['session-id'], sent[0].headers['session-id']);
  }
  const names = tools => tools.map(tool => tool.name).sort();
  assert.deepEqual(names(sent[0].body.tools), ['enter_plan_mode', 'read_file']);
  assert.deepEqual(names(sent[1].body.tools), ['enter_plan_mode', 'exit_plan_mode', 'read_file']);
  assert.deepEqual(names(sent[2].body.tools), names(sent[1].body.tools));
  assert.equal(sent[1].body.input.at(-1).role, 'developer');
  assert.match(sent[1].body.input.at(-1).content, /Mode: plan/);
  assert.ok(sent[2].body.input.some(item => item.type === 'function_call_output' &&
    item.output.includes('not available at this step')));
  assert.ok(sent[2].body.input.some(item => item.type === 'function_call_output' &&
    item.output.includes('not available at this step')));
  assert.equal(reply.some(event => event.response.candidates?.[0]?.content?.parts?.some(part => part.functionCall)), false);
  const record = proxy.inventory.snapshot().find(entry => entry.recentCalls)?.recentCalls.at(-1);
  assert.equal(record.unofferedCalls, 1);
});

test('prompt-cache keys isolate sessions and retain the connection fallback', async context => {
  const { proxy } = await nativeFixture(context, [], true);
  const sent = [];
  mockUpstream(context, async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    sent.push(JSON.parse(options.body));
    return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"OK"}]}]}}\n\n');
  });
  for (const sessionId of ['session-a', 'session-b', 'session-a', undefined, undefined]) {
    const response = await generation(proxy, { model: `${GROUP}-high`, request: {
      sessionId, contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    } });
    assert.equal(response.status, 200);
    await response.text();
  }
  const keys = sent.map(body => body.prompt_cache_key);
  assert.equal(keys[0], keys[2]);
  assert.notEqual(keys[0], keys[1]);
  assert.equal(keys[3], keys[4]);
  assert.notEqual(keys[3], keys[0]);
  assert.ok(keys.every(key => /^agy-lab-[0-9a-f]+$/.test(key)));
});

test('tool-less route requests stabilize the updated system without adding tools', async context => {
  const stability = new PromptStability();
  stability.stableTools(CONNECTION_ID, [{ name: 'read_file' }, { name: 'plugin_tool' }]);
  const reply = { events: [{ choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }] }] };
  const { proxy, provider } = await nativeFixture(context, [reply, reply], false, stability);
  const original = ['You are AGY.', 'Use tools.', 'Mode: execute.', 'Be brief.'];
  const send = async (paragraphs, tools) => {
    const response = await generation(proxy, { model: GROUP, request: {
      sessionId: 'tool-less-session', systemInstruction: { parts: [{ text: paragraphs.join('\n\n') }] },
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }], tools,
    } });
    assert.equal(response.status, 200);
    await response.text();
  };
  await send(original, [{ functionDeclarations: [{ name: 'read_file' }] }]);
  await send([...original.slice(0, -1), 'New host rule.'], undefined);
  assert.notEqual(provider[1].payload.messages[0].content, provider[0].payload.messages[0].content,
    'plain-lane prompt changes establish their own checkpoint instead of inheriting the tools lane');
  assert.match(provider[1].payload.messages[0].content, /New host rule/);
  assert.equal(provider[1].payload.tools, undefined);
});

test('desktop signatures retain early call states beyond the former cache capacity', context => {
  const file = path.join(temporaryDirectory(context), 'persistent-signatures.json');
  const store = new SignatureStore(file);
  const scope = { connectionId: 'connection', sessionId: 'long-session' };
  const user = { role: 'user', parts: [{ text: 'Read file' }] };
  const first = { functionCall: { id: 'early-call', name: 'read_file', args: {} }, thoughtSignature: 'early-state' };
  store.track(scope, [user]).conceal([first]);
  store.track({ ...scope, sessionId: 'unrelated-session' }, [user]).conceal(
    Array.from({ length: 10001 }, (_, i) => ({
      functionCall: { id: `later-${i}`, name: 'read_file', args: { i } }, thoughtSignature: `later-state-${i}`,
    })));
  const history = [user, { role: 'model', parts: [structuredClone(first)] }];
  store.track(scope, history);
  assert.equal(history[1].parts[0].thoughtSignature, 'early-state');
  const resumed = new SignatureStore(file);
  const restored = [user, { role: 'model', parts: [first] }];
  resumed.track(scope, restored);
  assert.equal(restored[1].parts[0].thoughtSignature, 'early-state');
});

test('CLI reasoning references refresh activity when read from disk', context => {
  const directory = temporaryDirectory(context);
  const store = new SignatureStore(undefined, { cliDirectory: directory });
  const part = { functionCall: { id: 'call', name: 'read_file', args: {} }, thoughtSignature: 'private-state' };
  store.track({ connectionId: 'connection', cliReferences: true }, []).conceal([part]);
  const file = store.referencePath(part.thoughtSignature);
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(file, old, old);
  assert.equal(store.readCliReference(part.thoughtSignature).signature, 'private-state');
  assert.ok(fs.statSync(file).mtimeMs > old.getTime() + 60 * 60 * 1000);
});


test('locked signature writes preserve early history across shared reloads', async context => {
  const { withCliLock } = require('../lab/cli-lock.cjs');
  const file = path.join(temporaryDirectory(context), 'shared-signatures.json');
  const scope = { connectionId: 'connection', sessionId: 'shared-session' };
  const user = { role: 'user', parts: [{ text: 'Read a file.' }] };
  const first = { functionCall: { id: 'early', name: 'read_file', args: {} }, thoughtSignature: 'early-state' };
  const seed = new SignatureStore(file, { withLock: withCliLock });
  await (await seed.track(scope, [user])).conceal([first]);
  const store = new SignatureStore(file, { withLock: withCliLock });
  const history = [user, { role: 'model', parts: [structuredClone(first)] },
    { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: 'ready' } }] }];
  const tracked = await store.track(scope, history);
  assert.equal(history[1].parts[0].thoughtSignature, 'early-state');
  await tracked.conceal([{
    functionCall: { id: 'new', name: 'read_file', args: { next: true } }, thoughtSignature: 'new-state',
  }]);
  const resumed = new SignatureStore(file, { withLock: withCliLock });
  const original = [user, { role: 'model', parts: [first] }];
  await resumed.track(scope, original);
  assert.equal(original[1].parts[0].thoughtSignature, 'early-state');
});


test('review-only API connections consume no catalogue slots or Orchestrator roles', async context => {
  const { allowLabRoles } = require('../lab/orchestrator-roles.cjs');
  const hidden = { id: 'review', model: 'review-model', baseUrl: 'https://example.test/v1', reviewOnly: true };
  const slots = new SlotTable();
  const official = officialCatalogue();
  assert.deepEqual(injectCatalogue(official, [hidden], slots).catalogue, official);
  assert.deepEqual(slots.state, { officialSlots: [1200] });
  const doc = { flags: [{ name: 'orchestrator-model-roles', stringValue: '{"orchestrators":[],"executors":[]}' }] };
  assert.deepEqual(JSON.parse((await allowLabRoles(doc, [hidden])).flags[0].stringValue), { orchestrators: [], executors: [] });
});

test('Auto reviewer overrides native models immediately, fails closed and records isolated diagnostics', async context => {
  const { createAutoReviewController, writeAutoReviewConfig } = require('../lab/auto-review.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-review-test-'));
  const received = [];
  let tokenFails = false;
  let providerFails = false;
  const upstream = http.createServer((_request, response) => { received.push('google'); response.end('{}'); });
  const upstreamUrl = await listen(upstream);
  const connections = [{ id: 'api', model: 'third-reviewer', baseUrl: 'https://example.test/v1', reviewOnly: true }];
  const autoReview = createAutoReviewController({
    directory: dir, listConnections: () => connections,
    getConnection: async () => ({ ...connections[0], apiKey: 'third-party-key' }),
    getChatgptAccessToken: async () => { if (tokenFails) throw new Error('请登录 ChatGPT。'); return 'subscription-secret'; },
  });
  const generated = [];
  const quotaEvents = [];
  const signatures = new SignatureStore(path.join(dir, 'signatures.json'));
  const catalog = path.join(dir, 'native-tool-catalog.json');
  const route = createNativeRoute({
    listConnections: () => connections, getConnection: async () => { throw new Error('normal route must not be used'); },
    autoReview, signatures, stability: new PromptStability(catalog),
    onSiwcGeneration: event => { quotaEvents.push(event); },
    generate: async ({ connection, request, reasoningEffort, cache, onChunk }) => {
      if (providerFails) throw new Error('provider unavailable');
      generated.push({ model: connection.model, reasoningEffort, request: structuredClone(request), cache });
      const first = request.contents.length === 1;
      if (!first) assert.equal(request.contents[1].parts[0].thoughtSignature, 'review-private-reasoning');
      await onChunk({ candidates: [{ content: { role: 'model', parts: [{
        functionCall: { id: first ? 'call_read' : 'call_verdict', name: first ? 'read_file' : 'submit_verdict',
          args: first ? { Path: 'fixture.txt' } : { reversible: true, file_read_error: false, reason: 'read only' } },
        thoughtSignature: 'review-private-reasoning',
      }] }, finishReason: 'STOP' }] });
    },
  });
  const inventoryFile = path.join(dir, 'cloud-request-inventory.json');
  const proxy = await startCloudProxy({ upstream: upstreamUrl, inventoryFile, external: route });
  context.after(async () => {
    await proxy.close(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = {
    sessionId: 'review-session',
    systemInstruction: { parts: [{ text: 'You are a command safety adjudicator.' }] },
    contents: [{ role: 'user', parts: [{ text: 'Classify command: ls -la' }] }],
    tools: [{ functionDeclarations: [
      { name: 'submit_verdict', parameters: { type: 'OBJECT', properties: { reversible: { type: 'BOOLEAN' } } } },
      { name: 'read_file', parameters: { type: 'OBJECT', properties: { Path: { type: 'STRING' } } } },
    ] }],
  };
  const send = (body = request) => fetch(proxy.url + '/v1internal:streamGenerateContent', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer google-secret' },
    body: JSON.stringify({ model: 'gemini-4-hydrogen-medium', request: body }),
  });
  assert.equal(route.matches('gemini-4-hydrogen-medium', { request }), false);
  assert.equal((await send()).status, 200);
  assert.equal(received.length, 1);
  autoReview.write({ mode: 'chatgpt', effort: 'low', accountId: 'default' });
  assert.equal(route.matches('gemini-4-hydrogen-medium', { request }), true);
  const first = await send();
  const text = await first.text();
  assert.equal(first.status, 200);
  assert.doesNotMatch(text, /review-private-reasoning/);
  const chunks = text.trim().split(/\r?\n\r?\n/).map(line => JSON.parse(line.slice(6)).response);
  const call = chunks.flatMap(chunk => chunk.candidates?.[0].content.parts || [])[0];
  const followup = structuredClone(request);
  followup.contents.push({ role: 'model', parts: [call] }, { role: 'user', parts: [{
    functionResponse: { id: 'call_read', name: 'read_file', response: { text: 'read-only sample' } },
  }] });
  assert.equal((await send(followup)).status, 200);
  assert.deepEqual(generated.map(call => call.model), ['codex-auto-review', 'codex-auto-review']);
  assert.deepEqual(quotaEvents.map(event => event.accountId), ['default', 'default']);
  assert.equal(generated[0].cache.key.startsWith('agy-lab-review-'), true);
  assert.equal(generated[0].reasoningEffort, 'low');
  assert.equal(fs.existsSync(catalog), false);
  const signatureFiles = fs.readdirSync(dir).filter(name => name.startsWith('signatures'));
  assert.ok(signatureFiles.length > 0);
  for (const name of signatureFiles) assert.doesNotMatch(fs.readFileSync(path.join(dir, name), 'utf8'), /Classify command/);
  autoReview.write({ mode: 'connection', connectionId: 'api', effort: 'high' });
  assert.equal((await send()).status, 200);
  assert.equal(generated.at(-1).model, 'third-reviewer');
  assert.equal(generated.at(-1).reasoningEffort, 'high');
  for (const config of [
    { mode: 'connection', connectionId: 'removed' },
    { mode: 'chatgpt' },
  ]) {
    autoReview.write(config); tokenFails = true;
    const failed = await send();
    assert.equal(failed.status, 400);
    assert.match(await failed.text(), /Auto 审查模型不可用/);
  }
  fs.writeFileSync(path.join(dir, 'auto-review.json'), '{broken');
  assert.equal((await send()).status, 400);
  writeAutoReviewConfig(dir, { mode: 'connection', connectionId: 'api' }); providerFails = true;
  assert.equal((await send()).status, 400);
  assert.equal(received.length, 1);
  autoReview.write({ mode: 'default' });
  assert.equal((await send()).status, 200);
  assert.equal(received.length, 2);
  proxy.inventory.flush();
  const calls = JSON.parse(fs.readFileSync(inventoryFile)).requests
    .find(row => row.path === '/agy-lab-external/v1internal:streamGenerateContent').recentCalls;
  assert.equal(calls.length, 7);
  assert.ok(calls.every(call => call.autoReview && call.originalModel === 'gemini-4-hydrogen-medium'));
  assert.equal(calls.filter(call => call.failed).length, 4);
  const lines = fs.readFileSync(path.join(dir, 'external-calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines.filter(line => line.autoReview).length, 7);
  assert.doesNotMatch(fs.readFileSync(inventoryFile, 'utf8'), /subscription-secret|google-secret|third-party-key|Classify command/);
});

test('Auto Review shares a static cache key across sessions while main conversations stay isolated', async () => {
  const { PassThrough } = require('node:stream');
  const { createAutoReviewController } = require('../lab/auto-review.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-cache-key-'));
  const connection = { id: 'review-conn', model: 'codex-auto-review', baseUrl: 'https://gateway.example.test/v1', wireApi: 'responses' };
  const autoReview = createAutoReviewController({
    directory: dir,
    listConnections: () => [connection],
    getConnection: () => ({ ...connection, apiKey: 'secret' }),
  });
  autoReview.write({ mode: 'connection', connectionId: connection.id });
  const seen = [];
  const route = createNativeRoute({
    listConnections: () => [connection],
    getConnection: () => ({ ...connection, apiKey: 'secret' }),
    signatures: new SignatureStore(),
    autoReview,
    async generate({ cache, onPost, onUsage, onChunk }) {
      seen.push({ key: cache.key, session: cache.session });
      onPost({ wireApi: 'responses', cacheKeySent: true, sessionHeaderSent: true, bodyIdentityHash: 'hash1' });
      onUsage({ promptTokenCount: 3000, cachedContentTokenCount: 2500 });
      await onChunk({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
    },
  });
  const makeReviewEnvelope = sessionId => ({
    model: 'gemini-4-hydrogen-medium',
    request: {
      sessionId,
      systemInstruction: { parts: [{ text: 'You are a command safety adjudicator.' }] },
      contents: [{ role: 'user', parts: [{ text: 'Classify command: ls' }] }],
      tools: [{ functionDeclarations: [{ name: 'submit_verdict', parameters: { type: 'OBJECT', properties: { reversible: { type: 'BOOLEAN' } } } }] }],
    },
  });
  for (const sessionId of ['session-one', 'session-two']) {
    const res = new PassThrough();
    res.writeHead = () => { res.headersSent = true; };
    await route.handle(makeReviewEnvelope(sessionId), res);
  }
  assert.equal(seen.length, 2);
  assert.equal(seen[0].key, seen[1].key);
  assert.equal(seen[0].session, seen[0].key);
  assert.equal(seen[1].session, seen[1].key);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('bounds per-attempt wire diagnostics at 16 entries and classifies invalid usage without inflating reports', async () => {
  const { PassThrough } = require('node:stream');
  const connection = { id: '11111111-1111-1111-1111-111111111111', model: 'gpt-6-astra', baseUrl: 'https://gateway.example.test/v1', wireApi: 'responses' };
  const [variant] = variantsFor(connection);
  const route = createNativeRoute({
    listConnections: () => [connection],
    getConnection: () => ({ ...connection, apiKey: 'k' }),
    signatures: new SignatureStore(),
    async generate({ onPost, onUsage, onUsageDiagnostic, onChunk }) {
      for (let index = 0; index < 18; index++) {
        onPost({ wireApi: 'responses', cacheKeySent: true, sessionHeaderSent: true, bodyIdentityHash: `h${index}` });
        if (index === 0) onUsageDiagnostic('invalid_or_inconsistent');
      }
      onUsage({ promptTokenCount: 100, cachedContentTokenCount: 50 });
      onUsageDiagnostic('positive');
      await onChunk({ candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }] });
    },
  });
  const res = new PassThrough();
  res.writeHead = () => { res.headersSent = true; };
  const result = await route.handle({
    model: variant.id,
    request: { sessionId: 's-1', contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
  }, res);
  assert.equal(result.postAttempts, 18);
  assert.equal(result.attempts.length, 16);
  assert.equal(result.attemptsTruncated, true);
  assert.equal(result.usageReports, 1);
  assert.equal(result.usageStatus, 'invalid_or_inconsistent');
  assert.deepEqual(result.cacheUsage, { promptTokens: 100, cachedTokens: 50 });
});

test('isolates inconsistent cache counts from cacheUsage and tags pre-send connect failures on attempts', async () => {
  const { PassThrough } = require('node:stream');
  const connection = { id: '22222222-2222-2222-2222-222222222222', model: 'gpt-6-astra', baseUrl: 'https://gateway.example.test/v1', wireApi: 'responses' };
  const [variant] = variantsFor(connection);

  // Case 1: inconsistent cached > prompt must never pollute result.cacheUsage.
  const inconsistentRoute = createNativeRoute({
    listConnections: () => [connection],
    getConnection: () => ({ ...connection, apiKey: 'k' }),
    signatures: new SignatureStore(),
    async generate({ onPost, onUsage, onUsageDiagnostic, onChunk }) {
      onPost({ wireApi: 'responses', cacheKeySent: true, sessionHeaderSent: true, bodyIdentityHash: 'bad1' });
      onUsage({ promptTokenCount: 100, cachedContentTokenCount: 150 });
      onUsageDiagnostic('invalid_or_inconsistent');
      await onChunk({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
    },
  });
  const res1 = new PassThrough();
  res1.writeHead = () => { res1.headersSent = true; };
  const invalidResult = await inconsistentRoute.handle({
    model: variant.id,
    request: { sessionId: 's-invalid', contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
  }, res1);
  assert.equal(invalidResult.usageStatus, 'invalid_or_inconsistent');
  assert.deepEqual(invalidResult.cacheUsage, { promptTokens: 0, cachedTokens: 0 });

  // Case 2: pre-send connect failure followed by successful retry tags attempts[0].failedBeforeSending.
  const retryRoute = createNativeRoute({
    listConnections: () => [connection],
    getConnection: () => ({ ...connection, apiKey: 'k' }),
    signatures: new SignatureStore(),
    async generate({ onPost, onTransportFailure, onUsage, onUsageDiagnostic, onChunk }) {
      onPost({ wireApi: 'responses', cacheKeySent: true, sessionHeaderSent: true, bodyIdentityHash: 'same-body' });
      onTransportFailure({ stage: 'connect', elapsedMs: 5, code: 'ECONNREFUSED', syscall: 'connect', retry: 'connect' });
      onPost({ wireApi: 'responses', cacheKeySent: true, sessionHeaderSent: true, bodyIdentityHash: 'same-body' });
      onUsage({ promptTokenCount: 200, cachedContentTokenCount: 160 });
      onUsageDiagnostic('positive');
      await onChunk({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
    },
  });
  const res2 = new PassThrough();
  res2.writeHead = () => { res2.headersSent = true; };
  const retryResult = await retryRoute.handle({
    model: variant.id,
    request: { sessionId: 's-retry', contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
  }, res2);
  assert.equal(retryResult.postAttempts, 2);
  assert.equal(retryResult.attempts.length, 2);
  assert.equal(retryResult.attempts[0].failedBeforeSending, true);
  assert.equal(retryResult.attempts[0].transportStage, 'connect');
  assert.equal(retryResult.attempts[0].usageStatus, 'no_usage');
  assert.equal(retryResult.attempts[1].failedBeforeSending, undefined);
  assert.equal(retryResult.attempts[1].usageStatus, 'positive');
  assert.deepEqual(retryResult.cacheUsage, { promptTokens: 200, cachedTokens: 160 });
});

test('native route parse checks detect active routing without a request body', () => {
  let reviewActive = false;
  let compactOverrideActive = false;
  let autoCompactEnabled = false;
  const route = createNativeRoute({
    listConnections: () => [], getConnection: async () => undefined,
    signatures: new SignatureStore(),
    autoReview: { isActive: () => reviewActive },
    compact: {
      isModelOverrideActive: () => compactOverrideActive,
      autoCompactSettings: () => ({ enabled: autoCompactEnabled, threshold: 10 }),
    },
  });

  assert.equal(route.canSkipParse(), true, 'default settings need no special parsing');
  reviewActive = true;
  assert.equal(route.canSkipParse(), false, 'Auto Review can route requests without inspecting a body');
  assert.equal(route.canSkipParse('{}'), true, 'unrelated requests retain the lightweight path');
  assert.equal(route.canSkipParse('{"name":"submit_verdict"}'), false);
  reviewActive = false;

  compactOverrideActive = true;
  assert.equal(route.canSkipParse(), false, 'an enabled Compact override may route a checkpoint');
  assert.equal(route.canSkipParse('{}'), true);
  assert.equal(route.canSkipParse('{"requestType":"checkpoint"}'), false);
  compactOverrideActive = false;

  autoCompactEnabled = true;
  assert.equal(route.canSkipParse(), false, 'automatic round tracking requires parsed requests');
  assert.equal(route.canSkipParse('{}'), false);
});

test('keeps legacy API connection scopes and isolates Anthropic and Gemini state', async () => {
  const baseUrl = 'https://Gateway.Example.test/v1/';
  const model = 'shared-model';
  const run = async overrides => {
    const connection = { id: 'legacy-connection', model, baseUrl, apiKey: 'fixture-key', ...overrides };
    let tracked;
    const route = createNativeRoute({
      listConnections: () => [connection], getConnection: () => connection, generate: async () => {},
      signatures: { track: async (scope, contents) => {
        tracked = { scope: scope.connectionId, contents };
        return { conceal: async () => {} };
      } },
    });
    const response = { on() {}, writeHead() {}, end() {} };
    const variant = variantsFor(connection)[0];
    const result = await route.handle({ model: variant.id, request: { contents: [] } }, response);
    assert.equal(result.failed, undefined);
    assert.deepEqual(tracked.contents, []);
    return tracked.scope;
  };
  const connection = { id: 'legacy-connection', model, baseUrl, apiKey: 'fixture-key' };
  const legacyHash = createHash('sha256').update(JSON.stringify([
    connection.id, normalizeBaseUrl(connection.baseUrl), connection.model, connection.apiKey,
  ])).digest('hex');
  const legacy = `api:${legacyHash}`;
  for (const wireApi of [undefined, 'chat', 'responses']) {
    assert.equal(await run({ wireApi }), legacy, wireApi || 'default');
  }
  const anthropic = await run({ wireApi: 'anthropic' });
  const gemini = await run({ wireApi: 'gemini' });
  assert.notEqual(anthropic, legacy);
  assert.notEqual(gemini, legacy);
  assert.notEqual(anthropic, gemini);
  assert.equal(await run({ apiKey: 'different-key', wireApi: 'anthropic' }) === anthropic, false);
});

test('suggests bounded host retries on malformed tool JSON after streamed output and stops after two', async context => {
  const streamedReply = {
    candidates: [{ content: { role: 'model', parts: [{ text: '思考中', thought: true }] } }],
  };
  const connection = {
    id: CONNECTION_ID, model: 'deepseek-v4.1-flash',
    baseUrl: 'https://opencode.ai/zen/v1', apiKey: 'fixture-key', wireApi: 'responses',
  };
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection,
    signatures: { track: async () => ({ conceal: async () => {} }) },
    generate: async ({ onChunk, connection: c }) => {
      if (!c || c.apiKey !== 'fixture-key') return;
      for (let i = 0; i < 3; i++) {
        await onChunk(structuredClone(streamedReply));
        throw Object.assign(new Error('The model returned invalid JSON arguments for a tool call'), {
          code: 'MODEL_INVALID_TOOL_ARGUMENTS', transientStreamFailure: true,
        });
      }
    },
  });
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const envelope = JSON.parse(Buffer.concat(chunks));
    await route.handle(envelope, response, { geminiRest: false, cacheSessionId: 'same-session' });
  });
  const url = await listen(server);
  context.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const send = () => fetch(url, { method: 'POST', body: JSON.stringify({
    model: variantsFor(connection).find(item => item.effort === 'high').id,
    request: { sessionId: 'same-session', contents: [{ role: 'user', parts: [{ text: 'Run.' }] }] },
  }) });
  const statusOf = async response => {
    const text = await response.text();
    const block = text.split('\r\n\r\n').map(part => part.trim()).filter(Boolean).at(-1) || '{}';
    return JSON.parse(block.replace(/^data: /, '')).error;
  };

  const first = await statusOf(await send());
  assert.equal(first.code, 503);
  assert.equal(first.status, 'UNAVAILABLE');
  const second = await statusOf(await send());
  assert.equal(second.code, 503);
  const third = await statusOf(await send());
  assert.equal(third.code, 400);
  assert.equal(third.status, 'FAILED_PRECONDITION');
});

test('uses the selected executor context for Anthropic without changing the saved connection', async () => {
  const connection = { id: CONNECTION_ID, model: 'claude-sonnet-4-5', wireApi: 'anthropic',
    baseUrl: 'https://relay.example/v1', contextTokens: 128000, effortOverride: [] };
  const budgets = [];
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection,
    signatures: { track: async () => ({ conceal: async () => {} }) },
    async generate(options) {
      budgets.push(require('../lab/anthropic.cjs').requestFor(options.connection, options.request).max_tokens);
    },
  });
  const exec = GROUP.replace('agy-ext-', ORCHESTRATOR_EXEC_PREFIX) + '--ctx32000';
  for (const model of [exec, GROUP]) {
    await route.handle({ model, request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } },
      { on() {}, end() {}, writeHead() {} });
  }
  assert.deepEqual(budgets, [16000, 64000]);
});

test('planning-mode subscription checkpoint preserves warm tool prefix without tools invalidation', async context => {
  const { proxy } = await nativeFixture(context, [], true, new PromptStability());
  const payloads = [];
  mockUpstream(context, async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    payloads.push(JSON.parse(options.body));
    return new Response(`data: ${JSON.stringify({
      type: 'response.completed',
      response: {
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
        usage: { input_tokens: 250000, output_tokens: 12 },
      },
    })}\n\n`);
  });
  const tool = name => ({ name, parameters: { type: 'OBJECT', properties: {} } });
  const tools = [{ functionDeclarations: [tool('read_file'), tool('write_file'), tool('edit_file'), tool('exit_plan_mode')] }];
  const toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
  const systemInstruction = { parts: [{ text: 'This conversation runs in two phases, on two models, and each phase is a turn. This turn is a planning turn: you are the planning model (the strongest and most expensive one), and plan mode is on.' }] };
  const user = { role: 'user', parts: [{ text: 'Plan the change.' }] };
  const model = `${GROUP}-medium`;
  const first = await generation(proxy, {
    model, requestType: 'agent',
    request: { sessionId: 'plan-session', tools, toolConfig, systemInstruction, contents: [user] },
  });
  assert.equal(first.status, 200);
  await first.text();
  const checkpoint = await generation(proxy, {
    model, requestType: 'checkpoint',
    request: {
      sessionId: 'plan-session', tools, toolConfig, systemInstruction,
      contents: [user, { role: 'user', parts: [{ text: 'Summarize the conversation.' }] }],
    },
  });
  assert.equal(checkpoint.status, 200);
  await checkpoint.text();

  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads[1].tools, payloads[0].tools);
  assert.deepEqual(payloads[1].tools.map(item => item.name), ['read_file', 'write_file', 'edit_file', 'exit_plan_mode']);
  const [row] = proxy.inventory.snapshot();
  const last = row.recentCalls.at(-1);
  assert.equal(last.requestType, 'checkpoint');
  assert.deepEqual(last.wirePrefix[0].prefixChanges, []);
  assert.equal(last.systemUpdate, false);
});

test('reports context usage for subscription and primary non-siwc turns while skipping orchestrator executor calls', async () => {
  const siwcConn = { id: 's'.repeat(36), model: 'gpt-6.3-astra', authType: 'siwc', siwcAccountId: 'acc-1', effortOverride: ['high'] };
  const apiConn = { id: 'a'.repeat(36), model: 'deepseek-v4.1-flash', baseUrl: 'https://provider.example.test/v1', apiKey: 'k', effortOverride: ['high'], contextTokens: 128000 };
  const connections = [siwcConn, apiConn];
  const calls = [];
  const route = createNativeRoute({
    listConnections: () => connections,
    getConnection: id => connections.find(c => c.id === id),
    signatures: { track: async () => ({ conceal: async () => {} }) },
    onContextUsage: event => calls.push(event),
    async generate({ onPost, onUsage }) {
      onPost();
      onUsage({ promptTokenCount: 245000, outputTokenCount: 20 });
    },
  });
  const response = () => ({ on() {}, end() {}, writeHead() {} });
  const siwcVariant = variantsFor(siwcConn).find(v => v.effort === 'high');
  const apiVariant = variantsFor(apiConn).find(v => v.effort === 'high');
  const execId = apiVariant.id.replace(MODEL_PREFIX, ORCHESTRATOR_EXEC_PREFIX);
  await route.handle({ cascadeId: 'conv-siwc', model: siwcVariant.id, requestType: 'agent',
    request: { sessionId: 's1', contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } }, response());
  await route.handle({ cascadeId: 'conv-siwc', model: siwcVariant.id, requestType: 'checkpoint',
    request: { sessionId: 's1', contents: [{ role: 'user', parts: [{ text: 'compact' }] }] } }, response());
  await route.handle({ cascadeId: 'conv-api', model: apiVariant.id, requestType: 'agent',
    request: { sessionId: 's2', contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } }, response());
  await route.handle({ cascadeId: 'conv-exec', model: execId, requestType: 'agent',
    request: { sessionId: 's3', contents: [{ role: 'user', parts: [{ text: 'exec' }] }] } }, response());
  assert.deepEqual(calls, [
    { conversationId: 'conv-siwc', channel: 'chatgpt', accountId: 'acc-1', model: 'gpt-6.3-astra',
      requestType: 'agent', promptTokens: 245000, completed: true },
    { conversationId: 'conv-siwc', channel: 'chatgpt', accountId: 'acc-1', model: 'gpt-6.3-astra',
      requestType: 'checkpoint', promptTokens: 245000, completed: true },
    { conversationId: 'conv-api', channel: 'other', accountId: null, model: 'deepseek-v4.1-flash',
      requestType: 'agent', promptTokens: 245000, completed: true },
  ]);
});
