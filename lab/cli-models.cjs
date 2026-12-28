'use strict';

// Model catalogue and per-connection controls for the standalone CLI.
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { discoverModels } = require('./model-discovery.cjs');
const { CHATGPT, parseRows, readRows, setCliSpeedMode, speedRestriction, writeRows } = require('./cli-config.cjs');
const { withCliLock } = require('./cli-lock.cjs');
const { DEFAULT_CONTEXT_TOKENS, MODEL_PREFIX, contextTokensOf, resolveVariant } = require('./native-models.cjs');
const { probeChat } = require('./chat-probe.cjs');
const { SUBSCRIPTION_SPEEDS, subscriptionSpeed, supportsSpeed } = require('./subscription-speed.cjs');

const USAGE = 'agy-lab discover <连接 ID | chatgpt> [--add <模型>...]';
const SPEED_COMMANDS = new Map([['fast', 'fast'], ['ultra-fast', 'ultrafast']]);

// Connections that reach the same service with the same credential share one model list.
function discoveryProtocol(row) {
  return row.wireApi === 'anthropic' || row.wireApi === 'gemini' ? row.wireApi : 'openai';
}

function sourceKey(row) {
  return row.authType === 'siwc' ? CHATGPT : `${row.baseUrl}\n${row.apiKeyEnv ?? ''}\n${discoveryProtocol(row)}`;
}

function sourceFields(raw) {
  if (raw.auth === CHATGPT) return { auth: CHATGPT };
  return Object.fromEntries(['baseUrl', 'apiKeyEnv', 'wireApi', 'cacheProfile'].filter(key => raw[key] !== undefined)
    .map(key => [key, raw[key]]));
}

function sameConnection(left, right) {
  return sourceKey(left) === sourceKey(right) && left.wireApi === right.wireApi &&
    left.cacheProfile === right.cacheProfile;
}

function newId(model, taken) {
  const base = model.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'model';
  if (!taken.has(base)) return base;
  for (let index = 2; ; index++) {
    const id = base.slice(0, 12 - String(index).length) + index;
    if (!taken.has(id)) return id;
  }
}

// Desktop keeps a size the user set and replaces reported reasoning levels on every fetch.
function applyReport(raw, reported, previous = raw, report) {
  if (isDeepStrictEqual(raw.reasoningEfforts, previous.reasoningEfforts)) {
    if (reported.reasoningEfforts?.length) raw.reasoningEfforts = reported.reasoningEfforts;
    else delete raw.reasoningEfforts;
  }
  const reportedMax = [reported.providerContextTokens, reported.contextTokens].find(
    value => Number.isSafeInteger(value) && value > 0,
  );
  if (raw.contextTokens === undefined && previous.contextTokens === undefined && reportedMax !== undefined) {
    if (!contextTokensOf(reportedMax)) {
      if (report) report.push(`${raw.id}：服务上报的上下文大小 ${reportedMax} 不在 8K 到 10M 范围内，已跳过该项设置。`);
    } else if (reportedMax < DEFAULT_CONTEXT_TOKENS) {
      raw.contextTokens = reportedMax;
    }
  }
  if (reported.providerOutputTokens !== undefined && raw.providerOutputTokens === previous.providerOutputTokens) {
    raw.providerOutputTokens = reported.providerOutputTokens;
  }
  if (raw.supportsImages === undefined && typeof reported.supportsImages === 'boolean') {
    raw.supportsImages = reported.supportsImages;
  }
}

