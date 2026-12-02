'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { rmSync } = require('node:fs');
const fs = require('node:fs/promises');
const http2 = require('node:http2');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { verifyRenewedGoogleProfile } = require('./google-backup.cjs');

const FILE_STORAGE_READY = 'Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set';
const LEGACY_FILE_STORAGE_READY = 'Using file-based token storage because SSH session detected';
const FILE_ONLY_VERSIONS = new Set(['2.36.0', '2.37.0']);
const LEGACY_VERSIONS = new Set(['2.35.1', '2.35.2']);
const HTTPS_READY = /listening on \w+ port at (\d+) for HTTPS\b/i;
const AUTH_STATUS = '/exa.language_server_pb.LanguageServerService/GetAuthStatus';
const failure = () => new Error('原生语言服务未能验证目标 Google 账号，请检查网络或重新登录。');
const renewalDirectory = userData => path.join(userData, 'google-renewal');

function clearPreviousRenewal(userData) {
  try {
    rmSync(renewalDirectory(userData), { recursive: true, force: true });
  } catch {
    console.warn('[agy-lab] 无法清理上次中断的 Google 账号续期目录。');
  }
}

function isolatedEnvironment(home, csrf, legacyFileMode) {
  const allowed = /^(systemroot|windir|https_proxy|http_proxy|no_proxy|ssl_cert_file|ssl_cert_dir)$/i;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name)));
  return {
    ...inherited,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    // 2.35 selects file storage before opening the keyring when its SSH detector sees SSH_TTY.
    ...(legacyFileMode ? { SSH_TTY: 'agy-lab-google-renewal' } : { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }),
    ANTIGRAVITY_SERVER_CSRF_TOKEN: csrf,
  };
}

function waitForIsolatedServer(child, signal, fileStorageMessage) {
  return new Promise((resolve, reject) => {
    let port;
    let fileStorage = false;
    const abort = () => reject(failure());
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', abort);
    child.once('exit', abort);
    const onLine = line => {
      if (line.includes(fileStorageMessage)) fileStorage = true;
      const match = HTTPS_READY.exec(line);
      if (match) port = Number(match[1]);
      if (fileStorage && port) {
        signal.removeEventListener('abort', abort);
        resolve(port);
      }
    };
    // Drain both pipes for the child's lifetime. Native auth logs may contain account details.
    for (const input of [child.stdout, child.stderr]) createInterface({ input }).on('line', onLine);
  });
}

async function getAuthStatus(port, csrf, signal) {
  const { createPinnedConnection } = require('../actuator/nodeTransport');
  const { PINNED_LS_CERTS_PEM } = require('../actuator/pinnedLsCert');
  const host = '127.0.0.1';
  const session = http2.connect(`https://${host}:${port}`, {
    createConnection: () => createPinnedConnection({ host, port, pinnedCertsPem: PINNED_LS_CERTS_PEM }),
  });
  try {
    const stream = session.request({
      ':method': 'POST', ':path': AUTH_STATUS, 'content-type': 'application/json',
      'connect-protocol-version': '1', 'x-codeium-csrf-token': csrf,
    }, { signal });
    session.on('error', error => stream.destroy(error));
    let status;
    stream.on('response', headers => { status = headers[':status']; });
    stream.end('{}');
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    if (status !== 200) throw failure();
    return JSON.parse(Buffer.concat(chunks));
  } finally {
    session.destroy();
  }
}

async function readCandidate(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw failure();
  }
}

async function stageCandidate(file, refreshToken, savedProfile) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // The native token source may reuse a near-expiry access token. Force only the staged copy to renew.
  const token = { ...savedProfile.token, refresh_token: refreshToken, expiry: new Date(1).toISOString() };
  await fs.writeFile(file, JSON.stringify({ ...savedProfile, token }), { mode: 0o600 });
}

async function stopWorker(child, closed) {
  child.stdin.end();
  const stop = setTimeout(() => child.kill('SIGKILL'), 1000);
  try { await closed; } finally { clearTimeout(stop); }
}

function createNativeRenewal({ userData, executable, args, legacyFileMode = false, requestStatus = getAuthStatus,
  verifyProfile = verifyRenewedGoogleProfile, timeoutMs = 30000 }) {
  return async (refreshToken, { savedProfile, onRotation }) => {
    const root = renewalDirectory(userData);
    try {
      await fs.mkdir(root, { mode: 0o700 });
    } catch {
      throw new Error('无法创建隔离的 Google 账号续期目录，请重启 Lab 后重试。');
    }
    const signal = AbortSignal.timeout(timeoutMs);
    let renewed;
    let status;
    let identityMatches = false;
    try {
      const csrf = randomUUID();
      const file = path.join(root, '.agy-lab', 'jetski-standalone-oauth-token');
      const storageMessage = legacyFileMode ? LEGACY_FILE_STORAGE_READY : FILE_STORAGE_READY;
      const child = spawn(executable, [
        ...args, '--gemini_dir', path.join(root, 'gemini'), '--exit_on_stdin_close',
      ], { cwd: root, env: isolatedEnvironment(root, csrf, legacyFileMode),
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const closed = new Promise(resolve => child.once('close', resolve));
      child.stdin.on('error', () => { /* Process exit may close the liveness pipe first. */ });
      let staged = false;
      try {
        const port = await waitForIsolatedServer(child, signal, storageMessage);
        await stageCandidate(file, refreshToken, savedProfile);
        staged = true;
        status = await requestStatus(port, csrf, signal);
      } finally {
        await stopWorker(child, closed);
        if (staged) {
          renewed = await readCandidate(file);
          identityMatches = renewed?.id_token_email?.toLowerCase() === savedProfile.id_token_email.toLowerCase();
          const rotated = renewed?.token?.refresh_token;
          if (identityMatches && rotated && rotated !== refreshToken) await onRotation?.(rotated);
        }
      }
    } catch {
      throw failure();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
    if (renewed && !identityMatches) throw new Error('原生续期返回的 Google 账号与已保存账号不一致。');
    if (status?.authResult?.licenseRequired || status?.authResult?.ineligible) {
      throw new Error('目标 Google 账号没有 Antigravity 桌面权限。');
    }
    if (status?.authResult?.hasValidAuth !== true || !renewed?.token?.access_token ||
        !(Date.parse(renewed.token.expiry) > Date.now())) throw failure();
    return verifyProfile(renewed, savedProfile.id_token_email, { signal });
  };
}

function refreshWithLanguageServer(refreshToken, options) {
  const { app } = require('electron');
  const ideVersion = app.getVersion();
  const legacyFileMode = LEGACY_VERSIONS.has(ideVersion);
  // Start only builds whose native desktop auth client honors the file-only switch.
  if (!FILE_ONLY_VERSIONS.has(ideVersion) && !legacyFileMode) {
    throw new Error('当前语言服务不支持隔离续期，请重新登录目标 Google 账号。');
  }
  const { LS_BINARY } = require('../languageServer.js');
  const { baseLsArgs } = require('../lsDefaults.js');
  const args = baseLsArgs({ ideVersion, httpsServerPort: 0, appDataDir: 'agy-lab' });
  return createNativeRenewal({
    userData: app.getPath('userData'), executable: LS_BINARY, args, legacyFileMode,
  })(refreshToken, options);
}

module.exports = { clearPreviousRenewal, createNativeRenewal, refreshWithLanguageServer };
