'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const {
  HOST_CHANNEL,
  PASTE_CHANNEL,
  createElectronBridge,
  isEligibleContents,
  loopbackHttpsOrigin,
} = require('../lab/powertools-electron.cjs');
const { enablePowertools } = require('../lab/powertools.cjs');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const STAGED_POWERTOOLS = path.join(PROJECT_ROOT, 'build', 'source', 'agy-powertools');

const CLOSED_RENDERER = `(function(){'use strict';
var pop=()=>{return {defaultOpen:1,matchTriggerWidth:1,disableMobileSheet:1}},
    child=()=>{return {startDragTracking:1,tag:'popover-trigger-element',asChild:1}},
    layer=()=>{return {arrowNavigable:1,matchTriggerWidth:1,collisionAvoidance:1}},
    trigger=()=>({asChild:1,isMobile:1,setIsOpen:1}),
    row=()=>({tooltipPlace:1,secondaryAction:1,tag:'main-row-trigger'}),
    padding=()=>({paddingClassName:1,computedAriaLabel:1,asChild:1}),
    toggle=()=>({onCheckedChange:1,'aria-describedby':'a',role:"switch"}),
    setting=({label:x})=>({rightElement:x,extraContent:0,descriptionId:0}),
    card=()=>"agy-card bg-transparent rounded-xl border border-border overflow-hidden divide-y divide-border",
    section=()=>({headerRight:1,defaultCollapsed:1,forceExpanded:1}),
    icon=({name:x})=>[x,'google-symbols','Icon'],
    accordion=({trigger:x})=>({triggerVisible:1,onCollapseComplete:1,defaultExpanded:1}),
    tooltip=()=>null;
tooltip.displayName="CompactTooltipBaseUi";
var dropdown=()=>({ownsHighlight:1,onHighlightExit:1,onSearchQueryChange:1}),
    item=()=>({asChild:1,openOnHover:1,closeDelay:1,"data-no-drag":1}),
    panel=()=>({collisionBoundary:1,pad:1,alignOffset:1,keepMounted:1}),
    choice=()=>({highlighted:1,selected:1,action:1,description:1,managedHighlight:1}),
    step=x=>x.sourceTrajectoryStepInfo?.stepIndex,
    schema={};
schema.CascadeConfigSchema={};
function clone(_,x){return x}
function planner(x){let y=clone(schema.CascadeConfigSchema,x);/*lookupCustomModelInfo customModelInfoOverride checkpointConfig=void 0*/return y+this.offset}
function segment(x){/*getStepRendererConfig: hasBeenCollapsed: leadingSteps:*/return x}
function menu(x,{onRenameClick:y}){/*onRestoreClick: onCreateGroup:*/return x+y}
function sidebar(x){/*onlyShowFirstFewConvos show-more- See all (*/return x}
function proto(x){x.$typeName=0;return [x.members,x.oneof,Object.create(null)]}
function parse(x){x._dirtyElements;x._dirtyLeaves;x._parsed=!0;return JSON.parse('null')}
function serialize(){return JSON.stringify({version:1,singleParagraph:1,type:"root"})}
if(true) /[{};]/.test('x');
const noise=\`a\${\`b\${({text:'}'}).text}\`}\`;
globalThis.createFileRoute=()=>()=>null;
globalThis.callPlanner=x=>planner.call({offset:2},x);
globalThis.callSegment=x=>segment(x);
globalThis.callMenu=(x,y)=>menu(x,{onRenameClick:y});
globalThis.callSidebar=x=>sidebar(x);
}).call(this);`;

async function closedRendererContext() {
  const { injectScopeBridge } = await import('../scripts/powertools_scope_bridge.mjs');
  const context = vm.createContext({});
  vm.runInContext(injectScopeBridge(CLOSED_RENDERER), context);
  return context;
}

