'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const test = require('node:test');

const { createZipWithPython } = require('./helpers/installer-zip.cjs');
const core = require('../lab/update-core.cjs');
const components = require('../lab/updater-components.cjs');
const sourceMod = require('../lab/updater-source.cjs');
const buildMod = require('../lab/updater-build.cjs');
const { UpdateState, createDesktopUpdater } = require('../lab/updater-desktop.cjs');
const { isUpdateNetworkError } = require('../lab/updater-network.cjs');

function makeTempDir(t, prefix = 'agy-updater-components-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createMinimalAsar(json, internalPath = 'package.json') {
  const payload = Buffer.from(JSON.stringify(json), 'utf8');
  let entry = { size: payload.length, offset: '0' };
  for (const name of internalPath.split('/').reverse()) entry = { files: { [name]: entry } };
  const header = Buffer.from(JSON.stringify(entry), 'utf8');
  const pad = (4 - (header.length % 4)) % 4;
  const paddedHeader = Buffer.concat([header, Buffer.alloc(pad)]);
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(paddedHeader.length + 8, 4);
  prefix.writeUInt32LE(paddedHeader.length + 4, 8);
  prefix.writeUInt32LE(header.length, 12);
  return Buffer.concat([prefix, paddedHeader, payload]);
}

async function startServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function buildComponentManifest(baseUrl, files, overrides = {}) {
  const assets = {};
  for (const [name, buf] of Object.entries(files)) {
    assets[name] = {
      name,
      size: buf.length,
      sha256: sha256(buf),
      url: `${baseUrl}/${name}`,
    };
  }
  return {
    labVersion: '1.4.0',
    supportedAntigravity: {
      'darwin-arm64': ['2.42.0'],
      'win32-x64': ['2.42.0', '2.43.0'],
      'win32-arm64': ['2.42.0'],
      'linux-x64': ['2.42.0'],
    },
    zhCompatible: ['2.42.0'],
    powertoolsCompatible: ['2.42.0'],
    components: {
      core: 'Antigravity-Lab-Installer.zip',
      zh: { asset: 'agy-component-zh.zip', format: 'zip' },
      powertools: { asset: 'agy-component-powertools-1.0.0.zip', format: 'zip', version: '1.0.0' },
      googleOAuth: { asset: 'agy-component-google-oauth.json', format: 'json' },
      linuxServer: {
        '2.42.0': {
          x64: { asset: 'agy-component-linux-server-2.42.0-x64.gz', format: 'gzip', rawSha256: overrides.x64RawSha256 },
          arm64: { asset: 'agy-component-linux-server-2.42.0-arm64.gz', format: 'gzip', rawSha256: overrides.arm64RawSha256 },
        },
        '2.43.0': {
          x64: { asset: 'agy-component-linux-server-2.43.0-x64.gz', format: 'gzip', rawSha256: overrides.futureX64RawSha256 },
        },
      },
    },
    assets,
  };
}

test('normalizeManifest parses components protocol and falls back safely on incomplete definitions', () => {
  const hash = 'a'.repeat(64);
  const release = core.normalizeManifest({
    labVersion: '1.4.0',
    components: {
      core: 'Antigravity-Lab-Installer.zip',
      zh: { asset: 'zh.zip', format: 'zip' },
      powertools: { asset: 'pt.zip', format: 'zip', version: '2.20.9' },
      googleOAuth: { asset: 'oauth.json', format: 'json' },
      linuxServer: {
        '2.42.0': {
          x64: { asset: 'x64.gz', format: 'gzip', rawSha256: hash },
          arm64: { asset: 'arm64.gz', format: 'gzip', rawSha256: 'not-a-sha' },
        },
      },
    },
    assets: {
      'Antigravity-Lab-Installer.zip': { sha256: hash, size: 100 },
      'zh.zip': { sha256: hash, size: 10 },
      'pt.zip': { sha256: hash, size: 20 },
      'oauth.json': { sha256: hash, size: 5 },
      'x64.gz': { sha256: hash, size: 80 },
      'arm64.gz': { sha256: hash, size: 80 },
    },
  });
  assert.ok(release.components);
  assert.equal(release.components.core.name, 'Antigravity-Lab-Installer.zip');
  assert.equal(release.components.zh.format, 'zip');
  assert.equal(release.components.powertools.version, '2.20.9');
  assert.equal(release.components.googleOAuth.format, 'json');
  assert.equal(release.components.linuxServer['2.42.0'].x64.rawSha256, hash);
  // Invalid rawSha256 entry must be dropped rather than stealing fallback to unchecked hash.
  assert.equal(release.components.linuxServer['2.42.0'].arm64, undefined);

  const missingCore = core.normalizeManifest({
    labVersion: '1.4.0',
    components: { core: 'missing.zip', zh: { asset: 'zh.zip', format: 'zip' } },
    assets: { 'zh.zip': { sha256: hash, size: 10 } },
  });
  assert.equal(missingCore.components, null);
});

test('requiredLinuxServerArches narrows to desired architectures in component mode and preserves legacy behavior', t => {
  const dir = makeTempDir(t);
  const labDir = path.join(dir, 'lab');
  fs.mkdirSync(labDir);
  const componentRelease = core.normalizeManifest({
    labVersion: '1.4.0',
    components: {
      core: 'core.zip',
      linuxServer: {
        '2.42.0': {
          x64: { asset: 'x64.gz', format: 'gzip', rawSha256: 'a'.repeat(64) },
          arm64: { asset: 'arm64.gz', format: 'gzip', rawSha256: 'b'.repeat(64) },
        },
      },
    },
    assets: {
      'core.zip': { sha256: 'c'.repeat(64) },
      'x64.gz': { sha256: 'd'.repeat(64) },
      'arm64.gz': { sha256: 'e'.repeat(64) },
    },
  });
  const legacyRelease = { sshServerVersion: '2.42.0', sshServerArm64Version: '2.42.0' };

  const winX64Wsl = { platform: 'win32', arch: 'x64', ssh: false, wsl: true };
  const winArmWsl = { platform: 'win32', arch: 'arm64', ssh: false, wsl: true };
  const winArmSsh = { platform: 'win32', arch: 'arm64', ssh: true, wsl: false };
  const linuxX64 = { platform: 'linux', arch: 'x64', ssh: true, wsl: false };

  assert.deepEqual(sourceMod.requiredLinuxServerArches(winX64Wsl, labDir, componentRelease, '2.42.0', 'x64'), ['x64']);
  assert.deepEqual(sourceMod.requiredLinuxServerArches(winArmWsl, labDir, componentRelease, '2.42.0', 'arm64'), ['arm64']);
  assert.deepEqual(sourceMod.requiredLinuxServerArches(winArmSsh, labDir, componentRelease, '2.42.0', 'arm64'), ['x64']);
  assert.deepEqual(sourceMod.requiredLinuxServerArches(linuxX64, labDir, componentRelease, '2.42.0'), []);

  // Legacy mode keeps expanding arches unchanged.
  assert.deepEqual(sourceMod.requiredLinuxServerArches(linuxX64, labDir, legacyRelease, '2.42.0'), ['arm64']);
  assert.deepEqual(sourceMod.requiredLinuxServerArches(winArmSsh, labDir, legacyRelease, '2.42.0', 'arm64'), ['x64', 'arm64']);

  // Linux companion server is retained when installed metadata includes it.
  fs.writeFileSync(path.join(labDir, 'linux-server.json'), JSON.stringify({ servers: { x64: {}, arm64: {} } }));
  assert.deepEqual(sourceMod.requiredLinuxServerArches(linuxX64, labDir, componentRelease, '2.42.0'), ['arm64']);
});

