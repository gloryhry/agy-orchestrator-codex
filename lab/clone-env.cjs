'use strict';

// Clone runtime context and credential-home environment helpers.
// Pure Node module: no Electron or CLI imports.
const fs = require('node:fs');
const path = require('node:path');

const CLONES_ENABLED = false;
const CLONE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,23}$/;
const BUILD_INFO_NAME = 'build-info.json';
const ENV_CRED_HOME = 'AGY_LAB_CRED_HOME';
const ENV_FORCE_FILE = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE';

function isValidCloneId(id) {
  return typeof id === 'string' && id !== 'master' && CLONE_ID_PATTERN.test(id);
}

function argValue(argv, name) {
  const prefix = `--${name}=`;
  const item = (argv || []).find(arg => typeof arg === 'string' && arg.startsWith(prefix));
  return item === undefined ? undefined : item.slice(prefix.length);
}

function parseCloneContext(argv = process.argv, env = process.env, defaultMasterDir = null) {
  const rawCloneId = argValue(argv, 'agy-lab-clone');
  const rawMasterDir = argValue(argv, 'agy-lab-master-dir') || env?.AGY_LAB_MASTER_DIR || defaultMasterDir || null;
  const masterDir = rawMasterDir ? path.resolve(rawMasterDir) : null;
  if (rawCloneId === undefined) {
    return { isClone: false, masterDir };
  }
  if (!isValidCloneId(rawCloneId)) {
    throw new Error(`无效的分身标识：${rawCloneId}`);
  }
  if (!masterDir) {
    throw new Error('分身缺少主体数据目录（--agy-lab-master-dir）。');
  }
  const cloneDir = path.join(masterDir, 'clones', rawCloneId);
  const credHomeDir = path.join(cloneDir, 'cred-home');
  const epoch = Number(env?.AGY_LAB_CLONE_EPOCH) || 0;
  return {
    isClone: true,
    cloneId: rawCloneId,
    label: env?.AGY_LAB_CLONE_LABEL || rawCloneId,
    color: env?.AGY_LAB_CLONE_COLOR || '',
    masterDir,
    cloneDir,
    credHomeDir,
    controlUrl: env?.AGY_LAB_CONTROL_URL || '',
    controlToken: env?.AGY_LAB_CLONE_TOKEN || '',
    epoch,
    proxyUrl: env?.AGY_LAB_CLONE_PROXY_URL || '',
    assignedEmail: env?.AGY_LAB_CLONE_EMAIL || '',
  };
}

function supportsCloneCredHome(labDir = __dirname) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(labDir, BUILD_INFO_NAME), 'utf8'));
    return parsed?.cloneCredHome === true;
  } catch {
    return false;
  }
}

function stripEnvCaseInsensitive(env, targetName) {
  const lowered = targetName.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lowered) delete env[key];
  }
}

function applyCloneCredentialEnv(env, credHomeDir) {
  stripEnvCaseInsensitive(env, ENV_FORCE_FILE);
  stripEnvCaseInsensitive(env, ENV_CRED_HOME);
  env[ENV_FORCE_FILE] = '1';
  env[ENV_CRED_HOME] = credHomeDir;
  return env;
}

function clearCloneCredentialEnv(env) {
  stripEnvCaseInsensitive(env, ENV_CRED_HOME);
  return env;
}

module.exports = {
  CLONES_ENABLED,
  isValidCloneId,
  parseCloneContext,
  supportsCloneCredHome,
  applyCloneCredentialEnv,
  clearCloneCredentialEnv,
};
