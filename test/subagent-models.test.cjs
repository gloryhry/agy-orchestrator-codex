'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  defaultPolicy,
  normalizePolicy,
  validatePolicy,
  readSubagentPolicy,
  writeSubagentPolicy,
  extractCatalogueModels,
  applySubagentPolicyToExperiments,
} = require('../lab/subagent-models.cjs');

test('normalizePolicy trims, deduplicates, and drops orchestrator/exec entries', () => {
  const policy = normalizePolicy({
    enabled: true,
    allowInherit: false,
    models: [
      { id: 'gemini-2.5-pro', label: 'Gemini Pro' },
      { id: 'gemini-2.5-pro', label: 'Duplicate' },
      'agy-ext-abcd1234-high',
      { id: 'agy-ext--exec-abcd1234-high', label: 'Executor companion' },
      { id: 'gemini-pro-orchestrator', label: 'Orchestrator' },
      { id: '  ', label: 'Blank' },
    ],
  });
  assert.equal(policy.enabled, true);
  assert.equal(policy.allowInherit, false);
  assert.deepEqual(policy.models, [
    { id: 'gemini-2.5-pro', label: 'Gemini Pro' },
    { id: 'agy-ext-abcd1234-high', label: 'agy-ext-abcd1234-high' },
  ]);
  assert.equal(normalizePolicy({ enabled: 1, allowInherit: 'yes' }).enabled, false);
});

test('validatePolicy rejects active policy with neither inherit nor models', () => {
  assert.throws(() => validatePolicy({ enabled: true, allowInherit: false, models: [] }),
    /至少勾选一个模型或开启/);
  assert.deepEqual(validatePolicy({ enabled: false, allowInherit: false, models: [] }),
    { enabled: false, allowInherit: false, models: [] });
  assert.equal(validatePolicy({ enabled: true, allowInherit: true, models: [] }).enabled, true);
});

test('read/write policy persists atomically and falls back on missing or corrupt files', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-subagent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(readSubagentPolicy(dir), defaultPolicy());
  const written = writeSubagentPolicy(dir, {
    enabled: true,
    allowInherit: true,
    models: [{ id: 'agy-ext-demo-high', label: 'Demo (High)' }],
  });
  assert.equal(written.enabled, true);
  assert.deepEqual(readSubagentPolicy(dir), written);

  fs.writeFileSync(path.join(dir, 'subagent-models.json'), '{corrupt');
  assert.deepEqual(readSubagentPolicy(dir), defaultPolicy());
});

test('extractCatalogueModels groups official, siwc, and api models and skips exec/orchestrator rows', () => {
  const catalogue = {
    models: {
      'gemini-pro': { displayName: 'Gemini Pro', model: 'MODEL_PLACEHOLDER_M1' },
      'gemini-flash': { displayName: 'Gemini Flash', model: 'MODEL_PLACEHOLDER_M2' },
      'gemini-pro-orchestrator': { displayName: 'Orchestrator', model: 'MODEL_PLACEHOLDER_M3' },
      'agy-ext--exec-abcd1234-high': { displayName: 'Exec', model: 'MODEL_PLACEHOLDER_M4' },
      'agy-ext-abcd1234-high': { displayName: 'External High', model: 'MODEL_PLACEHOLDER_M5' },
      'disabled-one': { displayName: 'Disabled', disabled: true, model: 'MODEL_PLACEHOLDER_M6' },
    },
    agentModelSorts: [{ groups: [{ modelIds: ['gemini-pro', 'gemini-flash'] }] }],
  };
  const connections = [
    {
      id: 'abcd1234-0000', authType: 'api', baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'test-model', efforts: ['high'], contextTokens: 128000,
    },
    {
      id: 'siwc1234-0000', authType: 'siwc', baseUrl: 'https://chatgpt.com/backend-api/codex',
      model: 'gpt-6-luna', efforts: ['low'], contextTokens: 128000,
    },
    {
      id: 'orch1234-0000', authType: 'api', baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'orchestrator-only', orchestratorOnly: true, efforts: [],
    },
  ];
  const models = extractCatalogueModels(catalogue, connections);
  const ids = models.map(m => m.id);
  assert.ok(ids.includes('gemini-pro'));
  assert.ok(ids.includes('gemini-flash'));
  assert.ok(ids.includes('agy-ext-abcd1234-high'));
  assert.ok(!ids.includes('agy-ext--exec-abcd1234-high'));
  assert.ok(!ids.includes('gemini-pro-orchestrator'));
  assert.ok(!ids.includes('disabled-one'));
  const byId = Object.fromEntries(models.map(m => [m.id, m]));
  assert.equal(byId['gemini-pro'].group, 'official');
  assert.equal(byId['agy-ext-abcd1234-high'].group, 'api');
  assert.ok(models.some(m => m.group === 'siwc'));
});

