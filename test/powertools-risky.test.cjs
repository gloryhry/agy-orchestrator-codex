'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setImmediate: yieldToTimers } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const requiredFiles = require('../scripts/powertools-required.json');
const staged = path.resolve(__dirname, '../build/source/agy-powertools');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-powertools-risky-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('bundling rejects a source missing the startup HTML preview module', async t => {
  const dir = tempDir(t);
  for (const file of requiredFiles.filter(file => file !== 'lib/local-html-preview.mjs')) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '');
  }
  const { bundlePowertools } = await import('../scripts/powertools_bundle.mjs');
  await assert.rejects(bundlePowertools(dir, path.join(dir, 'renderer.js'), path.join(dir, 'out')),
    { message: 'Agy Powertools project is missing required file: lib/local-html-preview.mjs' });
});

// Run the emitted polling callback and dashboard loader, without mounting a renderer.
function dashboardHarness(lib) {
  const source = name => fs.readFileSync(path.join(lib, name), 'utf8');
  const ui = source('native-ui.js');
  const panels = source('native-panels.js');
  const options = { enabled: true, labBackgroundQuotaSync: false };
  const loads = [];
  const googleRefreshes = [];
  const polls = [];
  const context = vm.createContext({
    __agyLabManaged: true, options, enabled: true, needsDashboard: true, viewMode: 'main', tab: 'overview',
    R: { useEffect: fn => fn() }, document: { hidden: false },
    setInterval: fn => polls.push(fn), clearInterval: () => {},
    setBusy: () => {}, setError: message => assert.equal(message, ''),
    location: { pathname: '/powertools' }, adapter: {},
    refreshCodexQuota: () => {}, currentQuota: () => null,
    refreshAccount: async force => googleRefreshes.push(force), adoptFxRate: () => false, emit: () => {},
    request: async (method, args) => { assert.equal(method, 'dashboard'); loads.push(args.force); return {}; },
  });
  vm.runInContext(`
    let lastAccountAt = 0, dashboardReqSeq = 0;
    let loadingDashboard, loadingDashboardForce, dashboard;
    ${ui.match(/const canSyncBackgroundQuota = [\s\S]+?(?=\n    const toResetMs)/)[0]}
    ${ui.match(/const DASHBOARD_QUOTA_STALE_MS = [\s\S]+?(?=\n    const setBeamPreview)/)[0]}
    const env = { loadDashboard };
    ${panels.match(/const load=async\(force=false\)=>\{[\s\S]+?(?=\n      if\(enabled&&viewMode==='subagents'\))/)[0]}
    const open = true, refreshing = false, loadMeta = {}, opts = {}, setRefreshing = () => {};
    ${panels.match(/R\.useEffect\(\(\)=>\{\n        if\(!open\)return;\n        const timer=setInterval[\s\S]+?\},\[open\]\);/)[0]}
    ${panels.match(/const doRefresh=async\(\)=>\{\n        if\(refreshing\)return;[\s\S]+?(?=\n      const openFull)/)[0]}
  `, context);
  return { context, options, loads, googleRefreshes, poll: () => polls[0](), pollQuick: () => polls[1]() };
}

async function checkDashboardQuota(lib) {
  const { context, options, loads, googleRefreshes, poll, pollQuick } = dashboardHarness(lib);
  await yieldToTimers(); // Initial visible-page load.
  poll();
  await yieldToTimers();
  pollQuick();
  await yieldToTimers();
  assert.deepEqual(loads, [false, false, false]);
  assert.deepEqual(googleRefreshes, []);
  assert.equal(vm.runInContext('needsBackgroundQuotaSync()', context), false);
  await vm.runInContext('loadDashboard(true)', context); // A forced local reload is not a quota opt-in.
  assert.deepEqual(googleRefreshes, []);
  await vm.runInContext('load(true)', context); // Management page's explicit Refresh handler.
  await vm.runInContext('doRefresh()', context); // Quick panel's explicit Refresh handler.
  assert.deepEqual(googleRefreshes, [true, true]);
  options.labBackgroundQuotaSync = true;
  poll();
  await yieldToTimers();
  assert.equal(vm.runInContext('needsBackgroundQuotaSync()', context), true);
  assert.deepEqual(googleRefreshes, [true, true, false]);
  options.labBackgroundQuotaSync = false;
  pollQuick();
  await yieldToTimers();
  assert.deepEqual(loads, [false, false, false, true, true, true, false, false]);
  assert.deepEqual(googleRefreshes, [true, true, false]);
}

