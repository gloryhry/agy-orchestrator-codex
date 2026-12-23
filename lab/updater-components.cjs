'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const zlib = require('node:zlib');

const MAX_LINUX_SERVER_BYTES = 512 * 1024 * 1024;
const MAX_GOOGLE_OAUTH_BYTES = 64 * 1024;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

function normalizeExpectedSha256(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase().replace(/^sha256:/, '');
  return HEX_SHA256.test(trimmed) ? trimmed : null;
}

function verifySha256Text(actual, expected, subject = '组件') {
  if (!expected) return;
  const normalized = normalizeExpectedSha256(expected);
  if (!normalized) {
    throw new Error(`${subject}缺少有效的 SHA-256 校验值，已拒绝。`);
  }
  if (actual !== normalized) {
    throw new Error(
      `${subject} SHA-256 校验不匹配（预期 ${normalized.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）。`,
    );
  }
}

function normalizeComponents(rawComponents, assets, normalizeSha256) {
  if (!rawComponents || typeof rawComponents !== 'object' || Array.isArray(rawComponents)) return null;
  const resolveAsset = name => {
    const assetName = typeof name === 'string' ? name.trim() : '';
    const asset = assetName ? assets?.[assetName] : null;
    return asset && asset.sha256 ? asset : null;
  };
  const core = resolveAsset(rawComponents.core);
  if (!core) return null;

  const zhRaw = rawComponents.zh;
  const zhAsset = zhRaw && typeof zhRaw === 'object' ? resolveAsset(zhRaw.asset) : null;
  const zh = zhAsset && zhRaw.format === 'zip' ? { asset: zhAsset, format: 'zip' } : null;

  const ptRaw = rawComponents.powertools;
  const ptAsset = ptRaw && typeof ptRaw === 'object' ? resolveAsset(ptRaw.asset) : null;
  const powertools = ptAsset && ptRaw.format === 'zip'
    ? {
        asset: ptAsset,
        format: 'zip',
        version: typeof ptRaw.version === 'string' && ptRaw.version.trim() ? ptRaw.version.trim() : null,
      }
    : null;

  const oauthRaw = rawComponents.googleOAuth;
  const oauthAsset = oauthRaw && typeof oauthRaw === 'object' ? resolveAsset(oauthRaw.asset) : null;
  const googleOAuth = oauthAsset && oauthRaw.format === 'json' ? { asset: oauthAsset, format: 'json' } : null;

  const linuxServer = Object.create(null);
  const rawServers = rawComponents.linuxServer;
  if (rawServers && typeof rawServers === 'object' && !Array.isArray(rawServers)) {
    for (const [version, arches] of Object.entries(rawServers)) {
      if (!version || !arches || typeof arches !== 'object' || Array.isArray(arches)) continue;
      const normalizedArches = Object.create(null);
      for (const arch of ['x64', 'arm64']) {
        const entry = arches[arch];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const asset = resolveAsset(entry.asset);
        if (!asset) continue;
        if (entry.format !== 'gzip' && entry.format !== 'raw') continue;
        let rawSha256 = null;
        if (entry.rawSha256 !== undefined && entry.rawSha256 !== null) {
          rawSha256 = normalizeSha256(entry.rawSha256);
          if (!rawSha256) continue;
        }
        normalizedArches[arch] = { asset, format: entry.format, rawSha256 };
      }
      if (Object.keys(normalizedArches).length > 0) {
        linuxServer[version] = normalizedArches;
      }
    }
  }

  return { core, zh, powertools, googleOAuth, linuxServer };
}

function hasComponentLinuxServer(release, arch, version) {
  if (!release?.components || !version || (arch !== 'x64' && arch !== 'arm64')) return false;
  return Boolean(release.components.linuxServer?.[version]?.[arch]);
}

function hasAnyComponentLinuxServer(release) {
  const servers = release?.components?.linuxServer;
  if (!servers || typeof servers !== 'object') return false;
  for (const arches of Object.values(servers)) {
    if (arches && typeof arches === 'object' && (arches.x64 || arches.arm64)) return true;
  }
  return false;
}

function latestComponentLinuxServerVersion(release, arch = null, compareVersions = null) {
  const servers = release?.components?.linuxServer;
  if (!servers || typeof servers !== 'object') return null;
  let best = null;
  for (const [version, arches] of Object.entries(servers)) {
    if (!arches || typeof arches !== 'object') continue;
    if (arch && !arches[arch]) continue;
    if (!best) {
      best = version;
      continue;
    }
    if (compareVersions ? compareVersions(version, best) > 0 : version > best) {
      best = version;
    }
  }
  return best;
}

