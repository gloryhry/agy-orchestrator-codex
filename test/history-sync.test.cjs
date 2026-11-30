'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HISTORY, readMode, writeMode, applyHistoryMode, originalRunning } = require('../lab/history-sync.cjs');

const quiet = { info() {}, error(message) { throw new Error(message); } };

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-history-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const originalGemini = path.join(root, 'original-gemini');
  const labGemini = path.join(root, 'lab-gemini');
  const original = path.join(originalGemini, 'antigravity');
  const lab = path.join(labGemini, 'agy-lab');
  const originalProjects = path.join(originalGemini, 'config', 'projects');
  const labProjects = path.join(labGemini, 'config', 'projects');
  fs.mkdirSync(path.join(original, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(original, 'conversations', 'o.db'), 'original');
  fs.mkdirSync(path.join(lab, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(lab, 'conversations', 'l.db'), 'lab');
  fs.writeFileSync(path.join(lab, 'conversation_summaries.db'), 'lab index');
  return { root, original, lab, originalProjects, labProjects };
}

function writeProject(directory, project) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${project.id}.json`), JSON.stringify(project));
}

function readProject(directory, id) {
  return JSON.parse(fs.readFileSync(path.join(directory, `${id}.json`), 'utf8'));
}

function replaceProject(directory, project) {
  const file = path.join(directory, `${project.id}.json`);
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(project));
  fs.renameSync(temporary, file);
}

test('defaults to separate history and rejects unknown modes', context => {
  const { root } = fixture(context);
  assert.equal(readMode(root), 'separate');
  assert.equal(writeMode(root, 'shared'), 'shared');
  assert.equal(readMode(root), 'shared');
  assert.throws(() => writeMode(root, 'merged'), /模式无效/);
});

test('shares the history directories, keeps the Lab history aside and restores it', context => {
  const { original, lab } = fixture(context);
  applyHistoryMode(lab, original, 'shared', { log: quiet });
  applyHistoryMode(lab, original, 'shared', { log: quiet });

  assert.deepEqual(fs.readdirSync(path.join(lab, 'conversations')), ['o.db']);
  assert.deepEqual(fs.readdirSync(path.join(lab, 'conversations.lab-local')), ['l.db']);
  // The original side gets empty directories, never the Lab's history.
  assert.deepEqual(fs.readdirSync(path.join(original, 'brain')), []);
  assert.ok(fs.lstatSync(path.join(lab, 'presence')).isSymbolicLink());
  // The summary database stays the Lab's own.
  assert.equal(fs.readFileSync(path.join(lab, 'conversation_summaries.db'), 'utf8'), 'lab index');
  assert.equal(fs.existsSync(path.join(original, 'conversation_summaries.db')), false);

  fs.writeFileSync(path.join(lab, 'conversations', 'new.db'), 'made in Lab');
  assert.ok(fs.existsSync(path.join(original, 'conversations', 'new.db')));

  applyHistoryMode(lab, original, 'separate', { log: quiet });
  assert.deepEqual(fs.readdirSync(path.join(lab, 'conversations')), ['l.db']);
  assert.equal(fs.existsSync(path.join(lab, 'conversations.lab-local')), false);
  assert.equal(fs.existsSync(path.join(lab, 'brain')), false);
  assert.deepEqual(fs.readdirSync(path.join(original, 'conversations')).sort(), ['new.db', 'o.db']);
});

function populateHistories(lab, original) {
  for (const rel of HISTORY) {
    for (const [directory, text] of [[lab, 'lab'], [original, 'original']]) {
      fs.mkdirSync(path.join(directory, rel), { recursive: true });
      fs.writeFileSync(path.join(directory, rel, 'fixture'), `${text}-${rel}`);
    }
  }
}

test('upgrades shared history to share complete projects and restores the Lab projects on separation', context => {
  const { lab, original, labProjects, originalProjects } = fixture(context);
  populateHistories(lab, original);
  for (const rel of HISTORY) {
    fs.renameSync(path.join(lab, rel), path.join(lab, `${rel}.lab-local`));
    fs.symlinkSync(path.join(original, rel), path.join(lab, rel), 'dir');
  }

  const originalProject = {
    id: 'original-project',
    name: 'Shared name',
    projectResources: { resources: [{ folderUri: 'file:///tmp/original-project' }] },
    settings: { shellSetupScript: 'export ORIGINAL=1', fileAccessPolicy: 'AGENT_SETTING_POLICY_ASK' },
  };
  const labProject = {
    id: 'lab-project',
    name: 'Shared name',
    projectResources: { resources: [{ folderUri: 'file:///tmp/lab-project' }] },
    settings: { shellSetupScript: 'export LAB=1', internetPolicy: 'AGENT_SETTING_POLICY_DENY' },
  };
  const originalDuplicate = { id: 'same-id', name: 'Original copy', settings: { shellSetupScript: 'original' } };
  const labDuplicate = { id: 'same-id', name: 'Lab copy', settings: { shellSetupScript: 'lab' } };
  writeProject(originalProjects, originalProject);
  writeProject(originalProjects, originalDuplicate);
  writeProject(labProjects, labProject);
  writeProject(labProjects, labDuplicate);

  applyHistoryMode(lab, original, 'shared', { log: quiet });
  applyHistoryMode(lab, original, 'shared', { log: quiet });

  assert.deepEqual(fs.readdirSync(originalProjects).sort(), ['lab-project.json', 'original-project.json', 'same-id.json']);
  assert.deepEqual(readProject(labProjects, 'original-project'), originalProject);
  assert.deepEqual(readProject(labProjects, 'same-id'), originalDuplicate);
  const mergedLabProject = readProject(originalProjects, 'lab-project');
  assert.notEqual(mergedLabProject.name.toLowerCase(), originalProject.name.toLowerCase());
  assert.deepEqual({ ...mergedLabProject, name: labProject.name }, labProject);
  for (const rel of HISTORY) assert.ok(fs.lstatSync(path.join(lab, rel)).isSymbolicLink());

  const changedInLab = {
    ...mergedLabProject,
    name: 'Changed in Lab',
    settings: { ...mergedLabProject.settings, shellSetupScript: 'export LAB=2' },
  };
  replaceProject(labProjects, changedInLab);
  assert.deepEqual(readProject(originalProjects, changedInLab.id), changedInLab);
  const changedInOriginal = {
    ...originalProject,
    name: 'Changed in original',
    settings: { ...originalProject.settings, shellSetupScript: 'export ORIGINAL=2' },
  };
  replaceProject(originalProjects, changedInOriginal);
  assert.deepEqual(readProject(labProjects, changedInOriginal.id), changedInOriginal);
  const createdInLab = { id: 'new-lab', name: 'New in Lab' };
  const createdInOriginal = { id: 'new-original', name: 'New in original' };
  writeProject(labProjects, createdInLab);
  writeProject(originalProjects, createdInOriginal);
  assert.deepEqual(readProject(originalProjects, createdInLab.id), createdInLab);
  assert.deepEqual(readProject(labProjects, createdInOriginal.id), createdInOriginal);

  applyHistoryMode(lab, original, 'separate', { log: quiet });
  assert.deepEqual(fs.readdirSync(labProjects).sort(), ['lab-project.json', 'same-id.json']);
  assert.deepEqual(readProject(labProjects, 'lab-project'), labProject);
  assert.deepEqual(readProject(labProjects, 'same-id'), labDuplicate);
  assert.deepEqual(readProject(originalProjects, changedInLab.id), changedInLab);
  assert.deepEqual(readProject(originalProjects, changedInOriginal.id), changedInOriginal);
  assert.deepEqual(readProject(originalProjects, createdInLab.id), createdInLab);
  assert.deepEqual(readProject(originalProjects, createdInOriginal.id), createdInOriginal);
});

test('rolls back a partially merged project library when its link cannot be installed', context => {
  const { lab, original, labProjects, originalProjects } = fixture(context);
  populateHistories(lab, original);
  const originalProject = { id: 'original-project', name: 'Original' };
  const labProject = { id: 'lab-project', name: 'Lab' };
  writeProject(originalProjects, originalProject);
  writeProject(labProjects, labProject);

  const rename = fs.renameSync;
  const mock = context.mock.method(fs, 'renameSync', (from, to) => {
    if (String(from).endsWith('projects.link') && to === labProjects) throw new Error('fixture project link denied');
    return rename(from, to);
  });
  assert.throws(() => applyHistoryMode(lab, original, 'shared', { log: quiet }), /fixture project link denied/);
  mock.mock.restore();

  assert.deepEqual(fs.readdirSync(originalProjects), ['original-project.json']);
  assert.deepEqual(readProject(originalProjects, originalProject.id), originalProject);
  assert.deepEqual(fs.readdirSync(labProjects), ['lab-project.json']);
  assert.deepEqual(readProject(labProjects, labProject.id), labProject);
  assert.equal(fs.existsSync(`${labProjects}.lab-local`), false);
  for (const rel of HISTORY) {
    assert.equal(fs.lstatSync(path.join(lab, rel)).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(lab, rel, 'fixture'), 'utf8'), `lab-${rel}`);
  }
});

test('rolls back every directory when sharing fails partway through', context => {
  const { lab, original } = fixture(context);
  populateHistories(lab, original);
  const rename = fs.renameSync;
  const destination = path.join(lab, 'presence');
  const mock = context.mock.method(fs, 'renameSync', (from, to) => {
    if (String(from).endsWith('presence.link') && to === destination) throw new Error('fixture access denied');
    return rename(from, to);
  });
  assert.throws(() => applyHistoryMode(lab, original, 'shared', { log: quiet }), /fixture access denied/);
  mock.mock.restore();
  for (const rel of HISTORY) {
    const target = path.join(lab, rel);
    assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(target, 'fixture'), 'utf8'), `lab-${rel}`);
    assert.equal(fs.existsSync(`${target}.lab-local`), false);
  }
  assert.equal(fs.readdirSync(lab).some(name => name.startsWith('.agy-history-')), false);
});

test('rolls back every directory when separating fails partway through', context => {
  const { lab, original } = fixture(context);
  populateHistories(lab, original);
  applyHistoryMode(lab, original, 'shared', { log: quiet });
  const rename = fs.renameSync;
  const backup = path.join(lab, 'presence.lab-local');
  const destination = path.join(lab, 'presence');
  const mock = context.mock.method(fs, 'renameSync', (from, to) => {
    if (from === backup && to === destination) throw new Error('fixture access denied');
    return rename(from, to);
  });
  assert.throws(() => applyHistoryMode(lab, original, 'separate', { log: quiet }), /fixture access denied/);
  mock.mock.restore();
  for (const rel of HISTORY) {
    const target = path.join(lab, rel);
    assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(target, 'fixture'), 'utf8'), `original-${rel}`);
    assert.equal(fs.readFileSync(path.join(`${target}.lab-local`, 'fixture'), 'utf8'), `lab-${rel}`);
  }
  assert.equal(fs.readdirSync(lab).some(name => name.startsWith('.agy-history-')), false);
});

test('preserves the backup and reports its location when rollback also fails', context => {
  const { lab, original } = fixture(context);
  populateHistories(lab, original);
  const rename = fs.renameSync;
  const backup = path.join(lab, 'conversations.lab-local');
  const target = path.join(lab, 'conversations');
  const mock = context.mock.method(fs, 'renameSync', (from, to) => {
    if ((String(from).endsWith('presence.link') && to === path.join(lab, 'presence')) ||
        (from === backup && to === target)) throw new Error('fixture access denied');
    return rename(from, to);
  });
  assert.throws(() => applyHistoryMode(lab, original, 'shared', { log: quiet }), /回滚未完成.*中间文件保留在/);
  mock.mock.restore();
  assert.equal(fs.readFileSync(path.join(backup, 'fixture'), 'utf8'), 'lab-conversations');
  assert.equal(fs.readdirSync(lab).some(name => name.startsWith('.agy-history-')), true);
});

test('refuses to overwrite an existing Lab history backup', context => {
  const { lab, original } = fixture(context);
  const backup = path.join(lab, 'conversations.lab-local');
  fs.mkdirSync(backup);
  fs.writeFileSync(path.join(backup, 'existing'), 'previous history');
  assert.throws(() => applyHistoryMode(lab, original, 'shared', { log: quiet }), /已存在/);
  assert.equal(fs.readFileSync(path.join(lab, 'conversations', 'l.db'), 'utf8'), 'lab');
  assert.equal(fs.readFileSync(path.join(backup, 'existing'), 'utf8'), 'previous history');
});

test('restores a backup left after an interrupted switch to separate history', context => {
  const { lab, original } = fixture(context);
  populateHistories(lab, original);
  applyHistoryMode(lab, original, 'shared', { log: quiet });
  const interrupted = path.join(lab, 'presence.interrupted-link');
  fs.renameSync(path.join(lab, 'presence'), interrupted);
  applyHistoryMode(lab, original, 'separate', { log: quiet });
  for (const rel of HISTORY) {
    const target = path.join(lab, rel);
    assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(target, 'fixture'), 'utf8'), `lab-${rel}`);
    assert.equal(fs.existsSync(`${target}.lab-local`), false);
  }
});

test('detects the original app by its own executable only', () => {
  const run = (status, stdout = '') => () => ({ status, stdout });
  assert.equal(originalRunning('darwin', run(0)), true);
  assert.equal(originalRunning('linux', run(1)), false);
  assert.equal(originalRunning('win32', run(0, '"Antigravity.exe","1234","Console"')), true);
  assert.equal(originalRunning('win32', run(0, 'INFO: No tasks are running')), false);
  assert.equal(originalRunning('darwin', () => ({ error: new Error('missing') })), false);
});
