'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { SlotTable, injectCatalogue, resolveVariant } = require('../lab/native-models.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');

const source = fs.readFileSync(path.join(__dirname, '../scripts/orchestrator_picks.js'), 'utf8');
const resolve = vm.runInNewContext(source + '\nagyLabExecutionPair');
const row = (id, contextTokens, settings) => ({
  id, model: 'gpt-6', authType: 'siwc', effortOverride: ['high'], contextTokens, ...settings,
});
const standard = row('normal', 512000);
const large = row('large', 800000);
const worker = row('worker', 200000, { fastMode: true });
const workerId = 'agy-ext-worker-fast-high';
const official = {
  'google-a': { model: 'MODEL_PLACEHOLDER_M532', maxTokens: 1048576, maxOutputTokens: 262144 },
  'google-b': { model: 'MODEL_PLACEHOLDER_M525', maxTokens: 1048576, maxOutputTokens: 262144 },
};

function fixture(rows, native = official, slots = new SlotTable()) {
  const catalogue = { models: native, agentModelSorts: [{ groups: [{ modelIds: Object.keys(native) }] }] };
  const result = injectCatalogue(catalogue, rows, slots, { includeOrchestratorExec: true });
  const choices = Object.entries(result.catalogue.models).map(([modelId, model]) => ({
    modelId, tagDescription: model.tagDescription, value: Number(model.model.split('_M')[1]),
  }));
  const option = id => choices.find(item => item.modelId === id);
  function select(planner, executor = workerId) {
    const pair = Object.freeze({ planModel: option(planner).value, executionModel: option(executor).value });
    const selected = resolve(pair, choices);
    if (!selected) return selected;
    assert.equal(selected.planModel, pair.planModel);
    return choices.find(item => item.value === selected.executionModel)?.modelId;
  }
  function limit(id) {
    const entry = result.catalogue.models[id];
    return entry.maxTokens - Math.max(entry.maxOutputTokens, 40000);
  }
  return { ...result, choices, option, select, limit };
}

test('simultaneous conversations switch planners independently, retaining the ordinary model and tier', () => {
  const rows = [standard, large, worker];
  const { select, limit, choices } = fixture(rows);
  const before = structuredClone(choices);
  const a = select('agy-ext-normal-high');
  const b = select('agy-ext-large-high');
  const c = select('google-a');
  assert.deepEqual([a, b, c, workerId].map(limit), [512000, 800000, 786432, 200000]);
  assert.equal(select('google-b'), c);
  assert.equal(select('agy-ext-normal-high'), a);
  assert.equal(select('agy-ext-large-high'), b);
  assert.equal(select('agy-ext-large-high', 'google-a'), 'google-a');
  assert.deepEqual(choices, before);
  for (const id of [a, b, c]) {
    const variant = resolveVariant(id, rows);
    assert.equal(variant.connectionId, worker.id);
    assert.equal(variant.effort, 'high');
    assert.equal(variant.serviceTier, 'fast');
    assert.equal(variant.contextTokens, limit(id));
  }
  assert.equal(resolveVariant(workerId, rows).contextTokens, 200000);
});

test('reported capacity caps automatic execution, a manual setting stays fixed until cleared', () => {
  const capped = { ...worker, providerContextTokens: 600000 };
  const slots = new SlotTable();
  const setup = executor => fixture([standard, large, executor], official, slots);
  const limits = f => ['agy-ext-normal-high', 'agy-ext-large-high', 'google-b'].map(id => f.limit(f.select(id)));
  const auto = setup(capped);
  assert.deepEqual(limits(auto), [512000, 600000, 600000]);
  assert.equal(auto.select('google-b'), auto.select('agy-ext-large-high'));
  const manual = setup({ ...capped, orchestratorContextTokens: 353000 });
  assert.deepEqual(limits(manual), [353000, 353000, 353000]);
  assert.equal(manual.limit(workerId), 200000);
  assert.deepEqual(limits(setup(capped)), [512000, 600000, 600000]);
});

test('numeric native checkpoint overrides win, absent model metadata uses the ordinary setting', () => {
  const flag = 'CASCADE_USE_EXPERIMENT_CHECKPOINTER';
  const model = experiments => ({ ...official['google-a'], modelExperiments: { experiments } });
  const base = { [flag]: { stringValue: '{"maxTokenLimit":710000}' } };
  const catalogues = [
    [model(base), 710000],
    [model({ ...base, 'checkpoint-variant': { stringValue: 'long' },
      [flag + '/long']: { stringValue: '{"maxTokenLimit":840000}' } }), 840000],
    [model({ [flag]: { stringValue: 'not-json' } }), 786432],
    [{ model: 'MODEL_PLACEHOLDER_M532', maxTokens: 64000, maxOutputTokens: 2000 }, 24000],
    [{ model: 'MODEL_PLACEHOLDER_M532' }, 200000],
  ];
  for (const [native, expected] of catalogues) {
    const { select, limit } = fixture([worker], { google: native });
    assert.equal(limit(select('google')), expected);
  }
});

