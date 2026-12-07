'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createSiwcAuth, UNREADABLE_LOGIN } = require('./siwc.cjs');

function createSiwcAccounts({ directory, encryption, createAuth = createSiwcAuth }) {
  const indexFile = path.join(directory, 'chatgpt-accounts.json');
  const instances = new Map();
  const accountFile = id => path.join(directory, id === 'default' ? 'chatgpt-siwc.json' : `chatgpt-siwc-${id}.json`);
  function auth(id) {
    if (!instances.has(id)) instances.set(id, createAuth({ storageFile: accountFile(id), encryption }));
    return instances.get(id);
  }
  // One damaged login file must not hide or block the other accounts.
  function ifReadable(read, fallback) {
    try {
      return read();
    } catch (error) {
      if (error.code !== UNREADABLE_LOGIN) throw error;
      return fallback;
    }
  }
  const statusOf = id => ifReadable(() => auth(id).getStatus(), { status: 'unreadable', sharing: false });
  const isReadable = id => statusOf(id).status !== 'unreadable';
  function readIndex() {
    let contents;
    try {
      contents = fs.readFileSync(indexFile, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (fs.existsSync(accountFile('default')) && statusOf('default').status !== 'disconnected') {
        return { version: 1, active: 'default', ids: ['default'] };
      }
      return { version: 1, active: null, ids: [] };
    }
    try {
      const index = JSON.parse(contents);
      const validId = id => typeof id === 'string' && (id === 'default' ||
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id));
      if (index?.version !== 1 || !Array.isArray(index.ids) || !index.ids.every(validId) ||
          new Set(index.ids).size !== index.ids.length ||
          (index.ids.length ? !index.ids.includes(index.active) : index.active !== null)) throw new Error();
      return index;
    } catch {
      throw new Error('无法读取已保存的 ChatGPT 账号列表，原文件未更改。');
    }
  }
  function writeIndex(index) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = `${indexFile}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(index), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, indexFile);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  function requireAccount(index, id) {
    if (!index.ids.includes(id)) throw new Error('该 ChatGPT 账号已移除。');
    return auth(id);
  }
  function list() {
    const index = readIndex();
    return index.ids.map(id => ({ id, active: index.active === id, ...statusOf(id) }));
  }
  function discard(id) {
    fs.rmSync(accountFile(id), { force: true });
    instances.delete(id);
  }
  async function add(options) {
    readIndex();
    const id = crypto.randomUUID();
    const current = auth(id);
    try {
      await current.signIn(options);
      const index = readIndex();
      const subject = current.getSubject();
      if (index.ids.some(existing => ifReadable(() => auth(existing).getSubject()) === subject)) {
        await current.signOut();
        throw new Error('该 ChatGPT 账号已添加。请先在浏览器里切换到另一个 ChatGPT 账号，再添加。');
      }
      index.ids.push(id);
      if (index.active === null) index.active = id;
      writeIndex(index);
    } catch (error) {
      discard(id);
      throw error;
    }
    return list();
  }
  async function signIn(id, options) {
    await requireAccount(readIndex(), id).signIn(options);
    return list();
  }
  function setActive(id) {
    const index = readIndex();
    requireAccount(index, id);
    index.active = id;
    writeIndex(index);
    return list();
  }
  async function remove(id) {
    const initial = readIndex();
    const current = requireAccount(initial, id);
    const result = isReadable(id) ? await current.signOut()
      : { remoteRevoked: false, warning: '已移除本机记录；登录文件无法读取，未能撤销远端授权，请在 ChatGPT 设置中断开连接。' };
    const index = fs.existsSync(indexFile) ? readIndex() : initial;
    requireAccount(index, id);
    discard(id);
    index.ids = index.ids.filter(existing => existing !== id);
    if (index.active === id) index.active = index.ids.find(isReadable) ?? index.ids[0] ?? null;
    writeIndex(index);
    return { accounts: list(), remoteRevoked: result.remoteRevoked, warning: result.warning };
  }
  function getActiveAccount() {
    let active;
    try { ({ active } = readIndex()); } catch { return null; }
    if (active === null) return null;
    const info = statusOf(active);
    return { id: active, ...(info.account?.email ? { email: info.account.email } : {}) };
  }
  async function getAccessToken(signal, id) {
    const index = readIndex();
    const target = id ?? index.active;
    if (target === null) throw new Error('请登录 ChatGPT。');
    if (!index.ids.includes(target)) {
      throw new Error('指定的 ChatGPT 账号已移除，请重新选择账号或切换为跟随当前活动账号。');
    }
    return auth(target).getAccessToken(signal);
  }
  return { list, add, signIn, setActive, remove, getAccessToken, getActiveAccount };
}

module.exports = { createSiwcAccounts };
