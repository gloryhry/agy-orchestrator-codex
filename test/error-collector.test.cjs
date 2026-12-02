'use strict';

const assert = require('node:assert/strict');
const { addAbortSignal, PassThrough } = require('node:stream');
const { test } = require('node:test');
const { startErrorCollector } = require('../lab/error-collector.cjs');

const now = Date.parse('2026-12-01T18:00:00Z');
const summaryTime = '2026-12-01T17:55:00Z';
const errorTime = '2026-12-01T17:54:58Z';

function summary(trajectoryId, fields = {}) {
  return {
    trajectoryId, stepCount: 12, status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedTime: summaryTime,
    latestExecutorTerminationReason: 'EXECUTOR_TERMINATION_REASON_ERROR', ...fields,
  };
}

function collect(context, options) {
  const summaries = new PassThrough({ objectMode: true });
  const reports = [];
  const errors = [];
  const collector = startErrorCollector({
    subscribeSummaries: ({ signal }) => addAbortSignal(signal, summaries),
    now: () => now,
    onError: error => errors.push(error),
    ...options,
    record: report => {
      reports.push(report);
      options.record?.(report);
    },
  });
  context.after(async () => {
    collector.stop();
    await collector.done;
  });
  return { collector, summaries, reports, errors };
}

test('records only recent failures and keeps the real parent, child, model and step', { timeout: 5000 }, async context => {
  const reads = [];
  const captured = Promise.withResolvers();
  const { summaries, reports, errors } = collect(context, {
    async getTrajectorySteps({ cascadeId, stepOffset }) {
      reads.push([cascadeId, stepOffset]);
      if (cascadeId === 'child') return { steps: [{
        metadata: { completedAt: errorTime, modelInfo: { modelName: 'gemini-4-neon' } },
        errorMessage: { error: { errorId: 'native-error-child', errorCode: 429, shortError: 'out of capacity' } },
      }] };
      return { steps: [{ error: { userErrorMessage: 'Connection reset' } }] };
    },
    record() { if (reads.length === 2 && reports.length === 2) captured.resolve(); },
  });

  summaries.write({ updates: {
    success: summary('s', { latestExecutorTerminationReason: 'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL' }),
    running: summary('r', { status: 'CASCADE_RUN_STATUS_RUNNING' }),
    cancelled: summary('c', { latestExecutorTerminationReason: 2 }),
    expired: summary('e', { lastModifiedTime: '2026-11-23T15:00:00Z' }),
    child: summary('child-trajectory', { trajectoryMetadata: { parentConversationId: 'parent', rootConversationId: 'root' } }),
    root: summary('root-trajectory', { status: 1, latestExecutorTerminationReason: 1 }),
  } });
  await captured.promise;

  assert.deepEqual(reads, [['child', 11], ['root', 11]]);
  assert.deepEqual(reports.map(report => JSON.parse(JSON.stringify(report))), [
    {
      occurredAt: '2026-12-01T17:54:58.000Z', conversationId: 'child', trajectoryId: 'child-trajectory',
      parentConversationId: 'parent', rootConversationId: 'root', stepIndex: 11, model: 'gemini-4-neon',
      errorId: 'native-error-child', errorCode: 429, shortError: 'out of capacity',
    },
    {
      occurredAt: '2026-12-01T17:55:00.000Z', timeSource: 'summary', conversationId: 'root',
      trajectoryId: 'root-trajectory', stepIndex: 11, userErrorMessage: 'Connection reset',
    },
  ]);
  assert.deepEqual(errors, []);
});

test('keeps each read on its own failed step when the stream advances or changes trajectory', { timeout: 5000 }, async context => {
  const oldRead = Promise.withResolvers();
  const changed = Promise.withResolvers();
  const barrier = Promise.withResolvers();
  const reads = [];
  const { summaries, reports } = collect(context, {
    async getTrajectorySteps({ cascadeId, stepOffset }) {
      reads.push([cascadeId, stepOffset]);
      if (cascadeId === 'replaced') return oldRead.promise;
      if (cascadeId === 'advanced') return { steps: [{}, { error: { errorId: 'unrelated-later-error' } }] };
      if (cascadeId === 'barrier') {
        changed.resolve();
        return { steps: [{ error: { errorId: 'barrier-error' } }] };
      }
      return { steps: [{ error: { errorId: 'benign', isBenign: true } }] };
    },
    record() { barrier.resolve(); },
  });
  summaries.write({ updates: { replaced: summary('old-track'), advanced: summary('advance-track') } });
  summaries.write({ updates: {
    replaced: summary('new-track', { latestExecutorTerminationReason: 'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL' }),
    benign: summary('benign-track'),
    barrier: summary('barrier-track'),
  } });
  await changed.promise;
  oldRead.resolve({ steps: [{ error: { errorId: 'unrelated-replacement' } }] });
  await barrier.promise;

  assert.deepEqual(reads, [['replaced', 11], ['advanced', 11], ['benign', 11], ['barrier', 11]]);
  assert.deepEqual(reports.map(report => report.errorId), ['barrier-error']);
});