test('evaluateDesktopUpdate plans minimal components, respects incompatibilities, multi-version servers, and transitional fallbacks', () => {
  const hash = 'a'.repeat(64);
  const release = core.normalizeManifest({
    labVersion: '1.4.0',
    supportedAntigravity: { 'darwin-arm64': ['2.42.0'], 'win32-x64': ['2.42.0', '2.43.0'], 'win32-arm64': ['2.42.0'] },
    zhCompatible: ['2.42.0'],
    powertoolsCompatible: ['2.42.0'],
    components: {
      core: 'Antigravity-Lab-Installer.zip',
      zh: { asset: 'zh.zip', format: 'zip' },
      powertools: { asset: 'pt.zip', format: 'zip', version: '2.20.9' },
      googleOAuth: { asset: 'oauth.json', format: 'json' },
      linuxServer: {
        '2.42.0': {
          x64: { asset: 'x64.gz', format: 'gzip', rawSha256: 'b'.repeat(64) },
          arm64: { asset: 'arm64.gz', format: 'gzip', rawSha256: 'c'.repeat(64) },
        },
      },
    },
    assets: {
      'Antigravity-Lab-Installer.zip': { sha256: hash, size: 1000 },
      'zh.zip': { sha256: hash, size: 200 },
      'pt.zip': { sha256: hash, size: 300 },
      'oauth.json': { sha256: hash, size: 50 },
      'x64.gz': { sha256: hash, size: 5000 },
      'arm64.gz': { sha256: hash, size: 4000 },
    },
  });

  // Pure local English: only core.
  const english = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'darwin', arch: 'arm64', zh: false, powertools: false, ssh: false, wsl: false, googleImport: false },
    release,
    localSource: { path: '/official', version: '2.42.0' },
  });
  assert.equal(english.status, 'update-available');
  assert.equal(english.asset.name, 'Antigravity-Lab-Installer.zip');
  assert.equal(english.downloadSize, 1000);
  assert.deepEqual(english.componentPlan.items, []);

  // Powertools + Google import without local oauth: core + pt + oauth, no legacy 525MB fallback.
  const ptGoogle = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'darwin', arch: 'arm64', zh: false, powertools: true, ssh: false, wsl: false, googleImport: true },
    release,
    localSource: { path: '/official', version: '2.42.0' },
    hasLocalGoogleOAuth: false,
  });
  assert.equal(ptGoogle.status, 'update-available');
  assert.equal(ptGoogle.downloadSize, 1350);
  assert.deepEqual(ptGoogle.componentPlan.items.map(item => item.kind), ['powertools', 'googleOAuth']);

  // With local oauth already present, googleOAuth component is skipped.
  const ptOnly = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'darwin', arch: 'arm64', zh: false, powertools: true, ssh: false, wsl: false, googleImport: true },
    release,
    localSource: { path: '/official', version: '2.42.0' },
    hasLocalGoogleOAuth: true,
  });
  assert.deepEqual(ptOnly.componentPlan.items.map(item => item.kind), ['powertools']);

  // zh incompatible on new host version (2.43.0) -> plan omits zh, falls back to English automatically.
  const zhIncompat = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'win32', arch: 'x64', zh: true, powertools: false, ssh: false, wsl: false, googleImport: false },
    release: core.normalizeManifest({ ...release, supportedAntigravity: { 'win32-x64': ['2.42.0', '2.43.0'] }, zhCompatible: ['2.42.0'] }),
    localSource: { path: 'C:\\official', version: '2.43.0' },
  });
  assert.equal(zhIncompat.status, 'update-available');
  assert.equal(zhIncompat.zhIncompatible, true);
  assert.equal(zhIncompat.asset.name, 'Antigravity-Lab-Installer.zip');
  assert.deepEqual((zhIncompat.componentPlan?.items || []).map(item => item.kind), []);

  // Multi-version linuxServer matches local official 2.42.0 while 2.43.0 is also supported.
  const winWsl = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'win32', arch: 'x64', zh: false, powertools: false, ssh: false, wsl: true, googleImport: false },
    release,
    localSource: { path: 'C:\\official', version: '2.42.0' },
    neededLinuxServerArches: ['x64'],
    wslArch: 'x64',
  });
  assert.equal(winWsl.sshServerMismatch, false);
  assert.equal(winWsl.downloadSize, 6000);
  assert.deepEqual(winWsl.componentPlan.items.map(item => `${item.kind}:${item.arch}:${item.version}`), ['linuxServer:x64:2.42.0']);

  // Missing needed server version 2.42.0 in manifest while 2.43.0 is available -> sshServerMismatch true, officialUpdateAvailable true.
  const winWslOld = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'win32', arch: 'x64', zh: false, powertools: false, ssh: false, wsl: true, googleImport: false },
    release: core.normalizeManifest({
      labVersion: '1.4.0',
      supportedAntigravity: { 'win32-x64': ['2.42.0', '2.43.0'] },
      components: {
        core: 'Antigravity-Lab-Installer.zip',
        linuxServer: {
          '2.43.0': { x64: { asset: 'x64-243.gz', format: 'gzip', rawSha256: 'b'.repeat(64) } },
        },
      },
      assets: {
        'Antigravity-Lab-Installer.zip': { sha256: hash, size: 1000 },
        'x64-243.gz': { sha256: hash, size: 5000 },
      },
    }),
    localSource: { path: 'C:\\official', version: '2.42.0' },
    neededLinuxServerArches: ['x64'],
    wslArch: 'x64',
  });
  assert.equal(winWslOld.sshServerMismatch, true);
  assert.equal(winWslOld.officialUpdateAvailable, true);

  // Local source is already 2.43.0 while manifest only has 2.42.0 servers -> sshServerMismatch true, no official upgrade.
  const winWslFuture = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'win32', arch: 'x64', zh: false, powertools: false, ssh: false, wsl: true, googleImport: false },
    release,
    localSource: { path: 'C:\\official', version: '2.43.0' },
    neededLinuxServerArches: ['x64'],
    wslArch: 'x64',
  });
  assert.equal(winWslFuture.sshServerMismatch, true);
  assert.equal(winWslFuture.officialUpdateAvailable, false);

  // Transitional hybrid manifest: has core + zh but not linuxServer, while legacy full asset exists -> legacy fallback.
  const hybridRelease = core.normalizeManifest({
    sshServerVersion: '2.42.0',
    labVersion: '1.4.0',
    supportedAntigravity: { 'win32-x64': ['2.42.0'] },
    components: {
      core: 'Antigravity-Lab-Installer.zip',
      zh: { asset: 'zh.zip', format: 'zip' },
    },
    assets: {
      'Antigravity-Lab-Installer.zip': { sha256: hash, size: 1000 },
      'zh.zip': { sha256: hash, size: 200 },
      'Antigravity-Lab-Installer-Lite.zip': { sha256: hash, size: 5000 },
    },
  });
  const hybridWsl = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'win32', arch: 'x64', zh: false, powertools: false, ssh: false, wsl: true, googleImport: false },
    release: hybridRelease,
    localSource: { path: 'C:\\official', version: '2.42.0' },
    neededLinuxServerArches: ['x64'],
  });
  assert.equal(hybridWsl.componentPlan, null);
  assert.equal(hybridWsl.asset.name, 'Antigravity-Lab-Installer.zip');
});

test('gunzipVerifiedFile enforces rawSha256 and maxBytes limit', async t => {
  const dir = makeTempDir(t);
  const payload = Buffer.from('linux-server-binary-payload');
  const gzPath = path.join(dir, 'server.gz');
  fs.writeFileSync(gzPath, zlib.gzipSync(payload));
  const outPath = path.join(dir, 'server.bin');
  const unpacked = await components.gunzipVerifiedFile(gzPath, outPath, { expectedRawSha256: sha256(payload) });
  assert.equal(unpacked.size, payload.length);
  assert.deepEqual(fs.readFileSync(outPath), payload);

  await assert.rejects(
    components.gunzipVerifiedFile(gzPath, path.join(dir, 'bad.bin'), { expectedRawSha256: '0'.repeat(64) }),
    /SHA-256 校验不匹配/,
  );
  assert.equal(fs.existsSync(path.join(dir, 'bad.bin')), false);

  const bombPath = path.join(dir, 'bomb.gz');
  fs.writeFileSync(bombPath, zlib.gzipSync(Buffer.alloc(1024)));
  await assert.rejects(
    components.gunzipVerifiedFile(bombPath, path.join(dir, 'bomb.bin'), { maxBytes: 64 }),
    /体积超过上限/,
  );
  assert.equal(fs.existsSync(path.join(dir, 'bomb.bin')), false);
});