async function checkBundledScope(libDir) {
  const context = await closedRendererContext();
  context.__agyLabManaged = true;
  const bindings = new vm.Script(fs.readFileSync(path.join(libDir, 'native-bindings.js'), 'utf8'));
  const hostSource = fs.readFileSync(path.join(libDir, 'native-host.mjs'), 'utf8');
  const cleanup = hostSource.match(/delete globalThis\.__agyCompatibilityError;if\(!globalThis\.__agyLabManaged\)\{try\{delete globalThis\.__agyScopeExports;\}catch\{\}\}/);
  assert.ok(cleanup, 'successful Lab boot must keep build-time bindings');
  for (let boots = 0; boots < 2; boots++) {
    bindings.runInContext(context);
    const { names } = context.__agyResolveNativeBindings();
    assert.equal(Object.keys(names).length, 27);
    assert.equal(names.HC, 'pop');
    assert.equal(names.I, 'schema');
    assert.equal(names.tc, 'clone');
    assert.equal(names.resolve, 'planner');
    vm.runInContext(cleanup[0], context);
  }
  const stub = path.join(libDir, 'native-scope-bridge.mjs');
  assert.doesNotMatch(fs.readFileSync(stub, 'utf8'), /Debugger\.|Runtime\.getProperties/);
  const { exportClosedBundleScope, installClosedBundleHooks } = await import(pathToFileURL(stub).href);
  const client = { send: async (method, params) => {
    assert.equal(method, 'Runtime.evaluate');
    assert.equal(params.contextId, 1);
    return { result: { value: structuredClone(vm.runInContext(params.expression, context)) } };
  } };
  assert.deepEqual(await exportClosedBundleScope(client, { contextId: 1 }), { ok: true, exported: 27 });
  assert.deepEqual(await installClosedBundleHooks(client, ['planner', 'absent'], { contextId: 1 }),
    { ok: true, hooked: [], reused: ['planner'], failed: ['absent'] });
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-powertools-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeContents({ id, session, url, title = 'AGY Lab', type = 'window', evalImpl }) {
  const emitter = new EventEmitter();
  let currentUrl = url;
  let destroyed = false;
  const mainFrame = { url: currentUrl, frames: [] };
  emitter.id = id;
  emitter.session = session;
  emitter.mainFrame = mainFrame;
  emitter.getType = () => type;
  emitter.getURL = () => currentUrl;
  emitter.getTitle = () => title;
  emitter.isDestroyed = () => destroyed;
  emitter.setURL = next => {
    currentUrl = next;
    mainFrame.url = next;
  };
  emitter.destroyNow = () => {
    destroyed = true;
    emitter.emit('destroyed');
  };
  emitter.executeJavaScript = async script => {
    if (destroyed) throw new Error('WebContents destroyed');
    return evalImpl ? evalImpl(script) : undefined;
  };
  return emitter;
}

test('powertools-electron scopes strictly to default-session loopback HTTPS Hub contents and validates IPC', async () => {
  const defaultSession = { name: 'default' };
  const browserSession = { name: 'persist:hub-browser-1' };
  const app = new EventEmitter();
  let appReady = false;
  app.isReady = () => appReady;
  const session = {
    get defaultSession() {
      if (!appReady) throw new Error('Session can only be received when app is ready');
      return defaultSession;
    },
  };
  const ipcMain = new EventEmitter();
  let activityCount = 0;

  // Must not access session.defaultSession before Electron emits 'ready'.
  const bridge = createElectronBridge({
    app,
    session,
    ipcMain,
    onTargetActivity: () => { activityCount += 1; },
  });
  appReady = true;

  const hub = makeFakeContents({
    id: 1,
    session: defaultSession,
    url: 'https://127.0.0.1:43123/',
    evalImpl: script => (script.includes('return 42') ? 42 : undefined),
  });
  const auxFile = makeFakeContents({ id: 2, session: defaultSession, url: 'file:///app/connections.html' });
  const browserTab = makeFakeContents({ id: 3, session: browserSession, url: 'https://127.0.0.1:43123/' });
  const webviewGuest = makeFakeContents({ id: 4, session: defaultSession, url: 'https://127.0.0.1:43123/', type: 'webview' });
  const externalPage = makeFakeContents({ id: 5, session: defaultSession, url: 'https://example.com/' });

  for (const wc of [hub, auxFile, browserTab, webviewGuest, externalPage]) {
    app.emit('web-contents-created', {}, wc);
  }

  assert.equal(loopbackHttpsOrigin('https://127.0.0.1:43123/c/abc'), 'https://127.0.0.1:43123');
  assert.equal(loopbackHttpsOrigin('http://127.0.0.1:43123/'), '');
  assert.equal(loopbackHttpsOrigin('https://example.com/'), '');
  assert.equal(isEligibleContents(hub, defaultSession), true);
  assert.equal(isEligibleContents(browserTab, defaultSession), false);
  assert.equal(isEligibleContents(webviewGuest, defaultSession), false);

  const targets = bridge.listTargets();
  assert.equal(targets.length, 1);
  assert.equal(targets[0].id, '1');
  assert.equal(targets[0].webSocketDebuggerUrl, 'electron://1');
  assert.ok(activityCount >= 1);

  const client = await bridge.connect('electron://1');
  const events = [];
  client.onEvent(ev => events.push(ev));
  const removedEvents = [];
  const unsubscribe = client.onEvent(ev => removedEvents.push(ev));

  await client.send('Page.getFrameTree');
  await client.send('Runtime.enable');
  assert.equal(events.length, 1);
  assert.equal(events[0].method, 'Runtime.executionContextCreated');
  assert.equal(events[0].params.context.id, 1);
  assert.equal(removedEvents.length, 1);
  unsubscribe();

  await client.send('Runtime.addBinding', { name: '__agyPowertoolsHost' });

  // Subframe, wrong session, and wrong origin must be ignored.
  ipcMain.emit(HOST_CHANNEL, { sender: browserTab, senderFrame: browserTab.mainFrame }, '{"id":1}');
  ipcMain.emit(HOST_CHANNEL, { sender: hub, senderFrame: { url: 'https://127.0.0.1:43123/' } }, '{"id":2}');
  ipcMain.emit(HOST_CHANNEL, { sender: hub, senderFrame: { url: 'https://evil.test/' } }, '{"id":3}');
  // Unregistered paste binding must be ignored.
  ipcMain.emit(PASTE_CHANNEL, { sender: hub, senderFrame: hub.mainFrame }, '{"id":4}');
  assert.equal(events.filter(e => e.method === 'Runtime.bindingCalled').length, 0);

  // Valid top-frame loopback IPC is delivered with matching contextId.
  ipcMain.emit(HOST_CHANNEL, { sender: hub, senderFrame: hub.mainFrame }, '{"id":5,"method":"settings.get"}');
  const bindingEvents = events.filter(e => e.method === 'Runtime.bindingCalled');
  assert.equal(bindingEvents.length, 1);
  assert.equal(bindingEvents[0].params.name, '__agyPowertoolsHost');
  assert.equal(bindingEvents[0].params.executionContextId, 1);

  // Non-returnByValue evaluation wraps with ;void 0; so completion values cannot break structured clone.
  const noRet = await client.send('Runtime.evaluate', { expression: '(() => () => {})()' });
  assert.equal(noRet.exceptionDetails, undefined);
  const withRet = await client.send('Runtime.evaluate', { expression: '(() => { return 42; })()', returnByValue: true });
  assert.equal(withRet.result.value, 42);

  // Same-origin reload advances contextId; cross-origin navigation (new LS port) closes socket cleanly.
  hub.emit('did-navigate');
  assert.equal(events.at(-1).method, 'Runtime.executionContextCreated');
  assert.equal(events.at(-1).params.context.id, 2);
  assert.equal(removedEvents.length, 1);

  let closed = false;
  client.socket.addEventListener('close', () => { closed = true; });
  hub.setURL('https://127.0.0.1:59999/');
  hub.emit('did-navigate');
  assert.equal(closed, true);

  bridge.dispose();
});

test('enablePowertools refuses to activate alongside zh-runtime.js', t => {
  const dir = makeTempDir(t);
  const ptDir = path.join(dir, 'powertools');
  fs.mkdirSync(path.join(ptDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(ptDir, 'lib', 'native-host.mjs'), 'export function startNativeIntegration() {}\n');
  const zhFile = path.join(dir, 'zh-runtime.js');
  fs.writeFileSync(zhFile, '// zh\n');

  const app = new EventEmitter();
  const ipcMain = new EventEmitter();
  const started = enablePowertools(app, { defaultSession: {} }, ipcMain, { powertoolsDir: ptDir, zhFile });
  assert.equal(started, false);
});

test('build-time scope bridge leaves older bundles unchanged and dispatches strict-mode function hooks', async () => {
  const { injectScopeBridge } = await import('../scripts/powertools_scope_bridge.mjs');
  const legacy = 'var example = () => 42;\n';
  assert.equal(injectScopeBridge(legacy), legacy);
  const context = await closedRendererContext();
  assert.equal(context.callPlanner(3), 5);
  assert.equal(context.callSegment(3), 3);
  assert.equal(context.callMenu(3, 4), 7);
  assert.equal(context.callSidebar(3), 3);
  assert.deepEqual(Object.keys(context.__agyScopeTrampolines), ['planner', 'segment', 'menu', 'sidebar']);
  context.__agyScopeHooks.planner = function (x) { return x * this.offset; };
  context.__agyScopeHooks.segment = x => x + 1;
  context.__agyScopeHooks.menu = (x, { onRenameClick }) => x * onRenameClick;
  context.__agyScopeHooks.sidebar = x => x - 1;
  assert.deepEqual([context.callPlanner(3), context.callSegment(3), context.callMenu(3, 4), context.callSidebar(3)],
    [6, 4, 12, 2]);
  assert.equal(context.__agyScopeExports.planner, context.__agyScopeOriginals.planner);
});

test('powertools_bundle rejects an incompatible renderer missing required markers', async t => {
  if (!fs.existsSync(STAGED_POWERTOOLS)) {
    t.skip('build/source/agy-powertools is not staged locally');
    return;
  }
  const dir = makeTempDir(t);
  const badRenderer = path.join(dir, 'bad-renderer.js');
  fs.writeFileSync(badRenderer, 'var a = 1; // missing all Antigravity UI markers\n');
  const { bundlePowertools } = await import(pathToFileURL(path.join(PROJECT_ROOT, 'scripts', 'powertools_bundle.mjs')).href);
  await assert.rejects(
    () => bundlePowertools(STAGED_POWERTOOLS, badRenderer, path.join(dir, 'out')),
    /not compatible with Agy Powertools/i,
  );
});

test('bundled Powertools runs strictly isolated in AGY Lab with zero CDP and disabled conflicting RPCs', async t => {
  if (!fs.existsSync(STAGED_POWERTOOLS)) {
    t.skip('build/source/agy-powertools is not staged locally');
    return;
  }
  const dir = makeTempDir(t);
  const fakeRenderer = path.join(dir, 'renderer.js');
  // Minimal synthetic renderer containing all structural markers validated at build time.
  fs.writeFileSync(fakeRenderer, `
    var a1 = { defaultOpen: 1, matchTriggerWidth: 1, disableMobileSheet: 1, startDragTracking: 1,
      "popover-trigger-element": 1, arrowNavigable: 1, tooltipPlace: 1, secondaryAction: 1,
      "main-row-trigger": 1, CompactTooltipBaseUi: 1, lookupCustomModelInfo: 1,
      getStepRendererConfig: 1, onRenameClick: 1, CascadeConfigSchema: 1, createFileRoute: 1, _dirtyElements: 1 };
    var a2 = x => x.sourceTrajectoryStepInfo?.stepIndex;
  `);
  const bundledDir = path.join(dir, 'powertools');
  const { bundlePowertools } = await import(pathToFileURL(path.join(PROJECT_ROOT, 'scripts', 'powertools_bundle.mjs')).href);
  const bundled = await bundlePowertools(STAGED_POWERTOOLS, fakeRenderer, bundledDir);
  assert.ok(bundled.version);
  assert.ok(bundled.declaredCount >= 2);
  assert.ok(fs.existsSync(path.join(bundledDir, 'LICENSE')));
  assert.ok(fs.existsSync(path.join(bundledDir, 'declared-names.json')));
  await checkBundledScope(path.join(bundledDir, 'lib'));

  const panelsSrc = fs.readFileSync(path.join(bundledDir, 'lib', 'native-panels.js'), 'utf8');
  assert.match(panelsSrc, /__agyLabManaged/);
  assert.match(panelsSrc, /accounts-switch/);
  assert.match(panelsSrc, /system-context/);
  assert.match(panelsSrc, /system-sync/);
  assert.match(panelsSrc, /'contextRing','composerQuota'/);
  assert.match(panelsSrc, /stageUpdates/);
  assert.match(panelsSrc, /MIT 许可/);
  assert.match(panelsSrc, /agy-lab-google-accounts-quota/);
  assert.match(panelsSrc, /agy-lab-chatgpt-quota-section/);
  assert.match(panelsSrc, /agy-overview-source-filter/);
  assert.match(panelsSrc, /agy-overview-source-breakdown/);
  assert.match(panelsSrc, /const labModelSource=model=>/);
  assert.match(panelsSrc, /function LabGoogleAccountsHost\(/);
  assert.match(panelsSrc, /function LabChatgptAccountsHost\(/);
  assert.match(panelsSrc, /function LabModelsHost\(/);
  assert.match(panelsSrc, /function LabEnvHost\(/);
  assert.match(panelsSrc, /pricing\.setOverride/);
  assert.match(panelsSrc, /pricing\.resetOverride/);
  assert.match(panelsSrc, /agy-price-add/);
  assert.match(panelsSrc, /agy-price-add-row/);
  assert.match(panelsSrc, /agy-price-input-model/);
  assert.match(panelsSrc, /agy-price-edit/);
  assert.match(panelsSrc, /agy-price-delete/);
  assert.match(panelsSrc, /agy-price-reset-all/);
  assert.match(panelsSrc, /\['lab','AGY Lab'\]/);
  assert.match(panelsSrc, /\['models',text\('模型','Models'\)\]/);
  assert.match(panelsSrc, /globalThis\.__agyLabManaged&&\(sec\.category==='beta'\|\|labHiddenSections\.has\(sec\.id\)\)\)continue/);


  // Verify zero-protocol-tampering & zero-background-polling guards in renderer scripts.
  const clientSrc = fs.readFileSync(path.join(bundledDir, 'lib', 'native-client.js'), 'utf8');
  assert.match(clientSrc, /function configureRequest\(base,cascadeId=''\) \{\n\s*if\(globalThis\.__agyLabManaged\)return base;/);
  assert.match(clientSrc, /if \(globalThis\.__agyLabManaged\) allowSideQuestionFallback = false;/);
  assert.match(clientSrc, /const forceRefresh = !globalThis\.__agyLabManaged && Boolean\(opts\?\.forceRefresh\)/);
  const uiSrc = fs.readFileSync(path.join(bundledDir, 'lib', 'native-ui.js'), 'utf8');
  assert.match(uiSrc, /function syncBetaAi\(\) \{\n\s*if \(globalThis\.__agyLabManaged\) return;/);
  assert.match(uiSrc, /function needsBackgroundQuotaSync\(\) \{\n\s*if \(globalThis\.__agyLabManaged\) return false;/);
  assert.match(uiSrc, /svc\.retrieveUserQuotaSummary\(!globalThis\.__agyLabManaged && isForce \? \{ forceRefresh: true \} : \{\}\)/);
  assert.match(uiSrc, /adapter\.retrieveUserQuotaSummary\(!globalThis\.__agyLabManaged && isForce \? \{ forceRefresh: true \} : \{\}\)/);
  assert.match(uiSrc, /ccs\.retrieveUserQuotaSummary\(!globalThis\.__agyLabManaged && Boolean\(isForce\)\)/);
  assert.match(uiSrc, /ContextDetails, \{ data, extrasOnly: true \}/);
  assert.match(uiSrc, /const showContext = Boolean\(!globalThis\.__agyLabManaged && hasConversation && options\.contextRing\);/);
  assert.match(uiSrc, /const showQuota = Boolean\(!globalThis\.__agyLabManaged && options\.composerQuota && resolvedQuotaItems\.length\);/);
  assert.match(uiSrc, /__agyLabBridge\?\.on==='function'/);
  assert.match(uiSrc, /offLabOpenPanel\?\.\(\)/);
  // Syntax-verify all patched renderer scripts.
  for (const [name, src] of [['native-panels.js', panelsSrc], ['native-client.js', clientSrc], ['native-ui.js', uiSrc]]) {
    assert.doesNotThrow(() => new vm.Script(src, { filename: name }), `${name} must remain valid JS`);
  }

  // Verify high-risk dead modules were removed or replaced with tiny zero-risk stubs.
  for (const removed of ['mac-switch-worker.mjs', 'sidecar-ui.mjs', 'package.mjs', 'runtime-control.mjs', 'external-compaction.mjs', 'worker-process.mjs', 'model-context.mjs', 'native-beta-ai.js', 'claude-bridge.mjs', 'companion-adapter-bridge.mjs',
    'external-wakeup.mjs', 'local-html-preview.mjs', 'sidecar-office-ui.mjs', 'webdav-local.mjs', 'webdav-snapshot.mjs',
  ]) {
    assert.equal(fs.existsSync(path.join(bundledDir, 'lib', removed)), false, `${removed} must be stripped`);
  }
  for (const stubbed of ['accounts.mjs', 'credential-vault.mjs', 'relaunch-worker.mjs', 'external-agent.mjs', 'codex-bridge.mjs', 'ai-providers-store.mjs', 'native-auto-allow.mjs', 'ssh-remote.mjs', 'translator.mjs', 'acp-discovery.mjs', 'safety-monitor.mjs',
    'companion-mods.mjs', 'prompt-enhancer.mjs', 'webdav-client.mjs', 'webdav-keyring.mjs', 'webdav-sync.mjs',
  ]) {
    const content = fs.readFileSync(path.join(bundledDir, 'lib', stubbed), 'utf8');
    assert.ok(content.length < 1500, `${stubbed} must be a minimal stub, got ${content.length} bytes`);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(bundledDir, 'lib', 'credential-vault.mjs'), 'utf8'), /keychain|security /i);
  assert.doesNotMatch(fs.readFileSync(path.join(bundledDir, 'lib', 'relaunch-worker.mjs'), 'utf8'), /taskkill|spawn/i);
  assert.doesNotMatch(fs.readFileSync(path.join(bundledDir, 'lib', 'codex-bridge.mjs'), 'utf8'), /\.codex/);
  assert.doesNotMatch(fs.readFileSync(path.join(bundledDir, 'lib', 'native-auto-allow.mjs'), 'utf8'), /querySelector/);
  const { createThinkingTranslator } = await import(pathToFileURL(path.join(bundledDir, 'lib', 'translator.mjs')).href);
  assert.deepEqual(Object.keys(createThinkingTranslator()), ['purgeCache']);

  // Simulate a Lab profile from before the content translation feature was disabled.
  const userData = path.join(dir, 'AGY Lab');
  const labSettingsFile = path.join(userData, 'powertools', 'settings.json');
  fs.mkdirSync(path.dirname(labSettingsFile), { recursive: true });
  fs.writeFileSync(labSettingsFile, JSON.stringify({ betaThinkingTranslate: true, betaActivityTranslate: true, webdavEnabled: true }));
  const prevPaths = globalThis.__agyLabPowertoolsPaths;
  t.after(() => {
    if (prevPaths === undefined) delete globalThis.__agyLabPowertoolsPaths;
    else globalThis.__agyLabPowertoolsPaths = prevPaths;
  });

  const defaultSession = { name: 'default' };
  const app = new EventEmitter();
  app.getPath = name => (name === 'userData' ? userData : dir);
  app.getPreferredSystemLanguages = () => ['zh-Hans-CN', 'en-CN'];
  app.getLocale = () => 'zh-CN';
  app.isReady = () => true;
  const ipcMain = new EventEmitter();

  const replies = new Map();
  let injectedSource = '';
  let quotaReadForces = [];
  let labQuotaReadForces = [];
  let recordedGoogleSnapshots = [];
  let usageOpened = 0;
  let quotaListener = null;
  const pushedQuotaScripts = [];
  const pushedLabQuotaScripts = [];
  const sampleOverview = {
    accountId: 'default',
    email: 'dev@example.com',
    source: 'codex-bridge',
    planLabel: 'Pro',
    fiveHour: { remainingFraction: 0.72, resetsAt: Math.floor(Date.now() / 1000) + 7200 },
    weekly: { remainingFraction: 0.85, resetsAt: Math.floor(Date.now() / 1000) + 172800 },
    localUsage: { window5h: { requests: 2, inputTokens: 10000, outputTokens: 500 }, window7d: { requests: 2, inputTokens: 10000, outputTokens: 500 } },
  };
  const sampleLabQuota = {
    chatgpt: { bridgeEnabled: true, bridgeStatus: 'ok', accounts: [{ ...sampleOverview, status: 'connected', sharing: true, active: true }] },
    google: {
      supported: true,
      accounts: [
        { email: 'alpha@gmail.com', current: true, planName: 'Google AI Pro', groups: [] },
        { email: 'beta@gmail.com', current: false, planName: 'Google AI Pro', groups: [] },
      ],
    },
  };
  const hub = makeFakeContents({
    id: 7,
    session: defaultSession,
    url: 'https://127.0.0.1:44444/',
    title: 'AGY Lab',
    evalImpl: script => {
      if (script.includes('const isHub=')) {
        return { ua: 'AGYLab/0.9.6', isHub: true, sshKind: '', sshHost: '', title: 'AGY Lab' };
      }
      if (script.includes('globalThis.__agyLabManaged=')) {
        injectedSource = script;
        return undefined;
      }
      if (script.includes('__agyPowertoolsSetCodexQuota')) {
        pushedQuotaScripts.push(script);
      }
      if (script.includes('__agyPowertoolsSetLabQuota')) {
        pushedLabQuotaScripts.push(script);
      }
      const recv = /globalThis\.__agyPowertoolsReceive\?\.\((\d+),([\s\S]+)\)\n;void 0;$/.exec(script);
      if (recv) {
        replies.set(Number(recv[1]), JSON.parse(recv[2]));
      }
      return undefined;
    },
  });

  const handle = enablePowertools(app, { defaultSession }, ipcMain, {
    powertoolsDir: bundledDir,
    zhFile: path.join(dir, 'no-zh.js'),
    labChatgptQuota: {
      read: async ({ force } = {}) => { quotaReadForces.push(Boolean(force)); return sampleOverview; },
      readAll: async ({ force } = {}) => { labQuotaReadForces.push(Boolean(force)); return sampleLabQuota; },
      recordGoogle: async snapshot => { recordedGoogleSnapshots.push(snapshot); return snapshot; },
      readGoogleEmails: async () => ['alpha@gmail.com', 'beta@gmail.com'],
      subscribe: fn => { quotaListener = fn; return () => { quotaListener = null; }; },
      openUsage: async () => { usageOpened += 1; },
    },
  });
  t.after(() => app.emit('will-quit'));
  assert.ok(handle && handle.bridge);
  app.emit('web-contents-created', {}, hub);

  // Wait for async startHost + initial attach to complete.
  const deadline = Date.now() + 5000;
  while (!injectedSource && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(injectedSource.includes('globalThis.__agyLabManaged=true'), 'injected script must set __agyLabManaged=true');
  assert.match(injectedSource, /"language":"zh-CN"/, 'system locale zh-Hans-CN must default Powertools UI to zh-CN');
  assert.match(injectedSource, /globalThis\.__agyI18n=/, 'local UI localization remains bundled');
  assert.match(injectedSource, /"betaThinkingTranslate":false/);
  assert.match(injectedSource, /"betaActivityTranslate":false/);
  assert.match(injectedSource, /"webdavEnabled":false/);

  let seq = 0;
  const callRpc = async (method, payload = {}) => {
    const id = ++seq;
    ipcMain.emit(HOST_CHANNEL, { sender: hub, senderFrame: hub.mainFrame }, JSON.stringify({ id, method, ...payload }));
    const end = Date.now() + 3000;
    while (!replies.has(id) && Date.now() < end) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(replies.has(id), `RPC ${method} did not reply`);
    return replies.get(id);
  };

  // Conflicting & server-visible risky settings must stay forced off even if explicitly enabled.
  const disabledNewSettings = [
    'includeCliUsage', 'includeSafetyMonitor', 'includeT3Acp', 'includeOrcaAcp', 'includeExternalAcp',
    'localHtmlPreview', 'sessionContextLimit', 'betaPromptEnhance',
  ];
  const saved = await callRpc('settings.set', {
    settings: {
      ...Object.fromEntries(disabledNewSettings.map(key => [key, true])),
      language: 'en',
      compact: false,
      multiAccount: true,
      accountSwitcher: true,
      autoSwitchAccount: true,
      proxyEnabled: true,
      proxyUrl: 'http://127.0.0.1:7890',
      macAutoRelaunch: true,
      autoCheckUpdates: true,
      autoInstallUpdates: true,
      externalSubagents: true,
      stageUpdates: true,
      efficientIO: true,
      contextLimit: 1000000,
      autoAllow: true,
      contextRing: true,
      composerQuota: true,
      overviewCodexQuota: true,
      syncEnabled: true,
      syncDir: '/tmp/sync',
      syncSshHosts: 'my-server',
      betaThinkingTranslate: true,
      betaActivityTranslate: true,
      betaSidebarTitleTranslate: true,
      betaComposerPredict: true,
      betaThinkingEngine: 'ai',
      betaAiModel: 'p1::gpt-5',
    },
  });
  assert.equal(saved.language, 'en');
  assert.equal(saved.compact, false);
  assert.equal(saved.overviewCodexQuota, true);
  for (const key of [
    'multiAccount', 'accountSwitcher', 'autoSwitchAccount', 'proxyEnabled',
    'macAutoRelaunch', 'autoCheckUpdates', 'autoInstallUpdates',
    'externalSubagents', 'stageUpdates', 'efficientIO', 'autoAllow', 'contextRing', 'composerQuota',
    'syncEnabled', 'betaThinkingTranslate', 'betaActivityTranslate',
    'betaSidebarTitleTranslate', 'betaComposerPredict', ...disabledNewSettings,
  ]) {
    assert.equal(saved[key], false, `${key} must remain disabled in AGY Lab`);
  }
  assert.equal(saved.contextLimit, 0);
  assert.equal(saved.proxyUrl, '');
  assert.equal(saved.syncDir, '');
  assert.equal(saved.syncSshHosts, '');
  assert.equal(saved.betaThinkingEngine, 'free');
  assert.equal(saved.betaAiModel, '');

  // Settings must be persisted inside AGY Lab's userData/powertools (outside plugin_data/, which language_server prunes).
  const persistedSettings = JSON.parse(fs.readFileSync(labSettingsFile, 'utf8'));
  assert.equal(persistedSettings.betaThinkingTranslate, false);
  assert.equal(persistedSettings.betaActivityTranslate, false);
  assert.equal(fs.existsSync(path.join(userData, 'gemini', 'agy-lab', 'plugin_data', 'agy-powertools')), false);

  // Conflicting RPC families must be safely blocked or Lab-managed.
  const upd = await callRpc('update.autoCheck');
  assert.equal(upd.status, 'current');
  assert.equal(upd.labManaged, true);
  const updInstall = await callRpc('update.install', { version: '9.9.9' });
  assert.match(updInstall.error || '', /AGY Lab/);

  const proxy = await callRpc('proxy.status');
  assert.equal(proxy.configured, false);
  assert.equal(proxy.labManaged, true);

  const macLauncher = await callRpc('launcher.macStatus');
  assert.equal(macLauncher.supported, false);
  assert.equal(macLauncher.labManaged, true);

  const accts = await callRpc('accounts.switch', { accountId: 'x' });
  assert.match(accts.error || '', /AGY Lab/);

  const workers = await callRpc('external.workers.list');
  assert.equal(workers.enabled, false);
  assert.equal(workers.labManaged, true);

  const autoAllowRes = await callRpc('autoAllow.history');
  assert.equal(autoAllowRes.ok, false);
  assert.equal(autoAllowRes.labManaged, true);

  // overviewQuota is off by default, so codexQuota.read returns null until overviewQuota is enabled.
  const codexQuotaOff = await callRpc('codexQuota.read', { force: true });
  assert.equal(codexQuotaOff.codexQuota, null);
  assert.equal(codexQuotaOff.labManaged, true);
  assert.equal(quotaReadForces.length, 0);

  await callRpc('settings.set', { settings: { overviewQuota: true, overviewCodexQuota: true } });
  const codexQuotaOn = await callRpc('codexQuota.read', { force: true });
  assert.equal(codexQuotaOn.labManaged, true);
  assert.equal(codexQuotaOn.codexQuota.planLabel, 'Pro');
  assert.equal(codexQuotaOn.codexQuota.fiveHour.remainingFraction, 0.72);
  assert.deepEqual(quotaReadForces, [true]);

  assert.equal(typeof quotaListener, 'function');
  quotaListener({ overview: sampleOverview, labQuota: sampleLabQuota });
  assert.ok(pushedQuotaScripts.some(s => s.includes('"planLabel":"Pro"')));
  assert.ok(pushedLabQuotaScripts.some(s => s.includes('alpha@gmail.com') && s.includes('beta@gmail.com')));

  // Google-only update pushes labQuota without needlessly re-broadcasting Codex overview.
  const prevOverviewCount = pushedQuotaScripts.length;
  quotaListener({ labQuota: sampleLabQuota });
  assert.equal(pushedQuotaScripts.length, prevOverviewCount);
  assert.equal(pushedLabQuotaScripts.length, 2);

  const labQuotaRes = await callRpc('labQuota.read', { force: true });
  assert.equal(labQuotaRes.labManaged, true);
  assert.equal(labQuotaRes.google.accounts.length, 2);
  assert.equal(labQuotaRes.chatgpt.accounts[0].planLabel, 'Pro');
  assert.deepEqual(labQuotaReadForces, [true]);

  const recordRes = await callRpc('labQuota.recordGoogle', {
    snapshot: { email: 'alpha@gmail.com', planName: 'Google AI Pro', groups: [{ displayName: 'Gemini', buckets: [] }], syncedAtMs: 1234 },
  });
  assert.equal(recordRes.ok, true);
  assert.equal(recordedGoogleSnapshots.length, 1);
  assert.equal(recordedGoogleSnapshots[0].email, 'alpha@gmail.com');

  const dashRes = await callRpc('dashboard', { accountKey: 'alpha@gmail.com' });
  assert.ok(Array.isArray(dashRes.accountEmails));
  assert.ok(dashRes.accountEmails.includes('alpha@gmail.com'));
  assert.ok(dashRes.accountEmails.includes('beta@gmail.com'));

  // Manual pricing overrides persist via RPC and immediately update dashboard pricing without breaking reset.
  const setPriceRes = await callRpc('pricing.setOverride', {
    model: 'gpt-6.2-sol · ChatGPT 订阅 Fast',
    input: 4.5,
    output: 22.5,
    cache: 0.25,
    cacheWrite: 5.5,
  });
  const savedCustom = setPriceRes.rates.find(r => r.custom && r.displayModel === 'gpt-6.2-sol · ChatGPT 订阅 Fast');
  assert.ok(savedCustom);
  assert.equal(savedCustom.input, 4.5);
  assert.equal(savedCustom.output, 22.5);
  assert.equal(savedCustom.cache, 0.25);
  assert.equal(savedCustom.cacheWrite, 5.5);
  const resetPriceRes = await callRpc('pricing.resetOverride', { model: 'gpt-6.2-sol · ChatGPT 订阅 Fast' });
  assert.equal(resetPriceRes.rates.some(r => r.custom), false);

  const openUsageRes = await callRpc('codexQuota.openUsage');
  assert.equal(openUsageRes.ok, true);
  assert.equal(usageOpened, 1);

  await callRpc('settings.set', { settings: { overviewCodexQuota: false } });
  const codexQuotaDisabled = await callRpc('codexQuota.read', { force: false });
  assert.equal(codexQuotaDisabled.codexQuota, null);

  const providersRes = await callRpc('beta.providersList');
  assert.deepEqual(providersRes.providers, []);
  assert.equal(providersRes.labManaged, true);

  const saveProviderRes = await callRpc('beta.providerSave', { name: 'x', protocol: 'openai', apiKey: 'sk-test' });
  assert.equal(saveProviderRes.ok, false);
  assert.equal(saveProviderRes.labManaged, true);

  const predictRes = await callRpc('beta.predictIntent', { turns: [] });
  assert.equal(predictRes.ok, false);
  assert.equal(predictRes.labManaged, true);

  for (const [method, payload] of [
    ['beta.ensureLoaded'], ['beta.translateThinking', { text: 'synthetic thought' }],
    ['beta.translateBatch', { items: ['synthetic command summary'] }],
    ['beta.abortTranslate'], ['beta.clearTranslateCache'],
  ]) {
    const reply = await callRpc(method, payload);
    assert.equal(reply.ok, false, method);
    assert.equal(reply.code, 'disabled', method);
    assert.equal(reply.labManaged, true, method);
  }

  const syncRes = await callRpc('sync.status');
  assert.equal(syncRes.ok, false);
  assert.equal(syncRes.enabled, false);
  assert.equal(syncRes.labManaged, true);
  const syncRunRes = await callRpc('sync.run', { forceSsh: true });
  assert.equal(syncRunRes.ok, false);
  assert.equal(syncRunRes.enabled, false);
  assert.equal(syncRunRes.labManaged, true);

  assert.equal(saved.webdavEnabled, false);
  const webdavSet = await callRpc('settings.set', { settings: { webdavEnabled: true } });
  assert.match(webdavSet.error, /AGY Lab 已停用 WebDAV 同步/);
  const webdav = await callRpc('webdav.status');
  assert.equal(webdav.enabled, false);
  assert.equal(webdav.labManaged, true);
  for (const [method, list] of [['acpSources.list', 'sources'], ['mods.list', 'mods']]) {
    const result = await callRpc(method);
    assert.deepEqual(result[list], [], method);
    assert.equal(result.labManaged, true, method);
  }
  assert.match((await callRpc('htmlPreview.register')).error, /AGY Lab 暂不支持/);
  for (const method of ['beta.enhancePrompt', 'beta.abortEnhance', 'beta.retitleConversation']) {
    const result = await callRpc(method);
    assert.equal(result.code, 'disabled', method);
    assert.equal(result.labManaged, true, method);
  }

  // Custom CSS persists strictly inside Lab's dataDir.
  const cssRes = await callRpc('customCss.set', { css: 'body { color: inherit; }' });
  assert.equal(cssRes.ok, true);
  assert.equal(cssRes.path, path.join(userData, 'powertools', 'custom.css'));

  // Execute just the pure prompt builder from the injected bundle, not the renderer UI.
  const promptBuilder = /const fallbackPath=isDefaultTheme[\s\S]+?(?=\n\s*const handleCopy=)/.exec(injectedSource)?.[0];
  assert.ok(promptBuilder, 'injected bundle must contain the CSS prompt builder');
  for (const lang of ['en', 'zh-CN', 'zh-TW']) {
    for (const cssPath of ['', cssRes.path]) {
      for (const activeTheme of ['default', 'morandi']) {
        const isDefaultTheme = activeTheme === 'default';
        const prompt = vm.runInNewContext(`${promptBuilder}\nbuildAgentCssPrompt()`, {
          cssPath, lang, activeTheme, isDefaultTheme, activeThemeMeta: null, themeDisplayName: theme => theme,
          text: (zh, en) => lang === 'en' ? en : zh,
        });
        assert.ok(prompt.includes(cssPath || (isDefaultTheme ? 'powertools/custom.css' : 'powertools/themes/morandi.css')), lang);
        assert.doesNotMatch(prompt, /~\/\.gemini|CUSTOM_CSS_AGENT\.md|Sidecar/, lang);
      }
    }
  }

  // Injected nativeSource bundle must parse cleanly as a single browser script (no colliding globals across IIFE modules).
  assert.doesNotThrow(() => new vm.Script(injectedSource, { filename: 'nativeSource.js' }));

  // Clean shutdown on will-quit.
  app.emit('will-quit');
});

test('bundled Powertools recognizes AGY Lab external models across overview, quota, pricing, context, and cache', async t => {
  if (!fs.existsSync(STAGED_POWERTOOLS)) {
    t.skip('build/source/agy-powertools is not staged locally');
    return;
  }
  const dir = makeTempDir(t);
  const fakeRenderer = path.join(dir, 'renderer.js');
  fs.writeFileSync(fakeRenderer, `
    var a1 = { defaultOpen: 1, matchTriggerWidth: 1, disableMobileSheet: 1, startDragTracking: 1,
      "popover-trigger-element": 1, arrowNavigable: 1, tooltipPlace: 1, secondaryAction: 1,
      "main-row-trigger": 1, CompactTooltipBaseUi: 1, lookupCustomModelInfo: 1,
      getStepRendererConfig: 1, onRenameClick: 1, CascadeConfigSchema: 1, createFileRoute: 1, _dirtyElements: 1 };
    var a2 = x => x.sourceTrajectoryStepInfo?.stepIndex;
  `);
  const bundledDir = path.join(dir, 'powertools');
  const { bundlePowertools } = await import(pathToFileURL(path.join(PROJECT_ROOT, 'scripts', 'powertools_bundle.mjs')).href);
  await bundlePowertools(STAGED_POWERTOOLS, fakeRenderer, bundledDir);

  const importLib = name => import(pathToFileURL(path.join(bundledDir, 'lib', name)).href);
  const { modelIdentity, resolveWeeklyQuotaWindow, summarizeRequests } = await importLib('dashboard.mjs');
  const { createQuotaTracker } = await importLib('quota.mjs');
  const { resolveModelQuotaGroup } = await importLib('account-helpers.mjs');
  const { shortModelName, modelContexts } = await importLib('context.mjs');
  const { shortSubagentModel } = await importLib('subagents.mjs');
  const { createPricingStore, estimateCost } = await importLib('pricing.mjs');
  const { usageDashboard } = await importLib('analytics.mjs');

  // 1. Clean external model identity (no ugly hyphen-glued middot, preserves provider & Fast tier, strips effort including None).
  assert.deepEqual(modelIdentity('gpt-6.2-sol · ChatGPT 订阅 (High)'), { id: 'gpt-6.2-sol · ChatGPT 订阅', effort: 'high' });
  assert.deepEqual(modelIdentity('gpt-6.2-sol · ChatGPT 订阅 Fast (None)'), { id: 'gpt-6.2-sol · ChatGPT 订阅 Fast', effort: 'none' });
  assert.deepEqual(modelIdentity('gpt-6.2-sol · api.openai.com (Low)'), { id: 'gpt-6.2-sol · api.openai.com', effort: 'low' });

  // 2. External models must NOT bind to Google's Claude/GPT quota pool or vanish from default weeklyQuota Overview.
  assert.equal(resolveModelQuotaGroup('gpt-6.2-sol · ChatGPT 订阅 (High)'), '');
  assert.equal(resolveModelQuotaGroup('claude-opus-5-5 · openrouter.ai (High)'), '');
  assert.equal(resolveModelQuotaGroup('Claude Opus 5.5 (High)'), 'claude');

  const now = Date.now();
  const mockAccount = {
    groups: [
      { displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.63, resetTimeMs: now + 3 * 86400000 }] },
      { displayName: 'Claude and GPT', buckets: [{ bucketId: 'claude-gpt-weekly', window: 'weekly', remainingFraction: 1, description: '', resetTimeMs: null }] },
    ],
  };
  const pricingDir = path.join(dir, 'pricing-store');
  const pricingStore = createPricingStore(pricingDir);
  const rates = pricingStore.get().rates;
  const reqs = [
    { id: 'r1', model: 'Gemini 4 Neon (High)', timestampMs: now - 3600000, status: 'success', inputTokens: 100000, cacheReadTokens: 0, outputTokens: 1000, retryErrors: [] },
    { id: 'r2', model: 'gpt-6.2-sol · ChatGPT 订阅 (High)', timestampMs: now - 1800000, status: 'success', inputTokens: 500000, cacheReadTokens: 1000000, outputTokens: 100000, retryErrors: [] },
    { id: 'r3', model: 'gpt-6.2-sol · ChatGPT 订阅 Fast (High)', timestampMs: now - 900000, status: 'success', inputTokens: 250000, cacheReadTokens: 0, outputTokens: 50000, retryErrors: [] },
  ].map(r => ({ ...r, costUsd: estimateCost(r, rates, { pricingMode: 'standard' }) }));

  // Pricing resolves verified OpenAI standard, Fast, Ultra Fast, and >272K long-context rates.
  // r2 has 1.5M prompt tokens (>272K) -> long-context tier ($4 / $0.20 / $15).
  assert.equal(reqs[1].costUsd, (500000 * 4 + 1000000 * 0.2 + 100000 * 15) / 1e6);
  // r3 is Fast mode with 250K prompt tokens (<=272K) -> Fast short-context tier ($4 / $0.20 / $20).
  assert.equal(reqs[2].costUsd, (250000 * 4 + 50000 * 20) / 1e6);
  // Short-context Standard gpt-6.2-sol (<=272K) -> $2 / $0.10 / $10.
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 (High)', inputTokens: 100000, cacheReadTokens: 100000, outputTokens: 50000 }, rates, { pricingMode: 'standard' }), (100000 * 2 + 100000 * 0.1 + 50000 * 10) / 1e6);
  // Fast mode >272K long-context -> $8 / $0.40 / $30.
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 Fast (High)', inputTokens: 100000, cacheReadTokens: 200000, outputTokens: 100000 }, rates, { pricingMode: 'standard' }), (100000 * 8 + 200000 * 0.4 + 100000 * 30) / 1e6);
  // Ultra Fast mode: GPT-6.2 Sol promo (3x through 2027-02-28) vs standard list (6x), and >272K long-context.
  const dec2026 = Date.parse('2026-12-06T12:00:00Z');
  const mar2027 = Date.parse('2027-03-02T12:00:00Z');
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)', timestampMs: dec2026, inputTokens: 100000, cacheReadTokens: 100000, outputTokens: 50000 }, rates, { pricingMode: 'promo' }), (100000 * 6 + 100000 * 0.3 + 50000 * 30) / 1e6);
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)', timestampMs: dec2026, inputTokens: 100000, cacheReadTokens: 100000, outputTokens: 50000 }, rates, { pricingMode: 'standard' }), (100000 * 12 + 100000 * 0.6 + 50000 * 60) / 1e6);
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)', timestampMs: mar2027, inputTokens: 100000, cacheReadTokens: 100000, outputTokens: 50000 }, rates, { pricingMode: 'promo' }), (100000 * 12 + 100000 * 0.6 + 50000 * 60) / 1e6);
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)', timestampMs: dec2026, inputTokens: 100000, cacheReadTokens: 200000, outputTokens: 100000 }, rates, { pricingMode: 'promo' }), (100000 * 12 + 200000 * 0.6 + 100000 * 45) / 1e6);
  assert.equal(estimateCost({ model: 'gpt-6.2-astra · ChatGPT 订阅 Ultra Fast (XHigh)', timestampMs: dec2026, inputTokens: 100000, cacheReadTokens: 0, outputTokens: 50000 }, rates, { pricingMode: 'promo' }), (100000 * 24 + 50000 * 120) / 1e6);
  assert.equal(estimateCost({ model: 'gpt-6.2-astra · ChatGPT 订阅 Fast (High)', inputTokens: 100000, cacheReadTokens: 0, outputTokens: 50000 }, rates, { pricingMode: 'standard' }), (100000 * 16 + 50000 * 80) / 1e6);
  // serviceTier fallback works even when model name does not carry Fast/Ultra Fast suffix.
  assert.equal(estimateCost({ model: 'gpt-6.2-sol', serviceTier: 'priority', inputTokens: 100000, cacheReadTokens: 0, outputTokens: 50000 }, rates, { pricingMode: 'standard' }), (100000 * 4 + 50000 * 20) / 1e6);
  assert.equal(estimateCost({
    model: 'gpt-5.2-2025-12-11 · ChatGPT 订阅 Fast (High)', inputTokens: 1e6,
  }, rates, { pricingMode: 'standard' }), 3.5);
  const ultra = { model: 'gpt-6.2-sol · ChatGPT 订阅 Ultra Fast', inputTokens: 100000 };
  assert.equal(estimateCost({
    ...ultra, timestampMs: Date.parse('2027-03-01T07:59:59Z'),
  }, rates, { pricingMode: 'promo' }), 0.6);
  assert.equal(estimateCost({
    ...ultra, timestampMs: Date.parse('2027-03-01T08:00:00Z'),
  }, rates, { pricingMode: 'promo' }), 1.2);
  // Verified gpt-6-sol cache read ($0.20), gpt-5.4-mini ($0.75/$0.075/$4.5), gpt-5.4-pro ($30/input/$180).
  assert.equal(estimateCost({ model: 'gpt-6-sol · api.openai.com (High)', inputTokens: 0, cacheReadTokens: 100000, outputTokens: 0 }, rates, { pricingMode: 'standard' }), 0.02);
  assert.equal(estimateCost({ model: 'gpt-5.4-mini · api.openai.com (Low)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, rates, { pricingMode: 'standard' }), 0.75);
  assert.equal(estimateCost({ model: 'gpt-5.4-pro · api.openai.com (High)', inputTokens: 100000, cacheReadTokens: 100000, outputTokens: 0 }, rates, { pricingMode: 'standard' }), 6);
  assert.equal(estimateCost({ model: 'anthropic/claude-opus-5-5 · openrouter.ai (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, rates, { pricingMode: 'standard' }), 4);
  // Unpriced custom models & genuinely unlisted tier variants stay null (tier guard blocks wrong fallback).
  assert.equal(estimateCost({ model: 'my-local-model · 127.0.0.1:8000 (Low)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 1e6 }, rates, { pricingMode: 'standard' }), null);
  assert.equal(estimateCost({ model: 'gpt-5.4-ultra · api.openai.com (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, rates, { pricingMode: 'standard' }), null);
  assert.equal(estimateCost({ model: 'gpt-6.2-sol-spark · api.openai.com (Low)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, rates, { pricingMode: 'standard' }), null);

  // Manual overrides: persist across reloads & pricing.refresh(), isolate by provider+speed, support custom unpriced models.
  const prevRatesRef = pricingStore.get().rates;
  pricingStore.setOverride({ model: 'gemini-4-neon', input: 3.5, output: 18, cache: 0.2 });
  pricingStore.setOverride({ model: 'gpt-6.2-sol · ChatGPT 订阅 Fast', input: 5, output: 25, cache: 0.3, cacheWrite: 6 });
  pricingStore.setOverride({ model: 'my-local-model · 127.0.0.1:8000', input: 0.5, output: 1.5, cache: null });
  const overriddenRates = pricingStore.get().rates;
  assert.notEqual(overriddenRates, prevRatesRef, 'override write must produce a fresh rates reference for cache invalidation');
  assert.equal(estimateCost({ model: 'Gemini 4 Neon (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, overriddenRates, { pricingMode: 'standard' }), 3.5);
  // Provider+speed scoped override does NOT clobber Standard or other providers, and uses flat custom numbers even >272K.
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 Fast (High)', inputTokens: 300000, cacheReadTokens: 100000, outputTokens: 100000 }, overriddenRates, { pricingMode: 'standard' }), (300000 * 5 + 100000 * 0.3 + 100000 * 25) / 1e6);
  assert.equal(estimateCost({ model: 'gpt-6.2-sol · ChatGPT 订阅 (High)', inputTokens: 100000, cacheReadTokens: 0, outputTokens: 0 }, overriddenRates, { pricingMode: 'standard' }), 0.2);
  assert.equal(estimateCost({
    model: 'gpt-6.2-sol · ChatGPT 订阅 (High)', serviceTier: 'priority', inputTokens: 1e6,
  }, overriddenRates, { pricingMode: 'standard' }), 5);
  pricingStore.setOverride({ model: 'gpt-6.2-sol · ChatGPT 订阅', input: 3, output: 12 });
  assert.equal(estimateCost({
    model: 'gpt-6.2-sol · ChatGPT 订阅 (High)', serviceTier: 'ultrafast', inputTokens: 100000,
  }, pricingStore.get().rates, { pricingMode: 'standard' }), 1.2);
  // Custom unpriced model with blank cache bills cached tokens at input rate; explicit cache: 0 bills at 0.
  assert.equal(estimateCost({ model: 'my-local-model · 127.0.0.1:8000 (Low)', inputTokens: 1e6, cacheReadTokens: 1e6, outputTokens: 1e6 }, overriddenRates, { pricingMode: 'standard' }), 2.5);
  pricingStore.setOverride({ model: 'my-local-model · 127.0.0.1:8000', input: 0.5, output: 1.5, cache: 0 });
  assert.equal(estimateCost({ model: 'my-local-model · 127.0.0.1:8000 (Low)', inputTokens: 1e6, cacheReadTokens: 1e6, outputTokens: 1e6 }, pricingStore.get().rates, { pricingMode: 'standard' }), 2);
  // User-added third-party API base model matches across providers, arbitrary vendor/ prefixes, and dated snapshots,
  // while provider-specific overrides win and distinct speed tiers stay isolated.
  pricingStore.setOverride({ model: 'kimi-k2', input: 0.6, output: 2.5, cache: 0.15 });
  pricingStore.setOverride({ model: 'kimi-k2 · openrouter.ai', input: 0.8, output: 3, cache: 0.2 });
  const thirdPartyRates = pricingStore.get().rates;
  const kimiBase = thirdPartyRates.find(r => r.custom && r.overrideKey === 'kimi-k2');
  const neonCustom = thirdPartyRates.find(r => r.custom && r.overrideKey === 'gemini-4-neon');
  assert.equal(kimiBase.hasDefault, false);
  assert.equal(neonCustom.hasDefault, true);
  assert.equal(estimateCost({ model: 'kimi-k2 · api.moonshot.cn (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, thirdPartyRates, { pricingMode: 'standard' }), 0.6);
  assert.equal(estimateCost({ model: 'moonshotai/kimi-k2 · api.together.xyz (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, thirdPartyRates, { pricingMode: 'standard' }), 0.6);
  assert.equal(estimateCost({ model: 'kimi-k2-0905 · api.moonshot.cn (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, thirdPartyRates, { pricingMode: 'standard' }), 0.6);
  assert.equal(estimateCost({ model: 'kimi-k2 · openrouter.ai (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, thirdPartyRates, { pricingMode: 'standard' }), 0.8);
  assert.equal(estimateCost({ model: 'kimi-k2-fast · api.moonshot.cn (High)', inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 }, thirdPartyRates, { pricingMode: 'standard' }), null);
  pricingStore.resetOverride({ model: 'kimi-k2' });
  assert.equal(pricingStore.get().rates.some(r => r.overrideKey === 'kimi-k2'), false);
  // Invalid overrides are rejected.
  assert.throws(() => pricingStore.setOverride({ model: 'gemini-4-neon', input: -1, output: 10 }), /有效数字/);
  assert.throws(() => pricingStore.setOverride({ model: '', input: 1, output: 2 }), /模型名称无效/);
  // Stale pricing.json external rows are ignored in favor of updated baseline, and refresh() preserves overrides cleanly.
  const staleDir = path.join(dir, 'stale-pricing');
  fs.mkdirSync(staleDir, { recursive: true });
  fs.writeFileSync(path.join(staleDir, 'pricing.json'), JSON.stringify({
    rates: [
      { model: 'gemini-4-neon', input: 3, cache: 0.15, output: 15 },
      { model: 'gpt-6-sol', input: 2, cache: 0.1, output: 10, external: true },
    ],
    checkedAt: '2026-12-01',
    status: 'live',
  }));
  const mockMd = '## Gemini 4 Neon {% id="gemini-4-neon" %}\n{% tab title="Standard" %}\n* Input price\n$3.00\n---\n* Output price\n$15.00\n---\n* Context caching price\n$0.15\n---\n{% /tab %}\n';
  const staleStore = createPricingStore(staleDir, {
    fetcher: async url => ({ ok: url.includes('aistudio'), status: 200, text: async () => mockMd }),
  });
  assert.equal(staleStore.get().rates.find(r => r.model === 'gpt-6-sol').cache, 0.2, 'stale external rate in pricing.json must be superseded by latest baseline');
  staleStore.setOverride({ model: 'gemini-4-neon', input: 9, output: 90, cache: 0.9 });
  const refreshed = await staleStore.refresh();
  assert.equal(refreshed.rates.find(r => r.model === 'gemini-4-neon').input, 9, 'refresh() must preserve user overrides');
  const savedOfficial = JSON.parse(fs.readFileSync(path.join(staleDir, 'pricing.json'), 'utf8'));
  assert.equal(savedOfficial.rates.find(r => r.model === 'gemini-4-neon').input, 3, 'pricing.json must keep clean official rate without custom override');
  assert.equal(savedOfficial.rates.some(r => r.external), false, 'pricing.json must not persist stale external baseline rows');
  staleStore.resetOverride({ model: 'gemini-4-neon' });
  assert.equal(staleStore.get().rates.find(r => r.model === 'gemini-4-neon').input, 3);
  pricingStore.resetOverride({ all: true });
  assert.equal(pricingStore.get().rates.some(r => r.custom), false);

  const weekly = resolveWeeklyQuotaWindow({ now, account: mockAccount, fetchedAtMs: now });
  const catalog = [
    { label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high' },
    { label: 'gpt-6.2-sol · ChatGPT 订阅 (High)', modelId: 'agy-ext-593d3f904c2b-high' },
  ];
  const summary = summarizeRequests(reqs, weekly, catalog);
  assert.equal(summary.requests.length, 3, 'all external GPT requests must appear in weeklyQuota overview');
  assert.equal(summary.models.some(m => m.id.startsWith('agy-ext-')), false, 'catalog must not emit phantom agy-ext-* ids');
  const gptRow = summary.models.find(m => m.id === 'gpt-6.2-sol · ChatGPT 订阅');
  assert.ok(gptRow && gptRow.requests === 1 && gptRow.cost > 0);

  // Even if ALL Google quota pools are unstarted (100%), external requests within 7 days still appear
  // and distribute across chart buckets rather than collapsing into bucket 0.
  const allUnstarted = resolveWeeklyQuotaWindow({
    now,
    fetchedAtMs: now,
    account: {
      groups: [
        { displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 1, description: '', resetTimeMs: null }] },
        { displayName: 'Claude and GPT', buckets: [{ bucketId: 'claude-gpt-weekly', window: 'weekly', remainingFraction: 1, description: '', resetTimeMs: null }] },
      ],
    },
  });
  assert.equal(allUnstarted.match(reqs[0]), false, 'untouched official Gemini stays excluded when unstarted');
  assert.equal(allUnstarted.match(reqs[1]), true, 'external model still matches within rolling 7-day window');
  const unstartedSummary = summarizeRequests([
    { ...reqs[1], id: 'u1', timestampMs: now - 5 * 86400000 },
    { ...reqs[1], id: 'u2', timestampMs: now - 1 * 86400000 },
  ], allUnstarted, []);
  const nonZeroBuckets = unstartedSummary.points.map((p, i) => (p.requests > 0 ? i : -1)).filter(i => i >= 0);
  assert.equal(nonZeroBuckets.length, 2, 'external requests in unstarted weeklyQuota must spread across 7-day buckets');

  // 3. Google quota tracker must not count external GPT tokens toward Google Claude/GPT bucket estimates.
  const tracker = createQuotaTracker(path.join(dir, 'quota-dir'));
  const observed = tracker.observe(
    [{ displayName: 'Claude and GPT', buckets: [{ bucketId: 'claude-gpt-weekly', window: 'weekly', remainingFraction: 0.9, resetTimeMs: now + 5 * 86400000 }] }],
    [reqs[1]],
    rates,
    now,
    'user@example.com',
  );
  assert.equal(observed.estimates[0].observedRequests, 0, 'external GPT requests must not pollute Google Claude/GPT quota estimate');

  // 4. Short names (including Ultra Fast), multi-provider disambiguation, and same-provider Planner+Executor compactness.
  assert.equal(shortModelName('gpt-6.2-sol · ChatGPT 订阅 (High)'), 'gpt-6.2-sol');
  assert.equal(shortModelName('gpt-6.2-sol · ChatGPT 订阅 Fast (High)'), 'gpt-6.2-sol Fast');
  assert.equal(shortModelName('gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)'), 'gpt-6.2-sol Ultra Fast');
  assert.equal(shortSubagentModel('gpt-6.2-sol · ChatGPT 订阅 (High)'), 'GPT-6.2-SOL');
  assert.equal(shortSubagentModel('gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)'), 'GPT-6.2-SOL ULTRA FAST');
  const ctxSingle = modelContexts([
    { modelName: 'Gemini 4 Neon (High)', role: 'planner', providerInputTokens: 100000, context: { maxTokens: 512000 }, stepIndices: [1] },
    { modelName: 'gpt-6.2-sol · ChatGPT 订阅 (High)', role: 'execution', providerInputTokens: 80000, context: { maxTokens: 512000 }, stepIndices: [2] },
  ]);
  assert.equal(ctxSingle.models[1].shortName, 'gpt-6.2-sol');
  const ctxSameProviderRoles = modelContexts([
    { modelName: 'gpt-6.2-sol · ChatGPT 订阅 (High)', role: 'planner', providerInputTokens: 100000, context: { maxTokens: 512000 }, stepIndices: [1] },
    { modelName: 'gpt-6.2-sol · ChatGPT 订阅 (Medium)', role: 'execution', providerInputTokens: 80000, context: { maxTokens: 512000 }, stepIndices: [2] },
  ]);
  assert.equal(ctxSameProviderRoles.models[0].shortName, 'gpt-6.2-sol');
  assert.equal(ctxSameProviderRoles.models[1].shortName, 'gpt-6.2-sol');
  const ctxMultiProvider = modelContexts([
    { modelName: 'gpt-6.2-sol · ChatGPT 订阅 (High)', role: 'execution', providerInputTokens: 80000, context: { maxTokens: 512000 }, stepIndices: [1] },
    { modelName: 'gpt-6.2-sol · api.openai.com (Low)', role: 'execution', providerInputTokens: 60000, context: { maxTokens: 512000 }, stepIndices: [2] },
  ]);
  assert.equal(ctxMultiProvider.models.length, 2);
  assert.equal(ctxMultiProvider.models[0].shortName, 'gpt-6.2-sol · ChatGPT 订阅');
  assert.equal(ctxMultiProvider.models[1].shortName, 'gpt-6.2-sol · api.openai.com');

  // 5. analytics.mjs cache writes into Lab userData/powertools and ignores external ANTIGRAVITY_CLI_DATA_DIR.
  const userData = path.join(dir, 'lab-ud');
  const appDataDir = path.join(userData, 'gemini', 'agy-lab');
  const ptDataDir = path.join(userData, 'powertools');
  const externalCliDir = path.join(dir, 'external-cli');
  fs.mkdirSync(path.join(appDataDir, 'conversations'), { recursive: true });
  fs.mkdirSync(ptDataDir, { recursive: true });
  fs.mkdirSync(path.join(externalCliDir, 'conversations'), { recursive: true });
  const prevPaths = globalThis.__agyLabPowertoolsPaths;
  const prevCliEnv = process.env.ANTIGRAVITY_CLI_DATA_DIR;
  globalThis.__agyLabPowertoolsPaths = { userDataDir: userData, appDataDir, dataDir: ptDataDir };
  process.env.ANTIGRAVITY_CLI_DATA_DIR = externalCliDir;
  t.after(() => {
    if (prevPaths === undefined) delete globalThis.__agyLabPowertoolsPaths;
    else globalThis.__agyLabPowertoolsPaths = prevPaths;
    if (prevCliEnv === undefined) delete process.env.ANTIGRAVITY_CLI_DATA_DIR;
    else process.env.ANTIGRAVITY_CLI_DATA_DIR = prevCliEnv;
  });
  usageDashboard(appDataDir, { force: true });
  assert.equal(fs.existsSync(path.join(appDataDir, 'plugin_data', 'agy-powertools')), false, 'analytics must not write into pruned plugin_data/');
  assert.equal(fs.existsSync(path.join(externalCliDir, 'plugin_data')), false, 'analytics must not scan or write external ANTIGRAVITY_CLI_DATA_DIR');

  // 6. resolveSystemLocale skips Linux C.UTF-8 / POSIX and falls back to app.getLocale().
  const { resolveSystemLocale } = require('../lab/powertools.cjs');
  assert.equal(resolveSystemLocale({ getPreferredSystemLanguages: () => ['C.UTF-8', 'C'], getLocale: () => 'zh-CN' }), 'zh-CN');
  assert.equal(resolveSystemLocale({ getPreferredSystemLanguages: () => ['zh-Hans-CN', 'en-CN'], getLocale: () => 'en-US' }), 'zh-Hans-CN');
});
