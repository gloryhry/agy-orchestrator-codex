'use strict';

// Synchronous verification of clone-isolated credential slot files.
// Pure Node module: no Electron or CLI imports.
const fs = require('node:fs');
const path = require('node:path');
const { credentialOf } = require('./google-credential-slot.cjs');

function readCloneSlotSync(credHomeDir) {
  const credDir = path.join(credHomeDir, '.agy-lab');
  const unifiedFlag = path.join(credDir, 'agy-lab-001-unified-session');
  const unifiedFile = path.join(credDir, 'jetski-standalone-oauth-token-unified');
  const regularFile = path.join(credDir, 'jetski-standalone-oauth-token');
  const file = fs.existsSync(unifiedFlag) ? unifiedFile : regularFile;
  let raw;
  try { raw = fs.readFileSync(file, 'utf8').trim(); } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!raw) return undefined;
  return 'go-keyring-base64:' + Buffer.from(raw, 'utf8').toString('base64');
}

function verifyCloneSlot({ credHomeDir, slot, assignedEmail }) {
  const rawValue = readCloneSlotSync(credHomeDir);
  if (!rawValue) throw new Error('分身凭据槽为空，已阻止启动以防串号。');
  const login = credentialOf(slot, rawValue);
  if (login.email.toLowerCase() !== String(assignedEmail || '').toLowerCase()) {
    throw new Error(`分身凭据槽账号（${login.email}）与分配账号（${assignedEmail}）不一致，已阻止启动。`);
  }
  return { ...login, value: rawValue };
}

module.exports = { readCloneSlotSync, verifyCloneSlot };
