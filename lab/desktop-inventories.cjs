'use strict';

// Stores each desktop run's request inventory and external-calls log in its own directory under
// `userData/request-inventories/desktop`, keeping the latest completed runs across restarts and
// preserving any legacy root-level inventory files untouched.
const fs = require('node:fs');
const path = require('node:path');

const SUMMARY = 'cloud-request-inventory.json';
const RETAINED_RUNS = 10;
const RUN_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-(\d+)-[a-z0-9]{6}$/i;

function desktopRunsDirectory(userData) {
  return path.join(userData, 'request-inventories', 'desktop');
}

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
    if (match) {
      runs.push({ id: entry.name, pid: Number(match[1]), directory: path.join(directory, entry.name) });
    }
  }
  return runs;
}

function runTimestamp(run) {
  const marker = fs.statSync(path.join(run.directory, '.completed'), { throwIfNoEntry: false });
  if (marker) return { time: marker.mtimeMs, completed: true };
  const summary = fs.statSync(path.join(run.directory, SUMMARY), { throwIfNoEntry: false });
  if (summary?.isFile()) return { time: summary.mtimeMs, completed: false };
  const dir = fs.statSync(run.directory, { throwIfNoEntry: false });
  if (dir) return { time: dir.mtimeMs, completed: false };
  return undefined;
}

function pruneDesktopInventories(directory, { keepDirectory, retain = RETAINED_RUNS } = {}) {
  try {
    const finished = [];
    for (const run of runDirectories(directory)) {
      if (keepDirectory && run.directory === keepDirectory) continue;
      const info = runTimestamp(run);
      if (!info) continue;
      // Only prune runs from previous sessions or explicitly completed runs.
      if (info.completed || run.pid !== process.pid) {
        finished.push({ ...run, time: info.time });
      }
    }
    finished.sort((a, b) => b.time - a.time || b.id.localeCompare(a.id));
    for (const run of finished.slice(retain)) {
      fs.rmSync(run.directory, { recursive: true, force: true });
    }
  } catch (error) {
    console.error('[agy-lab] 无法清理桌面请求清单：', error.code ?? error.name);
  }
}

function listDesktopInventories(userData) {
  const runs = [];
  const directory = desktopRunsDirectory(userData);
  for (const run of runDirectories(directory)) {
    const file = path.join(run.directory, SUMMARY);
    const summary = fs.statSync(file, { throwIfNoEntry: false });
    if (!summary?.isFile()) continue;
    const completed = Boolean(fs.statSync(path.join(run.directory, '.completed'), { throwIfNoEntry: false }));
    runs.push({ ...run, file, updatedAt: summary.mtime, completed });
  }
  const legacyFile = path.join(userData, SUMMARY);
  const legacy = fs.statSync(legacyFile, { throwIfNoEntry: false });
  if (legacy?.isFile()) {
    runs.push({ id: 'legacy', directory: userData, file: legacyFile, updatedAt: legacy.mtime, completed: true });
  }
  // Files written within the same filesystem timestamp tick tie; prefer the current layout
  // over the migrated legacy summary without hiding a genuinely newer legacy file.
  return runs.sort((a, b) => b.updatedAt - a.updatedAt ||
    Number(a.id === 'legacy') - Number(b.id === 'legacy') || b.id.localeCompare(a.id));
}

function latestDesktopInventory(userData, activeFile) {
  if (activeFile && fs.existsSync(activeFile)) return activeFile;
  return listDesktopInventories(userData)[0]?.file ?? path.join(userData, SUMMARY);
}

function desktopInventory(userData, { retain = RETAINED_RUNS } = {}) {
  const directory = desktopRunsDirectory(userData);
  let folder;
  let filePath;
  let closed = false;
  return {
    file() {
      if (filePath) return filePath;
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const started = new Date().toISOString().replace(/:/g, '-');
      folder = fs.mkdtempSync(path.join(directory, `${started}-${process.pid}-`));
      fs.chmodSync(folder, 0o700);
      filePath = path.join(folder, SUMMARY);
      pruneDesktopInventories(directory, { keepDirectory: folder, retain });
      return filePath;
    },
    currentPath() {
      return filePath;
    },
    close() {
      if (!folder || closed) return;
      closed = true;
      try {
        fs.writeFileSync(path.join(folder, '.completed'), '', { mode: 0o600 });
      } catch (error) {
        console.error('[agy-lab] 无法标记桌面请求清单已结束：', error.code ?? error.name);
      }
      pruneDesktopInventories(directory, { retain });
    },
  };
}

module.exports = {
  SUMMARY,
  RETAINED_RUNS,
  desktopRunsDirectory,
  desktopInventory,
  listDesktopInventories,
  latestDesktopInventory,
  pruneDesktopInventories,
};
