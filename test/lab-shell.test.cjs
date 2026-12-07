'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { buildInjectionScript, createLabShell, isEligibleHubSender } = require('../lab/lab-shell.cjs');

const LAB_DIR = path.join(__dirname, '..', 'lab');

function makeContents({ id, session, url, type = 'window' }) {
  const emitter = new EventEmitter();
  let currentUrl = url;
  let destroyed = false;
  const mainFrame = { get url() { return currentUrl; } };
  emitter.id = id;
  emitter.session = session;
  emitter.mainFrame = mainFrame;
  emitter.executed = [];
  emitter.sent = [];
  emitter.getType = () => type;
  emitter.getURL = () => currentUrl;
  emitter.isDestroyed = () => destroyed;
  emitter.executeJavaScript = async script => {
    emitter.executed.push(script);
    return undefined;
  };
  emitter.send = (channel, payload) => {
    emitter.sent.push({ channel, payload });
  };
  emitter._navigate = nextUrl => {
    currentUrl = nextUrl;
    emitter.emit('did-navigate');
  };
  emitter._destroy = () => {
    destroyed = true;
    emitter.emit('destroyed');
  };
  return emitter;
}

test('all shared Lab UI browser scripts and combined injection bundles parse cleanly', () => {
  for (const name of [
    'lab-panel-core.js',
    'lab-panel-google.js',
    'lab-panel-chatgpt.js',
    'lab-panel-models.js',
    'lab-panel-env.js',
    'lab-panel-popover.js',
    'lab-standalone-host.js',
  ]) {
    const src = fs.readFileSync(path.join(LAB_DIR, name), 'utf8');
    assert.doesNotThrow(() => new vm.Script(src, { filename: name }), `${name} must be valid JS`);
  }

  const standaloneBundle = buildInjectionScript(LAB_DIR, { powertoolsEnabled: false });
  assert.doesNotThrow(() => new vm.Script(standaloneBundle, { filename: 'lab-standalone-bundle.js' }));
  assert.match(standaloneBundle, /agy-lab-panel-style/);
  assert.match(standaloneBundle, /agy-lab-nav-trigger/);
  assert.match(standaloneBundle, /agy-lab-ui-ready/);

  const powertoolsBundle = buildInjectionScript(LAB_DIR, { powertoolsEnabled: true });
  assert.doesNotThrow(() => new vm.Script(powertoolsBundle, { filename: 'lab-powertools-bundle.js' }));
  assert.match(powertoolsBundle, /agy-lab-panel-style/);
  assert.doesNotMatch(powertoolsBundle, /agy-lab-nav-trigger/, 'Powertools bundle must not mount standalone sidebar trigger');

  // Execute the shared UI bundle inside a minimal browser-like sandbox and confirm every mounter registers.
  const styleNode = { id: '', textContent: '' };
  const fakeDoc = {
    head: { appendChild() {} },
    documentElement: { appendChild() {} },
    getElementById: () => styleNode,
    createElement: () => styleNode,
  };
  const sandbox = {
    window: null,
    globalThis: null,
    location: { protocol: 'https:', hostname: '127.0.0.1' },
    document: fakeDoc,
    CustomEvent: class CustomEvent { constructor(type) { this.type = type; } },
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.dispatchEvent = () => {};
  vm.runInNewContext(powertoolsBundle, sandbox, { filename: 'lab-powertools-bundle.js' });
  for (const fn of ['createLabApi', 'mountGoogleAccounts', 'mountChatgptAccounts', 'mountAccountsPanel', 'mountModelsPanel', 'mountEnvPanel']) {
    assert.equal(typeof sandbox.__agyLabUi?.[fn], 'function', `__agyLabUi.${fn} must register`);
  }
});

test('standalone sidebar moves the trigger only when its position after Customizations changes', () => {
  const following = {};
  let writes = 0;
  const sidebar = {
    insertBefore(node, before) {
      assert.equal(before, customizations.nextSibling);
      writes++;
      if (node === before) return;
      Object.assign(node, { parentElement: this, isConnected: true, nextSibling: before });
      customizations.nextSibling = node;
    },
  };
  const customizations = { parentElement: sidebar, nextSibling: following };
  let notify;
  const sandbox = {
    location: { pathname: '/' },
    addEventListener() {},
    document: {
      addEventListener() {},
      querySelector: selector => selector === 'a[href="/customizations"]' ? customizations : sidebar,
    },
    MutationObserver: class { constructor(callback) { notify = callback; } observe() {} },
    __agyLabUi: { createLabApi: () => ({}), el: () => ({ setAttribute() {} }), svgIcon() {} },
  };
  sandbox.window = sandbox.top = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(LAB_DIR, 'lab-standalone-host.js'), 'utf8'), sandbox);

  const trigger = customizations.nextSibling;
  assert.equal(trigger.nextSibling, following);
  notify();
  assert.equal(writes, 1, 'the insertion must not cause another insertion');

  customizations.nextSibling = null; // The host moved Customizations to the end of the sidebar.
  notify();
  assert.equal(customizations.nextSibling, trigger);
  assert.equal(trigger.nextSibling, null);
  notify();
  assert.equal(writes, 2, 'moving the anchor requires exactly one more insertion');
});