function planDesktopComponents({
  buildInfo,
  release,
  targetVersion,
  useZh = false,
  usePowertools = false,
  neededLinuxServerArches = [],
  cachedLinuxServerArches = [],
  hasLocalGoogleOAuth = false,
  desktopAssets = {},
} = {}) {
  if (!release?.components?.core?.sha256) return null;
  const items = [];
  const core = release.components.core;
  const needsOAuth = buildInfo.googleImport && !hasLocalGoogleOAuth;
  const missingOAuth = needsOAuth && !release.components.googleOAuth;
  if (useZh && release.components.zh) items.push({ kind: 'zh', ...release.components.zh });
  if (usePowertools && release.components.powertools) items.push({ kind: 'powertools', ...release.components.powertools });
  if (needsOAuth && !missingOAuth) items.push({ kind: 'googleOAuth', ...release.components.googleOAuth });

  const uncached = ['x64', 'arm64'].filter(arch =>
    neededLinuxServerArches.includes(arch) && !cachedLinuxServerArches.includes(arch));
  const missingArches = [];
  for (const arch of uncached) {
    const entry = release.components.linuxServer?.[targetVersion]?.[arch];
    if (entry) items.push({ kind: 'linuxServer', arch, version: targetVersion, ...entry });
    else missingArches.push(arch);
  }

  // A bundled server is usable only if we actually download that installer.
  // Never combine the advertised capabilities of two different packages.
  if (missingOAuth || missingArches.length) {
    const fallback = release.assets?.[needsOAuth ? desktopAssets.googleImport : desktopAssets.full];
    const bundled = { x64: release.sshServerVersion, arm64: release.sshServerArm64Version };
    if (fallback?.sha256 && uncached.every(arch => targetVersion && bundled[arch] === targetVersion)) {
      return { fallback };
    }
  }

  const sizes = [core.size, ...items.map(item => item.asset?.size)];
  const totalSize = sizes.every(size => Number.isSafeInteger(size) && size >= 0)
    ? sizes.reduce((sum, size) => sum + size, 0)
    : null;

  return { core, items, missingOAuth, missingArches, totalSize };
}

function isSafeAssetFileName(name) {
  return typeof name === 'string' && Boolean(name) && name !== '.' && name !== '..' &&
    !name.includes('/') && !name.includes('\\') && path.basename(name) === name;
}

async function downloadComponentAssets(items, downloadsDir, {
  downloadVerifiedFile,
  fetchImpl,
  signal,
  allowLoopback = false,
} = {}) {
  fs.mkdirSync(downloadsDir, { recursive: true, mode: 0o700 });
  const downloaded = [];
  for (const item of items || []) {
    signal?.throwIfAborted?.();
    const name = item?.asset?.name;
    if (!isSafeAssetFileName(name)) {
      throw new Error(`组件文件名无效：${String(name)}。`);
    }
    const destination = path.join(downloadsDir, name);
    await downloadVerifiedFile(item.asset.url, destination, {
      expectedSha256: item.asset.sha256,
      fetchImpl,
      signal,
      allowLoopback,
    });
    downloaded.push({ ...item, downloadedPath: destination });
  }
  return downloaded;
}

async function gunzipVerifiedFile(sourceGz, destFile, {
  expectedRawSha256 = null,
  maxBytes = MAX_LINUX_SERVER_BYTES,
  signal,
} = {}) {
  const dest = path.resolve(destFile);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  let expected = null;
  if (expectedRawSha256 !== null && expectedRawSha256 !== undefined && expectedRawSha256 !== '') {
    expected = normalizeExpectedSha256(expectedRawSha256);
    if (!expected) {
      throw new Error('组件缺少有效的 SHA-256 校验值，已拒绝。');
    }
  }
  const temporary = `${dest}.${process.pid}.${Date.now()}.tmp`;
  const hash = crypto.createHash('sha256');
  let written = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      written += chunk.length;
      if (written > maxBytes) {
        callback(new Error(`组件解压后体积超过上限（${maxBytes} 字节）。`));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      fs.createReadStream(sourceGz),
      zlib.createGunzip(),
      meter,
      fs.createWriteStream(temporary, { mode: 0o600 }),
      { signal },
    );
    verifySha256Text(hash.digest('hex'), expected, '组件');
    fs.renameSync(temporary, dest);
    return { path: dest, size: written };
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* ignore */ }
    throw error;
  }
}

