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

async function checkSettingsRecovery(t, lib, dataDir) {
  globalThis.__agyLabPowertoolsPaths = { dataDir };
  t.after(() => { delete globalThis.__agyLabPowertoolsPaths; });
  const { createSettingsStore } = await import(pathToFileURL(path.join(lib, 'settings.mjs')).href);
  const file = path.join(dataDir, 'settings.json');
  const settings = createSettingsStore(dataDir);
  assert.equal(settings.peek().includeCliUsage, false);
  assert.equal(settings.get().overviewCodexQuota, true);
  const saved = settings.set({ compact: false, overviewCodexQuota: false, autoAllow: true,
    webdavEnabled: true, betaActivityTranslate: true, labSideQuestionFork: true });
  assert.deepEqual(createSettingsStore(dataDir).get(), saved, 'normal restart retains local opt-ins');
  const backup = JSON.parse(fs.readFileSync(file + '.bak', 'utf8'));
  assert.deepEqual(backup, saved);
  fs.writeFileSync(file + '.bak', JSON.stringify({ ...backup, includeCliUsage: true, externalSubagents: true }));
  fs.writeFileSync(file, '{truncated');
  const recovered = createSettingsStore(dataDir);
  const values = recovered.get();
  for (const key of ['compact', 'overviewCodexQuota', 'autoAllow', 'webdavEnabled', 'betaActivityTranslate',
    'labSideQuestionFork', 'labRiskyMigrated', 'includeCliUsage', 'externalSubagents']) {
    assert.equal(values[key], false, key);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), '{truncated', 'recovery reads do not rewrite the file');
  recovered.set({ language: 'en' });
  assert.equal(createSettingsStore(dataDir).get().autoAllow, false);
  const corrupt = fs.readdirSync(dataDir).find(name => name.startsWith('settings.json.corrupt-'));
  assert.equal(fs.readFileSync(path.join(dataDir, corrupt), 'utf8'), '{truncated');

  const unreadable = path.join(dataDir, 'unreadable');
  fs.mkdirSync(path.join(unreadable, 'settings.json'), { recursive: true });
  const blocked = createSettingsStore(unreadable);
  assert.equal(blocked.get().includeCliUsage, false);
  assert.throws(() => blocked.set({ compact: true }), /暂时无法读取/);
  assert.deepEqual(fs.readdirSync(unreadable), ['settings.json']);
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