async function runComponentUpdateScenario(t, {
  buildInfo,
  localSourceVersion = '2.42.0',
  platform = 'win32',
  extraFiles = {},
  labFiles = {},
  knownServerHashes = null,
  customSetup,
  stagedOverrides = {},
  onBuildError,
} = {}) {
  const dir = fs.realpathSync(makeTempDir(t));
  const labDir = path.join(dir, 'lab');
  const userData = path.join(dir, 'userData');
  const installParent = path.join(dir, 'apps');
  const targetApp = path.join(installParent, platform === 'darwin' ? 'Antigravity Lab.app' : 'Antigravity Lab');
  fs.mkdirSync(labDir, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(targetApp, { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '../lab/updater-swap.py'), path.join(labDir, 'updater-swap.py'));
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify(buildInfo));
  for (const [name, content] of Object.entries(labFiles)) {
    fs.writeFileSync(path.join(labDir, name), content);
  }

  const corePath = path.join(dir, 'release.zip');
  createZipWithPython(corePath, {
    'Antigravity-Lab-Installer/package.json': JSON.stringify({ version: '1.4.0' }),
    'Antigravity-Lab-Installer/scripts/update_build.py': '#!/usr/bin/env python3\nprint("stub")\n',
  });
  const coreBytes = fs.readFileSync(corePath);

  const serverX64Raw = Buffer.from('fake-linux-server-x64-binary');
  const serverArm64Raw = Buffer.from('fake-linux-server-arm64-binary');
  const files = {
    'Antigravity-Lab-Installer.zip': coreBytes,
    'agy-component-linux-server-2.42.0-x64.gz': zlib.gzipSync(serverX64Raw),
    'agy-component-linux-server-2.42.0-arm64.gz': zlib.gzipSync(serverArm64Raw),
    'agy-component-linux-server-2.43.0-x64.gz': zlib.gzipSync(Buffer.from('future-linux-server-x64')),
    'agy-component-google-oauth.json': Buffer.from(JSON.stringify({ client_id: 'client-id', client_secret: 'secret' })),
    ...extraFiles,
  };
  const zhZip = path.join(dir, 'zh.zip');
  createZipWithPython(zhZip, { 'src/a.js': '// zh', 'runtime/a.js': '// rt', 'locales/en.json': '{}' });
  const ptZip = path.join(dir, 'pt.zip');
  createZipWithPython(ptZip, { 'package.json': JSON.stringify({ version: '1.0.0' }), 'lib/a.js': '// pt' });
  files['agy-component-zh.zip'] = fs.readFileSync(zhZip);
  files['agy-component-powertools-1.0.0.zip'] = fs.readFileSync(ptZip);

  const requests = [];
  let baseUrl = '';
  let manifest = null;
  baseUrl = await startServer(t, (req, res) => {
    requests.push(req.url);
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(manifest));
    }
    const name = decodeURIComponent(req.url.slice(1));
    const body = files[name];
    if (!body) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { 'content-length': String(body.length) });
    return res.end(body);
  });
  manifest = buildComponentManifest(baseUrl, files, {
    x64RawSha256: sha256(serverX64Raw),
    arm64RawSha256: sha256(serverArm64Raw),
    futureX64RawSha256: sha256(Buffer.from('future-linux-server-x64')),
  });

  const buildCalls = [];
  const states = [];
  let lastState = { type: UpdateState.Idle };
  let systemRetries = 0;
  const updater = createDesktopUpdater({
    labDir,
    platform,
    getUserData: () => userData,
    getAppPath: () => path.join(targetApp, 'Contents', 'Resources', 'app.asar'),
    getExecPath: () => path.join(targetApp, 'Antigravity Lab'),
    quitApp: () => {},
    fetchImpl: fetch,
    syncMenu: () => {},
    allowLoopback: true,
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: null,
    initialDelayMs: 60000,
    sourceFinder: async () => ({ path: path.join(dir, 'official'), version: localSourceVersion, arch: buildInfo.arch }),
    targetDetector: () => ({ path: targetApp, translocated: false, relaunch: targetApp }),
    targetWriteCheck: () => true,
    pythonEnsurer: async () => ({ command: process.execPath, args: [] }),
    ...(knownServerHashes ? { linuxServerHashes: knownServerHashes } : {}),
    zipExtractor: async (_cmd, zipPath, destDir) => {
      fs.mkdirSync(destDir, { recursive: true });
      const base = path.basename(zipPath);
      if (base === 'Antigravity-Lab-Installer.zip') {
        const root = path.join(destDir, 'Antigravity-Lab-Installer');
        fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.4.0' }));
        fs.writeFileSync(path.join(root, 'scripts', 'update_build.py'), '#!/usr/bin/env python3\n');
        return root;
      }
      if (base === 'agy-component-zh.zip') {
        for (const sub of ['src', 'runtime', 'locales']) fs.mkdirSync(path.join(destDir, sub), { recursive: true });
      } else if (base === 'agy-component-powertools-1.0.0.zip') {
        fs.writeFileSync(path.join(destDir, 'package.json'), '{"version":"1.0.0"}');
      }
      return destDir;
    },
    buildRunner: async (_py, _script, args, env) => {
      const ptIdx = args.indexOf('--powertools-dir');
      const ptDir = ptIdx >= 0 ? args[ptIdx + 1] : null;
      const x64Idx = args.indexOf('--linux-server');
      const armIdx = args.indexOf('--linux-server-arm64');
      const oauthFile = env.AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE || null;
      buildCalls.push({
        args,
        env,
        ptPackage: ptDir && fs.existsSync(path.join(ptDir, 'package.json')) ? fs.readFileSync(path.join(ptDir, 'package.json'), 'utf8') : null,
        serverX64: x64Idx >= 0 ? fs.readFileSync(args[x64Idx + 1], 'utf8') : null,
        serverArm64: armIdx >= 0 ? fs.readFileSync(args[armIdx + 1], 'utf8') : null,
        oauthContent: oauthFile ? JSON.parse(fs.readFileSync(oauthFile, 'utf8')) : null,
      });
      const stagedArg = args[args.indexOf('--output-staged') + 1];
      const resources = path.join(stagedArg, platform === 'darwin' ? 'Contents/Resources' : 'resources');
      fs.mkdirSync(resources, { recursive: true });
      const info = {
        labVersion: '1.4.0',
        antigravityVersion: localSourceVersion,
        platform, arch: buildInfo.arch, googleImport: Boolean(buildInfo.googleImport),
        sshArches: buildInfo.ssh ? buildInfo.sshArches || ['x64'] : [],
        zh: buildInfo.zh && !args.includes('--no-zh'),
        powertools: buildInfo.powertools && !args.includes('--no-powertools'),
        ssh: buildInfo.ssh,
        wsl: buildInfo.wsl,
      };
      fs.writeFileSync(path.join(resources, 'app.asar'), createMinimalAsar({ ...info, ...stagedOverrides }, 'dist/lab/build-info.json'));
      return { staged: stagedArg, ...info };
    },
    swapLauncher: () => {},
    dialogs: {
      promptConfirmUpdate: async () => true,
      promptReadyRestart: async () => false,
      promptOfficialUpgrade: async () => 'lab-only',
      promptSystemRetry: async () => { systemRetries += 1; return false; },
      showCheckError: async msg => { throw new Error(`Check error dialog: ${msg}`); },
      showBuildError: onBuildError || (async msg => { throw new Error(`Build error dialog: ${msg}`); }),
      showWarning: async (_t, msg) => { throw new Error(`Warning dialog: ${msg}`); },
      showManualRequired: async (_r, msg) => { throw new Error(`Manual required: ${msg}`); },
    },
  });

  updater.initAutoUpdater(false, { getSetting: async () => false }, {
    broadcastState: s => { lastState = s; states.push(s.type); },
    getLastState: () => lastState,
  });
  if (customSetup) customSetup({ dir, files, manifest });

  const classification = await updater.checkForUpdates(false);
  await updater.applyUpdate();
  return { updater, classification, buildCalls, requests, states, systemRetries, dir, userData };
}

