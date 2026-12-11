'use strict';
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { createLinuxCredentialSlot } = require('./google-credential-slot-linux.cjs');
const { createWindowsCredentialSlot } = require('./google-credential-slot-windows.cjs');
const execFile = promisify(childProcess.execFile);
const format = /^go-keyring-base64:[A-Za-z0-9+/]+={0,2}$/;
const KEYRING_UNAVAILABLE = '系统密钥环（Secret Service）或 Python 的 libsecret 绑定不可用，暂不支持切换 Google 账号。';

function createKeychainSlot({ service, account }) {
  function payloadOf(value) {
    if (typeof value !== 'string' || !format.test(value)) throw new Error('无法识别 Lab 的 Google 登录格式。');
    return Buffer.from(value.slice('go-keyring-base64:'.length), 'base64').toString('utf8');
  }
  function valueFromPayload(payload) {
    return 'go-keyring-base64:' + Buffer.from(payload, 'utf8').toString('base64');
  }
  async function read() {
    try {
      const { stdout } = await execFile('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w']);
      return stdout.replace(/\r?\n$/, '');
    } catch (error) {
      if (error.code === 44) return undefined;
      throw new Error('无法读取钥匙串中的 Google 登录。');
    }
  }
  async function write(value) {
    if (typeof value !== 'string' || !format.test(value)) throw new Error('无法识别 Lab 的 Google 登录格式。');
    const quote = value => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    if (/[\r\n]/.test(service) || /[\r\n]/.test(account)) throw new Error('无法写入钥匙串中的 Google 登录。');
    await new Promise((resolve, reject) => {
      const process = childProcess.spawn('/usr/bin/security', ['-i'], { stdio: ['pipe', 'ignore', 'ignore'] });
      const fail = () => reject(new Error('无法写入钥匙串中的 Google 登录。'));
      process.on('error', fail);
      process.stdin.on('error', fail);
      process.on('close', code => code === 0 ? resolve() : fail());
      process.stdin.end(`add-generic-password -U -s ${quote(service)} -a ${quote(account)} -w ${value}\n`);
    });
    const written = await read().catch(() => { throw new Error('无法写入钥匙串中的 Google 登录。'); });
    if (written !== value) throw new Error('无法写入钥匙串中的 Google 登录。');
  }
  async function remove() {
    try {
      await execFile('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account]);
    } catch (error) {
      if (error.code !== 44) throw new Error('无法移除钥匙串中的 Google 登录。');
    }
  }
  return { read, write, remove, payloadOf, valueFromPayload };
}
function isForceFileEnv(env) {
  return ['1', 'true'].includes(String(env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || '').trim().toLowerCase());
}
function statIfPresent(file) {
  if (!file) return undefined;
  try { return fs.statSync(file); } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}
function isKeyringMarkerActive(file, ttl) {
  const stat = statIfPresent(file);
  if (!stat) return false;
  const age = Date.now() - stat.mtimeMs;
  return age >= 0 && age < ttl;
}
function readFileRaw(file) {
  try { return fs.readFileSync(file); } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}
function readFilePayload(file) {
  const text = readFileRaw(file)?.toString('utf8');
  return text?.trim() ? text : undefined;
}
function removeFile(file) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
function writeFileBytes(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}
function isTokenlessPayload(payload) {
  try {
    const data = JSON.parse(payload);
    return Boolean(data && typeof data === 'object' && !Array.isArray(data) && data.token === null);
  } catch { return false; }
}
function isUnifiedPayload(payload) {
  try { return JSON.parse(payload)?.unified === true; } catch { return false; }
}
async function keyringReady(keyring) {
  return keyring?.isAvailable ? await keyring.isAvailable() : Boolean(keyring);
}

