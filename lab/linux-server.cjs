'use strict';

const path = require('node:path');

// The patched Linux x64 language server a build ships for WSL and SSH hosts
// (the build writes linux-server.json beside this file); null when it has none.
function bundledLinuxServer() {
  let metadata;
  try {
    metadata = require('./linux-server.json');
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
  // Not process.resourcesPath: on macOS that is the Electron host's, not the app's.
  const resources = path.dirname(require('electron').app.getAppPath());
  return {
    path: path.join(resources, 'bin', metadata.file),
    sha256: metadata.sha256,
  };
}

module.exports = { bundledLinuxServer };
