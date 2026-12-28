'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

const source = fs.readFileSync(require.resolve('../scripts/powertools_speed_ui.js'), 'utf8');
const h = (type, props, ...children) => ({ type, props, children });
const find = (node, predicate) => {
  if (!node?.children) return [];
  return [...(predicate(node) ? [node] : []), ...node.children.flatMap(child => find(child, predicate))];
};
const byId = (node, id) => find(node, item => item.props?.['data-testid'] === id);
function text(node) {
  if (node?.children) return node.children.map(text).filter(Boolean).join(' ');
  return typeof node === 'string' ? node : '';
}

function render(node) {
  if (typeof node?.type === 'function') return render(node.type({ ...node.props, children: node.children }));
  if (!node?.children) return node;
  const siblingKeys = new Set();
  for (const child of node.children) {
    if (child?.props?.key == null) continue;
    const key = String(child.props.key);
    assert.ok(!siblingKeys.has(key), `Duplicate sibling key: ${JSON.stringify(key)}`);
    siblingKeys.add(key);
  }
  return { ...node, children: node.children.map(render).filter(Boolean) };
}

function createCard({ models, selected = null, Date, expanded = false }) {
  const sandbox = Date ? { Date } : {};
  runInNewContext(source, sandbox);
  let firstHook = true;
  function useState(initial) {
    if (firstHook) {
      firstHook = false;
      return [selected, () => {}];
    }
    const value = typeof initial === 'function' ? initial() : initial;
    return [value === false ? expanded : value, () => {}];
  }
  const helpers = {
    h, R: { Fragment: 'fragment', useState },
    t: value => value, uiText: (_, english) => english, tokens: String, formatLatency: n => `${n} ms`,
    moneyText: n => `$${n.toFixed(2)}`, duration: String, language: 'zh-CN',
    ChevronIcon: () => h('svg'), k0: ({ trigger, children }) => h('section', null, trigger, ...children),
    row: (label, value, key) => h('div', { 'data-testid': key }, label, value),
  };
  const args = {
    liveData: { labSpeed: { models, recentCalls: [executor.recentCalls[0]], overall } },
    labCompactBadge: h('span', { 'data-testid': 'session-compacted' }, 'Session compactions'),
    stepCache: h('span', { 'data-testid': 'step-cache' }, 'Step cache'),
    subagentSummary: h('span', { 'data-testid': 'subagents' }, 'Subagents'),
    subagentContexts: h('span', { 'data-testid': 'subagent-contexts' }, 'Subagent contexts'), helpers,
  };
  return sandbox.__agyLabSpeedCard(args);
}

function renderCard(options) {
  return render(createCard(options));
}

const planner = {
  key: 'planner', fullName: 'Full Planning Model', shortName: 'Planner', role: 'planner', calls: 2, active: true,
  costUsd: 0.12, totals: { totalTokens: 6000, outputTokens: 200, cacheHitPercent: 25 },
  speed: { tps: 105, lastTps: 120, peakTps: 130, ttftMs: 350, mode: 'streaming',
    history: [{ idx: 1, tps: 90, outputTokens: 88 }, { idx: 2, tps: 120, outputTokens: 112 }] },
  context: { usedTokens: 2500, maxTokens: 10000, usedPercent: 25, compactions: 2 },
  recentCalls: [{ idx: 1, timestampMs: +new Date(2026, 0, 15, 13, 5), cacheHitPercent: 25 }],
};
const executor = {
  ...planner, key: 'executor', fullName: 'Full Execution Model', shortName: 'Runner', role: 'executor', calls: 1, active: false,
  source: 'Custom', isExternal: true, costUsd: null, unpricedCalls: 1, totals: { totalTokens: 8000, outputTokens: 440 },
  speed: { tps: 25, mode: 'effective' }, context: { usedTokens: 6000, maxTokens: 10000, usedPercent: 60 },
  recentCalls: [{ idx: 51, shortName: 'Runner', cacheHitPercent: 10 }],
};
const overall = {
  cost: { totalUsd: 1.23, unpricedCalls: 1 }, totals: { totalTokens: 18000, outputTokens: 1000, cacheHitPercent: 60, turnCount: 4, stepCount: 8 },
  speed: { tps: 40, history: [{ idx: 51, tps: 40 }], ttftMs: 910 }, context: { usedPercent: 78 },
};

