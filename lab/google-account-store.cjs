'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function createGoogleAccountStore(storageFile, encryption, emailOf) {
  let emptyStore = false;
  const hasAccounts = () => !emptyStore && fs.existsSync(storageFile);
  function storageReady() {
    if (!encryption.isAvailable()) throw new Error('系统密钥存储不可用。');
  }
  function readStore() {
    storageReady();
    try {
      const envelope = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
      if (envelope.version !== 1 || typeof envelope.encrypted !== 'string') throw new Error();
      const data = JSON.parse(encryption.decrypt(Buffer.from(envelope.encrypted, 'base64')));
      if (!Array.isArray(data.accounts) || data.accounts.some(row => !row || emailOf(row.value).toLowerCase() !== row.email.toLowerCase()) ||
          new Set(data.accounts.map(row => row.email)).size !== data.accounts.length) throw new Error();
      emptyStore = !data.accounts.length;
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
      emptyStore = !data.accounts.length;
    } finally { fs.rmSync(temp, { force: true }); }
  }
  return { readStore, writeStore, hasAccounts };
}

module.exports = { createGoogleAccountStore };
