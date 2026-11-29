'use strict';

// Runs before the language server reads the Lab-only plugin configuration.
const fs = require('node:fs');
const path = require('node:path');
const SIDECAR = 'agy-context-speed/monitor';

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readConfig(file) {
  const bytes = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const config = bytes === null ? {} : JSON.parse(bytes.replace(/^\uFEFF/, ''));
  if (!object(config) || (config.sidecars !== undefined && !object(config.sidecars))) {
    throw new Error('Lab config.json and sidecars must contain JSON objects');
  }
  return { bytes, config };
}

function atomicJson(file, value) {
  const temporary = `${file}.${process.pid}-${require('node:crypto').randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function copyTree(source, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name), to = path.join(target, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
    else throw new Error(`unsupported context-speed payload entry: ${entry.name}`);
  }
}

function noLinks(paths) {
  for (const file of paths) {
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`refusing linked context-speed setup path: ${file}`);
    }
  }
}

function install(app, { payload = path.join(__dirname, 'context-speed-payload') } = {}) {
  const gemini = path.join(app.getPath('userData'), 'gemini');
  const configDir = path.join(gemini, 'config');
  const plugins = path.join(configDir, 'plugins');
  const target = path.join(plugins, 'agy-context-speed');
  const configFile = path.join(configDir, 'config.json');
  const marker = path.join(configDir, '.agy-lab-context-speed.json');
  noLinks([gemini, configDir, plugins, target, configFile, marker]);
  if (fs.existsSync(marker)) return false;
  const { bytes, config } = readConfig(configFile);

  if (fs.existsSync(target)) {
    const plugin = JSON.parse(fs.readFileSync(path.join(target, 'plugin.json'), 'utf8'));
    if (plugin.name !== 'agy-context-speed') throw new Error('Context & Speed plugin directory is already occupied');
  } else {
    fs.mkdirSync(plugins, { recursive: true });
    const temporary = fs.mkdtempSync(path.join(plugins, '.agy-context-speed-'));
    try {
      copyTree(payload, temporary);
      // Use the bundled Electron runtime rather than requiring a system Node.
      const sidecarFile = path.join(temporary, 'sidecars', 'monitor', 'sidecar.json');
      const sidecar = JSON.parse(fs.readFileSync(sidecarFile, 'utf8'));
      if (sidecar.command !== 'node' || !Array.isArray(sidecar.args) || !sidecar.args.includes('main.mjs')) {
        throw new Error('Unsupported Context & Speed sidecar command');
      }
      sidecar.command = process.execPath;
      sidecar.args = sidecar.args.map(arg => arg === 'main.mjs' ? 'lab-bootstrap.mjs' : arg);
      sidecar.env = { ...sidecar.env, ELECTRON_RUN_AS_NODE: '1' };
      fs.writeFileSync(sidecarFile, JSON.stringify(sidecar, null, 2) + '\n');
      fs.renameSync(temporary, target);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }

  if (!Object.hasOwn(config.sidecars || {}, SIDECAR)) {
    // Do not overwrite a concurrent settings edit. A later launch can retry.
    if (readConfig(configFile).bytes !== bytes) throw new Error('Lab config.json changed during plugin setup; retry on next launch');
    config.sidecars ??= {};
    config.sidecars[SIDECAR] = { enabled: true };
    atomicJson(configFile, config);
  }
  // This also remembers initialization if the user later removes the entry.
  atomicJson(marker, { schema_version: 1, plugin: SIDECAR });
  return true;
}

module.exports = { install };
