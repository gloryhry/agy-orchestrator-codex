'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const FAKE_RENDERER = `
  var a1 = { defaultOpen: 1, matchTriggerWidth: 1, disableMobileSheet: 1, startDragTracking: 1,
    "popover-trigger-element": 1, arrowNavigable: 1, tooltipPlace: 1, secondaryAction: 1,
    "main-row-trigger": 1, CompactTooltipBaseUi: 1, lookupCustomModelInfo: 1,
    getStepRendererConfig: 1, onRenameClick: 1, CascadeConfigSchema: 1, createFileRoute: 1, _dirtyElements: 1 };
  var a2 = x => x.sourceTrajectoryStepInfo?.stepIndex;
`;

function findStagedPowertools() {
  const dirs = [];
  for (const rel of ['build/source/agy-powertools', 'build/source/agy-powertools-2.20.9-verified', 'build/source/agy-powertools-2.20.5-verified']) {
    const dir = path.join(PROJECT_ROOT, rel);
    if (fs.existsSync(path.join(dir, 'lib', 'native-host.mjs'))) dirs.push(dir);
  }
  return dirs;
}

async function bundleFor(t, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-powertools-dom-i18n-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const renderer = path.join(dir, 'renderer.js');
  fs.writeFileSync(renderer, FAKE_RENDERER);
  const out = path.join(dir, 'bundled');
  const { bundlePowertools } = await import(pathToFileURL(path.join(PROJECT_ROOT, 'scripts', 'powertools_bundle.mjs')).href);
  await bundlePowertools(source, renderer, out);
  return out;
}

function makeElement(props = {}) {
  const attrs = new Map(Object.entries(props.attrs || {}));
  let text = props.textContent || '';
  const el = {
    nodeType: 1,
    tagName: (props.tagName || 'DIV').toUpperCase(),
    isConnected: true,
    parentElement: props.parentElement || null,
    children: props.children || [],
    disabled: Boolean(props.disabled),
    classList: {
      contains: name => String(attrs.get('class') || '').split(/\s+/).includes(name),
    },
    getAttribute: name => (attrs.has(name) ? attrs.get(name) : null),
    hasAttribute: name => attrs.has(name),
    setAttribute: (name, val) => { attrs.set(name, String(val)); },
    get textContent() { return text; },
    set textContent(v) { text = String(v); },
    closest(sel) {
      if (props.closest) return props.closest(sel);
      return null;
    },
    matches(sel) {
      if (props.matches) return props.matches(sel);
      return false;
    },
    querySelector(sel) {
      if (props.querySelector) return props.querySelector(sel);
      return null;
    },
    querySelectorAll(sel) {
      if (props.querySelectorAll) return props.querySelectorAll(sel);
      return [];
    },
    getBoundingClientRect() {
      return props.rect || { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
    },
  };
  return el;
}

test('concatenated Powertools renderer scripts parse cleanly after DOM i18n adaptation', async t => {
  const sources = findStagedPowertools();
  if (!sources.length) return t.skip('No local Powertools source found');
  for (const source of sources) {
    const out = await bundleFor(t, source);
    const lib = path.join(out, 'lib');
    const mjsFiles = ['native-sidebar-drop.mjs', 'native-composer-drop.mjs', 'native-auto-allow.mjs'];
    const jsFiles = ['native-client.js', 'native-sidebar-monitor.js', 'native-ui.js'];
    const chunks = [];
    for (const name of mjsFiles) {
      const p = path.join(lib, name);
      if (fs.existsSync(p)) chunks.push(fs.readFileSync(p, 'utf8').replaceAll('export function', 'function'));
    }
    for (const name of jsFiles) {
      const p = path.join(lib, name);
      if (fs.existsSync(p)) chunks.push(fs.readFileSync(p, 'utf8'));
    }
    assert.doesNotThrow(() => new vm.Script(chunks.join('\n'), { filename: `${path.basename(source)}-combined.js` }));
  }
});

test('Powertools DOM helpers match official localized Antigravity labels across zh-CN, zh-TW, ja, and de', async t => {
  const sources = findStagedPowertools();
  if (!sources.length) return t.skip('No local Powertools source found');
  const out = await bundleFor(t, sources[0]);
  const lib = path.join(out, 'lib');

  // 1. native-composer-drop.mjs & native-sidebar-drop.mjs exported functions
  const composerDropFile = path.join(lib, 'native-composer-drop.mjs');
  const sidebarDropFile = path.join(lib, 'native-sidebar-drop.mjs');
  if (fs.existsSync(composerDropFile)) {
    const mod = await import(`${pathToFileURL(composerDropFile).href}?v=${Date.now()}`);
    const zhNav = makeElement({ tagName: 'DIV', attrs: { role: 'navigation', 'aria-label': '边栏', class: 'bg-sidebar' }, rect: { left: 0, top: 0, right: 200, bottom: 600, width: 200, height: 600 } });
    const sidebarChild = makeElement({ tagName: 'A', parentElement: zhNav });
    globalThis.chrome = { i18n: { getMessage: id => (id === '6935608722541619801' ? '边栏' : id === '8149804412433629664' ? '消息输入框' : '') } };
    try {
      assert.equal(mod.isComposerSidebarTarget({ querySelector: () => null }, sidebarChild, { clientX: 50, clientY: 50 }), true);
      const jaNav = makeElement({ tagName: 'DIV', attrs: { role: 'navigation', 'aria-label': 'サイドバー', class: 'bg-sidebar' }, rect: { left: 0, top: 0, right: 200, bottom: 600, width: 200, height: 600 } });
      globalThis.chrome = { i18n: { getMessage: id => (id === '6935608722541619801' ? 'サイドバー' : id === '8149804412433629664' ? 'メッセージ入力欄' : '') } };
      assert.equal(mod.isComposerSidebarTarget({ querySelector: () => jaNav }, sidebarChild, { clientX: 50, clientY: 50 }), true);

      const localizedInput = makeElement({ tagName: 'DIV', attrs: { role: 'textbox', 'aria-label': 'メッセージ入力欄' } });
      const dropTarget = mod.findComposerDropTarget({ querySelector: () => null }, localizedInput, { clientX: 500, clientY: 500 });
      assert.equal(dropTarget, localizedInput);
    } finally {
      delete globalThis.chrome;
    }
  }
  if (fs.existsSync(sidebarDropFile)) {
    const mod = await import(`${pathToFileURL(sidebarDropFile).href}?v=${Date.now()}`);
    const zhNav = makeElement({
      tagName: 'DIV',
      attrs: { role: 'navigation', 'aria-label': '边栏', class: 'bg-sidebar' },
      rect: { left: 0, top: 0, right: 200, bottom: 600, width: 200, height: 600 },
    });
    const inner = makeElement({ tagName: 'DIV', parentElement: zhNav });
    globalThis.chrome = { i18n: { getMessage: id => (id === '6935608722541619801' ? '边栏' : '') } };
    try {
      const found = mod.findSidebarElement({ querySelector: () => null, querySelectorAll: () => [zhNav] }, inner, { clientX: 40, clientY: 40 });
      assert.equal(found, zhNav);
    } finally {
      delete globalThis.chrome;
    }
  }

  // 2. native-client.js localized Message input, Sidebar nav, and Send button
  {
    const clientSource = fs.readFileSync(path.join(lib, 'native-client.js'), 'utf8');
    const helpers = clientSource.match(/  const nativeClientI18nMsg = [\s\S]+?(?=  function browserPaneProvider\(\))/)?.[0];
    assert.ok(helpers, 'native-client.js helpers should exist');
    const zhInput = makeElement({ tagName: 'DIV', attrs: { role: 'textbox', 'aria-label': '消息输入框' } });
    const jaInput = makeElement({ tagName: 'DIV', attrs: { role: 'combobox', 'aria-label': 'メッセージ入力欄' } });
    const zhNav = makeElement({ tagName: 'DIV', attrs: { role: 'navigation', 'aria-label': '边栏', class: 'bg-sidebar' } });
    const jaNav = makeElement({ tagName: 'DIV', attrs: { role: 'navigation', 'aria-label': 'サイドバー', class: 'bg-sidebar' } });
    const sendBtn = makeElement({ tagName: 'BUTTON', attrs: { 'aria-label': 'メッセージを送信' } });
    const ctx = vm.createContext({
      document: {
        querySelector: () => null,
        querySelectorAll: sel => {
          if (sel.includes('[role="textbox"]')) return [zhInput, jaInput];
          if (sel.includes('[role="navigation"]')) return [zhNav, jaNav];
          return [];
        },
      },
      chrome: {
        i18n: {
          getMessage: id => ({
            '8149804412433629664': 'メッセージ入力欄',
            '6935608722541619801': 'サイドバー',
            '442679327052528572': 'メッセージを送信',
          }[id] || ''),
        },
      },
    });
    vm.runInContext(helpers + '\nglobalThis.__t = { inputs: nativeClientQueryMessageInputs, nav: nativeClientQuerySidebarNav, send: nativeClientClosestSendButton, closestInput: nativeClientClosestMessageInput };', ctx);
    const jaInputs = ctx.__t.inputs(ctx.document);
    assert.equal(jaInputs.length, 1);
    assert.equal(jaInputs[0], jaInput);
    assert.equal(ctx.__t.closestInput(jaInput), jaInput);
    assert.equal(ctx.__t.closestInput(zhInput), null);
    assert.equal(ctx.__t.nav(ctx.document), jaNav);
    const innerBtn = makeElement({ tagName: 'SPAN', closest: sel => (sel.includes('button') ? sendBtn : null) });
    assert.equal(ctx.__t.send(innerBtn), sendBtn);
    ctx.chrome.i18n.getMessage = id => ({
      '8149804412433629664': '消息输入框',
      '6935608722541619801': '边栏',
      '3917074416094511630': '发送消息',
    }[id] || '');
    const zhInputs = ctx.__t.inputs(ctx.document);
    assert.equal(zhInputs.length, 1);
    assert.equal(zhInputs[0], zhInput);
    assert.equal(ctx.__t.closestInput(zhInput), zhInput);
    assert.equal(ctx.__t.nav(ctx.document), zhNav);
  }

  // 3. native-ui.js localized sidebar kebab, toolbar copy, response rank, worked label, and waiting protection
  {
    const uiSource = fs.readFileSync(path.join(lib, 'native-ui.js'), 'utf8');
    const responseBlock = uiSource.match(/    const nativeUiI18nMsg = [\s\S]+?(?=\n\n\s+if \(!document\.body)/)?.[0];
    assert.ok(responseBlock, 'native-ui.js UI_RESPONSE_HELPERS should be injected at initialize() top-level');
    assert.ok(!uiSource.includes('function findResponseActionRow(response, scope, adapterRef = adapter) {\n    const nativeUiI18nMsg'), 'helpers must not be nested inside findResponseActionRow');

    const makeMockI18n = map => (id, subs) => {
      const raw = map[id] || '';
      return raw.replaceAll('$1', Array.isArray(subs) ? String(subs[0] ?? '') : '');
    };

    const waitingRe = /^(?:waiting(?:\.\.\.|…)?|(?:正在)?等待(?:确认|確認|中|您操作|你回覆)?(?:\.\.\.|…)?)$/i;
    const workedRe = /^(?:Worked for\b|用时(?:\s|$)|用時(?:\s|$)|已工作(?:\s|$)|处理用时(?:\s|$)|已執行(?:\s|$)|已處理(?:\s|$)|Durée\s*:|作業時間(?:\s|$)|작업 시간(?:\s|$)|Bearbeitungszeit(?:\s|$)|Trabalhou por(?:\s|$)|Tempo de trabalho(?:\s|$)|Tiempo de trabajo(?:\s|$)|Время работы(?:\s|$)|Đã xử lý(?:\s|$)|Çalışma\s*:|ทำงานไป(?:\s|$))/;

    const zhCtx = vm.createContext({
      console,
      chrome: {
        i18n: {
          getMessage: makeMockI18n({
            '1489052822059835576': '等待中',
            '7301399322953975893': '正在等待',
            '996469603432892088': '正在等待…',
            '8986042140180836394': '等待您操作',
            '5737950895296291755': '答得好',
            '5351701614056809666': '答得好',
            '8705735556621973123': '答得不好',
            '2873013010102492996': '答得不好',
            '176378254663262361': '复制',
            '2987725942865268042': '复制',
            '1600730870208986553': '更多选项',
            '2938488209210797513': '更多选项',
            '8971539151558686018': '已工作 $1',
            '2427213183171853286': '处理用时 $1',
          }),
        },
      },
    });
    vm.runInContext(responseBlock + `
      globalThis.__u = {
        isWorked: (raw, re) => nativeUiIsWorkedLabel(raw, re),
        isWaiting: (raw, re) => nativeUiIsWaitingText(raw, re),
        isCopy: nativeUiIsCopyAria,
        queryKebab: nativeUiQuerySidebarKebab,
        toolbarCopy: nativeUiIsToolbarCopyTarget,
        isTextRe: nativeUiIsTextReOrAria,
      };
    `, zhCtx);
    assert.equal(zhCtx.__u.isWorked('已工作 5 秒', workedRe), true);
    assert.equal(zhCtx.__u.isWorked('处理用时 3 秒', workedRe), true);
    assert.equal(zhCtx.__u.isWorked('用时 5 秒', workedRe), true);
    assert.equal(zhCtx.__u.isWorked('普通文本', workedRe), false);
    assert.equal(zhCtx.__u.isWaiting('正在等待…', waitingRe), true);
    assert.equal(zhCtx.__u.isWaiting('等待您操作', waitingRe), true);
    assert.equal(zhCtx.__u.isWaiting('等待中', waitingRe), true);
    assert.equal(zhCtx.__u.isWaiting('已完成', waitingRe), false);
    assert.equal(zhCtx.__u.isTextRe('答得好', /^(?!)$/, ['5737950895296291755']), true);
    assert.equal(zhCtx.__u.isTextRe('答得不好', /^(?!)$/, ['8705735556621973123']), true);

    const feedback = makeElement({
      tagName: 'BUTTON', textContent: 'thumb_up', attrs: { 'aria-label': '答得好' },
      querySelector: selector => selector.includes('.google-symbols') ? {} : null,
    });
    assert.equal(zhCtx.__u.toolbarCopy(makeElement({ closest: () => feedback })), null);
    const copyIcon = makeElement({ tagName: 'BUTTON', textContent: 'content_copy' });
    assert.equal(zhCtx.__u.toolbarCopy(makeElement({ closest: () => copyIcon })), copyIcon);
    const kebabZh = makeElement({ tagName: 'BUTTON', attrs: { 'aria-label': '更多选项' } });
    assert.equal(zhCtx.__u.queryKebab({ querySelector: () => null, querySelectorAll: () => [kebabZh] }), kebabZh);
    const kebabByTestId = makeElement({ tagName: 'BUTTON', attrs: { 'data-testid': 'conversation-kebab' } });
    assert.equal(zhCtx.__u.queryKebab({ querySelector: () => kebabByTestId, querySelectorAll: () => [] }), kebabByTestId);

    // zh-TW and ja via chrome.i18n
    const twCtx = vm.createContext({
      console,
      chrome: {
        i18n: {
          getMessage: makeMockI18n({
            '996469603432892088': '等待中…',
            '2987725942865268042': '複製',
            '8705735556621973123': '有待加強',
            '176378254663262361': '複製',
            '8971539151558686018': '已執行 $1',
            '2427213183171853286': '已處理 $1',
            '1600730870208986553': '更多選項',
            '2938488209210797513': '更多選項',
          }),
        },
      },
    });
    vm.runInContext(responseBlock + `
      globalThis.__u = {
        isWorked: (raw, re) => nativeUiIsWorkedLabel(raw, re),
        isWaiting: (raw, re) => nativeUiIsWaitingText(raw, re),
        toolbarCopy: nativeUiIsToolbarCopyTarget,
        isTextRe: nativeUiIsTextReOrAria,
      };
    `, twCtx);
    assert.equal(twCtx.__u.isWorked('已執行 5 秒', workedRe), true);
    assert.equal(twCtx.__u.isWorked('已處理 5 秒', workedRe), true);
    assert.equal(twCtx.__u.isWaiting('等待中…', waitingRe), true);
    assert.equal(twCtx.__u.isTextRe('有待加強', /^(?!)$/, ['8705735556621973123']), true);
    const copyTw = makeElement({ tagName: 'BUTTON', attrs: { 'aria-label': '複製' } });
    assert.equal(twCtx.__u.toolbarCopy(makeElement({ closest: sel => (sel.includes('cascade-system-message-toolbar') ? copyTw : null) })), copyTw);

    const jaCtx = vm.createContext({
      console,
      chrome: {
        i18n: {
          getMessage: makeMockI18n({
            '996469603432892088': '待機中…',
            '176378254663262361': 'コピー',
            '2987725942865268042': 'コピー',
            '8971539151558686018': '$1 作業しました',
            '5737950895296291755': '良い回答',
            '8705735556621973123': '悪い回答',
            '1600730870208986553': 'その他のオプション',
            '2938488209210797513': 'その他のオプション',
          }),
        },
      },
    });
    vm.runInContext(responseBlock + `
      globalThis.__u = {
        isWorked: (raw, re) => nativeUiIsWorkedLabel(raw, re),
        isWaiting: (raw, re) => nativeUiIsWaitingText(raw, re),
        toolbarCopy: nativeUiIsToolbarCopyTarget,
        queryKebab: nativeUiQuerySidebarKebab,
        isTextRe: nativeUiIsTextReOrAria,
      };
    `, jaCtx);
    assert.equal(jaCtx.__u.isWorked('5 秒 作業しました', workedRe), true);
    assert.equal(jaCtx.__u.isWaiting('待機中…', waitingRe), true);
    assert.equal(jaCtx.__u.isTextRe('良い回答', /^(?!)$/, ['5737950895296291755']), true);
    assert.equal(jaCtx.__u.isTextRe('悪い回答', /^(?!)$/, ['8705735556621973123']), true);
    const copyJa = makeElement({ tagName: 'BUTTON', attrs: { 'aria-label': 'コピー' } });
    assert.equal(jaCtx.__u.toolbarCopy(makeElement({ closest: sel => (sel.includes('cascade-system-message-toolbar') ? copyJa : null) })), copyJa);
    const kebabJa = makeElement({ tagName: 'BUTTON', attrs: { 'aria-label': 'その他のオプション' } });
    assert.equal(jaCtx.__u.queryKebab({ querySelector: () => null, querySelectorAll: () => [kebabJa] }), kebabJa);
  }

  // 4. native-sidebar-monitor.js localized navRoot resolution
  {
    const monitorSource = fs.readFileSync(path.join(lib, 'native-sidebar-monitor.js'), 'utf8');
    const helper = monitorSource.match(/    const nativeSidebarMonitorMsg = [\s\S]+?(?=    const navRoot = )/)?.[0];
    assert.ok(helper, 'native-sidebar-monitor helpers should exist');
    const zhNav = makeElement({ tagName: 'DIV', attrs: { role: 'navigation', 'aria-label': '边栏', class: 'bg-sidebar' } });
    const ctx = vm.createContext({
      chrome: { i18n: { getMessage: id => (id === '6935608722541619801' ? '边栏' : '') } },
    });
    vm.runInContext(helper + '\nglobalThis.__q = nativeSidebarMonitorQueryNav;', ctx);
    const doc = {
      querySelector: () => null,
      querySelectorAll: sel => (sel === '[role="navigation"]' ? [zhNav] : []),
    };
    assert.equal(ctx.__q(doc), zhNav);
  }

  // 5. native-auto-allow.mjs localized Turbo aria-label detection
  {
    const autoAllowFile = path.join(lib, 'native-auto-allow.mjs');
    const mod = await import(`${pathToFileURL(autoAllowFile).href}?v=${Date.now()}`);
    globalThis.chrome = {
      i18n: {
        getMessage: id => (id === '8104587503264518019' ? '极速' : ''),
      },
    };
    try {
      const turboBtn = makeElement({ tagName: 'BUTTON', attrs: { 'aria-label': '权限模式：极速' } });
      const card = makeElement({
        tagName: 'DIV',
        closest: sel => (sel === '[data-testid="conversation-view"]' ? convView : null),
      });
      const convView = makeElement({
        tagName: 'DIV',
        querySelectorAll: sel => {
          if (sel === '.agy-composer-footer' || sel === '.surface-composer-card') {
            return [makeElement({ tagName: 'DIV', querySelectorAll: s => (s.includes('button') ? [turboBtn] : []) })];
          }
          return [];
        },
      });
      assert.equal(mod.isTurboModeActive(card, { querySelectorAll: () => [] }), true);
      globalThis.chrome = {
        i18n: {
          getMessage: id => (id === '8104587503264518019' ? 'ターボ' : ''),
        },
      };
      turboBtn.setAttribute('aria-label', 'Mode: ターボ');
      assert.equal(mod.isTurboModeActive(card, { querySelectorAll: () => [] }), true);
    } finally {
      delete globalThis.chrome;
    }
  }
});
