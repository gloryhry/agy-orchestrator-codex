'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Large installer fixtures can exceed argv limits or stall synchronous stdin
// writes. Pass only paths to Python and keep the payload in the test directory.
function createZipWithPython(zipPath, files, prefix = '') {
  const spec = zipPath + '.json';
  fs.writeFileSync(spec, JSON.stringify(files), { flag: 'wx' });
  try {
    execFileSync('python3', ['-c', `
import json, sys, zipfile
from pathlib import Path
entries = json.loads(Path(sys.argv[2]).read_bytes())
with zipfile.ZipFile(sys.argv[1], 'w', compression=zipfile.ZIP_DEFLATED) as archive:
    for name, content in entries.items():
        archive.writestr(sys.argv[3] + name, content)
`, zipPath, spec, prefix], { timeout: 30000 });
  } finally {
    fs.unlinkSync(spec);
  }
}

// Use the package's actual file list so new platform modules are tested in updates too.
function cliInstallerScripts() {
  const root = path.resolve(__dirname, '../..');
  const names = execFileSync('python3', ['-c',
    'from package_cli_installer import INSTALL_FILES; print(*INSTALL_FILES, sep="\\n")',
  ], { cwd: path.join(root, 'scripts'), encoding: 'utf8' });
  return Object.fromEntries(names.trim().split(/\r?\n/).filter(name => name.startsWith('scripts/'))
    .map(name => [name, fs.readFileSync(path.join(root, name), 'utf8')]));
}

module.exports = { createZipWithPython, cliInstallerScripts };
