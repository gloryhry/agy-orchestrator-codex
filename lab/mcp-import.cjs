'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isObject: object, parseMcpConfig, parseMcpConfigBuffer, mergeMcpServers } = require('./mcp-json.cjs');

const LIMIT = 1024 * 1024;
const FIELDS = new Set(['command', 'args', 'env', 'headers', 'url', 'serverUrl', 'httpUrl', 'type', 'transport', 'disabled', 'timeout', 'cwd']);
const URL_FIELDS = ['url', 'serverUrl', 'httpUrl'];
const PLACEHOLDER = /^\$\{[A-Za-z0-9_.:-]+\}$/;
const SENSITIVE = /(?:^|[^a-z0-9])(?:sk-[a-z0-9_-]+|gh[pousr]_[a-z0-9_]+|glpat-[a-z0-9_-]+|xox[baprs]-[a-z0-9-]+|AIza[a-z0-9_-]+|Bearer\s+\S+)/i;
const SECRET_FLAG = /^(?:--(?:api[-_]?key|access[-_]?token|token|secret|password|auth(?:orization)?|bearer|key)|-k)(?:=(.*))?$/i;

const contentId = text => createHash('sha256').update(text, 'utf16le').digest('hex');
const safeName = value => /^[\p{L}\p{N}_. -]{1,100}$/u.test(value) && value.trim() && !SENSITIVE.test(value);

function parseDocument(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > LIMIT) throw new Error('MCP 配置必须为不超过 1 MB 的 JSON。');
  const { document } = parseMcpConfig(text, 'MCP 配置');
  return object(document.mcpServers) ? document : { ...document, mcpServers: {} };
}

function cleanUrl(value) {
  if (typeof value !== 'string' || SENSITIVE.test(value)) throw new Error('MCP 地址可能包含凭据。');
  let url;
  try { url = new URL(value); } catch { throw new Error('MCP 地址无效。'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('MCP 地址须使用 HTTP 或 HTTPS。');
  if (url.username || url.password || value.includes('?') || value.includes('#')) {
    throw new Error('地址包含认证信息、查询参数或片段，请在 Lab 内单独配置。');
  }
  return url;
}

function cleanArguments(args) {
  if (!Array.isArray(args) || args.some(value => typeof value !== 'string')) throw new Error('启动参数须为字符串列表。');
  for (const [index, value] of args.entries()) {
    const flag = SECRET_FLAG.exec(value);
    if (SENSITIVE.test(value) || (flag && !PLACEHOLDER.test(flag[1] ?? args[index + 1] ?? ''))) {
      throw new Error('启动参数疑似包含凭据，请在 Lab 内单独配置。');
    }
  }
}

function validateCleanMcpServer(entry) {
  if (!object(entry) || Object.keys(entry).some(key => !FIELDS.has(key))) throw new Error('包含不支持的字段，请在 Lab 内单独配置。');
  const endpoints = URL_FIELDS.filter(key => Object.hasOwn(entry, key));
  const local = Object.hasOwn(entry, 'command');
  if (Number(local) + endpoints.length !== 1) throw new Error('请选择一种 MCP 启动方式。');
  if (local && (typeof entry.command !== 'string' || !entry.command.trim() || SENSITIVE.test(entry.command))) {
    throw new Error('MCP 命令无效。');
  }
  const transport = local ? path.win32.basename(path.posix.basename(entry.command)) : cleanUrl(entry[endpoints[0]]).origin;
  for (const field of ['env', 'headers']) {
    if (!Object.hasOwn(entry, field)) continue;
    if (!object(entry[field]) || Object.entries(entry[field]).some(([key, value]) =>
      SENSITIVE.test(key) || typeof value !== 'string' || (value !== '' && !PLACEHOLDER.test(value)))) {
      throw new Error('环境变量和请求头仅允许空值或变量占位符。');
    }
  }
  if (Object.hasOwn(entry, 'args')) cleanArguments(entry.args);
  if (['cwd', 'type', 'transport'].some(key => Object.hasOwn(entry, key) && (typeof entry[key] !== 'string' || SENSITIVE.test(entry[key]))) ||
      (Object.hasOwn(entry, 'disabled') && typeof entry.disabled !== 'boolean') ||
      (Object.hasOwn(entry, 'timeout') && (!Number.isFinite(entry.timeout) || entry.timeout <= 0))) {
    throw new Error('MCP 选项格式无效。');
  }
  return transport;
}

function localStat(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error('Lab MCP 配置路径包含链接，无法访问。');
  return stat;
}

function localMcpConfig(profile) {
  const gemini = path.join(profile, 'gemini');
  const directory = path.join(gemini, 'config');
  // Check parents before looking at children so a linked directory is never traversed.
  for (const parent of [profile, gemini, directory]) localStat(parent);
  const file = path.join(directory, 'mcp_config.json');
  return { directory, file, stat: localStat(file) };
}

function ensureMcpConfigDir(profile) {
  const { directory } = localMcpConfig(profile);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

function readExisting({ file, stat }) {
  if (!stat) return parseMcpConfig('');
  if (!stat.isFile() || stat.size > LIMIT) throw new Error('Lab MCP 配置不是受支持的本地 JSON 文件。');
  return parseMcpConfigBuffer(fs.readFileSync(file), 'Lab MCP 配置');
}

function inspectMcpJson(text, profile) {
  const entries = Object.entries(parseDocument(text).mcpServers);
  if (!entries.length) throw new Error('这份配置没有 MCP 服务。');
  const existing = readExisting(localMcpConfig(profile)).document.mcpServers ?? {};
  const servers = entries.map(([name, entry]) => {
    if (!safeName(name)) return { blockedReason: '服务名称不适合导入。' };
    const existsInLab = Object.hasOwn(existing, name);
    try {
      return { name, transport: validateCleanMcpServer(entry), existsInLab, defaultSelected: !existsInLab };
    } catch (error) {
      return { name, existsInLab, blockedReason: error.message };
    }
  });
  return { servers, contentId: contentId(text) };
}

function importMcpJson(text, previewId, selected, profile) {
  const servers = parseDocument(text).mcpServers;
  if (previewId !== contentId(text)) throw new Error('MCP 配置已更改，请重新预览。');
  if (!Array.isArray(selected) || !selected.length || selected.some(name => typeof name !== 'string' || !safeName(name))) {
    throw new Error('请选择要导入的 MCP 服务。');
  }
  const config = localMcpConfig(profile);
  const existing = readExisting(config);
  const existingServers = existing.document.mcpServers ?? {};
  const additions = Object.create(null);
  const imported = [...new Set(selected)];
  for (const name of imported) {
    if (!Object.hasOwn(servers, name)) throw new Error('所选 MCP 服务不在这份配置里。');
    if (Object.hasOwn(existingServers, name)) throw new Error('Lab 已有同名 MCP 服务，不会覆盖。');
    validateCleanMcpServer(servers[name]);
    additions[name] = servers[name];
  }
  const output = mergeMcpServers(existing, additions);
  if (Buffer.byteLength(output, 'utf8') > LIMIT) throw new Error('合并后的 MCP 配置超过 1 MB。');
  const { directory, file } = config;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, output, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return { imported };
}

module.exports = { inspectMcpJson, importMcpJson, ensureMcpConfigDir };
