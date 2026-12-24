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

test('Powertools native-i18n maps built-in locales and bridges 2.41.x vs 2.42.0+ controllers', async t => {
  const bundled = await bundlePowertoolsForTests(t);
  if (!bundled) return t.skip('No local Powertools source found');
  const i18nSource = fs.readFileSync(path.join(bundled.outputDir, 'lib', 'native-i18n.js'), 'utf8');
  const supported = {
    'zh-CN': '简体中文', 'zh-TW': '繁體中文', en: 'English', fr: 'Français',
    ja: '日本語', ko: '한국어', de: 'Deutsch', es: 'Español', ru: 'Русский',
    vi: 'Tiếng Việt', 'pt-BR': 'Português (Brasil)', tr: 'Türkçe', th: 'ไทย',
  };

  // 1. 2.41.x mode: controller present without setLocale -> host DOM always yields (even on en), no control bridge.
  {
    const sb = makeSandbox({ lang: 'en', apiLanguage: 'en', labManaged: true });
    sb.win.__agyLanguages = supported;
    sb.win.__agyLabNativeI18n = { locale: 'en' };
    vm.runInContext(i18nSource, sb.context);
    assert.equal(sb.win.__agyI18n.isNativeI18nManaged(), true);
    assert.equal(sb.win.__agyI18n.hasNativeI18nControl(), false);
    assert.equal(sb.win.__agyI18n.isNativeLocalized(), true);
    assert.equal(sb.win.__agyLocalization.language, 'en');
    assert.equal(sb.textNode.nodeValue, 'Settings');
    assert.equal(sb.bodyObserver(), null);

    const map = sb.win.__agyI18n.mapNativeLanguage;
    assert.equal(map('zh'), 'zh-CN');
    assert.equal(map('zh-CN'), 'zh-CN');
    assert.equal(map('zh-SG'), 'zh-CN');
    assert.equal(map('zh-Hans-CN'), 'zh-CN');
    assert.equal(map('zh-TW'), 'zh-TW');
    assert.equal(map('zh-HK'), 'zh-TW');
    assert.equal(map('zh-Hant-MO'), 'zh-TW');
    assert.equal(map('es-419'), 'es');
    assert.equal(map('pt-BR'), 'pt-BR');
    assert.equal(map('pt-PT'), 'en');
    assert.equal(map('ja-JP'), 'ja');
    assert.equal(map('en-XA'), 'en');
    assert.equal(map('pl'), 'en');
    assert.equal(map(''), 'en');
  }

  // 2. 2.42.0+ mode: controller exposes all official supportedLocales + setLocale/subscribe/getLocaleSnapshot.
  {
    const officialLocales = 'en en-XA fr de it zh-CN zh-TW vi ko ja pt-BR es ru id th tr hi es-419 bn pl nl fil uk ms ro sv si cs fi uz kk'.split(' ');
    let snapshot = { locale: 'zh-TW', preference: 'zh-TW' };
    const sb = makeSandbox({ lang: 'en', apiLanguage: 'en', labManaged: true });
    sb.win.__agyLanguages = supported;
    sb.win.chrome.i18n.getMessage = id => (id === '7158474452023953560' ? 'System default' : '');
    sb.win.__agyLabNativeI18n = {
      supportedLocales: officialLocales,
      getLocaleSnapshot: () => snapshot,
      setLocale: async () => true,
      subscribe: () => () => {},
    };
    vm.runInContext(i18nSource, sb.context);
    assert.equal(sb.win.__agyI18n.isNativeI18nManaged(), true);
    assert.equal(sb.win.__agyI18n.hasNativeI18nControl(), true);
    assert.equal(sb.win.__agyI18n.isNativeLocalized(), true);
    assert.equal(sb.win.__agyI18n.nativePanelLanguage(), 'zh-TW');
    assert.equal(sb.textNode.nodeValue, 'Settings');
    assert.equal(sb.bodyObserver(), null);

    const realLocales = sb.win.__agyI18n.nativeSupportedLocales();
    assert.equal(realLocales.length, 30);
    assert.ok(!realLocales.includes('en-XA'));
    const items = sb.win.__agyI18n.nativeLanguageItems('跟随系统');
    assert.equal(items.length, 31);
    assert.deepEqual(Array.from(items[0]), ['auto', 'System default']);
    const itemMap = new Map(items);
    assert.equal(itemMap.get('zh-CN'), '简体中文');
    assert.equal(itemMap.get('zh-TW'), '繁體中文');
    assert.equal(itemMap.get('it'), 'Italiano');
    assert.equal(itemMap.get('pl'), 'Polski');
    assert.equal(itemMap.get('es-419'), 'Español latinoamericano');
    assert.equal(itemMap.get('uk'), 'Українська');
    assert.equal(itemMap.get('fil'), 'Filipino');

    sb.win.chrome.i18n.getMessage = () => '';
    assert.deepEqual(Array.from(sb.win.__agyI18n.nativeLanguageItems('跟随系统')[0]), ['auto', '跟随系统']);

    snapshot = { locale: 'zh-CN', preference: null };
    assert.equal(sb.win.__agyI18n.nativeLanguageValue(), 'auto');
    assert.equal(sb.win.__agyI18n.nativeLocaleStateKey(), 'auto|zh-CN');

    snapshot = { locale: 'pl', preference: 'pl' };
    assert.equal(sb.win.__agyI18n.nativeLanguageValue(), 'pl');
    assert.equal(sb.win.__agyI18n.nativeLocaleStateKey(), 'pl|pl');

    snapshot = { locale: 'fr', preference: 'pl' };
    assert.equal(sb.win.__agyI18n.nativeLanguageValue(), 'fr');

    snapshot = { locale: 'en-XA', preference: null };
    assert.equal(sb.win.__agyI18n.nativeLanguageValue(), 'en-XA');
    const pseudoItems = sb.win.__agyI18n.nativeLanguageItems('跟随系统');
    assert.deepEqual(Array.from(pseudoItems[pseudoItems.length - 1]), ['en-XA', 'English (Pseudo-Accents)']);
  }
});

