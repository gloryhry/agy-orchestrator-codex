'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const vm = require('node:vm');
const { watchContents } = require('../lab/zh.cjs');

function contents(session) {
  const emitter = new EventEmitter();
  emitter.session = session;
  emitter.ran = [];
  emitter.executeJavaScript = async source => { emitter.ran.push(source); };
  return emitter;
}

test('runs the Chinese UI on every app document but never in browser-tab sessions', () => {
  const defaultSession = {};
  const app = contents(defaultSession);
  const browserTab = contents({});
  watchContents(app, 'zh', defaultSession);
  watchContents(browserTab, 'zh', defaultSession);
  app.emit('dom-ready');
  app.emit('dom-ready');
  browserTab.emit('dom-ready');
  assert.deepEqual(app.ran, ['zh', 'zh']);
  assert.deepEqual(browserTab.ran, []);
});

function makeTranslatorFixture({ initialLang = 'en', apiLanguage = '', url = 'http://127.0.0.1:43123/' } = {}) {
  const parsed = new URL(url);
  const observers = [];
  const timers = [];
  const htmlEl = {
    lang: initialLang,
    isConnected: true,
    getAttribute(name) { return name === 'lang' ? this.lang : null; },
  };
  const spanEl = {
    nodeType: 1,
    isConnected: true,
    attrs: { title: 'Settings', 'aria-label': 'Panel' },
    parentElement: null,
    getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; },
    setAttribute(name, value) {
      const oldValue = this.attrs[name] ?? null;
      this.attrs[name] = String(value);
      notifyCapture({ type: 'attributes', target: this, attributeName: name, oldValue });
    },
    removeAttribute(name) {
      const oldValue = this.attrs[name] ?? null;
      delete this.attrs[name];
      notifyCapture({ type: 'attributes', target: this, attributeName: name, oldValue });
    },
    closest() { return null; },
    matches() { return false; },
    querySelectorAll() { return []; },
    childNodes: [],
  };
  let textValue = 'Settings';
  function notifyCapture(record) {
    for (const observer of observers) {
      if (observer.observed.some(entry => entry.target === bodyEl && entry.active && entry.options?.characterDataOldValue)) {
        observer.pending.push(record);
      }
    }
  }
  const textNode = {
    nodeType: 3,
    isConnected: true,
    parentElement: spanEl,
    get nodeValue() { return textValue; },
    set nodeValue(value) {
      const oldValue = textValue;
      textValue = String(value);
      notifyCapture({ type: 'characterData', target: this, oldValue });
    },
  };
  spanEl.childNodes = [textNode];
  const bodyEl = {
    nodeType: 1,
    isConnected: true,
    childNodes: [spanEl],
    closest() { return null; },
    matches() { return false; },
    querySelectorAll() { return []; },
    createTreeWalker() { return null; },
  };
  spanEl.parentElement = bodyEl;

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.observed = [];
      this.disconnectedCount = 0;
      this.pending = [];
      this.id = observers.length;
      observers.push(this);
    }
    observe(target, options) {
      if (target === bodyEl) {
        this.observed = this.observed.filter(entry => entry.target !== bodyEl && !entry.capture);
        this.observed.push({ target, options, active: true, capture: Boolean(options?.characterDataOldValue) });
      } else {
        this.observed.push({ target, options, active: true });
      }
      this.pending = [];
    }
    disconnect() {
      this.disconnectedCount += 1;
      for (const record of this.observed) record.active = false;
    }
    takeRecords() {
      if (!this.observed.some(entry => entry.capture && entry.active)) return [];
      return this.pending.splice(0);
    }
  }


  const storage = new Map();
  let currentApiLanguage = apiLanguage;
  const locationObj = {
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    pathname: parsed.pathname,
    search: parsed.search,
  };
  const documentObj = {
    readyState: 'complete',
    documentElement: htmlEl,
    body: bodyEl,
    addEventListener() {},
    createTreeWalker(root) {
      const nodes = root === bodyEl ? [bodyEl, spanEl, textNode] : [];
      let index = 0;
      return { nextNode: () => nodes[index++] || null };
    },
    querySelectorAll() { return []; },
  };
  const sandbox = {
    location: locationObj,
    document: documentObj,
    MutationObserver: FakeMutationObserver,
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    performance: { now: () => 0 },
    setTimeout(callback, delay) { timers.push({ callback, delay, active: true }); return timers.length; },
    clearTimeout() {},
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
    for (const observer of [...observers]) {
      const watching = observer.observed.some(
        entry => entry.target === htmlEl && entry.active && entry.options?.attributeFilter?.includes('lang'),
      );
      if (watching) observer.callback([{ type: 'attributes', target: htmlEl, attributeName: 'lang' }]);
    }
  }

  function setApiLanguage(next) {
    currentApiLanguage = next;
  }

  function runTimers() {
    const pending = timers.splice(0);
    for (const timer of pending) timer.callback();
  }

  function findBodyObserver() {
    return observers.find(
      obs => obs.observed.some(entry => entry.target === bodyEl && entry.options?.childList),
    );
  }

  function findBodyObserverActive() {
    const obs = findBodyObserver();
    return Boolean(obs?.observed.some(entry => entry.target === bodyEl && entry.active));
  }

  return {
    context, win, htmlEl, bodyEl, spanEl, textNode, observers, timers, setHtmlLang, setApiLanguage,
    runTimers, findBodyObserver, findBodyObserverActive,
  };
}

