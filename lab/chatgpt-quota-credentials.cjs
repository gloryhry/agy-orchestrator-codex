'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { readJson } = require('./json-file.cjs');

function createQuotaCredentials(file, encryption) {
  function requireEncryption() {
    if (!encryption?.isAvailable?.()) {
      throw Object.assign(new Error('系统密钥存储不可用。'), { code: 'storage_unavailable' });
    }
  }

  function unreadable() {
    return Object.assign(new Error('无法读取已保存的 ChatGPT 额度授权，原文件未更改。'), { code: 'quota_store_unreadable' });
  }

  function read() {
    let envelope;
    try { envelope = readJson(file); } catch { throw unreadable(); }
    if (envelope === undefined) return {};
    if (envelope?.version !== 1 || typeof envelope.encrypted !== 'string') throw unreadable();
    requireEncryption();
    let data;
    try {
      data = JSON.parse(encryption.decrypt(Buffer.from(envelope.encrypted, 'base64')));
    } catch { throw unreadable(); }
    if (data?.version !== 1 || !data.accounts || typeof data.accounts !== 'object' || Array.isArray(data.accounts)) {
      throw unreadable();
    }
    return data.accounts;
  }

  function write(accounts) {
    requireEncryption();
    const encrypted = Buffer.from(encryption.encrypt(JSON.stringify({ version: 1, accounts }))).toString('base64');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify({ version: 1, encrypted }), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  return {
    read,
    checkAvailable() {
      requireEncryption();
      read();
    },
    save(id, record) {
      const accounts = read();
      accounts[id] = record;
      write(accounts);
    },
    remove(id) {
      const accounts = read();
      if (!Object.hasOwn(accounts, id)) return;
      delete accounts[id];
      write(accounts);
    },
  };
}

module.exports = { createQuotaCredentials };
