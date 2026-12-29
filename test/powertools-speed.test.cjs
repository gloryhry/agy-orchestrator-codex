'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const powertoolsSource = path.join(root, 'build', 'source', 'agy-powertools');
const planner = 'Gemini 4 Neon (High)';
const executor = 'gpt-6.2-sol · ChatGPT 订阅 (High)';
const spaced = 'Local Model 7B · local.example (Low)';
const generation = (outputTokens, streamingMs, ttftMs, extra) => ({ outputTokens, streamingMs, ttftMs, ...extra });

function mixedCalls() {
  return [
    generation(200, 5000, 9000, { model: planner, role: 'planner' }),
    generation(400, 8000, 1000, { model: executor, role: 'execution' }),
    generation(1000, 1000, 49000, { model: executor, role: 'execution' }),
    generation(100, 300, 1000, { model: executor, role: 'execution' }),
    generation(19, 500, 5000, { model: executor, role: 'execution' }),
    generation(400, null, null, { model: spaced, durationMs: 20000 }),
    generation(5000, 1000, 1000, { kind: 'checkpoint' }),
  ];
}

test('uses per-request arithmetic mean for recent qualified streaming calls without whole-request time or buffered tails', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const result = analyzePureStreamSpeed(mixedCalls());
  assert.equal(result.mode, 'streaming');
  assert.equal(result.tps, 45); // Mean of [40, 50], not duration-weighted.
  assert.equal(result.peakTps, 50);
  assert.equal(result.lastTps, null);
  assert.deepEqual(result.history.map(({ idx, tps, model }) => [idx, tps, model]), [[1, 40, planner], [2, 50, executor]]);
  const recent = analyzePureStreamSpeed([generation(900, 1000, 1000), ...Array.from({ length: 20 }, () => generation(40, 1000, 1000))]);
  assert.equal(recent.tps, 40);
  assert.equal(recent.sampleCount, 20);
  assert.equal(recent.history[0].idx, 2);
});

test('a display peak does not discard otherwise qualified faster samples', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const result = analyzePureStreamSpeed([
    generation(120, 3000, 500),
    ...Array.from({ length: 5 }, () => generation(120, 2000, 500)),
  ]);
  assert.deepEqual([result.tps, result.lastTps, result.peakTps, result.sampleCount], [56.7, 60, 60, 6]);
});

test('session speed rejects extreme outliers within a model without dropping a genuinely faster model', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const slow = Array.from({ length: 4 }, () => generation(120, 3000, 500, { model: planner }));
  const fast = generation(450, 3000, 500, { model: executor });
  const calls = [...slow, fast];
  const shared = analyzePureStreamSpeed(calls);
  const options = { peakGroup: request => request.model };
  // 150 tok/s is 3.75x of 40 tok/s (below 4x non-tail fence), so it is retained.
  assert.deepEqual([shared.peakTps, shared.tps], [150, 62]);
  const grouped = analyzePureStreamSpeed(calls, options);
  assert.deepEqual([grouped.peakTps, grouped.tps], [150, 62]);
  const outlier = generation(2700, 3000, 500, { model: planner });
  const endToEnd = generation(2000, null, null, { model: spaced, durationMs: 1000 });
  const mixed = analyzePureStreamSpeed([...slow, outlier, fast, endToEnd], options);
  // Extreme 900 tok/s glitch in planner ([40, 40, 40, 40, 900]) is rejected; 5 valid calls remain.
  assert.deepEqual([mixed.peakTps, mixed.tps], [150, 62]);
});

test('a brief output burst after a long first-token wait cannot inflate streaming speed', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const result = analyzePureStreamSpeed([
    generation(200, 4000, 500, { model: planner }),
    generation(800, 1600, 10000, { model: planner }),
  ]);
  assert.equal(result.mode, 'streaming');
  assert.deepEqual([result.peakTps, result.tps, result.lastTps], [50, 50, null]);
  assert.deepEqual(result.history.map(({ idx, tps }) => [idx, tps]), [[1, 50]]);
});

test('short-stream fallback still rejects tiny outputs; end-to-end needs whole-request time', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const short = analyzePureStreamSpeed([generation(30, 120, 2500), generation(19, 300, 1500)]);
  assert.deepEqual([short.mode, short.tps, short.sampleCount, short.lastTps], ['streaming', 250, 1, null]);
  const tail = analyzePureStreamSpeed([generation(1000, 1000, 49000)]);
  assert.deepEqual([tail.mode, tail.tps, tail.lastDurationMs], ['effective', 20, 50000]);
  const burst = analyzePureStreamSpeed([generation(100, 50, 5000)]);
  assert.deepEqual([burst.mode, burst.tps, burst.lastDurationMs], ['effective', 19.8, 5050]);
  const noTiming = analyzePureStreamSpeed([generation(100, 50, null, { durationMs: 50 })]);
  assert.deepEqual([noTiming.mode, noTiming.tps], ['unavailable', null]);
});

test('keeps qualified fast short-streams in history alongside slower streaming calls', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const calls = [
    ...Array.from({ length: 2 }, () => generation(560, 700, 800, { model: executor })),
    ...Array.from({ length: 20 }, () => generation(160, 200, 800, { model: executor })),
  ];
  const result = analyzePureStreamSpeed(calls);
  assert.equal(result.mode, 'streaming');
  assert.equal(result.sampleCount, 20);
  assert.equal(result.history.length, 20);
  assert.equal(result.tps, 800);
  assert.equal(result.lastTps, 800);
});

test('a couple of slow stalls on a fast model do not discard normal calls while true spikes stay rejected', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const normal = [
    ...Array.from({ length: 10 }, () => generation(200, 250, 3000, { model: executor })),
    ...Array.from({ length: 10 }, () => generation(960, 1200, 3000, { model: executor })),
  ];
  const stalls = Array.from({ length: 2 }, () => generation(500, 3500, 3000, { model: executor }));
  const result = analyzePureStreamSpeed([...normal, ...stalls, generation(500, 100, 3000, { model: executor })]);
  assert.equal(result.mode, 'streaming');
  assert.equal(result.sampleCount, 20);
  assert.equal(result.history.length, 20);
  assert.equal(result.history.filter(point => point.tps === 800).length, 18);
  assert.equal(result.tps, 734.3);
});