test('partial component release downloads only the complete legacy installer for ARM64 SSH', async t => {
  const scenario = await runComponentUpdateScenario(t, {
    platform: 'darwin',
    buildInfo: {
      labVersion: '1.3.15', antigravityVersion: '2.42.0', platform: 'darwin', arch: 'arm64',
      ssh: true, sshArches: ['arm64'], zh: false, powertools: false, wsl: false,
    },
    extraFiles: { 'slim-core.zip': Buffer.from('not the selected package') },
    customSetup({ manifest }) {
      manifest.components.core = 'slim-core.zip';
      delete manifest.components.linuxServer['2.42.0'].arm64;
      manifest.sshServerArm64Version = '2.42.0';
    },
  });
  assert.equal(scenario.states.at(-1), UpdateState.Ready);
  assert.deepEqual(scenario.requests, ['/manifest.json', '/Antigravity-Lab-Installer.zip']);
  assert.equal(scenario.buildCalls[0].serverArm64, null);
});

test('staged component application must retain platform, Google import and declared SSH metadata', async t => {
  for (const [field, value] of [['platform', 'linux'], ['googleImport', false], ['sshArches', undefined]]) {
    let error;
    const scenario = await runComponentUpdateScenario(t, {
      platform: 'darwin',
      buildInfo: {
        labVersion: '1.3.15', antigravityVersion: '2.42.0', platform: 'darwin', arch: 'arm64',
        ssh: false, zh: false, powertools: false, wsl: false, googleImport: true,
      },
      stagedOverrides: { [field]: value }, onBuildError: msg => { error = msg; },
    });
    assert.match(error, new RegExp('暂存应用.*' + (field === 'sshArches' ? 'SSH' : field)));
    assert.ok(!scenario.states.includes(UpdateState.Ready));
  }
});

test('component update downloads core + gzip servers + powertools + googleOAuth and forwards staged paths to buildRunner', async t => {
  const rawX64 = Buffer.from('fake-linux-server-x64-binary');
  const rawArm64 = Buffer.from('fake-linux-server-arm64-binary');
  const knownHashes = {
    x64: { '2.42.0': sha256(rawX64) },
    arm64: { '2.42.0': sha256(rawArm64) },
  };
  // Windows ARM64 with WSL + SSH requires both arm64 (WSL) and x64 (SSH).
  const buildInfo = {
    labVersion: '1.3.14',
    antigravityVersion: '2.42.0',
    platform: 'win32',
    arch: 'arm64',
    zh: false,
    powertools: true,
    ssh: true,
    wsl: true,
    googleImport: true,
  };
  const scenario = await runComponentUpdateScenario(t, {
    buildInfo,
    platform: 'win32',
    labFiles: { 'linux-server.json': JSON.stringify({ servers: { x64: {} } }) },
    knownServerHashes: knownHashes,
  });
  assert.equal(scenario.states.at(-1), UpdateState.Ready);
  assert.equal(scenario.systemRetries, 0);
  assert.equal(scenario.buildCalls.length, 1);
  const { args, ptPackage, serverX64, serverArm64, oauthContent } = scenario.buildCalls[0];
  assert.ok(args.includes('--powertools'));
  assert.ok(args.includes('--powertools-dir'));
  assert.ok(ptPackage && JSON.parse(ptPackage).version === '1.0.0');
  assert.ok(!args.includes('--zh'));
  assert.equal(serverX64, rawX64.toString());
  assert.equal(serverArm64, rawArm64.toString());
  assert.deepEqual(oauthContent, { installed: { client_id: 'client-id', client_secret: 'secret' } });
});

test('component update skips zh zip when zh is incompatible and user builds English, and validates unknown future server via rawSha256', async t => {
  const rawX64Future = Buffer.from('future-linux-server-x64');
  const knownHashes = {
    x64: { '2.42.0': 'f'.repeat(64) }, // intentionally does NOT know 2.43.0
    arm64: { '2.42.0': 'e'.repeat(64) },
  };
  // Windows x64 with WSL on future official 2.43.0 & incompatible zh -> builds English using 2.43.0 server + rawSha256.
  const buildInfo = {
    labVersion: '1.3.14',
    antigravityVersion: '2.42.0',
    platform: 'win32',
    arch: 'x64',
    zh: true,
    powertools: false,
    ssh: false,
    wsl: true,
    googleImport: false,
  };
  const dir = fs.realpathSync(makeTempDir(t));
  const labDir = path.join(dir, 'lab');
  const userData = path.join(dir, 'userData');
  const targetApp = path.join(dir, 'apps', 'Antigravity Lab');
  fs.mkdirSync(labDir, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(targetApp, { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '../lab/updater-swap.py'), path.join(labDir, 'updater-swap.py'));
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify(buildInfo));

  const corePath = path.join(dir, 'release.zip');
  createZipWithPython(corePath, {
    'Antigravity-Lab-Installer/package.json': JSON.stringify({ version: '1.4.0' }),
    'Antigravity-Lab-Installer/scripts/update_build.py': '#!/usr/bin/env python3\nprint("stub")\n',
  });
  const files = {
    'Antigravity-Lab-Installer.zip': fs.readFileSync(corePath),
    'agy-component-linux-server-2.42.0-x64.gz': zlib.gzipSync(Buffer.from('old-server-x64')),
    'agy-component-linux-server-2.43.0-x64.gz': zlib.gzipSync(rawX64Future),
    'agy-component-zh.zip': Buffer.from('should-not-download'),
  };
  const rawManifest = {
    labVersion: '1.4.0',
    supportedAntigravity: { 'win32-x64': ['2.42.0', '2.43.0'] },
    zhCompatible: ['2.42.0'],
    components: {
      core: 'Antigravity-Lab-Installer.zip',
      zh: { asset: 'agy-component-zh.zip', format: 'zip' },
      linuxServer: {
        '2.42.0': { x64: { asset: 'agy-component-linux-server-2.42.0-x64.gz', format: 'gzip', rawSha256: sha256(Buffer.from('old-server-x64')) } },
        '2.43.0': { x64: { asset: 'agy-component-linux-server-2.43.0-x64.gz', format: 'gzip', rawSha256: sha256(rawX64Future) } },
      },
    },
    assets: {
      'Antigravity-Lab-Installer.zip': { sha256: sha256(files['Antigravity-Lab-Installer.zip']), size: files['Antigravity-Lab-Installer.zip'].length },
      'agy-component-zh.zip': { sha256: sha256(files['agy-component-zh.zip']), size: files['agy-component-zh.zip'].length },
      'agy-component-linux-server-2.42.0-x64.gz': { sha256: sha256(files['agy-component-linux-server-2.42.0-x64.gz']), size: files['agy-component-linux-server-2.42.0-x64.gz'].length },
      'agy-component-linux-server-2.43.0-x64.gz': { sha256: sha256(files['agy-component-linux-server-2.43.0-x64.gz']), size: files['agy-component-linux-server-2.43.0-x64.gz'].length },
    },
  };
  const requests = [];
  let baseUrl = '';
  baseUrl = await startServer(t, (req, res) => {
    requests.push(req.url);
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(rawManifest));
    }
    const name = decodeURIComponent(req.url.slice(1));
    const body = files[name];
    if (!body) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-length': String(body.length) });
    return res.end(body);
  });
  for (const [name, asset] of Object.entries(rawManifest.assets)) asset.url = `${baseUrl}/${name}`;

  const buildCalls = [];
  const states = [];
  let lastState = { type: UpdateState.Idle };
  const updater = createDesktopUpdater({
    labDir,
    platform: 'win32',
    getUserData: () => userData,
    getAppPath: () => path.join(targetApp, 'resources', 'app.asar'),
    getExecPath: () => path.join(targetApp, 'Antigravity Lab.exe'),
    quitApp: () => {},
    fetchImpl: fetch,
    syncMenu: () => {},
    allowLoopback: true,
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: null,
    initialDelayMs: 60000,
    sourceFinder: async () => ({ path: path.join(dir, 'official'), version: '2.43.0', arch: 'x64' }),
    targetDetector: () => ({ path: targetApp, translocated: false, relaunch: targetApp }),
    targetWriteCheck: () => true,
    pythonEnsurer: async () => ({ command: process.execPath, args: [] }),
    linuxServerHashes: knownHashes,
    zipExtractor: async (_cmd, zipPath, destDir) => {
      fs.mkdirSync(destDir, { recursive: true });
      if (path.basename(zipPath) === 'Antigravity-Lab-Installer.zip') {
        const root = path.join(destDir, 'Antigravity-Lab-Installer');
        fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.4.0' }));
        fs.writeFileSync(path.join(root, 'scripts', 'update_build.py'), '#!/usr/bin/env python3\n');
        return root;
      }
      return destDir;
    },
    buildRunner: async (_py, _script, args) => {
      const x64Idx = args.indexOf('--linux-server');
      buildCalls.push({
        args,
        serverX64: x64Idx >= 0 ? fs.readFileSync(args[x64Idx + 1], 'utf8') : null,
      });
      const stagedArg = args[args.indexOf('--output-staged') + 1];
      const resources = path.join(stagedArg, 'resources');
      fs.mkdirSync(resources, { recursive: true });
      const info = { ...buildInfo, sshArches: [], labVersion: '1.4.0', antigravityVersion: '2.43.0', zh: false, powertools: false, ssh: false, wsl: true };
      fs.writeFileSync(path.join(resources, 'app.asar'), createMinimalAsar(info, 'dist/lab/build-info.json'));
      return { staged: stagedArg, ...info };
    },
    swapLauncher: () => {},
    dialogs: {
      promptConfirmUpdate: async () => true,
      promptReadyRestart: async () => false,
      promptZhIncompatible: async () => true, // user agrees to build English fallback
      showCheckError: async msg => { throw new Error(`Check error: ${msg}`); },
      showBuildError: async msg => { throw new Error(`Build error: ${msg}`); },
      showWarning: async (_t, msg) => { throw new Error(`Warning: ${msg}`); },
      showManualRequired: async (_r, msg) => { throw new Error(`Manual: ${msg}`); },
    },
  });
  updater.initAutoUpdater(false, { getSetting: async () => false }, {
    broadcastState: s => { lastState = s; states.push(s.type); },
    getLastState: () => lastState,
  });

  await updater.checkForUpdates(false);
  await updater.applyUpdate();
  assert.equal(states.at(-1), UpdateState.Ready);
  assert.equal(buildCalls.length, 1);
  assert.ok(buildCalls[0].args.includes('--no-zh'));
  assert.ok(!requests.some(url => url.includes('agy-component-zh.zip')));
  assert.equal(buildCalls[0].serverX64, rawX64Future.toString());
});

