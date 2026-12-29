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
    'lab-panel-subagents.js',
    'lab-panel-popover.js',
    'lab-panel-compact-hint.js',
    'lab-standalone-host.js',
  ]) {
    const src = fs.readFileSync(path.join(LAB_DIR, name), 'utf8');
    assert.doesNotThrow(() => new vm.Script(src, { filename: name }), `${name} must be valid JS`);
  }

  const css = fs.readFileSync(path.join(LAB_DIR, 'lab-panel.css'), 'utf8');
  assert.match(css, /\.agy-lab-ui\[hidden\][^{]*\{\s*display:\s*none\s*!important/);
  assert.match(css, /\[data-popover-popup\]:has\(\[data-testid="context-usage-panel"\],\s*\[data-testid="model-quota-panel"\]\)\s*>\s*\.overflow-y-auto/);
  assert.match(css, /\.agy-overlay:has\(>\s*\[data-testid="model-quota-panel"\]\)/);
  assert.match(css, /max-height:\s*min\(calc\(var\(--available-height,\s*100dvh\)\s*-\s*8px\),\s*calc\(100dvh\s*-\s*24px\)\)/);

  const standaloneBundle = buildInjectionScript(LAB_DIR, { powertoolsEnabled: false });
  assert.doesNotThrow(() => new vm.Script(standaloneBundle, { filename: 'lab-standalone-bundle.js' }));
  assert.match(standaloneBundle, /agy-lab-panel-style/);
  assert.match(standaloneBundle, /agy-lab-nav-trigger/);
  assert.match(standaloneBundle, /agy-lab-ui-ready/);
  assert.doesNotMatch(standaloneBundle, /lab-panel-clones\.js|lab-panel-bot\.js/);

  const powertoolsBundle = buildInjectionScript(LAB_DIR, { powertoolsEnabled: true });
  assert.doesNotThrow(() => new vm.Script(powertoolsBundle, { filename: 'lab-powertools-bundle.js' }));
  assert.match(powertoolsBundle, /agy-lab-panel-style/);
  assert.doesNotMatch(powertoolsBundle, /agy-lab-nav-trigger/, 'Powertools bundle must not mount standalone sidebar trigger');
  assert.doesNotMatch(powertoolsBundle, /lab-panel-clones\.js|lab-panel-bot\.js/);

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
  for (const fn of ['createLabApi', 'mountGoogleAccounts', 'mountChatgptAccounts', 'mountAccountsPanel', 'mountModelsPanel', 'mountEnvPanel', 'mountSubagentModelsPanel']) {
    assert.equal(typeof sandbox.__agyLabUi?.[fn], 'function', `__agyLabUi.${fn} must register`);
  }
});

function rendererFixture() {
  const makeNode = (tagName, text = '') => ({
    tagName,
    dataset: {}, style: {}, children: [], attrs: {}, listeners: new Map(), value: '', hidden: false,
    ownText: text,
    get textContent() { return this.ownText + this.children.map(node => node.textContent).join(''); },
    set textContent(text) { this.ownText = text; this.children = []; },
    append(...nodes) { nodes.forEach(node => { node.parentElement = this; this.children.push(node); }); },
    appendChild(node) { this.append(node); },
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
    remove() { this.parentElement.children = this.parentElement.children.filter(node => node !== this); },
    setAttribute(key, value) { this.attrs[key] = value; },
    addEventListener(type, fn) { this.listeners.set(type, fn); },
    removeEventListener(type) { this.listeners.delete(type); },
    querySelectorAll(selector) { return descendants(this).filter(node => selector.split(', ').includes(node.tagName)); },
    focus() { this.focused = true; },
    reportValidity() { return !this.required || Boolean(this.value); },
    scrollIntoView() { this.scrolled = true; },
  });
  const document = Object.assign(makeNode('document'), {
    documentElement: makeNode('html'), body: makeNode('body'),
    createElement: makeNode, createElementNS: (_ns, tag) => makeNode(tag),
    createTextNode: text => makeNode('#text', text), querySelector: () => null, querySelectorAll: () => [],
  });
  const sandbox = {
    document, location: { pathname: '/' }, navigator: { language: 'en-US' },
    innerWidth: 1000, innerHeight: 800, addEventListener() {}, removeEventListener() {},
    MutationObserver: class { observe() {} },
    Option: function (text) { return makeNode('option', text); },
    URL, setTimeout, clearTimeout,
  };
  sandbox.window = sandbox.top = sandbox;
  vm.createContext(sandbox);
  const run = name => vm.runInContext(fs.readFileSync(path.join(LAB_DIR, name), 'utf8'), sandbox);
  run('lab-panel-core.js');
  return { sandbox, run, document };
}

function descendants(node) {
  return node.children.flatMap(child => [child, ...descendants(child)]);
}

test('standalone legacy Models route opens Accounts & Models with a separate API model panel', () => {
  const { sandbox, run, document } = rendererFixture();
  const calls = [];
  let openPanel;
  let accountSlot;
  let modelSlot;
  Object.assign(sandbox.__agyLabUi, {
    createLabApi: () => ({ onOpenPanel: callback => { openPanel = callback; } }),
    mountAccountsPanel(slot) {
      calls.push('mount accounts');
      accountSlot = slot;
      return { destroy: () => calls.push('destroy accounts') };
    },
    mountModelsPanel(slot, { scope }) {
      calls.push(`mount ${scope} models`);
      modelSlot = slot;
      return { destroy: () => calls.push('destroy models') };
    },
  });
  run('lab-standalone-host.js');
  for (const tab of ['models', 'accounts', 'clones', 'bot']) {
    openPanel({ tab });
    const tabs = descendants(document.body).filter(node => node.attrs.role === 'tab');
    assert.deepEqual(tabs.map(node => node.textContent), ['Accounts & Models', 'Environment & Tools']);
    assert.equal(tabs[0].attrs['aria-selected'], 'true');
    assert.deepEqual(accountSlot.parentElement.children, [accountSlot, modelSlot]);
    assert.deepEqual(calls.splice(0).sort(), ['mount accounts', 'mount api models']);
    sandbox.__agyLabStandalone.closePage();
    assert.deepEqual(calls.splice(0).sort(), ['destroy accounts', 'destroy models']);
  }
});

function findNode(root, predicate) {
  return descendants(root).find(predicate);
}

function findButton(root, text) {
  return findNode(root, node => node.tagName === 'button' && node.textContent === text);
}

function submitModel(picker, model) {
  const choice = findNode(picker, node => node.type === 'checkbox' && node.value === model.id);
  choice.checked = true;
  findNode(picker, node => node.attrs.role === 'group').listeners.get('change')({ target: choice });
  picker.parentElement.listeners.get('submit')({ preventDefault() {} });
  return new Promise(setImmediate);
}

function savedModel(id, model, baseUrl, authType) {
  return { id, model, baseUrl, authType, contextTokens: 128000, efforts: [] };
}