test('a short tail burst on a slow model is still rejected when only medium calls exist', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const result = analyzePureStreamSpeed([
    generation(100, 2000, 5000, { model: planner }),
    generation(100, 2000, 5000, { model: planner }),
    generation(100, 200, 5000, { model: planner }),
  ]);
  assert.equal(result.mode, 'streaming');
  assert.equal(result.sampleCount, 2);
  assert.deepEqual(result.history.map(point => point.tps), [50, 50]);
  assert.equal(result.tps, 50);
});

test('flash mixed short and long streams are not dragged below their median or filtered as spikes', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  // Reproduces 16 fast short/medium calls (220-410 tok/s) alongside 4 slow long calls (130-195 tok/s).
  const calls = [
    generation(400, 1700, 5100), // #1: 235.3
    generation(120, 430, 800), // #2: 279.1
    generation(330, 1340, 1200), // #3: 246.3
    generation(280, 1300, 1400), // #4: 215.4
    generation(360, 1850, 900), // #5: 194.6
    generation(450, 1900, 1000), // #6: 236.8
    generation(520, 2600, 1100), // #7: 200.0
    generation(640, 3000, 1400), // #8: 213.3
    generation(1180, 5600, 1800), // #9: 210.7
    generation(860, 3200, 1500), // #10: 268.8
    generation(560, 2550, 1200), // #11: 219.6
    generation(520, 2450, 1100), // #12: 212.2
    generation(620, 2700, 1300), // #13: 229.6
    generation(410, 1020, 5000), // #14: 402.0 (5s TTFT, 0.83 ratio)
    generation(390, 950, 5200), // #15: 410.5 (5.2s TTFT, 0.85 ratio)
    generation(130, 900, 600), // #16: 144.4
    generation(170, 1250, 700), // #17: 136.0
    generation(60, 300, 600), // #18: 200.0
    generation(55, 250, 600), // #19: 220.0
    generation(117, 285, 5100), // #20: 410.5 (5.1s TTFT, 0.95 ratio)
  ];
  const result = analyzePureStreamSpeed(calls);
  assert.equal(result.mode, 'streaming');
  assert.equal(result.sampleCount, 20);
  assert.equal(result.history.length, 20);
  assert.equal(result.lastTps, 410.5);
  assert.equal(result.peakTps, 410.5);
  // Per-request mean of the 20 calls -> 244.3 (not dragged down to duration-weighted ~208.8).
  assert.equal(result.tps, 244.3);
});

test('genuine fast bursts above old Tukey fences are retained', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const calls = [
    ...Array.from({ length: 15 }, (_, index) => generation(200 + (index % 3) * 10, 1000, 3000)), // 200, 210, 220
    ...Array.from({ length: 4 }, (_, index) => generation(380 + index * 10, 1000, 3000)), // 380..410
    generation(450, 1000, 3000), // 450
  ];
  const result = analyzePureStreamSpeed(calls);
  assert.equal(result.sampleCount, 20);
  assert.equal(result.peakTps, 450);
  assert.equal(result.lastTps, 450);
  assert.equal(result.tps, 259);
});

test('mid-session speedup keeps recent fast calls via recent window', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const calls = [
    ...Array.from({ length: 55 }, () => generation(150, 1000, 4000)), // 150 tok/s
    ...Array.from({ length: 15 }, () => generation(550, 1000, 5000)), // 550 tok/s, above the 4x fence
  ];
  const result = analyzePureStreamSpeed(calls);
  assert.equal(result.sampleCount, 20);
  assert.equal(result.tps, 450);
  assert.equal(result.peakTps, 550);
  assert.equal(result.lastTps, 550);
});

test('fast calls with long TTFT are not filtered out by slow long calls', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const calls = [
    ...Array.from({ length: 15 }, () => generation(250, 700, 5000)), // 357.1 tok/s, ratio 0.88
    ...Array.from({ length: 5 }, () => generation(600, 5500, 5000)), // 109.1 tok/s, ratio 0.48
  ];
  const result = analyzePureStreamSpeed(calls);
  assert.equal(result.sampleCount, 20);
  assert.equal(result.tps, 295.1);
  assert.equal(result.peakTps, 357.1);
});

test('small groups with a slow non-tail stall retain faster peer streams', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const calls = [
    generation(200, 2000, 500), // 100 tok/s
    generation(180, 500, 5000), // 360 tok/s
    generation(190, 500, 5000), // 380 tok/s
    generation(175, 500, 5000), // 350 tok/s
  ];
  const result = analyzePureStreamSpeed(calls);
  assert.equal(result.sampleCount, 4);
  assert.equal(result.tps, 297.5);
  assert.equal(result.peakTps, 380);
});

test('fast model with large-context TTFT is not flagged as a buffered tail while true flushes remain filtered', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const largeContext = analyzePureStreamSpeed([generation(550, 1200, 20000)]);
  assert.deepEqual([largeContext.mode, largeContext.tps], ['streaming', 458.3]);
  const trueFlush = analyzePureStreamSpeed([generation(1000, 1000, 49000)]);
  assert.deepEqual([trueFlush.mode, trueFlush.tps], ['effective', 20]);
});

