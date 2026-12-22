'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Electron's recursive rm can descend into Windows junctions. Inspect each
// entry without resolving it and use only non-recursive deletion primitives.
function removeEntryNoFollow(entry) {
  const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fs.unlinkSync(entry);
    return;
  }
  for (const name of fs.readdirSync(entry)) {
    removeEntryNoFollow(path.join(entry, name));
  }
  fs.rmdirSync(entry);
}

module.exports = { removeEntryNoFollow };