test('editing the same planner reuses hidden enums for this executor only and rejects a missing slot', () => {
  const slots = new SlotTable();
  const initial = fixture([large, worker], {}, slots);
  const count = Object.keys(slots.readState()).length;
  const next = fixture([row('large', 760000), worker], {}, slots);
  const planner = 'agy-ext-large-high';
  assert.equal(initial.option(initial.select(planner)).value, next.option(next.select(planner)).value);
  assert.equal(Object.keys(slots.readState()).length, count);
  assert.equal(next.limit(next.select(planner)), 760000);
  assert.equal(initial.limit(initial.select(planner)), 800000);
  next.option(next.select(planner)).disabled = true;
  assert.equal(next.select(planner), null);
});

function rendererSelect(catalogue, plannerId, executorId) {
  const choices = Object.entries(catalogue.models).map(([modelId, model]) => ({
    modelId, tagDescription: model.tagDescription, value: Number(model.model.split('_M')[1]),
  }));
  const option = id => choices.find(item => item.modelId === id);
  const pair = Object.freeze({ planModel: option(plannerId).value, executionModel: option(executorId).value });
  const selected = resolve(pair, choices);
  return selected ? choices.find(item => item.value === selected.executionModel)?.modelId : selected;
}

function limitOf(catalogue, id) {
  const entry = catalogue.models[id];
  return entry.maxTokens - Math.max(entry.maxOutputTokens, 40000);
}