test('applySubagentPolicyToExperiments clears upstream model_options while policy is active', () => {
  const doc = {
    flags: [
      { name: 'enable-subagent-dropdown-models', boolValue: true },
      {
        name: 'invoke-subagent-config',
        stringValue: JSON.stringify({
          enabled: true,
          always_inherit_model: true,
          model_options: { options: [{ inherit: {} }] },
        }),
      },
    ],
  };
  const disabled = applySubagentPolicyToExperiments(doc, defaultPolicy());
  assert.equal(disabled, doc);
  assert.match(disabled.flags[1].stringValue, /model_options/);

  const enabled = applySubagentPolicyToExperiments(doc, { enabled: true, allowInherit: false, models: [{ id: 'm1', label: 'M1' }] });
  const parsed = JSON.parse(enabled.flags[1].stringValue);
  assert.equal(parsed.always_inherit_model, false);
  assert.equal(parsed.model_options, undefined);
  assert.equal(parsed.enabled, true);
});

function makeDom() {
  function node(tag) {
    const obj = {
      tagName: tag.toUpperCase(),
      children: [],
      listeners: {},
      style: {},
      dataset: {},
      attributes: {},
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      inert: false,
      className: '',
      setAttribute(k, v) {
        this.attributes[k] = v;
        if (k.startsWith('data-')) {
          this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
        }
      },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      dispatch(type, event = {}) {
        for (const fn of this.listeners[type] || []) fn({ target: this, preventDefault() {}, ...event });
      },
      append(...items) {
        for (const item of items) {
          if (item == null || item === false) continue;
          if (Array.isArray(item)) this.append(...item);
          else this.children.push(item);
        }
      },
      appendChild(item) { this.append(item); return item; },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      text() {
        return [this.textContent, ...this.children.map(c => typeof c === 'string' ? c : c.text())].join('');
      },
      findAll(pred, out = []) {
        if (pred(this)) out.push(this);
        for (const c of this.children) if (typeof c === 'object') c.findAll(pred, out);
        return out;
      },
    };
    return obj;
  }
  const text = s => String(s);
  const document = {
    createElement: node,
    createTextNode: text,
  };
  return { document, node };
}

