'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCloneLeases } = require('../lab/clone-leases.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-clone-leases-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('exclusive lease prevents double login, increments epoch monotonically, and validates return tokens', t => {
  const dir = tempDir(t);
  let clock = 10_000;
  const alive = new Set([100, 200, 300]);
  const leases = createCloneLeases(dir, {
    isPidAlive: pid => alive.has(pid),
    now: () => clock,
    heartbeatTtlMs: 30_000,
  });

  const first = leases.acquireGoogleLease({ email: 'a@example.test', holderId: 'clone-1', pid: 100, label: '分身 1' });
  const second = leases.acquireGoogleLease({ email: 'b@example.test', holderId: 'clone-2', pid: 200, label: '分身 2' });
  assert.equal(first.epoch, 1);
  assert.equal(second.epoch, 2);

  // Same account cannot be leased by another clone while holder is alive.
  assert.throws(
    () => leases.acquireGoogleLease({ email: 'A@example.test', holderId: 'clone-2', pid: 200, label: '分身 2' }),
    /不能同时在多个窗口登录/,
  );
  assert.deepEqual(leases.isLeasedByClone('a@example.test'), {
    cloneId: 'clone-1', label: '分身 1', epoch: 1, pid: 100,
  });
  assert.equal(leases.isLeasedByClone('unused@example.test'), null);

  // Valid return token with matching epoch succeeds; stale epoch or wrong holder fails.
  assert.equal(leases.validateReturnToken({ email: 'a@example.test', holderId: 'clone-1', epoch: 1 }), true);
  assert.equal(leases.validateReturnToken({ email: 'a@example.test', holderId: 'clone-1', epoch: 0 }), false);
  assert.equal(leases.validateReturnToken({ email: 'a@example.test', holderId: 'clone-2', epoch: 1 }), false);

  // Release and reacquire bumps epoch, making old epoch permanently stale.
  assert.equal(leases.releaseClone('clone-1'), true);
  const third = leases.acquireGoogleLease({ email: 'a@example.test', holderId: 'clone-3', pid: 300, label: '分身 3' });
  assert.equal(third.epoch, 3);
  assert.equal(leases.validateReturnToken({ email: 'a@example.test', holderId: 'clone-1', epoch: 1 }), false);
  assert.equal(leases.validateReturnToken({ email: 'a@example.test', holderId: 'clone-3', epoch: 3 }), true);
});

test('reaps leases when holder pid dies or heartbeat expires, and persists monotonic epochs', t => {
  const dir = tempDir(t);
  let clock = 10_000;
  const alive = new Set([100, 200]);
  const leases = createCloneLeases(dir, {
    isPidAlive: pid => alive.has(pid),
    now: () => clock,
    heartbeatTtlMs: 30_000,
  });

  leases.acquireGoogleLease({ email: 'dead@example.test', holderId: 'clone-1', pid: 100, label: '分身 1' });
  leases.acquireGoogleLease({ email: 'stale@example.test', holderId: 'clone-2', pid: 200, label: '分身 2' });

  // PID dies -> reaped automatically.
  alive.delete(100);
  assert.equal(leases.isLeasedByClone('dead@example.test'), null);

  // Heartbeat expiry -> reaped once clock advances beyond TTL.
  clock += 25_000;
  assert.ok(leases.heartbeat('clone-2', { epoch: 2, status: 'running' }));
  clock += 20_000; // 20s after heartbeat (still alive)
  assert.ok(leases.isLeasedByClone('stale@example.test'));
  clock += 15_000; // 35s after heartbeat (> 30s TTL)
  assert.equal(leases.isLeasedByClone('stale@example.test'), null);

  // Reopening store keeps monotonic nextEpoch.
  const reopened = createCloneLeases(dir, { isPidAlive: pid => alive.has(pid), now: () => clock });
  const next = reopened.acquireGoogleLease({ email: 'c@example.test', holderId: 'clone-2', pid: 200, label: '分身 2' });
  assert.equal(next.epoch, 3);
});
