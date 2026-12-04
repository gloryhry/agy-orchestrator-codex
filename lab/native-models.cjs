'use strict';

// Registers saved external connections in the language server's model catalogue.
// Each family has one model per reasoning effort, bound to a placeholder enum. Bindings
// are persisted so the same selection keeps its enum across restarts.
const fs = require('node:fs');
const path = require('node:path');
const { effortsFor } = require('./reasoning.cjs');
const { SUBSCRIPTION_SPEEDS } = require('./subscription-speed.cjs');

const MODEL_PREFIX = 'agy-ext-';
const SLOT_FIRST = 1200;
const SLOT_LAST = 1650;
// A connection's context size is the point where the language server compacts the history.
// The host compacts at maxTokens - max(maxOutputTokens, HOST_OUTPUT_RESERVE), so the catalogue
// declares that much more. Platform builds lift the host's 256K cap (scripts/bundle_context.py).
const DEFAULT_CONTEXT_TOKENS = 512000;
const MIN_CONTEXT_TOKENS = 8000;
const MAX_CONTEXT_TOKENS = 10000000;
const OUTPUT_TOKENS = 32768;
const HOST_OUTPUT_RESERVE = 40000;
// OpenAI lists 128K output for GPT-5 and later (GPT-6.2 Sol/Astra checked 2026-11-26).
const GPT_OUTPUT_TOKENS = 128000;

function outputTokensFor(connection, contextTokens) {
  const limit = /^gpt-([5-9]|\d{2,})/i.test(connection.model) ? GPT_OUTPUT_TOKENS : OUTPUT_TOKENS;
  return Math.min(limit, Math.floor(contextTokens / 2));
}

function groupId(connection) {
  return MODEL_PREFIX + connection.id.replace(/-/g, '').slice(0, 12);
}

