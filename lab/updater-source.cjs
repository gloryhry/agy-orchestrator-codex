'use strict';

const fs = require('node:fs');
let rawFs = fs;
try { rawFs = require('original-fs'); } catch { /* plain Node runtime */ }
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { downloadVerifiedFile, extractZipSafely } = require('./update-core.cjs');

const execFileAsync = promisify(execFile);
const DISPLAY_NAME = 'Antigravity Lab';
// Keep this in sync with the macOS input signature requirement in scripts/bundle_base.py.
const OFFICIAL_MAC_REQUIREMENT = '=identifier "com.google.antigravity" and anchor apple generic '
  + 'and certificate 1[field.1.2.840.113635.100.6.2.6] '
  + 'and certificate leaf[field.1.2.840.113635.100.6.1.13] '
  + 'and certificate leaf[subject.OU] = EQHXZ8M8AV';
const WIN_PYTHON_VERSION = '3.13.17';
const WIN_PYTHON_URL = `https://www.python.org/ftp/python/${WIN_PYTHON_VERSION}/python-${WIN_PYTHON_VERSION}-embeddable-amd64.zip`;
const WIN_PYTHON_SHA256 = '0ba1ee4bfcbdc3a559d27e2e9ce76d04a7839947a23f46375872c755c0d463b8';
const LINUX_PYTHON_DIR = 'python-3.11.18-20261026-linux-x64';
const LINUX_PYTHON_URL = 'https://github.com/astral-sh/python-build-standalone/releases/download/20261026/'
  + 'cpython-3.11.18%2B20261026-x86_64-unknown-linux-gnu-install_only.tar.gz';