test('stageDownloadedComponents rejects conflicting known hash and tampered rawSha256 without triggering proxy retry', async t => {
  const dir = makeTempDir(t);
  const raw = Buffer.from('server-bytes');
  const gz = zlib.gzipSync(raw);
  const gzPath = path.join(dir, 'server.gz');
  fs.writeFileSync(gzPath, gz);

  await assert.rejects(
    components.stageDownloadedComponents([{
      kind: 'linuxServer',
      arch: 'x64',
      version: '2.42.0',
      format: 'gzip',
      rawSha256: sha256(raw),
      downloadedPath: gzPath,
      asset: { name: 'server.gz', sha256: sha256(gz) },
    }], {
      componentsDir: path.join(dir, 'out'),
      knownLinuxServerHashes: { x64: { '2.42.0': '1'.repeat(64) } },
    }),
    error => {
      assert.match(error.message, /SHA-256 校验不匹配/);
      assert.equal(isUpdateNetworkError(error), false);
      return true;
    },
  );

  await assert.rejects(
    components.stageDownloadedComponents([{
      kind: 'linuxServer',
      arch: 'x64',
      version: '2.43.0',
      format: 'gzip',
      rawSha256: '2'.repeat(64),
      downloadedPath: gzPath,
      asset: { name: 'server.gz', sha256: sha256(gz) },
    }], {
      componentsDir: path.join(dir, 'out2'),
      knownLinuxServerHashes: {},
    }),
    error => {
      assert.match(error.message, /SHA-256 校验不匹配/);
      assert.equal(isUpdateNetworkError(error), false);
      return true;
    },
  );
});

test('readBuildInfo, resolveInstalledSshArches, and requiredLinuxServerArches cover all SSH architecture combinations', t => {
  const dir = makeTempDir(t);
  const labDir = path.join(dir, 'lab');
  fs.mkdirSync(labDir, { recursive: true });
  const componentRelease = core.normalizeManifest({
    labVersion: '1.4.0',
    components: {
      core: 'core.zip',
      linuxServer: {
        '2.42.0': {
          x64: { asset: 'x64.gz', format: 'gzip', rawSha256: 'a'.repeat(64) },
          arm64: { asset: 'arm64.gz', format: 'gzip', rawSha256: 'b'.repeat(64) },
        },
      },
    },
    assets: {
      'core.zip': { sha256: 'c'.repeat(64) },
      'x64.gz': { sha256: 'd'.repeat(64) },
      'arm64.gz': { sha256: 'e'.repeat(64) },
    },
  });

  // Legacy build-info without sshArches returns null (preserves derivation).
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify({
    labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'darwin', arch: 'arm64', ssh: true, wsl: false,
  }));
  assert.equal(sourceMod.readBuildInfo(labDir).sshArches, null);

  // New build-info normalizes sshArches and enforces [] when ssh=false.
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify({
    labVersion: '1.4.0', antigravityVersion: '2.42.0', platform: 'win32', arch: 'x64', ssh: true, wsl: true,
    sshArches: ['arm64', 'x64', 'arm64', 'invalid'],
  }));
  assert.deepEqual(sourceMod.readBuildInfo(labDir).sshArches, ['x64', 'arm64']);

  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify({
    labVersion: '1.4.0', antigravityVersion: '2.42.0', platform: 'darwin', arch: 'arm64', ssh: false, wsl: false,
    sshArches: ['x64'],
  }));
  assert.deepEqual(sourceMod.readBuildInfo(labDir).sshArches, []);

  // Legacy derivation via resolveInstalledSshArches.
  fs.writeFileSync(path.join(labDir, 'linux-server.json'), JSON.stringify({
    servers: { arm64: { file: 'a', sha256: '1' }, x64: { file: 'b', sha256: '2' } },
  }));
  assert.deepEqual(
    sourceMod.resolveInstalledSshArches({ ssh: true, platform: 'darwin', arch: 'arm64', sshArches: null }, labDir),
    ['x64', 'arm64'],
  );
  fs.unlinkSync(path.join(labDir, 'linux-server.json'));
  assert.deepEqual(
    sourceMod.resolveInstalledSshArches({ ssh: true, platform: 'linux', arch: 'arm64', sshArches: null }, labDir),
    ['arm64'],
  );

  // Explicit sshArches combinations across platforms.
  const cases = [
    [{ platform: 'darwin', arch: 'arm64', ssh: false, wsl: false, sshArches: [] }, 'x64', []],
    [{ platform: 'darwin', arch: 'arm64', ssh: true, wsl: false, sshArches: ['x64'] }, 'x64', ['x64']],
    [{ platform: 'darwin', arch: 'arm64', ssh: true, wsl: false, sshArches: ['arm64'] }, 'x64', ['arm64']],
    [{ platform: 'darwin', arch: 'arm64', ssh: true, wsl: false, sshArches: ['x64', 'arm64'] }, 'x64', ['x64', 'arm64']],
    [{ platform: 'win32', arch: 'x64', ssh: false, wsl: true, sshArches: [] }, 'x64', ['x64']],
    [{ platform: 'win32', arch: 'x64', ssh: true, wsl: true, sshArches: ['arm64'] }, 'x64', ['x64', 'arm64']],
    [{ platform: 'win32', arch: 'arm64', ssh: true, wsl: true, sshArches: ['x64'] }, 'arm64', ['x64', 'arm64']],
    [{ platform: 'win32', arch: 'arm64', ssh: true, wsl: false, sshArches: ['arm64'] }, 'arm64', ['arm64']],
    [{ platform: 'linux', arch: 'x64', ssh: false, wsl: false, sshArches: [] }, 'x64', []],
    [{ platform: 'linux', arch: 'x64', ssh: true, wsl: false, sshArches: ['x64'] }, 'x64', []],
    [{ platform: 'linux', arch: 'x64', ssh: true, wsl: false, sshArches: ['x64', 'arm64'] }, 'x64', ['arm64']],
  ];
  for (const [info, wslArch, expected] of cases) {
    assert.deepEqual(
      sourceMod.requiredLinuxServerArches(info, labDir, componentRelease, '2.42.0', wslArch),
      expected,
      JSON.stringify({ info, wslArch }),
    );
  }
});

