'use strict';

const path = require('node:path');

// linux-server.json identifies the patched servers a build ships for WSL and SSH.
function bundledLinuxServer(arch = 'x64') {
  let metadata;
  try {
    metadata = require('./linux-server.json');
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
  let entry;
  if (metadata.servers && typeof metadata.servers === 'object') entry = metadata.servers[arch];
  else if (arch === 'x64') entry = metadata;
  if (!entry) return null;
  // Locate the bundled server in the resources directory alongside app.asar.
  const resources = path.dirname(require('electron').app.getAppPath());
  return {
    path: path.join(resources, 'bin', entry.file),
    sha256: entry.sha256,
  };
}

module.exports = { bundledLinuxServer };