test('mid-session context edit shrinking extra windows retains published execution enums until restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-ctx-'));
  const slotFile = path.join(dir, 'slots.json');
  const slotTable = new SlotTable(slotFile);
  let rows = [row('planner', 272000), row('executor', 512000)];
  const route = createNativeRoute({
    listConnections: () => rows, slotTable, includeOrchestratorExec: true,
  });
  const first = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  const extraId = 'agy-ext--exec-executor-high--ctx272000';
  const extraSlot = first.models[extraId].model;
  assert.equal(rendererSelect(first, 'agy-ext-planner-high', 'agy-ext-executor-high'), extraId);
  const beforeCount = Object.keys(slotTable.readState()).length;

  rows = [row('planner', 512000), row('executor', 512000)];
  const updated = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  assert.equal(updated.models[extraId].model, extraSlot);
  assert.equal(updated.models['agy-ext--exec-executor-high'].tagDescription, undefined);
  assert.equal(limitOf(updated, 'agy-ext--exec-executor-high'), 512000);
  assert.equal(rendererSelect(updated, 'agy-ext-planner-high', 'agy-ext-executor-high'), 'agy-ext--exec-executor-high');
  const resolved = resolveVariant(extraId, rows);
  assert.equal(resolved.connectionId, 'executor');
  assert.equal(resolved.effort, 'high');
  assert.equal(resolved.contextTokens, 272000);
  assert.equal(resolved.orchestratorExec, true);
  assert.equal(Object.keys(slotTable.readState()).length, beforeCount);

  const restartedRoute = createNativeRoute({
    listConnections: () => rows, slotTable: new SlotTable(slotFile), includeOrchestratorExec: true,
  });
  const restarted = restartedRoute.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  assert.equal(restarted.models[extraId], undefined);
  assert.ok(restarted.models['agy-ext--exec-executor-high']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('removing a middle execution window pins surviving windows and retains vacated slots without shifts', () => {
  const slotTable = new SlotTable();
  let rows = [row('p1', 200000), row('p2', 272000), row('p3', 786000), row('executor', 512000)];
  const route = createNativeRoute({
    listConnections: () => rows, slotTable, includeOrchestratorExec: true,
  });
  const first = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  const id200 = 'agy-ext--exec-executor-high--ctx200000';
  const id272 = 'agy-ext--exec-executor-high--ctx272000';
  const id786 = 'agy-ext--exec-executor-high--ctx786000';
  const s200 = first.models[id200].model;
  const s272 = first.models[id272].model;
  const s786 = first.models[id786].model;
  assert.equal(new Set([s200, s272, s786]).size, 3);
  const beforeCount = Object.keys(slotTable.readState()).length;

  rows = [row('p1', 200000), row('p2', 512000), row('p3', 786000), row('executor', 512000)];
  const updated = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  assert.equal(updated.models[id200].model, s200);
  assert.equal(updated.models[id272].model, s272);
  assert.equal(updated.models[id786].model, s786);
  assert.equal(rendererSelect(updated, 'agy-ext-p1-high', 'agy-ext-executor-high'), id200);
  assert.equal(rendererSelect(updated, 'agy-ext-p2-high', 'agy-ext-executor-high'), 'agy-ext--exec-executor-high');
  assert.equal(rendererSelect(updated, 'agy-ext-p3-high', 'agy-ext-executor-high'), id786);
  assert.equal(Object.keys(slotTable.readState()).length, beforeCount);
  const execIds = Object.keys(updated.models).filter(id => id.startsWith('agy-ext-'));
  const execSlots = execIds.map(id => updated.models[id].model);
  assert.equal(new Set(execSlots).size, execSlots.length);
});

test('switching an executor to a fixed orchestratorContextTokens retains prior windows while updating base', () => {
  const slotTable = new SlotTable();
  let rows = [row('planner', 272000), row('executor', 512000)];
  const route = createNativeRoute({
    listConnections: () => rows, slotTable, includeOrchestratorExec: true,
  });
  const first = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  const extraId = 'agy-ext--exec-executor-high--ctx272000';
  const extraSlot = first.models[extraId].model;
  const beforeCount = Object.keys(slotTable.readState()).length;

  rows = [row('planner', 272000), row('executor', 512000, { orchestratorContextTokens: 353000 })];
  const updated = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  assert.equal(updated.models['agy-ext--exec-executor-high'].tagDescription, undefined);
  assert.equal(limitOf(updated, 'agy-ext--exec-executor-high'), 353000);
  assert.equal(updated.models[extraId].model, extraSlot);
  assert.equal(rendererSelect(updated, 'agy-ext-planner-high', 'agy-ext-executor-high'), 'agy-ext--exec-executor-high');
  assert.equal(Object.keys(slotTable.readState()).length, beforeCount);
});

test('repeated planner context edits reuse vacated window slots without growing the slot table', () => {
  const slotTable = new SlotTable();
  let rows = [row('planner', 272000), row('executor', 512000)];
  const route = createNativeRoute({
    listConnections: () => rows, slotTable, includeOrchestratorExec: true,
  });
  const first = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  const initialSlot = first.models['agy-ext--exec-executor-high--ctx272000'].model;
  const beforeCount = Object.keys(slotTable.readState()).length;

  rows = [row('planner', 512000), row('executor', 512000)];
  const shrunk = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  assert.equal(Object.keys(slotTable.readState()).length, beforeCount);
  assert.ok(shrunk.models['agy-ext--exec-executor-high--ctx272000']);

  rows = [row('planner', 400000), row('executor', 512000)];
  const edited1 = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  assert.equal(edited1.models['agy-ext--exec-executor-high--ctx400000'].model, initialSlot);
  assert.equal(edited1.models['agy-ext--exec-executor-high--ctx272000'], undefined);
  assert.equal(Object.keys(slotTable.readState()).length, beforeCount);

  rows = [row('planner', 300000), row('executor', 512000)];
  const edited2 = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  assert.equal(edited2.models['agy-ext--exec-executor-high--ctx300000'].model, initialSlot);
  assert.equal(edited2.models['agy-ext--exec-executor-high--ctx400000'], undefined);
  assert.equal(Object.keys(slotTable.readState()).length, beforeCount);
});

test('official slot reclamation drops retained windows silently and removing a connection clears window state', () => {
  const slotTable = new SlotTable();
  let rows = [row('p1', 272000), row('p2', 200000), row('executor', 512000)];
  const skipped = [];
  const route = createNativeRoute({
    listConnections: () => rows, slotTable, includeOrchestratorExec: true,
    onCatalogueSkipped: variants => skipped.push(variants),
  });
  const first = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  const extraSlot = first.models['agy-ext--exec-executor-high--ctx272000'].model;
  const window0Slot = first.models['agy-ext--exec-executor-high--ctx200000'].model;
  const beforeCount = Object.keys(slotTable.readState()).length;

  rows = [row('p1', 512000), row('p2', 512000), row('executor', 512000)];
  const retained = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  assert.equal(retained.models['agy-ext--exec-executor-high--ctx272000'].model, extraSlot);
  assert.equal(retained.models['agy-ext--exec-executor-high--ctx200000'].model, window0Slot);
  skipped.length = 0;

  const reclaimed = route.rewriteCatalogue({
    models: { 'official-x': { model: extraSlot } }, agentModelSorts: [{ groups: [] }],
  });
  assert.equal(reclaimed.models['agy-ext--exec-executor-high--ctx272000'], undefined);
  assert.equal(reclaimed.models['agy-ext--exec-executor-high--ctx200000'].model, window0Slot);
  assert.equal(Object.keys(slotTable.readState()).length, beforeCount);
  assert.deepEqual(skipped.flat(), []);

  rows = [];
  const removed = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  assert.equal(Object.keys(removed.models).some(id => id.startsWith('agy-ext--exec-')), false);

  rows = [row('p1', 272000), row('executor', 512000)];
  const readded = route.rewriteCatalogue({ models: {}, agentModelSorts: [{ groups: [] }] });
  assert.ok(readded.models['agy-ext--exec-executor-high--ctx272000']);
  assert.equal(readded.models['agy-ext--exec-executor-high--ctx200000'], undefined);
});
