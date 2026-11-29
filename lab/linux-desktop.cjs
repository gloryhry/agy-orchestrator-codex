'use strict';

const ACTION = '--agy-lab-open-connections';

function createDesktopAction(open, launchArgs = process.argv) {
  const requested = args => args.slice(1).includes(ACTION);
  let ready = false;
  let pending = false;
  return {
    handle(args) {
      if (!requested(args)) return false;
      if (ready) open();
      else pending = true;
      return true;
    },
    ready() {
      if (ready) return;
      ready = true;
      if (pending || requested(launchArgs)) open();
    },
  };
}

module.exports = { createDesktopAction };
