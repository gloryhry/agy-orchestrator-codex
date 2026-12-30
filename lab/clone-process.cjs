'use strict';

// Process spawning, exit waiting, and MCP snapshot helpers for Clone Manager.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_MCP_BYTES = 1024 * 1024;

function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function snapshotMasterMcp(masterDir, cloneDir) {
  const source = path.join(masterDir, 'gemini', 'config', 'mcp_config.json');
  const target = path.join(cloneDir, 'gemini', 'config', 'mcp_config.json');
  try {
    const stat = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.size > MAX_MCP_BYTES) return;
    writeFileAtomic(target, fs.readFileSync(source));
  } catch {
    // Non-fatal snapshot failure; clone keeps its own config.
  }
}

function buildSpawnArgs({ electronApp, cloneId, masterDir }) {
  const extra = [`--agy-lab-clone=${cloneId}`, `--agy-lab-master-dir=${masterDir}`];
  if (electronApp?.isPackaged) return extra;
  const appPath = electronApp?.getAppPath?.();
  return appPath ? [appPath, ...extra] : extra;
}

function buildSpawnEnv({ masterDir, clone, email, token, epoch, busUrl, proxyUrl }) {
  const env = {
    ...process.env,
    AGY_LAB_MASTER_DIR: masterDir,
    AGY_LAB_CONTROL_URL: busUrl,
    AGY_LAB_CLONE_TOKEN: token,
    AGY_LAB_CLONE_EPOCH: String(epoch),
    AGY_LAB_CLONE_PROXY_URL: proxyUrl,
    AGY_LAB_CLONE_EMAIL: email,
    AGY_LAB_CLONE_LABEL: clone.name,
    AGY_LAB_CLONE_COLOR: clone.color || '',
  };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'agy_lab_cred_home') delete env[key];
  }
  return env;
}

function waitForChildExit(child, timeoutMs = 5_000) {
  const exited = new Promise(resolve => {
    if (!child?.once) return resolve();
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    child.once('exit', finish);
    child.once('error', finish);
  });
  try { child?.kill?.('SIGTERM'); } catch { /* ignore */ }
  const timeout = new Promise(resolve => {
    const t = setTimeout(() => {
      try { child?.kill?.('SIGKILL'); } catch { /* ignore */ }
      resolve('timeout');
    }, timeoutMs);
    t.unref?.();
  });
  return Promise.race([exited, timeout]);
}

module.exports = {
  writeFileAtomic,
  snapshotMasterMcp,
  buildSpawnArgs,
  buildSpawnEnv,
  waitForChildExit,
};