test('isEligibleHubSender restricts Lab IPC strictly to top-level loopback HTTPS Hub windows', () => {
  const defaultSession = { name: 'default' };
  const otherSession = { name: 'browser-tab' };

  const hub = makeContents({ id: 1, session: defaultSession, url: 'https://127.0.0.1:45678/' });
  assert.equal(isEligibleHubSender({ sender: hub, senderFrame: hub.mainFrame }, defaultSession), true);

  // Subframe (e.g. plugin or swarm iframe) must be rejected.
  assert.equal(isEligibleHubSender({ sender: hub, senderFrame: { url: 'plugin://swarm--board/' } }, defaultSession), false);

  // Separate session (built-in browser tab) must be rejected.
  const tab = makeContents({ id: 2, session: otherSession, url: 'https://127.0.0.1:45678/' });
  assert.equal(isEligibleHubSender({ sender: tab, senderFrame: tab.mainFrame }, defaultSession), false);

  // Webview must be rejected even in defaultSession.
  const webview = makeContents({ id: 3, session: defaultSession, url: 'https://127.0.0.1:45678/', type: 'webview' });
  assert.equal(isEligibleHubSender({ sender: webview, senderFrame: webview.mainFrame }, defaultSession), false);

  // External HTTPS or plain HTTP origins must be rejected.
  const external = makeContents({ id: 4, session: defaultSession, url: 'https://example.com/' });
  assert.equal(isEligibleHubSender({ sender: external, senderFrame: external.mainFrame }, defaultSession), false);
  const plainHttp = makeContents({ id: 5, session: defaultSession, url: 'http://127.0.0.1:45678/' });
  assert.equal(isEligibleHubSender({ sender: plainHttp, senderFrame: plainHttp.mainFrame }, defaultSession), false);
});

