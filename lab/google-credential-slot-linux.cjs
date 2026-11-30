'use strict';
const { execFile } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

let helper;

function runCommand(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout: 10000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function createLinuxCredentialSlot({ service, account, run = runCommand }) {
  function command(action, input) {
    helper ??= readFileSync(path.join(__dirname, 'google-credential-slot-linux.py'), 'utf8');
    return run('/usr/bin/python3', ['-I', '-c', helper, action, service, account], input);
  }
  async function isAvailable() {
    try {
      return await command('available') === 'login';
    } catch {
      return false;
    }
  }
  function payloadOf(value) {
    if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('无法识别 Lab 的 Google 登录格式。');
    return value;
  }
  async function execute(action, message, input) {
    try { return await command(action, input); } catch { throw new Error(message); }
  }
  async function read() {
    const value = await execute('read', '无法读取系统密钥环中的 Google 登录。');
    if (value) {
      let data;
      try { data = JSON.parse(value); } catch {}
      if (data?.token !== null) return value;
    }
  }
  async function write(value) {
    payloadOf(value);
    const message = '无法写入系统密钥环中的 Google 登录。';
    await execute('write', message, value);
    const written = await execute('read', message);
    if (written !== value) throw new Error(message);
  }
  async function remove() {
    await execute('remove', '无法移除系统密钥环中的 Google 登录。');
  }
  return { isAvailable, read, write, remove, payloadOf, valueFromPayload: payload => payload };
}

module.exports = { createLinuxCredentialSlot };