test('API model panel keeps its endpoint form mounted and excludes subscription models', async () => {
  const { sandbox, run, document } = rendererFixture();
  const baseUrl = 'http://127.0.0.1:1234/v1';
  const model = { id: 'example-model' };
  const calls = [];
  let nextSaved = null;
  const rows = [
    { ...savedModel('api-saved', 'saved-api-model', baseUrl, 'api'), wireApiChoosable: true },
    savedModel('siwc-saved', 'saved-subscription-model', 'https://api.openai.com/v1', 'siwc'),
  ];
  const api = {
    list: async () => rows,
    siwcAccounts: async () => [{ active: true, sharing: true }],
    discover: async input => { calls.push(input); return [model]; },
    saveDiscovered: async input => {
      calls.push(input);
      const source = input.connectionId ? rows.find(r => r.id === input.connectionId) : null;
      const saved = nextSaved ? nextSaved() : {
        ...savedModel('new-api', input.models[0].id, source?.baseUrl || input.baseUrl || baseUrl, 'api'),
        ...((source?.wireApi || input.wireApi) ? { wireApi: source?.wireApi || input.wireApi } : {}),
      };
      rows.push(saved);
      return [saved];
    },
  };
  run('lab-panel-models.js');
  const panel = sandbox.__agyLabUi.mountModelsPanel(document.body, { api, lang: 'en-US', scope: 'api' });
  await panel.refresh();

  const body = document.body;
  const picker = findNode(body, node => node.dataset.testid === 'agy-lab-model-picker');
  const endpoint = findNode(body, node => node.type === 'url');
  const keyInput = findNode(body, node => node.type === 'password');
  assert.ok(endpoint);
  assert.ok(keyInput);
  assert.equal(findNode(body, node => node.tagName === 'h2').textContent, 'API Access (1)');
  for (let node = endpoint; node && node !== body; node = node.parentElement) assert.equal(node.hidden, false);
  assert.equal(picker.hidden, true);
  assert.ok(!findButton(body, 'Fetch ChatGPT models'));
  assert.match(body.textContent, /saved-api-model/);
  assert.doesNotMatch(body.textContent, /saved-subscription-model/);
  await panel.fetchSiwcModels();
  assert.deepEqual(calls, []);

  endpoint.value = baseUrl;
  keyInput.value = 'example-only';
  const fetch = findButton(body, 'Fetch models');
  assert.equal(fetch.type, 'submit');
  const fetchFromForm = () => fetch.parentElement.parentElement.listeners.get('submit')({ submitter: fetch, preventDefault() {} });
  fetchFromForm();
  await new Promise(setImmediate);
  assert.deepEqual({ ...calls.shift() }, { baseUrl, apiKey: 'example-only' });
  assert.equal(picker.hidden, false);
  findButton(picker, 'Close').listeners.get('click')();
  assert.equal(picker.hidden, true);
  assert.equal(endpoint.value, baseUrl);
  assert.equal(keyInput.value, 'example-only');
  fetchFromForm();
  await new Promise(setImmediate);
  assert.equal(picker.hidden, false);
  const filter = findNode(picker, node => node.type === 'search');
  filter.value = model.id;
  filter.listeners.get('input')();
  const choice = findNode(picker, node => node.type === 'checkbox' && node.value === model.id);
  choice.checked = true;
  findNode(picker, node => node.attrs.role === 'group').listeners.get('change')({ target: choice });
  const nearestForm = node => { while (node && node.tagName !== 'form') node = node.parentElement; return node; };
  assert.notEqual(nearestForm(filter), nearestForm(fetch));
  let prevented = false;
  filter.listeners.get('keydown')({ key: 'Enter', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(calls.length, 1, 'search Enter does not fetch');
  assert.equal(findButton(picker, 'Add selected').disabled, false);
  await submitModel(picker, model);
  assert.deepEqual({ ...calls[1], models: Array.from(calls[1].models) }, { baseUrl, apiKey: 'example-only', models: [model] });
  assert.equal(picker.hidden, false, 'picker stays open for adding more models without refetching');
  assert.equal(endpoint.value, baseUrl);
  assert.equal(endpoint.disabled, true);
  assert.equal(keyInput.value, '');
  assert.equal(keyInput.disabled, true);
  assert.equal(keyInput.placeholder, 'Uses saved key');
  assert.equal(findButton(body, 'New endpoint').hidden, false);
  assert.match(picker.textContent, /Added/);
  assert.equal(filter.value, model.id);
  assert.equal(findButton(picker, 'Add selected').disabled, true);
  assert.equal(findNode(body, node => node.type === 'url'), endpoint);
  for (let node = endpoint; node && node !== body; node = node.parentElement) assert.equal(node.hidden, false);
  assert.match(body.textContent, /Saved 1 model/);
  assert.match(body.textContent, /example-model/);
  // Closing the picker keeps the saved source active so refetching reuses connectionId.
  calls.length = 0;
  findButton(picker, 'Close').listeners.get('click')();
  assert.equal(picker.hidden, true);
  assert.equal(endpoint.value, baseUrl);
  assert.equal(endpoint.disabled, true);
  fetchFromForm();
  await new Promise(setImmediate);
  assert.deepEqual({ ...calls.shift() }, { connectionId: 'new-api' });
  findButton(body, 'New endpoint').listeners.get('click')();
  assert.equal(picker.hidden, true);
  assert.equal(endpoint.value, '');
  assert.equal(endpoint.disabled, false);
  assert.equal(keyInput.disabled, false);
  assert.equal(filter.value, '');

  // Selecting Claude / Gemini sends wireApi and auto-detects from URL when untouched.
  const formatSelect = findNode(body, node => node.tagName === 'select' && node.attrs['aria-label'] === 'API Format');
  assert.ok(formatSelect);
  assert.deepEqual(formatSelect.children.map(c => c.textContent), ['OpenAI Chat', 'OpenAI Responses', 'Claude (Anthropic)', 'Google Gemini']);
  assert.equal(formatSelect.value, 'chat');
  endpoint.value = 'https://api.anthropic.com/v1';
  endpoint.listeners.get('input')();
  assert.equal(formatSelect.value, 'anthropic');
  endpoint.value = 'https://example.test/v1';
  endpoint.listeners.get('input')();
  assert.equal(formatSelect.value, 'chat');
  endpoint.value = 'https://generativelanguage.googleapis.com/v1beta';
  endpoint.listeners.get('input')();
  assert.equal(formatSelect.value, 'gemini');
  endpoint.value = 'https://generativelanguage.googleapis.com/v1beta/openai';
  endpoint.listeners.get('input')();
  assert.equal(formatSelect.value, 'chat');
  endpoint.value = 'https://generativelanguage.googleapis.com/v1beta';
  endpoint.listeners.get('input')();
  assert.equal(formatSelect.value, 'gemini');
  formatSelect.value = 'anthropic';
  formatSelect.listeners.get('change')();
  endpoint.value = 'https://proxy.example/v1';
  endpoint.listeners.get('input')();
  assert.equal(formatSelect.value, 'anthropic');
  endpoint.value = 'https://generativelanguage.googleapis.com/v1beta';
  formatSelect.value = 'gemini';
  formatSelect.listeners.get('change')();
  keyInput.value = 'gem-key';
  calls.length = 0;
  fetchFromForm();
  await new Promise(setImmediate);
  assert.deepEqual({ ...calls.shift() }, { baseUrl: endpoint.value, apiKey: 'gem-key', wireApi: 'gemini' });
  findButton(picker, 'Close').listeners.get('click')();
  // Manual model addition sends the current format selection.
  findButton(body, 'Add manually').listeners.get('click')();
  const manualId = findNode(body, node => node.attrs['aria-label'] === 'Model ID');
  const geminiUrl = endpoint.value;
  manualId.value = 'gemini-2.5-pro';
  manualId.listeners.get('input')();
  findButton(body, 'Add').listeners.get('click')();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.shift())), {
    baseUrl: geminiUrl, apiKey: 'gem-key', wireApi: 'gemini', models: [{ id: 'gemini-2.5-pro' }], manual: true,
  });
  // After manual save on a new endpoint, the saved source stays active for further additions.
  assert.equal(endpoint.value, geminiUrl);
  assert.equal(endpoint.disabled, true);
  assert.equal(keyInput.value, '');
  assert.equal(keyInput.placeholder, 'Uses saved key');
  const manualRow = findNode(body, node => node.dataset.testid === 'agy-lab-manual-model');
  assert.equal(manualRow.hidden, false);
  findButton(body, 'New endpoint').listeners.get('click')();

  // Manual row stays reachable on a saved source (not only custom) and sends connectionId.
  const list = findNode(body, node => node.tagName === 'ul');
  const fetchSavedBtn = findButton(list, 'Use saved key');
  fetchSavedBtn.listeners.get('click')();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  calls.length = 0;
  assert.equal(manualRow.hidden, true);
  findButton(body, 'Add manually').listeners.get('click')();
  assert.equal(manualRow.hidden, false);
  manualId.value = 'manual-saved-model';
  manualId.listeners.get('input')();
  findButton(body, 'Add').listeners.get('click')();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.shift())), {
    connectionId: 'api-saved', models: [{ id: 'manual-saved-model' }], manual: true,
  });
  assert.equal(endpoint.value, baseUrl);
  assert.equal(findButton(body, 'New endpoint').hidden, false);
  // Saving another model on the active saved source keeps the original connectionId.
  await submitModel(picker, model);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.shift())), {
    connectionId: 'api-saved', models: [model],
  });

  // Manual addition on a private cleartext HTTP endpoint warns about plaintext transport.
  nextSaved = () => savedModel('llama-new', 'llama-local', 'http://192.168.1.10:11434/v1', 'api');
  findButton(body, 'New endpoint').listeners.get('click')();
  endpoint.value = 'http://192.168.1.10:11434/v1';
  endpoint.listeners.get('input')();
  keyInput.value = '';
  findButton(body, 'Add manually').listeners.get('click')();
  manualId.value = 'llama-local';
  manualId.listeners.get('input')();
  findButton(body, 'Add').listeners.get('click')();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.match(body.textContent, /cleartext/i);
  panel.destroy();
});

async function flushPanel() {
  for (let i = 0; i < 6; i++) await new Promise(setImmediate);
}

test('API model panel offers Review only placement and an Auto Permission Review section', async () => {
  const { sandbox, run, document } = rendererFixture();
  const baseUrl = 'http://127.0.0.1:1234/v1';
  const rows = [{ ...savedModel('api-saved', 'saved-api-model', baseUrl, 'api'), efforts: ['low', 'high'] }];
  const calls = { placement: [], set: [], test: 0 };
  const api = {
    list: async () => rows,
    siwcAccounts: async () => [{ id: 'acct-1', active: true, sharing: true, status: 'connected', account: { email: 'a@example.com' } }],
    setPlacement: async (id, placement) => { calls.placement.push([id, placement]); },
    setOrchestratorOnly: async () => { throw new Error('legacy setter must not be used'); },
    autoReviewGet: async () => ({ config: { mode: 'default' } }),
    autoReviewSet: async input => { calls.set.push({ ...input }); return { ...input }; },
    autoReviewTest: async () => { calls.test++; return 'review OK'; },
  };
  run('lab-panel-models.js');
  const panel = sandbox.__agyLabUi.mountModelsPanel(document.body, { api, lang: 'en-US', scope: 'api' });
  await panel.refresh();
  await flushPanel();
  const body = document.body;

  const placement = findNode(body, node => node.tagName === 'select' && /Placement/.test(node.title || ''));
  assert.ok(placement);
  assert.equal(placement.children.length, 3);
  assert.match(placement.textContent, /Review only/);
  placement.value = 'review';
  placement.listeners.get('change')();
  await flushPanel();
  assert.deepEqual(calls.placement, [['api-saved', 'review']]);
  assert.match(body.textContent, /used only for Auto permission review/);

  const section = findNode(body, node => node.dataset.testid === 'agy-lab-auto-review-section');
  assert.ok(section);
  assert.match(section.textContent, /Auto Permission Review/);
  const [mode, , connection] = section.querySelectorAll('select');

  mode.value = 'chatgpt';
  mode.listeners.get('change')();
  await flushPanel();
  assert.deepEqual(calls.set, [{ mode: 'chatgpt', accountId: null, effort: null }]);

  mode.value = 'connection';
  mode.listeners.get('change')();
  await flushPanel();
  assert.equal(calls.set.length, 1, 'switching to connection without a pick must not save');

  connection.value = 'api-saved';
  connection.listeners.get('change')();
  await flushPanel();
  assert.deepEqual(calls.set[1], { mode: 'connection', connectionId: 'api-saved', effort: null });

  findButton(section, 'Test review model').listeners.get('click')();
  await flushPanel();
  assert.equal(calls.test, 1);
  assert.match(body.textContent, /review OK/);
  panel.destroy();
});

