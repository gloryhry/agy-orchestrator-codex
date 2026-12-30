'use strict';

// Persistent fixed-identity clone registry stored under <masterDir>/clones/registry.json.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isValidCloneId } = require('./clone-env.cjs');

const PALETTE = [
  '#3b82f6', '#10b981', '#f59e0b', '#8b5cf6',
  '#ec4899', '#06b6d4', '#f97316', '#84cc16',
];
const MAX_CLONES = 16;
const MAX_NAME_LEN = 32;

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

function cleanName(value) {
  if (typeof value !== 'string') throw new Error('分身名称不能为空。');
  const name = value.trim();
  if (!name || name.length > MAX_NAME_LEN) throw new Error(`分身名称需为 1 至 ${MAX_NAME_LEN} 个字符。`);
  return name;
}

function cleanColor(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(value.trim())) {
    throw new Error('分身色标格式无效。');
  }
  return value.trim().toLowerCase();
}

function cleanEmail(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.includes('@')) throw new Error('绑定的 Google 账号无效。');
  return value.trim();
}

function cleanChatgptId(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new Error('绑定的 ChatGPT 账号无效。');
  return value.trim() || null;
}

function createCloneRegistry(masterDir) {
  const clonesDir = path.join(masterDir, 'clones');
  const file = path.join(clonesDir, 'registry.json');

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(parsed?.clones)) return { version: 1, clones: [] };
      return { version: 1, clones: parsed.clones.filter(row => row && isValidCloneId(row.id)) };
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, clones: [] };
      throw new Error(`无法读取分身清单：${error.message}`, { cause: error });
    }
  }

  function save(data) {
    writeJsonAtomic(file, { version: 1, clones: data.clones });
  }

  function nextId(clones) {
    for (let i = 1; i <= MAX_CLONES * 4; i++) {
      const id = `clone-${i}`;
      if (!clones.some(row => row.id === id)) return id;
    }
    return `clone-${crypto.randomBytes(4).toString('hex')}`;
  }

  function pickColor(clones, preferred) {
    if (preferred) return preferred;
    const used = new Set(clones.map(row => row.color));
    return PALETTE.find(color => !used.has(color)) || PALETTE[clones.length % PALETTE.length];
  }

  function list() {
    return load().clones.map(row => ({ ...row }));
  }

  function get(id) {
    if (!isValidCloneId(id)) return undefined;
    const row = load().clones.find(item => item.id === id);
    return row ? { ...row } : undefined;
  }

  function create({ name, color, preferredGoogleEmail, preferredChatgptAccountId } = {}) {
    const data = load();
    if (data.clones.length >= MAX_CLONES) throw new Error(`最多只能创建 ${MAX_CLONES} 个分身。`);
    const row = {
      id: nextId(data.clones),
      name: cleanName(name),
      color: pickColor(data.clones, cleanColor(color)),
      preferredGoogleEmail: cleanEmail(preferredGoogleEmail),
      preferredChatgptAccountId: cleanChatgptId(preferredChatgptAccountId),
      createdAt: new Date().toISOString(),
      lastLaunchedAt: null,
    };
    data.clones.push(row);
    save(data);
    return { ...row };
  }

  function update(id, patch = {}) {
    if (!isValidCloneId(id)) throw new Error('分身不存在。');
    const data = load();
    const row = data.clones.find(item => item.id === id);
    if (!row) throw new Error('分身不存在。');
    if (Object.hasOwn(patch, 'name')) row.name = cleanName(patch.name);
    if (Object.hasOwn(patch, 'color')) {
      const color = cleanColor(patch.color);
      if (color) row.color = color;
    }
    if (Object.hasOwn(patch, 'preferredGoogleEmail')) {
      row.preferredGoogleEmail = cleanEmail(patch.preferredGoogleEmail);
    }
    if (Object.hasOwn(patch, 'preferredChatgptAccountId')) {
      row.preferredChatgptAccountId = cleanChatgptId(patch.preferredChatgptAccountId);
    }
    if (Object.hasOwn(patch, 'lastLaunchedAt') && patch.lastLaunchedAt !== undefined) {
      row.lastLaunchedAt = patch.lastLaunchedAt;
    }
    save(data);
    return { ...row };
  }

  function remove(id) {
    if (!isValidCloneId(id)) throw new Error('分身不存在。');
    const data = load();
    const index = data.clones.findIndex(item => item.id === id);
    if (index < 0) throw new Error('分身不存在。');
    const [removed] = data.clones.splice(index, 1);
    save(data);
    return { ...removed };
  }

  return { list, get, create, update, remove, clonesDir };
}

module.exports = { createCloneRegistry, PALETTE, MAX_CLONES };
