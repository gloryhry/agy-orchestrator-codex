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
const { replaceWithLink } = require('./shared-config.cjs');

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

function shareOne(labAppDir, originalAppDir, rel, platform) {
  const source = path.join(originalAppDir, rel);
  // An empty directory on the original side, never the Lab's history: the two are not merged.
  fs.mkdirSync(source, { recursive: true });
  const linked = replaceWithLink(path.join(labAppDir, rel), source, true, platform);
  if (!linked) return null;
  return linked.kept ? `linked; Lab history kept at ${linked.kept}` : 'linked';
}

function separateOne(labAppDir, rel) {
  const target = path.join(labAppDir, rel);
  const current = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!current?.isSymbolicLink()) return null;
  fs.unlinkSync(target);
  const kept = `${target}.lab-local`;
  if (!fs.existsSync(kept)) return 'unlinked';
  fs.renameSync(kept, target);
  return 'restored the Lab history';
}

function applyHistoryMode(labAppDir, originalAppDir, mode, { platform = process.platform, log = console } = {}) {
  for (const rel of HISTORY) {
    try {
      const note = mode === 'shared' ? shareOne(labAppDir, originalAppDir, rel, platform) : separateOne(labAppDir, rel);
      if (note) log.info(`[agy-lab] history ${rel}: ${note}`);
    } catch (error) {
      log.error(`[agy-lab] could not ${mode === 'shared' ? 'share' : 'separate'} ${rel}: ${error.message}`);
    }
  }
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