test('API model panel omits Auto Permission Review when the bridge lacks it', async () => {
  const { sandbox, run, document } = rendererFixture();
  const api = {
    list: async () => [savedModel('api-saved', 'saved-api-model', 'http://127.0.0.1:1234/v1', 'api')],
    siwcAccounts: async () => [],
  };
  run('lab-panel-models.js');
  const panel = sandbox.__agyLabUi.mountModelsPanel(document.body, { api, lang: 'en-US', scope: 'api' });
  await panel.refresh();
  await flushPanel();
  assert.equal(findNode(document.body, node => node.dataset.testid === 'agy-lab-auto-review-section'), undefined);
  assert.match(document.body.textContent, /saved-api-model/);
  const placement = findNode(document.body, node => node.tagName === 'select' && /Placement/.test(node.title || ''));
  assert.equal(placement.children.length, 2, 'Review only needs the placement bridge');
  assert.doesNotMatch(placement.textContent, /Review only/);
  panel.destroy();
});

test('API model panel refresh reloads Auto Permission Review config and accounts idempotently', async () => {
  const { sandbox, run, document } = rendererFixture();
  const rows = [savedModel('api-saved', 'saved-api-model', 'http://127.0.0.1:1234/v1', 'api')];
  const accounts = [{ id: 'acct-1', active: true, sharing: true, status: 'connected', account: { email: 'a@example.com' } }];
  let state = { config: { mode: 'default' }, error: 'Auto review config is corrupt' };
  let reads = 0;
  const api = {
    list: async () => rows,
    siwcAccounts: async () => accounts.map(account => ({ ...account })),
    setPlacement: async () => {},
    autoReviewGet: async () => { reads++; return state; },
    autoReviewSet: async input => input,
    autoReviewTest: async () => 'ok',
  };
  run('lab-panel-models.js');
  const panel = sandbox.__agyLabUi.mountModelsPanel(document.body, { api, lang: 'en-US', scope: 'api' });
  await flushPanel();
  await panel.refresh();
  await panel.refresh();
  await flushPanel();
  assert.ok(reads >= 3, 'refresh must reload the review configuration');
  const section = findNode(document.body, node => node.dataset.testid === 'agy-lab-auto-review-section');
  const [mode, account] = section.querySelectorAll('select');
  assert.equal(mode.children.length, 4);
  assert.equal(mode.textContent.match(/Corrupt config/g).length, 1, 'corrupt option is rendered once');
  assert.equal(mode.disabled, false, 'a corrupt config can be repaired by choosing a mode');
  assert.match(section.textContent, /Auto review config is corrupt/);

  state = { config: { mode: 'chatgpt', accountId: null, effort: null } };
  accounts.push({ id: 'acct-2', active: false, sharing: true, status: 'connected', account: { email: 'b@example.com' } });
  await panel.refresh();
  await flushPanel();
  assert.equal(mode.children.length, 3);
  assert.doesNotMatch(mode.textContent, /Corrupt config/);
  assert.match(account.textContent, /b@example\.com/);
  assert.doesNotMatch(section.textContent, /Auto review config is corrupt/);

  api.autoReviewGet = async () => { throw new Error('bridge offline'); };
  await panel.refresh();
  await flushPanel();
  assert.equal(mode.disabled, true, 'a failed load disables edits until the next successful refresh');
  assert.match(section.textContent, /bridge offline/);
  api.autoReviewGet = async () => state;
  await panel.refresh();
  await flushPanel();
  assert.equal(mode.disabled, false);
  assert.doesNotMatch(section.textContent, /bridge offline/);
  panel.destroy();
});

test('ChatGPT accounts fetch and save subscription models in place without showing API form fields', async () => {
  const { sandbox, run, document } = rendererFixture();
  const baseUrl = 'https://api.openai.com/v1';
  const model = { id: 'new-subscription-model' };
  const calls = [];
  const rows = [
    savedModel('api-saved', 'saved-api-model', 'http://127.0.0.1:1234/v1', 'api'),
  ];
  const api = {
    list: async () => rows,
    siwcAccounts: async () => [{ id: 'signed-in', active: true, sharing: true, status: 'connected' }],
    discover: async input => { calls.push(input); return [model]; },
    saveDiscovered: async input => {
      calls.push(input);
      const saved = savedModel('new-siwc', model.id, baseUrl, 'siwc');
      rows.push(saved);
      return [saved];
    },
  };
  run('lab-panel-models.js');
  const mount = sandbox.__agyLabUi.mountModelsPanel;
  const scopes = [];
  sandbox.__agyLabUi.mountModelsPanel = (slot, options) => {
    scopes.push(options.scope);
    return mount(slot, options);
  };
  run('lab-panel-chatgpt.js');
  const accounts = sandbox.__agyLabUi.mountChatgptAccounts(document.body, { api, lang: 'en-US' });
  await new Promise(setImmediate);

  const subscription = findNode(document.body, node => node.dataset.testid === 'agy-lab-chatgpt-quota-section');
  assert.deepEqual(scopes, ['siwc']);
  const modelsRoot = findNode(subscription, node => node.dataset.testid === 'agy-lab-models-panel');
  assert.equal(modelsRoot.hidden, true);
  assert.doesNotMatch(subscription.textContent, /saved-api-model/);
  assert.ok(!findNode(subscription, node => node.type === 'url' || node.type === 'password'));
  const picker = findNode(subscription, node => node.dataset.testid === 'agy-lab-model-picker');
  assert.equal(picker.hidden, true);
  const fetch = findButton(subscription, 'Fetch models');
  assert.equal(fetch.hidden, false);
  fetch.listeners.get('click')();
  await new Promise(setImmediate);
  assert.deepEqual({ ...calls[0] }, { authType: 'siwc' });
  assert.equal(picker.scrolled, true);
  assert.equal(picker.hidden, false);
  await submitModel(picker, model);
  assert.deepEqual({ ...calls[1], models: Array.from(calls[1].models) }, { authType: 'siwc', siwcAccountId: 'signed-in', models: [model] });
  assert.equal(picker.hidden, true);
  assert.match(subscription.textContent, /new-subscription-model/);
  assert.doesNotMatch(modelsRoot.textContent, /ChatGPT 订阅|api\.openai\.com/);
  assert.match(subscription.textContent, /Saved 1 model/);
  assert.equal(modelsRoot.hidden, false);
  assert.equal(findButton(subscription, 'Use saved key'), undefined, 'only the section header fetches subscription models');
  accounts.destroy();
});

test('ChatGPT quota shows per-account sources without guessing the exhausted window', async t => {
  const { sandbox, run, document } = rendererFixture();
  const now = Math.floor(Date.now() / 1000);
  const api = {
    siwcAccounts: async () => [
      { id: 'acct-a', active: true, sharing: true, status: 'connected', account: { email: 'a@example.test' } },
      { id: 'acct-b', active: false, sharing: true, status: 'connected', account: { email: 'b@example.test' } },
    ],
    siwcQuota: async () => ({
      bridgeEnabled: false,
      accounts: [
        {
          accountId: 'acct-a', planLabel: 'Plus', quotaAuthStatus: 'connected', source: 'wham-oauth',
          weekly: { remainingFraction: 0.84, resetsAt: now + 604800 },
          fiveHour: { remainingFraction: 0.14, resetsAt: now + 18000 },
          localUsage: { window7d: { inputTokens: 31_000_000, outputTokens: 0, requests: 106 }, window5h: { inputTokens: 5_000_000, outputTokens: 0, requests: 12 } },
        },
        {
          accountId: 'acct-b', planLabel: 'Pro Lite', quotaAuthStatus: 'connected', source: 'codex-bridge',
          weekly: { remainingFraction: 0 }, fiveHour: null, limitHitAt: now * 1000,
          localUsage: { window7d: { inputTokens: 7_800_000, outputTokens: 0, requests: 44 }, window5h: { inputTokens: 0, outputTokens: 0, requests: 0 } },
        },
      ],
    }),
  };
  run('lab-panel-chatgpt.js');
  const panel = sandbox.__agyLabUi.mountChatgptAccounts(document.body, { api, lang: 'zh-CN', includeModels: false });
  t.after(() => panel.destroy());
  await new Promise(setImmediate);

  const table = findNode(document.body, node => node.dataset.testid === 'agy-lab-chatgpt-accounts-quota');
  assert.ok(table, 'renders unified quota table');
  const rowA = findNode(table, node => node.dataset.testid === 'agy-lab-chatgpt-row-acct-a');
  const rowB = findNode(table, node => node.dataset.testid === 'agy-lab-chatgpt-row-acct-b');
  assert.match(rowA.textContent, /a@example\.test/);
  assert.match(rowA.textContent, /Plus/);
  assert.match(rowA.textContent, /周84%/);
  assert.match(rowA.textContent, /5h14%/);
  assert.match(rowA.textContent, /31M · 106 次/);
  assert.match(rowB.textContent, /Pro Lite/);
  assert.match(rowB.textContent, /周0%/);
  assert.match(rowB.textContent, /已达限额/);
  assert.doesNotMatch(rowB.textContent, /5h/);
  assert.match(findNode(rowA, node => node.className === 'agy-lab-qpill').title, /ChatGPT 实时额度.*重置/);
  assert.equal(findNode(rowB, node => node.className === 'agy-lab-qpill').title, '周 剩余 0% · 本机 Codex');
  assert.equal(findNode(document.body, node => String(node.className || '').includes('agy-lab-qgrid')), undefined);
});

test('expired ChatGPT windows disappear without losing the source of the remaining window', () => {
  const { sandbox } = rendererFixture();
  const state = sandbox.__agyLabUi.createQuotaSnapshotState(() => {});
  state.accept({ accounts: [{
    source: 'siwc-header',
    fiveHour: { remainingFraction: 0.25, resetsAt: Math.floor(Date.now() / 1000) - 60 },
    weekly: { remainingFraction: 0.75 },
  }] });
  const [account] = state.read().accounts;
  assert.equal(account.fiveHour, null);
  assert.equal(account.weekly.remainingFraction, 0.75);
  assert.equal(account.source, 'siwc-header');
});