test('evaluateDesktopUpdate enforces exact SSH architecture combinations without x64 fallback', () => {
  const hash = 'a'.repeat(64);
  const onlyX64Release = core.normalizeManifest({
    labVersion: '1.4.0',
    supportedAntigravity: { 'darwin-arm64': ['2.42.0'], 'win32-x64': ['2.42.0'] },
    components: {
      core: 'Antigravity-Lab-Installer.zip',
      linuxServer: {
        '2.42.0': { x64: { asset: 'x64.gz', format: 'gzip', rawSha256: 'b'.repeat(64) } },
      },
    },
    assets: {
      'Antigravity-Lab-Installer.zip': { sha256: hash, size: 1000 },
      'x64.gz': { sha256: hash, size: 5000 },
    },
  });

  // Only SSH arm64 installed, release only provides x64 -> mismatch true, missingLinuxServerArches ['arm64'].
  const armOnly = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'darwin', arch: 'arm64', zh: false, powertools: false, ssh: true, wsl: false, googleImport: false, sshArches: ['arm64'] },
    release: onlyX64Release,
    localSource: { path: '/official', version: '2.42.0' },
    neededLinuxServerArches: ['arm64'],
    sshArches: ['arm64'],
  });
  assert.equal(armOnly.sshServerMismatch, true);
  assert.deepEqual(armOnly.missingLinuxServerArches, ['arm64']);
  assert.deepEqual(armOnly.sshArches, ['arm64']);

  // Dual arch installed, x64 cached, release missing arm64 -> mismatch true, missingLinuxServerArches ['arm64'].
  const dualPartial = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'win32', arch: 'x64', zh: false, powertools: false, ssh: true, wsl: false, googleImport: false, sshArches: ['x64', 'arm64'] },
    release: onlyX64Release,
    localSource: { path: 'C:\\official', version: '2.42.0' },
    neededLinuxServerArches: ['x64', 'arm64'],
    cachedLinuxServerArches: ['x64'],
    sshArches: ['x64', 'arm64'],
  });
  assert.equal(dualPartial.sshServerMismatch, true);
  assert.deepEqual(dualPartial.missingLinuxServerArches, ['arm64']);

  // Windows WSL x64 + SSH arm64 downloads both x64 and arm64 when neither cached.
  const wslAndSshArm = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'win32', arch: 'x64', zh: false, powertools: false, ssh: true, wsl: true, googleImport: false, sshArches: ['arm64'] },
    release: core.normalizeManifest({
      labVersion: '1.4.0',
      supportedAntigravity: { 'win32-x64': ['2.42.0'] },
      components: {
        core: 'Antigravity-Lab-Installer.zip',
        linuxServer: {
          '2.42.0': {
            x64: { asset: 'x64.gz', format: 'gzip', rawSha256: 'b'.repeat(64) },
            arm64: { asset: 'arm64.gz', format: 'gzip', rawSha256: 'c'.repeat(64) },
          },
        },
      },
      assets: {
        'Antigravity-Lab-Installer.zip': { sha256: hash, size: 1000 },
        'x64.gz': { sha256: hash, size: 5000 },
        'arm64.gz': { sha256: hash, size: 4000 },
      },
    }),
    localSource: { path: 'C:\\official', version: '2.42.0' },
    neededLinuxServerArches: ['x64', 'arm64'],
    sshArches: ['arm64'],
    wslArch: 'x64',
  });
  assert.equal(wslAndSshArm.sshServerMismatch, false);
  assert.equal(wslAndSshArm.downloadSize, 10000);
  assert.deepEqual(
    wslAndSshArm.componentPlan.items.map(item => `${item.kind}:${item.arch}`),
    ['linuxServer:x64', 'linuxServer:arm64'],
  );
});

test('component update forwards --ssh-arches for single-arm64 SSH and rejects tampered build sshArches', async t => {
  const rawArm64 = Buffer.from('fake-linux-server-arm64-binary');
  const knownHashes = { arm64: { '2.42.0': sha256(rawArm64) }, x64: {} };
  const buildInfo = {
    labVersion: '1.3.14',
    antigravityVersion: '2.42.0',
    platform: 'darwin',
    arch: 'arm64',
    zh: false,
    powertools: false,
    ssh: true,
    wsl: false,
    googleImport: false,
    sshArches: ['arm64'],
  };
  const scenario = await runComponentUpdateScenario(t, {
    buildInfo,
    platform: 'darwin',
    labFiles: { 'linux-server.json': JSON.stringify({ servers: { arm64: {} } }) },
    knownServerHashes: knownHashes,
  });
  assert.equal(scenario.states.at(-1), UpdateState.Ready);
  assert.equal(scenario.buildCalls.length, 1);
  const { args, serverX64, serverArm64 } = scenario.buildCalls[0];
  assert.ok(args.includes('--ssh-arches'));
  assert.equal(args[args.indexOf('--ssh-arches') + 1], 'arm64');
  assert.equal(serverX64, null);
  assert.equal(serverArm64, rawArm64.toString());
  assert.ok(!scenario.requests.some(url => url.includes('-x64.gz')));

  // Tampered build result reporting wrong sshArches must be rejected by validateBuildInfo.
  const dir = fs.realpathSync(makeTempDir(t));
  const labDir = path.join(dir, 'lab');
  const userData = path.join(dir, 'userData');
  const targetApp = path.join(dir, 'apps', 'Antigravity Lab.app');
  fs.mkdirSync(labDir, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(targetApp, { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '../lab/updater-swap.py'), path.join(labDir, 'updater-swap.py'));
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify(buildInfo));
  fs.writeFileSync(path.join(labDir, 'linux-server.json'), JSON.stringify({ servers: { arm64: {} } }));
  const corePath = path.join(dir, 'release.zip');
  createZipWithPython(corePath, {
    'Antigravity-Lab-Installer/package.json': JSON.stringify({ version: '1.4.0' }),
    'Antigravity-Lab-Installer/scripts/update_build.py': '#!/usr/bin/env python3\nprint("stub")\n',
  });
  const coreBytes = fs.readFileSync(corePath);
  const armGz = zlib.gzipSync(rawArm64);
  const rawManifest = {
    labVersion: '1.4.0',
    supportedAntigravity: { 'darwin-arm64': ['2.42.0'] },
    components: {
      core: 'Antigravity-Lab-Installer.zip',
      linuxServer: { '2.42.0': { arm64: { asset: 'arm64.gz', format: 'gzip', rawSha256: sha256(rawArm64) } } },
    },
    assets: {
      'Antigravity-Lab-Installer.zip': { sha256: sha256(coreBytes), size: coreBytes.length },
      'arm64.gz': { sha256: sha256(armGz), size: armGz.length },
    },
  };
  let baseUrl = '';
  baseUrl = await startServer(t, (req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(rawManifest));
    }
    const body = req.url === '/arm64.gz' ? armGz : (req.url === '/Antigravity-Lab-Installer.zip' ? coreBytes : null);
    if (!body) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-length': String(body.length) });
    return res.end(body);
  });
  for (const [name, asset] of Object.entries(rawManifest.assets)) asset.url = `${baseUrl}/${name}`;
  let buildError = null;
  let lastState = { type: UpdateState.Idle };
  const updater = createDesktopUpdater({
    labDir,
    platform: 'darwin',
    getUserData: () => userData,
    getAppPath: () => path.join(targetApp, 'Contents', 'Resources', 'app.asar'),
    getExecPath: () => path.join(targetApp, 'Contents', 'MacOS', 'Antigravity Lab'),
    quitApp: () => {},
    fetchImpl: fetch,
    syncMenu: () => {},
    allowLoopback: true,
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: null,
    initialDelayMs: 60000,
    sourceFinder: async () => ({ path: path.join(dir, 'official'), version: '2.42.0', arch: 'arm64' }),
    targetDetector: () => ({ path: targetApp, translocated: false, relaunch: targetApp }),
    targetWriteCheck: () => true,
    pythonEnsurer: async () => ({ command: process.execPath, args: [] }),
    linuxServerHashes: knownHashes,
    zipExtractor: async (_cmd, zipPath, destDir) => {
      fs.mkdirSync(destDir, { recursive: true });
      if (path.basename(zipPath) === 'Antigravity-Lab-Installer.zip') {
        const root = path.join(destDir, 'Antigravity-Lab-Installer');
        fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.4.0' }));
        fs.writeFileSync(path.join(root, 'scripts', 'update_build.py'), '#!/usr/bin/env python3\n');
        return root;
      }
      return destDir;
    },
    buildRunner: async (_py, _script, args) => {
      const stagedArg = args[args.indexOf('--output-staged') + 1];
      const resources = path.join(stagedArg, 'Contents', 'Resources');
      fs.mkdirSync(resources, { recursive: true });
      const info = {
        labVersion: '1.4.0', antigravityVersion: '2.42.0', zh: false, powertools: false,
        ssh: true, wsl: false, sshArches: ['x64'], // tampered arch!
      };
      fs.writeFileSync(path.join(resources, 'app.asar'), createMinimalAsar(info, 'dist/lab/build-info.json'));
      return { staged: stagedArg, ...info };
    },
    swapLauncher: () => {},
    dialogs: {
      promptConfirmUpdate: async () => true,
      promptReadyRestart: async () => false,
      showCheckError: async msg => { throw new Error(`Check error: ${msg}`); },
      showBuildError: async msg => { buildError = msg; },
      showWarning: async (_t, msg) => { throw new Error(`Warning: ${msg}`); },
      showManualRequired: async (_r, msg) => { throw new Error(`Manual: ${msg}`); },
    },
  });
  updater.initAutoUpdater(false, { getSetting: async () => false }, {
    broadcastState: s => { lastState = s; },
    getLastState: () => lastState,
  });
  await updater.checkForUpdates(false);
  await updater.applyUpdate();
  assert.match(buildError || '', /SSH 架构组合与已确认的更新选项不一致/);
});

