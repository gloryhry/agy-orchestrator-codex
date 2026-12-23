'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const core = require('../lab/update-core.cjs');

const version = '2.42.0';
const asset = { sha256: 'a'.repeat(64) };
const full = 'Antigravity-Lab-Installer.zip';
const lite = 'Antigravity-Lab-Installer-Lite.zip';
const google = 'Antigravity-Lab-Installer-Google-Import.zip';
const localSource = { path: '/official', version };
const buildInfo = {
  labVersion: '1.3.14', antigravityVersion: version, platform: 'darwin', arch: 'arm64', ssh: true,
};
const mixed = {
  labVersion: '1.3.16', sshServerVersion: version, sshServerArm64Version: version,
  assets: { [full]: asset, [lite]: asset, [google]: asset, 'core.zip': asset, 'x64.gz': asset },
  components: { core: 'core.zip', linuxServer: { [version]: { x64: { asset: 'x64.gz', format: 'gzip' } } } },
};

test('v1.3.14 skips the transition release and still finds every legacy installer', t => {
  // Pin the released update-core blob, not HEAD. Shallow CI may not have that history.
  const snapshot = spawnSync('git', ['cat-file', 'blob', '6b6c10e5490cec19d3fdd961f591cae3d1a6bd56'], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8',
  });
  if (snapshot.status !== 0) return t.skip('v1.3.14 Git object unavailable');
  const old = { exports: {} };
  new Function('module', 'require', snapshot.stdout)(old, require);
  for (const manifest of [mixed, { ...mixed, components: undefined }]) {
    const release = old.exports.normalizeManifest(manifest);
    for (const [features, expected] of [[{}, full], [{ ssh: false }, lite], [{ googleImport: true }, google]]) {
      const result = old.exports.evaluateDesktopUpdate({ buildInfo: { ...buildInfo, ...features }, localSource, release });
      assert.equal(result.asset.name, expected);
      assert.equal(result.canUpdateLabOnly, true);
    }
  }
});

test('Linux companion must be cached or supplied by the actual download', () => {
  const options = {
    buildInfo: { ...buildInfo, platform: 'linux', arch: 'x64', sshArches: ['x64', 'arm64'] },
    localSource, neededLinuxServerArches: ['arm64'], needsCompanionLinuxServer: true,
  };
  const release = core.normalizeManifest({ ...mixed, sshServerArm64Version: '2.41.0' });
  const blocked = core.evaluateDesktopUpdate({ ...options, release });
  assert.equal(blocked.canUpdateLabOnly, false);
  assert.deepEqual(blocked.missingLinuxServerArches, ['arm64']);
  const cached = core.evaluateDesktopUpdate({ ...options, release, cachedLinuxServerArches: ['arm64'] });
  assert.equal(cached.canUpdateLabOnly, true);
  assert.equal(cached.asset.name, 'core.zip');
  assert.deepEqual(cached.componentPlan.items, []);
  for (const components of [undefined, mixed.components]) {
    const fallback = core.evaluateDesktopUpdate({ ...options, release: core.normalizeManifest({ ...mixed, components }) });
    assert.equal(fallback.asset.name, full);
    assert.equal(fallback.canUpdateLabOnly, true);
  }
});

test('never count x64 from the core plan and ARM64 from an unselected full installer', () => {
  const release = core.normalizeManifest({ ...mixed, sshServerVersion: '2.41.0' });
  const result = core.evaluateDesktopUpdate({
    buildInfo, localSource, release, neededLinuxServerArches: ['x64', 'arm64'],
  });
  assert.equal(result.canUpdateLabOnly, false);
  assert.deepEqual(result.missingLinuxServerArches, ['arm64']);
});

test('legacy official upgrade requires the installed SSH architecture at the new version', () => {
  const next = '2.43.0';
  const options = {
    buildInfo: { ...buildInfo, sshArches: ['arm64'] }, localSource,
    neededLinuxServerArches: ['arm64'], cachedLinuxServerArches: ['arm64'],
  };
  const manifest = {
    ...mixed, components: undefined, supportedAntigravity: { 'darwin-arm64': [version, next] },
    sshServerVersion: next, sshServerArm64Version: version,
  };
  const current = core.evaluateDesktopUpdate({ ...options, release: core.normalizeManifest(manifest) });
  assert.equal(current.canUpdateLabOnly, true);
  assert.equal(current.officialUpdateAvailable, false);
  const release = core.normalizeManifest({ ...manifest, sshServerArm64Version: next });
  assert.equal(core.evaluateDesktopUpdate({ ...options, release }).officialUpdateAvailable, true);
});

test('confirmation does not report core size when the component total is unknown', async () => {
  const release = core.normalizeManifest({ ...mixed, assets: { ...mixed.assets, 'core.zip': { ...asset, size: 1234 } } });
  const evaluation = core.evaluateDesktopUpdate({ buildInfo, localSource, release, neededLinuxServerArches: ['x64'] });
  assert.equal(evaluation.downloadSize, null);
  let detail;
  const dialogs = require('../lab/updater-ui.cjs').createNativeDialogs({
    dialog: { showMessageBox: async options => { detail = options.detail; return { response: 2 }; } },
  });
  await dialogs.promptConfirmUpdate(evaluation);
  assert.doesNotMatch(detail, /下载体积/);
});
