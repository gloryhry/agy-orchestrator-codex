'use strict';

// Runtime configuration for external-model idle waits (3–15 integer minutes).
// CLI reads only the startup environment or the default. Desktop explicitly initializes
// the stored file from its main process, where all proxy requests run.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { readJson } = require('./json-file.cjs');

const FILE_NAME = 'model-idle.json';
const ENV_NAME = 'AGY_LAB_MODEL_IDLE_MINUTES';
const DEFAULT_MODEL_IDLE_MINUTES = 15;
const MIN_MODEL_IDLE_MINUTES = 3;
const MAX_MODEL_IDLE_MINUTES = 15;
const MINUTE_MS = 60_000;

function parseEnvMinutes(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || /[^0-9]/.test(raw)) return null;
  const minutes = Number(raw);
  return Number.isSafeInteger(minutes) && minutes >= MIN_MODEL_IDLE_MINUTES && minutes <= MAX_MODEL_IDLE_MINUTES
    ? minutes : null;
}

function invalidEnvWarning() {
  return `[agy-lab] Ignoring invalid ${ENV_NAME}; expected an integer from ${MIN_MODEL_IDLE_MINUTES} to ${MAX_MODEL_IDLE_MINUTES}. Using ${DEFAULT_MODEL_IDLE_MINUTES} minutes.`;
}

function resolveModelIdleMinutes(raw) {
  if (raw === undefined) return DEFAULT_MODEL_IDLE_MINUTES;
  const minutes = parseEnvMinutes(raw);
  if (minutes !== null) return minutes;
  console.warn(invalidEnvWarning());
  return DEFAULT_MODEL_IDLE_MINUTES;
}

function normalizeModelIdleMinutes(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= MIN_MODEL_IDLE_MINUTES && value <= MAX_MODEL_IDLE_MINUTES
      ? value : null;
  }
  if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) && n >= MIN_MODEL_IDLE_MINUTES && n <= MAX_MODEL_IDLE_MINUTES ? n : null;
  }
  return null;
}

const rawEnv = process.env[ENV_NAME];
const parsedEnv = rawEnv === undefined ? null : parseEnvMinutes(rawEnv);
const envOverride = parsedEnv !== null;
if (rawEnv !== undefined && !envOverride) console.warn(invalidEnvWarning());

const STARTUP_MODEL_IDLE_MINUTES = envOverride ? parsedEnv : DEFAULT_MODEL_IDLE_MINUTES;

let initialized = false;
let userDataDir;
let storedMinutes = DEFAULT_MODEL_IDLE_MINUTES;
let configInvalid = false;

function effectiveMinutes() {
  if (envOverride) return parsedEnv;
  return initialized ? storedMinutes : DEFAULT_MODEL_IDLE_MINUTES;
}

function getModelIdleSnapshot() {
  const minutes = effectiveMinutes();
  return {
    minutes,
    timeoutMs: minutes * MINUTE_MS,
    envOverride,
    defaultMinutes: DEFAULT_MODEL_IDLE_MINUTES,
  };
}

function getModelIdleState() {
  return {
    minutes: effectiveMinutes(),
    savedMinutes: initialized ? storedMinutes : DEFAULT_MODEL_IDLE_MINUTES,
    envOverride,
    defaultMinutes: DEFAULT_MODEL_IDLE_MINUTES,
    minMinutes: MIN_MODEL_IDLE_MINUTES,
    maxMinutes: MAX_MODEL_IDLE_MINUTES,
    configInvalid,
    initialized,
  };
}

function filePath() {
  return path.join(userDataDir, FILE_NAME);
}

function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function initModelIdle(directory) {
  if (typeof directory !== 'string' || !directory) throw new TypeError('Desktop userData directory is required');
  initialized = true;
  userDataDir = directory;
  storedMinutes = DEFAULT_MODEL_IDLE_MINUTES;
  configInvalid = false;
  try {
    const parsed = readJson(filePath());
    if (parsed === undefined) return getModelIdleSnapshot();
    const minutes = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? normalizeModelIdleMinutes(parsed.minutes) : null;
    if (minutes === null) throw new Error('invalid model idle configuration');
    storedMinutes = minutes;
  } catch {
    configInvalid = true;
    storedMinutes = DEFAULT_MODEL_IDLE_MINUTES;
    console.warn(`[agy-lab] Model idle timeout config is invalid; using default ${DEFAULT_MODEL_IDLE_MINUTES} minutes.`);
  }
  return getModelIdleSnapshot();
}

function saveModelIdle(value) {
  if (envOverride) throw new Error(`启动环境变量 ${ENV_NAME} 已覆盖空闲超时设置。`);
  if (!initialized || !userDataDir) throw new Error('空闲超时设置仅在桌面主进程中可用。');
  const minutes = normalizeModelIdleMinutes(value);
  if (minutes === null) {
    throw new Error(`空闲超时需为 ${MIN_MODEL_IDLE_MINUTES} 至 ${MAX_MODEL_IDLE_MINUTES} 的整数分钟。`);
  }
  writeFileAtomic(filePath(), JSON.stringify({ minutes }, null, 2) + '\n');
  storedMinutes = minutes;
  configInvalid = false;
  return getModelIdleState();
}

module.exports = {
  FILE_NAME,
  ENV_NAME,
  DEFAULT_MODEL_IDLE_MINUTES,
  MIN_MODEL_IDLE_MINUTES,
  MAX_MODEL_IDLE_MINUTES,
  STARTUP_MODEL_IDLE_MINUTES,
  resolveModelIdleMinutes,
  normalizeModelIdleMinutes,
  initModelIdle,
  getModelIdleSnapshot,
  getModelIdleState,
  saveModelIdle,
};
