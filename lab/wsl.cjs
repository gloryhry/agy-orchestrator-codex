'use strict';

const { bundledLinuxServer } = require('./linux-server.cjs');

const MISSING_SERVER = '此 Lab 构建未包含 WSL 语言服务，请在构建时加上 --linux-server。';
const LINK_SCRIPT = `lab="$HOME/.agy-lab/gemini"; orig="$HOME/.gemini"
for rel in GEMINI.md skills config/skills; do
  src="$orig/$rel"; dst="$lab/$rel"
  if [ ! -e "$src" ]; then
    if [ -e "$dst" ] && [ ! -L "$dst" ]; then mkdir -p "$(dirname "$src")" && mv "$dst" "$src" || continue
    elif [ "$rel" != GEMINI.md ]; then mkdir -p "$src" || continue
    else continue
    fi
  fi
  if [ -L "$dst" ] && [ "$(readlink "$dst")" = "$src" ]; then continue; fi
  mkdir -p "$(dirname "$dst")"
  if [ -L "$dst" ]; then rm "$dst"; elif [ -e "$dst" ]; then mv "$dst" "$dst.lab-local.$$"; fi
  ln -s "$src" "$dst"
done`;

const FORWARDED_AUTH_APP = 'ANTIGRAVITY_AUTH_SUCCESS_APP/u';
let warnedUnreachable = false;
let active = false;

function linuxServer() {
  const server = bundledLinuxServer();
  if (!server) throw new Error(MISSING_SERVER);
  return server;
}

function installDir(version) {
  return `$HOME/.agy-lab-server/bin/${version}-${linuxServer().sha256.slice(0, 12)}`;
}

function bundledServer() {
  return linuxServer().path;
}

function forwardEnv(env, proxyEnv) {
  const key = Object.keys(env).find(name => name.toLowerCase() === 'wslenv') || 'WSLENV';
  let entries = (env[key] || '').split(':').filter(Boolean);
  if (!entries.includes(FORWARDED_AUTH_APP)) entries.push(FORWARDED_AUTH_APP);
  if (proxyEnv) {
    // Windows env names ignore case. WSLENV must pass this process's URL verbatim,
    // including its session credential, only from Windows to the selected distro.
    for (const name of Object.keys(env)) {
      if (name !== 'HTTP_PROXY' && name.toUpperCase() === 'HTTP_PROXY') delete env[name];
    }
    env.HTTP_PROXY = proxyEnv;
    entries = entries.filter(entry => entry.split('/', 1)[0].toUpperCase() !== 'HTTP_PROXY');
    entries.push('HTTP_PROXY/u');
  }
  env[key] = entries.join(':');
}

async function proxyReachable({ distro, proxyUrl, expectProbe, execFile, wslExe }) {
  const probe = expectProbe();
  const port = new URL(proxyUrl).port;
  const command = 'exec 3<>"/dev/tcp/127.0.0.1/$1" && printf "GET %s HTTP/1.0\\r\\n\\r\\n" "$2" >&3 && cat <&3 >/dev/null';
  try {
    await execFile(wslExe, ['-d', distro, '--exec', 'bash', '-c', command, 'bash', port, probe.path], { timeout: 5000 });
  } catch {
    // A failed exec is the normal unreachable result; the probe decides either way.
  }
  const reachable = probe.seen();
  probe.cancel();
  return reachable;
}

function warnUnreachable(reason) {
  if (warnedUnreachable) return;
  if (!require('./connections.cjs').listConnections().length &&
      !require('./auto-review.cjs').hasAutoReviewOverride(require('electron').app.getPath('userData'))) return;
  warnedUnreachable = true;
  void require('electron').dialog.showMessageBox({
    type: 'warning',
    title: '第三方模型在 WSL 中不可用',
    message: 'WSL 里的语言服务连不到 Windows 上的 Lab 模型代理，本次只能使用 Google 官方模型。',
    detail: reason || 'Windows 11 22H2 及以上可启用 WSL 镜像网络。Windows 10 请安装带 WSL 支持的桌面包。',
    buttons: ['知道了'],
  });
}

async function prepareServer(distro, proxyEndpoint, officialEndpoint, nat) {
  active = true;
  const wsl = require('../wsl');
  const home = await wsl.getDistroHome(distro);
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const execFileAsync = promisify(execFile);
  try {
    // Rules and Skills carry no account state, so share the distro's original-app copies.
    await execFileAsync(wsl.WSL_EXE, ['-d', distro, '--exec', 'sh', '-c', LINK_SCRIPT, 'sh'], { timeout: 10000 });
  } catch (error) {
    console.error('[agy-lab] could not share rules and Skills in WSL: ' + error.message);
  }
  await require('./wsl-history.cjs').startWslHistory({ wslExe: wsl.WSL_EXE, distro });
  const reachable = await proxyReachable({
    distro,
    proxyUrl: proxyEndpoint,
    expectProbe: require('./cloud-proxy.cjs').expectProbe,
    execFile: execFileAsync,
    wslExe: wsl.WSL_EXE,
  });
  const geminiDir = `${home}/.agy-lab/gemini`;
  if (reachable) return { geminiDir, cloudEndpoint: proxyEndpoint };
  if (nat) {
    try {
      const session = await require('./wsl-nat.cjs').startWslNat({
        wslExe: wsl.WSL_EXE, distro, proxyEndpoint, hostBridgeUrl: nat.hostBridgeUrl,
      });
      return { geminiDir, ...session };
    } catch (error) {
      console.error('[agy-lab] WSL 桌面连接未启动：' + error.message);
      warnUnreachable(error.message);
    }
  } else {
    warnUnreachable();
  }
  return { geminiDir, cloudEndpoint: officialEndpoint };
}

module.exports = {
  LINK_SCRIPT,
  installDir,
  bundledServer,
  forwardEnv,
  proxyReachable,
  prepareServer,
  isActive: () => active,
};