async function checkQuotaFallback(lib) {
  const source = name => fs.readFileSync(path.join(lib, name), 'utf8');
  const ui = source('native-ui.js');
  const client = source('native-client.js');
  const sync = ui.match(/    let lastNativeQuotaKey;[\s\S]+?(?=    async function loadQuotaHistory\(\))/)?.[0];
  const refresh = ui.match(/    function refreshAccount\(force = false,[\s\S]+?(?=\n    function loadAccounts\(\))/)?.[0];
  const retrieve = client.match(/  async function retrieveUserQuotaSummary\(opts = \{\}\) \{[\s\S]+?(?=\n  const projectService)/)?.[0];
  const cacheReader = client.match(/function readCachedNativeQuotaSummary\([\s\S]+?\n\}/)?.[0] || '';
  assert.ok(sync && refresh && retrieve);
  let email = 'a@example.test', now = 300, entry;
  const records = [], observed = [];
  const store = { getState: () => ({ modelQuotaApi: { queries: { all: entry } } }) };
  const adapter = { store: () => store, capabilities: () => ({ email }), cloudCodeService: () => null };
  const context = vm.createContext({
    __agyLabManaged: true, adapter, store: () => store, service: () => null, cloudCodeService: () => null,
    disposed: false, options: { enabled: true, multiAccount: false, composerQuota: false }, switchingInProgress: false,
    accountsState: null, accountScope: () => '', quotaEmail: value => value,
    Date: { now: () => now }, isRemoteSshWindow: () => false, serializeQuotaGroups: groups => groups,
    request: async (method, payload) => { assert.equal(method, 'labQuota.recordGoogle'); records.push(payload.snapshot); },
    observeQuota: async snapshot => { observed.push(snapshot); }, emit: () => {}, mount: () => {},
    MANUAL_FORCE_COOLDOWN_MS: 30000, AUTO_SWITCH_FORCE_COOLDOWN_MS: 30000,
  });
  vm.runInContext(`let lastAccountAt = 0, lastAccountFailAt = 0, accountReqSeq = 0;
    let lastManualForceAt = 0, lastAutoSwitchForceAt = 0, loadingAccount = null, loadingAccounts = null;
    let quotaSnapshot = null, sidebarMonitor = null, pendingDeferredMount = false;
    const currentQuota = () => quotaSnapshot?.email === adapter.capabilities().email ? quotaSnapshot : null;
    ${cacheReader}
    ${retrieve}
    adapter.retrieveUserQuotaSummary = retrieveUserQuotaSummary;
    ${sync}
    ${refresh}`, context);
  const sample = (startedTimeStamp, fulfilledTimeStamp) => ({
    status: 'fulfilled', requestId: `request-${startedTimeStamp}`, startedTimeStamp, fulfilledTimeStamp,
    data: { groups: [{ displayName: 'Gemini', buckets: [] }] },
  });
  entry = sample(100, 200);
  assert.equal(vm.runInContext('syncNativeStoreQuota()', context), true);
  email = 'b@example.test';
  const rejected = await vm.runInContext('refreshAccount(false, { allowAutoSwitch: false })', context);
  assert.equal(rejected.stale, true);
  assert.equal(records.length, 1);
  assert.equal(observed.length, 1);
  now = 400;
  entry = sample(310, 370);
  const accepted = await vm.runInContext('refreshAccount(false, { allowAutoSwitch: false })', context);
  assert.equal(accepted.cached, true);
  assert.equal(accepted.synced, false, 'cache fallback must not claim a live refresh');
  assert.deepEqual([records[1].email, records[1].syncedAtMs], ['b@example.test', 370]);
  assert.equal(vm.runInContext('quotaSnapshot.fetchedAt', context), 370);
  delete adapter.retrieveUserQuotaSummary;
  now = 500;
  entry = sample(410, 450);
  assert.equal((await vm.runInContext('refreshAccount(false, { allowAutoSwitch: false })', context)).cached, true);
  assert.deepEqual([records[2].email, records[2].syncedAtMs], ['b@example.test', 450]);
  await vm.runInContext('refreshAccount(false)', context);
  assert.equal(records.length, 3, 'one observation per completed query');
  if (cacheReader) {
    entry = { ...sample(460, 490), error: { message: 'offline' } };
    assert.equal(vm.runInContext('syncNativeStoreQuota()', context), false);
    await assert.rejects(vm.runInContext('refreshAccount(false)', context), /cache read failed/);
    entry = sample(460, 490);
    now = 40000;
    context.options.labForceQuotaRefresh = true;
    await assert.rejects(vm.runInContext('refreshAccount(true, { explicitManual: true })', context), /live quota service/);
    assert.equal(records.length, 3);
  }
}

async function checkForkRevocation(lib) {
  const client = fs.readFileSync(path.join(lib, 'native-client.js'), 'utf8');
  const fork = client.match(/  async function fork\(conversationId,[\s\S]+?(?=\n  async function hydrateMedia\()/)?.[0];
  assert.ok(fork);
  const pending = Promise.withResolvers();
  const original = new Error('fixture subagent fork failure');
  let started = 0;
  const settings = { enabled: true, labSideQuestionFork: true };
  const context = vm.createContext({
    __agyLabManaged: true, __agyPowertools: { settings },
    SAFE_CONVERSATION_ID_RE: /^[a-zA-Z0-9._~-]+$/,
    service: () => ({ forkConversation: () => pending.promise, startCascade: () => { started++; } }),
    isSubagentForkError: () => true,
    forkViaSideQuestion: async () => { started++; },
  });
  vm.runInContext(fork, context);
  const result = vm.runInContext("fork('fixture', 1, { exact: true, autoRename: false })", context);
  settings.labSideQuestionFork = false;
  pending.reject(original);
  await assert.rejects(result, error => error === original);
  assert.equal(started, 0);
}

async function checkRiskyProviderLoading(lib) {
  const panels = fs.readFileSync(path.join(lib, 'native-panels.js'), 'utf8');
  const needsLine = panels.match(/const needsProviders=[^\n]+/)?.[0];
  const effectBlock = panels.match(/R\.useEffect\(\(\)=>\{\n        if\(!needsProviders\)return;[\s\S]+?\},\[needsProviders\]\);/)?.[0];
  assert.ok(needsLine && effectBlock, 'risky provider loader block must exist in bundled native-panels.js');
  const cases = [
    { managed: true, enabled: true, activeCat: 'risky', searchQuery: '', expected: true },
    { managed: true, enabled: true, activeCat: 'general', searchQuery: '', expected: false },
    { managed: true, enabled: true, activeCat: 'general', searchQuery: 'deepseek', expected: true },
    { managed: true, enabled: false, activeCat: 'risky', searchQuery: '', expected: false },
    { managed: false, enabled: true, activeCat: 'beta', searchQuery: '', expected: true },
  ];
  for (const { managed, enabled, activeCat, searchQuery, expected } of cases) {
    let calls = 0;
    const providers = [{ id: 'p1', name: 'DeepSeek', protocol: 'openai', baseUrl: 'https://api.deepseek.com', hasApiKey: true }];
    const context = vm.createContext({
      __agyLabManaged: managed,
      options: { enabled },
      activeCat,
      searchQuery,
      env: {
        betaProviders: () => [],
        betaProvidersList: async () => { calls++; return { ok: true, providers }; },
      },
      R: {
        useRef: value => ({ current: value }),
        useEffect: fn => fn(),
      },
      setProviderCatalog: updater => { context.providerCatalog = updater(context.providerCatalog); },
      providerCatalog: { providers: [], revision: 0 },
      providerLoad: { current: null },
    });
    vm.runInContext(`${needsLine}\n${effectBlock}`, context);
    await yieldToTimers();
    assert.equal(calls, expected ? 1 : 0, JSON.stringify({ managed, enabled, activeCat, searchQuery }));
    if (expected) assert.deepEqual(context.providerCatalog.providers, providers);
  }
}

async function checkWebdavStatusScope(lib) {
  const panels = fs.readFileSync(path.join(lib, 'native-panels.js'), 'utf8');
  const originLine = panels.match(/const origin=useMemo\([^\n]+/)?.[0];
  const statusEffect = panels.match(/R\.useEffect\(\(\)=>\{\n        setPassword\(''\);setSaved\(false\);[\s\S]+?\},\[options\.webdavEnabled,origin\]\);/)?.[0];
  assert.ok(originLine && statusEffect, 'WebDAV credential status effect must exist in bundled native-panels.js');
  const evaluate = (managed, options) => {
    let statusCalls = 0;
    const context = vm.createContext({
      __agyLabManaged: managed,
      options,
      URL,
      useMemo: fn => fn(),
      R: { useEffect: fn => fn() },
      setPassword: () => {},
      setSaved: value => { context.saved = value; },
      saved: null,
      env: {
        webdav: async action => {
          assert.equal(action, 'status');
          statusCalls++;
          return { passwordSaved: context.passwordSaved };
        },
      },
      submissions: { current: new Map() },
      setFeedback: () => {},
    });
    vm.runInContext(`${originLine}\n${statusEffect}`, context);
    return { context, getStatusCalls: () => statusCalls };
  };
  const labSameOriginPath = evaluate(true, { webdavEnabled: true, webdavUrl: 'https://dav.example/a', webdavUsername: 'alice' });
  const labPath = vm.runInContext('origin', labSameOriginPath.context);
  const labSameOriginUser = evaluate(true, { webdavEnabled: true, webdavUrl: 'https://dav.example/a', webdavUsername: 'bob' });
  const labUser = vm.runInContext('origin', labSameOriginUser.context);
  const labDiffPath = evaluate(true, { webdavEnabled: true, webdavUrl: 'https://dav.example/b', webdavUsername: 'alice' });
  const labPathOther = vm.runInContext('origin', labDiffPath.context);
  assert.notEqual(labPath, labUser, 'Lab WebDAV scope changes with username');
  assert.notEqual(labPath, labPathOther, 'Lab WebDAV scope changes with same-origin URL path');
  // Wait for the async status promises to settle.
  await yieldToTimers();
  assert.equal(labSameOriginPath.getStatusCalls(), 1);
  assert.equal(labSameOriginUser.getStatusCalls(), 1);

  const upstreamA = evaluate(false, { webdavEnabled: true, webdavUrl: 'https://dav.example/a', webdavUsername: 'alice' });
  const upstreamB = evaluate(false, { webdavEnabled: true, webdavUrl: 'https://dav.example/b', webdavUsername: 'bob' });
  assert.equal(vm.runInContext('origin', upstreamA.context), vm.runInContext('origin', upstreamB.context), 'non-Lab keeps origin scope');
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
  const { version } = await bundlePowertools(staged, renderer, out);
  const lib = path.join(out, 'lib');
  if (version !== '2.20.0') {
    await t.test('settings recovery preserves preferences without reviving stale permissions',
      sub => checkSettingsRecovery(sub, lib, path.join(dir, 'recovery')));
  }
  await t.test('dashboard polling remains local without consent, but explicit refresh works', () => checkDashboardQuota(lib));
  await t.test('risky settings tab lazily loads saved custom providers without search', () => checkRiskyProviderLoading(lib));
  await t.test('WebDAV password status refreshes when Lab credential scope changes', () => checkWebdavStatusScope(lib));
  await t.test('WebDAV disable cancels queued work and prevents new requests after a late response', () => checkWebdavRevocation(lib, path.join(dir, 'data')));
  await t.test('cached Redux quota retains its account and observation time', () => checkQuotaFallback(lib));
  await t.test('fork fallback rechecks consent after the native request fails', () => checkForkRevocation(lib));
});