test('session speed expires stale streaming samples after forty ordinary requests and keeps original indices', async () => {
  const { analyzePureStreamSpeed } = await import('../scripts/lab_speed_core.mjs');
  const normal = generation(100, 1000, 500);
  const buffered = timestampMs => generation(1000, 1000, 49000, { model: planner, timestampMs });
  const stale = analyzePureStreamSpeed([normal, ...Array.from({ length: 40 }, (_, i) => buffered(i + 1))]);
  assert.equal(stale.mode, 'effective');
  assert.deepEqual([stale.tps, stale.peakTps, stale.lastTps, stale.sampleCount], [20, 20, 20, 20]);
  assert.equal(stale.history[0].idx, 22);
  assert.equal(stale.history.at(-1).idx, 41);
  assert.equal(stale.lastOutputTokens, 1000);

  const aux = Array.from({ length: 8 }, () => generation(999, 1000, 500, { kind: 'checkpoint' }));
  const recent = analyzePureStreamSpeed([normal, ...Array.from({ length: 39 }, () => buffered(0)), ...aux]);
  assert.equal(recent.mode, 'streaming');
  assert.deepEqual([recent.tps, recent.peakTps, recent.sampleCount, recent.history[0].idx], [100, 100, 1, 1]);

  const zero39 = analyzePureStreamSpeed([normal, ...Array.from({ length: 39 }, () => generation(0, 1000, 500))]);
  assert.deepEqual([zero39.mode, zero39.tps], ['streaming', 100]);
  const zero40 = analyzePureStreamSpeed([normal, ...Array.from({ length: 40 }, () => generation(0, 1000, 500))]);
  assert.deepEqual([zero40.mode, zero40.tps, zero40.peakTps, zero40.sampleCount, zero40.lastTps, zero40.lastOutputTokens, zero40.history.length],
    ['unavailable', null, null, 0, null, null, 0]);
});

test('buffered tail detection scales the burst threshold for small outputs instead of using a hard 500-token cliff', async () => {
  const { analyzePureStreamSpeed, isBufferedTailFlush } = await import('../scripts/lab_speed_core.mjs');
  assert.equal(isBufferedTailFlush(499, 200, 10200), true);
  assert.equal(isBufferedTailFlush(500, 200, 10200), true);
  const justBelow = analyzePureStreamSpeed([generation(499, 200, 10000)]);
  const atBoundary = analyzePureStreamSpeed([generation(500, 200, 10000)]);
  assert.deepEqual([justBelow.mode, justBelow.tps], ['effective', 48.9]);
  assert.deepEqual([atBoundary.mode, atBoundary.tps], ['effective', 49]);
  const fast160 = analyzePureStreamSpeed([generation(160, 200, 500)]);
  const fast200 = analyzePureStreamSpeed([generation(200, 250, 500)]);
  assert.deepEqual([fast160.mode, fast160.tps], ['streaming', 800]);
  assert.deepEqual([fast200.mode, fast200.tps], ['streaming', 800]);
});

test('three consecutive trusted outliers recover a model speedup while isolated or untrusted spikes stay filtered', async () => {
  const { analyzePureStreamSpeed, filterSpeedOutliers } = await import('../scripts/lab_speed_core.mjs');
  const old = Array.from({ length: 55 }, () => generation(150, 1000, 4000, { model: planner }));
  const fast = () => generation(550, 1000, 5000, { model: planner });
  for (const count of [1, 2]) {
    const result = analyzePureStreamSpeed([...old, ...Array.from({ length: count }, fast)], { peakGroup: r => r.model });
    assert.deepEqual([result.tps, result.peakTps], [150, 150]);
  }
  for (const [count, expectedTps] of [[3, 210], [5, 250], [9, 330]]) {
    const result = analyzePureStreamSpeed([...old, ...Array.from({ length: count }, fast)], { peakGroup: r => r.model });
    assert.deepEqual([result.tps, result.peakTps, result.lastTps, result.sampleCount], [expectedTps, 550, 550, 20]);
  }

  const spreads = [550, 800, 550].map(tokens => generation(tokens, 1000, 5000, { model: planner }));
  const short = Array.from({ length: 3 }, () => generation(300, 300, 7700, { model: planner }));
  const slowTail = Array.from({ length: 3 }, () => generation(550, 1000, 19000, { model: planner }));
  for (const group of [spreads, short, slowTail]) {
    const result = analyzePureStreamSpeed([...old, ...group], { peakGroup: r => r.model });
    assert.deepEqual([result.tps, result.peakTps], [150, 150]);
  }

  const sample = (model, out, streamMs, effectiveMs) => ({ model, out, streamMs, effectiveMs });
  const group = model => [...Array.from({ length: 55 }, () => sample(model, 150, 1000, 5000)),
    ...Array.from({ length: 2 }, () => sample(model, 550, 1000, 6000))];
  const pool = [...group('A'), ...group('B')];
  const kept = filterSpeedOutliers(pool, { groupBy: item => item.model });
  assert.equal(kept.filter(item => item.out === 550).length, 0);
  const mixed = filterSpeedOutliers([...group('A'), sample('A', 550, 1000, 6000), ...group('B')], { groupBy: item => item.model });
  assert.equal(mixed.filter(item => item.out === 550 && item.model === 'A').length, 3);
  assert.equal(mixed.filter(item => item.out === 550 && item.model === 'B').length, 0);
});

test('session groups include native and external models without crowding planner calls out of history', async () => {
  const { buildLabSpeedSession } = await import('../scripts/powertools_speed_session.mjs');
  const sameModelOtherProvider = 'gpt-6.2-sol · api.openai.com (Low)';
  const fixtureKey = label => label.replace(/ \(\w+\)$/, '');
  const helpers = {
    modelIdentity: label => ({ id: fixtureKey(label) }),
    shortModelName: label => fixtureKey(label).split(' · ')[0],
    estimateCost: ({ model }) => model === planner ? 0.01 : model === spaced ? null : 0.02,
  };
  const first = generation(50, 1000, 500, { model: executor, role: 'execution' });
  const plan = generation(100, 2000, 600, { model: planner, role: 'planner', inputTokens: 250, cacheReadTokens: 750 });
  const context = { fullName: planner, role: 'planner', usedTokens: 1070, maxTokens: 4000 };
  const requests = [first, plan, ...Array.from({ length: 26 }, () => first),
    generation(90, 1000, 1000, { model: sameModelOtherProvider }), generation(60, 1000, 1000, { model: spaced })];
  const result = buildLabSpeedSession({ requests, contextWindow: { models: [context] } }, helpers);
  assert.deepEqual(result.models.map(({ role, isExternal, source }) => [role, isExternal, source]), [
    ['planner', false, ''], ['executor', true, 'ChatGPT 订阅'], [null, true, 'api.openai.com'], [null, true, 'local.example'],
  ]);
  assert.equal(result.models[0].context, context);
  assert.match(result.models[1].shortName, /ChatGPT 订阅/);
  assert.match(result.models[2].shortName, /api\.openai\.com/);
  assert.equal(result.activeModelKey, result.models[3].key);
  assert.deepEqual(result.overall.breakdown.map(({ calls, unpricedCalls, tps }) => [calls, unpricedCalls, tps]), [[1, 0, 50], [27, 0, 50], [1, 0, 90], [1, 1, 60]]);
  assert.equal(result.recentCalls.find(call => call.modelKey === result.models[0].key).cacheHitPercent, 75);
  assert.equal(result.recentCalls[0].modelKey, result.models[3].key);
  const externalOnly = buildLabSpeedSession({ requests: Array(52).fill(first) }, helpers);
  assert.equal(externalOnly.recentCalls.length, 50);
  assert.equal(externalOnly.recentCalls.at(-1).idx, 3);
  assert.deepEqual(externalOnly.models[0].recentCalls, externalOnly.recentCalls);
  assert.equal(externalOnly.overall.cost.nativeUsd, null);
  assert.deepEqual(externalOnly.overall.breakdown.map(({ isExternal, calls }) => [isExternal, calls]), [[true, 52]]);
});

