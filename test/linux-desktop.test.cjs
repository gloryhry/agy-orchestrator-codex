'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDesktopAction } = require('../lab/linux-desktop.cjs');
const shortcuts = require('../lab/menu-actions.cjs').map(({ actionId, label, flag }) => [actionId, label, flag]);

test('each launcher shortcut opens its matching action on cold and warm launches', () => {
  for (const [id, , flag] of shortcuts) {
    const opened = [];
    const handlers = Object.fromEntries(shortcuts.map(([key]) => [key, () => opened.push(key)]));
    const dispatcher = createDesktopAction(handlers, ['app', flag]);
    assert.deepEqual(opened, []);
    dispatcher.ready();
    dispatcher.ready();
    assert.deepEqual(opened, [id]);
    assert.equal(dispatcher.handle(['app', flag]), true);
    assert.deepEqual(opened, [id, id]);
  }
});

test('keeps different early requests in order and leaves normal launches and login URLs to the host', () => {
  const opened = [];
  const handlers = Object.fromEntries(shortcuts.map(([id]) => [id, () => opened.push(id)]));
  const dispatcher = createDesktopAction(handlers, ['app']);
  assert.equal(dispatcher.handle(['app']), false);
  assert.equal(dispatcher.handle(['app', 'agy-lab://oauth-success']), false);
  assert.equal(dispatcher.handle(['app', '--agy-lab-export-errors']), true);
  assert.equal(dispatcher.handle(['app', '--agy-lab-show-cloud-inventory']), true);
  assert.equal(dispatcher.handle(['app', '--agy-lab-export-errors']), true);
  assert.deepEqual(opened, []);
  dispatcher.ready();
  assert.deepEqual(opened, ['ExportErrors', 'CloudInventory']);
});