const LINUX_PYTHON_SHA256 = 'a87ee63646c8f8438b7af3954b2135ed2af91d033c631f12a8f20af903046d06';
const PYTHON_HOSTS = new Set(['www.python.org', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readBuildInfo(labDir = __dirname) {
  const file = path.join(labDir, 'build-info.json');
  const parsed = readJsonSafe(file);
  if (parsed && typeof parsed === 'object' && typeof parsed.labVersion === 'string') {
    return {
      labVersion: parsed.labVersion,
      antigravityVersion: typeof parsed.antigravityVersion === 'string' ? parsed.antigravityVersion : null,
      platform: typeof parsed.platform === 'string' ? parsed.platform : process.platform,
      arch: typeof parsed.arch === 'string' ? parsed.arch : process.arch,
      electronVersion: typeof parsed.electronVersion === 'string' ? parsed.electronVersion : null,
      zh: Boolean(parsed.zh),
      powertools: Boolean(parsed.powertools) && !parsed.zh,
      ssh: parsed.ssh !== false,
      wsl: Boolean(parsed.wsl),
      googleImport: Boolean(parsed.googleImport),
    };
  }
  const hasZh = fs.existsSync(path.join(labDir, 'zh-runtime.js'));
  const hasPowertools = !hasZh && fs.existsSync(path.join(labDir, 'powertools', 'lib', 'native-host.mjs'));
  const hasGoogle = fs.existsSync(path.join(labDir, 'google-oauth-client.json'));
  const hasLinuxServer = fs.existsSync(path.join(labDir, 'linux-server.json'));
  const hasWsl = fs.existsSync(path.join(labDir, 'wsl-nat.cjs'));
  return {
    labVersion: '0.0.0',
    antigravityVersion: null,
    platform: process.platform,
    arch: process.arch,
    electronVersion: null,
    zh: hasZh,
    powertools: hasPowertools,
    ssh: process.platform === 'linux' ? true : hasLinuxServer,
    wsl: hasWsl,
    googleImport: hasGoogle,
  };
}

function detectTargetPath({ platform = process.platform, appPath, execPath = process.execPath } = {}) {
  if (platform === 'darwin') {
    if (!appPath) return null;
    const resolved = path.resolve(appPath, '..', '..', '..');
    if (!resolved.endsWith('.app')) return null;
    if (resolved.includes('/AppTranslocation/')) {
      return { path: resolved, translocated: true, relaunch: resolved };
    }
    const executables = path.join(resolved, 'Contents', 'MacOS');
    if (![DISPLAY_NAME, 'AGYLabLauncher'].some(name => fs.existsSync(path.join(executables, name)))) return null;
    return { path: resolved, translocated: false, relaunch: resolved };
  }
  if (!execPath) return null;
  const dir = path.dirname(path.resolve(execPath));
  const binaryName = platform === 'win32' ? `${DISPLAY_NAME}.exe` : DISPLAY_NAME;
  const binary = path.join(dir, binaryName);
  if (!fs.existsSync(binary)) return null;
  return { path: dir, translocated: false, relaunch: binary };
}

function readAsarJson(asarFile, segments) {
  let fd;
  try {
    fd = rawFs.openSync(asarFile, 'r');
    const prefix = Buffer.alloc(16);
    if (rawFs.readSync(fd, prefix, 0, 16, 0) !== 16) return null;
    const dataOffset = 8 + prefix.readUInt32LE(4);
    const headerLength = prefix.readUInt32LE(12);
    if (headerLength <= 2 || headerLength > 64 * 1024 * 1024) return null;
    const headerBuf = Buffer.alloc(headerLength);
    if (rawFs.readSync(fd, headerBuf, 0, headerLength, 16) !== headerLength) return null;
    const header = JSON.parse(headerBuf.toString('utf8'));
    const entry = segments.reduce((parent, name) => parent?.files?.[name], header);
    if (!entry || entry.unpacked || !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > 1024 * 1024) return null;
    const offset = Number(entry.offset);
    if (!Number.isSafeInteger(offset) || offset < 0) return null;
    const pkgBuf = Buffer.alloc(entry.size);
    if (rawFs.readSync(fd, pkgBuf, 0, entry.size, dataOffset + offset) !== entry.size) return null;
    return JSON.parse(pkgBuf.toString('utf8'));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { rawFs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function readAsarPackageVersion(asarFile) {
  const version = readAsarJson(asarFile, ['package.json'])?.version;
  return typeof version === 'string' && version.trim() ? version.trim() : null;
}

function readStagedBuildInfo(stagedPath, platform) {
  const resources = platform === 'darwin' ? ['Contents', 'Resources'] : ['resources'];
  const asar = path.join(stagedPath, ...resources, 'app.asar');
  return readAsarJson(asar, ['dist', 'lab', 'build-info.json']);
}

function parseXmlPlistValue(xml, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<key>${escaped}</key>\\s*<string>([^<]+)</string>`).exec(xml);
  return match ? match[1].trim() : null;
}

async function readMacPlistInfo(plistPath) {
  try {
    const raw = fs.readFileSync(plistPath);
    if (raw.subarray(0, 6).toString('ascii') === 'bplist') {
      const { stdout } = await execFileAsync('plutil', ['-convert', 'json', '-o', '-', plistPath], { timeout: 5000 });
      const parsed = JSON.parse(stdout);
      return {
        bundleId: typeof parsed.CFBundleIdentifier === 'string' ? parsed.CFBundleIdentifier : null,
        version: typeof parsed.CFBundleShortVersionString === 'string' ? parsed.CFBundleShortVersionString : null,
      };
    }
    const text = raw.toString('utf8');
    return {
      bundleId: parseXmlPlistValue(text, 'CFBundleIdentifier'),
      version: parseXmlPlistValue(text, 'CFBundleShortVersionString'),
    };
  } catch {
    return null;
  }
}

async function inspectOfficialSource(candidate, platform = process.platform) {
  if (!candidate || typeof candidate !== 'string') return null;
  const resolved = path.resolve(candidate);
  if (platform === 'darwin') {
    const asar = path.join(resolved, 'Contents', 'Resources', 'app.asar');
    const plist = path.join(resolved, 'Contents', 'Info.plist');
    if (!rawFs.existsSync(asar) || !fs.existsSync(plist)) return null;
    const info = await readMacPlistInfo(plist);
    if (!info || info.bundleId !== 'com.google.antigravity' || !info.version) return null;
    return { path: resolved, version: info.version };
  }
  const exe = path.join(resolved, platform === 'win32' ? 'Antigravity.exe' : 'antigravity');
  const asar = path.join(resolved, 'resources', 'app.asar');
  const server = path.join(resolved, 'resources', 'bin', platform === 'win32' ? 'language_server.exe' : 'language_server');
  if (!fs.existsSync(exe) || !rawFs.existsSync(asar) || !fs.existsSync(server)) return null;
  const version = readAsarPackageVersion(asar);
  if (!version) return null;
  return { path: resolved, version };
}

function sourceCandidates({ savedSourcePath, platform = process.platform, env = process.env, homeDir = os.homedir() } = {}) {
  const candidates = [];
  if (savedSourcePath) candidates.push(savedSourcePath);
  if (platform === 'darwin') {
    candidates.push('/Applications/Antigravity.app', path.join(homeDir, 'Applications', 'Antigravity.app'));
  } else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'Programs', 'antigravity'));
    const machineApps = env.ProgramW6432 || env.ProgramFiles;
    if (machineApps) candidates.push(path.join(machineApps, 'Antigravity'));
  } else {
    const searchPath = (env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of searchPath) {
      const bin = path.join(dir, 'antigravity');
      if (fs.existsSync(bin)) {
        try { candidates.push(path.dirname(fs.realpathSync(bin))); } catch { candidates.push(dir); }
      }
    }
    candidates.push('/opt/Antigravity', '/opt/antigravity', path.join(homeDir, '.local', 'opt', 'Antigravity'));
  }
  return [...new Set(candidates.filter(Boolean))];
}

async function findLocalSource(options = {}) {
  const platform = options.platform || process.platform;
  for (const candidate of sourceCandidates(options)) {
    const inspected = await inspectOfficialSource(candidate, platform);
    if (inspected) return inspected;
  }
  return null;
}

function statToken(file, optional = false) {
  try {
    const st = rawFs.statSync(file);
    return (st.isDirectory() || st.size > 0) ? `${st.size}:${Math.trunc(st.mtimeMs)}` : null;
  } catch {
    return optional ? 'missing' : null;
  }
}

function fingerprintOfficialSource(sourcePath, platform = process.platform, expectedVersion = null) {
  if (!sourcePath || typeof sourcePath !== 'string') return null;
  const resolved = path.resolve(sourcePath);
  if (platform === 'darwin') {
    const plist = path.join(resolved, 'Contents', 'Info.plist');
    const asar = path.join(resolved, 'Contents', 'Resources', 'app.asar');
    const unpacked = path.join(resolved, 'Contents', 'Resources', 'app.asar.unpacked');
    const server = path.join(resolved, 'Contents', 'Resources', 'bin', 'language_server');
    const plistTok = statToken(plist);
    const asarTok = statToken(asar);
    const serverTok = statToken(server);
    if (!plistTok || !asarTok || !serverTok) return null;
    const asarVersion = readAsarPackageVersion(asar);
    if (!asarVersion || (expectedVersion && asarVersion !== expectedVersion)) return null;
    return `${asarVersion}|${plistTok}|${asarTok}|${serverTok}|${statToken(unpacked, true)}`;
  }
  const exe = path.join(resolved, platform === 'win32' ? 'Antigravity.exe' : 'antigravity');
  const asar = path.join(resolved, 'resources', 'app.asar');
  const unpacked = path.join(resolved, 'resources', 'app.asar.unpacked');
  const server = path.join(resolved, 'resources', 'bin', platform === 'win32' ? 'language_server.exe' : 'language_server');
  const exeTok = statToken(exe);
  const asarTok = statToken(asar);
  const serverTok = statToken(server);
  if (!exeTok || !asarTok || !serverTok) return null;
  const asarVersion = readAsarPackageVersion(asar);
  if (!asarVersion || (expectedVersion && asarVersion !== expectedVersion)) return null;
  return `${asarVersion}|${exeTok}|${asarTok}|${serverTok}|${statToken(unpacked, true)}`;
}

async function launchOfficialSource(sourcePath, platform = process.platform, { run = execFileAsync } = {}) {
  // The installed Windows and Linux programs are not consistently publisher-signed.
  if (platform !== 'darwin') throw new Error('请手动打开原版 Antigravity 完成更新。');
  const resolved = fs.realpathSync(sourcePath);
  const inspected = await inspectOfficialSource(resolved, platform);
  if (!inspected) throw new Error('无法定位有效的原版 Antigravity 应用。');
  try {
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R', OFFICIAL_MAC_REQUIREMENT, inspected.path], { timeout: 60000 });
  } catch (error) {
    throw new Error('无法验证该应用的 Google 发行者签名。', { cause: error });
  }
  await run('/usr/bin/open', [inspected.path], { timeout: 15000 });
}

function findCachedLinuxServer(cacheDir, agVersion) {
  if (!cacheDir || !agVersion) return null;
  const candidate = path.join(cacheDir, 'linux-server', agVersion, 'language_server-linux-x64');
  try {
    return fs.statSync(candidate).size > 0 ? candidate : null;
  } catch {
    return null;
  }
}

function canWriteTarget(targetPath) {
  if (!targetPath) return false;
  const parent = path.dirname(targetPath);
  const probe = path.join(parent, `.agy-lab-write-probe-${process.pid}-${Date.now()}`);
  try {
    fs.accessSync(targetPath, fs.constants.W_OK);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch {
    try { fs.unlinkSync(probe); } catch { /* ignore */ }
    return false;
  }
}

async function isPythonUsable(command, args = []) {
  try {
    const { stdout } = await execFileAsync(command, [...args, '-c', 'import sys; print(sys.version_info >= (3, 9))'], {
      timeout: 5000,
      windowsHide: true,
    });
    return stdout.trim() === 'True';
  } catch {
    return false;
  }
}

async function findMacPython() {
  const applePython = '/usr/bin/python3';
  const onPath = (process.env.PATH || '').split(path.delimiter)
    .filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, 'python3'));
  const framework = 'Library/Frameworks/Python.framework/Versions/Current/bin/python3';
  // Keep the standalone locations in sync with Install.command.
  const candidates = new Set([
    ...onPath, path.join(os.homedir(), framework), `/${framework}`,
    '/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/opt/local/bin/python3',
  ]);
  candidates.delete(applePython);
  for (const command of candidates) {
    if (await isPythonUsable(command)) return { command, args: [] };
  }
  // Don't invoke Apple's shim if it would open a developer-tools installation prompt.
  try {
    await execFileAsync('/usr/bin/xcode-select', ['-p'], { timeout: 5000 });
  } catch {
    return null;
  }
  return await isPythonUsable(applePython) ? { command: applePython, args: [] } : null;
}

async function findPython({ cacheDir, platform = process.platform } = {}) {
  if (platform === 'darwin') return findMacPython();
  const candidates = [];
  if (platform === 'win32') {
    if (cacheDir) candidates.push([path.join(cacheDir, 'python', `python-${WIN_PYTHON_VERSION}`, 'python.exe'), []]);
    candidates.push(['py', ['-3']], ['python', []], ['python3', []]);
  } else {
    if (cacheDir) candidates.push([path.join(cacheDir, 'python', LINUX_PYTHON_DIR, 'bin', 'python3'), []]);
    candidates.push(['python3', []]);
  }
  for (const [cmd, args] of candidates) {
    if (await isPythonUsable(cmd, args)) return { command: cmd, args };
  }
  return null;
}

async function ensurePython({ cacheDir, platform = process.platform, fetchImpl = fetch, signal, allowLoopback = false } = {}) {
  const existing = await findPython({ cacheDir, platform });
  if (existing) return existing;
  if (platform === 'darwin') {
    throw new Error('找不到可用的 Python 3.9+。请安装 Python（https://www.python.org/downloads/macos/）后再更新。');
  }
  if (!cacheDir) throw new Error('找不到 Python 3.9+，且未提供缓存目录。');
  const pythonBase = path.join(cacheDir, 'python');
  fs.mkdirSync(pythonBase, { recursive: true });
  if (platform === 'win32') {
    const target = path.join(pythonBase, `python-${WIN_PYTHON_VERSION}`);
    const work = fs.mkdtempSync(path.join(pythonBase, '.py-'));
    try {
      const zipFile = path.join(work, 'python.zip');
      await downloadVerifiedFile(WIN_PYTHON_URL, zipFile, {
        expectedSha256: WIN_PYTHON_SHA256, fetchImpl, signal, allowedHosts: PYTHON_HOSTS, allowLoopback,
      });
      const stage = path.join(work, 'stage');
      await execFileAsync('powershell.exe', [
        '-NoLogo', '-NoProfile', '-Command',
        'Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($env:AGY_ZIP, $env:AGY_DST)',
      ], { env: { ...process.env, AGY_ZIP: zipFile, AGY_DST: stage }, windowsHide: true, timeout: 120000 });
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(stage, target);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
    const exe = path.join(target, 'python.exe');
    if (await isPythonUsable(exe)) return { command: exe, args: [] };
    throw new Error('下载的 Python 无法运行。');
  }
  if (platform === 'linux' && process.arch === 'x64') {
    const target = path.join(pythonBase, LINUX_PYTHON_DIR);
    const work = fs.mkdtempSync(path.join(pythonBase, '.py-'));
    try {
      const archive = path.join(work, 'python.tar.gz');
      await downloadVerifiedFile(LINUX_PYTHON_URL, archive, {
        expectedSha256: LINUX_PYTHON_SHA256, fetchImpl, signal, allowedHosts: PYTHON_HOSTS, allowLoopback,
      });
      await execFileAsync('tar', ['-xzf', archive, '-C', work], { timeout: 120000 });
      const stage = path.join(work, 'python');
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(stage, target);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
    const exe = path.join(target, 'bin', 'python3');
    if (await isPythonUsable(exe)) return { command: exe, args: [] };
    throw new Error('下载的 Python 无法运行。');
  }
  throw new Error('找不到 Python 3.9+，请先安装 Python 后再更新。');
}

function prefsFile(userData) {
  return path.join(userData, 'updater', 'prefs.json');
}

function readUpdaterPrefs(userData) {
  const data = readJsonSafe(prefsFile(userData));
  return data && typeof data === 'object' ? data : {};
}

function writeUpdaterPrefs(userData, patch) {
  const file = prefsFile(userData);
  const current = readUpdaterPrefs(userData);
  const next = { ...current, ...patch };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
  return next;
}

module.exports = {
  DISPLAY_NAME,
  canWriteTarget,
  detectTargetPath,
  ensurePython,
  extractZipSafely,
  findCachedLinuxServer,
  findLocalSource,
  findPython,
  fingerprintOfficialSource,
  inspectOfficialSource,
  launchOfficialSource,
  readAsarPackageVersion,
  readBuildInfo,
  readStagedBuildInfo,
  readUpdaterPrefs,
  sourceCandidates,
  writeUpdaterPrefs,
};
