'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const review = require('../lab/orchestrator-review.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-cadence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('normalizeInterval accepts only integers in 30..60', () => {
  for (const value of [30, 31, 45, 60, '30', ' 45 ', '60']) {
    const expected = typeof value === 'string' ? Number(value.trim()) : value;
    assert.equal(review.normalizeInterval(value), expected);
  }
  for (const bad of [29, 0, -1, 61, 100, 30.5, 45.2, '29', '61', '45.5', '', 'abc', null, undefined, true, false, NaN, Infinity, {}]) {
    assert.equal(review.normalizeInterval(bad), null, `expected rejection for ${JSON.stringify(bad)}`);
  }
  assert.equal(review.DEFAULT_INTERVAL, 30);
  assert.equal(review.MIN_INTERVAL, 30);
  assert.equal(review.MAX_INTERVAL, 60);
  assert.equal(review.RECOMMENDED_INTERVAL, 45);
});

test('reviewState reports no active cadence before the language service starts', t => {
  const root = tempDir(t);
  const lab = path.join(root, 'lab');
  fs.mkdirSync(lab);
  fs.writeFileSync(path.join(lab, 'build-info.json'), JSON.stringify({ orchestratorReview: true }));
  const state = review.reviewState(path.join(root, 'user-data'), lab);
  assert.equal(state.supported, true);
  assert.equal(state.interval, 30);
  assert.equal(state.active, null);
  assert.equal(state.defaultInterval, 30);
  assert.equal(state.minInterval, 30);
  assert.equal(state.maxInterval, 60);
  assert.equal(state.recommendedInterval, 45);
});

test('readReviewInterval defaults to 30 and recovers from missing or corrupt files', t => {
  const dir = tempDir(t);
  assert.equal(review.readReviewInterval(dir), 30);

  fs.writeFileSync(path.join(dir, review.FILE_NAME), '{not json');
  assert.equal(review.readReviewInterval(dir), 30);

  fs.writeFileSync(path.join(dir, review.FILE_NAME), JSON.stringify({ interval: 25 }));
  assert.equal(review.readReviewInterval(dir), 30);

  fs.writeFileSync(path.join(dir, review.FILE_NAME), JSON.stringify({ interval: 75 }));
  assert.equal(review.readReviewInterval(dir), 30);

  fs.writeFileSync(path.join(dir, review.FILE_NAME), JSON.stringify({ interval: '45' }));
  assert.equal(review.readReviewInterval(dir), 45);
});

test('writeReviewInterval validates, persists atomically, and rejects out-of-range values', t => {
  const dir = tempDir(t);
  assert.equal(review.writeReviewInterval(dir, 45), 45);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, review.FILE_NAME), 'utf8')), { interval: 45 });
  assert.equal(review.readReviewInterval(dir), 45);

  assert.equal(review.writeReviewInterval(dir, '60'), 60);
  assert.equal(review.readReviewInterval(dir), 60);

  assert.equal(review.writeReviewInterval(dir, 30), 30);
  assert.equal(review.readReviewInterval(dir), 30);

  for (const bad of [29, 0, 61, 'abc', 45.5, null, false]) {
    assert.throws(() => review.writeReviewInterval(dir, bad), /30 至 60/);
  }
  assert.equal(review.readReviewInterval(dir), 30);
});

test('applyReviewIntervalEnv sets uppercase variable only above default 30 and strips stale casings', t => {
  const dir = tempDir(t);
  const lab = tempDir(t);
  fs.writeFileSync(path.join(lab, 'build-info.json'), JSON.stringify({ orchestratorReview: true }));
  const env = {};
  assert.equal(review.applyReviewIntervalEnv(env, dir, lab), 30);
  assert.deepEqual(env, {});

  review.writeReviewInterval(dir, 45);
  const withStale = { agy_lab_review_interval: '99', Agy_Lab_Review_Interval: '20', KEEP: '1' };
  assert.equal(review.applyReviewIntervalEnv(withStale, dir, lab), 45);
  assert.deepEqual(withStale, { KEEP: '1', AGY_LAB_REVIEW_INTERVAL: '45' });

  const resetStale = { agy_lab_review_interval: '45' };
  review.writeReviewInterval(dir, 30);
  assert.equal(review.applyReviewIntervalEnv(resetStale, dir, lab), 30);
  assert.deepEqual(resetStale, {});
});

