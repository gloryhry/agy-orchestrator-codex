'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

function release(directory, owner) {
  try {
    fs.unlinkSync(path.join(directory, owner));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  try {
    fs.rmdirSync(directory);
  } catch (error) {
    // On POSIX the next owner can already have renamed its nonempty directory into place.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

function cliProcessIsRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function removeAbandonedOwner(directory) {
  let entries;
  try {
    entries = fs.readdirSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!entries.length) {
    // Covers an interruption between unlink and rmdir, including on Windows.
    try { fs.rmdirSync(directory); } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
    }
    return;
  }
  const [owner] = entries;
  const pid = Number(owner.split('-')[0]);
  if (!cliProcessIsRunning(pid)) release(directory, owner);
}

// Publish a nonempty directory atomically. A contender can reclaim a dead owner's
// uniquely named marker without deleting a live successor's lock.
function tryAcquire(directory, owner) {
  if (fs.existsSync(directory)) {
    removeAbandonedOwner(directory);
    if (fs.existsSync(directory)) return false;
  }
  const pending = directory + '.' + owner;
  fs.mkdirSync(pending, { mode: 0o700 });
  try {
    fs.writeFileSync(path.join(pending, owner), '', { mode: 0o600 });
    try {
      fs.renameSync(pending, directory);
    } catch (error) {
      const occupied = ['EEXIST', 'ENOTEMPTY'].includes(error.code) ||
        (['EACCES', 'EPERM'].includes(error.code) && fs.existsSync(directory));
      if (!occupied) throw error;
      return false;
    }
    return true;
  } finally {
    if (fs.existsSync(pending)) fs.rmSync(pending, { recursive: true });
  }
}

async function withCliLock(resource, callback, signal) {
  signal?.throwIfAborted();
  const directory = resource + '.lock';
  const owner = process.pid + '-' + randomUUID();
  fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
  while (!tryAcquire(directory, owner)) {
    await delay(40, undefined, { signal });
    signal?.throwIfAborted();
  }
  try {
    return await callback();
  } finally {
    release(directory, owner);
  }
}

module.exports = { withCliLock, cliProcessIsRunning };
