'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { finished } = require('node:stream/promises');

const { downloadVerifiedFile, sameLabVersion, verifyExtractedLabVersion } = require('./update-core.cjs');
const { DISPLAY_NAME, readStagedBuildInfo } = require('./updater-source.cjs');
const { removeIfExists, updaterDir, wrapGoogleOAuthForBuild } = require('./updater-swap.cjs');
const { proxyEnvFor } = require('./proxy-config.cjs');

const BUILD_DEPENDENCY_ORIGINS = [
  'https://github.com', 'https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com',
  'https://registry.npmjs.org', 'https://nodejs.org',
];

async function resolveBuildProxyEnv(resolveProxy, signal) {
  if (typeof resolveProxy !== 'function') return {};
  const routes = await Promise.all(BUILD_DEPENDENCY_ORIGINS.map(url => resolveProxy(url, { signal })));
  const first = routes[0];
  if (routes.some(route => route.type !== first.type || route.url !== first.url)) {
    throw new Error('构建依赖的目标使用不同代理线路，内置更新不能用单一代理安全重建。请使用符合网络要求的统一 HTTP 代理，或手动更新。');
  }
  if (first.type === 'direct') return {};
  // Python's urllib sends a plaintext HTTP CONNECT to proxy servers for HTTPS URLs.
  if (first.type !== 'http') {
    throw new Error('内置更新下载构建依赖仅支持普通 HTTP 代理，不支持 SOCKS5 或 HTTPS 代理服务器。请使用符合网络要求的 HTTP 代理，或手动更新。');
  }
  return proxyEnvFor(first, process.env.no_proxy || process.env.NO_PROXY);
}

// npm configuration takes precedence over HTTPS_PROXY. Keep overrides local
// to this child so a one-time system retry cannot change the main process.
function isolatedBuildEnv(proxyEnv) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:npm_config_)?(?:(?:https?|all|no)_?)?proxy$/i.test(key)) delete env[key];
  }
  const proxy = proxyEnv.HTTPS_PROXY;
  const bypass = proxy ? '127.0.0.1,localhost,::1' : '*';
  return {
    ...env, ...proxyEnv, NO_PROXY: bypass, no_proxy: bypass, npm_config_noproxy: bypass,
    ...(proxy && { npm_config_proxy: proxy, npm_config_https_proxy: proxy }),
  };
}

function validateBuildInfo(info, expected, subject, { allowMissingWsl = false } = {}) {
  if (!sameLabVersion(info?.labVersion, expected.labVersion) || info.antigravityVersion !== expected.antigravityVersion) {
    throw new Error(`${subject}的版本与已确认的更新目标不一致（预期 Lab v${expected.labVersion} / Antigravity ${expected.antigravityVersion}）。`);
  }
  if (expected.arch && typeof info?.arch === 'string' && info.arch !== expected.arch) {
    throw new Error(`${subject}的架构（${info.arch}）与当前安装（${expected.arch}）不一致。`);
  }
  for (const capability of ['zh', 'powertools', 'ssh', 'wsl']) {
    if (capability === 'wsl' && allowMissingWsl && info.wsl === undefined) continue;
    if (info[capability] !== expected[capability]) {
      throw new Error(`${subject}的 ${capability} 功能与已确认的更新选项不一致。`);
    }
  }
}