test('unsupported builds clear inherited overrides and ignore stored review cadence', t => {
  const root = tempDir(t);
  const dir = path.join(root, 'user-data');
  const lab = path.join(root, 'lab');
  fs.mkdirSync(dir);
  fs.mkdirSync(lab);
  fs.writeFileSync(path.join(dir, review.FILE_NAME), JSON.stringify({ interval: 45 }));
  fs.writeFileSync(path.join(lab, 'build-info.json'), JSON.stringify({ orchestratorReview: false }));
  assert.equal(review.readLaunchReviewInterval(dir, lab), 30);
  const env = { AGY_LAB_REVIEW_INTERVAL: '55', agy_lab_review_interval: '40', KEEP: '1' };
  assert.equal(review.applyReviewIntervalEnv(env, dir, lab), 30);
  assert.deepEqual(env, { KEEP: '1' });
  const state = review.reviewState(dir, lab);
  assert.equal(state.supported, false);
  assert.equal(state.interval, 30);
  assert.equal(review.readReviewInterval(dir), 45);
});

test('saveReviewInterval reports restarts honestly and leaves config untouched on rejection', async t => {
  const root = tempDir(t);
  const dir = path.join(root, 'user-data');
  const lab = path.join(root, 'lab');
  fs.mkdirSync(dir);
  fs.mkdirSync(lab);
  fs.writeFileSync(path.join(lab, 'build-info.json'), JSON.stringify({ orchestratorReview: true }));

  let restartedCalls = 0;
  const activeBeforeSave = review.reviewState(dir, lab).active;
  await assert.rejects(review.saveReviewInterval(29, {
    userDataDir: dir,
    labDir: lab,
    restartWith: async () => { restartedCalls++; return true; },
  }), /30 至 60/);
  assert.equal(restartedCalls, 0);
  assert.equal(fs.existsSync(path.join(dir, review.FILE_NAME)), false);

  let wasRunning;
  const saved = await review.saveReviewInterval(45, {
    userDataDir: dir,
    labDir: lab,
    restartWith: async action => {
      wasRunning = await action(false);
      return wasRunning;
    },
  });
  assert.equal(wasRunning, false);
  assert.equal(saved.supported, true);
  assert.equal(saved.interval, 45);
  assert.equal(saved.active, activeBeforeSave);
  assert.equal(saved.restarted, false);
  assert.equal(saved.changed, true);
  assert.equal(review.readReviewInterval(dir), 45);

  const unchanged = await review.saveReviewInterval(45, {
    userDataDir: dir,
    labDir: lab,
    restartWith: async () => { restartedCalls++; return true; },
  });
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.restarted, false);
  assert.equal(restartedCalls, 0);

  const env = {};
  assert.equal(review.applyReviewIntervalEnv(env, dir, lab), 45);
  assert.deepEqual(env, { AGY_LAB_REVIEW_INTERVAL: '45' });
  assert.equal(review.reviewState(dir, lab).active, 45);

  let actionWasRunning;
  const restored = await review.saveReviewInterval(30, {
    userDataDir: dir,
    labDir: lab,
    restartWith: async action => {
      actionWasRunning = await action(true);
      return actionWasRunning;
    },
  });
  assert.equal(actionWasRunning, true);
  assert.equal(restored.interval, 30);
  assert.equal(restored.restarted, true);
  assert.equal(restored.changed, true);
  assert.equal(restored.active, 45);
  assert.equal(review.applyReviewIntervalEnv(env, dir, lab), 30);
  assert.deepEqual(env, {});
  assert.equal(review.reviewState(dir, lab).active, 30);

  const recovered = await review.saveReviewInterval(50, { userDataDir: dir, labDir: lab, proxyRecovery: true });
  assert.equal(recovered.interval, 50);
  assert.equal(recovered.restarted, false);
  assert.equal(recovered.changed, true);
  assert.equal(review.readReviewInterval(dir), 50);

  await assert.rejects(review.saveReviewInterval(60, {
    userDataDir: dir,
    labDir: lab,
    restartWith: async () => { throw new Error('语言服务正在重启。'); },
  }), /正在重启/);
  assert.equal(review.readReviewInterval(dir), 50);
  assert.equal(review.reviewState(dir, lab).active, 30);
});

test('unsupported builds reject saving review cadence before writing or restarting', async t => {
  const dir = tempDir(t);
  const lab = tempDir(t);
  fs.writeFileSync(path.join(dir, review.FILE_NAME), JSON.stringify({ interval: 45 }));
  fs.writeFileSync(path.join(lab, 'build-info.json'), JSON.stringify({}));
  let restarted = false;
  await assert.rejects(review.saveReviewInterval(50, {
    userDataDir: dir,
    labDir: lab,
    restartWith: async () => { restarted = true; return true; },
  }), /不支持/);
  assert.equal(restarted, false);
  assert.equal(review.readReviewInterval(dir), 45);
});