function stageGoogleOAuthComponent(sourceFile, destFile) {
  const stat = fs.statSync(sourceFile);
  if (!stat.isFile() || stat.size > MAX_GOOGLE_OAUTH_BYTES) {
    throw new Error('Google 导入组件文件无效或体积过大。');
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
  } catch {
    throw new Error('Google 导入组件不是有效的 JSON。');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || 'web' in parsed) {
    throw new Error('Google 导入组件必须包含有效的 installed 客户端配置。');
  }
  const installed = parsed.installed && typeof parsed.installed === 'object' && !Array.isArray(parsed.installed)
    ? parsed.installed
    : parsed;
  const clientId = installed.client_id;
  const clientSecret = installed.client_secret;
  if (typeof clientId !== 'string' || !clientId.trim()) {
    throw new Error('Google 导入组件的 client_id 无效。');
  }
  if ('client_secret' in installed && (typeof clientSecret !== 'string' || !clientSecret.trim())) {
    throw new Error('Google 导入组件的 client_secret 无效。');
  }
  const normalized = { client_id: clientId };
  if (clientSecret !== undefined) normalized.client_secret = clientSecret;
  const dest = path.resolve(destFile);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const temporary = `${dest}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ installed: normalized }), { mode: 0o600 });
  fs.renameSync(temporary, dest);
  return dest;
}

async function computeFileSha256(filePath, { signal } = {}) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath, { signal })) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function stageDownloadedComponents(downloadedItems, {
  componentsDir,
  pythonCmd,
  zipExtractor,
  signal,
  knownLinuxServerHashes = null,
} = {}) {
  const result = {
    zhDir: null,
    powertoolsDir: null,
    googleOAuthFile: null,
    linuxServers: {},
  };
  for (const item of downloadedItems || []) {
    signal?.throwIfAborted?.();
    if (item.kind === 'zh') {
      result.zhDir = await zipExtractor(pythonCmd, item.downloadedPath, path.join(componentsDir, 'zh'));
    } else if (item.kind === 'powertools') {
      result.powertoolsDir = await zipExtractor(pythonCmd, item.downloadedPath, path.join(componentsDir, 'powertools'));
    } else if (item.kind === 'googleOAuth') {
      result.googleOAuthFile = stageGoogleOAuthComponent(
        item.downloadedPath,
        path.join(componentsDir, 'google-oauth-client.json'),
      );
    } else if (item.kind === 'linuxServer') {
      const knownHash = knownLinuxServerHashes?.[item.arch]?.[item.version] || null;
      const declaredHash = item.rawSha256 || null;
      if (knownHash && declaredHash && knownHash !== declaredHash) {
        throw new Error('Linux 语言服务组件 SHA-256 校验不匹配（与本机已登记哈希不一致）。');
      }
      const expectedRawSha256 = knownHash || declaredHash || null;
      if (item.format === 'gzip') {
        const dest = path.join(componentsDir, 'linux-servers', `language_server-linux-${item.arch}`);
        const unpacked = await gunzipVerifiedFile(item.downloadedPath, dest, {
          expectedRawSha256,
          signal,
        });
        result.linuxServers[item.arch] = unpacked.path;
      } else if (item.format === 'raw') {
        if (declaredHash && item.asset?.sha256 && declaredHash !== item.asset.sha256) {
          throw new Error('Linux 语言服务组件 SHA-256 校验不匹配（与清单外层校验值不一致）。');
        }
        const expected = expectedRawSha256 || item.asset?.sha256 || null;
        if (expected) {
          const actual = await computeFileSha256(item.downloadedPath, { signal });
          verifySha256Text(actual, expected, '组件');
        }
        result.linuxServers[item.arch] = item.downloadedPath;
      } else {
        throw new Error(`不支持的 Linux 语言服务组件格式：${String(item.format)}。`);
      }
    }
  }
  return result;
}

module.exports = {
  MAX_GOOGLE_OAUTH_BYTES,
  MAX_LINUX_SERVER_BYTES,
  downloadComponentAssets,
  gunzipVerifiedFile,
  hasAnyComponentLinuxServer,
  hasComponentLinuxServer,
  isSafeAssetFileName,
  latestComponentLinuxServerVersion,
  normalizeComponents,
  planDesktopComponents,
  stageDownloadedComponents,
  stageGoogleOAuthComponent,
};
