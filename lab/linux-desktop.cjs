'use strict';

const actions = require('./menu-actions.cjs');

function createDesktopAction(handlers, launchArgs = process.argv) {
  const pending = new Set();
  let ready = false;

  function handle(args) {
    const action = actions.find(({ flag }) => args.includes(flag, 1));
    if (!action) return false;
    if (ready) handlers[action.actionId]();
    else pending.add(action.actionId);
    return true;
  }

  handle(launchArgs);
  return {
    handle,
    ready() {
      if (ready) return;
      ready = true;
      for (const id of pending) handlers[id]();
      pending.clear();
    },
  };
}

module.exports = { createDesktopAction };
