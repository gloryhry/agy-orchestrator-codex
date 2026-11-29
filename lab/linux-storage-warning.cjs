'use strict';
const fs = require('node:fs');
const path = require('node:path');

function storageWarning(available, directory) {
  if (!available) return 'unavailable';
  let files;
  try { files = fs.readdirSync(directory); } catch { return; }
  const weak = value => typeof value === 'string' && Buffer.from(value, 'base64').subarray(0, 3).equals(Buffer.from('v10'));
  for (const name of files) {
    const models = name === 'model-connections.json';
    if (!models && name !== 'google-accounts.json' && !/^chatgpt-siwc(?:-[a-f0-9-]+)?\.json$/.test(name)) continue;
    let data;
    try { data = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); } catch { continue; }
    if (models ? Array.isArray(data) && data.some(row => weak(row?.key)) : weak(data?.encrypted)) return 'legacy';
  }
}

module.exports = { storageWarning };
