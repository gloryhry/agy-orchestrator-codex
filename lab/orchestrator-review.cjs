'use strict';

// Global Orchestrator scheduled review cadence stored in the Lab userData directory.
// Pure Node module (no Electron imports) shared by desktop main process, language-server
// startup injection, and SSH/WSL bootstrap generation.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const FILE_NAME = 'orchestrator-review.json';
const BUILD_INFO_NAME = 'build-info.json';
const ENV_NAME = 'AGY_LAB_REVIEW_INTERVAL';
const DEFAULT_INTERVAL = 30;
const MIN_INTERVAL = 30;
const MAX_INTERVAL = 60;
const RECOMMENDED_INTERVAL = 45;
let activeInterval = null;

function normalizeInterval(value) {
  let n;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) return null;
    n = value;
  } else if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) {
    n = Number(value.trim());
  } else {
    return null;
  }
  if (!Number.isSafeInteger(n) || n < MIN_INTERVAL || n > MAX_INTERVAL) return null;
  return n;
}

function reviewFile(userDataDir) {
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

function readReviewInterval(userDataDir) {
  const file = reviewFile(userDataDir);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return DEFAULT_INTERVAL;
    console.warn(`[agy-lab] 无法读取 Orchestrator 定时复核设置（${error?.code || error?.message || error}），使用默认 30 次。`);
    return DEFAULT_INTERVAL;
  }
  try {
    const parsed = JSON.parse(text);
    return normalizeInterval(parsed?.interval) ?? DEFAULT_INTERVAL;
  } catch {
    console.warn('[agy-lab] Orchestrator 定时复核设置文件格式无效，使用默认 30 次。');
    return DEFAULT_INTERVAL;
  }
}

function writeReviewInterval(userDataDir, value) {
  const interval = normalizeInterval(value);
  if (interval === null) throw new Error('定时复核间隔需为 30 至 60 的整数。');
  writeFileAtomic(reviewFile(userDataDir), JSON.stringify({ interval }, null, 2) + '\n');
  return interval;
}

function supportsReviewInterval(labDir = __dirname) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(labDir, BUILD_INFO_NAME), 'utf8'));
    return parsed?.orchestratorReview === true;
  } catch {
    return false;
  }
}

function readLaunchReviewInterval(userDataDir, labDir = __dirname) {
  return supportsReviewInterval(labDir) ? readReviewInterval(userDataDir) : DEFAULT_INTERVAL;
}

function reviewIntervalEnvValue(interval) {
  const normalized = normalizeInterval(interval);
  return normalized !== null && normalized > DEFAULT_INTERVAL ? String(normalized) : '';
}

// Applies the configured cadence to a child-process environment. At default 30 we
// clear any inherited override (any casing) so the server keeps official behavior.
function applyReviewIntervalEnv(env, userDataDir, labDir = __dirname) {
  const interval = readLaunchReviewInterval(userDataDir, labDir);
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === ENV_NAME.toLowerCase()) delete env[key];
  }
  if (interval > DEFAULT_INTERVAL) env[ENV_NAME] = String(interval);
  activeInterval = interval;
  return interval;
}

function reviewState(userDataDir, labDir = __dirname) {
  const supported = supportsReviewInterval(labDir);
  return {
    supported,
    interval: supported ? readReviewInterval(userDataDir) : DEFAULT_INTERVAL,
    active: activeInterval,
    defaultInterval: DEFAULT_INTERVAL,
    minInterval: MIN_INTERVAL,
    maxInterval: MAX_INTERVAL,
    recommendedInterval: RECOMMENDED_INTERVAL,
  };
}

async function saveReviewInterval(value, { userDataDir, restartWith, proxyRecovery = false, labDir = __dirname } = {}) {
  const next = normalizeInterval(value);
  if (next === null) throw new Error('定时复核间隔需为 30 至 60 的整数。');
  if (!supportsReviewInterval(labDir)) throw new Error('当前构建不支持调整 Orchestrator 定时复核间隔。');
  const prev = readReviewInterval(userDataDir);
  if (next === prev) {
    return { ...reviewState(userDataDir, labDir), restarted: false, changed: false };
  }
  let restarted = false;
  if (proxyRecovery) {
    writeReviewInterval(userDataDir, next);
  } else {
    restarted = Boolean(await restartWith(async wasRunning => {
      writeReviewInterval(userDataDir, next);
      return wasRunning;
    }));
  }
  return { ...reviewState(userDataDir, labDir), restarted, changed: true };
}

module.exports = {
  FILE_NAME,
  ENV_NAME,
  DEFAULT_INTERVAL,
  MIN_INTERVAL,
  MAX_INTERVAL,
  RECOMMENDED_INTERVAL,
  normalizeInterval,
  readReviewInterval,
  writeReviewInterval,
  supportsReviewInterval,
  readLaunchReviewInterval,
  reviewIntervalEnvValue,
  applyReviewIntervalEnv,
  reviewState,
  saveReviewInterval,
};