test('up-to-date official upgrade is blocked when component release lacks required SSH arch server', () => {
  const hash = 'a'.repeat(64);
  const release = core.normalizeManifest({
    labVersion: '1.4.0',
    supportedAntigravity: { 'darwin-arm64': ['2.42.0', '2.43.0'] },
    components: {
      core: 'Antigravity-Lab-Installer.zip',
      linuxServer: {
        '2.42.0': { arm64: { asset: 'arm64-242.gz', format: 'gzip', rawSha256: 'b'.repeat(64) } },
      },
    },
    assets: {
      'Antigravity-Lab-Installer.zip': { sha256: hash, size: 1000 },
      'arm64-242.gz': { sha256: hash, size: 5000 },
    },
  });
  const evaluation = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.4.0', antigravityVersion: '2.42.0', platform: 'darwin', arch: 'arm64', zh: false, powertools: false, ssh: true, wsl: false, googleImport: false, sshArches: ['arm64'] },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.42.0' },
    neededLinuxServerArches: ['arm64'],
    sshArches: ['arm64'],
  });
  assert.equal(evaluation.status, 'up-to-date');
  assert.equal(evaluation.officialUpdateAvailable, false);

  // If the target official version has the required arm64 server, officialUpdateAvailable is true.
  const withBoth = core.normalizeManifest({
    ...release,
    components: {
      ...release.components,
      linuxServer: {
        '2.42.0': release.components.linuxServer['2.42.0'],
        '2.43.0': { arm64: { asset: 'arm64-243.gz', format: 'gzip', rawSha256: 'c'.repeat(64) } },
      },
    },
    assets: { ...release.assets, 'arm64-243.gz': { sha256: hash, size: 5000 } },
  });
  const ok = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.4.0', antigravityVersion: '2.42.0', platform: 'darwin', arch: 'arm64', zh: false, powertools: false, ssh: true, wsl: false, googleImport: false, sshArches: ['arm64'] },
    release: withBoth,
    localSource: { path: '/Applications/Antigravity.app', version: '2.42.0' },
    neededLinuxServerArches: ['arm64'],
    sshArches: ['arm64'],
  });
  assert.equal(ok.officialUpdateAvailable, true);
});

test('sourceSupported=false ignores stale cached arches for a different target official version', () => {
  const hash = 'a'.repeat(64);
  const release = core.normalizeManifest({
    labVersion: '1.4.0',
    supportedAntigravity: { 'darwin-arm64': ['2.42.0'] },
    components: {
      core: 'Antigravity-Lab-Installer.zip',
      linuxServer: {
        '2.42.0': { x64: { asset: 'x64-242.gz', format: 'gzip', rawSha256: 'b'.repeat(64) } },
      },
    },
    assets: {
      'Antigravity-Lab-Installer.zip': { sha256: hash, size: 1000 },
      'x64-242.gz': { sha256: hash, size: 5000 },
    },
  });
  const evaluation = core.evaluateDesktopUpdate({
    buildInfo: { labVersion: '1.3.14', antigravityVersion: '2.40.0', platform: 'darwin', arch: 'arm64', zh: false, powertools: false, ssh: true, wsl: false, googleImport: false, sshArches: ['x64'] },
    release,
    localSource: { path: '/Applications/Antigravity.app', version: '2.40.0' },
    neededLinuxServerArches: ['x64'],
    cachedLinuxServerArches: ['x64'],
    sshArches: ['x64'],
  });
  assert.equal(evaluation.status, 'update-available');
  assert.equal(evaluation.sourceSupported, false);
  assert.equal(evaluation.downloadSize, 6000);
  assert.deepEqual(evaluation.componentPlan.items.map(item => item.kind), ['linuxServer']);
});

test('readBuildInfo normalizes contradictory empty sshArches to null and buildFromZip rejects unsafe asset names', async t => {
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify({
    labVersion: '1.4.0', antigravityVersion: '2.42.0', platform: 'darwin', arch: 'arm64', ssh: true, wsl: false, sshArches: [],
  }));
  assert.equal(sourceMod.readBuildInfo(dir).sshArches, null);

  // Unsafe core asset name must be rejected before downloading.
  const labDir = path.join(dir, 'lab');
  const userData = path.join(dir, 'userData');
  const targetApp = path.join(dir, 'apps', 'Antigravity Lab');
  fs.mkdirSync(labDir, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(targetApp, { recursive: true });
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify({
    labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'win32', arch: 'x64', zh: false, powertools: false, ssh: false, wsl: false, googleImport: false,
  }));
  const manifest = {
    labVersion: '1.4.0',
    supportedAntigravity: { 'win32-x64': ['2.42.0'] },
    components: { core: '../evil.zip' },
    assets: { '../evil.zip': { name: '../evil.zip', sha256: 'a'.repeat(64), size: 10, url: 'https://github.com/evil.zip' } },
  };
  let baseUrl = '';
  baseUrl = await startServer(t, (req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(manifest));
    }
    res.writeHead(404);
    res.end();
  });
  const errors = [];
  let lastState = { type: UpdateState.Idle };
  const updater = createDesktopUpdater({
    labDir,
    platform: 'win32',
    getUserData: () => userData,
    getAppPath: () => path.join(targetApp, 'resources', 'app.asar'),
    getExecPath: () => path.join(targetApp, 'Antigravity Lab.exe'),
    quitApp: () => {},
    fetchImpl: fetch,
    syncMenu: () => {},
    allowLoopback: true,
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: null,
    initialDelayMs: 60000,
    sourceFinder: async () => ({ path: path.join(dir, 'official'), version: '2.42.0', arch: 'x64' }),
    targetDetector: () => ({ path: targetApp, translocated: false, relaunch: targetApp }),
    targetWriteCheck: () => true,
    pythonEnsurer: async () => ({ command: process.execPath, args: [] }),
    buildRunner: async () => { throw new Error('should not run'); },
    dialogs: {
      promptConfirmUpdate: async () => true,
      showCheckError: async msg => { errors.push(msg); },
      showBuildError: async msg => { errors.push(msg); },
      showWarning: async (_t, msg) => { errors.push(msg); },
      showManualRequired: async (_r, msg) => { errors.push(msg); },
    },
  });
  updater.initAutoUpdater(false, { getSetting: async () => false }, {
    broadcastState: s => { lastState = s; },
    getLastState: () => lastState,
  });
  await updater.checkForUpdates(false);
  await updater.applyUpdate();
  assert.ok(errors.some(msg => /更新包文件名无效/.test(msg)), `expected unsafe filename error, got: ${errors}`);
});

