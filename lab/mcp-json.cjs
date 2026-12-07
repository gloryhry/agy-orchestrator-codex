'use strict';

// Parses native Antigravity mcp_config.json files.
// Native language_server (mcp.standardizeJSON + extractSpecsFromBytes) strips a UTF-8 BOM,
// accepts JWCC/JSONC comments and trailing commas via hujson.Standardize, treats empty or
// comment-only files as zero servers (fs.MaybeMakeFile creates 0-byte files by default),
// and accepts JSON objects without mcpServers or with mcpServers: null.

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isSpace = ch => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function stripJsoncComments(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      out += ' '.repeat(i - start);
      if (i < text.length) out += text[i];
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) throw new SyntaxError('Unterminated block comment');
      out += text.slice(i, close + 2).replace(/[^\r\n]/g, ' ');
      i = close + 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function stripTrailingCommas(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  let prev = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        prev = '"';
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',' && prev !== '' && prev !== '{' && prev !== '[' && prev !== ',' && prev !== ':') {
      let next = i + 1;
      while (next < text.length && isSpace(text[next])) next += 1;
      if (text[next] === '}' || text[next] === ']') {
        out += ' ';
        continue;
      }
    }
    out += ch;
    if (!isSpace(ch)) prev = ch;
  }
  return out;
}

function standardizeMcpJson(text) {
  // Keep offsets in the original text so imports can preserve comments and formatting.
  const source = text.charCodeAt(0) === 0xfeff ? ' ' + text.slice(1) : text;
  return stripTrailingCommas(stripJsoncComments(source));
}

function parseMcpConfig(text, label = 'MCP 配置') {
  let standardized;
  try {
    standardized = standardizeMcpJson(text);
  } catch {
    throw new Error(`${label}不是有效的 JSON 文件。`);
  }
  if (/^\p{White_Space}*$/u.test(standardized)) {
    return { empty: true, document: { mcpServers: {} }, serverCount: 0, text, standardized };
  }
  let document;
  try {
    document = JSON.parse(standardized);
  } catch {
    throw new Error(`${label}不是有效的 JSON 文件。`);
  }
  if (!isObject(document)) {
    throw new Error(`${label}不是有效的 JSON 文件。`);
  }
  const servers = document.mcpServers;
  if (servers !== undefined && servers !== null && !isObject(servers)) {
    throw new Error(`${label}的 mcpServers 不是有效的对象。`);
  }
  return {
    empty: false,
    document,
    serverCount: isObject(servers) ? Object.keys(servers).length : 0,
    text,
    standardized,
  };
}

function parseMcpConfigBuffer(rawBuffer, label = 'MCP 配置') {
  const buffer = rawBuffer[0] === 0xef && rawBuffer[1] === 0xbb && rawBuffer[2] === 0xbf
    ? rawBuffer.subarray(3)
    : rawBuffer;
  let text;
  try {
    text = utf8Decoder.decode(rawBuffer);
  } catch {
    throw new Error(`${label}不是有效的 JSON 文件。`);
  }
  return { buffer, ...parseMcpConfig(text, label) };
}

function rootServerMapOffset(standardized) {
  let offset;
  let depth = 0;
  const tokens = standardized.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}\[\]]/g);
  for (const { 0: token, index } of tokens) {
    if (token === '{' || token === '[') depth += 1;
    if (token === '}' || token === ']') depth -= 1;
    if (depth === 1 && token[0] === '"' && JSON.parse(token) === 'mcpServers') {
      const end = index + token.length;
      const separator = /^\s*:\s*/.exec(standardized.slice(end));
      if (separator) offset = end + separator[0].length;
    }
  }
  return offset;
}

function mergeMcpServers({ text, standardized, empty, document }, additions) {
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const format = (value, indent = '') => JSON.stringify(value, null, 2).replace(/\n/g, newline + indent);
  if (empty) {
    // Native empty files can contain whitespace that JSON only accepts inside comments.
    const prefix = text.replace(/\p{White_Space}/gu, (ch, offset) =>
      !isSpace(ch) && standardized[offset] === ch ? ' ' : ch);
    return prefix + (prefix && !prefix.endsWith('\n') ? newline : '') + format({ mcpServers: additions }) + newline;
  }

  const insert = (offset, value, indent, hasMembers) => {
    const after = text.slice(offset + 1);
    const properties = format(value, indent).split(newline).slice(1, -1).join(newline);
    const separator = hasMembers ? ',' : '';
    const ending = /^\r?\n/.test(after) ? '' : newline + indent;
    return text.slice(0, offset + 1) + newline + properties + separator + ending + after;
  };
  if (!Object.hasOwn(document, 'mcpServers')) {
    return insert(standardized.indexOf('{'), { mcpServers: additions }, '', Object.keys(document).length > 0);
  }
  const offset = rootServerMapOffset(standardized);
  if (document.mcpServers === null) {
    return text.slice(0, offset) + format(additions, '  ') + text.slice(offset + 4);
  }
  return insert(offset, additions, '  ', Object.keys(document.mcpServers).length > 0);
}

module.exports = { isObject, parseMcpConfig, parseMcpConfigBuffer, mergeMcpServers };