async function checkWebdavRevocation(lib, dataDir) {
  const importLib = file => import(pathToFileURL(path.join(lib, file)).href);
  const { createWebdavSync } = await importLib('webdav-sync.mjs');
  const { createSettingsStore } = await importLib('settings.mjs');
  const settings = createSettingsStore(dataDir);
  settings.set({ enabled: true, updateChannel: 'beta' });
  const calls = [];
  const started = Promise.withResolvers();
  const deferred = Promise.withResolvers();
  const webdav = createWebdavSync({ dataDir, settings, device: 'fixture', keyring: { read: async () => '' },
    fetchImpl: async (_url, { method, signal }) => {
      calls.push(method);
      if (calls.length === 1) {
        started.resolve(signal);
        return deferred.promise; // Model a transport whose response arrives even after abort.
      }
      return new Response(null, { status: method === 'PROPFIND' ? 404 : 201 });
    },
  });
  const enabled = { webdavEnabled: true, webdavUrl: 'https://dav.example/root', webdavRemoteDir: 'outer/inner' };
  await assert.rejects(webdav.configure({ ...enabled, webdavUrl: 'http://dav.example/root' }), { code: 'webdavEndpoint' });
  await webdav.configure(enabled);
  const upload = webdav.dispatch('upload');
  const signal = await Promise.race([started.promise, upload]);
  const uploadResult = assert.rejects(upload, { code: 'webdavStale' });
  const queued = assert.rejects(webdav.dispatch('list'), { code: 'webdavStale' });
  const disabled = webdav.configure({ webdavEnabled: false });
  try {
    assert.equal(signal.aborted, true);
    assert.equal(settings.peek().webdavEnabled, true, 'settings write remains behind the active operation');
    assert.deepEqual(await webdav.dispatch('status'), { enabled: false, passwordSaved: false });
    await assert.rejects(webdav.dispatch('upload'), { code: 'webdavDisabled' });
  } finally {
    deferred.resolve(new Response(null, { status: 201 }));
    await Promise.all([uploadResult, queued, disabled]);
  }
  assert.equal(settings.peek().webdavEnabled, false);
  assert.deepEqual(calls, ['MKCOL'], 'no nested collection, listing, or upload after revocation');
  await webdav.configure(enabled);
  assert.deepEqual(await webdav.dispatch('upload'), { duplicate: false });
  assert.deepEqual(calls.slice(1), ['MKCOL', 'MKCOL', 'PROPFIND', 'PUT']);
}

test('bundled Powertools respects risk controls with the staged 2.20 source', { skip: !fs.existsSync(staged) }, async t => {
  const dir = tempDir(t);
  const renderer = path.join(dir, 'renderer.js');
  fs.writeFileSync(renderer, `
    var markers = { defaultOpen: 1, matchTriggerWidth: 1, disableMobileSheet: 1, startDragTracking: 1,
      'popover-trigger-element': 1, arrowNavigable: 1, tooltipPlace: 1, secondaryAction: 1,
      'main-row-trigger': 1, CompactTooltipBaseUi: 1, lookupCustomModelInfo: 1,
      getStepRendererConfig: 1, onRenameClick: 1, CascadeConfigSchema: 1, createFileRoute: 1, _dirtyElements: 1 };
    var trajectory = x => x.sourceTrajectoryStepInfo?.stepIndex;
  `);
  const { bundlePowertools } = await import('../scripts/powertools_bundle.mjs');
  const out = path.join(dir, 'powertools');
  await bundlePowertools(staged, renderer, out);
  const lib = path.join(out, 'lib');
  await t.test('dashboard polling remains local without consent, but explicit refresh works', () => checkDashboardQuota(lib));
  await t.test('WebDAV disable cancels queued work and prevents new requests after a late response', () => checkWebdavRevocation(lib, path.join(dir, 'data')));
});