function inspectPatch(text) {
  const files = new Map();
  let file, hunk;
  function finishHunk() {
    if (hunk == null) return;
    assert.deepEqual(hunk.counts, hunk.expected, hunk.header);
    hunk = undefined;
  }
  for (const line of text.slice(0, -1).split('\n')) {
    if (line.startsWith('diff --git ')) {
      finishHunk();
      const destination = line.split(' ')[3].replace(/^b\//, '');
      file = [];
      files.set(destination, file);
    } else if (line.startsWith('@@ ')) {
      finishHunk();
      const match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      assert.ok(match, line);
      hunk = { header: line, expected: [Number(match[1] ?? 1), Number(match[2] ?? 1)], counts: [0, 0] };
    } else if (hunk) {
      const prefix = line[0] ?? ' ';
      assert.ok(['+', '-', ' '].includes(prefix), line);
      if (prefix !== '+') hunk.counts[0]++;
      if (prefix !== '-') hunk.counts[1]++;
      if (prefix === '+') file.push(line.slice(1) + '\n');
    }
  }
  finishHunk();
  return name => files.get(`sidecars/monitor/${name}`).join('');
}

test('standalone Context & Speed patch embeds the exact shared core and keeps balanced hunks', () => {
  const patch = fs.readFileSync(path.join(root, 'plugins', 'agy-context-speed.lab.patch'), 'utf8');
  assert.ok(patch.endsWith('\n'));
  const source = inspectPatch(patch);
  assert.deepEqual(Buffer.from(source('lab-speed-core.mjs')), fs.readFileSync(path.join(root, 'scripts', 'lab_speed_core.mjs')));
  assert.match(source('metrics.mjs'), /turn.maxContext = call.maxContextTokens/);
  assert.doesNotThrow(() => new vm.Script(source('panel-controls.js')));
  assert.match(source('models.mjs'), /import \{ [^\n]*SPEED_SAMPLE[^\n]* from '\.\/lab-speed-core\.mjs'/);
  const routes = new Map();
  const controlsSource = source('panel-controls.js');
  new vm.Script(source('main.mjs').replaceAll('import.meta.url', "'file:///monitor/main.mjs'")).runInNewContext({
    URL,
    app: { page(route, handler) { routes.set(route, handler); } },
    readFileSync(url) {
      assert.equal(String(url), 'file:///monitor/panel-controls.js');
      return controlsSource;
    },
    Response: class {
      constructor(body, options = {}) { this.body = body; this.contentType = options.contentType; }
    },
  });
  const controlsRoute = source('index.html').match(/<script src="(\/panel-controls\.js)" defer><\/script>/)?.[1];
  assert.equal(controlsRoute, '/panel-controls.js');
  const controlsResponse = routes.get(controlsRoute)();
  assert.equal(controlsResponse.body, controlsSource);
  assert.equal(controlsResponse.contentType, 'text/javascript; charset=utf-8');
  const display = source('app.js');
  assert.match(display, /\.\.\.thirdPartyRows\(lastSnapshot\.thirdParty\)/);
  assert.match(display, /set\('speedNote', '按端到端耗时估算/);
  const labelDeclaration = source('pricing.mjs').match(/^const EXTERNAL_LABEL = .*;/m)?.[0];
  assert.ok(labelDeclaration);
  const label = vm.runInNewContext(`${labelDeclaration}\nEXTERNAL_LABEL`);
  assert.equal(label.exec(spaced)?.[1], 'Local Model 7B');
});

function assertComposerSpeeds(composer) {
  const h = (tag, props, ...children) => ({ tag, props, children });
  const uiText = (zh, en) => en;
  const options = { h, muted: false, uiText };
  const planning = { shortName: 'Neon', role: 'planner', speed: { tps: 135.8, lastTps: 142.3, mode: 'streaming' } };
  const execution = { shortName: 'Sol', role: 'executor', active: true,
    speed: { tps: 16.2, lastTps: null, history: [{ tps: 14 }, { tps: 19.2 }], mode: 'effective' } };
  const other = { shortName: 'Other', speed: { tps: 40, mode: 'streaming' } };
  const data = models => ({ labSpeed: { models, overall: { speed: { tps: 62.6, lastTps: 65, mode: 'streaming' } } } });

  const single = data([planning, { ...execution, speed: { tps: null } }]);
  assert.equal(composer.resolve(single).dual, null);
  assert.equal(composer.signature(single), 'streaming:142.3');
  assert.equal(composer.tooltip(composer.resolve(single), uiText), undefined);
  assert.deepEqual(composer.renderLabel(composer.resolve(single), options).children, ['142.3 tok/s']);
  assert.equal(composer.resolve(data([])).tps, 65);
  assert.equal(composer.resolve(data([other])).tps, 40);
  assert.equal(composer.resolve({ telemetry: { latestTps: 27, tps: 30 } }).tps, 27);

  const mixed = data([other, execution, planning]);
  const info = composer.resolve(mixed);
  assert.equal(info.dual.map(model => model.role).join('/'), 'planner/executor');
  assert.equal(info.iconTps, 19.2);
  assert.equal(composer.tooltip(info, uiText), 'Plan Neon: 142.3 tok/s (avg 135.8 tok/s) · Exec Sol: ~19.2 tok/s (avg ~16.2 tok/s)');
  const label = composer.renderLabel(info, options);
  assert.equal(label.props['data-testid'], 'agy-composer-speed-dual');
  const values = Array.from(label.children, child => child.children[0]);
  assert.deepEqual(values, ['142.3', '/', '~19.2', 'tok/s']);
  for (const [index, side, tone] of [[0, 'primary', 'success'], [2, 'secondary', 'warning']]) {
    assert.equal(label.children[index].props['data-testid'], `agy-composer-speed-${side}`);
    assert.equal(label.children[index].props.style.color, `var(--${tone})`);
    assert.equal(composer.renderLabel(info, { ...options, muted: true }).children[index].props.style, undefined);
  }
  for (const [model, change] of [[planning, { speed: { ...planning.speed, lastTps: 146 } }],
    [execution, { speed: { ...execution.speed, mode: 'streaming' } }], [execution, { active: false }],
    [execution, { shortName: 'Terra' }]]) {
    const changed = data([other, execution, planning].map(item => item === model ? { ...item, ...change } : item));
    assert.notEqual(composer.signature(changed), composer.signature(mixed));
  }
}

function fixtureProto(fields) {
  function varint(number) {
    const bytes = [];
    while (number >= 128) {
      bytes.push((number & 127) | 128);
      number = Math.floor(number / 128);
    }
    return Buffer.from([...bytes, number]);
  }
  return Buffer.concat(fields.flatMap(([field, value]) => {
    if (typeof value === 'number') return [varint(field * 8), varint(value)];
    const data = Buffer.from(value);
    return [varint(field * 8 + 2), varint(data.length), data];
  }));
}

function writeSpeedFixture(DatabaseSync, appDataDir, conversationId) {
  const logs = path.join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), '{"step_index":0,"type":"USER_INPUT","content":"Fixture"}\n');
  const conversations = path.join(appDataDir, 'conversations');
  fs.mkdirSync(conversations);
  const db = new DatabaseSync(path.join(conversations, `${conversationId}.db`));
  try {
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB)');
    const gen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    const step = db.prepare('INSERT INTO steps VALUES (?, ?)');
    // An unlanded generation recorded only the execution model mapping.
    gen.run(-1, fixtureProto([[3, fixtureProto([[60, fixtureProto([[1, 1417]])]])]]));
    const rows = [
      ...Array.from({ length: 4 }, () => [1419, 0, 120, 200, 800, 4000, 3]), // Low planner inferred from enum.
      [1417, 1427, 450, 500, 1500, 5000, 3], // Faster High planner, same enum as executor.
      ...Array.from({ length: 51 }, () => [1417, 1417, 70, 1000, 2000, 6000, 1]),
    ];
    for (const [index, [model, execution, output, input, cached, limit, streamSeconds]] of rows.entries()) {
      const usage = fixtureProto([[2, input], [3, output], [5, cached]]);
      const context = fixtureProto([[10, fixtureProto([[1, input + cached], [4, limit]])]]);
      const chat = fixtureProto([[3, model], [4, usage], [9, context], [11, fixtureProto([[1, 1]])], [12, fixtureProto([[1, streamSeconds]])]]);
      const config = fixtureProto([[60, fixtureProto([[1, execution]])]]);
      gen.run(index, fixtureProto([[1, chat], [2, index + 1], [3, config]]));
      step.run(index + 1, fixtureProto([[1, fixtureProto([[1, 1764996000 + index]])]]));
    }
  } finally {
    db.close();
  }
}

function assertExternalProgress(readProgress, dataDir) {
  const conversationId = 'progress-fixture';
  const latest = { status: 'running', stepIndexStart: 0, startedAtMs: 1000 };
  const steps = [{ type: 'USER_INPUT', step_index: 0 }];
  const execution = { conversationId, status: 2, turnStartStepIndex: 0,
    live: { lastCase: 'userInput', lastActivityAtMs: 1500 } };
  const activity = { phaseStartedAtMs: 98000, lastActivityAtMs: 99000 };
  const read = (signal, state = execution) => readProgress(dataDir, conversationId, [latest], steps, 100000, null, state, undefined, signal);
  const waiting = read(null);
  assert.equal(waiting.phaseDetail, 'waiting-model');
  for (const [signal, phase, detail, silent] of [
    [{ phase: 'thinking' }, 'thinking', 'thinking', [99000, 1000]],
    [{ phase: 'tool-args', toolName: 'read_file' }, 'preparing', 'read_file', [99000, 1000]],
    [{ phase: 'tool-args', toolName: '' }, 'preparing', '', [99000, 1000]],
    [{ phase: 'streaming' }, 'streaming', '', [99000, 1000]],
    [{ phase: 'retrying', retryCount: 2 }, 'retrying', '', [null, null]],
  ]) {
    const state = read({ ...activity, ...signal });
    assert.deepEqual([state.phase, state.phaseDetail, state.phaseElapsedMs, state.silentSinceMs, state.silentMs],
      [phase, detail, 2000, ...silent]);
    if (signal.phase === 'retrying') {
      assert.equal(state.retryCount, 2);
      assert.match(state.retrySummary.zh, /连接被重置/);
    }
  }
  for (const [override, phase] of [
    [{ live: { waiting: true } }, 'waiting'],
    [{ live: { lastCase: 'runCommand', lastStatus: 2, toolName: 'read_file' } }, 'tool'],
    [{ live: { lastCase: 'errorMessage', errorText: 'fixture error' } }, 'retrying'],
    [{ status: 1, activeSubagents: [{ title: 'fixture subagent' }] }, 'subagent'],
    [{ status: 1, notFullyIdle: true }, 'background'],
  ]) {
    const state = read({ ...activity, phase: 'retrying', retryCount: 2 }, { ...execution, ...override });
    assert.equal(state.phase, phase);
    assert.equal(state.silentSinceMs, null);
  }
}

test('active Powertools build uses the Lab payload for the dial and retains the subagent summary', async t => {
  if (!fs.existsSync(powertoolsSource)) return t.skip('Powertools source is not staged locally');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-speed-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const renderer = path.join(dir, 'renderer.js');
  fs.writeFileSync(renderer, `var a1 = { defaultOpen: 1, matchTriggerWidth: 1, disableMobileSheet: 1, startDragTracking: 1,
    "popover-trigger-element": 1, arrowNavigable: 1, tooltipPlace: 1, secondaryAction: 1, "main-row-trigger": 1,
    CompactTooltipBaseUi: 1, lookupCustomModelInfo: 1, getStepRendererConfig: 1, onRenameClick: 1,
    CascadeConfigSchema: 1, createFileRoute: 1, _dirtyElements: 1 }; var a2 = x => x.sourceTrajectoryStepInfo?.stepIndex;`);
  const { bundlePowertools } = await import('../scripts/powertools_bundle.mjs');
  const bundled = path.join(dir, 'bundle');
  await bundlePowertools(powertoolsSource, renderer, bundled);
  const file = name => path.join(bundled, 'lib', name);
  const importLib = name => import(pathToFileURL(file(name)).href);
  const script = name => fs.readFileSync(file(name), 'utf8');
  await importLib('lab-speed-core.mjs');
  await importLib('lab-speed-session.mjs');
  const speedUi = vm.createContext({});
  new vm.Script(script('lab-speed-ui.js')).runInContext(speedUi);
  assertComposerSpeeds(speedUi.__agyLabComposerSpeed);
  const { nativeSource, pricedSession } = await importLib('native-host.mjs');
  const { createPricingStore } = await importLib('pricing.mjs');
  const dataDir = path.join(dir, 'data');
  const { rates } = createPricingStore(dataDir).get();
  const result = pricedSession({ requests: mixedCalls(), contextWindow: {} }, rates, {}, '2026-12-05');
  assert.equal(result.labSpeed.overall.speed.tps, 45);
  assert.deepEqual(result.labSpeed.overall.breakdown.map(model => model.isExternal), [false, true, true]);
  assert.equal(result.labSpeed.models.at(-1).costUsd, null);
  assert.ok(result.labSpeed.models[1].costUsd > 0);
  await t.test('dashboard speed excludes a stored spike in model, device and variant summaries', async () => {
    const { summarizeRequests, summarizeDevices, summarizeModelVariants, modelIdentity } = await importLib('dashboard.mjs');
    const requests = [
      [328, 5000, 500, 20, 'gemini-4-neon'], // Archived speed used a different duration.
      [222, 6000, 500, 20, 'gemini-4-neon'],
      [550, 9000, 500, 61.1, 'gemini-4-neon-v2'],
      [800, 1600, 10000, 500, 'gemini-4-neon'],
    ].map(([outputTokens, streamingMs, ttftMs, tps, responseModel], timestampMs) =>
      generation(outputTokens, streamingMs, ttftMs, {
        model: planner, responseModel, timestampMs, status: 'success', deviceId: 'desktop-fixture',
        tps, tpsMode: 'stream', tpsDurationMs: streamingMs, durationMs: ttftMs + streamingMs,
      }));
    const { models: [model] } = summarizeRequests(requests, { start: 0, end: 10 });
    const [device] = summarizeDevices(requests);
    for (const summary of [model, device]) {
      assert.deepEqual([summary.requests, summary.avgTps, summary.peakTps], [4, 54.6, 65.6]); // Mean of [65.6, 37, 61.1].
    }
    const { variants } = summarizeModelVariants(requests).get(modelIdentity(planner).id);
    const variant = variants.find(row => row.responseModel === 'gemini-4-neon');
    assert.deepEqual([variant.requests, variant.streamCount, variant.avgTps, variant.peakTps], [3, 2, 51.3, 65.6]); // Mean of [65.6, 37].
  });
  await t.test('dashboard includes qualified short samples and groups device outliers by model', async () => {
    const { summarizeRequests, summarizeDevices } = await importLib('dashboard.mjs');
    const row = (model, outputTokens, streamingMs, timestampMs, ttftMs = 500) => generation(outputTokens, streamingMs, ttftMs, {
      model, timestampMs, status: 'success', deviceId: 'desktop-fixture',
      tpsMode: 'stream', tpsDurationMs: streamingMs, durationMs: ttftMs + streamingMs,
    });
    const varied = [row(planner, 120, 3000, 1),
      ...Array.from({ length: 5 }, (_, index) => row(planner, 120, 2000, index + 2))];
    const { models: [model] } = summarizeRequests(varied, { start: 0, end: 10 });
    assert.equal(Number(model.avgTps.toFixed(1)), 56.7);
    assert.equal(model.peakTps, 60);
    const [single] = summarizeDevices([row(planner, 301, 3000, 1)]);
    assert.equal(single.avgTps, single.peakTps, 'a single sample uses the same precision for mean and peak');

    const mixed = [...Array.from({ length: 4 }, (_, index) => row(planner, 120, 3000, index)),
      row(executor, 450, 3000, 4), row(planner, 800, 1600, 5, 10000)];
    const [device] = summarizeDevices(mixed);
    assert.deepEqual([device.avgTps, device.peakTps], [62, 150]);

    const fastShortWhole = Array.from({ length: 4 }, (_, index) => generation(200, 250, 3000, {
      model: planner, responseModel: 'gemini-neon', timestampMs: index, status: 'success', deviceId: 'desktop-fixture',
      tpsMode: 'whole', tpsDurationMs: 3250, durationMs: 3250,
    }));
    const { models: [fastModel] } = summarizeRequests(fastShortWhole, { start: 0, end: 10 });
    assert.deepEqual([fastModel.requests, fastModel.avgTps, fastModel.peakTps], [4, 800, 800]);

    const fastWithStalls = [
      ...Array.from({ length: 20 }, (_, index) => row(planner, 480, 600, index, 3000)),
      ...Array.from({ length: 2 }, (_, index) => row(planner, 500, 3500, 100 + index, 3000)),
    ];
    const { models: [stableModel] } = summarizeRequests(fastWithStalls, { start: 0, end: 200 });
    assert.deepEqual([stableModel.requests, stableModel.avgTps, stableModel.peakTps], [22, 740.3, 800]);
  });
  await t.test('dashboard uses chronological recent windows and shared speed-qualification rules', async () => {
    const { summarizeRequests, summarizeDevices, summarizeModelVariants, modelIdentity, resolveRequestSpeed, isBufferedTailFlush } = await importLib('dashboard.mjs');
    const row = (outputTokens, timestampMs, responseModel = 'gemini-4-neon') => generation(outputTokens, 1000, 3000, {
      model: planner, responseModel, timestampMs, status: 'success', deviceId: 'desktop-fixture',
      tpsMode: 'stream', tpsDurationMs: 1000, durationMs: 4000,
    });
    const rows = [
      row(100, 900, 'gemini-4-old'),
      ...Array.from({ length: 55 }, (_, index) => row(100, 1000 + index)),
      ...Array.from({ length: 15 }, (_, index) => row(500, 2000 + index)),
    ];
    for (const ordered of [rows, [...rows].reverse()]) {
      const before = ordered.map(row => row.timestampMs);
      const { models: [model] } = summarizeRequests(ordered, { start: 0, end: 3000 });
      const [device] = summarizeDevices(ordered);
      for (const summary of [model, device]) assert.deepEqual([summary.requests, summary.avgTps, summary.peakTps], [71, 184.5, 500]);
      const { variants } = summarizeModelVariants(ordered).get(modelIdentity(planner).id);
      const variant = variants.find(row => row.responseModel === 'gemini-4-neon');
      assert.deepEqual([variant.requests, variant.streamCount, variant.avgTps, variant.peakTps], [70, 70, 185.7, 500]);
      assert.deepEqual(ordered.map(row => row.timestampMs), before);
    }
    const largeContext = { outputTokens: 550, streamingMs: 1200, ttftMs: 20000, durationMs: 21200 };
    const largeSpeed = resolveRequestSpeed(largeContext);
    assert.equal(isBufferedTailFlush(550, 1200, 21200), false);
    assert.deepEqual(largeSpeed, { durationMs: 21200, tpsDurationMs: 1200, tps: 458.3, wholeTps: 25.9, tpsMode: 'stream', isStreamed: true });
    const trueFlush = { ...largeContext, outputTokens: 1000, streamingMs: 1000, ttftMs: 49000, durationMs: 50000 };
    const trueSpeed = resolveRequestSpeed(trueFlush);
    assert.equal(isBufferedTailFlush(1000, 1000, 50000), true);
    assert.deepEqual([trueSpeed.tpsMode, trueSpeed.tps], ['whole', 20]);
    const real = [
      ...Array.from({ length: 4 }, () => ({ ...largeContext, ...largeSpeed, model: planner, timestampMs: 1 })),
      { ...trueFlush, ...trueSpeed, model: planner, timestampMs: 2 },
    ];
    const { models: [ttftModel] } = summarizeRequests(real, { start: 0, end: 10 });
    assert.equal(ttftModel.genuineTtftCount, 4);
    assert.equal(ttftModel.bufferedTtftCount, 1);
    assert.equal(ttftModel.avgTtftMs, 20000);
    assert.equal(ttftModel.p50TtftMs, 20000);
    assert.equal(ttftModel.avgTps, 458.3);
  });
  await t.test('dashboard shares adaptive buffering and speedup rules across the selected range', async () => {
    const { summarizeRequests, summarizeDevices, resolveRequestSpeed } = await importLib('dashboard.mjs');
    const row = (outputTokens, streamingMs, ttftMs, timestampMs, extra = {}) => generation(outputTokens, streamingMs, ttftMs, {
      model: planner, timestampMs, status: 'success', deviceId: 'desktop-fixture',
      ...(streamingMs != null ? { tpsMode: 'stream', tpsDurationMs: streamingMs } : {}),
      durationMs: (streamingMs ?? 0) + (ttftMs ?? 0), ...extra,
    });
    for (const [output, expected] of [[499, 48.9], [500, 49]]) {
      const summary = summarizeRequests([row(output, 200, 10000, 1)], { start: 0, end: 10 }).models[0];
      assert.deepEqual([summary.avgTps, summary.peakTps], [expected, expected]);
    }
    const fastShort = summarizeRequests([row(160, 200, 500, 1)], { start: 0, end: 10 }).models[0];
    assert.deepEqual([fastShort.avgTps, fastShort.peakTps], [800, 800]);
    assert.equal(resolveRequestSpeed({ outputTokens: 160, streamingMs: 200, ttftMs: 500, durationMs: 700 }).tpsMode, 'stream');

    const old = Array.from({ length: 55 }, (_, index) => row(150, 1000, 4000, index + 1));
    const fast = Array.from({ length: 3 }, (_, index) => row(550, 1000, 5000, index + 56));
    const rows = [...old, ...fast];
    const reversed = [...rows].reverse();
    const before = reversed.map(item => item.timestampMs);
    const summary = summarizeRequests(rows, { start: 0, end: 100 }).models[0];
    const reversedSummary = summarizeRequests(reversed, { start: 0, end: 100 }).models[0];
    const [device] = summarizeDevices(reversed);
    assert.deepEqual([summary.avgTps, summary.peakTps], [170.7, 550]);
    assert.deepEqual([reversedSummary.avgTps, reversedSummary.peakTps], [170.7, 550]);
    assert.deepEqual([device.avgTps, device.peakTps], [170.7, 550]);
    assert.deepEqual(reversed.map(item => item.timestampMs), before);
    const twoFast = summarizeRequests(rows.slice(0, -1), { start: 0, end: 100 }).models[0];
    assert.deepEqual([twoFast.avgTps, twoFast.peakTps], [150, 150]);

    const whole = [1000, 5000, 10000].map((durationMs, index) => generation(100, null, null, {
      model: planner, timestampMs: index + 1, status: 'success', deviceId: 'desktop-fixture', durationMs,
    }));
    const wholeSummary = summarizeRequests(whole, { start: 0, end: 10 }).models[0];
    assert.deepEqual([wholeSummary.avgTps, wholeSummary.peakTps], [20, 100]);
  });
  await t.test('uses average wording for computed speed and keeps native panels syntax valid', async () => {
    const panels = script('native-panels.js');
    assert.match(panels, /tipParts\.push\(`\$\{t\('平均速度'\)\}: /);
    assert.match(panels, /\['平均速度',t\('平均速度'\)\]/);
    assert.match(panels, /text\('流式均速（已隔离短尾缓冲）','Streaming avg \(excl\. buffered\)'\)/);
    assert.match(panels, /text\('仅端到端样本（未混入流式均速）','Whole-request samples only'\)/);
    assert.doesNotMatch(panels, /中位速度|Median speed/);
    assert.doesNotThrow(() => new vm.Script(panels));
  });
  const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
  await t.test('parses SQLite enum, effort and role into separate context, speeds and caches', { skip: !DatabaseSync }, async () => {
    const { parseSessionData } = await importLib('session-parser.mjs');
    const conversationId = 'speed-fixture';
    writeSpeedFixture(DatabaseSync, dataDir, conversationId);
    const parsed = parseSessionData(conversationId, { includeSessions: false, appDataDir: dataDir });
    const { labSpeed } = pricedSession(parsed, rates, {}, '2026-12-05');
    const { models, recentCalls, activeModelKey, overall } = labSpeed;
    assert.deepEqual(models.map(model => [model.fullName.replace(/^Gemini 4 Argon\b/, 'Gemini Argon'), model.role, model.speed.tps, model.context.usedTokens, model.context.maxTokens]), [
      ['Gemini Argon (Low)', 'planner', 40, 1000, 4000],
      ['Gemini Argon (High)', 'planner', 150, 2000, 5000],
      ['Gemini Argon (High)', 'executor', 70, 3000, 6000],
    ]);
    assert.equal(new Set(models.map(model => model.key)).size, 3);
    assert.equal(activeModelKey, models[2].key);
    assert.equal(overall.speed.tps, 70);
    assert.equal(overall.speed.peakTps, 150);
    const { tps, peakTps, timedOutputTokens, generationTimeMs } = parsed.telemetry;
    assert.deepEqual([tps, peakTps, timedOutputTokens, generationTimeMs], [70, 150, 1400, 20000]);
    assert.equal(recentCalls.length, 50);
    assert.ok(recentCalls.every(call => call.modelKey === models[2].key));
    assert.deepEqual(models.slice(0, 2).map(model => model.recentCalls.map(call => [call.idx, call.modelKey, call.cacheHitPercent])), [
      [4, 3, 2, 1].map(idx => [idx, models[0].key, 80]), [[5, models[1].key, 75]],
    ]);
    assert.deepEqual(models[2].recentCalls, recentCalls);
    assert.equal(models[2].recentCalls.at(-1).idx, 7);
  });
  await t.test('maps external phases while preserving native progress priority', async () => {
    const { readProgress } = await importLib('progress.mjs');
    assertExternalProgress(readProgress, dataDir);
    const panels = script('native-panels.js');
    assert.match(panels, /正在准备工具调用/);
    assert.match(panels, /phase==='tool'\|\|phase==='preparing'/);
    assert.doesNotThrow(() => new vm.Script(panels));
  });
  const ui = script('native-ui.js');
  assert.match(ui, /\.agy-lab-model-tabs,\.agy-lab-model-tab-scroll\{[^}]*flex-wrap:nowrap/);
  const scrollStyle = /^\s*\.agy-lab-model-tab-scroll\{([^}]+)\}/m.exec(ui)?.[1];
  assert.match(scrollStyle, /(?:^|;)overflow-x:auto(?:;|$)/);
  assert.match(ui, /\.agy-lab-model-tab-name\{[^}]*text-overflow:ellipsis/);
  assert.match(ui, /const showOrchestrator = Boolean\(!\(extrasOnly && globalThis\.__agyLabManaged && liveData\?\.labSpeed\) && cw\.hasOrchestrator\)/);
  assert.match(ui, /const showSessionBox = Boolean\(!labSection && showSessionLimitControl\);/);
  assert.match(ui, /if \(compactLabCard && !labSection && !showSessionBox\) return null;/);
  assert.match(ui, /\(labSection === 'stepCache' \|\| !compactLabCard\) && showStepCache/);
  assert.match(ui, /\(!labSection \? !compactLabCard : labSection === 'subagents'\) && subEntries\.length > 0/);
  assert.match(ui, /function SubagentStatsSummary/);
  assert.match(ui, /function SessionStatsDetails[\s\S]*?return h\(globalThis\.__agyLabSpeedCard,[\s\S]*?const speedSeries/);
  assert.match(ui, /stepCache: h\(ContextDetails, \{ data: liveData, extrasOnly: true, labSection: 'stepCache' \}\)/);
  assert.match(ui, /subagentSummary: h\(SubagentStatsSummary, \{ liveData \}\)/);
  assert.match(ui, /subagentContexts: h\(ContextDetails, \{ data: liveData, extrasOnly: true, labSection: 'subagents' \}\)/);
  assert.doesNotThrow(() => new vm.Script(ui));
  assert.match(ui, /const liveSpeed = labSpeed \? labSpeed\.iconTps/);
  assert.match(ui, /labComposer\.renderLabel\(labSpeed, \{ h, muted: mutedIndicators, uiText \}\)/);
  assert.match(ui, /labComposerSignature\(d\)/);
  assert.match(ui, /labComposerSignature\(r\)/);
  assert.match(ui, /__agyLabComposerSpeed\?\.signature\(data\)/);
  const injected = nativeSource('https://127.0.0.1:10000', [], { dataDir });
  assert.match(injected, /globalThis\.__agyLabSpeedCard = LabSpeedCard/);
  assert.doesNotThrow(() => new vm.Script(injected));
});
