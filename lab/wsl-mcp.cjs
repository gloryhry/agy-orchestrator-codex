'use strict';

// Applies this run's global MCP sync mode inside a WSL distro, where the language server
// reads its own ~/.agy-lab/gemini/config/mcp_config.json. Runs before that server starts.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { activeMode, setWslSyncState } = require('./mcp-sync.cjs');

const UNCHANGED = 2;
// A distro that never synced its global MCP has nothing to restore and needs no Python.
const MCP_SCRIPT = `source=$1; mode=$2; lab="$HOME/.agy-lab/gemini"
if [ "$mode" = separate ]; then
  if [ ! -L "$lab/mcp-sync-state.json" ] && [ ! -e "$lab/mcp-sync-state.json" ] &&
     [ ! -L "$lab/config/mcp_config.json.lab-local" ] && [ ! -e "$lab/config/mcp_config.json.lab-local" ]; then
    printf '{"active":"separate","sourceStatus":"separate","serverCount":null}\\n'
    exit 0
  fi
fi
[ "$source" != missing ] || { echo "此安装包不含 WSL 支持，请使用桌面标准版或 Google 导入版。" >&2; exit 2; }
command -v python3 >/dev/null || { echo "发行版中没有 Python 3，请安装后重新打开工作区。" >&2; exit 2; }
exec python3 -I -c "$source" "$mode"`;

function helperSource() {
  const file = path.join(__dirname, 'wsl-mcp.py');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 'missing';
}

function parseResult(stdout, mode) {
  const line = String(stdout || '').replaceAll('\0', '').trim();
  if (!line) throw new Error('WSL 未返回全局 MCP 配置的同步结果。');
  const parsed = JSON.parse(line);
  if (!parsed || typeof parsed !== 'object' || parsed.active !== mode) {
    throw new Error('WSL MCP 同步返回了无效结果。');
  }
  return {
    active: parsed.active,
    sourceStatus: parsed.sourceStatus,
    serverCount: Number.isInteger(parsed.serverCount) ? parsed.serverCount : null,
  };
}

function applyWslMcp({ wslExe, distro, mode, run = execFile }) {
  const args = ['-d', distro, '--exec', 'sh', '-c', MCP_SCRIPT, 'sh', helperSource(), mode];
  return new Promise((resolve, reject) => {
    run(wslExe, args, { timeout: 60000, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const message = stderr?.replaceAll('\0', '').trim() || error.message;
        return reject(Object.assign(new Error(message, { cause: error }), { unchanged: error.code === UNCHANGED }));
      }
      try { resolve(parseResult(stdout, mode)); }
      catch (parseError) { reject(Object.assign(parseError, { unchanged: false })); }
    });
  });
}

async function startWslMcp({ wslExe, distro, mode = activeMode(), run, log = console }) {
  if (!mode) return undefined;
  try {
    const result = await applyWslMcp({ wslExe, distro, mode, run });
    setWslSyncState(result);
    log.info(mode === 'shared'
      ? `[agy-lab] wsl mcp sync: ${result.sourceStatus} (${result.serverCount ?? 0})`
      : '[agy-lab] wsl mcp sync: separate');
    return result;
  } catch (error) {
    log.error('[agy-lab] WSL 全局 MCP 配置未切换：' + error.message);
    const { app, dialog } = require('electron');
    if (mode === 'shared' && error.unchanged) {
      setWslSyncState({ active: 'shared', sourceStatus: 'error', serverCount: null });
      void dialog.showMessageBox({
        type: 'warning', buttons: ['知道了'],
        message: `未能在 ${distro} 中同步全局 MCP 配置`,
        detail: `${error.message}\n\n本次保持该发行版原有的全局 MCP 配置。`,
      });
      return undefined;
    }
    const wsl = require('../wsl');
    wsl.persistWslDistro(path.join(app.getPath('userData'), wsl.WSL_STATE_FILE), '');
    throw new Error(`无法切换 ${distro} 中的全局 MCP 配置：${error.message}\n下次将打开本机工作区。`, { cause: error });
  }
}

module.exports = { MCP_SCRIPT, applyWslMcp, startWslMcp };
