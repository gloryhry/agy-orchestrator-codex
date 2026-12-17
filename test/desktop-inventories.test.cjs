'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Inventory } = require('../lab/cloud-inventory.cjs');
const {
  desktopInventory,
  desktopRunsDirectory,
  listDesktopInventories,
  latestDesktopInventory,
} = require('../lab/desktop-inventories.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-desktop-inv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('preserves separate run directories across restarts, keeps legacy root files, and skips empty runs', t => {
  const userData = tempDir(t);
  // Seed legacy root-level inventory files from prior desktop versions.
  const legacySummary = path.join(userData, 'cloud-request-inventory.json');
  const legacyCalls = path.join(userData, 'external-calls.jsonl');
  fs.writeFileSync(legacySummary, JSON.stringify({ updatedAt: '2026-01-01T00:00:00.000Z', requests: [] }) + '\n');
  fs.writeFileSync(legacyCalls, '{"legacy":true}\n');

  // Run 1 records traffic and closes cleanly.
  const run1 = desktopInventory(userData);
  const inv1 = new Inventory(run1.file);
  inv1.record({ method: 'POST', url: '/agy-lab-external/v1internal:streamGenerateContent', model: 'm1', status: 200 });
  inv1.close();
  run1.close();

  const file1 = run1.currentPath();
  assert.ok(file1 && fs.existsSync(file1));
  assert.ok(fs.existsSync(path.join(path.dirname(file1), '.completed')));
  // Legacy files must remain untouched.
  assert.equal(fs.readFileSync(legacyCalls, 'utf8'), '{"legacy":true}\n');

  // Run 2 starts and exits with no traffic: must create no empty run directory,
  // and latestDesktopInventory still resolves to Run 1.
  const run2 = desktopInventory(userData);
  assert.equal(run2.currentPath(), undefined);
  const tiedTime = new Date('2026-01-02T00:00:00.000Z');
  fs.utimesSync(legacySummary, tiedTime, tiedTime);
  fs.utimesSync(file1, tiedTime, tiedTime);
  assert.equal(latestDesktopInventory(userData, run2.currentPath()), file1);
  const newerLegacy = new Date(tiedTime.getTime() + 1000);
  fs.utimesSync(legacySummary, newerLegacy, newerLegacy);
  assert.equal(latestDesktopInventory(userData, run2.currentPath()), legacySummary);
  fs.utimesSync(legacySummary, tiedTime, tiedTime);
  run2.close();
  assert.equal(fs.readdirSync(desktopRunsDirectory(userData)).length, 1);

  // Run 3 records traffic in its own directory without overwriting Run 1.
  const run3 = desktopInventory(userData);
  const inv3 = new Inventory(run3.file);
  inv3.record({ method: 'POST', url: '/agy-lab-external/v1internal:streamGenerateContent', model: 'm2', status: 200 });
  inv3.close();
  run3.close();

  const file3 = run3.currentPath();
  assert.notEqual(file3, file1);
  assert.ok(fs.existsSync(file1));
  assert.ok(fs.existsSync(file3));
  const listed = listDesktopInventories(userData);
  assert.equal(listed.length, 3);
  assert.ok(listed.some(run => run.id === 'legacy'));
});

test('prunes old completed runs beyond retention limit while never deleting the active run', t => {
  const userData = tempDir(t);
  const created = [];
  for (let index = 0; index < 4; index += 1) {
    const run = desktopInventory(userData, { retain: 2 });
    const inv = new Inventory(run.file);
    inv.record({ method: 'POST', url: '/agy-lab-external/x', model: `m${index}`, status: 200 });
    inv.close();
    run.close();
    const folder = path.dirname(run.currentPath());
    const stamp = new Date(Date.now() - (10 - index) * 1000);
    fs.utimesSync(path.join(folder, '.completed'), stamp, stamp);
    fs.utimesSync(run.currentPath(), stamp, stamp);
    created.push(folder);
  }

  // Start an active run (not yet completed): pruning must preserve the active run plus retained completed runs.
  const active = desktopInventory(userData, { retain: 2 });
  const invActive = new Inventory(active.file);
  invActive.record({ method: 'POST', url: '/agy-lab-external/x', model: 'active', status: 200 });
  invActive.flush();
  const activeFolder = path.dirname(active.currentPath());

  const remaining = fs.readdirSync(desktopRunsDirectory(userData)).map(name => path.join(desktopRunsDirectory(userData), name));
  assert.ok(remaining.includes(activeFolder));
  assert.equal(remaining.length, 3);
  assert.ok(remaining.includes(created[2]));
  assert.ok(remaining.includes(created[3]));

  invActive.close();
  active.close();
  assert.equal(fs.readdirSync(desktopRunsDirectory(userData)).length, 2);
});

test('handles close write errors gracefully without throwing', t => {
  const userData = tempDir(t);
  const run = desktopInventory(userData);
  const inv = new Inventory(run.file);
  inv.record({ method: 'POST', url: '/agy-lab-external/x', model: 'm', status: 200 });
  inv.close();
  // Remove folder before close() to simulate I/O error on .completed marker write.
  fs.rmSync(path.dirname(run.currentPath()), { recursive: true, force: true });
  assert.doesNotThrow(() => run.close());
});