const FAKE_IS_APP_PATH = 'function isAppPath(p) { return p === "/" || p.startsWith("/c/"); }';
const FAKE_RUNTIME = `
  const observer = new MutationObserver(records => { window.__translatorCallbacks = (window.__translatorCallbacks || 0) + 1; });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  window.__AGY_ZH_RUNTIME__ = {
    version: 'test',
    translate() { window.__translatorTranslateCalls = (window.__translatorTranslateCalls || 0) + 1; }
  };
  window.__translatorLoaded = (window.__translatorLoaded || 0) + 1;
`;

test('zh wrapper loads immediately on legacy <= 2.40 without chrome.i18n and observes DOM', async () => {
  const { buildChineseScript } = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'zh_bundle.mjs')).href);
  const script = buildChineseScript({ isAppPathSource: FAKE_IS_APP_PATH, runtimeScriptSource: FAKE_RUNTIME });

  for (const lang of ['', 'en', 'en-US']) {
    const fx = makeTranslatorFixture({ initialLang: lang, apiLanguage: undefined });
    vm.runInNewContext(script, fx.context);
    assert.equal(fx.win.__translatorLoaded, 1, `translator should load when lang=${JSON.stringify(lang)}`);
    assert.equal(fx.win.__AGY_ZH_RUNTIME__.version, 'test');
    assert.equal(fx.findBodyObserverActive(), true);
    assert.equal(fx.findBodyObserver().observed.length, 1);
    assert.equal(fx.findBodyObserverActive(), true);
  }
});

test('zh wrapper skips loading translator when native non-English locale is already active', async () => {
  const { buildChineseScript } = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'zh_bundle.mjs')).href);
  const script = buildChineseScript({ isAppPathSource: FAKE_IS_APP_PATH, runtimeScriptSource: FAKE_RUNTIME });

  for (const [lang, api] of [['zh-CN', 'zh-CN'], ['en', 'ja'], ['zh-TW', 'en'], ['en', 'fr']]) {
    const fx = makeTranslatorFixture({ initialLang: lang, apiLanguage: api });
    vm.runInNewContext(script, fx.context);
    assert.equal(fx.win.__translatorLoaded, undefined, `translator must not load for lang=${lang}, api=${api}`);
    assert.equal(fx.win.__AGY_ZH_RUNTIME__, undefined);
  }
});

test('zh wrapper pauses translator observer during async dRe <html lang> switch to non-English', async () => {
  const { buildChineseScript } = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'zh_bundle.mjs')).href);
  const script = buildChineseScript({ isAppPathSource: FAKE_IS_APP_PATH, runtimeScriptSource: FAKE_RUNTIME });
  const fx = makeTranslatorFixture({ initialLang: 'en', apiLanguage: 'en' });
  vm.runInNewContext(script, fx.context);
  assert.equal(fx.win.__translatorLoaded, 1);
  assert.equal(fx.findBodyObserverActive(), true);

  // Simulate dRe resolving enable-i18n asynchronously.
  fx.setHtmlLang('zh-CN');
  assert.equal(fx.findBodyObserverActive(), false);

  // Even if a queued mutation record fires the wrapped callback, it must stay suppressed.
  fx.findBodyObserver().callback([{ type: 'childList', target: fx.bodyEl }]);
  assert.equal(fx.win.__translatorCallbacks, undefined);
  assert.equal(fx.win.__translatorTranslateCalls, undefined);
});