test('all models: fixed All, model comparison, cumulative usage and subagents without mixed model metrics', () => {
  const card = renderCard({ models: [planner, executor], expanded: true });
  const [switcher] = byId(card, 'agy-lab-model-switcher');
  assert.equal(text(switcher.children[0]), 'All');
  assert.equal(switcher.children[0].props['aria-pressed'], true);
  const [planningTab] = switcher.children[1].children;
  assert.equal(text(planningTab), 'Plan Planner');
  assert.equal(planningTab.props['data-pt-tip'], 'Full Planning Model · Plan · 2 requests · Median 105 tok/s · Context 2500 / 10000 (25%) · Compactions: 2');
  const [overview] = byId(card, 'agy-lab-model-breakdown');
  const entries = find(overview, item => item.type === 'button');
  assert.equal(entries.length, 2);
  assert.equal(typeof entries[1].props.onClick, 'function');
  assert.equal(find(entries[0], item => item.props?.className === 'agy-lab-model-active')[0].props['data-active'], true);
  assert.equal(find(entries[1], item => item.props?.className === 'agy-lab-model-active')[0].props['data-active'], false);
  assert.match(text(entries[0]), /Plan · Native · 2 reqs.*Context 25%.*\$0\.12.*105 tok\/s/);
  assert.match(text(entries[1]), /Exec · Custom · 1 reqs.*Context 60%.*8000 tok.*~25 tok\/s/);
  assert.equal(byId(overview, 'agy-lab-model-context')[1].children[0].children[0].props.style.width, '60%');
  for (const id of ['agy-lab-speed-gauges', 'agy-throughput-sparkline', 'agy-lab-context-used', 'agy-lab-speed-ttft', 'latest', 'peak']) {
    assert.equal(byId(card, id).length, 0, id);
  }
  assert.match(text(byId(card, 'tokens')[0]), /18000/);
  assert.match(text(byId(card, 'agy-stats-cost-row')[0]), /\$1\.23/);
  assert.match(text(byId(card, 'agy-lab-cache-calls')[0]), /#51 · Runner/);
  assert.equal(byId(card, 'turns').length, 1);
  assert.equal(byId(card, 'step-cache').length, 1);
  assert.equal(byId(card, 'subagents').length, 1);
  assert.equal(byId(card, 'subagent-contexts').length, 1);
  assert.equal(byId(card, 'session-compacted').length, 1);
});

test('selected model: own gauge, history, context, usage and locale-aware cache details only', () => {
  const formats = [];
  class FixtureDate extends Date {
    toLocaleTimeString(language, options) {
      formats.push({ language, hour12: options.hour12 });
      return super.toLocaleTimeString(language, options);
    }
  }
  const card = renderCard({ models: [planner, executor], selected: 'planner', Date: FixtureDate, expanded: true });
  const [gauge] = byId(card, 'agy-lab-speed-gauge');
  assert.match(text(gauge), /105 tok\/s Median speed/);
  assert.match(gauge.props['data-pt-tip'], /Median 105 tok\/s · Latest 120 tok\/s · Peak 130 tok\/s/);
  assert.equal(find(gauge, item => item.type === 'g' && item.props.transform.startsWith('rotate(')).length, 1);
  const [contextGauge] = byId(card, 'agy-lab-context-gauge');
  assert.equal(text(contextGauge), '25% Context');
  assert.match(contextGauge.props['data-pt-tip'], /Available 7500/);
  const [plot] = byId(card, 'agy-spark-svg');
  assert.equal(find(plot, item => item.type === 'linearGradient').length, 1);
  assert.equal(find(plot, item => item.props?.strokeDasharray === '3 3').length, 1);
  assert.equal(typeof plot.props.onMouseMove, 'function');
  assert.match(text(byId(card, 'agy-lab-context-used')[0]), /2500 \/ 10000/);
  assert.equal(byId(card, 'agy-lab-context-used')[0].props['data-pt-tip'], 'Compactions: 2');
  assert.match(text(byId(card, 'agy-lab-context-available')[0]), /7500/);
  assert.match(text(byId(card, 'agy-lab-speed-ttft')[0]), /350 ms/);
  assert.match(text(byId(card, 'latest')[0]), /120 tok\/s/);
  assert.match(text(byId(card, 'peak')[0]), /130 tok\/s/);
  assert.match(text(byId(card, 'tokens')[0]), /6000/);
  const [cache] = byId(card, 'agy-lab-cache-calls');
  assert.equal(cache.children[0].props.key, 1);
  assert.equal(text(cache.children[0]), '13:05:00 25%');
  assert.deepEqual(formats, [{ language: 'zh-CN', hour12: false }]);
  assert.equal(byId(card, 'step-cache').length, 1);
  for (const id of ['agy-lab-model-breakdown', 'subagents', 'subagent-contexts', 'turns', 'session-compacted']) assert.equal(byId(card, id).length, 0, id);
});

test('one model: model metrics plus whole-session totals and subagents, without a model switcher', () => {
  const card = renderCard({ models: [planner] });
  assert.equal(byId(card, 'agy-lab-model-switcher').length, 0);
  assert.equal(byId(card, 'agy-lab-model-breakdown').length, 0);
  assert.match(text(byId(card, 'agy-lab-speed-gauge')[0]), /105 tok\/s/);
  assert.match(text(byId(card, 'agy-lab-context-gauge')[0]), /25%/);
  assert.match(text(byId(card, 'tokens')[0]), /18000/);
  assert.equal(byId(card, 'step-cache').length, 1);
  assert.equal(byId(card, 'subagents').length, 1);
  assert.equal(byId(card, 'subagent-contexts').length, 1);
});

test('model and usage metrics have distinct sibling keys that reset on model switch', () => {
  function metricKeys(options) {
    const { children } = createCard(options);
    return ['ModelMetrics', 'UsageMetrics'].map(name => {
      const key = children.find(child => child?.type?.name === name)?.props.key;
      assert.equal(typeof key, 'string', `${name} should have a key`);
      return key;
    });
  }

  const single = metricKeys({ models: [planner] });
  const models = [planner, executor];
  const planning = metricKeys({ models, selected: planner.key });
  const execution = metricKeys({ models, selected: executor.key });
  for (const [metrics, usage] of [single, planning, execution]) assert.notEqual(metrics, usage);
  assert.notEqual(planning[0], execution[0]);
  assert.notEqual(planning[1], execution[1]);
});

test('context ring and usage bar share utilization thresholds and omit unknown progress', () => {
  for (const [maxTokens, usedPercent, color] of [
    [1000, 69, 'var(--agy-lab-chart)'], [1000, 70, 'var(--warning)'], [1000, 90, 'var(--error)'], [null, 90, undefined],
  ]) {
    const card = renderCard({ models: [{ ...planner, context: { maxTokens, usedTokens: 800, usedPercent } }] });
    const [ring] = byId(card, 'agy-lab-context-gauge');
    const [fill] = find(ring, item => item.props?.pathLength === 100);
    const [bar] = find(card, item => item.props?.className === 'agy-lab-model-track');
    assert.equal(fill?.props.stroke, color);
    assert.equal(bar?.children[0].props.style.background, color);
    if (!maxTokens) assert.match(text(ring), /— Context/);
  }
});

test('composer uses the most recent sample before averages and telemetry fallbacks', () => {
  const sandbox = {};
  runInNewContext(source, sandbox);
  const composer = sandbox.__agyLabComposerSpeed;
  const data = { labSpeed: { models: [], overall: {} }, telemetry: { latestTps: 35, tps: 25 } };
  const { labSpeed } = data;
  assert.equal(composer.resolve(data).tps, 35);
  labSpeed.overall.speed = { tps: 60, mode: 'streaming' };
  assert.equal(composer.resolve(data).tps, 60);
  labSpeed.overall.speed.history = [{ tps: 70 }, { tps: 80 }];
  assert.equal(composer.resolve(data).tps, 80);
  labSpeed.overall.speed.lastTps = 95;
  assert.equal(composer.resolve(data).tps, 95);
  labSpeed.models = [{ ...executor, active: true, speed: { ...executor.speed, history: [{ tps: 20 }] } }, { ...planner, active: false }];
  const info = composer.resolve(data);
  assert.equal(info.dual.map(model => model.tps).join('/'), '120/20');
  assert.equal(info.iconTps, 20);
  assert.equal(composer.tooltip(info, (_, english) => english), 'Plan Planner: 120 tok/s (median 105 tok/s) · Exec Runner: ~20 tok/s (median ~25 tok/s)');
  const signature = composer.signature(data);
  labSpeed.models[0].speed.history[0].tps = 21;
  assert.notEqual(composer.signature(data), signature);
});