async function buildFromZip({
  evaluation, expected, localSource, workDir, cacheDir, stagedPath, logStream, signal,
  platform, labDir, fetchImpl, allowLoopback, pythonEnsurer, zipExtractor, resolveProxy, buildRunner, onBuilding, isolatedNetwork,
}) {
  const proxyEnv = await resolveBuildProxyEnv(resolveProxy, signal);
  signal.throwIfAborted();
  const zipPath = path.join(workDir, evaluation.asset.name);
  await downloadVerifiedFile(evaluation.asset.url, zipPath, {
    expectedSha256: evaluation.asset.sha256, fetchImpl, signal, allowLoopback,
  });

  signal.throwIfAborted();
  onBuilding();
  const pythonCmd = await pythonEnsurer({ cacheDir, platform, arch: expected.arch, fetchImpl, signal, allowLoopback });
  signal.throwIfAborted();
  const extracted = await zipExtractor(pythonCmd, zipPath, path.join(workDir, 'src'));
  verifyExtractedLabVersion(extracted, expected.labVersion);
  const buildScript = path.join(extracted, 'scripts', 'update_build.py');
  if (!fs.existsSync(buildScript)) {
    throw new Error('下载的更新包缺少 scripts/update_build.py，请从 GitHub Release 手动更新。');
  }
  signal.throwIfAborted();
  const oauthTempFile = evaluation.buildInfo.googleImport ? wrapGoogleOAuthForBuild(labDir, workDir) : null;
  const buildEnv = {
    ...(isolatedNetwork ? isolatedBuildEnv(proxyEnv) : { ...process.env, ...proxyEnv }),
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    // Older build scripts ignore this variable, unlike a new command-line flag.
    AGY_LAB_UPDATE_CURRENT_ARCH: expected.arch,
    AGY_LAB_UPDATE_WSL_ARCH: evaluation.wslArch || '',
    ...(oauthTempFile ? { AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE: oauthTempFile } : {}),
  };
  const buildArgs = [
    '--source', localSource.path,
    '--cache-dir', cacheDir,
    '--output-staged', stagedPath,
    expected.zh ? '--zh' : '--no-zh',
    expected.powertools ? '--powertools' : '--no-powertools',
    expected.ssh ? '--ssh' : '--no-ssh',
    // Older builders couple WSL to SSH on Windows and do not recognize the WSL flags.
    ...(platform === 'win32' && expected.wsl !== expected.ssh ? [expected.wsl ? '--wsl' : '--no-wsl'] : []),
    '--json-progress',
  ];
  const result = await buildRunner(pythonCmd, buildScript, buildArgs, buildEnv, logStream, { signal });
  signal.throwIfAborted();
  validateBuildInfo(result, expected, '构建程序返回', { allowMissingWsl: true });
  if (typeof result.staged !== 'string' || path.resolve(result.staged) !== stagedPath ||
      !fs.lstatSync(stagedPath, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('构建结果不在指定的暂存路径。');
  }
  validateBuildInfo(readStagedBuildInfo(stagedPath, platform), expected, '暂存应用');
  return pythonCmd;
}

function createDesktopBuildRunner(deps) {
  const { platform, targetWriteCheck } = deps;
  return async function prepareBuild({
    evaluation, target, userData, cacheDir, useZh, usePowertools, controller, onBuilding, onLogOpened, network,
  }) {
    const updaterRoot = updaterDir(userData);
    const workBase = path.join(updaterRoot, 'work');
    const logPath = path.join(updaterRoot, 'build.log');
    let workDir, stagingRoot, logStream, logDone, logError;
    let keepStaged = false;
    try {
      fs.mkdirSync(workBase, { recursive: true, mode: 0o700 });
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      workDir = fs.mkdtempSync(path.join(workBase, `v${evaluation.targetLab}-`));
      const logFile = await fs.promises.open(logPath, 'w', 0o600);
      logStream = logFile.createWriteStream();
      logDone = finished(logStream, { cleanup: true }).catch(error => {
        logError = new Error(`无法写入更新日志：${error.message}`, { cause: error });
        controller.abort(logError);
      });
      onLogOpened(logPath);

      const writableTarget = targetWriteCheck(target.path);
      const stagingParent = writableTarget ? path.dirname(target.path) : path.join(updaterRoot, 'manual-staged');
      fs.mkdirSync(stagingParent, { recursive: true });
      stagingRoot = fs.mkdtempSync(path.join(stagingParent, '.agy-lab-staging-'));
      const stagedPath = path.join(fs.realpathSync(stagingRoot), DISPLAY_NAME + (platform === 'darwin' ? '.app' : ''));
      const expected = {
        labVersion: evaluation.targetLab,
        antigravityVersion: evaluation.targetAg,
        arch: evaluation.buildInfo.arch || process.arch,
        zh: useZh,
        powertools: usePowertools,
        ssh: evaluation.buildInfo.ssh,
        wsl: evaluation.buildInfo.wsl,
      };
      const pythonCmd = await buildFromZip({
        ...deps, ...network, isolatedNetwork: Boolean(network), evaluation, expected, localSource: evaluation.localSource, workDir, cacheDir, stagedPath, logStream,
        signal: controller.signal, onBuilding,
      });
      logStream.end();
      await logDone;
      if (logError) throw logError;
      controller.signal.throwIfAborted();
      keepStaged = true;
      return { writableTarget, stagedPath, stagingRoot, pythonCmd };
    } finally {
      if (logStream) {
        if (!logStream.writableEnded) logStream.end();
        await logDone;
      }
      if (!keepStaged) removeIfExists(stagingRoot);
      removeIfExists(workDir);
      if (logError) throw logError;
    }
  };
}

module.exports = { createDesktopBuildRunner };
