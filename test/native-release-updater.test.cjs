'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createDesktopUpdater } = require('../lab/updater-desktop.cjs');

const RELEASES_URL = 'https://github.com/gloryhry/agy-orchestrator-codex/releases/latest';

for (const platform of ['linux', 'win32', 'darwin']) {
  test(`native ${platform} packages keep all update entry points on the fork release page`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-updater-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const resources = platform === 'darwin' ? path.join(dir, 'Contents', 'Resources') : path.join(dir, 'resources');
    const appPath = path.join(resources, 'app.asar');
    const labDir = path.join(appPath, 'dist', 'lab');
    fs.mkdirSync(labDir, { recursive: true });
    const markerDirectory = platform === 'darwin' ? resources : dir;
    fs.writeFileSync(path.join(markerDirectory, '.agy-lab-release.json'), JSON.stringify({ version: '1.0.3', edition: 'enhanced' }));
    const opened = [];
    const updater = createDesktopUpdater({
      labDir,
      platform,
      getAppPath: () => appPath,
      getUserData: () => path.join(dir, 'user-data'),
      quitApp: () => assert.fail('native updates must use the platform installer'),
      fetchImpl: () => assert.fail('native packages must not fetch upstream source releases'),
      sourceFinder: () => assert.fail('native packages must not rebuild from an official installation'),
      targetDetector: () => assert.fail('native packages must not prepare a source swap'),
      openExternal: async url => { opened.push(url); },
      dialogs: { showCheckError: error => assert.fail(error) },
    });
    t.after(() => updater.dispose());
    updater.initAutoUpdater(false, {
      getSetting: () => assert.fail('native packages must not schedule source checks'),
      onSettingChanged: () => assert.fail('native packages must not register source update settings'),
    });
    const status = await updater.checkForUpdates();
    assert.equal(status.status, 'native-release');
    assert.equal(status.releaseUrl, RELEASES_URL);
    assert.deepEqual(opened, []);
    await updater.checkForUpdates(true);
    await updater.applyUpdate();
    await updater.quitAndInstall();
    updater.handleMenuClick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(updater.applyHostUpdate(), true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(opened, Array(5).fill(RELEASES_URL));
    assert.deepEqual(updater.getHostUpdateStatus(), {
      currentVersion: '1.0.3', latestVersion: '1.0.3', updateAvailable: false,
    });
  });
}

test('an unreadable native release marker still prevents upstream source replacement', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-updater-invalid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, '.agy-lab-release.json'), '{invalid');
  const updater = createDesktopUpdater({
    getAppPath: () => path.join(dir, 'resources', 'app.asar'),
    fetchImpl: () => assert.fail('a damaged native marker must not enable upstream updates'),
    openExternal: async () => {},
  });
  t.after(() => updater.dispose());
  assert.equal((await updater.checkForUpdates()).status, 'native-release');
});
