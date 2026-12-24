'use strict';

// Global subagent model policy stored in the Lab userData directory.
// Desktop main-process IPC, the Cloud Code proxy experiment rewriter, and the renderer
// all read the same normalized schema without Electron imports here.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ORCHESTRATOR_EXEC_PREFIX, variantsFor } = require('./native-models.cjs');

const FILE_NAME = 'subagent-models.json';
const ORCHESTRATOR_ROW = /^gemini-pro-orchestrator(?:-|$)/;
const INVALID_MODEL_ENUMS = new Set(['MODEL_UNSPECIFIED']);

function defaultPolicy() {
  return { enabled: false, allowInherit: false, models: [] };
}

function isExcludedModelId(id) {
  return typeof id !== 'string' || !id.trim() ||
    id.startsWith(ORCHESTRATOR_EXEC_PREFIX) || ORCHESTRATOR_ROW.test(id);
}

function normalizePolicy(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const seen = new Set();
  const models = [];
  for (const item of Array.isArray(input.models) ? input.models : []) {
    const id = typeof item === 'string' ? item : item?.id;
    if (isExcludedModelId(id)) continue;
    const key = id.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    const rawLabel = typeof item === 'object' && item?.label != null ? String(item.label).trim() : '';
    models.push({ id: key, label: rawLabel || key });
  }
  return {
    enabled: input.enabled === true,
    allowInherit: input.allowInherit === true,
    models,
  };
}

function validatePolicy(policy) {
  if (policy.enabled && !policy.allowInherit && !policy.models.length) {
    throw new Error('启用子代理模型限制时，请至少勾选一个模型或开启「允许跟随主代理」。');
  }
  return policy;
}

function policyFile(userDataDir) {
  return path.join(userDataDir, FILE_NAME);
}

function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function readSubagentPolicy(userDataDir) {
  const file = policyFile(userDataDir);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return defaultPolicy();
    console.warn(`[agy-lab] 无法读取子代理模型策略（${error?.code || error?.message || error}），使用默认设置。`);
    return defaultPolicy();
  }
  try {
    return normalizePolicy(JSON.parse(text));
  } catch {
    console.warn('[agy-lab] 子代理模型策略文件格式无效，使用默认设置。');
    return defaultPolicy();
  }
}

function writeSubagentPolicy(userDataDir, input) {
  const policy = validatePolicy(normalizePolicy(input));
  writeFileAtomic(policyFile(userDataDir), JSON.stringify(policy, null, 2) + '\n');
  return policy;
}

function extractCatalogueModels(catalogue, connections = []) {
  const officialAndCatalogue = new Map();
  const modelEntries = catalogue?.models && typeof catalogue.models === 'object' ? catalogue.models : {};
  const orderedIds = [];
  const seen = new Set();
  const addId = id => {
    if (typeof id !== 'string' || !id || seen.has(id)) return;
    seen.add(id);
    orderedIds.push(id);
  };
  for (const sort of Array.isArray(catalogue?.agentModelSorts) ? catalogue.agentModelSorts : []) {
    for (const group of Array.isArray(sort?.groups) ? sort.groups : []) {
      for (const id of Array.isArray(group?.modelIds) ? group.modelIds : []) addId(id);
    }
  }
  for (const id of Object.keys(modelEntries)) addId(id);

  for (const id of orderedIds) {
    if (isExcludedModelId(id)) continue;
    const entry = modelEntries[id];
    if (entry && typeof entry === 'object') {
      if (entry.disabled === true || entry.orchestratorOnly === true) continue;
      if (INVALID_MODEL_ENUMS.has(entry.model) || INVALID_MODEL_ENUMS.has(id)) continue;
    }
    const label = String(entry?.displayName || entry?.label || id).trim() || id;
    officialAndCatalogue.set(id, { id, label });
  }

  const result = [];
  const added = new Set();
  const push = (id, label, group) => {
    if (isExcludedModelId(id) || added.has(id)) return;
    added.add(id);
    result.push({ id, label: String(label || id).trim() || id, group });
  };

  for (const [id, item] of officialAndCatalogue) {
    push(id, item.label, id.startsWith('agy-ext-') ? 'api' : 'official');
  }

  for (const connection of Array.isArray(connections) ? connections : []) {
    if (!connection || connection.orchestratorOnly === true) continue;
    const group = connection.authType === 'siwc' ? 'siwc' : 'api';
    let variants = [];
    try {
      variants = variantsFor(connection);
    } catch {
      continue;
    }
    for (const variant of variants) {
      if (!variant?.id) continue;
      push(variant.id, variant.label || variant.id, group);
    }
  }

  // Refine catalogue agy-ext-* group classification when a matching connection exists.
  const variantGroups = new Map();
  for (const connection of Array.isArray(connections) ? connections : []) {
    if (!connection || connection.orchestratorOnly === true) continue;
    const group = connection.authType === 'siwc' ? 'siwc' : 'api';
    try {
      for (const variant of variantsFor(connection)) {
        if (variant?.id) variantGroups.set(variant.id, group);
      }
    } catch { /* ignored */ }
  }
  return result.map(item => ({
    ...item,
    group: item.group === 'official' ? 'official' : (variantGroups.get(item.id) || item.group),
  }));
}

function applySubagentPolicyToExperiments(document, policy) {
  const active = policy && typeof policy === 'object' ? normalizePolicy(policy) : null;
  if (!active || !active.enabled) return document;
  if (!document || !Array.isArray(document.flags)) return document;
  const flag = document.flags.find(item => item?.name === 'invoke-subagent-config');
  if (!flag || typeof flag.stringValue !== 'string') return document;
  try {
    const parsed = JSON.parse(flag.stringValue);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      parsed.always_inherit_model = false;
      delete parsed.model_options;
      delete parsed.modelOptions;
      flag.stringValue = JSON.stringify(parsed);
    }
  } catch { /* leave malformed experiment string untouched */ }
  return document;
}

module.exports = {
  FILE_NAME,
  applySubagentPolicyToExperiments,
  defaultPolicy,
  extractCatalogueModels,
  normalizePolicy,
  readSubagentPolicy,
  validatePolicy,
  writeSubagentPolicy,
};