test('Powertools native-panels and native-ui bridge language selection to official controller', async t => {
  const bundled = await bundlePowertoolsForTests(t);
  if (!bundled) return t.skip('No local Powertools source found');
  const panelsSource = fs.readFileSync(path.join(bundled.outputDir, 'lib', 'native-panels.js'), 'utf8');
  const langStart = panelsSource.indexOf("{\n              id:'language',");
  const langEnd = panelsSource.indexOf("\n            {\n              id:'fontSize'", langStart);
  const sectionEnd = langEnd > langStart ? langEnd : panelsSource.indexOf(']),', langStart) + 3;
  assert.ok(langStart >= 0 && sectionEnd > langStart, 'language rows slice should exist in native-panels.js');
  const rowSource = panelsSource.slice(langStart, sectionEnd).replace(/\],\s*$/, '').replace(/,\s*$/, '');

  function evalRows({ managed, nativeLocalized, control, setLocale, envChange, optionsLanguage = 'zh-CN', languageValue = optionsLanguage, languageItems }) {
    const ctx = vm.createContext({
      globalThis: {
        __agyLabManaged: managed,
        __agyLanguages: { 'zh-CN': '简体中文', 'zh-TW': '繁體中文', en: 'English' },
        __agyI18n: {
          hasNativeI18nControl: () => control,
          isNativeLocalized: () => nativeLocalized,
          nativeLanguageValue: () => languageValue,
          nativeLanguageItems: fallback => languageItems || [['auto', fallback]],
        },
        __agyLabNativeI18n: control ? { setLocale } : undefined,
      },
      t: s => s,
      text: (zh, en) => en,
      h: (type, props) => ({ type, props }),
      UP: 'UP',
      Select: 'Select',
      toggle: (id, label) => ({ id, label }),
      options: { language: optionsLanguage },
      env: { change: envChange },
    });
    return vm.runInContext(`[${rowSource}].map(row => ({ id: row.id, render: () => row.render().map(item => ({ type: item.type, props: { ...item.props, rightElement: item.props.rightElement ? { type: item.props.rightElement.type, props: { ...item.props.rightElement.props, items: Array.from(item.props.rightElement.props.items, pair => Array.from(pair)) } } : undefined } })) }))`, ctx);
  }

  // 2.42.0+ controlled bridge: exposes all official languages + auto, maps auto to null setLocale, hides localizeHostUi.
  {
    const setCalls = [];
    const envCalls = [];
    const officialItems = [
      ['auto', 'System default'],
      ['en', 'English'],
      ['pl', 'Polski'],
      ['es-419', 'Español latinoamericano'],
    ];
    const rows = evalRows({
      managed: true, nativeLocalized: true, control: true,
      setLocale: lang => setCalls.push(lang),
      envChange: patch => envCalls.push(patch),
      languageValue: 'auto',
      languageItems: officialItems,
    });
    assert.deepEqual(Array.from(rows, r => r.id), ['language']);
    const rendered = rows[0].render()[0];
    assert.match(rendered.props.description, /Synced with Antigravity built-in language pack/);
    const selectProps = rendered.props.rightElement.props;
    assert.equal(selectProps.value, 'auto');
    assert.equal(selectProps.preserveValueText, true);
    assert.deepEqual(Array.from(selectProps.items, pair => Array.from(pair)), officialItems);
    selectProps.onChange('auto');
    selectProps.onChange('pl');
    selectProps.onChange('es-419');
    assert.deepEqual(setCalls, [null, 'pl', 'es-419']);
    assert.deepEqual(envCalls, []);
  }

  // 2.41.x managed without setLocale: hides localizeHostUi, keeps panel-only env.change.
  {
    const envCalls = [];
    const rows = evalRows({
      managed: true, nativeLocalized: true, control: false,
      setLocale: () => {},
      envChange: patch => envCalls.push(patch),
    });
    assert.deepEqual(Array.from(rows, r => r.id), ['language']);
    const rendered = rows[0].render()[0];
    assert.equal(rendered.props.description, 'Switch display language for AGY Lab UI.');
    const selectProps = rendered.props.rightElement.props;
    assert.equal(selectProps.value, 'zh-CN');
    assert.equal(selectProps.preserveValueText, false);
    assert.deepEqual(Array.from(selectProps.items, pair => Array.from(pair)), [['zh-CN', '简体中文'], ['zh-TW', '繁體中文'], ['en', 'English']]);
    selectProps.onChange('zh-TW');
    assert.deepEqual(Array.from(envCalls, item => ({ ...item })), [{ language: 'zh-TW' }]);
  }

  // Verify native-ui.js acceptSettings + subscribe + polling alignment without feedback loop.
  const uiSource = fs.readFileSync(path.join(bundled.outputDir, 'lib', 'native-ui.js'), 'utf8');
  assert.match(uiSource, /if \(globalThis\.__agyI18n\?\.hasNativeI18nControl\?\.\(\)\) merged\.language = globalThis\.__agyI18n\.nativePanelLanguage\(\);/);
  assert.match(uiSource, /const bridgedLang = globalThis\.__agyI18n\?\.hasNativeI18nControl\?\.\(\) \? globalThis\.__agyI18n\.nativePanelLanguage\(\) : null;/);
  const bootStart = uiSource.indexOf('function syncNativePanelLanguage()');
  const bootEnd = uiSource.indexOf('\n    try { applyOptions', bootStart);
  assert.ok(bootStart >= 0 && bootEnd > bootStart, 'syncNativePanelLanguage block should exist');
  const bootSnippet = uiSource.slice(bootStart, bootEnd);
  const acceptStart = uiSource.indexOf('async function acceptSettings(');
  const acceptEnd = uiSource.indexOf('const safetyChanged =', acceptStart);
  assert.ok(acceptStart >= 0 && acceptEnd > acceptStart, 'acceptSettings header should exist');
  const acceptHead = uiSource.slice(acceptStart, acceptEnd);

  const powertoolsLangs = new Set(['zh-CN', 'zh-TW', 'en', 'fr', 'ja', 'ko', 'de', 'es', 'ru', 'vi', 'pt-BR', 'tr', 'th']);
  const mapPanel = locale => {
    if (powertoolsLangs.has(locale)) return locale;
    const base = String(locale || '').toLowerCase().split(/[-_]/)[0];
    return [...powertoolsLangs].find(code => code.toLowerCase() === base) || 'en';
  };
  let nativeSnap = { locale: 'zh-CN', preference: null };
  let currentLocale = 'zh-CN';
  const listeners = new Set();
  const packCalls = [];
  const setLocaleCalls = [];
  let mounted = 0;
  let emitted = 0;
  let unsubscribed = false;
  const uiCtx = vm.createContext({
    disposed: false,
    settingsRevision: 0,
    hostCustomCssActiveSeq: 0,
    hostCustomCssThemeSeq: 0,
    defaults: { language: 'zh-CN' },
    options: { language: 'en' },
    localizer: { onNativeLocaleChange: () => () => {} },
    offNativeLocale: null,
    offNativeI18n: null,
    lastNativeLocaleKey: '',
    globalThis: {
      __agyLocalePack: null,
      __agyLabNativeI18n: {
        setLocale: lang => { setLocaleCalls.push(lang); },
        subscribe: fn => { listeners.add(fn); return () => { unsubscribed = true; listeners.delete(fn); }; },
      },
      __agyI18n: {
        hasNativeI18nControl: () => true,
        nativePanelLanguage: () => mapPanel(currentLocale),
        nativeLocaleStateKey: () => `${nativeSnap.preference === null ? 'auto' : nativeSnap.preference}|${nativeSnap.locale}`,
      },
    },
    request: async (kind, payload) => {
      assert.equal(kind, 'i18n.pack');
      packCalls.push(payload.language);
      return { pack: { lang: payload.language }, custom: [] };
    },
    restoreLabels() {},
    applyOptions() {},
    mount() { mounted += 1; },
    emit() { emitted += 1; },
  });
  vm.runInContext(
    acceptHead + '\noptions = { ...defaults, ...next }; if (bridgedLang) options.language = bridgedLang; }\n' + bootSnippet,
    uiCtx,
  );
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const notify = async snap => {
    nativeSnap = snap;
    currentLocale = snap.locale;
    for (const fn of listeners) fn();
    await flush();
  };
  await flush();
  assert.equal(uiCtx.options.language, 'zh-CN');
  assert.deepEqual(packCalls, ['zh-CN']);
  assert.deepEqual(setLocaleCalls, []);
  assert.equal(mounted, 1);
  assert.equal(emitted, 1);

  await notify({ locale: 'fr', preference: 'fr' });
  assert.equal(uiCtx.options.language, 'fr');
  assert.equal(uiCtx.globalThis.__agyLocalePack.lang, 'fr');
  assert.deepEqual(packCalls, ['zh-CN', 'fr']);
  assert.deepEqual(setLocaleCalls, []);
  assert.equal(mounted, 2);
  assert.equal(emitted, 2);

  // Duplicate notification with unchanged state key does not re-mount or re-emit.
  await notify({ locale: 'fr', preference: 'fr' });
  assert.equal(mounted, 2);
  assert.equal(emitted, 2);

  // Unsupported official locale falls back to 'en' locally without calling setLocale.
  await notify({ locale: 'pl', preference: 'pl' });
  assert.equal(uiCtx.options.language, 'en');
  assert.deepEqual(packCalls, ['zh-CN', 'fr', 'en']);
  assert.deepEqual(setLocaleCalls, []);
  assert.equal(mounted, 3);
  assert.equal(emitted, 3);

  // Switching between unsupported official locales (pl -> uk) keeps panel 'en' without reloading pack, but refreshes rows.
  await notify({ locale: 'uk', preference: 'uk' });
  assert.equal(uiCtx.options.language, 'en');
  assert.deepEqual(packCalls, ['zh-CN', 'fr', 'en']);
  assert.deepEqual(setLocaleCalls, []);
  assert.equal(mounted, 4);
  assert.equal(emitted, 4);

  // Switching between official locales that map to the same Powertools pack (es-419 -> es) refreshes rows without reloading pack.
  await notify({ locale: 'es-419', preference: 'es-419' });
  assert.equal(uiCtx.options.language, 'es');
  assert.deepEqual(packCalls, ['zh-CN', 'fr', 'en', 'es']);
  assert.equal(mounted, 5);
  assert.equal(emitted, 5);
  await notify({ locale: 'es', preference: 'es' });
  assert.equal(uiCtx.options.language, 'es');
  assert.deepEqual(packCalls, ['zh-CN', 'fr', 'en', 'es']);
  assert.equal(mounted, 6);
  assert.equal(emitted, 6);

  // Switching zh-CN <-> auto (when system resolves to zh-CN) refreshes rows without reloading pack.
  await notify({ locale: 'zh-CN', preference: 'zh-CN' });
  assert.equal(uiCtx.options.language, 'zh-CN');
  assert.deepEqual(packCalls, ['zh-CN', 'fr', 'en', 'es', 'zh-CN']);
  assert.equal(mounted, 7);
  assert.equal(emitted, 7);
  await notify({ locale: 'zh-CN', preference: null });
  assert.equal(uiCtx.options.language, 'zh-CN');
  assert.deepEqual(packCalls, ['zh-CN', 'fr', 'en', 'es', 'zh-CN']);
  assert.equal(mounted, 8);
  assert.equal(emitted, 8);
  await notify({ locale: 'zh-CN', preference: null });
  assert.equal(mounted, 8);
  assert.equal(emitted, 8);
  assert.deepEqual(setLocaleCalls, []);
  // Returning to the loaded language needs no request, so the old request's revision is still current.
  let finishFrench;
  uiCtx.request = () => new Promise(resolve => { finishFrench = resolve; });
  await notify({ locale: 'fr', preference: 'fr' });
  await notify({ locale: 'zh-CN', preference: null });
  finishFrench({ pack: { lang: 'fr' } });
  await flush();
  assert.equal(uiCtx.options.language, 'zh-CN');
  assert.equal(uiCtx.globalThis.__agyLocalePack.lang, 'zh-CN');
  assert.equal(mounted, 9);
  assert.equal(emitted, 9);
  uiCtx.offNativeI18n();
  assert.equal(unsubscribed, true);
});