function title(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function groupsFor(connection) {
  if (connection.reviewOnly) return [];
  const group = groupId(connection);
  // The picker groups models into families by display name; the host keeps the same model
  // from two providers apart.
  const label = connection.label ?? `${connection.model} · ${connection.authType === 'siwc' ? 'ChatGPT 订阅' : new URL(connection.baseUrl).host}`;
  const efforts = effortsFor(connection);
  const contextTokens = connection.contextTokens || DEFAULT_CONTEXT_TOKENS;
  const base = { connectionId: connection.id, contextTokens, outputTokens: outputTokensFor(connection, contextTokens) };

  // Keep the effort suffix last so the host can match its variant to the family.
  function family(group, label, serviceTier) {
    const model = serviceTier ? { ...base, serviceTier } : base;
    const variants = efforts.length ? efforts.map(effort => ({
      id: `${group}-${effort}`, label: `${label} (${title(effort)})`, ...model, effort,
    })) : [{ id: group, label, ...model }];
    return { group, label, variants };
  }

  const groups = [family(group, label)];
  if (connection.authType === 'siwc') {
    for (const speed of SUBSCRIPTION_SPEEDS) {
      if (connection[speed.field] === true) groups.push(family(`${group}-${speed.id}`, `${label} ${speed.label}`, speed.id));
    }
  }
  return groups;
}

function variantsFor(connection) {
  return groupsFor(connection).flatMap(group => group.variants);
}

class SlotTable {
  constructor(file) {
    this.file = file;
    this.state = {};
  }

  readState() {
    if (!this.file) return this.state;
    return fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
  }

  saveState(state) {
    if (!this.file) {
      this.state = state;
      return;
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
  }

  assign(ids, reserved) {
    const { officialSlots = [], ...bindings } = this.readState();
    const official = new Set(officialSlots);
    for (const slot of reserved) {
      if (slot >= SLOT_FIRST && slot <= SLOT_LAST) official.add(slot);
    }
    // Native preferences store enums, so retired slots must not point to a different Lab variant.
    const taken = new Set([...official, ...Object.values(bindings)]);
    const active = {};
    let changed = official.size !== officialSlots.length;
    let free = SLOT_FIRST;
    for (const id of ids) {
      const saved = bindings[id];
      if (saved !== undefined && !official.has(saved)) {
        active[id] = saved;
        continue;
      }
      while (taken.has(free)) free++;
      if (free > SLOT_LAST) continue;
      active[id] = bindings[id] = free;
      taken.add(free++);
      changed = true;
    }
    if (changed) this.saveState({ ...bindings, officialSlots: [...official] });
    return active;
  }
}

function placeholderNumber(value) {
  const match = /^MODEL_PLACEHOLDER_M(\d+)$/.exec(value || '');
  return match ? Number(match[1]) : undefined;
}

function catalogueEntry(variant, slot) {
  return {
    displayName: variant.label,
    model: `MODEL_PLACEHOLDER_M${slot}`,
    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
    modelProvider: 'MODEL_PROVIDER_GOOGLE',
    supportsImages: false,
    supportsThinking: Boolean(variant.effort),
    recommended: true,
    maxTokens: variant.contextTokens + Math.max(variant.outputTokens, HOST_OUTPUT_RESERVE),
    maxOutputTokens: variant.outputTokens,
    quotaInfo: { remainingFraction: 1 },
  };
}

// Adds the external models to a fetchAvailableModels response. Families whose ids clash
// with official models are skipped rather than overriding the official entry.
function injectCatalogue(catalogue, connections, slotTable) {
  const official = catalogue.models || {};
  const reserved = Object.values(official).map(entry => placeholderNumber(entry.model)).filter(Number.isInteger);
  const groups = connections.flatMap(groupsFor).filter(group => {
    const clash = group.variants.some(variant => variant.id in official) || group.group in (catalogue.groupedModels || {});
    if (clash) console.error(`外部模型 ${group.label} 与官方模型重名，已跳过。`);
    return !clash;
  });
  const requested = groups.flatMap(group => group.variants);
  const slots = slotTable.assign(requested.map(variant => variant.id), reserved);
  const variants = requested.filter(variant => Object.hasOwn(slots, variant.id));
  const skipped = requested.filter(variant => !Object.hasOwn(slots, variant.id));
  if (skipped.length) {
    console.error(`外部模型编号已用完，已跳过：${skipped.map(({ id, label }) => `${label} [${id}]`).join('、')}`);
  }
  const ids = variants.map(variant => variant.id);
  if (!variants.length) return { catalogue, variants: new Map(), skipped };
  const models = { ...official };
  for (const variant of variants) models[variant.id] = catalogueEntry(variant, slots[variant.id]);
  const groupedModels = { ...catalogue.groupedModels };
  for (const group of groups) {
    const efforts = group.variants.filter(variant => variant.effort && Object.hasOwn(slots, variant.id))
      .map(variant => variant.effort);
    if (efforts.length) {
      groupedModels[group.group] = {
        displayName: group.label,
        supportedThinkingLevels: efforts.map(effort => ({ thinkingSuffix: effort, thinkingDisplayName: title(effort) })),
      };
    }
  }
  // The picker shows only the first group of the Recommended sort. Orchestrator-only models go
  // into a trailing group: the role menus read the whole model list, not that group.
  const orchestratorOnly = new Set(connections.filter(item => item.orchestratorOnly).map(item => item.id));
  const hiddenIds = variants.filter(item => orchestratorOnly.has(item.connectionId)).map(item => item.id);
  const listedIds = ids.filter(id => !hiddenIds.includes(id));
  const hiddenGroups = hiddenIds.length ? [{ modelIds: hiddenIds }] : [];
  const agentModelSorts = (catalogue.agentModelSorts || []).map(sort => {
    const [first, ...rest] = sort.groups || [];
    return { ...sort, groups: [{ ...first, modelIds: [...(first?.modelIds || []), ...listedIds] }, ...rest, ...hiddenGroups] };
  });
  return {
    catalogue: { ...catalogue, models, groupedModels, agentModelSorts },
    variants: new Map(variants.map(variant => [variant.id, variant])),
    skipped,
  };
}

function resolveVariant(modelId, connections) {
  if (!modelId?.startsWith(MODEL_PREFIX)) return undefined;
  for (const connection of connections) {
    const variant = variantsFor(connection).find(item => item.id === modelId);
    if (variant) return variant;
  }
  return undefined;
}

// Returns a usable context size, or undefined when `value` is not one.
function contextTokensOf(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= MIN_CONTEXT_TOKENS && number <= MAX_CONTEXT_TOKENS ? number : undefined;
}

module.exports = {
  DEFAULT_CONTEXT_TOKENS, MODEL_PREFIX, SlotTable, contextTokensOf, groupsFor, injectCatalogue, resolveVariant, variantsFor,
};
