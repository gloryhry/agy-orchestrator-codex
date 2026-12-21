'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const FAKE_RENDERER = `
  var a1 = { defaultOpen: 1, matchTriggerWidth: 1, disableMobileSheet: 1, startDragTracking: 1,
    "popover-trigger-element": 1, arrowNavigable: 1, tooltipPlace: 1, secondaryAction: 1,
    "main-row-trigger": 1, CompactTooltipBaseUi: 1, lookupCustomModelInfo: 1,
    getStepRendererConfig: 1, onRenameClick: 1, CascadeConfigSchema: 1, createFileRoute: 1, _dirtyElements: 1 };
  var a2 = x => x.sourceTrajectoryStepInfo?.stepIndex;
`;

function findStagedPowertools() {
  for (const rel of ['build/source/agy-powertools', 'build/source/agy-powertools-2.20.9-verified', 'build/source/agy-powertools-2.20.5-verified']) {
    const dir = path.join(PROJECT_ROOT, rel);
    if (fs.existsSync(path.join(dir, 'lib', 'native-host.mjs'))) return dir;
  }
  return null;
}

function makeSandbox({ lang = 'en', apiLanguage = 'en', labManaged = true, initialSettings = {} } = {}) {
  const observers = [];
  const htmlEl = {
    lang,
    isConnected: true,
    getAttribute(name) { return name === 'lang' ? this.lang : null; },
  };
  const textNode = {
    nodeType: 3,
    nodeValue: 'Settings',
    isConnected: true,
    parentElement: null,
  };
  const textWrapper = {
    nodeType: 1,
    tagName: 'SPAN',
    isConnected: true,
    parentElement: null,
    childNodes: [textNode],
    children: [],
    childElementCount: 0,
    closest() { return null; },
    matches() { return false; },
    querySelectorAll() { return []; },
  };
  textNode.parentElement = textWrapper;
  const bodyEl = {
    nodeType: 1,
    tagName: 'BODY',
    isConnected: true,
    parentElement: htmlEl,
    childNodes: [textWrapper],
    children: [textWrapper],
    childElementCount: 1,
    closest() { return null; },
    matches() { return false; },
    querySelectorAll() { return []; },
  };
  textWrapper.parentElement = bodyEl;

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.observed = [];
      this.active = false;
      this.id = observers.length;
      observers.push(this);
    }
    observe(target, options) {
      this.observed.push({ target, options });
      this.active = true;
    }
    disconnect() {
      this.active = false;
    }
    takeRecords() { return []; }
  }

  const storage = new Map();
  let currentApiLanguage = apiLanguage;
  const documentObj = {
    documentElement: htmlEl,
    body: bodyEl,
    createTreeWalker(root) {
      const nodes = [];
      if (root === bodyEl) {
        for (const child of root.childNodes) {
          if (child.nodeType === 3) nodes.push(child);
          else if (child.childNodes) for (const sub of child.childNodes) if (sub.nodeType === 3) nodes.push(sub);
        }
      }
      let i = 0;
      return { nextNode: () => nodes[i++] || null };
    },
    querySelectorAll() { return []; },
  };
  const sandbox = {
    __agyLabManaged: labManaged,
    __agyInitialSettings: { language: 'zh-CN', enabled: true, localizeHostUi: true, ...initialSettings },
    __agyLanguages: { 'zh-CN': '简体中文', 'zh-TW': '繁體中文', en: 'English' },
    __agyToZhTw: text => String(text || '').replaceAll('设置', '設定'),
    document: documentObj,
    MutationObserver: FakeMutationObserver,
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
    },
    console,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;
  if (apiLanguage !== undefined) {
    sandbox.chrome = { i18n: { getUILanguage: () => currentApiLanguage } };
  }
  const win = sandbox;
  const context = vm.createContext(sandbox);

  function setHtmlLang(next) {
    htmlEl.lang = next;
    for (const obs of [...observers]) {
      const watchingHtml = obs.observed.some(entry => entry.target === htmlEl && entry.options?.attributeFilter?.includes('lang'));
      if (watchingHtml && obs.active) obs.callback([{ type: 'attributes', target: htmlEl, attributeName: 'lang' }]);
    }
  }

  function setApiLanguage(next) {
    currentApiLanguage = next;
  }

  function bodyObserver() {
    return observers.find(obs => obs.observed.some(entry => entry.target === sandbox.document && entry.options?.childList))
      || null;
  }

  function langObserver() {
    return observers.find(obs => obs.observed.some(entry => entry.target === htmlEl && entry.options?.attributeFilter?.includes('lang')))
      || null;
  }

  return { context, win, htmlEl, textNode, storage, observers, setHtmlLang, setApiLanguage, bodyObserver, langObserver };
}

async function bundlePowertoolsForTests(t) {
  const source = findStagedPowertools();
  if (!source) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-powertools-i18n-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeRenderer = path.join(dir, 'renderer.js');
  fs.writeFileSync(fakeRenderer, FAKE_RENDERER);
  const outputDir = path.join(dir, 'bundled');
  const { bundlePowertools } = await import(pathToFileURL(path.join(PROJECT_ROOT, 'scripts', 'powertools_bundle.mjs')).href);
  await bundlePowertools(source, fakeRenderer, outputDir);
  return { source, outputDir };
}

test('Powertools native-i18n yields to native non-English UI while preserving panel language', async t => {
  const bundled = await bundlePowertoolsForTests(t);
  if (!bundled) return t.skip('No local Powertools source found');
  const i18nSource = fs.readFileSync(path.join(bundled.outputDir, 'lib', 'native-i18n.js'), 'utf8');

  // 1. English / legacy mode: host UI translates normally and observes DOM.
  {
    const sb = makeSandbox({ lang: 'en', apiLanguage: 'en', labManaged: true });
    vm.runInContext(i18nSource, sb.context);
    assert.equal(sb.win.__agyI18n.isNativeLocalized(), false);
    assert.equal(sb.win.__agyLocalization.language, 'zh-CN');
    assert.equal(sb.textNode.nodeValue, '设置');
    assert.equal(sb.bodyObserver()?.active, true);
    assert.equal(sb.win.__agyI18n.uiText('语言', 'Language', 'zh-CN'), '语言');
  }

  // 2. Native non-English locale already active: no host DOM translation or observer, panel language stays usable.
  for (const [lang, api] of [['zh-CN', 'zh-CN'], ['en', 'ja']]) {
    const sb = makeSandbox({ lang, apiLanguage: api, labManaged: true });
    vm.runInContext(i18nSource, sb.context);
    assert.equal(sb.win.__agyI18n.isNativeLocalized(), true, `native localized for lang=${lang}, api=${api}`);
    assert.equal(sb.win.__agyLocalization.language, 'en');
    assert.equal(sb.textNode.nodeValue, 'Settings', 'must not translate host DOM when native locale active');
    assert.equal(sb.bodyObserver(), null, 'must not attach DOM observer when native locale active');
    assert.equal(sb.win.__agyI18n.uiText('语言', 'Language', 'zh-CN'), '语言');
  }

  // 3. Non-Lab mode: isNativeLocalized always false.
  {
    const sb = makeSandbox({ lang: 'zh-CN', apiLanguage: 'zh-CN', labManaged: false });
    vm.runInContext(i18nSource, sb.context);
    assert.equal(sb.win.__agyI18n.isNativeLocalized(), false);
  }

  // 4. Async transition en -> zh-CN -> en preserves requested language and subscribers.
  {
    const sb = makeSandbox({ lang: 'en', apiLanguage: 'en', labManaged: true });
    vm.runInContext(i18nSource, sb.context);
    assert.equal(sb.textNode.nodeValue, '设置');
    assert.equal(sb.win.__agyLocalization.language, 'zh-CN');
    const seen = [];
    const off = sb.win.__agyLocalization.onNativeLocaleChange(active => seen.push(active));

    sb.setHtmlLang('zh-CN');
    assert.deepEqual(seen, [true]);
    assert.equal(sb.win.__agyLocalization.language, 'en');
    assert.equal(sb.textNode.nodeValue, 'Settings');
    assert.equal(sb.bodyObserver()?.active, false);

    // Calling apply('zh-TW', true) while yielded persists user choice without touching host DOM.
    sb.win.__agyLocalization.apply('zh-TW', true);
    assert.equal(sb.storage.get('agy-powertools-language'), 'zh-TW');
    assert.equal(sb.win.__agyLocalization.language, 'en');
    assert.equal(sb.textNode.nodeValue, 'Settings');

    // Fallback to English activates the remembered requested language 'zh-TW'.
    sb.setHtmlLang('en');
    assert.deepEqual(seen, [true, false]);
    assert.equal(sb.win.__agyLocalization.language, 'zh-TW');
    assert.equal(sb.textNode.nodeValue, '設定');
    assert.equal(sb.bodyObserver()?.active, true);

    const langObs = sb.langObserver();
    assert.ok(langObs);
    off();
    sb.win.__agyLocalization.dispose();
    assert.equal(langObs.active, false);
  }

  // 5. Explicit localizeHostUi: false still keeps host UI in English when native UI is English.
  {
    const sb = makeSandbox({ lang: 'en', apiLanguage: 'en', labManaged: true, initialSettings: { localizeHostUi: false } });
    vm.runInContext(i18nSource, sb.context);
    assert.equal(sb.win.__agyLocalization.language, 'en');
    assert.equal(sb.textNode.nodeValue, 'Settings');
  }
});

test('Powertools native-ui native context menu yields to native localization', async t => {
  const bundled = await bundlePowertoolsForTests(t);
  if (!bundled) return t.skip('No local Powertools source found');
  const uiSource = fs.readFileSync(path.join(bundled.outputDir, 'lib', 'native-ui.js'), 'utf8');
  const hooks = uiSource.match(/const readNativeHook = [\s\S]+?(?=    const menuName=)/)?.[0];
  const localize = uiSource.match(/const nativeContextMenuName = [\s\S]+?(?=    let activeFileMenuCleanup)/)?.[0];
  assert.ok(hooks && localize, 'native-ui menu localization slice should still exist');

  const context = vm.createContext({ console });
  context.__agyScopeHooks = {
    nativeMenu: (items, done) => [items, done],
  };
  context.__agyNativeBindings = {
    names: { nativeContextMenu: 'nativeMenu' },
  };
  context.options = { enabled: true, localizeHostUi: true, language: 'zh-CN' };
  context.__agyI18n = { t: text => (text === 'Copy' ? '复制' : text), isNativeLocalized: () => false };
  vm.runInContext(hooks + localize, context);
  const done = () => {};
  const items = [{ label: 'Edit', items: [{ label: 'Copy', action: done }] }];
  const [localizedItems, localizedDone] = context.__agyScopeHooks.nativeMenu(items, done);
  assert.equal(localizedItems[0].items[0].label, '复制');
  assert.equal(localizedItems[0].items[0].action, done);
  assert.equal(localizedDone, done);

  context.__agyI18n.isNativeLocalized = () => true;
  assert.equal(context.__agyScopeHooks.nativeMenu(items, done)[0], items);
});

test('bundled Powertools i18n files parse cleanly and contain Lab guards', async t => {
  const bundled = await bundlePowertoolsForTests(t);
  if (!bundled) return t.skip('No local Powertools source found');
  const files = ['native-i18n.js', 'native-ui.js', 'native-panels.js'];
  for (const name of files) {
    const source = fs.readFileSync(path.join(bundled.outputDir, 'lib', name), 'utf8');
    assert.doesNotThrow(() => new vm.Script(source, { filename: name }), `${name} must parse cleanly`);
  }
  const panelsSource = fs.readFileSync(path.join(bundled.outputDir, 'lib', 'native-panels.js'), 'utf8');
  assert.match(panelsSource, /__agyLabManaged&&globalThis\.__agyI18n\?\.isNativeLocalized\?\.\(\)/);
  const hostModule = await import(pathToFileURL(path.join(bundled.outputDir, 'lib', 'native-host.mjs')).href);
  assert.equal(typeof hostModule.swarmI18nSource, 'function');
  const dataDir = path.join(bundled.outputDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const prevPaths = globalThis.__agyLabPowertoolsPaths;
  globalThis.__agyLabPowertoolsPaths = { dataDir };
  try {
    const swarmSrc = hostModule.swarmI18nSource({ enabled: true, language: 'zh-CN', localizeHostUi: true }, { dataDir });
    assert.match(swarmSrc, /globalThis\.__agyLabManaged=true;/);
  } finally {
    if (prevPaths === undefined) delete globalThis.__agyLabPowertoolsPaths;
    else globalThis.__agyLabPowertoolsPaths = prevPaths;
  }
});


test('Powertools worked labels and tooltips yield to native locale and restore only Lab-written values', async t => {
  const bundled = await bundlePowertoolsForTests(t);
  if (!bundled) return t.skip('No local Powertools source found');
  const uiSource = fs.readFileSync(path.join(bundled.outputDir, 'lib', 'native-ui.js'), 'utf8');
  const restore = uiSource.match(/function restoreLabel[\s\S]+?function restoreLabels\([\s\S]+?\n    \}/)?.[0]
    || uiSource.match(/function restoreLabels\(\) \{[\s\S]+?\n    \}/)?.[0];
  const startIdx = uiSource.indexOf('const { trigger: nativeWorked, label, extraUpdateSpans } = worked;');
  const endIdx = uiSource.indexOf('renderRoot(response, response, response.firstChild, response,', startIdx);
  const snippet = uiSource.slice(startIdx, endIdx);
  assert.ok(restore && startIdx >= 0 && endIdx > startIdx && (snippet.includes('renderedTooltip') || snippet.includes('appliedTooltip')));
  assert.ok(!snippet.includes('if (label && !nativeLocalized)'));
  function attrElement(attrs = {}) {
    return {
      attrs: { ...attrs },
      isConnected: true,
      getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; },
      setAttribute(name, value) { this.attrs[name] = String(value); },
      removeAttribute(name) { delete this.attrs[name]; },
    };
  }
  const trigger = attrElement({ 'data-tooltip-id': 'host-tip' });
  const label = { isConnected: true, textContent: 'Worked for 2s' };
  const extra = { isConnected: true, textContent: '3 updates' };
  const responseNode = { isConnected: true };
  const context = vm.createContext({
    response: responseNode,
    worked: { trigger, label, extraUpdateSpans: [extra] },
    nativeLocalized: false,
    changedLabels: new Map(),
    tooltipId: 'lab-tip',
    turn: { durationMs: 2000 },
    formatWorkedLabel: () => '用时 2s',
    renderRoot() {},
  });
  vm.runInContext(restore + '\nfunction applyWorked() {' + snippet + '\n}', context);
  context.applyWorked();
  assert.equal(label.textContent, '用时 2s');
  assert.equal(extra.textContent, '');
  assert.equal(trigger.getAttribute('data-tooltip-id'), 'lab-tip');
  context.restoreLabels();
  assert.equal(label.textContent, 'Worked for 2s');
  assert.equal(extra.textContent, '3 updates');
  assert.equal(trigger.getAttribute('data-tooltip-id'), 'host-tip');

  // Host rewrites the value before restore: do not overwrite the newer host value.
  context.applyWorked();
  label.textContent = '作業時間 2秒';
  trigger.setAttribute('data-tooltip-id', 'native-tip');
  context.restoreLabels();
  assert.equal(label.textContent, '作業時間 2秒');
  assert.equal(trigger.getAttribute('data-tooltip-id'), 'native-tip');

  // Native locale suppresses text edits but still tracks and restores the timing tooltip.
  context.nativeLocalized = true;
  label.textContent = '作業時間 2秒';
  trigger.setAttribute('data-tooltip-id', 'host-tip');
  context.applyWorked();
  assert.equal(label.textContent, '作業時間 2秒');
  assert.equal(trigger.getAttribute('data-tooltip-id'), 'lab-tip');
  context.nativeLocalized = false;
  context.restoreLabels();
  assert.equal(label.textContent, '作業時間 2秒');
  assert.equal(trigger.getAttribute('data-tooltip-id'), 'host-tip');
});
