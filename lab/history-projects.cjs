'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { removeEntryNoFollow } = require('./safe-remove.cjs');

function projectFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => entry.name).sort();
}

function readProject(directory, file) {
  const location = path.join(directory, file);
  const contents = fs.readFileSync(location, 'utf8');
  let project;
  try {
    project = JSON.parse(contents);
  } catch {
    throw new Error(`项目文件不是有效的 JSON：${location}`);
  }
  if (project?.id !== file.slice(0, -5) || (project.name != null && typeof project.name !== 'string')) {
    throw new Error(`项目文件与原生项目格式不符：${location}`);
  }
  return { file, project, contents };
}

function nameKey(name) {
  return (name ?? '').trim().toLowerCase();
}

// The native store reads and updates <id>.json. Keep IDs (and thus conversation ownership)
// intact. Give a colliding display name the same numeric suffix the native importer uses.
function mergeProjects(local, shared, added) {
  const missing = projectFiles(local).filter(file => !fs.existsSync(path.join(shared, file)));
  if (!missing.length) return;
  const incoming = missing.map(file => readProject(local, file));
  const used = new Set(projectFiles(shared).map(file => nameKey(readProject(shared, file).project.name)));
  const reserved = new Set([...used, ...incoming.map(({ project }) => nameKey(project.name))]);
  const staging = fs.mkdtempSync(path.join(shared, '.agy-projects-'));
  try {
    for (const { file, project, contents } of incoming) {
      const target = path.join(shared, file);
      let output = contents;
      const key = nameKey(project.name);
      if (key && used.has(key)) {
        const base = project.name.trim();
        let suffix = 2;
        while (reserved.has(nameKey(`${base} ${suffix}`))) suffix++;
        project.name = `${base} ${suffix}`;
        reserved.add(nameKey(project.name));
        output = JSON.stringify(project, null, 2) + '\n';
      }
      used.add(nameKey(project.name));
      const pending = path.join(staging, file);
      fs.writeFileSync(pending, output, { mode: 0o600 });
      // Both apps may monitor this directory. Publish only complete native records.
      if (!fs.existsSync(target)) {
        fs.renameSync(pending, target);
        added.push(target);
      }
    }
  } finally {
    removeEntryNoFollow(staging);
  }
}

module.exports = { mergeProjects };