test('records a step finalized after the summary timestamp under its original conversation', { timeout: 5000 }, async context => {
  const captured = Promise.withResolvers();
  const completedAt = '2026-12-01T17:55:01.000Z';
  const { summaries } = collect(context, {
    getTrajectorySteps: async () => ({ steps: [{ metadata: { completedAt }, error: { shortError: 'HTTP 503' } }] }),
    record: captured.resolve,
  });
  summaries.write({ updates: { original: summary('track') } });
  const report = await captured.promise;
  assert.equal(report.conversationId, 'original');
  assert.equal(report.occurredAt, completedAt);
});

test('bounds lookup concurrency and stops queued reads', { timeout: 5000 }, async context => {
  const firstReads = Promise.withResolvers();
  const observed = [];
  const { summaries, collector, reports } = collect(context, {
    async getTrajectorySteps({ cascadeId, signal }) {
      observed.push(cascadeId);
      if (observed.length === 3) firstReads.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return { steps: [{ error: { errorId: cascadeId } }] };
    },
  });
  summaries.write({ updates: Object.fromEntries(['one', 'two', 'three', 'four'].map(id => [id, summary(id)])) });
  await firstReads.promise;
  collector.stop();
  await collector.done;
  assert.deepEqual(observed, ['one', 'two', 'three']);
  assert.deepEqual(reports, []);
});

test('recovers a transient step lookup during the same summary subscription', { timeout: 5000 }, async context => {
  const attempted = Promise.withResolvers();
  const captured = Promise.withResolvers();
  const reads = [];
  const { summaries, reports, errors } = collect(context, {
    async getTrajectorySteps({ cascadeId, stepOffset }) {
      reads.push([cascadeId, stepOffset]);
      if (reads.length === 1) {
        attempted.resolve();
        const cause = Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
        throw Object.assign(new Error('RPC aborted', { cause }), { code: 10 });
      }
      return { steps: [{ error: { shortError: 'Model timed out' } }] };
    },
    record: captured.resolve,
  });
  const batch = { updates: { original: summary('track') } };
  summaries.write(batch);
  await attempted.promise;
  summaries.write(batch);
  await captured.promise;

  assert.deepEqual(reads, [['original', 11], ['original', 11]]);
  assert.deepEqual(reports.map(report => [report.conversationId, report.shortError]), [['original', 'Model timed out']]);
  assert.deepEqual(errors, []);
});

test('limits transient step attempts and cancels retries when collection stops', { timeout: 5000 }, async context => {
  const exhausted = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const reads = [];
  const { summaries, collector, reports } = collect(context, {
    async getTrajectorySteps({ cascadeId }) {
      reads.push(cascadeId);
      if (cascadeId === 'stopping') pending.resolve();
      throw Object.assign(new Error('RPC deadline exceeded'), { code: 4 });
    },
    onError: exhausted.resolve,
  });
  summaries.write({ updates: { unavailable: summary('first-track') } });
  assert.deepEqual(await exhausted.promise, { stage: 'step', code: 4 });
  summaries.write({ updates: { stopping: summary('other-track') } });
  await pending.promise;
  collector.stop();
  await collector.done;

  assert.deepEqual(reads, ['unavailable', 'unavailable', 'unavailable', 'stopping']);
  assert.deepEqual(reports, []);
});

test('reconnects and deduplicates replayed snapshots while restoring unrecorded failures', { timeout: 5000 }, async context => {
  const recovered = Promise.withResolvers();
  const capturedFirst = Promise.withResolvers();
  const firstStream = new PassThrough({ objectMode: true });
  const secondStream = new PassThrough({ objectMode: true });
  let subscriptions = 0;
  const reads = [];
  const { reports, errors } = collect(context, {
    subscribeSummaries({ signal }) {
      return addAbortSignal(signal, subscriptions++ ? secondStream : firstStream);
    },
    async getTrajectorySteps({ cascadeId }) {
      reads.push(cascadeId);
      if (cascadeId === 'not-loaded' && subscriptions === 1) {
        throw Object.assign(new Error('trajectory not found'), { code: 5 });
      }
      return { steps: [{ error: { errorId: cascadeId } }] };
    },
    record({ errorId }) {
      if (errorId === 'tracked') capturedFirst.resolve();
      else recovered.resolve();
    },
  });
  const batch = { updates: { tracked: summary('a'), 'not-loaded': summary('b') } };
  firstStream.write(batch);
  await capturedFirst.promise;
  firstStream.end();
  secondStream.write(batch);
  await recovered.promise;
  assert.deepEqual(reads, ['tracked', 'not-loaded', 'not-loaded']);
  assert.deepEqual(reports.map(report => report.errorId), ['tracked', 'not-loaded']);
  assert.deepEqual(errors, [{ stage: 'step', code: 5 }]);
});
