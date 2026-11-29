'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDesktopAction } = require('../lab/linux-desktop.cjs');

test('opens Connections on cold launch, an early second instance, or a ready second instance', () => {
  const flag = '--agy-lab-open-connections';
  let opened = 0;
  const open = () => { opened++; };
  const cold = createDesktopAction(open, ['app', flag]);
  assert.equal(opened, 0);
  cold.ready();
  cold.ready();
  assert.equal(opened, 1);

  const warm = createDesktopAction(open, ['app']);
  assert.equal(warm.handle(['app', 'agy-lab://oauth-success']), false);
  assert.equal(warm.handle(['app', flag]), true);
  assert.equal(opened, 1);
  warm.ready();
  assert.equal(opened, 2);
  assert.equal(warm.handle(['app', flag]), true);
  assert.equal(opened, 3);
});