test('createLabShell injects only eligible Hub windows, routes openInHub, and broadcasts events', async () => {
  const app = new EventEmitter();
  const defaultSession = { name: 'default' };
  const browserTabSession = { name: 'tabs' };
  const winByContents = new Map();
  let focusedWin = null;
  const BrowserWindow = {
    getFocusedWindow: () => focusedWin,
    fromWebContents: contents => winByContents.get(contents) || null,
  };

  const shell = createLabShell({
    app,
    session: { defaultSession },
    BrowserWindow,
    powertoolsEnabled: false,
    assetsDir: LAB_DIR,
  });

  const hub1 = makeContents({ id: 10, session: defaultSession, url: 'https://127.0.0.1:41111/' });
  const hub2 = makeContents({ id: 11, session: defaultSession, url: 'https://localhost:41112/' });
  const browserTab = makeContents({ id: 12, session: browserTabSession, url: 'https://127.0.0.1:41111/' });
  const external = makeContents({ id: 13, session: defaultSession, url: 'https://chatgpt.com/' });

  const win1 = { shown: 0, focused: 0, restored: 0, isDestroyed: () => false, isMinimized: () => true, restore() { this.restored++; }, show() { this.shown++; }, focus() { this.focused++; } };
  const win2 = { shown: 0, focused: 0, restored: 0, isDestroyed: () => false, isMinimized: () => false, restore() { this.restored++; }, show() { this.shown++; }, focus() { this.focused++; } };
  winByContents.set(hub1, win1);
  winByContents.set(hub2, win2);

  for (const c of [hub1, hub2, browserTab, external]) app.emit('web-contents-created', {}, c);

  // Before dom-ready finishes injection, openInHub returns false so caller can fall back.
  assert.equal(shell.openInHub({ tab: 'accounts' }), false);

  browserTab.emit('dom-ready');
  external.emit('dom-ready');
  hub1.emit('dom-ready');
  hub2.emit('dom-ready');
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(hub1.executed.length, 1);
  assert.equal(hub2.executed.length, 1);
  assert.equal(browserTab.executed.length, 0);
  assert.equal(external.executed.length, 0);

  // openInHub prefers the focused Hub window.
  focusedWin = win2;
  assert.equal(shell.openInHub({ tab: 'models' }), true);
  assert.equal(win2.focused, 1);
  assert.deepEqual(hub2.sent, [{ channel: 'agy-lab:open-panel', payload: { tab: 'models' } }]);
  assert.equal(hub1.sent.length, 0);

  // broadcast delivers to all live Hub windows.
  shell.broadcast('agy-lab:siwc-quota-changed');
  assert.equal(hub1.sent.length, 1);
  assert.equal(hub2.sent.length, 2);

  // Navigating away or destroying removes the window from live hubs.
  hub2._navigate('https://example.com/');
  focusedWin = null;
  assert.equal(shell.openInHub({ tab: 'accounts' }), true);
  assert.equal(win1.restored, 1);
  assert.equal(win1.focused, 1);
  assert.deepEqual(hub1.sent.at(-1), { channel: 'agy-lab:open-panel', payload: { tab: 'accounts' } });

  hub1._destroy();
  assert.equal(shell.openInHub({ tab: 'accounts' }), false);

  shell.dispose();
});

