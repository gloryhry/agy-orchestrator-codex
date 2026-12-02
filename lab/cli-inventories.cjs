'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { cliProcessIsRunning } = require('./cli-lock.cjs');

const SUMMARY = 'cloud-request-inventory.json';
const RETAINED_RUNS = 10;
// Before local recording was added, every dated run was a Google-mode run.
const RUN_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-(\d+)-(?:(local|google)-)?[a-z0-9]{6}$/i;

function runDirectories(directory) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const runs = [];
  for (const entry of entries) {
    const match = entry.isDirectory() && RUN_NAME.exec(entry.name);
    if (match) runs.push({
      id: entry.name, mode: match[2] ?? 'google', pid: Number(match[1]), directory: path.join(directory, entry.name),
    });
  }
  return runs;
}

function finishedAt(run) {
  const marker = fs.statSync(path.join(run.directory, '.completed'), { throwIfNoEntry: false });
  if (marker) return marker.mtimeMs;
  if (!cliProcessIsRunning(run.pid)) return fs.statSync(run.directory, { throwIfNoEntry: false })?.mtimeMs;
}

function pruneInventories(directory) {
  try {
    const finished = [];
    for (const run of runDirectories(directory)) {
      const time = finishedAt(run);
      if (time !== undefined) finished.push({ ...run, time });
    }
    finished.sort((a, b) => b.time - a.time || b.id.localeCompare(a.id));
    for (const run of finished.slice(RETAINED_RUNS)) fs.rmSync(run.directory, { recursive: true, force: true });
  } catch (error) {
    console.error('无法清理 CLI 请求清单：', error.message);
  }
}

function cliInventory(stateDir, mode) {
  const directory = path.join(stateDir, 'request-inventories');
  let folder;
  return {
    file() {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      pruneInventories(directory);
      const started = new Date().toISOString().replace(/:/g, '-');
      folder = fs.mkdtempSync(path.join(directory, `${started}-${process.pid}-${mode}-`));
      return path.join(folder, SUMMARY);
    },
    close() {
      if (!folder) return;
      try {
        fs.writeFileSync(path.join(folder, '.completed'), '', { mode: 0o600 });
      } catch (error) {
        console.error('无法标记 CLI 请求清单已结束：', error.message);
      }
      pruneInventories(directory);
    },
  };
}

function listCliInventories(stateDir) {
  const runs = [];
  for (const run of runDirectories(path.join(stateDir, 'request-inventories'))) {
    const summary = fs.statSync(path.join(run.directory, SUMMARY), { throwIfNoEntry: false });
    if (summary?.isFile()) runs.push({ ...run, updatedAt: summary.mtime, active: finishedAt(run) === undefined });
  }
  // The first CLI with inventories kept one Google summary and its call log directly in the CLI home.
  const legacy = fs.statSync(path.join(stateDir, SUMMARY), { throwIfNoEntry: false });
  if (legacy?.isFile()) runs.push({ id: 'legacy', mode: 'google', directory: stateDir, updatedAt: legacy.mtime });
  return runs.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
}

module.exports = { cliInventory, listCliInventories };