test('lab-panel-subagents auto-hydrates runtime policy, renders unavailable badge, and saves toggles', async (t) => {
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '..', 'lab', 'lab-panel-subagents.js'), 'utf8');
  const { document, node } = makeDom();
  const listeners = {};
  let savedCalls = [];
  let policyListener;
  const availableModels = [
    { id: 'gemini-pro', label: 'Gemini Pro', group: 'official' },
    { id: 'agy-ext-demo-high', label: 'Demo (High)', group: 'api' },
  ];
  let currentPolicy = {
    enabled: false,
    allowInherit: false,
    models: [{ id: 'missing-model', label: 'Missing Model' }],
  };
  const api = {
    subagentModels: async () => ({ policy: currentPolicy, availableModels }),
    setSubagentModels: async input => {
      savedCalls.push(input);
      currentPolicy = { ...input };
      return { policy: currentPolicy, availableModels };
    },
    onSubagentModelsChange: fn => { policyListener = fn; return () => { policyListener = null; }; },
  };
  const uiModule = {
    createLabApi: () => api,
    makeText: () => (zh, en) => zh,
    cleanError: err => err?.message || String(err),
    btn: (label, onClick, variant = '', extra = {}) => {
      const b = node('button');
      b.textContent = label;
      b.className = variant;
      b.addEventListener('click', onClick);
      Object.assign(b, extra);
      return b;
    },
    el: (tag, props, ...children) => {
      const n = node(tag);
      if (props && typeof props === 'object') {
        for (const [k, v] of Object.entries(props)) {
          if (v == null || v === false) continue;
          if (k === 'className') n.className = v;
          else if (k === 'style' && typeof v === 'object') Object.assign(n.style, v);
          else if (k === 'dataset' && typeof v === 'object') Object.assign(n.dataset, v);
          else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2).toLowerCase(), v);
          else if (k in n) n[k] = v;
          else n.setAttribute(k, String(v));
        }
      }
      n.append(...children);
      return n;
    },
  };
  const sandbox = {
    globalThis: null,
    window: null,
    queueMicrotask: fn => fn(),
    CustomEvent: class { constructor(type) { this.type = type; } },
    localStorage: { getItem: () => null, setItem() {} },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = {
    addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); },
    removeEventListener: () => {},
    dispatchEvent: () => {},
  };
  sandbox.__agyLabUi = uiModule;
  vm.runInNewContext(source, sandbox, { filename: 'lab-panel-subagents.js' });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(sandbox.__agyLabSubagentModels, currentPolicy);
  assert.equal(typeof uiModule.mountSubagentModelsPanel, 'function');

  const container = document.createElement('div');
  uiModule.mountSubagentModelsPanel(container, { api, lang: 'zh-CN' });
  await new Promise(resolve => setTimeout(resolve, 0));

  const enableBox = container.findAll(n => n.dataset?.testid === 'agy-lab-subagent-enable')[0];
  const body = container.findAll(n => n.dataset?.testid === 'agy-lab-subagent-body')[0];
  const footer = container.findAll(n => n.dataset?.testid === 'agy-lab-subagent-footer')[0];
  const saveBtn = container.findAll(n => n.tagName === 'BUTTON' && n.className?.includes('primary'))[0];
  assert.ok(saveBtn, 'expected save button');
  assert.equal(body.hidden, true);
  assert.equal(footer.hidden, true);

  // Unchecking to toggle enable shows body + footer + save button.
  enableBox.checked = true;
  enableBox.dispatch('change');
  assert.equal(body.hidden, false);
  assert.equal(footer.hidden, false);
  assert.equal(saveBtn.disabled, false);

  // Missing saved model renders with unavailable badge.
  const listText = container.findAll(n => n.className?.includes('agy-lab-subagent-model-list'))[0].text();
  assert.match(listText, /Missing Model/);
  assert.match(listText, /不可用/);

  // Select a model and save; policy propagates to globalThis.
  const modelBox = container.findAll(n => n.tagName === 'INPUT' && n.dataset?.modelId === 'agy-ext-demo-high')[0];
  assert.ok(modelBox, 'expected model checkbox for agy-ext-demo-high');
  modelBox.checked = true;
  modelBox.dispatch('change');
  const form = container.findAll(n => n.tagName === 'FORM')[0];
  form.dispatch('submit');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(savedCalls.length, 1);
  const last = savedCalls[0];
  assert.equal(last.enabled, true);
  assert.ok(last.models.some(m => m.id === 'agy-ext-demo-high'));
  assert.equal(sandbox.__agyLabSubagentModels.enabled, true);

  // Disabling keeps footer and save button usable so the change can be persisted.
  enableBox.checked = false;
  enableBox.dispatch('change');
  assert.equal(body.hidden, true);
  assert.equal(footer.hidden, false);
  assert.equal(saveBtn.disabled, false);

  // Push update from main process updates runtime policy.
  policyListener?.({ enabled: false, allowInherit: true, models: [] });
  assert.equal(sandbox.__agyLabSubagentModels.allowInherit, true);
});