test('lab-panel-popover renders ChatGPT quota into native model-quota-panel only when live limits exist', async () => {
  const coreSrc = fs.readFileSync(path.join(LAB_DIR, 'lab-panel-core.js'), 'utf8');
  const popoverSrc = fs.readFileSync(path.join(LAB_DIR, 'lab-panel-popover.js'), 'utf8');

  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.attrs = {};
      this.dataset = {};
      this.style = {};
      this.parentElement = null;
      this.className = '';
      this._text = '';
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    append(...items) {
      for (const item of items) {
        if (item == null) continue;
        if (typeof item === 'string') { this._text += item; continue; }
        item.parentElement = this;
        this.children.push(item);
      }
    }
    appendChild(item) { this.append(item); return item; }
    insertBefore(item, ref) {
      const idx = ref ? this.children.indexOf(ref) : -1;
      item.parentElement = this;
      if (idx >= 0) this.children.splice(idx, 0, item);
      else this.children.push(item);
      return item;
    }
    replaceChildren(...items) { this.children = []; this._text = ''; this.append(...items); }
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter(c => c !== this);
      this.parentElement = null;
    }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get nextSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 ? (this.parentElement.children[i + 1] || null) : null;
    }
    get textContent() {
      return this._text + this.children.map(c => c.textContent).join(' ');
    }
    querySelector(sel) {
      for (const child of this.children) {
        if (sel === '[data-agy-lab-quota-popover]' && child.attrs['data-agy-lab-quota-popover']) return child;
        if (sel === '[data-testid="model-quota-plan-footer"]' && child.attrs['data-testid'] === 'model-quota-plan-footer') return child;
        const found = child.querySelector(sel);
        if (found) return found;
      }
      return null;
    }
  }

  const panel = new FakeNode('div');
  const nativeQuota = new FakeNode('div');
  nativeQuota._text = '用量 Gemini 模型 周限额';
  panel.append(nativeQuota);
  let open = false;
  let reads = 0;
  let svgNodes = 0;
  let pendingRead;
  let currentQuota = {
    accounts: [{ accountId: 'default', active: true, status: 'connected', sharing: true, source: 'local-only', fiveHour: null, weekly: null }],
  };
  let quotaChangeCb = null;
  let mutationCb = null;
  const sandbox = {
    window: null, top: null, globalThis: null,
    location: { protocol: 'https:', hostname: '127.0.0.1' },
    navigator: { language: 'zh-CN' },
    Date,
    Math,
    Number,
    String,
    JSON,
    Array,
    Object,
    MutationObserver: class { constructor(cb) { mutationCb = cb; } observe() {} },
    document: {
      documentElement: { lang: 'zh-CN' },
      createElement: tag => new FakeNode(tag),
      createElementNS: (_ns, tag) => { svgNodes++; return new FakeNode(tag); },
      createTextNode: text => String(text),
      querySelectorAll: sel => (open && sel === '[data-testid="model-quota-panel"]' ? [panel] : []),
    },
    __agyLabBridge: {
      invoke: async cmd => {
        assert.equal(cmd, 'siwc-quota');
        reads++;
        return pendingRead ?? currentQuota;
      },
      on: (ev, fn) => { if (ev === 'siwc-quota-changed') quotaChangeCb = fn; return () => {}; },
    },
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(coreSrc, sandbox);
  vm.runInNewContext(popoverSrc, sandbox);
  quotaChangeCb();
  assert.equal(reads, 0, 'closed popovers do not query account quota');
  open = true;
  mutationCb();
  await new Promise(resolve => setImmediate(resolve));

  // Local-only (no real % connected yet) must NOT inject anything into the native Usage popover.
  assert.equal(panel.querySelector('[data-agy-lab-quota-popover]'), null);

  // Once live quota is connected (e.g. wham-oauth), panel renders ChatGPT 订阅 with weekly + 5h rows.
  const nowSec = Math.floor(Date.now() / 1000);
  currentQuota = {
    accounts: [{
      accountId: 'default', active: true, status: 'connected', sharing: true,
      email: 'alice@example.com', planLabel: 'Plus', source: 'wham-oauth',
      weekly: { remainingFraction: 0.92, resetsAt: nowSec + 5 * 86400 + 3600 },
      fiveHour: { remainingFraction: 0.15, resetsAt: nowSec + 2400 },
    }],
  };
  quotaChangeCb();
  await new Promise(resolve => setImmediate(resolve));

  const injected = panel.querySelector('[data-agy-lab-quota-popover]');
  assert.ok(injected, 'ChatGPT quota section must render into model-quota-panel');
  assert.match(injected.textContent, /ChatGPT 订阅/);
  assert.match(injected.textContent, /周限额/);
  assert.match(injected.textContent, /92% left/);
  assert.match(injected.textContent, /5 小时限额/);
  assert.match(injected.textContent, /15% left/);
  assert.match(injected.textContent, /天后重置|小时后重置/);
  const previousCount = svgNodes;
  mutationCb();
  assert.equal(svgNodes, previousCount, 'unrelated DOM updates do not rebuild unchanged rings');
  nativeQuota._text = 'Usage Weekly limit';
  mutationCb();
  assert.match(injected.textContent, /ChatGPT Subscription/);

  let resolveOldAccount;
  pendingRead = new Promise(resolve => { resolveOldAccount = resolve; });
  quotaChangeCb();
  quotaChangeCb();
  pendingRead = null;
  const oldAccount = currentQuota;
  currentQuota = { accounts: [] };
  resolveOldAccount(oldAccount);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(panel.querySelector('[data-agy-lab-quota-popover]'), null, 'the latest account selection wins');
});
