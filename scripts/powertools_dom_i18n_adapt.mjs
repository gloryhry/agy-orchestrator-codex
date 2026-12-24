import { stat } from 'node:fs/promises';
import path from 'node:path';

async function hasFile(filePath) {
  try {
    return (await stat(filePath)).isFile();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

const CLIENT_HELPERS = `  const nativeClientI18nMsg = id => {
    try { return String(globalThis.chrome?.i18n?.getMessage?.(id) || '').trim(); } catch { return ''; }
  };
  const nativeClientAriaMatches = (el, ids, fallbacks = []) => {
    if (!el) return false;
    const vals = [
      el.getAttribute?.('aria-label'),
      el.getAttribute?.('data-agy-original-aria-label'),
    ].map(v => String(v || '').trim()).filter(Boolean);
    if (!vals.length) return false;
    const targets = new Set(fallbacks.map(s => String(s).trim()).filter(Boolean));
    for (const id of ids) {
      const msg = nativeClientI18nMsg(id);
      if (msg) targets.add(msg);
    }
    return vals.some(v => targets.has(v));
  };
  const nativeClientQueryMessageInputs = (root = document, { includeBox = false } = {}) => {
    const out = [];
    const seen = new Set();
    const push = el => { if (el && !seen.has(el)) { seen.add(el); out.push(el); } };
    if (typeof root?.querySelectorAll !== 'function') return out;
    const base = includeBox
      ? '[aria-label="Message input"],[data-agy-original-aria-label="Message input"],[data-testid="agent-input-box"]'
      : '[aria-label="Message input"],[data-agy-original-aria-label="Message input"]';
    for (const el of root.querySelectorAll(base) || []) push(el);
    const msgInput = nativeClientI18nMsg('8149804412433629664');
    if (msgInput) {
      for (const el of root.querySelectorAll('[role="textbox"][aria-label],[role="combobox"][aria-label],[contenteditable="true"][aria-label]') || []) {
        if (nativeClientAriaMatches(el, ['8149804412433629664'], ['Message input'])) push(el);
      }
    }
    if (!includeBox && out.length === 0) {
      for (const el of root.querySelectorAll('[data-testid="agent-input-box"]') || []) push(el);
    }
    return out;
  };
  const nativeClientClosestMessageInput = sourceEl => {
    if (!sourceEl) return null;
    const direct = sourceEl.closest?.('[data-testid="agent-input-box"],[aria-label="Message input"],[data-agy-original-aria-label="Message input"]');
    if (direct) return direct;
    for (let cur = sourceEl; cur; cur = cur.parentElement) {
      if (nativeClientAriaMatches(cur, ['8149804412433629664'], ['Message input'])) return cur;
      if (cur.getAttribute?.('data-testid') === 'agent-input-box') return cur;
    }
    return null;
  };
  const nativeClientQuerySidebarNav = (doc = document) => {
    const found = doc?.querySelector?.('[role="navigation"][aria-label="Sidebar"]')
      || doc?.querySelector?.('[role="navigation"][data-agy-original-aria-label="Sidebar"]')
      || doc?.querySelector?.('[data-testid="sidebar"]');
    if (found) return found;
    const navs = typeof doc?.querySelectorAll === 'function' ? [...doc.querySelectorAll('[role="navigation"]')] : [];
    const localizedNav = navs.find(el => nativeClientAriaMatches(el, ['6935608722541619801'], ['Sidebar']));
    if (localizedNav) return localizedNav;
    return doc?.querySelector?.('[data-testid="sidebar-navigation-items"]')?.closest?.('[role="navigation"],aside,.bg-sidebar')
      || doc?.querySelector?.('[data-testid="sidebar-navigation-items"]')?.closest?.('aside')
      || null;
  };
  const nativeClientClosestSendButton = target => {
    const direct = target?.closest?.('[data-testid="send-button"],.agy-send-button,button[aria-label="Send message"],button[aria-label="发送消息"],button[aria-label="傳送訊息"]');
    if (direct) return direct;
    const btn = target?.closest?.('button,[role="button"]');
    if (btn && nativeClientAriaMatches(btn, [
      '3917074416094511630', '442679327052528572', '4900159691142070868', '8117482559241576764', '8241451633848318648'
    ], ['Send message', '发送消息', '傳送訊息'])) return btn;
    return null;
  };
`;

const SIDEBAR_MONITOR_HELPERS = `    const nativeSidebarMonitorMsg = id => {
      try { return String(globalThis.chrome?.i18n?.getMessage?.(id) || '').trim(); } catch { return ''; }
    };
    const nativeSidebarMonitorQueryNav = rootDoc => {
      const found = rootDoc?.querySelector?.('[role="navigation"][aria-label="Sidebar"],aside,[data-testid="sidebar"]');
      if (found) return found;
      const navs = typeof rootDoc?.querySelectorAll === 'function' ? [...rootDoc.querySelectorAll('[role="navigation"]')] : [];
      const label = nativeSidebarMonitorMsg('6935608722541619801');
      if (label) {
        const match = navs.find(el => String(el.getAttribute?.('aria-label') || '').trim() === label || String(el.getAttribute?.('data-agy-original-aria-label') || '').trim() === label);
        if (match) return match;
      }
      return rootDoc?.querySelector?.('[data-testid="sidebar-navigation-items"]')?.closest?.('[role="navigation"],aside,.bg-sidebar') || null;
    };
`;

const UI_RESPONSE_HELPERS = `    const nativeUiI18nMsg = (id, subs) => {
      try {
        const fn = globalThis.chrome?.i18n?.getMessage;
        if (typeof fn !== 'function') return '';
        const out = subs === undefined ? fn(id) : fn(id, subs);
        return String(out || '').replace(/\\s+/g, ' ').trim();
      } catch { return ''; }
    };
    const nativeUiAriaEquals = (el, ids, fallbacks = []) => {
      if (!el) return false;
      const vals = [
        el.getAttribute?.('aria-label'),
        el.getAttribute?.('data-agy-original-aria-label'),
      ].map(v => String(v || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
      if (!vals.length) return false;
      const targets = new Set(fallbacks.map(s => String(s).replace(/\\s+/g, ' ').trim()).filter(Boolean));
      for (const id of ids) {
        const msg = nativeUiI18nMsg(id);
        if (msg) targets.add(msg);
      }
      return vals.some(v => targets.has(v));
    };
    const nativeUiIsTextReOrAria = (raw, re, ids, fallbacks = []) => {
      const s = String(raw || '').replace(/\\s+/g, ' ').trim();
      if (!s) return false;
      if (re.test(s)) return true;
      const lower = s.toLowerCase();
      const targets = new Set(fallbacks.map(f => String(f).replace(/\\s+/g, ' ').trim().toLowerCase()).filter(Boolean));
      for (const id of ids) {
        const msg = nativeUiI18nMsg(id).toLowerCase();
        if (msg) targets.add(msg);
      }
      return targets.has(lower);
    };
    const nativeUiIsWorkedLabel = (raw, workedRe) => {
      const text = String(raw || '').replace(/\\s+/g, ' ').trim();
      if (!text) return false;
      if (workedRe?.test?.(text)) return true;
      const slot = '__AGY_WORKED_SLOT__';
      for (const id of ['8971539151558686018', '2427213183171853286']) {
        const tpl = nativeUiI18nMsg(id, [slot]);
        if (!tpl) continue;
        const idx = tpl.indexOf(slot);
        if (idx < 0) continue;
        const pre = tpl.slice(0, idx).toLowerCase();
        const suf = tpl.slice(idx + slot.length).toLowerCase();
        const target = text.toLowerCase();
        if (target.length <= pre.length + suf.length) continue;
        if (!target.startsWith(pre)) continue;
        if (suf && !target.endsWith(suf)) continue;
        const inner = target.slice(pre.length, suf ? target.length - suf.length : target.length).trim();
        if (inner) return true;
      }
      return false;
    };
    const nativeUiIsWaitingText = (raw, waitingRe) => {
      const text = String(raw || '').replace(/\\s+/g, ' ').trim();
      if (!text) return false;
      if (waitingRe?.test?.(text)) return true;
      return nativeUiIsTextReOrAria(text, /^(?!)$/, ['1489052822059835576', '7301399322953975893', '996469603432892088', '8986042140180836394']);
    };
    const nativeUiIsCopyAria = el => nativeUiAriaEquals(el, ['176378254663262361', '2987725942865268042'], ['Copy', '复制', '複製']);
    const nativeUiIsKebabButton = btn => {
      if (!btn || String(btn.tagName || '').toUpperCase() !== 'BUTTON') return false;
      if (btn.getAttribute?.('data-testid') === 'conversation-kebab') return true;
      return nativeUiAriaEquals(btn, ['1600730870208986553', '2938488209210797513'], ['More options']);
    };
    const nativeUiQuerySidebarKebab = row => {
      if (!row?.querySelector) return null;
      const direct = row.querySelector('button[data-testid="conversation-kebab"],button[aria-label="More options"],button[data-agy-original-aria-label="More options"]');
      if (direct) return direct;
      for (const btn of row.querySelectorAll('button') || []) {
        if (nativeUiIsKebabButton(btn)) return btn;
      }
      return null;
    };
    const nativeUiIsToolbarCopyTarget = target => {
      const btn = target?.closest?.('[data-testid="cascade-system-message-toolbar"] button');
      if (!btn) return null;
      if (nativeUiIsCopyAria(btn)) return btn;
      const testId = String(btn.getAttribute?.('data-testid') || '');
      if (testId === 'copy-button') return btn;
      const txt = String(btn.textContent || '').trim();
      if (/^(?:Copy|复制|複製|content_copy)$/i.test(txt)) return btn;
      if (btn.querySelector?.('[data-icon="content_copy"]')) return btn;
      return null;
    };
`;

export async function adaptDomI18n(libDir, { patchFile, replaceOnce }) {
  const clientFile = path.join(libDir, 'native-client.js');
  if (await hasFile(clientFile)) {
    await patchFile(clientFile, src => {
      const pageSourceModern = '  const pageSource = () => document.querySelector(\'[aria-label="Message input"],[data-agy-original-aria-label="Message input"],[data-testid="agent-input-box"]\') || document.querySelector(\'a[href="/customizations"]\') || document.querySelector(\'#root\')?.firstElementChild || document.body?.firstElementChild;';
      const pageSourceLegacy = '  const pageSource = () => document.querySelector(\'[aria-label="Message input"],[data-agy-original-aria-label="Message input"]\') || document.querySelector(\'a[href="/customizations"]\') || document.querySelector(\'#root\')?.firstElementChild || document.body?.firstElementChild;';
      const pageSourceAnchor = src.includes(pageSourceModern) ? pageSourceModern : pageSourceLegacy;
      src = replaceOnce(
        src,
        pageSourceAnchor,
        CLIENT_HELPERS
        + '  const pageSource = () => nativeClientQueryMessageInputs(document)[0] || document.querySelector(\'a[href="/customizations"]\') || document.querySelector(\'#root\')?.firstElementChild || document.body?.firstElementChild;',
        'native-client.js localized pageSource',
      );
      const inputsModern = "    const inputs=typeof document?.querySelectorAll==='function'?[...document.querySelectorAll('[aria-label=\"Message input\"],[data-agy-original-aria-label=\"Message input\"],[data-testid=\"agent-input-box\"]')]:[];";
      const inputsLegacy = "    const inputs=typeof document?.querySelectorAll==='function'?[...document.querySelectorAll('[aria-label=\"Message input\"],[data-agy-original-aria-label=\"Message input\"]')]:[];";
      src = replaceOnce(
        src,
        src.includes(inputsModern) ? inputsModern : inputsLegacy,
        '    const inputs=nativeClientQueryMessageInputs(document);',
        'native-client.js localized executionState inputs',
      );
      src = replaceOnce(
        src,
        "        ? [...document.querySelectorAll('[aria-label=\"Message input\"],[data-agy-original-aria-label=\"Message input\"],[data-testid=\"agent-input-box\"]')]",
        '        ? nativeClientQueryMessageInputs(document, { includeBox: true })',
        'native-client.js localized active children inputs',
      );
      src = replaceOnce(
        src,
        '    const directInput=sourceEl?.closest?.(\'[data-testid="agent-input-box"],[aria-label="Message input"],[data-agy-original-aria-label="Message input"]\');',
        '    const directInput=nativeClientClosestMessageInput(sourceEl);',
        'native-client.js localized directInput',
      );
      src = replaceOnce(
        src,
        '    const scopedInput=scopedView?.querySelector?.(\'[data-testid="agent-input-box"],[aria-label="Message input"],[data-agy-original-aria-label="Message input"]\');',
        '    const scopedInput=scopedView ? (nativeClientQueryMessageInputs(scopedView, { includeBox: true })[0] || null) : null;',
        'native-client.js localized scopedInput',
      );
      const navModern = "      const nav=document.querySelector('[role=\"navigation\"][aria-label=\"Sidebar\"]')\n        ||document.querySelector('[role=\"navigation\"][data-agy-original-aria-label=\"Sidebar\"]')\n        ||document.querySelector('[data-testid=\"sidebar\"]')\n        ||document.querySelector('[data-testid=\"sidebar-navigation-items\"]')?.closest('[role=\"navigation\"],.bg-sidebar,aside');";
      const nav209 = "      const nav=document.querySelector('[role=\"navigation\"][aria-label=\"Sidebar\"]')\n        ||document.querySelector('[role=\"navigation\"][data-agy-original-aria-label=\"Sidebar\"]')\n        ||document.querySelector('[data-testid=\"sidebar\"]')\n        ||document.querySelector('[data-testid=\"sidebar-navigation-items\"]')?.closest('aside');";
      const nav205 = "      const nav=document.querySelector('[role=\"navigation\"][aria-label=\"Sidebar\"]');";
      if (src.includes(navModern) || src.includes(nav209) || src.includes(nav205)) {
        src = replaceOnce(
          src,
          src.includes(navModern) ? navModern : (src.includes(nav209) ? nav209 : nav205),
          '      const nav=nativeClientQuerySidebarNav(document);',
          'native-client.js localized sidebar nav',
        );
      } else {
        throw new Error('Agy Powertools adaptation anchor mismatch (native-client.js localized sidebar nav)');
      }
      return replaceOnce(
        src,
        '        const sendBtn=event.target?.closest?.(\'[data-testid="send-button"],button[aria-label="Send message"],button[aria-label="发送消息"],button[aria-label="傳送訊息"]\');',
        '        const sendBtn=nativeClientClosestSendButton(event.target);',
        'native-client.js localized inline edit send button',
      );
    });
  }

  const monitorFile = path.join(libDir, 'native-sidebar-monitor.js');
  if (await hasFile(monitorFile)) {
    await patchFile(monitorFile, src => {
      const navRootModern = "        const navRoot = doc.querySelector?.('[role=\"navigation\"][aria-label=\"Sidebar\"],[role=\"navigation\"][data-agy-original-aria-label=\"Sidebar\"],aside,[data-testid=\"sidebar\"]')\n          || doc.querySelector?.('[data-testid=\"sidebar-navigation-items\"]')?.closest?.('[role=\"navigation\"],.bg-sidebar,aside');";
      const navRootAnchor = src.includes(navRootModern)
        ? navRootModern
        : src.split('\n').find(line => line.trimStart().startsWith('const navRoot = doc.querySelector?'))?.trim();
      if (!navRootAnchor) throw new Error('Agy Powertools adaptation anchor mismatch (native-sidebar-monitor.js navRoot)');
      src = replaceOnce(
        src,
        navRootAnchor,
        SIDEBAR_MONITOR_HELPERS
        + '        const navRoot = nativeSidebarMonitorQueryNav(doc);',
        'native-sidebar-monitor.js localized navRoot',
      );
      return src;
    });
  }

  const uiFile = path.join(libDir, 'native-ui.js');
  if (await hasFile(uiFile)) {
    await patchFile(uiFile, src => {
      src = replaceOnce(
        src,
        '      const WAITING_TEXT_RE = /^(?:waiting(?:\\.\\.\\.|…)?|等待(?:确认|中)?(?:\\.\\.\\.|…)?)$/i;',
        '      const WAITING_TEXT_RE = /^(?:waiting(?:\\.\\.\\.|…)?|(?:正在)?等待(?:确认|確認|中|您操作|你回覆)?(?:\\.\\.\\.|…)?)$/i;',
        'native-ui.js waiting regex',
      );
      src = replaceOnce(
        src,
        '          if (raw && raw.length <= 40 && WAITING_TEXT_RE.test(raw)) return true;',
        '          if (raw && raw.length <= 40 && (WAITING_TEXT_RE.test(raw) || nativeUiIsTextReOrAria(raw, WAITING_TEXT_RE, [\'1489052822059835576\', \'7301399322953975893\', \'996469603432892088\', \'8986042140180836394\']))) return true;',
        'native-ui.js waiting localized protection',
      );
      src = replaceOnce(
        src,
        'function initialize() {\n    if (globalThis.__agyPowertools) return;',
        'function initialize() {\n    if (globalThis.__agyPowertools) return;\n'
        + UI_RESPONSE_HELPERS,
        'native-ui.js inject response action i18n helpers at initialize scope',
      );
      src = replaceOnce(
        src,
        '        if (/^(?:Bad response|Good response|无帮助|有帮助|無幫助|有幫助)$/i.test(s) || (icons && /^(?:thumb_down|thumb_up)$/i.test(s))) return 2;\n'
        + '        return (/^(?:Copy|复制|複製)$/i.test(s) || (icons && /^content_copy$/i.test(s))) ? 1 : 0;',
        '        if (/^(?:Bad response|Good response|无帮助|有帮助|無幫助|有幫助|答得好|答得不好|有待加強)$/i.test(s) || nativeUiIsTextReOrAria(s, /^(?!)$/, [\'5737950895296291755\', \'5351701614056809666\', \'8705735556621973123\', \'2873013010102492996\']) || (icons && /^(?:thumb_down|thumb_up)$/i.test(s))) return 2;\n'
        + '        return (/^(?:Copy|复制|複製)$/i.test(s) || nativeUiIsTextReOrAria(s, /^(?!)$/, [\'176378254663262361\', \'2987725942865268042\']) || (icons && /^content_copy$/i.test(s))) ? 1 : 0;',
        'native-ui.js response action rank localized',
      );
      src = replaceOnce(
        src,
        '        for (const s of [\'[aria-label="Bad response"]\', \'[aria-label="Good response"]\']) { const hit = box.querySelector?.(s); if (allowed(hit)) return unwrapRow(hit); }',
        '        for (const s of [\'[aria-label="Bad response"]\', \'[aria-label="Good response"]\']) { const hit = box.querySelector?.(s); if (allowed(hit)) return unwrapRow(hit); }\n'
        + '        for (const b of [...(box.querySelectorAll?.(\'button,[role="button"]\') || [])].filter(allowed)) {\n'
        + '          const aid = b.getAttribute?.(\'aria-label\');\n'
        + '          if (aid && nativeUiIsTextReOrAria(aid, /^(?:Bad response|Good response|答得不好|答得好|有待加強)$/i, [\'5737950895296291755\', \'5351701614056809666\', \'8705735556621973123\', \'2873013010102492996\'])) return unwrapRow(b);\n'
        + '        }',
        'native-ui.js localized good/bad response button match',
      );
      const turnScopeModern = "            if ([...(parent.querySelectorAll?.('button[aria-label=\"Copy\"]') || [])].some(button => !button.closest?.('[data-testid=\"user-input-step\"]')) ||\n                parent.querySelector?.('[data-testid=\"cascade-system-message-toolbar\"],[data-testid=\"worked-for-collapsible\"]')) { scope = parent; break; }";
      const turnScopeLegacy = "            if ([...(parent.querySelectorAll?.('button[aria-label=\"Copy\"]') || [])].some(button => !button.closest?.('[data-testid=\"user-input-step\"]')) ||\n                parent.querySelector?.('[data-testid=\"worked-for-collapsible\"]')) { scope = parent; break; }";
      const turnScopeAnchor = src.includes(turnScopeModern) ? turnScopeModern : turnScopeLegacy;
      src = replaceOnce(
        src,
        turnScopeAnchor,
        '            if (parent.querySelector?.(\'[data-testid="cascade-system-message-toolbar"]\') ||\n'
        + '                [...(parent.querySelectorAll?.(\'button\') || [])].some(button => !button.closest?.(\'[data-testid="user-input-step"]\') && (nativeUiIsCopyAria(button) || /^(?:Copy|复制|複製)$/i.test(String(button.getAttribute?.(\'aria-label\') || \'\').trim()))) ||\n'
        + '                parent.querySelector?.(\'[data-testid="worked-for-collapsible"]\')) { scope = parent; break; }',
        'native-ui.js localized turnScope copy check',
      );
      if (!src.includes('已工作(?:\\s|$)')) {
        src = replaceOnce(
          src,
          '      const WORKED_RE = /^(?:Worked for\\b|用时(?:\\s|$)|用時(?:\\s|$)|Durée\\s*:|作業時間(?:\\s|$)|작업 시간(?:\\s|$)|Bearbeitungszeit(?:\\s|$)|Trabalhou por(?:\\s|$)|Tempo de trabalho(?:\\s|$)|Tiempo de trabajo(?:\\s|$)|Время работы(?:\\s|$)|Đã xử lý(?:\\s|$)|Çalışma\\s*:|ทำงานไป(?:\\s|$))/;',
          '      const WORKED_RE = /^(?:Worked for\\b|用时(?:\\s|$)|用時(?:\\s|$)|已工作(?:\\s|$)|处理用时(?:\\s|$)|已執行(?:\\s|$)|已處理(?:\\s|$)|Durée\\s*:|作業時間(?:\\s|$)|작업 시간(?:\\s|$)|Bearbeitungszeit(?:\\s|$)|Trabalhou por(?:\\s|$)|Tempo de trabalho(?:\\s|$)|Tiempo de trabajo(?:\\s|$)|Время работы(?:\\s|$)|Đã xử lý(?:\\s|$)|Çalışma\\s*:|ทำงานไป(?:\\s|$))/;',
          'native-ui.js worked regex',
        );
      }
      src = replaceOnce(
        src,
        '            trigger = [...(root.querySelectorAll?.(\'button,[role="button"]\') || [])].find(btn => belongs(btn) && WORKED_RE.test(String(btn.textContent || \'\').trim())) || null;',
        '            trigger = [...(root.querySelectorAll?.(\'button,[role="button"]\') || [])].find(btn => belongs(btn) && nativeUiIsWorkedLabel(String(btn.textContent || \'\').trim())) || null;',
        'native-ui.js worked trigger localized check',
      );
      src = replaceOnce(
        src,
        "        const label = spans.find(el => WORKED_RE.test(String(el.textContent || '').trim())) || null;",
        "        const label = spans.find(el => nativeUiIsWorkedLabel(String(el.textContent || '').trim(), WORKED_RE)) || null;",
        'native-ui.js worked label localized check',
      );
      const kebabModern = "      const button = row?.querySelector('[data-testid=\"conversation-kebab\"], button[aria-label=\"More options\"], button[data-agy-original-aria-label=\"More options\"]');";
      const kebabLegacy = "      const button = row?.querySelector('button[aria-label=\"More options\"]');";
      const kebabAnchor = src.includes(kebabModern) ? kebabModern : kebabLegacy;
      src = replaceOnce(
        src,
        kebabAnchor,
        '      const button = nativeUiQuerySidebarKebab(row);',
        'native-ui.js localized sidebar kebab query',
      );
      if (src.includes('const btn = event.target?.closest?.(\'[data-testid="cascade-system-message-toolbar"] button\');')) {
        return src;
      }
      return replaceOnce(
        src,
        "      const copyBtn = event.target?.closest?.('[data-testid=\"cascade-system-message-toolbar\"] button[aria-label=\"Copy\"], [data-testid=\"cascade-system-message-toolbar\"] button[aria-label=\"复制\"]');",
        '      const copyBtn = nativeUiIsToolbarCopyTarget(event.target);',
        'native-ui.js localized toolbar copy intercept',
      );
    });
  }

  const composerDropFile = path.join(libDir, 'native-composer-drop.mjs');
  if (await hasFile(composerDropFile)) {
    await patchFile(composerDropFile, src => {
      const helpers = `function composerNativeMsg(id) {
  try { return String(globalThis.chrome?.i18n?.getMessage?.(id) || '').trim(); } catch { return ''; }
}
function composerMatchesNav(el) {
  if (!el) return false;
  const vals = [el.getAttribute?.('aria-label'), el.getAttribute?.('data-agy-original-aria-label')].map(v => String(v || '').trim()).filter(Boolean);
  if (!vals.length) return false;
  const sidebar = composerNativeMsg('6935608722541619801');
  return vals.some(v => v === 'Sidebar' || (sidebar && v === sidebar));
}
function composerClosestLocalizedSidebar(el) {
  if (!el) return null;
  const direct = el.closest?.(COMPOSER_SIDEBAR_SELECTOR);
  if (direct) return direct;
  for (let cur = el; cur; cur = cur.parentElement) {
    if (cur.getAttribute?.('role') === 'navigation' && composerMatchesNav(cur)) return cur;
  }
  return null;
}
function composerClosestLocalizedInput(el) {
  if (!el) return null;
  const direct = el.closest?.(COMPOSER_DIRECT_SELECTOR);
  if (direct) return direct;
  const label = composerNativeMsg('8149804412433629664');
  for (let cur = el; cur; cur = cur.parentElement) {
    const role = String(cur.getAttribute?.('role') || '').toLowerCase();
    if (role === 'textbox' || role === 'combobox' || cur.getAttribute?.('contenteditable') === 'true') {
      const vals = [cur.getAttribute?.('aria-label'), cur.getAttribute?.('data-agy-original-aria-label')].map(v => String(v || '').trim()).filter(Boolean);
      if (vals.some(v => v === 'Message input' || (label && v === label))) return cur;
    }
  }
  return null;
}
function composerQueryLocalizedSidebar(rootDoc) {
  if (!rootDoc?.querySelector) return null;
  const direct = rootDoc.querySelector('[role="navigation"][aria-label="Sidebar"], [role="navigation"][data-agy-original-aria-label="Sidebar"], aside');
  if (direct) return direct;
  const label = composerNativeMsg('6935608722541619801');
  if (label && typeof rootDoc.querySelectorAll === 'function') {
    for (const el of rootDoc.querySelectorAll('[role="navigation"]') || []) {
      if (composerMatchesNav(el)) return el;
    }
  }
  return rootDoc.querySelector('[data-testid="sidebar-navigation-items"], [data-testid="agy-management-trigger"]')?.closest?.('[role="navigation"], .bg-sidebar, aside') || null;
}
`;
      const anchor = "const COMPOSER_SIDEBAR_SELECTOR =";
      src = replaceOnce(src, anchor, helpers + anchor, 'native-composer-drop.mjs localized helpers');
      src = replaceOnce(
        src,
        'export function isComposerSidebarTarget(doc, target, event) {\n'
        + '  if (target?.closest?.(COMPOSER_SIDEBAR_SELECTOR)) return true;\n'
        + '  if (!doc) return false;\n'
        + '  const sidebar = doc.querySelector?.(\'[role="navigation"][aria-label="Sidebar"], [role="navigation"][data-agy-original-aria-label="Sidebar"], aside\')\n'
        + '    || doc.querySelector?.(\'[data-testid="sidebar-navigation-items"], [data-testid="agy-management-trigger"]\')?.closest?.(\'[role="navigation"], .bg-sidebar, aside\')\n'
        + '    || null;',
        'export function isComposerSidebarTarget(doc, target, event) {\n'
        + '  if (composerClosestLocalizedSidebar(target)) return true;\n'
        + '  if (!doc) return false;\n'
        + '  const sidebar = composerQueryLocalizedSidebar(doc);',
        'native-composer-drop.mjs localized sidebar target',
      );
      const directAnchor = '  const direct = target?.closest?.(COMPOSER_DIRECT_SELECTOR);';
      const directCount = src.split(directAnchor).length - 1;
      if (directCount === 1) {
        src = replaceOnce(
          src,
          directAnchor,
          '  const direct = composerClosestLocalizedInput(target);',
          'native-composer-drop.mjs localized input target',
        );
      } else if (directCount === 2) {
        src = replaceOnce(
          src,
          '  const direct = target?.closest?.(COMPOSER_DIRECT_SELECTOR);',
          '  const direct = composerClosestLocalizedInput(target);',
          'native-composer-drop.mjs localized input target (first)',
        );
        src = replaceOnce(
          src,
          '  const direct = target?.closest?.(COMPOSER_DIRECT_SELECTOR);',
          '  const direct = composerClosestLocalizedInput(target);',
          'native-composer-drop.mjs localized input target (second)',
        );
      } else {
        throw new Error('Agy Powertools adaptation anchor mismatch (native-composer-drop.mjs direct target count)');
      }
      return src;
    });
  }

  const sidebarDropFile = path.join(libDir, 'native-sidebar-drop.mjs');
  if (await hasFile(sidebarDropFile)) {
    await patchFile(sidebarDropFile, src => {
      const helpers = `function sidebarDropNativeLabel() {
  try { return String(globalThis.chrome?.i18n?.getMessage?.('6935608722541619801') || '').trim(); } catch { return ''; }
}
function sidebarDropMatchNav(el) {
  if (!el) return false;
  const vals = [el.getAttribute?.('aria-label'), el.getAttribute?.('data-agy-original-aria-label')].map(v => String(v || '').trim()).filter(Boolean);
  if (!vals.length) return false;
  const label = sidebarDropNativeLabel();
  return vals.some(v => v === 'Sidebar' || (label && v === label));
}
function sidebarDropQueryNav(rootDoc) {
  const direct = rootDoc?.querySelector?.(SIDEBAR_SELECTOR);
  if (direct) return direct;
  const label = sidebarDropNativeLabel();
  if (label && typeof rootDoc?.querySelectorAll === 'function') {
    for (const el of rootDoc.querySelectorAll('[role="navigation"]') || []) {
      if (sidebarDropMatchNav(el)) return el;
    }
  }
  return rootDoc?.querySelector?.('[data-testid="sidebar-navigation-items"], [data-testid="agy-management-trigger"]')?.closest?.('[role="navigation"], .bg-sidebar') || null;
}
`;
      const anchor = 'function querySidebarContainer(doc) {';
      src = replaceOnce(src, anchor, helpers + anchor, 'native-sidebar-drop.mjs localized helpers');
      src = replaceOnce(
        src,
        'function querySidebarContainer(doc) {\n'
        + '  if (!doc) return null;\n'
        + '  return doc.querySelector?.(SIDEBAR_SELECTOR)\n'
        + '    || doc.querySelector?.(\'[data-testid="sidebar-navigation-items"], [data-testid="agy-management-trigger"]\')?.closest?.(\'[role="navigation"], .bg-sidebar\')\n'
        + '    || null;\n'
        + '}',
        'function querySidebarContainer(doc) {\n'
        + '  if (!doc) return null;\n'
        + '  return sidebarDropQueryNav(doc);\n'
        + '}',
        'native-sidebar-drop.mjs labeled sidebar container',
      );
      src = replaceOnce(
        src,
        '  const direct = target?.closest?.(SIDEBAR_SELECTOR)\n'
        + '    || target?.closest?.(\'[data-testid="sidebar-navigation-items"], [data-testid="agy-management-trigger"]\')?.closest?.(\'[role="navigation"], .bg-sidebar\');',
        '  let direct = target?.closest?.(SIDEBAR_SELECTOR)\n'
        + '    || target?.closest?.(\'[data-testid="sidebar-navigation-items"], [data-testid="agy-management-trigger"]\')?.closest?.(\'[role="navigation"], .bg-sidebar\');\n'
        + '  if (!direct && target) {\n'
        + '    for (let cur = target; cur; cur = cur.parentElement) {\n'
        + '      if ((cur.getAttribute?.(\'role\') === \'navigation\' && sidebarDropMatchNav(cur)) || cur.classList?.contains?.(\'bg-sidebar\')) { direct = cur; break; }\n'
        + '    }\n'
        + '  }',
        'native-sidebar-drop.mjs labeled direct target',
      );
      return src;
    });
  }
}
