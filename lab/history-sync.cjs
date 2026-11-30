'use strict';

// Optionally shares conversation history with the original app (user request, 2026-11-29).
// "separate" (the default) keeps the Lab's own history. "shared" links the history directories
// to the original app's copies; the Lab's own ones are kept beside them as `*.lab-local` and
// come back when the user returns to "separate". The summary database and the legacy summaries
// file stay Lab-only: the language server rebuilds its summaries from the conversations
// directory at startup, and replaces the legacy file on every write, which would break a link.
// `presence` holds the per-conversation locks, so sharing it keeps the two apps from working
// in one conversation at once. Applied before the language server starts.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HISTORY = ['conversations', 'brain', 'annotations', 'chapter_titles', 'presence'];
const MODES = ['separate', 'shared'];

function settingFile(userData) {
  return path.join(userData, 'history-sync.json');
}

function readMode(userData) {
  const file = settingFile(userData);
  if (!fs.existsSync(file)) return 'separate';
  const { mode } = JSON.parse(fs.readFileSync(file, 'utf8'));
  return MODES.includes(mode) ? mode : 'separate';
}

// The language server keeps the history open, so a new mode applies on the next start.
function writeMode(userData, mode) {
  if (!MODES.includes(mode)) throw new Error('对话记录模式无效。');
  const file = settingFile(userData);
  fs.writeFileSync(file + '.tmp', JSON.stringify({ mode }), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
  return mode;
}

function prepareChanges(labAppDir, originalAppDir, mode, staging, platform) {
  const changes = [];
  for (const rel of HISTORY) {
    const target = path.join(labAppDir, rel);
    const current = fs.lstatSync(target, { throwIfNoEntry: false });
    const backup = `${target}.lab-local`;
    const savedLink = path.join(staging, `${rel}.previous`);
    if (mode === 'separate') {
      const replacement = fs.lstatSync(backup, { throwIfNoEntry: false }) ? backup : null;
      if (current?.isSymbolicLink() || (!current && replacement)) {
        changes.push({ rel, target, previous: current ? savedLink : null, replacement, backup });
      }
      continue;
    }
    const source = path.join(originalAppDir, rel);
    // Only empty directories are created on the original side; histories are never merged.
    fs.mkdirSync(source, { recursive: true });
    if (current?.isSymbolicLink() &&
        path.resolve(path.dirname(target), fs.readlinkSync(target)) === path.resolve(source)) continue;
    if (current && !current.isSymbolicLink() && fs.lstatSync(backup, { throwIfNoEntry: false })) {
      throw new Error(`无法保留 ${target}：${backup} 已存在。`);
    }
    const replacement = path.join(staging, `${rel}.link`);
    fs.symlinkSync(source, replacement, platform === 'win32' ? 'junction' : 'dir');
    changes.push({ rel, target, previous: current ? (current.isSymbolicLink() ? savedLink : backup) : null,
      replacement, backup });
  }
  return changes;
}

function rollbackChanges(changes, mode) {
  const failures = [];
  for (const change of changes.reverse()) {
    try {
      if (change.installed) {
        if (mode === 'shared') fs.unlinkSync(change.target);
        else fs.renameSync(change.target, change.backup);
      }
      if (change.moved) fs.renameSync(change.previous, change.target);
    } catch (error) {
      failures.push(`${change.rel}: ${error.message}`);
    }
  }
  return failures;
}

function applyHistoryMode(labAppDir, originalAppDir, mode, { platform = process.platform, log = console } = {}) {
  if (!MODES.includes(mode)) throw new Error('对话记录模式无效。');
  if (mode === 'separate' && !fs.existsSync(labAppDir)) return;
  fs.mkdirSync(labAppDir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(labAppDir, '.agy-history-'));
  let changes = [];
  let keepStaging = false;
  try {
    changes = prepareChanges(labAppDir, originalAppDir, mode, staging, platform);
    for (const change of changes) {
      if (change.previous) {
        fs.renameSync(change.target, change.previous);
        change.moved = true;
      }
      if (change.replacement) {
        fs.renameSync(change.replacement, change.target);
        change.installed = true;
      }
    }
  } catch (error) {
    const failures = rollbackChanges(changes, mode);
    keepStaging = failures.length > 0;
    const recovery = keepStaging ? ` 回滚未完成：${failures.join('; ')}。中间文件保留在 ${staging}。` : '';
    throw new Error(`无法切换对话记录：${error.message}${recovery}`, { cause: error });
  } finally {
    if (!keepStaging) fs.rmSync(staging, { recursive: true, force: true });
  }
  for (const change of changes) log.info(`[agy-lab] history ${change.rel}: ${mode}`);
}

// Whether the original app is running. A failed check counts as not running: it only decides
// whether to warn, and must not keep the Lab from starting.
// The Lab's own executables are named "Antigravity Lab" or live in "AGY Lab.app", so none matches.
function processCheck(platform) {
  if (platform === 'win32') return ['tasklist', ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH']];
  if (platform === 'darwin') return ['pgrep', ['-f', 'Antigravity\\.app/Contents/MacOS/Antigravity']];
  return ['pgrep', ['-x', 'antigravity']];
}

function originalRunning(platform = process.platform, run = spawnSync) {
  const [command, args] = processCheck(platform);
  const result = run(command, args, { encoding: 'utf8', timeout: 3000, windowsHide: true });
  if (result.error) return false;
  if (platform === 'win32') return /"Antigravity\.exe"/i.test(result.stdout || '');
  return result.status === 0;
}

// Registered before the original app's ready handlers, so the language server waits for the answer.
function warnIfOriginalRunning(app, dialog) {
  app.on('ready', () => {
    if (!originalRunning()) return;
    const choice = dialog.showMessageBoxSync({
      type: 'warning', buttons: ['退出 Lab', '仍然打开'], defaultId: 0, cancelId: 0,
      message: '原版 Antigravity 正在运行',
      detail: 'Lab 与原版共用对话记录，同时运行可能导致对话列表缺失。建议先退出原版，再打开 Lab。',
    });
    if (choice === 0) app.exit(0);
  });
}

module.exports = { HISTORY, readMode, writeMode, applyHistoryMode, originalRunning, warnIfOriginalRunning };