test('ChatGPT account changes lock and invalidate the subscription model picker', async () => {
  const { sandbox, run, document } = rendererFixture();
  const accountsFor = active => ['account-a', 'account-b'].map(id => ({
    id, active: id === active, sharing: true, status: 'connected', account: { email: `${id}@example.test` },
  }));
  let current = accountsFor('account-a');
  const switched = Promise.withResolvers(), removed = Promise.withResolvers(), lateDiscovery = Promise.withResolvers();
  const saveCalls = [];
  let queries = 0;
  const api = {
    list: async () => [], siwcAccounts: async () => current,
    discover: async () => ++queries === 1 ? [{ id: 'model-from-a' }] : lateDiscovery.promise,
    saveDiscovered: async input => { saveCalls.push(input); return []; },
    siwcActivate: async () => switched.promise,
    siwcRemove: async () => removed.promise,
  };
  run('lab-panel-models.js');
  run('lab-panel-chatgpt.js');
  const panel = sandbox.__agyLabUi.mountChatgptAccounts(document.body, { api, lang: 'en-US' });
  await new Promise(setImmediate);
  const picker = findNode(document.body, node => node.dataset.testid === 'agy-lab-model-picker');
  findButton(document.body, 'Fetch models').listeners.get('click')();
  await new Promise(setImmediate);
  const choice = findNode(picker, node => node.type === 'checkbox' && node.value === 'model-from-a');
  choice.checked = true;
  findNode(picker, node => node.attrs.role === 'group').listeners.get('change')({ target: choice });
  const save = findButton(picker, 'Add selected');
  assert.equal(save.disabled, false);
  findButton(document.body, 'Switch').listeners.get('click')();
  assert.equal(save.disabled, true);
  picker.parentElement.listeners.get('submit')({ preventDefault() {} });
  assert.equal(saveCalls.length, 0);
  current = accountsFor('account-b');
  switched.resolve(current);
  await new Promise(setImmediate);
  assert.equal(picker.hidden, true);

  findButton(document.body, 'Fetch models').listeners.get('click')();
  await new Promise(setImmediate);
  assert.equal(queries, 2);
  findButton(document.body, 'Remove').listeners.get('click')();
  current = [accountsFor('account-a')[0]];
  removed.resolve({ accounts: current });
  await new Promise(setImmediate);
  lateDiscovery.resolve([{ id: 'stale-model-from-b' }]);
  await new Promise(setImmediate);
  assert.equal(picker.hidden, true);
  assert.equal(findNode(picker, node => node.value === 'stale-model-from-b'), undefined);
  assert.equal(saveCalls.length, 0);
  panel.destroy();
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

test('isEligibleHubSender restricts Lab IPC to top-level loopback HTTP or HTTPS Hub windows', () => {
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

  const plainHttp = makeContents({ id: 5, session: defaultSession, url: 'http://127.0.0.1:45678/' });
  assert.equal(isEligibleHubSender({ sender: plainHttp, senderFrame: plainHttp.mainFrame }, defaultSession), true);
  for (const url of ['http://example.com/', 'https://example.com/', 'file:///tmp/index.html']) {
    const external = makeContents({ id: 4, session: defaultSession, url });
    assert.equal(isEligibleHubSender({ sender: external, senderFrame: external.mainFrame }, defaultSession), false);
  }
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

  const readyHubIds = [];
  const shell = createLabShell({
    app,
    session: { defaultSession },
    BrowserWindow,
    powertoolsEnabled: false,
    assetsDir: LAB_DIR,
    onHubReady: contents => readyHubIds.push(contents.id),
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
  assert.deepEqual(readyHubIds, [10, 11]);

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
    setTimeout: () => 1, clearTimeout() {},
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

test('lab-panel-popover renders synchronously from pushed and retained snapshots while revalidating in background', async () => {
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

  let panel = new FakeNode('div');
  const nativeQuota = new FakeNode('div');
  nativeQuota._text = 'Usage Weekly limit';
  panel.append(nativeQuota);
  let open = false;
  let reads = 0;
  let pendingRead = null;
  let quotaChangeCb = null;
  let mutationCb = null;
  let expireQuota;
  let now = Date.now();
  const sandbox = {
    window: null, top: null, globalThis: null,
    location: { protocol: 'https:', hostname: '127.0.0.1' },
    navigator: { language: 'en-US' },
    __agyLocalization: { language: 'zh-CN' },
    Date: { now: () => now }, Math, Number, String, JSON, Array, Object,
    setTimeout: fn => { expireQuota = fn; return 1; }, clearTimeout() { expireQuota = undefined; },
    MutationObserver: class { constructor(cb) { mutationCb = cb; } observe() {} },
    document: {
      documentElement: { lang: 'en' },
      createElement: tag => new FakeNode(tag),
      createElementNS: (_ns, tag) => new FakeNode(tag),
      createTextNode: text => String(text),
      querySelectorAll: sel => (open && sel === '[data-testid="model-quota-panel"]' ? [panel] : []),
    },
    __agyLabBridge: {
      invoke: async cmd => {
        assert.equal(cmd, 'siwc-quota');
        reads++;
        return pendingRead;
      },
      on: (ev, fn) => { if (ev === 'siwc-quota-changed') quotaChangeCb = fn; return () => {}; },
    },
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(coreSrc, sandbox);
  vm.runInNewContext(popoverSrc, sandbox);

  const nowSec = Math.floor(Date.now() / 1000);
  const pushed = {
    revision: 1,
    accounts: [{
      accountId: 'default', active: true, status: 'connected', sharing: true,
      email: 'alice@example.com', planLabel: 'Plus', source: 'wham-oauth',
      weekly: { remainingFraction: 0.62, resetsAt: nowSec + 3 * 86400 },
      fiveHour: { remainingFraction: 0.31, resetsAt: nowSec + 7200 },
    }],
  };

  // Main process pushes cached snapshot on Hub ready while popover is closed -> zero IPC queries.
  quotaChangeCb(pushed);
  assert.equal(reads, 0);

  // Opening the popover renders synchronously BEFORE slow IPC resolves, in Chinese via __agyLocalization.
  let resolveSlow;
  pendingRead = new Promise(resolve => { resolveSlow = resolve; });
  open = true;
  mutationCb();
  const firstRender = panel.querySelector('[data-agy-lab-quota-popover]');
  assert.ok(firstRender, 'popover must render cached quota synchronously on frame 0');
  assert.match(firstRender.textContent, /ChatGPT 订阅/);
  assert.match(firstRender.textContent, /62% left/);
  assert.match(firstRender.textContent, /31% left/);
  assert.equal(reads, 1);

  // Background revalidation smoothly updates numbers in place once IPC resolves.
  resolveSlow({
    revision: 2,
    accounts: [{
      ...pushed.accounts[0],
      weekly: { remainingFraction: 0.58, resetsAt: nowSec + 3 * 86400 },
      fiveHour: { remainingFraction: 0.25, resetsAt: nowSec + 7200 },
    }],
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(panel.querySelector('[data-agy-lab-quota-popover]').textContent, /58% left/);
  assert.match(panel.querySelector('[data-agy-lab-quota-popover]').textContent, /25% left/);

  // Closing and reopening a freshly mounted panel retains the snapshot and renders synchronously again.
  open = false;
  mutationCb();
  panel = new FakeNode('div');
  panel.append(nativeQuota);
  let resolveDelayed;
  pendingRead = new Promise(resolve => { resolveDelayed = resolve; });
  open = true;
  mutationCb();
  const secondRender = panel.querySelector('[data-agy-lab-quota-popover]');
  assert.ok(secondRender, 'reopening a fresh popover must still render immediately from retained snapshot');
  assert.match(secondRender.textContent, /58% left/);
  assert.match(secondRender.textContent, /25% left/);

  // Expired window in a pushed snapshot is filtered out rather than flashing stale numbers.
  quotaChangeCb({
    revision: 3,
    accounts: [{
      ...pushed.accounts[0],
      source: 'codex-bridge',
      fiveHour: { remainingFraction: 0.1, resetsAt: nowSec - 60 },
      weekly: { remainingFraction: 0.58, resetsAt: nowSec + 3 * 86400, expiresAt: now + 600_000 },
    }],
  });
  const filteredText = panel.querySelector('[data-agy-lab-quota-popover]').textContent;
  assert.match(filteredText, /58% left/);
  assert.doesNotMatch(filteredText, /10% left/);

  // Older invoke replies or pushes must not reintroduce the previous account after a push.
  resolveDelayed({ ...pushed, revision: 2 });
  await new Promise(resolve => setImmediate(resolve));
  quotaChangeCb({ ...pushed, revision: 1 });
  assert.match(panel.querySelector('[data-agy-lab-quota-popover]').textContent, /58% left/);

  // No DOM mutation or network revalidation is needed to remove Codex at its 10-minute deadline.
  now += 600_000;
  expireQuota();
  assert.equal(panel.querySelector('[data-agy-lab-quota-popover]'), null);

  for (const [index, [source, validMs]] of [['siwc-header', 900_000], ['wham-oauth', 18_000_000]].entries()) {
    quotaChangeCb({
      revision: 4 + index,
      accounts: [{
        ...pushed.accounts[0], source, weekly: null,
        fiveHour: { remainingFraction: 0.70, expiresAt: now + validMs },
      }],
    });
    assert.match(panel.querySelector('[data-agy-lab-quota-popover]').textContent, /70% left/);
    now += validMs;
    expireQuota();
    assert.equal(panel.querySelector('[data-agy-lab-quota-popover]'), null);
  }
});

test('API model panel offers Compact settings over API and ChatGPT models and preserves unrelated fields', async () => {
  const { sandbox, run, document } = rendererFixture();
  const rows = [
    { ...savedModel('api-saved', 'saved-api-model', 'http://127.0.0.1:1234/v1', 'api'), efforts: ['low', 'high'] },
    savedModel('siwc-saved', 'saved-subscription-model', 'https://api.openai.com/v1', 'siwc'),
  ];
  const saves = [];
  let tests = 0;
  let state = { config: { mode: 'default', autoCompactEnabled: false, autoCompactThreshold: 100 } };
  const api = {
    list: async () => rows,
    siwcAccounts: async () => [
      { id: 'acct-1', active: true, sharing: true, status: 'connected', account: { email: 'a@example.com' } },
      { id: 'acct-2', active: false, sharing: true, status: 'connected', account: { email: 'b@example.com' } },
    ],
    compactGet: async () => state,
    compactSet: async input => { saves.push({ ...input }); return { ...input }; },
    compactTest: async () => { tests++; return 'compact OK'; },
  };
  run('lab-panel-models.js');
  const panel = sandbox.__agyLabUi.mountModelsPanel(document.body, { api, lang: 'en-US', scope: 'api' });
  await panel.refresh();
  await flushPanel();
  const section = findNode(document.body, node => node.dataset.testid === 'agy-lab-compact-section');
  assert.ok(section);
  assert.match(section.textContent, /Context Compact/);
  const [mode, connection, account] = section.querySelectorAll('select');
  const [auto, threshold] = section.querySelectorAll('input');
  assert.match(connection.textContent, /saved-api-model/);
  assert.match(connection.textContent, /saved-subscription-model/, 'subscription models are offered in the API panel');
  assert.equal(findNode(section, node => node.tagName === 'button').disabled, true);

  auto.checked = true;
  auto.listeners.get('change')();
  await flushPanel();
  assert.deepEqual(saves.at(-1), { mode: 'default', autoCompactEnabled: true, autoCompactThreshold: 100 });

  mode.value = 'connection';
  mode.listeners.get('change')();
  await flushPanel();
  assert.equal(saves.length, 1, 'choosing a saved model mode without a model does not save');
  // Changing the threshold meanwhile keeps the saved default model, not an empty connection.
  threshold.value = '3';
  threshold.listeners.get('change')();
  await flushPanel();
  assert.deepEqual(saves.at(-1), { mode: 'default', autoCompactEnabled: true, autoCompactThreshold: 3 });

  mode.value = 'connection';
  mode.listeners.get('change')();
  connection.value = 'siwc-saved';
  connection.listeners.get('change')();
  await flushPanel();
  assert.deepEqual(saves.at(-1), { mode: 'connection', connectionId: 'siwc-saved', accountId: null, effort: null,
    autoCompactEnabled: true, autoCompactThreshold: 3 });
  assert.equal(account.parentElement.hidden, false, 'ChatGPT models show the account picker');
  account.value = 'acct-2';
  account.listeners.get('change')();
  await flushPanel();
  assert.equal(saves.at(-1).accountId, 'acct-2');
  assert.equal(saves.at(-1).autoCompactThreshold, 3);

  const count = saves.length;
  threshold.value = '0';
  threshold.listeners.get('change')();
  await flushPanel();
  assert.equal(saves.length, count, 'invalid thresholds are not saved');
  assert.equal(threshold.value, '3');
  assert.match(document.body.textContent, /integer from 1 to 10000/);

  connection.value = 'api-saved';
  connection.listeners.get('change')();
  await flushPanel();
  assert.equal(account.parentElement.hidden, true, 'API models hide the account picker');
  findButton(section, 'Test Compact model').listeners.get('click')();
  await flushPanel();
  assert.equal(tests, 1);
  assert.match(document.body.textContent, /compact OK/);

  state = { config: { mode: 'default', autoCompactEnabled: false, autoCompactThreshold: 100 }, error: 'Compact config is corrupt' };
  await panel.refresh();
  await flushPanel();
  assert.match(section.textContent, /Compact config is corrupt/);
  assert.match(mode.textContent, /Corrupt config/);
  panel.destroy();
});

test('Compact settings are absent in the subscription view and without the bridge, and the legacy script parses', async () => {
  for (const [scope, extra] of [['siwc', { compactGet: async () => ({ config: { mode: 'default' } }) }], ['api', {}]]) {
    const { sandbox, run, document } = rendererFixture();
    run('lab-panel-models.js');
    const panel = sandbox.__agyLabUi.mountModelsPanel(document.body, {
      api: { list: async () => [], siwcAccounts: async () => [], ...extra }, lang: 'en-US', scope,
    });
    await panel.refresh();
    await flushPanel();
    assert.equal(findNode(document.body, node => node.dataset.testid === 'agy-lab-compact-section'), undefined, scope);
    panel.destroy();
  }
  const src = fs.readFileSync(path.join(LAB_DIR, 'compact-ui.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(src, { filename: 'compact-ui.js' }));
  const html = fs.readFileSync(path.join(LAB_DIR, 'connections.html'), 'utf8');
  for (const id of ['compactMode', 'compactConnection', 'compactAccount', 'compactEffort', 'compactTest',
    'compactAutoEnabled', 'compactAutoThreshold', 'compactNote']) assert.match(html, new RegExp(`id="${id}"`));
});

test('lab-panel-popover mounts inside the native scrollable quota list instead of overlaying below it', async () => {
  const coreSrc = fs.readFileSync(path.join(LAB_DIR, 'lab-panel-core.js'), 'utf8');
  const popoverSrc = fs.readFileSync(path.join(LAB_DIR, 'lab-panel-popover.js'), 'utf8');

  class FakeDomNode {
    constructor(tag) {
      this.tagName = tag;
      this.nodeType = 1;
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
        if (item.parentElement) item.remove();
        item.parentElement = this;
        this.children.push(item);
      }
    }
    appendChild(item) { this.append(item); return item; }
    insertBefore(item, ref) {
      if (item.parentElement) item.remove();
      const idx = ref ? this.children.indexOf(ref) : -1;
      item.parentElement = this;
      if (idx >= 0) this.children.splice(idx, 0, item);
      else this.children.push(item);
      return item;
    }
    replaceChildren(...items) {
      for (const child of this.children) child.parentElement = null;
      this.children = [];
      this._text = '';
      this.append(...items);
    }
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter(c => c !== this);
      this.parentElement = null;
    }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i > 0 ? this.parentElement.children[i - 1] : null;
    }
    get nextSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 ? (this.parentElement.children[i + 1] || null) : null;
    }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(' '); }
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

  const panel = new FakeDomNode('div');
  const header = new FakeDomNode('div');
  header._text = '用量';
  const refreshing = new FakeDomNode('div');
  refreshing.setAttribute('data-testid', 'model-quota-refreshing');
  const separator = new FakeDomNode('div');
  const footer = new FakeDomNode('div');
  footer.setAttribute('data-testid', 'model-quota-plan-footer');
  panel.append(header, refreshing, separator, footer);

  let open = true;
  let svgNodes = 0;
  let mutationCb = null;
  let quotaChangeCb = null;
  const nowSec = Math.floor(Date.now() / 1000);
  const snapshot = {
    revision: 1,
    accounts: [{
      accountId: 'default', active: true, status: 'connected', sharing: true,
      email: 'alice@example.com', planLabel: 'Pro', source: 'wham-oauth',
      weekly: { remainingFraction: 0.18, resetsAt: nowSec + 2 * 86400 },
      fiveHour: { remainingFraction: 0.58, resetsAt: nowSec + 4 * 3600 },
    }],
  };

  const sandbox = {
    window: null, top: null, globalThis: null,
    location: { protocol: 'https:', hostname: '127.0.0.1' },
    navigator: { language: 'en-US' },
    setTimeout: () => 1, clearTimeout() {},
    Date, Math, Number, String, JSON, Array, Object,
    MutationObserver: class { constructor(cb) { mutationCb = cb; } observe() {} },
    document: {
      documentElement: { lang: 'en' },
      createElement: tag => new FakeDomNode(tag),
      createElementNS: (_ns, tag) => { svgNodes++; return new FakeDomNode(tag); },
      createTextNode: text => String(text),
      querySelectorAll: sel => (open && sel === '[data-testid="model-quota-panel"]' ? [panel] : []),
    },
    __agyLabBridge: {
      invoke: async () => snapshot,
      on: (ev, fn) => { if (ev === 'siwc-quota-changed') quotaChangeCb = fn; return () => {}; },
    },
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(coreSrc, sandbox);
  vm.runInNewContext(popoverSrc, sandbox);
  quotaChangeCb(snapshot);

  // While refreshing (no scroll container yet), fallback mounts into panel before the footer separator.
  const injected = panel.querySelector('[data-agy-lab-quota-popover]');
  assert.ok(injected);
  assert.equal(injected.parentElement, panel);
  assert.equal(injected.nextSibling, separator);
  assert.equal(injected.className, 'flex flex-col gap-px mt-1');

  // Once native quota finishes loading and replaces refreshing with the scrollable list, host migrates inside it.
  const scrollList = new FakeDomNode('div');
  scrollList.className = 'flex flex-col gap-1 min-h-0 overflow-y-auto custom-scrollbar';
  const geminiGroup = new FakeDomNode('div');
  geminiGroup._text = 'Gemini 模型 周限额';
  const claudeGroup = new FakeDomNode('div');
  claudeGroup._text = 'Claude 和 GPT 模型 周限额';
  scrollList.append(geminiGroup, claudeGroup);
  refreshing.remove();
  panel.insertBefore(scrollList, separator);

  const svgBeforeMigrate = svgNodes;
  mutationCb();
  assert.equal(injected.parentElement, scrollList, 'ChatGPT quota must live inside the native scroll list');
  assert.equal(scrollList.lastElementChild, injected);
  assert.equal(injected.className, 'flex flex-col gap-px');
  assert.equal(injected.getAttribute('role'), 'group');
  assert.deepEqual(panel.children, [header, scrollList, separator, footer]);
  assert.equal(svgNodes, svgBeforeMigrate, 'migrating into the scroll list reuses existing rings');

  // If React appends another native group after host, MutationObserver moves host back to the end without rebuilding rings.
  const extraGroup = new FakeDomNode('div');
  extraGroup._text = '其他模型';
  scrollList.append(extraGroup);
  mutationCb();
  assert.equal(scrollList.lastElementChild, injected);
  assert.equal(svgNodes, svgBeforeMigrate);

  // Switching native text to English while injected node resides inside scrollList must not read injected Chinese text.
  header._text = 'Usage';
  geminiGroup._text = 'Gemini Models Weekly limit';
  claudeGroup._text = 'Claude and GPT Models Weekly limit';
  extraGroup._text = '';
  mutationCb();
  assert.match(injected.textContent, /ChatGPT Subscription/);
  assert.match(injected.textContent, /Weekly limit/);
});

test('split API forms keep Auto Review and Compact cards mounted and mutually locked during discovery', async () => {
  const { sandbox, run, document } = rendererFixture();
  const baseUrl = 'https://gateway.example.test/v1';
  const rows = [savedModel('main', 'gpt-fixture', baseUrl, 'api')];
  const discovery = Promise.withResolvers();
  const saves = [];
  const tests = [];
  const api = {
    list: async () => rows,
    siwcAccounts: async () => [],
    autoReviewGet: async () => ({ config: { mode: 'connection', connectionId: 'main', effort: null } }),
    compactGet: async () => ({ config: { mode: 'connection', connectionId: 'main', accountId: null,
      effort: null, autoCompactEnabled: true, autoCompactThreshold: 12 } }),
    autoReviewTest: async () => { tests.push('review'); return 'review OK'; },
    compactTest: async () => { tests.push('compact'); return 'compact OK'; },
    discover: async () => discovery.promise,
    saveDiscovered: async input => { saves.push(input); return [savedModel('new', 'new-model', baseUrl, 'api')]; },
  };
  run('lab-panel-models.js');
  const panel = sandbox.__agyLabUi.mountModelsPanel(document.body, { api, lang: 'en-US', scope: 'api' });
  await flushPanel();
  const root = findNode(document.body, node => node.dataset.testid === 'agy-lab-models-panel');
  const review = findNode(root, node => node.dataset.testid === 'agy-lab-auto-review-section');
  const compact = findNode(root, node => node.dataset.testid === 'agy-lab-compact-section');
  const picker = findNode(root, node => node.dataset.testid === 'agy-lab-model-picker');
  const endpoint = findNode(root, node => node.type === 'url');
  const fetchForm = endpoint.parentElement.parentElement;
  const pickerForm = picker.parentElement;
  assert.ok(review && compact);
  assert.equal(review.parentElement, root);
  assert.equal(compact.parentElement, root);
  assert.notEqual(fetchForm, pickerForm);
  assert.equal(fetchForm.tagName, 'form');
  assert.equal(pickerForm.tagName, 'form');
  assert.equal(findNode(compact, node => node.type === 'number').value, '12');

  endpoint.value = baseUrl;
  fetchForm.listeners.get('submit')({ preventDefault() {} });
  assert.equal(findButton(review, 'Test review model').disabled, true);
  assert.equal(findButton(compact, 'Test Compact model').disabled, true);
  discovery.resolve([{ id: 'new-model' }]);
  await flushPanel();
  assert.equal(findButton(review, 'Test review model').disabled, false);
  assert.equal(findButton(compact, 'Test Compact model').disabled, false);
  const filter = findNode(picker, node => node.type === 'search');
  let prevented = false;
  filter.listeners.get('keydown')({ key: 'Enter', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(saves.length, 0, 'filter Enter must not submit either form');
  await submitModel(picker, { id: 'new-model' });
  await panel.refresh();
  assert.equal(saves.length, 1);
  assert.equal(findNode(root, node => node.dataset.testid === 'agy-lab-auto-review-section'), review);
  assert.equal(findNode(root, node => node.dataset.testid === 'agy-lab-compact-section'), compact);
  assert.equal(findNode(root, node => node.type === 'url'), endpoint);
  assert.equal(findNode(compact, node => node.type === 'number').value, '12');
  findButton(review, 'Test review model').listeners.get('click')();
  await flushPanel();
  findButton(compact, 'Test Compact model').listeners.get('click')();
  await flushPanel();
  assert.deepEqual(tests, ['review', 'compact']);
  panel.destroy();
});

test('late ChatGPT account refresh cannot undo a switch or discard the new account model picker', async () => {
  const { sandbox, run, document } = rendererFixture();
  const accountsFor = active => ['account-a', 'account-b'].map(id => ({
    id, active: id === active, sharing: true, status: 'connected', account: { email: `${id}@example.test` },
  }));
  const delayed = Promise.withResolvers();
  let reads = 0;
  const saves = [];
  const api = {
    list: async () => [],
    siwcAccounts: async () => ++reads === 2 ? delayed.promise : accountsFor('account-a'),
    siwcActivate: async () => accountsFor('account-b'),
    discover: async () => [{ id: 'model-from-b' }],
    saveDiscovered: async input => {
      saves.push(input);
      return [savedModel('new', 'model-from-b', 'https://api.openai.com/v1', 'siwc')];
    },
  };
  run('lab-panel-models.js');
  run('lab-panel-chatgpt.js');
  const panel = sandbox.__agyLabUi.mountChatgptAccounts(document.body, { api, lang: 'en-US' });
  await flushPanel();
  const refresh = panel.refresh();
  findButton(document.body, 'Switch').listeners.get('click')();
  await flushPanel();
  findButton(document.body, 'Fetch models').listeners.get('click')();
  await flushPanel();
  const picker = findNode(document.body, node => node.dataset.testid === 'agy-lab-model-picker');
  assert.equal(picker.hidden, false);
  delayed.resolve(accountsFor('account-a'));
  await refresh;
  await flushPanel();
  assert.equal(picker.hidden, false, 'an outdated account list must not invalidate the current picker');
  const activeBadge = findNode(document.body, node => node.dataset.tone === 'active');
  assert.match(activeBadge.parentElement.textContent, /account-b@example\.test/);
  await submitModel(picker, { id: 'model-from-b' });
  assert.equal(saves[0].siwcAccountId, 'account-b');
  panel.destroy();
});

for (const outcome of ['resolve', 'reject']) {
  test(`subscription discovery ${outcome} after an account round-trip is discarded`, async () => {
    const { sandbox, run, document } = rendererFixture();
    const late = Promise.withResolvers();
    let accountId = 'account-a';
    let queries = 0;
    const api = {
      list: async () => [],
      discover: async () => ++queries === 1 ? late.promise : [{ id: 'fresh-model' }],
    };
    run('lab-panel-models.js');
    const panel = sandbox.__agyLabUi.mountModelsPanel(document.body, {
      api, lang: 'en-US', scope: 'siwc', getSiwcAccountId: () => accountId,
    });
    await flushPanel();
    const fetch = panel.fetchSiwcModels();
    panel.setAccountLocked(true);
    accountId = 'account-b';
    panel.invalidateSiwc();
    accountId = 'account-a';
    panel.invalidateSiwc();
    panel.setAccountLocked(false);
    if (outcome === 'resolve') late.resolve([{ id: 'stale-model' }]);
    else late.reject(new Error('stale-discovery-error'));
    await fetch;
    const picker = findNode(document.body, node => node.dataset.testid === 'agy-lab-model-picker');
    assert.equal(picker.hidden, true);
    assert.doesNotMatch(document.body.textContent, /stale-model|stale-discovery-error/);
    await panel.fetchSiwcModels();
    assert.equal(picker.hidden, false);
    assert.match(picker.textContent, /fresh-model/);
    panel.destroy();
  });
}

test('makeText defaults to Chinese only for zh locales and empty input, English for other official locales', () => {
  const { sandbox, run } = rendererFixture();
  run('lab-panel-core.js');
  const { makeText } = sandbox.__agyLabUi;
  for (const lang of ['zh-CN', 'zh-TW', '', undefined]) {
    assert.equal(makeText(lang)('中文', 'English'), '中文', `lang=${String(lang)}`);
  }
  for (const lang of ['en', 'en-US', 'ja', 'ko', 'fr', 'de', 'pl', 'es-419', 'pt-BR']) {
    assert.equal(makeText(lang)('中文', 'English'), 'English', `lang=${lang}`);
  }
});

test('standalone page prioritizes native i18n locale and live-updates on locale switch', () => {
  const { sandbox, run, document } = rendererFixture();
  const listeners = new Set();
  let snapshot = { locale: 'en', preference: 'en' };
  sandbox.navigator.language = 'zh-CN';
  sandbox.__agyLabNativeI18n = {
    getLocaleSnapshot: () => snapshot,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  let openPanel;
  sandbox.__agyLabUi.createLabApi = () => ({ onOpenPanel: cb => { openPanel = cb; } });
  sandbox.__agyLabUi.mountAccountsPanel = () => ({ destroy() {} });
  sandbox.__agyLabUi.mountModelsPanel = () => ({ destroy() {} });
  sandbox.__agyLabUi.mountSubagentModelsPanel = () => ({ destroy() {} });
  sandbox.__agyLabUi.mountEnvPanel = () => ({ destroy() {} });
  run('lab-standalone-host.js');

  const tabLabels = () => descendants(document.body)
    .filter(node => node.attrs.role === 'tab')
    .map(node => node.textContent);

  openPanel({ tab: 'accounts' });
  assert.deepEqual(tabLabels(), ['Accounts & Models', 'Environment & Tools']);

  snapshot = { locale: 'zh-CN', preference: 'zh-CN' };
  for (const fn of [...listeners]) fn();
  assert.deepEqual(tabLabels(), ['账号与模型', '环境与工具']);

  snapshot = { locale: 'ja', preference: 'ja' };
  for (const fn of [...listeners]) fn();
  assert.deepEqual(tabLabels(), ['Accounts & Models', 'Environment & Tools']);

  sandbox.__agyLabStandalone.closePage();
  assert.equal(listeners.size, 0);
});

test('native popover quota rows prioritize official i18n locale over yielded Powertools language', () => {
  const { sandbox, run, document } = rendererFixture();
  sandbox.setTimeout = () => 0;
  sandbox.clearTimeout = () => {};
  sandbox.__agyLabManaged = true;
  sandbox.__agyLocalization = { language: 'en' };
  sandbox.__agyLocalePack = null;
  sandbox.navigator.language = 'ja-JP';
  const panel = document.createElement('div');
  panel.setAttribute('data-testid', 'model-quota-panel');
  panel.getAttribute = k => panel.attrs[k] ?? null;
  const header = document.createElement('div');
  header._text = '使用量';
  panel.append(header);
  document.body.append(panel);
  const findPopover = () => descendants(panel).find(n => n.attrs['data-agy-lab-quota-popover']) || null;
  panel.querySelector = sel => (sel === '[data-agy-lab-quota-popover]' ? findPopover() : null);
  document.querySelectorAll = sel => (sel === '[data-testid="model-quota-panel"]' ? [panel] : []);
  const snapshot = {
    revision: 3,
    expiresAt: Date.now() + 60_000,
    accounts: [{
      active: true,
      status: 'connected',
      sharing: true,
      weekly: { remainingFraction: 0.8, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
      fiveHour: { remainingFraction: 0.5, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
    }],
  };
  let quotaChangeCb;
  let nativeI18nSubCb;
  sandbox.__agyLabUi.createLabApi = () => ({
    siwcQuota: async () => snapshot,
    onSiwcQuotaChange: fn => { quotaChangeCb = fn; return () => {}; },
  });
  sandbox.__agyLabNativeI18n = {
    getLocaleSnapshot: () => ({ locale: 'zh-CN', preference: 'zh-CN' }),
    subscribe: fn => { nativeI18nSubCb = fn; return () => {}; },
  };
  run('lab-panel-popover.js');

  // Official zh-CN + Powertools yielding to en still renders Chinese quota rows.
  quotaChangeCb(snapshot);
  let injected = findPopover();
  assert.ok(injected);
  assert.match(injected.textContent, /ChatGPT 订阅/);
  assert.match(injected.textContent, /周限额/);
  assert.match(injected.textContent, /5 小时限额/);

  // Live native locale switch re-renders the open popover into English fallback for ja.
  sandbox.__agyLabNativeI18n = { getLocaleSnapshot: () => ({ locale: 'ja', preference: 'ja' }) };
  header._text = '週間制限';
  nativeI18nSubCb();
  injected = findPopover();
  assert.match(injected.textContent, /ChatGPT Subscription/);
  assert.match(injected.textContent, /Weekly limit/);
  assert.match(injected.textContent, /5-hour limit/);

  // Without native i18n controller (legacy <= 2.40), fallback uses __agyLocalization.language.
  sandbox.__agyLabNativeI18n = undefined;
  sandbox.__agyLocalization = { language: 'zh-CN' };
  quotaChangeCb({ ...snapshot, revision: 5 });
  injected = findPopover();
  assert.match(injected.textContent, /ChatGPT 订阅/);
});

test('Google import binds selections to the displayed preview and discards stale lookups', async () => {
  const { sandbox } = rendererFixture();
  const previous = Promise.withResolvers();
  const batch = [{ label: 'first' }, { label: 'second' }];
  const single = [{ label: 'one' }];
  let shown;
  const preview = sandbox.__agyLabUi.createGoogleImportPreview({
    googleBackupPreview(text) {
      if (text === 'old') return previous.promise;
      return text === 'single' ? single : batch;
    },
  }, rows => { shown = rows; });

  const old = preview.preview('old');
  preview.schedule('new batch');
  assert.equal(shown.length, 0);
  assert.equal(await preview.forSubmit('new batch'), null);
  assert.equal(shown, batch);
  previous.resolve(single);
  await old;
  assert.equal(shown, batch);
  assert.equal(await preview.forSubmit('new batch'), batch);
  preview.schedule('new batch ');
  assert.equal(shown.length, 0);
  assert.equal(await preview.forSubmit('new batch '), null);
  assert.equal(await preview.forSubmit('single'), single);
  preview.invalidate();
  assert.equal(shown.length, 0);
});

test('Google import defaults valid rows on and keeps explicit choices across edits without matching by label', async () => {
  const { sandbox } = rendererFixture();
  const { preview } = require('../lab/google-import.cjs');
  const first = { email: 'same@example.test', refresh_token: '1/first-fixture' };
  const second = { email: 'same@example.test', refresh_token: '1/second-fixture' };
  const changed = { ...first, refresh_token: '1/changed-fixture' };
  let checked;
  const state = sandbox.__agyLabUi.createGoogleImportPreview({
    googleBackupPreview: text => preview(text, { selectionIds: true }),
  }, (rows, isSelected) => { checked = Array.from(rows, row => isSelected(row)); });

  const original = JSON.stringify([first, second, { email: 'missing@example.test' }]);
  const rows = await state.preview(original);
  assert.doesNotMatch(JSON.stringify(rows), /1\/(first|second)-fixture/);
  assert.deepEqual(Object.keys(rows[0]), ['label', 'selectionId']);
  assert.deepEqual(checked, [true, true, false]);
  state.select(1, false);
  state.schedule(original + ' ');
  assert.equal(await state.forSubmit(original + ' '), null);
  assert.deepEqual(checked, [true, false, false]);
  const edited = JSON.stringify([second, first, changed], null, 2);
  state.schedule(edited);
  assert.equal(await state.forSubmit(edited), null);
  assert.deepEqual(checked, [false, true, false]);
  assert.equal((await state.forSubmit(edited)).length, 3);
  state.select(1, false); // Successfully imported.
  const single = JSON.stringify(first);
  state.schedule(single);
  assert.equal(await state.forSubmit(single), null);
  assert.deepEqual(checked, [false]);
  state.invalidate();
  await state.preview(JSON.stringify([first, first]));
  assert.deepEqual(checked, [true, true]);
  state.select(0, false);
  await state.preview(JSON.stringify([first, first], null, 2));
  assert.deepEqual(checked, [false, true]);
});

test('env panel mounts Orchestrator scheduled review controls with recommended 45, bounds 30..60, and cleans up listener', async () => {
  const { sandbox, run, document } = rendererFixture();
  run('lab-panel-env.js');
  const container = document.createElement('div');
  let changeCb;
  let unsubscribed = false;
  const saved = [];
  const api = {
    orchestratorReview: async () => ({ interval: 30, active: 30, defaultInterval: 30, minInterval: 30, maxInterval: 60, recommendedInterval: 45 }),
    setOrchestratorReview: async value => {
      saved.push(value);
      return { interval: value, active: value, defaultInterval: 30, minInterval: 30, maxInterval: 60, recommendedInterval: 45, restarted: true };
    },
    onOrchestratorReviewChange: fn => {
      changeCb = fn;
      return () => { unsubscribed = true; };
    },
    proxyState: async () => ({ mode: 'system', url: '', activeSummary: 'ok' }),
    historyMode: async () => ({ mode: 'separate', active: 'separate' }),
    mcpSyncMode: async () => ({ mode: 'separate', active: 'separate' }),
  };
  const handle = sandbox.__agyLabUi.mountEnvPanel(container, { api, lang: 'zh-CN', showTools: false });
  await Promise.resolve();
  await Promise.resolve();

  const nodes = descendants(container);
  const preset = nodes.find(n => n.dataset?.testid === 'agy-lab-review-preset');
  const custom = nodes.find(n => n.dataset?.testid === 'agy-lab-review-custom');
  const apply = nodes.find(n => n.dataset?.testid === 'agy-lab-review-apply');
  const customRow = custom.parentElement;
  assert.ok(preset && custom && apply);
  assert.equal(preset.value, '30');
  assert.equal(apply.disabled, true, 'unchanged default 30 must keep Apply disabled');
  assert.equal(nodes.find(n => n.attrs?.role === 'status').textContent, '', 'loading status clears after refresh');
  assert.match(preset.textContent, /45 次（推荐）/);
  assert.equal(customRow.hidden, true);

  // Custom mode rejects < 30 and > 60.
  preset.value = 'custom';
  preset.listeners.get('change')();
  assert.equal(customRow.hidden, false);
  custom.value = '29';
  custom.listeners.get('input')();
  assert.equal(apply.disabled, true);
  custom.value = '61';
  custom.listeners.get('input')();
  assert.equal(apply.disabled, true);
  custom.value = '45';
  custom.listeners.get('input')();
  assert.equal(apply.disabled, false);

  apply.listeners.get('click')();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(saved, [45]);

  changeCb({ interval: 50, active: 50, defaultInterval: 30, minInterval: 30, maxInterval: 60, recommendedInterval: 45 });
  assert.equal(preset.value, '50');

  handle.destroy();
  assert.equal(unsubscribed, true);
});

test('lab-panel-compact-hint mounts above the composer for matching conversation panes and supports dismissal', async () => {
  const coreSrc = fs.readFileSync(path.join(LAB_DIR, 'lab-panel-core.js'), 'utf8');
  const hintSrc = fs.readFileSync(path.join(LAB_DIR, 'lab-panel-compact-hint.js'), 'utf8');
  const PANES_SELECTOR = '[data-testid="conversation-view"][data-cascade-id], [data-testid="side-question-tab-conversation"][data-cascade-id]';

  class PaneNode {
    constructor(tag, attrs = {}) {
      this.tagName = tag;
      this.attrs = { ...attrs };
      this.dataset = {};
      this.style = {};
      this.children = [];
      this.parentElement = null;
      this.className = '';
      this._text = '';
      this.listeners = new Map();
    }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    removeEventListener(type) { this.listeners.delete(type); }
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
      return (this._text || '') + this.children.map(c => (typeof c === 'string' ? c : (c.textContent || ''))).join('');
    }
    querySelector(sel) {
      for (const child of this.children) {
        if (typeof child === 'string' || !child.attrs) continue;
        if (sel === '[data-agy-lab-compact-hint]' && child.attrs['data-agy-lab-compact-hint']) return child;
        if (sel === '[data-testid="agent-input-box"]' && child.attrs['data-testid'] === 'agent-input-box') return child;
        if (sel === '[aria-label="Message input"], [data-agy-original-aria-label="Message input"]'
            && (child.attrs['aria-label'] === 'Message input' || child.attrs['data-agy-original-aria-label'] === 'Message input')) return child;
        const found = child.querySelector(sel);
        if (found) return found;
      }
      return null;
    }
  }

  const conv1 = new PaneNode('div', { 'data-testid': 'conversation-view', 'data-cascade-id': 'conv-1' });
  const conv1Body = new PaneNode('div');
  const conv1Composer = new PaneNode('div');
  const conv1Input = new PaneNode('div', { 'data-testid': 'agent-input-box' });
  conv1Composer.append(conv1Input);
  conv1Body.append(conv1Composer);
  conv1.append(conv1Body);

  const conv2 = new PaneNode('div', { 'data-testid': 'conversation-view', 'data-cascade-id': 'conv-2' });
  const conv2Body = new PaneNode('div');
  const conv2Composer = new PaneNode('div');
  conv2Composer.append(new PaneNode('div', { 'data-testid': 'agent-input-box' }));
  conv2Body.append(conv2Composer);
  conv2.append(conv2Body);

  const panes = [conv1, conv2];
  const baseItem = {
    conversationId: 'conv-1', channel: 'chatgpt', promptTokens: 220_000,
    remainingFraction: 0.15, remainingPercent: 15, window: '5h',
    limitReached: false, dismissed: false, updatedAt: 100,
  };
  const initialSnapshot = { conversations: { 'conv-1': baseItem }, switchGuard: { chatgpt: null, google: null } };
  let advisoryChangeCb = null;
  let mutationCb = null;
  const dismissCalls = [];
  const sandbox = {
    window: null, top: null, globalThis: null,
    location: { protocol: 'https:', hostname: '127.0.0.1' },
    navigator: { language: 'zh-CN' },
    MutationObserver: class { constructor(cb) { mutationCb = cb; } observe() {} },
    Promise, Set, JSON, Number, String, Array, Object, Math, Date,
    document: {
      documentElement: { lang: 'zh-CN' },
      createElement: tag => new PaneNode(tag),
      createElementNS: (_ns, tag) => new PaneNode(tag),
      createTextNode: text => { const node = new PaneNode('#text'); node._text = String(text); return node; },
      querySelectorAll: sel => (sel === PANES_SELECTOR ? panes : []),
    },
    __agyLabBridge: {
      invoke: async (cmd, ...args) => {
        if (cmd === 'compact-advisory') return initialSnapshot;
        if (cmd === 'dismiss-compact-advisory') { dismissCalls.push(...args); return null; }
        throw new Error('unexpected command ' + cmd);
      },
      on: (ev, fn) => { if (ev === 'compact-advisory-changed') advisoryChangeCb = fn; return () => {}; },
    },
  };
  sandbox.window = sandbox.top = sandbox.globalThis = sandbox;
  vm.runInNewContext(coreSrc, sandbox);
  vm.runInNewContext(hintSrc, sandbox);
  await new Promise(resolve => setImmediate(resolve));

  const hint = conv1.querySelector('[data-agy-lab-compact-hint]');
  assert.ok(hint, 'hint mounts in the matching conversation pane');
  assert.equal(hint.parentElement, conv1Composer);
  assert.equal(conv1Composer.children[0], hint, 'hint sits immediately above composer input');
  assert.equal(conv1Composer.children[1], conv1Input);
  assert.equal(hint.dataset.tone, 'warning');
  assert.equal(hint.textContent,
    '5h 额度剩余 15% · 上下文 220K，建议及时 /compact 以减少切号后产生大量的额外消耗');
  assert.equal(conv2.querySelector('[data-agy-lab-compact-hint]'), null, 'other conversations stay untouched');

  // Unrelated mutations do not duplicate the hint.
  mutationCb();
  assert.equal(conv1Composer.children.filter(c => c.attrs?.['data-agy-lab-compact-hint']).length, 1);

  // <=10% switches to critical tone and updates the percentage in place.
  advisoryChangeCb({
    conversations: { 'conv-1': { ...baseItem, remainingFraction: 0.08, remainingPercent: 8 } },
    switchGuard: { chatgpt: null, google: null },
  });
  const updated = conv1.querySelector('[data-agy-lab-compact-hint]');
  assert.equal(updated, hint);
  assert.equal(updated.dataset.tone, 'critical');
  assert.match(updated.textContent, /5h 额度剩余 8%/);

  // Dismiss button removes the hint optimistically and notifies the main process.
  const closeBtn = findNode(updated, node => node.tagName === 'button');
  assert.ok(closeBtn && !closeBtn.textContent.trim(), 'dismiss button is icon-only');
  closeBtn.listeners.get('click')({ stopPropagation() {} });
  assert.equal(conv1.querySelector('[data-agy-lab-compact-hint]'), null);
  assert.deepEqual(dismissCalls, ['conv-1']);

  // Resending the stale non-dismissed snapshot before main replies must not remount.
  advisoryChangeCb(initialSnapshot);
  assert.equal(conv1.querySelector('[data-agy-lab-compact-hint]'), null);

  // Completed compaction clears the conversation and hint.
  advisoryChangeCb({ conversations: {}, switchGuard: { chatgpt: null, google: null } });
  assert.equal(conv1.querySelector('[data-agy-lab-compact-hint]'), null);
});

test('Google account switch warns before switching when active conversation context is large', async t => {
  const { sandbox, run, document } = rendererFixture();
  run('lab-panel-google.js');
  const switched = [];
  let guard = { switchGuard: { google: { count: 1, maxPromptTokens: 220000 } } };
  const accountsFor = active => ['a@example.test', 'b@example.test'].map(email => ({
    email, current: email === active,
  }));
  const api = {
    googleAccounts: async () => ({ supported: true, importAvailable: false, accounts: accountsFor('a@example.test') }),
    googleSwitch: async email => {
      switched.push(email);
      return { supported: true, importAvailable: false, accounts: accountsFor(email) };
    },
    compactAdvisory: async () => guard,
  };
  const panel = sandbox.__agyLabUi.mountGoogleAccounts(document.body, { api, lang: 'zh-CN' });
  t.after(() => panel.destroy());
  await new Promise(setImmediate);

  const guardEl = findNode(document.body, node => node.dataset.testid === 'agy-lab-switch-guard');
  assert.ok(guardEl && guardEl.hidden === true);
  findButton(document.body, '切换').listeners.get('click')();
  await new Promise(setImmediate);
  assert.deepEqual(switched, []);
  assert.equal(guardEl.hidden, false);
  assert.match(guardEl.textContent, /当前会话上下文已达 220K/);
  assert.match(guardEl.textContent, /\/compact/);

  findButton(guardEl, '取消').listeners.get('click')();
  assert.equal(guardEl.hidden, true);
  assert.deepEqual(switched, []);

  findButton(document.body, '切换').listeners.get('click')();
  await new Promise(setImmediate);
  assert.equal(guardEl.hidden, false);
  findButton(guardEl, '仍然切换').listeners.get('click')();
  await new Promise(setImmediate);
  assert.deepEqual(switched, ['b@example.test']);
  assert.equal(guardEl.hidden, true);

  guard = { switchGuard: { google: null } };
  findButton(document.body, '切换').listeners.get('click')();
  await new Promise(setImmediate);
  assert.deepEqual(switched, ['b@example.test', 'a@example.test']);
});

test('ChatGPT account switch warns before switching when active conversation context is large', async t => {
  const { sandbox, run, document } = rendererFixture();
  run('lab-panel-chatgpt.js');
  const activated = [];
  const guard = { switchGuard: { chatgpt: { count: 1, maxPromptTokens: 240000 } } };
  const accountsFor = active => ['acct-a', 'acct-b'].map(id => ({
    id, active: id === active, sharing: true, status: 'connected', account: { email: `${id}@example.test` },
  }));
  const api = {
    siwcAccounts: async () => accountsFor('acct-a'),
    siwcQuota: async () => ({ accounts: [] }),
    siwcActivate: async id => { activated.push(id); return accountsFor(id); },
    compactAdvisory: async () => guard,
  };
  const panel = sandbox.__agyLabUi.mountChatgptAccounts(document.body, { api, lang: 'zh-CN', includeModels: false });
  t.after(() => panel.destroy());
  await new Promise(setImmediate);

  const guardEl = findNode(document.body, node => node.dataset.testid === 'agy-lab-switch-guard');
  assert.ok(guardEl && guardEl.hidden === true);
  const rowB = findNode(document.body, node => node.dataset.testid === 'agy-lab-chatgpt-row-acct-b');
  findButton(rowB, '切换').listeners.get('click')();
  await new Promise(setImmediate);
  assert.deepEqual(activated, []);
  assert.equal(guardEl.hidden, false);
  assert.match(guardEl.textContent, /当前会话上下文已达 240K/);
  assert.match(guardEl.textContent, /\/compact/);
  findButton(guardEl, '仍然切换').listeners.get('click')();
  await new Promise(setImmediate);
  assert.deepEqual(activated, ['acct-b']);
  assert.equal(guardEl.hidden, true);
});
