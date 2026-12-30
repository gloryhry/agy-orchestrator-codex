'use strict';

// Filesystem helpers for idle-only history synchronization (no symlinks, bounded reads).
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { removeEntryNoFollow } = require('./safe-remove.cjs');

const VALID_CONV_ID = /^[a-zA-Z0-9_-]{4,128}$/;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_BRAIN_FILES = 500;

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function collectDirFiles(root, relPrefix, out, state) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (state.count >= MAX_BRAIN_FILES) return;
    if (entry.isSymbolicLink()) continue;
    const abs = path.join(root, entry.name);
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectDirFiles(abs, rel, out, state);
    } else if (entry.isFile()) {
      let stat;
      try { stat = fs.statSync(abs); } catch { continue; }
      if (stat.size > MAX_FILE_BYTES) continue;
      out.push({ rel: rel.replace(/\\/g, '/'), abs, mtimeMs: stat.mtimeMs });
      state.count += 1;
    }
  }
}

function collectConversationEntries(appDir, id) {
  const out = [];
  const state = { count: 0 };
  const pb = path.join(appDir, 'conversations', `${id}.pb`);
  const pbStat = fs.lstatSync(pb, { throwIfNoEntry: false });
  if (pbStat?.isFile()) {
    out.push({ rel: `conversations/${id}.pb`, abs: pb, mtimeMs: pbStat.mtimeMs });
    state.count += 1;
  }
  collectDirFiles(path.join(appDir, 'brain', id), `brain/${id}`, out, state);
  for (const bucket of ['annotations', 'chapter_titles']) {
    const dir = path.join(appDir, bucket);
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (name !== id && !name.startsWith(`${id}.`)) continue;
      const abs = path.join(dir, name);
      const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isFile() && stat.size <= MAX_FILE_BYTES) {
        out.push({ rel: `${bucket}/${name}`, abs, mtimeMs: stat.mtimeMs });
        state.count += 1;
      } else if (stat.isDirectory()) {
        collectDirFiles(abs, `${bucket}/${name}`, out, state);
      }
    }
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

function computeEntriesHash(entries) {
  const hash = crypto.createHash('sha256');
  for (const entry of entries) {
    hash.update(entry.rel + '\0');
    const buf = fs.readFileSync(entry.abs);
    hash.update(String(buf.length) + '\0');
    hash.update(buf);
  }
  return hash.digest('hex');
}

function removeLocalConversation(appDir, id) {
  const targets = [
    path.join(appDir, 'conversations', `${id}.pb`),
    path.join(appDir, 'brain', id),
  ];
  for (const bucket of ['annotations', 'chapter_titles']) {
    const dir = path.join(appDir, bucket);
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name === id || name.startsWith(`${id}.`)) targets.push(path.join(dir, name));
      }
    } catch { /* missing */ }
  }
  let removedAny = false;
  for (const target of targets) {
    if (!fs.lstatSync(target, { throwIfNoEntry: false })) continue;
    removeEntryNoFollow(target);
    removedAny = true;
  }
  return removedAny;
}

function installFileHardlinkOrCopy(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    try {
      fs.linkSync(source, temp);
    } catch (error) {
      if (!['EXDEV', 'ENOTSUP', 'EPERM', 'EACCES', 'ENOENT'].includes(error.code)) throw error;
      fs.copyFileSync(source, temp);
    }
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function listVaultEntryFiles(entryRoot, relPrefix, out) {
  let items;
  try { items = fs.readdirSync(entryRoot, { withFileTypes: true }); } catch { return; }
  for (const item of items) {
    if (item.isSymbolicLink()) continue;
    const abs = path.join(entryRoot, item.name);
    const rel = `${relPrefix}/${item.name}`;
    if (item.isDirectory()) listVaultEntryFiles(abs, rel, out);
    else if (item.isFile()) out.push({ rel: rel.replace(/\\/g, '/'), abs });
  }
}

module.exports = {
  VALID_CONV_ID,
  writeJsonAtomic,
  collectConversationEntries,
  computeEntriesHash,
  removeLocalConversation,
  installFileHardlinkOrCopy,
  listVaultEntryFiles,
};