test('WSL x64 + SSH arm64 missing only arm64 reports missing SSH arch instead of claiming WSL unavailable', async t => {
  const hash = 'a'.repeat(64);
  const dir = fs.realpathSync(makeTempDir(t));
  const labDir = path.join(dir, 'lab');
  const userData = path.join(dir, 'userData');
  const targetApp = path.join(dir, 'apps', 'Antigravity Lab');
  fs.mkdirSync(labDir, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(targetApp, { recursive: true });
  const buildInfo = {
    labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'win32', arch: 'x64',
    zh: false, powertools: false, ssh: true, wsl: true, googleImport: false, sshArches: ['arm64'],
  };
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify(buildInfo));
  const manifest = {
    labVersion: '1.4.0',
    supportedAntigravity: { 'win32-x64': ['2.42.0'] },
    components: {
      core: 'Antigravity-Lab-Installer.zip',
      linuxServer: { '2.42.0': { x64: { asset: 'x64.gz', format: 'gzip', rawSha256: 'b'.repeat(64) } } },
    },
    assets: {
      'Antigravity-Lab-Installer.zip': { sha256: hash, size: 1000 },
      'x64.gz': { sha256: hash, size: 5000 },
    },
  };
  let baseUrl = '';
  baseUrl = await startServer(t, (req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(manifest));
    }
    res.writeHead(404);
    res.end();
  });
  let manualDetail = '';
  let lastState = { type: UpdateState.Idle };
  const updater = createDesktopUpdater({
    labDir,
    platform: 'win32',
    getUserData: () => userData,
    getAppPath: () => path.join(targetApp, 'resources', 'app.asar'),
    getExecPath: () => path.join(targetApp, 'Antigravity Lab.exe'),
    quitApp: () => {},
    fetchImpl: fetch,
    syncMenu: () => {},
    allowLoopback: true,
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: null,
    initialDelayMs: 60000,
    sourceFinder: async () => ({ path: path.join(dir, 'official'), version: '2.42.0', arch: 'x64' }),
    targetDetector: () => ({ path: targetApp, translocated: false, relaunch: targetApp }),
    targetWriteCheck: () => true,
    cachedServerFinder: async () => null,
    windowsHostArch: () => 'x64',
    dialogs: {
      promptConfirmUpdate: async () => true,
      showCheckError: async msg => { throw new Error(`Check error: ${msg}`); },
      showManualRequired: async (_r, detail) => { manualDetail = detail; },
      showWarning: async (_t, msg) => { throw new Error(`Warning: ${msg}`); },
    },
  });
  updater.initAutoUpdater(false, { getSetting: async () => false }, {
    broadcastState: s => { lastState = s; },
    getLastState: () => lastState,
  });
  await updater.checkForUpdates(false);
  await updater.applyUpdate();
  assert.match(manualDetail, /Linux arm64/);
  assert.match(manualDetail, /SSH 架构/);
  assert.doesNotMatch(manualDetail, /无法保留 WSL/);
});

test('missing bundled zh component error triggers promptZhIncompatible and retries English build', async t => {
  const dir = fs.realpathSync(makeTempDir(t));
  const labDir = path.join(dir, 'lab');
  const userData = path.join(dir, 'userData');
  const targetApp = path.join(dir, 'apps', 'Antigravity Lab');
  fs.mkdirSync(labDir, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(targetApp, { recursive: true });
  fs.writeFileSync(path.join(labDir, 'build-info.json'), JSON.stringify({
    labVersion: '1.3.14', antigravityVersion: '2.42.0', platform: 'darwin', arch: 'arm64',
    zh: true, powertools: false, ssh: false, wsl: false, googleImport: false,
  }));
  const corePath = path.join(dir, 'release.zip');
  createZipWithPython(corePath, {
    'Antigravity-Lab-Installer/package.json': JSON.stringify({ version: '1.4.0' }),
    'Antigravity-Lab-Installer/scripts/update_build.py': '#!/usr/bin/env python3\nprint("stub")\n',
  });
  const coreBytes = fs.readFileSync(corePath);
  const rawManifest = {
    labVersion: '1.4.0',
    supportedAntigravity: { 'darwin-arm64': ['2.42.0'] },
    components: { core: 'Antigravity-Lab-Installer.zip' },
    assets: {
      'Antigravity-Lab-Installer.zip': { sha256: sha256(coreBytes), size: coreBytes.length },
    },
  };
  let baseUrl = '';
  baseUrl = await startServer(t, (req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(rawManifest));
    }
    if (req.url === '/Antigravity-Lab-Installer.zip') {
      res.writeHead(200, { 'content-length': String(coreBytes.length) });
      return res.end(coreBytes);
    }
    res.writeHead(404);
    res.end();
  });
  rawManifest.assets['Antigravity-Lab-Installer.zip'].url = `${baseUrl}/Antigravity-Lab-Installer.zip`;
  let attempts = 0;
  let zhPrompted = 0;
  let lastState = { type: UpdateState.Idle };
  const updater = createDesktopUpdater({
    labDir,
    platform: 'darwin',
    getUserData: () => userData,
    getAppPath: () => path.join(targetApp, 'Contents', 'Resources', 'app.asar'),
    getExecPath: () => path.join(targetApp, 'Contents', 'MacOS', 'Antigravity Lab'),
    quitApp: () => {},
    fetchImpl: fetch,
    syncMenu: () => {},
    allowLoopback: true,
    manifestUrl: `${baseUrl}/manifest.json`,
    apiUrl: null,
    initialDelayMs: 60000,
    sourceFinder: async () => ({ path: path.join(dir, 'official'), version: '2.42.0', arch: 'arm64' }),
    targetDetector: () => ({ path: targetApp, translocated: false, relaunch: targetApp }),
    targetWriteCheck: () => true,
    pythonEnsurer: async () => ({ command: process.execPath, args: [] }),
    zipExtractor: async (_cmd, _zipPath, destDir) => {
      const root = path.join(destDir, 'Antigravity-Lab-Installer');
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.4.0' }));
      fs.writeFileSync(path.join(root, 'scripts', 'update_build.py'), '#!/usr/bin/env python3\n');
      return root;
    },
    buildRunner: async (_py, _script, args) => {
      attempts += 1;
      if (args.includes('--zh')) throw new Error('当前更新包未内置中文界面资源。');
      const stagedArg = args[args.indexOf('--output-staged') + 1];
      const resources = path.join(stagedArg, 'Contents', 'Resources');
      fs.mkdirSync(resources, { recursive: true });
      const info = { platform: 'darwin', arch: 'arm64', googleImport: false, sshArches: [],
        labVersion: '1.4.0', antigravityVersion: '2.42.0', zh: false, powertools: false, ssh: false, wsl: false };
      fs.writeFileSync(path.join(resources, 'app.asar'), createMinimalAsar(info, 'dist/lab/build-info.json'));
      return { staged: stagedArg, ...info };
    },
    swapLauncher: () => {},
    dialogs: {
      promptConfirmUpdate: async () => true,
      promptReadyRestart: async () => false,
      promptZhIncompatible: async () => { zhPrompted += 1; return true; },
      showCheckError: async msg => { throw new Error(`Check error: ${msg}`); },
      showBuildError: async msg => { throw new Error(`Build error: ${msg}`); },
      showWarning: async (_t, msg) => { throw new Error(`Warning: ${msg}`); },
      showManualRequired: async (_r, msg) => { throw new Error(`Manual: ${msg}`); },
    },
  });
  updater.initAutoUpdater(false, { getSetting: async () => false }, {
    broadcastState: s => { lastState = s; },
    getLastState: () => lastState,
  });
  await updater.checkForUpdates(false);
  await updater.applyUpdate();
  assert.equal(zhPrompted, 1);
  assert.equal(attempts, 2);
  assert.equal(lastState.type, UpdateState.Ready);
});