function createCompositeCredentialSlot({ keyring, filePath, keyringMarkerPath, unifiedKeyring,
  unifiedFilePath, unifiedFlagPath, env = process.env, markerTtlMs = 60 * 60 * 1000 }) {
  const regular = { kr: keyring, fp: filePath };
  const unified = { kr: unifiedKeyring, fp: unifiedFilePath };
  const active = () => statIfPresent(unifiedFlagPath) ? unified : regular;
  const fileValue = file => {
    const payload = readFilePayload(file);
    return payload !== undefined && !isTokenlessPayload(payload) ? keyring.valueFromPayload(payload) : undefined;
  };

  async function requireKeyring(kr) {
    if (!await keyringReady(kr)) throw new Error(KEYRING_UNAVAILABLE);
  }
  async function read() {
    const { kr, fp } = active();
    if (isForceFileEnv(env)) return fileValue(fp);
    await requireKeyring(kr);
    if (isKeyringMarkerActive(keyringMarkerPath, markerTtlMs)) return fileValue(fp);
    let value;
    let readError;
    try { value = await kr.read(); } catch (error) { readError = error; }
    if (value !== undefined) {
      let tokenless = false;
      try { tokenless = isTokenlessPayload(kr.payloadOf(value)); } catch { /* Return malformed values for validation. */ }
      if (!tokenless) return value;
    }
    const fallback = fileValue(fp);
    if (fallback !== undefined) return fallback;
    if (readError) throw readError;
    return value;
  }
  async function write(value) {
    const payload = keyring.payloadOf(value);
    const isUnified = isUnifiedPayload(payload);
    const hadUnifiedFlag = Boolean(statIfPresent(unifiedFlagPath));
    const target = isUnified ? unified : regular;
    const other = isUnified ? regular : unified;
    if (isForceFileEnv(env)) {
      writeFileBytes(target.fp, payload);
      if (isUnified !== hadUnifiedFlag) {
        if (isUnified) writeFileBytes(unifiedFlagPath, '');
        else removeFile(unifiedFlagPath);
        removeFile(other.fp);
      }
      return;
    }
    await requireKeyring(target.kr);
    if (isUnified !== hadUnifiedFlag && other.kr) await requireKeyring(other.kr);
    let writeError;
    try { await target.kr.write(value); } catch (error) { writeError = error; }
    if (!writeError) {
      removeFile(target.fp);
    } else {
      const previous = readFileRaw(target.fp);
      writeFileBytes(target.fp, payload);
      try {
        await target.kr.remove();
      } catch (error) {
        if (previous !== undefined) writeFileBytes(target.fp, previous);
        else removeFile(target.fp);
        throw new Error(error.message || writeError.message, { cause: error });
      }
    }
    if (isUnified !== hadUnifiedFlag) {
      if (isUnified) writeFileBytes(unifiedFlagPath, '');
      else removeFile(unifiedFlagPath);
      if (other.kr) {
        try {
          await other.kr.remove();
        } catch (error) {
          if (hadUnifiedFlag) writeFileBytes(unifiedFlagPath, '');
          else removeFile(unifiedFlagPath);
          throw error;
        }
      }
      removeFile(other.fp);
    }
    if (!writeError) removeFile(keyringMarkerPath);
  }
  async function remove() {
    const hadUnifiedFlag = Boolean(statIfPresent(unifiedFlagPath));
    if (!isForceFileEnv(env)) {
      await requireKeyring(keyring);
      if (hadUnifiedFlag && unifiedKeyring) await requireKeyring(unifiedKeyring);
      await keyring.remove();
      if (hadUnifiedFlag && unifiedKeyring) await unifiedKeyring.remove();
    }
    removeFile(filePath);
    removeFile(unifiedFilePath);
    removeFile(unifiedFlagPath);
  }
  return {
    read, write, remove, payloadOf: keyring.payloadOf, valueFromPayload: keyring.valueFromPayload,
    ...(typeof keyring.isAvailable === 'function' && { isAvailable: () => keyring.isAvailable() }),
  };
}

function labSlot() {
  let createSlot;
  if (process.platform === 'darwin') createSlot = account => createKeychainSlot({ service: 'gemini', account });
  else if (process.platform === 'win32') createSlot = account => createWindowsCredentialSlot({ target: `gemini:${account}`, user: account });
  else if (process.platform === 'linux') createSlot = account => createLinuxCredentialSlot({ service: 'gemini', account });
  else return undefined;
  const directory = path.join(os.homedir(), '.agy-lab');
  return createCompositeCredentialSlot({
    keyring: createSlot('agy-lab-001'),
    filePath: path.join(directory, 'jetski-standalone-oauth-token'),
    keyringMarkerPath: path.join(directory, 'cache', 'agy-lab-001-keyring-unavailable'),
    unifiedKeyring: createSlot('agy-lab-001-unified'),
    unifiedFilePath: path.join(directory, 'jetski-standalone-oauth-token-unified'),
    unifiedFlagPath: path.join(directory, 'agy-lab-001-unified-session'),
  });
}
module.exports = { createKeychainSlot, createWindowsCredentialSlot, createCompositeCredentialSlot, labSlot };
