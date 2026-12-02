'use strict';

// Encrypts CLI credentials with a random key held by the operating system's credential store,
// standing in for Electron safeStorage. Files keep only ciphertext; the key never touches disk
// in clear text and never appears on a command line.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const SERVICE = 'agy-lab-cli';
const ACCOUNT = 'credential-key';
const FORMAT = 1;
const KEY_PATTERN = /^[0-9a-f]{64}$/;

function run(command, args, input) {
  return execFileSync(command, args, {
    input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000, windowsHide: true,
  }).trim();
}

const macBackend = {
  read() {
    try {
      return run('security', ['find-generic-password', '-s', SERVICE, '-a', ACCOUNT, '-w']);
    } catch (error) {
      if (error.status === 44) return;
      throw error;
    }
  },
  // `security -i` takes the command from standard input, so the key stays off the process list.
  write(value) {
    run('security', ['-i'], `add-generic-password -U -s ${SERVICE} -a ${ACCOUNT} -l "AGY Lab CLI" -w ${value}\n`);
  },
};

const linuxBackend = {
  read() {
    try {
      return run('secret-tool', ['lookup', 'service', SERVICE, 'account', ACCOUNT]) || undefined;
    } catch (error) {
      // secret-tool exits 1 without output when the item does not exist.
      if (error.status === 1 && !String(error.stderr).trim()) return;
      throw error;
    }
  },
  write(value) {
    run('secret-tool', ['store', '--label=AGY Lab CLI', 'service', SERVICE, 'account', ACCOUNT], value);
  },
};

const DPAPI = mode => `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;` +
  `$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());` +
  `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${mode}($b,$null,'CurrentUser'))`;

function windowsBackend(directory) {
  const file = path.join(directory, 'credential-key.dpapi');
  const powershell = args => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', args[0]], args[1]);
  return {
    read() {
      let sealed;
      try {
        sealed = fs.readFileSync(file, 'utf8').trim();
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      return Buffer.from(powershell([DPAPI('Unprotect'), sealed]), 'base64').toString('utf8');
    },
    write(value) {
      const sealed = powershell([DPAPI('Protect'), Buffer.from(value).toString('base64')]);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, sealed + '\n', { mode: 0o600, flag: 'wx' });
    },
  };
}

function platformBackend(directory) {
  if (process.platform === 'darwin') return macBackend;
  if (process.platform === 'win32') return windowsBackend(directory);
  return linuxBackend;
}

function createKeyringEncryption(directory, backend = platformBackend(directory)) {
  let key;

  function masterKey() {
    if (key) return key;
    let value;
    try {
      value = backend.read();
      if (value === undefined) {
        value = randomBytes(32).toString('hex');
        backend.write(value);
        // Read back so a store that silently drops items fails now rather than after sign-in.
        if (backend.read() !== value) throw new Error('写入后无法读回');
      }
    } catch (error) {
      throw new Error(`系统钥匙串不可用：${error.message.split('\n')[0]}`);
    }
    if (!KEY_PATTERN.test(value)) throw new Error('系统钥匙串中的 AGY Lab CLI 密钥格式无效。');
    key = Buffer.from(value, 'hex');
    return key;
  }

  return {
    get keyLockResource() {
      if (backend === macBackend || backend === linuxBackend) {
        return path.join(os.userInfo().homedir, '.agy-lab-cli', 'credential-key');
      }
      return backend.keyLockResource ?? path.join(directory, 'credential-key');
    },
    masterKey,
    isAvailable() {
      try {
        masterKey();
        return true;
      } catch {
        return false;
      }
    },
    encrypt(text) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', masterKey(), iv);
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return Buffer.concat([Buffer.from([FORMAT]), iv, cipher.getAuthTag(), body]);
    },
    decrypt(buffer) {
      if (buffer.length < 29 || buffer[0] !== FORMAT) throw new Error('无法识别的凭据格式。');
      const decipher = createDecipheriv('aes-256-gcm', masterKey(), buffer.subarray(1, 13));
      decipher.setAuthTag(buffer.subarray(13, 29));
      return Buffer.concat([decipher.update(buffer.subarray(29)), decipher.final()]).toString('utf8');
    },
  };
}

module.exports = { createKeyringEncryption };
