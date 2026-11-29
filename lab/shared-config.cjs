'use strict';

// Global rules and Skills carry no account state, so the Lab links them to the original app's
// copies: edits on either side show up in both. Everything else in the gemini directory
// (conversations, plugins, config.json, MCP config) stays Lab-only. When the original app has no
// copy yet, the Lab seeds it (moving its own copy there, or creating an empty Skills directory),
// otherwise the two sides would stay apart until the original app happened to create one.
const fs = require('node:fs');
const path = require('node:path');

const SHARED = [
  { rel: 'GEMINI.md', dir: false },
  { rel: 'skills', dir: true },
  { rel: path.join('config', 'skills'), dir: true },
];

function sameLink(target, source) {
  try {
    return path.resolve(path.dirname(target), fs.readlinkSync(target)) === path.resolve(source);
  } catch {
    return false;
  }
}

function freeName(base) {
  let name = base;
  for (let i = 2; fs.existsSync(name); i++) name = `${base}-${i}`;
  return name;
}

function moveInto(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
    return;
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
  }
  // Across volumes: copy under a temporary name first, so a failed copy never leaves a partial original.
  const staging = freeName(`${to}.agy-lab-copy`);
  try {
    fs.cpSync(from, staging, { recursive: true, verbatimSymlinks: true });
    fs.renameSync(staging, to);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  fs.rmSync(from, { recursive: true });
}

// Returns a note on what was created in the original app's directory, or null when nothing was.
function seedOriginal(target, source, dir) {
  const current = fs.lstatSync(target, { throwIfNoEntry: false });
  if (current && !current.isSymbolicLink()) {
    moveInto(target, source);
    return `moved the Lab copy to ${source}`;
  }
  if (!dir) return null;
  fs.mkdirSync(source, { recursive: true });
  return `created ${source}`;
}

function linkOne(labDir, originalDir, { rel, dir }, platform) {
  const source = path.join(originalDir, rel);
  const target = path.join(labDir, rel);
  const notes = [];
  if (!fs.existsSync(source)) {
    const seeded = seedOriginal(target, source, dir);
    if (!seeded) return notes;
    notes.push(seeded);
  }
  const linked = replaceWithLink(target, source, dir, platform);
  if (linked) notes.push(linked.kept ? `linked; previous Lab copy kept at ${linked.kept}` : 'linked');
  return notes;
}

// Points `target` at `source`, keeping a Lab copy at `target` as `*.lab-local`. Returns null
// when it already points there, otherwise where the previous copy was kept (or null).
function replaceWithLink(target, source, dir, platform) {
  const current = fs.lstatSync(target, { throwIfNoEntry: false });
  if (current?.isSymbolicLink() && sameLink(target, source)) return null;

  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Create the link beside the target first, so a failed link never leaves the Lab without its copy.
  const pending = freeName(`${target}.agy-lab-link`);
  const type = dir ? (platform === 'win32' ? 'junction' : 'dir') : 'file';
  fs.symlinkSync(source, pending, type);
  let kept = null;
  if (current?.isSymbolicLink()) {
    fs.unlinkSync(target);
  } else if (current) {
    kept = freeName(`${target}.lab-local`);
    fs.renameSync(target, kept);
  }
  fs.renameSync(pending, target);
  return { kept };
}

function linkSharedConfig(labDir, originalDir, { platform = process.platform, log = console } = {}) {
  for (const entry of SHARED) {
    try {
      const notes = linkOne(labDir, originalDir, entry, platform);
      if (notes.length) log.info(`[agy-lab] shared ${entry.rel}: ${notes.join('; ')}`);
    } catch (error) {
      log.error(`[agy-lab] could not share ${entry.rel} with the original app: ${error.message}`);
    }
  }
}

module.exports = { linkSharedConfig, replaceWithLink, SHARED };