test('Powertools auto-allow matches official Antigravity localized permission prompts', async t => {
  const bundled = await bundlePowertoolsForTests(t);
  if (!bundled) return t.skip('No local Powertools source found');
  const file = path.join(bundled.outputDir, 'lib', 'native-auto-allow.mjs');
  const autoAllowSource = fs.readFileSync(file, 'utf8');

  // Both module import and renderer script injection paths must yield valid code.
  const injected = autoAllowSource.replaceAll('export function', 'function');
  assert.doesNotThrow(() => new vm.Script(injected, { filename: 'native-auto-allow.injected.js' }));
  const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`);

  function makeCard({ submit = '提交', options = [], extraButtons = [], turbo = true, text = '允许运行命令 npm test？' }) {
    const clicks = [];
    const card = {
      nodeType: 1, tagName: 'DIV', isConnected: true, parentElement: null,
      textContent: text,
      getAttribute: () => null, hasAttribute: () => false, closest: () => null,
    };
    const buttons = [];
    const addBtn = (label, opts = {}) => {
      const btn = {
        nodeType: 1, tagName: 'BUTTON', parentElement: card, textContent: label,
        disabled: Boolean(opts.disabled), isConnected: true,
        getAttribute: name => (name === 'role' ? (opts.role ?? 'radio') : (name === 'aria-label' ? opts.ariaLabel ?? null : null)),
        hasAttribute: () => false, closest: () => null,
        click: () => clicks.push(label),
      };
      buttons.push(btn);
      return btn;
    };
    for (const opt of options) addBtn(typeof opt === 'string' ? opt : opt.text, typeof opt === 'string' ? {} : opt);
    if (submit) addBtn(submit, { role: 'button' });
    for (const extra of extraButtons) addBtn(extra, { role: 'button' });
    card.querySelectorAll = selector => {
      if (selector === 'button,[role="button"]') return buttons;
      if (selector.startsWith('button,')) return buttons.filter(b => b.getAttribute('role') !== 'button');
      return [];
    };
    const doc = {
      querySelectorAll: selector => {
        if (selector === 'button,[role="button"]') return buttons;
        if (selector === '.agy-composer-footer' || selector === '.surface-composer-card') {
          return turbo ? [{
            nodeType: 1, tagName: 'DIV', isConnected: true, parentElement: doc, textContent: '',
            getAttribute: () => null, hasAttribute: () => false, closest: () => null,
            querySelectorAll: sel => (sel === 'button,[role="button"]' ? [{
              nodeType: 1, tagName: 'BUTTON', isConnected: true, parentElement: null, textContent: turbo,
              getAttribute: name => (name === 'aria-label' ? `Mode: ${turbo}` : null),
              hasAttribute: () => false, closest: () => null,
            }] : []),
          }] : [];
        }
        return [];
      },
    };
    return { card, doc, clicks };
  }

  function runInjected(localeMessages, fn) {
    const ctx = vm.createContext({
      console,
      setTimeout: () => 0,
      clearTimeout: () => {},
      Date,
      chrome: localeMessages ? {
        i18n: {
          getMessage: (id, subs) => {
            const entry = localeMessages[id];
            if (!entry) return '';
            if (typeof entry === 'string') return entry;
            let msg = entry.message;
            for (const [k, v] of Object.entries(entry.placeholders || {})) {
              const val = Array.isArray(subs) ? (subs[Number(String(v.content).replace('$', '')) - 1] ?? '') : (subs ?? '');
              msg = msg.replaceAll(`$${k}$`, val);
            }
            return msg;
          },
        },
      } : { i18n: { getMessage: () => '' } },
    });
    vm.runInContext(injected, ctx, { filename: 'native-auto-allow.injected.js' });
    return fn(ctx);
  }

  // 1. zh-CN official wording without chrome.i18n (static fallback regexes).
  {
    assert.equal(mod.classifyApprovalOptionText('1是，仅允许这一次'), 'once');
    assert.equal(mod.classifyApprovalOptionText('１、是，仅允许这一次'), 'once');
    assert.equal(mod.classifyApprovalOptionText('2）是，在此对话中允许'), 'session');
    assert.equal(mod.classifyApprovalOptionText('３．是，儲存「npm test」的全域規則'), 'global');
    assert.equal(mod.classifyApprovalOptionText('4、不要'), 'deny-weak');
    assert.equal(mod.classifyApprovalOptionText('1. 是，在这次执行期间允许从 example.com 下载'), 'once');
    runInjected(null, ctx => {
      assert.equal(ctx.autoAllowIsTurboButton('极速模式', ''), true);
      assert.equal(ctx.autoAllowIsTurboButton('极速模式已关闭', ''), false);
    });
    assert.equal(mod.classifyApprovalOptionText('2是，并在此对话中始终允许'), 'session');
    assert.equal(mod.classifyApprovalOptionText('2是，在此对话中允许'), 'session');
    assert.equal(mod.classifyApprovalOptionText('2是，在此对话中保存针对“npm test”的规则'), 'session');
    assert.equal(mod.classifyApprovalOptionText('3是，在此对话中允许从 example.com 下载'), 'session');
    assert.equal(mod.classifyApprovalOptionText('3是，并始终允许“npm test”'), 'global');
    assert.equal(mod.classifyApprovalOptionText('3是，全局保存针对“npm test”的规则'), 'global');
    assert.equal(mod.classifyApprovalOptionText('3是，在此项目中始终允许'), 'global');
    assert.equal(mod.classifyApprovalOptionText('4否（告诉智能体接下来该做什么）'), 'deny-strong');
    assert.equal(mod.classifyApprovalOptionText('是，在本次运行中允许从 example.com 下载'), 'once');
    assert.equal(mod.classifyApprovalOptionText('是，在此任务中允许'), 'once');

    // Ambiguous translations must not promote a session choice to a one-time button.
    runInjected({ '3024810668491410782': 'Allow once' }, ctx => {
      assert.equal(ctx.autoAllowIsInlineAllowText('Allow once'), false);
      assert.equal(ctx.autoAllowIsInlineAllowText('Allow once', { explicit: true }), false);
    });

    // zh-TW official wording.
    assert.equal(mod.classifyApprovalOptionText('1是，這次允許'), 'once');
    assert.equal(mod.classifyApprovalOptionText('2是，並在此對話中一律允許'), 'session');
    assert.equal(mod.classifyApprovalOptionText('2是，在此對話中儲存「npm test」的規則'), 'session');
    assert.equal(mod.classifyApprovalOptionText('3是，並一律允許「npm test」'), 'global');
    assert.equal(mod.classifyApprovalOptionText('3是，儲存「npm test」的全域規則'), 'global');
    assert.equal(mod.classifyApprovalOptionText('4不要(告訴代理該怎麼做)'), 'deny-strong');

    // End-to-end scan with session scope and Turbo label "极速".
    const { card, doc, clicks } = makeCard({
      submit: '提交',
      options: [
        { text: '1是，仅允许这一次' },
        { text: '2是，并在此对话中始终允许' },
        { text: '3是，并始终允许' },
        { text: '4否（告诉智能体接下来该做什么）', role: 'radio' },
        { text: '跳过', role: 'button' },
      ],
      turbo: '极速',
    });
    doc.body = card;
    const find = mod.findApprovalCards(doc);
    assert.equal(find.length, 1);
    assert.equal(find[0].mode, 'options');
    const sessionPick = mod.selectApprovalOption(find[0], 'session');
    assert.equal(sessionPick?.kind, 'session');
    assert.equal(mod.selectApprovalOption(find[0], 'once')?.kind, 'once');

    const controller = mod.installAutoAllow(doc, {
      getOptions: () => ({ enabled: true, autoAllow: true, autoAllowScope: 'session', autoAllowTurboOnly: true }),
      observeDelayMs: 0, submitDelayMs: 0, pollIntervalMs: 0,
    });
    try {
      controller.scan();
      assert.deepEqual(clicks, ['2是，并在此对话中始终允许', '提交']);
    } finally {
      controller.dispose();
    }

    // Global-only card is never auto-approved.
    const globalOnly = makeCard({
      submit: '提交',
      options: [
        { text: '1是，并始终允许' },
        { text: '2否（告诉智能体接下来该做什么）', role: 'radio' },
      ],
    });
    assert.equal(mod.findApprovalCards(globalOnly.doc).length, 0);
  }

  // 2. Japanese official locale via runtime chrome.i18n.getMessage (including non-CJK-aware script handling).
  {
    const jaMessages = {
      '4784115256611517727': '送信',
      '5085833610773517104': 'この操作は元に戻せません。',
      '2073993552455528047': 'スキップ',
      '8104587503264518019': 'ターボ',
      '7052872006247450196': '（エージェントに指示を入力）',
      '1190890351674032105': 'いいえ',
      '1378651726657758906': 'はい、今回のみ許可します',
      '3024810668491410782': 'はい、この会話で常に許可します',
      '2229803278743844538': 'はい、この会話で許可します',
      '3482836955085591365': 'はい、この会話で許可します',
      '6686219984427832618': 'はい、常に許可します',
      '8485987511733139055': { message: 'はい、この会話で「$PATTERN$」のルールを保存します', placeholders: { PATTERN: { content: '$1' } } },
      '8793178711886519027': { message: 'はい、「$PATTERN$」のルールをグローバルに保存します', placeholders: { PATTERN: { content: '$1' } } },
      '1299636930407735965': { message: '$DOMAIN$ からのダウンロードを今回の実行で許可します', placeholders: { DOMAIN: { content: '$1' } } },
    };
    const { card, doc, clicks } = makeCard({
      submit: '送信',
      options: [
        '1はい、今回のみ許可します',
        '2はい、この会話で常に許可します',
        '3はい、常に許可します',
        '4いいえ（エージェントに指示を入力）',
        'スキップ',
      ],
      turbo: 'ターボ',
    });
    doc.body = card;
    runInjected(jaMessages, ctx => {
      const prompt = makeCard({ submit: '送信', options: ['1はい、今回のみ許可します', '2いいえ'] });
      assert.equal(ctx.classifyApprovalCard(prompt.card)?.mode, 'options');
      prompt.card.textContent = 'この操作は元に戻せません。';
      assert.equal(ctx.classifyApprovalCard(prompt.card), null);
      assert.equal(ctx.autoAllowIsInlineAllowText('はい、今回のみ許可します'), true);
      assert.equal(ctx.autoAllowIsInlineAllowText('はい、この会話で常に許可します'), false);
      assert.equal(ctx.autoAllowIsInlineAllowText('はい、常に許可します'), false);
      assert.equal(ctx.classifyApprovalOptionText('1はい、今回のみ許可します'), 'once');
      assert.equal(ctx.classifyApprovalOptionText('2はい、この会話で常に許可します'), 'session');
      assert.equal(ctx.classifyApprovalOptionText('3はい、常に許可します'), 'global');
      assert.equal(ctx.classifyApprovalOptionText('4いいえ（エージェントに指示を入力）'), 'deny-strong');
      assert.equal(ctx.classifyApprovalOptionText('3はい、この会話で「npm test」のルールを保存します'), 'session');
      assert.equal(ctx.classifyApprovalOptionText('3はい、「npm test」のルールをグローバルに保存します'), 'global');
      const controller = ctx.installAutoAllow(doc, {
        getOptions: () => ({ enabled: true, autoAllow: true, autoAllowScope: 'session', autoAllowTurboOnly: true }),
        observeDelayMs: 0, submitDelayMs: 0, pollIntervalMs: 0,
      });
      try {
        assert.deepEqual(clicks, ['2はい、この会話で常に許可します', '送信']);
        assert.equal(controller.getLog().some(entry => entry.event === 'approved' && entry.optionKind === 'session'), true);
      } finally {
        controller.dispose();
      }
    });
  }

  // 3. German template precedence (session vs global).
  {
    const deMessages = {
      '6243707058681449913': { message: 'Ja, und „$PATTERN$“ in dieser Unterhaltung immer zulassen', placeholders: { PATTERN: { content: '$1' } } },
      '4349849426042528615': { message: 'Ja, und „$PATTERN$“ immer zulassen', placeholders: { PATTERN: { content: '$1' } } },
      '4180934570612426350': { message: 'Ja, $DOMAIN$ immer zulassen', placeholders: { DOMAIN: { content: '$1' } } },
      '1190890351674032105': 'Nein',
      '6443075641940801747': 'Endgültig löschen',
      '5085833610773517104': 'Dies kann nicht rückgängig gemacht werden.',
    };
    runInjected(deMessages, ctx => {
      assert.equal(ctx.classifyApprovalOptionText('Ja, und „npm test“ in dieser Unterhaltung immer zulassen'), 'session');
      assert.equal(ctx.classifyApprovalOptionText('Ja, und „npm test“ immer zulassen'), 'global');
      assert.equal(ctx.classifyApprovalOptionText('Ja, example.com immer zulassen'), 'global');
    });
  }
});