function createModelCatalog(directory, connections) {
  const configFile = path.join(directory, 'connections.json');

  async function fetchFor(row, signal) {
    const connection = await connections.getConnection(row.id, signal);
    return discoverModels(connection, signal);
  }

  async function discover(target, signal) {
    if (target === CHATGPT) {
      const apiKey = await connections.chatgptToken(signal);
      return discoverModels({ authType: 'siwc', apiKey }, signal);
    }
    const row = connections.listConnections().find(item => item.id === target);
    if (!row) throw new Error(`没有 ID 为 ${target} 的连接。` + USAGE);
    return fetchFor(row, signal);
  }

  async function add(target, models, signal) {
    const previousRows = parseRows(readRows(directory));
    const source = target === CHATGPT ? undefined : previousRows.find(row => row.id === target);
    if (target !== CHATGPT && !source) throw new Error(`没有 ID 为 ${target} 的连接。` + USAGE);
    const available = new Map((await discover(target, signal)).map(model => [model.id, model]));
    const missing = models.filter(model => !available.has(model));
    if (missing.length) throw new Error(`服务未提供这些模型：${missing.join(', ')}`);
    return withCliLock(configFile, () => {
      const values = readRows(directory);
      const current = parseRows(values);
      const index = current.findIndex(row => row.id === target);
      if (source && (index < 0 || !sameConnection(source, current[index]))) {
        throw new Error('模型连接已更改，请重新获取模型列表。');
      }
      const template = target === CHATGPT ? { auth: CHATGPT } : sourceFields(values[index]);
      const added = [];
      const taken = new Set(values.map(raw => raw.id));
      let changed = false;
      for (const model of new Set(models)) {
        const existing = current.find(row => row.model === model &&
          (source ? sameConnection(row, source) : row.authType === 'siwc'));
        if (existing) {
          added.push(existing.id);
          continue;
        }
        const raw = { id: newId(model, taken), model, ...template };
        taken.add(raw.id);
        applyReport(raw, available.get(model));
        values.push(raw);
        current.push(parseRows([raw])[0]);
        added.push(raw.id);
        changed = true;
      }
      if (changed) writeRows(directory, values);
      return added;
    }, signal);
  }

  // Updates every connection from one request per service; failures are reported per service.
  async function refresh(signal) {
    const previous = readRows(directory);
    const rows = parseRows(previous);
    const groups = new Map();
    for (const [index, row] of rows.entries()) {
      const key = sourceKey(row);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(index);
    }
    const report = [];
    const updates = new Map();
    for (const indexes of groups.values()) {
      let models;
      try {
        models = new Map((await fetchFor(rows[indexes[0]], signal)).map(model => [model.id, model]));
      } catch (error) {
        signal?.throwIfAborted();
        report.push(`${indexes.map(index => rows[index].id).join(', ')}：${error.message}`);
        continue;
      }
      for (const index of indexes) {
        const reported = models.get(rows[index].model);
        if (reported) updates.set(rows[index].id, { row: rows[index], raw: previous[index], reported });
        else report.push(`${rows[index].id}：服务未列出模型 ${rows[index].model}`);
      }
    }
    if (!updates.size) return report;
    await withCliLock(configFile, () => {
      const values = readRows(directory);
      const current = parseRows(values);
      let changed = false;
      for (const [index, row] of current.entries()) {
        const update = updates.get(row.id);
        if (update && row.model === update.row.model && sameConnection(row, update.row)) {
          const before = structuredClone(values[index]);
          applyReport(values[index], update.reported, update.raw, report);
          if (!isDeepStrictEqual(values[index], before)) changed = true;
        }
      }
      if (changed) writeRows(directory, values);
    }, signal);
    return report;
  }

  return { discover, add, refresh };
}

function describeModel({ id, reasoningEfforts, contextTokens }) {
  return [id, reasoningEfforts?.join('/') ?? '', contextTokens ? `${Math.round(contextTokens / 1000)}K` : '']
    .join('\t').trimEnd();
}

async function runDiscoverCommand(args, catalog, print = console.log) {
  const [target, flag, ...models] = args;
  if (!target || target.startsWith('-')) throw new Error(USAGE);
  if (flag === undefined) {
    for (const model of await catalog.discover(target)) print(describeModel(model));
    return;
  }
  if (flag !== '--add' || !models.length) throw new Error(USAGE);
  const added = await catalog.add(target, models);
  print(`已添加：${added.map(id => 'agy-ext-' + id).join(', ')}`);
}

function speedStatus(row, { field, label }, enabled) {
  if (enabled) return `提供普通版和 ${label} 版`;
  const otherEnabled = SUBSCRIPTION_SPEEDS.some(other => other.field !== field && row[other.field]);
  return otherEnabled ? `不提供 ${label} 版` : '仅提供普通版';
}

async function runSpeedCommand([command, target, action, ...extra], directory, connections, print = console.log) {
  const speed = subscriptionSpeed(SPEED_COMMANDS.get(command));
  if (!speed) return false;
  const { id: serviceTier, field, label } = speed;
  if (!target || extra.length || (action !== undefined && !['on', 'off', 'test'].includes(action))) {
    const cost = command === 'fast' ? '可能产生 API 费用或消耗订阅额度' : '消耗订阅额度';
    throw new Error(`用法：agy-lab ${command} <模型 ID> [on|off|test]。test 会发起一次 ${label} 请求，${cost}。`);
  }
  const rows = connections.listConnections();
  const modelId = target.startsWith(MODEL_PREFIX) ? target : MODEL_PREFIX + target;
  const variant = resolveVariant(modelId, rows);
  const id = variant?.connectionId ?? modelId.slice(MODEL_PREFIX.length);
  const row = rows.find(item => item.id === id);
  if (!row) throw new Error('找不到模型连接。请运行 agy-lab models 查看模型 ID。');
  if (!supportsSpeed(row, field)) throw new Error(`${label} 模式${speedRestriction(field)}`);
  if (action === 'test') {
    const signal = AbortSignal.timeout(60000);
    const connection = await connections.getConnection(id, signal);
    print(await probeChat(connection, signal, { reasoningEffort: variant?.effort, serviceTier }));
  } else if (action === undefined) {
    print(`${row.model}：${speedStatus(row, speed, row[field])}。`);
  } else {
    const enabled = action === 'on';
    await setCliSpeedMode(directory, id, field, enabled);
    const cost = row.authType === 'siwc' ? '会消耗更多订阅额度' : '可能产生更高的 API 费用';
    const warning = enabled ? `；选用 ${label} 版${cost}` : '';
    print(`${row.model}：新启动的 CLI 会话将${speedStatus(row, speed, enabled)}${warning}。`);
  }
  return true;
}

module.exports = { createModelCatalog, runDiscoverCommand, runSpeedCommand };
