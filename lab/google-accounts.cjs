'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { credentialStorage } = require('./credential-storage.cjs');
const { labSlot } = require('./google-credential-slot.cjs');
const restarter = require('./ls-restart.cjs');

function credentialOf(slot, value) {
  try {
    const data = JSON.parse(slot.payloadOf(value));
    if (typeof data?.token?.refresh_token !== 'string' || !data.token.refresh_token ||
        typeof data.id_token_email !== 'string' || !data.id_token_email) throw new Error();
    return { email: data.id_token_email, refreshToken: data.token.refresh_token };
  } catch {
    throw new Error('无法识别 Lab 的 Google 登录格式。');
  }
}
const emailOf = (slot, value) => credentialOf(slot, value).email;

function createGoogleAccounts({ storageFile, encryption, slot, restartWith }) {
  let mutating = false;
  let queue = Promise.resolve();
  function serialize(action) {
    const task = queue.then(action);
    queue = task.then(() => undefined, () => undefined);
    return task;
  }
  function storageReady() {
    if (!encryption.isAvailable()) throw new Error('系统密钥存储不可用。');
  }
  function readStore() {
    storageReady();
    try {
      const envelope = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
      if (envelope.version !== 1 || typeof envelope.encrypted !== 'string') throw new Error();
      const data = JSON.parse(encryption.decrypt(Buffer.from(envelope.encrypted, 'base64')));
      if (!Array.isArray(data.accounts) || data.accounts.some(row => !row || emailOf(slot, row.value) !== row.email) ||
          new Set(data.accounts.map(row => row.email)).size !== data.accounts.length) throw new Error();
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return { accounts: [] };
      throw new Error('无法读取已保存的 Google 账号，原文件未更改。');
    }
  }
  function writeStore(data) {
    storageReady();
    fs.mkdirSync(path.dirname(storageFile), { recursive: true, mode: 0o700 });
    const temp = `${storageFile}.${crypto.randomUUID()}.tmp`;
    try {
      const encrypted = Buffer.from(encryption.encrypt(JSON.stringify(data))).toString('base64');
      fs.writeFileSync(temp, JSON.stringify({ version: 1, encrypted }), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, storageFile);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  async function sync() {
    const data = readStore();
    const value = await slot.read();
    if (value === undefined) return { data, current: undefined };
    const { email: current, refreshToken } = credentialOf(slot, value);
    // An imported account carries the typed email until the language server verifies it.
    // Its refresh token identifies the row even if the verified email already has a saved row.
    const matching = data.accounts.filter(row => credentialOf(slot, row.value).refreshToken === refreshToken);
    const saved = data.accounts.find(row => row.email === current) ?? matching[0];
    const duplicates = new Set(matching.filter(row => row !== saved));
    if (!saved || saved.value !== value || saved.email !== current || duplicates.size) {
      if (saved) Object.assign(saved, { email: current, value });
      else data.accounts.push({ email: current, value });
      if (duplicates.size) data.accounts = data.accounts.filter(row => !duplicates.has(row));
      writeStore(data);
    }
    return { data, current };
  }
  async function listNow() {
    if (slot.isAvailable && !await slot.isAvailable()) return { supported: false, accounts: [] };
    const { data, current } = await sync();
    return { supported: true, accounts: data.accounts.map(row => ({ email: row.email, current: row.email === current })) };
  }
  function list() {
    return serialize(listNow);
  }
  async function mutation(action) {
    if (mutating) throw new Error('正在切换 Google 账号。');
    mutating = true;
    try {
      return await serialize(async () => {
        if (slot.isAvailable && !await slot.isAvailable()) {
          throw new Error('系统密钥环（Secret Service）或 Python 的 libsecret 绑定不可用，暂不支持切换 Google 账号。');
        }
        return action();
      });
    } finally { mutating = false; }
  }
  async function switchTo(email) {
    return mutation(async () => {
      const { data, current } = await sync();
      const target = data.accounts.find(row => row.email === email);
      if (!target) throw new Error('该 Google 账号已移除。');
      if (current !== email) await restartWith(() => slot.write(target.value));
      return listNow();
    });
  }
  async function prepareAdd() {
    return mutation(async () => {
      const { current } = await sync();
      if (current !== undefined) await restartWith(() => slot.remove());
      return listNow();
    });
  }
  // The language server exchanges the refresh token itself once the account is switched to, so an
  // import only stores the two fields Lab reads, in the slot's native format.
  async function importAccounts(entries) {
    return mutation(async () => {
      const { data } = await sync();
      const known = new Set(data.accounts.flatMap(row => [row.email, credentialOf(slot, row.value).refreshToken]));
      const added = entries.filter(entry => !known.has(entry.email) && !known.has(entry.refreshToken));
      if (added.length) {
        data.accounts.push(...added.map(({ email, refreshToken }) => ({ email,
          value: slot.valueOf(JSON.stringify({ token: { refresh_token: refreshToken }, id_token_email: email })) })));
        writeStore(data);
      }
      return { ...await listNow(), imported: added.length, skipped: entries.length - added.length };
    });
  }
  async function remove(email) {
    return mutation(async () => {
      const { data, current } = await sync();
      if (!data.accounts.some(row => row.email === email)) throw new Error('该 Google 账号已移除。');
      if (current === email) await restartWith(() => slot.remove());
      data.accounts = data.accounts.filter(row => row.email !== email);
      writeStore(data);
      return listNow();
    });
  }
  return { list, switchTo, prepareAdd, importAccounts, remove };
}

let singleton;
function defaults() {
  if (!singleton) {
    const slot = labSlot();
    if (!slot) {
      const unsupported = async () => { throw new Error('此平台暂不支持切换 Google 账号。'); };
      singleton = { list: async () => ({ supported: false, accounts: [] }),
        switchTo: unsupported, prepareAdd: unsupported, importAccounts: unsupported, remove: unsupported };
    } else {
      const { app, safeStorage } = require('electron');
      singleton = createGoogleAccounts({ storageFile: path.join(app.getPath('userData'), 'google-accounts.json'), slot,
        encryption: credentialStorage(safeStorage), restartWith: restarter.restartWith });
    }
  }
  return singleton;
}
module.exports = { createGoogleAccounts,
  ...Object.fromEntries(['list', 'switchTo', 'prepareAdd', 'importAccounts', 'remove'].map(key => [key, (...args) => {
    if (process.platform === 'win32' && require('./wsl.cjs').isActive()) {
      if (key === 'list') return Promise.resolve({ supported: false, accounts: [] });
      return Promise.reject(new Error('WSL 工作区暂不支持切换 Google 账号。'));
    }
    return defaults()[key](...args);
  }])) };
