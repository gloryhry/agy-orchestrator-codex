'use strict';

const path = require('node:path');

const SESSION_LINES = /^App Data Directory: ([^\r\n]+)\r?\nConversation ID: ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\r?\nArtifact Directory Path: ([^\r\n]+)\r?$/gim;

function samePath(first, second) {
  const left = path.normalize(first);
  const right = path.normalize(second);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function geminiConversationId(systemInstruction, appDataDir) {
  if (!appDataDir || !Array.isArray(systemInstruction?.parts)) return;
  const matches = new Set();
  for (const part of systemInstruction.parts) {
    if (typeof part?.text !== 'string') continue;
    for (const [, directory, id, artifacts] of part.text.matchAll(SESSION_LINES)) {
      if (samePath(directory, appDataDir) && samePath(artifacts, path.join(appDataDir, 'brain', id))) {
        matches.add(id);
      }
    }
  }
  if (matches.size === 1) return matches.values().next().value;
}

module.exports = { geminiConversationId };