test('zh wrapper reconnects on fallback non-en -> en and ignores no-op "" -> en without duplicate rescan', async () => {
  const { buildChineseScript } = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'zh_bundle.mjs')).href);
  const script = buildChineseScript({ isAppPathSource: FAKE_IS_APP_PATH, runtimeScriptSource: FAKE_RUNTIME });

  // Check "" -> "en" does not redundantly re-observe or re-translate.
  const noop = makeTranslatorFixture({ initialLang: '', apiLanguage: 'en' });
  vm.runInNewContext(script, noop.context);
  noop.setHtmlLang('en');
  assert.equal(noop.findBodyObserver().observed.length, 1);
  assert.equal(noop.win.__translatorTranslateCalls, undefined);

  // Check "en" -> "zh-CN" -> "en" pauses then reconnects and re-translates.
  const fx = makeTranslatorFixture({ initialLang: 'en', apiLanguage: 'en' });
  vm.runInNewContext(script, fx.context);
  assert.equal(fx.win.__translatorLoaded, 1);
  assert.equal(fx.win.__translatorTranslateCalls, undefined);

  fx.setHtmlLang('zh-CN');
  assert.equal(fx.findBodyObserverActive(), false);

  // Simulate dRe catalog failure falling back to en.
  fx.setHtmlLang('en');
  assert.equal(fx.findBodyObserverActive(), true);
  assert.equal(fx.win.__translatorLoaded, 1);
  assert.equal(fx.win.__translatorTranslateCalls, 1);
});

test('zh wrapper is idempotent when executed twice on the same document', async () => {
  const { buildChineseScript } = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'zh_bundle.mjs')).href);
  const script = buildChineseScript({ isAppPathSource: FAKE_IS_APP_PATH, runtimeScriptSource: FAKE_RUNTIME });
  const fx = makeTranslatorFixture({ initialLang: 'en', apiLanguage: 'en' });
  vm.runInNewContext(script, fx.context);
  const observerCountAfterFirst = fx.observers.length;
  vm.runInNewContext(script, fx.context);
  assert.equal(fx.win.__translatorLoaded, 1);
  assert.equal(fx.observers.length, observerCountAfterFirst);
});


const RESTORING_RUNTIME = `
  let refreshCount = 0;
  function writeInitial() {
    window.__translatorTranslateCalls = (window.__translatorTranslateCalls || 0) + 1;
    const parent = document.body.childNodes[0];
    const node = parent.childNodes[0];
    if (node.nodeValue === 'Settings') {
      node.nodeValue = '中间值';
      node.nodeValue = '设置';
    }
    if (parent.getAttribute('title') === 'Settings') parent.setAttribute('title', '设置');
    if (parent.getAttribute('aria-label') === 'Panel') parent.setAttribute('aria-label', '面板');
  }
  window.__AGY_ZH_RUNTIME__ = {
    version: 'test',
    translate: writeInitial,
  };
  writeInitial();
  new MutationObserver(writeInitial).observe(document.body, { childList: true, subtree: true });
  setTimeout(() => {
    window.__refreshRuns = (window.__refreshRuns || 0) + 1;
    const parent = document.body.childNodes[0];
    const node = parent.childNodes[0];
    node.nodeValue = '延迟设置';
    refreshCount += 1;
  }, 200);
  window.__translatorLoaded = 1;
`;

test('zh wrapper restores translator-written text and attributes on async native locale yield', async () => {
  const { buildChineseScript } = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'zh_bundle.mjs')).href);
  const script = buildChineseScript({ isAppPathSource: FAKE_IS_APP_PATH, runtimeScriptSource: RESTORING_RUNTIME });
  const fx = makeTranslatorFixture({ initialLang: 'en', apiLanguage: 'en' });
  vm.runInNewContext(script, fx.context);
  assert.equal(fx.textNode.nodeValue, '设置');
  assert.equal(fx.spanEl.getAttribute('title'), '设置');
  assert.equal(fx.spanEl.getAttribute('aria-label'), '面板');

  // Host updates one attribute before yielding; unchanged translated values restore, host text remains.
  fx.spanEl.setAttribute('title', 'Host Title');
  fx.setHtmlLang('ja');
  assert.equal(fx.textNode.nodeValue, 'Settings');
  assert.equal(fx.spanEl.getAttribute('title'), 'Host Title');
  assert.equal(fx.spanEl.getAttribute('aria-label'), 'Panel');
  assert.equal(fx.findBodyObserverActive(), false);

  // A timer firing during yield stays dormant until returning to English.
  fx.runTimers();
  assert.equal(fx.win.__refreshRuns, undefined);
  fx.setHtmlLang('en');
  assert.equal(fx.findBodyObserverActive(), true);
  assert.equal(fx.win.__refreshRuns, 1);
  assert.equal(fx.textNode.nodeValue, '延迟设置');
  assert.equal(fx.spanEl.getAttribute('title'), 'Host Title');
  assert.equal(fx.spanEl.getAttribute('aria-label'), '面板');
});
