import { stat } from 'node:fs/promises';
import path from 'node:path';

const STATIC_REGEX_REPLACEMENTS = [
  [
    'const AUTO_ALLOW_SUBMIT_RE = /^(?:submit|提交)(?:\\s*[↵↩⏎])?$/i;\n'
    + 'const AUTO_ALLOW_SKIP_RE = /^(?:skip|跳过|跳過)$/i;',
    'const AUTO_ALLOW_SUBMIT_RE = /^(?:submit|提交)(?:\\s*[↵↩⏎])?$/i;\n'
    + 'const AUTO_ALLOW_SKIP_RE = /^(?:skip|跳过|跳過|略过|略過)$/i;',
    'native-auto-allow.mjs skip regex',
  ],
  [
    'const AUTO_ALLOW_PERMANENT_RE = /(?:\\b(?:permanently|globally|forever|all\\s+conversations|all\\s+projects|all\\s+workspaces|global\\s+rule)\\b|永久|全局|所有会话|所有會話|全部会话|全部會話)/i;',
    'const AUTO_ALLOW_PERMANENT_RE = /(?:\\b(?:permanently|globally|forever|all\\s+conversations|all\\s+projects|all\\s+workspaces|global\\s+rule)\\b|永久|全局|全域|所有会话|所有會話|全部会话|全部會話|所有对话|所有對話|全部对话|全部對話|在此项目中|在此專案中)/i;',
    'native-auto-allow.mjs permanent regex',
  ],
  [
    'const AUTO_ALLOW_SESSION_RE = /^(?:yes,\\s*(?:and\\s+always\\s+)?allow\\b.*\\b(?:in|for)\\s+this\\s+(?:conversation|session)\\b|yes,\\s*save\\s+rule\\b.*\\b(?:in|for)\\s+this\\s+(?:conversation|session)\\b|allow\\b.*\\b(?:in|for)\\s+this\\s+(?:conversation|session)\\b|是[，,]\\s*(?:并在本会话中始终允许|並在本會話中始終允許|在本会话中允许|在本会话中允許|在本会话中(?:为.+)?保存(?:此)?规则|在本會話中(?:為.+)?保存(?:此)?規則).*)$/i;',
    'const AUTO_ALLOW_SESSION_RE = /^(?:yes,\\s*(?:and\\s+always\\s+)?allow\\b.*\\b(?:in|for)\\s+this\\s+(?:conversation|session)\\b|yes,\\s*save\\s+rule\\b.*\\b(?:in|for)\\s+this\\s+(?:conversation|session)\\b|allow\\b.*\\b(?:in|for)\\s+this\\s+(?:conversation|session)\\b|是[，,]\\s*(?:并|並)?在(?:本会话|本會話|此对话|此對話)中(?:始终允许|始終允許|一律允许|一律允許|允许|允許|(?:为.+|為.+)?保存.*(?:规则|規則)|(?:為.+)?儲存.*(?:规则|規則)).*)$/i;',
    'native-auto-allow.mjs session regex',
  ],
  [
    'const AUTO_ALLOW_GLOBAL_RE = /^(?:(?:yes,\\s*(?:and\\s+)?)?always\\s+allow\\b|(?:yes,\\s*)?save\\s+rule\\b|allow\\s+(?:always|permanently)\\b|是[，,]\\s*(?:并始终允许|並始終允許|始终允许|始終允許|总是允许|總是允許|保存(?:此)?规则|保存(?:此)?規則)|始终允许|始終允許|总是允许|總是允許)/i;',
    'const AUTO_ALLOW_GLOBAL_RE = /^(?:(?:yes,\\s*(?:and\\s+)?)?always\\s+allow\\b|(?:yes,\\s*)?save\\s+rule\\b|allow\\s+(?:always|permanently)\\b|是[，,]\\s*(?:并始终允许|並始終允許|并一律允许|並一律允許|始终允许|始終允許|一律允许|一律允許|总是允许|總是允許|保存(?:此)?规则|保存(?:此)?規則|保存.*?规则|儲存(?:.+)?全域規則)|始终允许|始終允許|一律允许|一律允許|总是允许|總是允許)/i;',
    'native-auto-allow.mjs global regex',
  ],
  [
    'const AUTO_ALLOW_ONCE_RE = /^(?:yes,\\s*allow(?:\\s+(?:this\\s+(?:time|download|once)|once)|\\s+downloads?\\s+from\\s+.+\\s+for\\s+this\\s+run)?|allow\\s+(?:once|this\\s+time)|是[，,]\\s*(?:仅本次允许|僅本次允許|允许此次下载|允許此次下載|本次允许.+|本次允許.+|允许|允許)|允许一次|允許一次|仅本次允许|僅本次允許)$/i;',
    'const AUTO_ALLOW_ONCE_RE = /^(?:yes,\\s*allow(?:\\s+(?:this\\s+(?:time|download|once)|once|for\\s+this\\s+task)|\\s+downloads?\\s+from\\s+.+\\s+for\\s+this\\s+run)?|allow\\s+(?:once|this\\s+time)|是[，,]\\s*(?:仅本次允许|僅本次允許|仅允许这一次|僅允許這一次|允许此次下载|允許此次下載|这次允许|這次允許|本次允许.+|本次允許.+|在本次运行中允许.+|在这次执行期间允许从.+下载|在這次執行期間允許.+|在此任务中允许|在此工作中允許|允许|允許)|允许一次|允許一次|仅本次允许|僅本次允許|仅允许这一次|僅允許這一次)$/i;',
    'native-auto-allow.mjs once regex',
  ],
  [
    'const AUTO_ALLOW_DENY_TELL_RE = /(?:\\(tell\\s+the\\s+agent\\s+what\\s+to\\s+do\\s+instead\\)|[（(]\\s*(?:告诉智能体改用什么方式处理|告訴智能體改用什麼方式處理)\\s*[）)])/i;',
    'const AUTO_ALLOW_DENY_TELL_RE = /(?:\\(tell\\s+the\\s+agent\\s+what\\s+to\\s+do\\s+instead\\)|[（(]\\s*(?:告诉智能体改用什么方式处理|告訴智能體改用什麼方式處理|告诉智能体接下来该做什么|告訴智能體接下來該做什麼|告訴代理該怎麼做)\\s*[）)])/i;',
    'native-auto-allow.mjs deny-tell regex',
  ],
  [
    'const AUTO_ALLOW_DENY_NO_RE = /^(?:no(?:\\s*\\(|$)|deny|reject|decline|don\'t\\s+allow|否(?:\\s*[（(]|$)|拒绝|拒絕)$/i;',
    'const AUTO_ALLOW_DENY_NO_RE = /^(?:no(?:\\s*\\(|$)|deny|reject|decline|don\'t\\s+allow|否(?:\\s*[（(]|$)|拒绝|拒絕|不要(?:\\s*[（(]|$))$/i;',
    'native-auto-allow.mjs deny-no regex',
  ],
  [
    'const AUTO_ALLOW_INLINE_ALLOW_RE = /^(?:allow|allow\\s+(?:once|this\\s+time)|yes,\\s*allow(?:\\s+(?:this\\s+time|once))?|允许|允許|允许一次|允許一次|仅本次允许|僅本次允許|是[，,]\\s*(?:仅本次允许|僅本次允許|允许|允許))$/i;\n'
    + 'const AUTO_ALLOW_INLINE_ALLOW_EXPLICIT_RE = /^(?:allow\\s+(?:once|this\\s+time)|yes,\\s*allow(?:\\s+(?:this\\s+time|once))?|允许一次|允許一次|仅本次允许|僅本次允許|是[，,]\\s*(?:仅本次允许|僅本次允許))$/i;\n'
    + 'const AUTO_ALLOW_INLINE_DENY_RE = /^(?:deny|reject|decline|don\'t\\s+allow|拒绝|拒絕|否)$/i;',
    'const AUTO_ALLOW_INLINE_ALLOW_RE = /^(?:allow|allow\\s+(?:once|this\\s+time)|yes,\\s*allow(?:\\s+(?:this\\s+time|once))?|允许|允許|允许一次|允許一次|仅本次允许|僅本次允許|仅允许这一次|僅允許這一次|这次允许|這次允許|是[，,]\\s*(?:仅本次允许|僅本次允許|仅允许这一次|僅允許這一次|这次允许|這次允許|允许|允許))$/i;\n'
    + 'const AUTO_ALLOW_INLINE_ALLOW_EXPLICIT_RE = /^(?:allow\\s+(?:once|this\\s+time)|yes,\\s*allow(?:\\s+(?:this\\s+time|once))?|允许一次|允許一次|仅本次允许|僅本次允許|仅允许这一次|僅允許這一次|这次允许|這次允許|是[，,]\\s*(?:仅本次允许|僅本次允許|仅允许这一次|僅允許這一次|这次允许|這次允許))$/i;\n'
    + 'const AUTO_ALLOW_INLINE_DENY_RE = /^(?:deny|reject|decline|don\'t\\s+allow|拒绝|拒絕|否|不要)$/i;',
    'native-auto-allow.mjs inline regexes',
  ],
  [
    'const AUTO_ALLOW_TURBO_RE = /^turbo(?:\\b|$)/i;',
    'const AUTO_ALLOW_TURBO_RE = /^(?:turbo(?:\\b|$)|(?:极速|極速)(?:模式$|\\s|$))/i;',
    'native-auto-allow.mjs turbo regex',
  ],
  [
    '|退出登录|退出登入|注销|註銷|关闭窗口|關閉視窗|退出\\s*antigravity)$/i;',
    '|退出登录|退出登入|退出账号|退出帳號|登出|注销|註銷|确认撤销|確認撤銷|確認復原|关闭窗口|關閉視窗|退出\\s*antigravity)$/i;',
    'native-auto-allow.mjs destructive button regex',
  ],
  [
    '|删除(?:此|当前|该)?(?:会话|项目|技能)|刪除(?:此|目前|該)?(?:會話|專案|技能)|',
    '|删除(?:此|当前|该)?(?:会话|对话|工作区|项目|技能)|刪除(?:此|目前|該)?(?:會話|對話|工作區|專案|技能)|',
    'native-auto-allow.mjs destructive prose delete targets',
  ],
  [
    '|退出登录|退出登入|关闭(?:此|当前)?窗口|關閉(?:此|目前)?視窗|退出\\s*antigravity)/i;',
    '|退出登录|退出登入|退出账号|退出帳號|关闭(?:此|当前)?窗口|關閉(?:此|目前)?視窗|退出\\s*antigravity)/i;',
    'native-auto-allow.mjs destructive prose sign out',
  ],
];

const RUNTIME_HELPERS = `
const AUTO_ALLOW_SLOT_TOKEN = '__AGY_AUTO_ALLOW_SLOT__';
const AUTO_ALLOW_NATIVE_IDS = Object.freeze({
  submit: ['4784115256611517727'],
  skip: ['2073993552455528047'],
  turbo: ['8104587503264518019'],
  denyStrong: ['7052872006247450196'],
  denyWeak: ['1190890351674032105', '3710427110020741105', '1534197375511590618', '7729924650945842693'],
  denyPrefix: ['1190890351674032105', '3710427110020741105'],
  globalExact: ['6686219984427832618', '5386818823255162781', '8637607048819211471', '698506147144969492', '4678556031485883696'],
  globalTpl: ['4349849426042528615', '9192178776576062543', '4180934570612426350', '8095077895714146477', '8793178711886519027'],
  sessionExact: ['3024810668491410782', '2229803278743844538', '3482836955085591365', '5764289522089817380'],
  sessionTpl: ['6243707058681449913', '6159431472852490741', '2636029684726926091', '8485987511733139055'],
  onceExact: ['1378651726657758906', '6869603750820936671', '5233470378831388616', '2307794358805022882', '6735596843415437593'],
  onceTpl: ['1299636930407735965'],
  inlineAllow: ['1299009912948838221', '6735596843415437593', '1378651726657758906', '6869603750820936671'],
  inlineAllowExplicit: ['6735596843415437593', '1378651726657758906'],
  destructiveButtons: ['1189535626764516569', '6443075641940801747', '1301884578773589822', '961747775349041488', '1759156811370095249', '2728010710978391105', '2912260457209675936', '988951543735104306', '1774819697209018696'],
  destructiveProse: ['5085833610773517104', '661301310242406939']
});

function autoAllowGetNativeMessage(id, subs) {
  try {
    const getMessage = globalThis.chrome?.i18n?.getMessage;
    if (typeof getMessage !== 'function') return '';
    const msg = subs === undefined ? getMessage(id) : getMessage(id, subs);
    return autoAllowNormalizeText(msg || '');
  } catch {
    return '';
  }
}

function autoAllowNativeExactMatches(text, ids) {
  const target = autoAllowNormalizeText(text).toLowerCase();
  if (!target) return false;
  for (const id of ids) {
    const msg = autoAllowGetNativeMessage(id).toLowerCase();
    if (msg && target === msg) return true;
  }
  return false;
}

function autoAllowNativeTemplateScore(text, id) {
  const tpl = autoAllowGetNativeMessage(id, [AUTO_ALLOW_SLOT_TOKEN]).toLowerCase();
  if (!tpl) return -1;
  const slot = AUTO_ALLOW_SLOT_TOKEN.toLowerCase();
  const idx = tpl.indexOf(slot);
  if (idx < 0 || tpl.indexOf(slot, idx + slot.length) >= 0) return -1;
  const pre = tpl.slice(0, idx);
  const suf = tpl.slice(idx + slot.length);
  const target = autoAllowNormalizeText(text).toLowerCase();
  if (target.length <= pre.length + suf.length) return -1;
  if (!target.startsWith(pre)) return -1;
  if (suf && !target.endsWith(suf)) return -1;
  const inner = target.slice(pre.length, target.length - suf.length).trim();
  if (!inner) return -1;
  return pre.length + suf.length;
}

function autoAllowClassifyNativeOption(rawText) {
  const clean = autoAllowStripOptionNumberPrefix(rawText);
  if (!clean) return null;
  const lower = clean.toLowerCase();
  for (const id of AUTO_ALLOW_NATIVE_IDS.denyStrong) {
    const msg = autoAllowGetNativeMessage(id).toLowerCase();
    if (msg && lower.includes(msg)) return 'deny-strong';
  }
  if (autoAllowNativeExactMatches(clean, AUTO_ALLOW_NATIVE_IDS.globalExact)) return 'global';
  if (autoAllowNativeExactMatches(clean, AUTO_ALLOW_NATIVE_IDS.sessionExact)) return 'session';
  if (autoAllowNativeExactMatches(clean, AUTO_ALLOW_NATIVE_IDS.onceExact)) return 'once';

  let bestKind = null;
  let bestScore = -1;
  for (const [kind, ids] of [
    ['global', AUTO_ALLOW_NATIVE_IDS.globalTpl],
    ['session', AUTO_ALLOW_NATIVE_IDS.sessionTpl],
    ['once', AUTO_ALLOW_NATIVE_IDS.onceTpl]
  ]) {
    for (const id of ids) {
      const score = autoAllowNativeTemplateScore(clean, id);
      if (score > bestScore) {
        bestScore = score;
        bestKind = kind;
      }
    }
  }
  if (bestKind) return bestKind;

  if (autoAllowNativeExactMatches(clean, AUTO_ALLOW_NATIVE_IDS.denyWeak)) return 'deny-weak';
  for (const id of AUTO_ALLOW_NATIVE_IDS.denyPrefix) {
    const prefix = autoAllowGetNativeMessage(id).toLowerCase();
    if (!prefix || !lower.startsWith(prefix)) continue;
    const rest = lower.slice(prefix.length).trimStart();
    if (rest.startsWith('(') || rest.startsWith('（')) return 'deny-weak';
  }
  return null;
}

function autoAllowIsSubmitText(text) {
  const clean = autoAllowStripOptionNumberPrefix(text);
  if (!clean) return false;
  if (AUTO_ALLOW_SUBMIT_RE.test(clean)) return true;
  const stripped = clean.replace(/\\s*[↵↩⏎]$/, '').trim();
  return autoAllowNativeExactMatches(stripped, AUTO_ALLOW_NATIVE_IDS.submit);
}

function autoAllowIsSkipText(text) {
  const clean = autoAllowStripOptionNumberPrefix(text);
  if (!clean) return false;
  if (AUTO_ALLOW_SKIP_RE.test(clean)) return true;
  return autoAllowNativeExactMatches(clean, AUTO_ALLOW_NATIVE_IDS.skip);
}

function autoAllowIsInlineAllowText(text, { explicit = false } = {}) {
  const clean = autoAllowStripOptionNumberPrefix(text);
  if (!clean) return false;
  if (AUTO_ALLOW_PERMANENT_RE.test(clean) || AUTO_ALLOW_GLOBAL_RE.test(clean)) return false;
  const kind = autoAllowClassifyNativeOption(clean);
  if (kind && kind !== 'once') return false;
  const pattern = explicit ? AUTO_ALLOW_INLINE_ALLOW_EXPLICIT_RE : AUTO_ALLOW_INLINE_ALLOW_RE;
  const ids = explicit ? AUTO_ALLOW_NATIVE_IDS.inlineAllowExplicit : AUTO_ALLOW_NATIVE_IDS.inlineAllow;
  return pattern.test(clean) || autoAllowNativeExactMatches(clean, ids);
}

function autoAllowIsInlineDenyText(text) {
  const clean = autoAllowStripOptionNumberPrefix(text);
  if (!clean) return false;
  if (AUTO_ALLOW_INLINE_DENY_RE.test(clean)) return true;
  const nativeKind = autoAllowClassifyNativeOption(clean);
  return nativeKind === 'deny-weak' || nativeKind === 'deny-strong';
}

function autoAllowIsTurboButton(text, aria) {
  const cleanText = autoAllowNormalizeText(text).toLowerCase();
  const cleanAria = autoAllowNormalizeText(aria).toLowerCase();
  if (cleanText) {
    if (AUTO_ALLOW_TURBO_RE.test(cleanText)) return true;
    for (const id of AUTO_ALLOW_NATIVE_IDS.turbo) {
      const msg = autoAllowGetNativeMessage(id).toLowerCase();
      if (!msg) continue;
      if (cleanText === msg || cleanText.startsWith(msg + ' ')) return true;
    }
  }
  if (cleanAria) {
    if (/\\bturbo\\b/i.test(cleanAria)) return true;
    for (const id of AUTO_ALLOW_NATIVE_IDS.turbo) {
      const msg = autoAllowGetNativeMessage(id).toLowerCase();
      if (!msg) continue;
      if (/^[a-z0-9-]+$/i.test(msg)) {
        if ((' ' + cleanAria + ' ').includes(' ' + msg + ' ')) return true;
      } else if (cleanAria.includes(msg)) {
        return true;
      }
    }
  }
  return false;
}

function autoAllowIsDestructiveButtonText(raw) {
  const text = autoAllowNormalizeText(raw);
  if (!text) return false;
  if (AUTO_ALLOW_DESTRUCTIVE_BUTTON_RE.test(text)) return true;
  return autoAllowNativeExactMatches(text, AUTO_ALLOW_NATIVE_IDS.destructiveButtons);
}

function autoAllowIsDestructiveProseText(raw) {
  const text = autoAllowNormalizeText(raw);
  if (!text) return false;
  if (AUTO_ALLOW_DESTRUCTIVE_PROSE_RE.test(text)) return true;
  const lower = text.toLowerCase();
  for (const id of AUTO_ALLOW_NATIVE_IDS.destructiveProse) {
    const msg = autoAllowGetNativeMessage(id).toLowerCase();
    if (msg && lower.includes(msg)) return true;
  }
  return false;
}
`;

export async function adaptAutoAllowI18n(libDir, { patchFile, replaceOnce }) {
  const target = path.join(libDir, 'native-auto-allow.mjs');
  try {
    if (!(await stat(target)).isFile()) return;
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }

  await patchFile(target, src => {
    for (const [expected, replacement, description] of STATIC_REGEX_REPLACEMENTS) {
      src = replaceOnce(src, expected, replacement, description);
    }

    src = replaceOnce(
      src,
      'function autoAllowNormalizeText(raw) {\n'
      + "  return String(raw || '').replace(/\\s+/g, ' ').trim();\n"
      + '}',
      'function autoAllowNormalizeText(raw) {\n'
      + "  return String(raw || '').replace(/\\s+/g, ' ').trim();\n"
      + '}\n'
      + RUNTIME_HELPERS,
      'native-auto-allow.mjs native i18n runtime helpers',
    );

    src = replaceOnce(
      src,
      'function autoAllowStripOptionNumberPrefix(text) {\n'
      + "  return autoAllowNormalizeText(text).replace(/^[1-9](?:[\\s.)]+|(?=[A-Za-z\\u4e00-\\u9fff]))/, '').trim();\n"
      + '}',
      'function autoAllowStripOptionNumberPrefix(text) {\n'
      + "  return autoAllowNormalizeText(text).replace(/^[1-9１-９](?:[\\s.)、．）]+|(?=\\p{L}|[（(]))/u, '').trim();\n"
      + '}',
      'native-auto-allow.mjs strip option prefix unicode letters',
    );

    src = replaceOnce(
      src,
      '    if (ariaLabel && (AUTO_ALLOW_DESTRUCTIVE_HEADING_RE.test(ariaLabel) || AUTO_ALLOW_DESTRUCTIVE_PROSE_RE.test(ariaLabel))) {',
      '    if (ariaLabel && (AUTO_ALLOW_DESTRUCTIVE_HEADING_RE.test(ariaLabel) || autoAllowIsDestructiveProseText(ariaLabel))) {',
      'native-auto-allow.mjs destructive ariaLabel prose check',
    );
    src = replaceOnce(
      src,
      '      if (headingText && (AUTO_ALLOW_DESTRUCTIVE_HEADING_RE.test(headingText) || AUTO_ALLOW_DESTRUCTIVE_PROSE_RE.test(headingText))) {',
      '      if (headingText && (AUTO_ALLOW_DESTRUCTIVE_HEADING_RE.test(headingText) || autoAllowIsDestructiveProseText(headingText))) {',
      'native-auto-allow.mjs destructive heading prose check',
    );
    src = replaceOnce(
      src,
      '      if (label && AUTO_ALLOW_DESTRUCTIVE_BUTTON_RE.test(label)) return true;',
      '      if (label && autoAllowIsDestructiveButtonText(label)) return true;',
      'native-auto-allow.mjs destructive button check',
    );
    src = replaceOnce(
      src,
      '    if (fullText && AUTO_ALLOW_DESTRUCTIVE_PROSE_RE.test(fullText)) return true;',
      '    if (fullText && autoAllowIsDestructiveProseText(fullText)) return true;',
      'native-auto-allow.mjs destructive fullText prose check',
    );

    src = replaceOnce(
      src,
      "  if (AUTO_ALLOW_DENY_TELL_RE.test(clean)) return 'deny-strong';\n"
      + "  if (AUTO_ALLOW_PERMANENT_RE.test(clean)) return 'global';\n"
      + "  if (AUTO_ALLOW_SESSION_RE.test(clean)) return 'session';",
      "  if (AUTO_ALLOW_DENY_TELL_RE.test(clean)) return 'deny-strong';\n"
      + "  if (AUTO_ALLOW_PERMANENT_RE.test(clean)) return 'global';\n"
      + '  const nativeKind = autoAllowClassifyNativeOption(clean);\n'
      + '  if (nativeKind) return nativeKind;\n'
      + "  if (AUTO_ALLOW_SESSION_RE.test(clean)) return 'session';",
      'native-auto-allow.mjs classifyApprovalOptionText native lookup',
    );

    src = replaceOnce(
      src,
      '    if (!text || AUTO_ALLOW_SKIP_RE.test(text) || AUTO_ALLOW_SUBMIT_RE.test(text)) return false;',
      '    if (!text || autoAllowIsSkipText(text) || autoAllowIsSubmitText(text)) return false;',
      'native-auto-allow.mjs collect options skip/submit check',
    );

    src = replaceOnce(
      src,
      '      autoAllowIsElementVisible(btn) && !autoAllowIsExcludedElement(btn) && AUTO_ALLOW_SUBMIT_RE.test(autoAllowReadNodeText(btn, getOriginalText))',
      '      autoAllowIsElementVisible(btn) && !autoAllowIsExcludedElement(btn) && autoAllowIsSubmitText(autoAllowReadNodeText(btn, getOriginalText))',
      'native-auto-allow.mjs enclosing submit check',
    );

    src = replaceOnce(
      src,
      '    return AUTO_ALLOW_SUBMIT_RE.test(autoAllowReadNodeText(btn, getOriginalText));',
      '    return autoAllowIsSubmitText(autoAllowReadNodeText(btn, getOriginalText));',
      'native-auto-allow.mjs resolvedSubmit check',
    );
    src = replaceOnce(
      src,
      '    const allowBtn = buttons.find(btn => {\n'
      + '      const label = autoAllowReadNodeText(btn, getOriginalText);\n'
      + '      if (!label || AUTO_ALLOW_PERMANENT_RE.test(label) || AUTO_ALLOW_GLOBAL_RE.test(label)) return false;\n'
      + '      return AUTO_ALLOW_INLINE_ALLOW_RE.test(label);\n'
      + '    }) || null;\n'
      + '    const denyBtn = buttons.find(btn => btn !== allowBtn && AUTO_ALLOW_INLINE_DENY_RE.test(autoAllowReadNodeText(btn, getOriginalText))) || null;',
      '    const allowBtn = buttons.find(btn => {\n'
      + '      const label = autoAllowReadNodeText(btn, getOriginalText);\n'
      + '      return autoAllowIsInlineAllowText(label);\n'
      + '    }) || null;\n'
      + '    const denyBtn = buttons.find(btn => btn !== allowBtn && autoAllowIsInlineDenyText(autoAllowReadNodeText(btn, getOriginalText))) || null;',
      'native-auto-allow.mjs inline allow/deny classification',
    );
    src = replaceOnce(
      src,
      '        if (!AUTO_ALLOW_INLINE_ALLOW_EXPLICIT_RE.test(allowLabel) && !AUTO_ALLOW_PERMISSION_CONTEXT_RE.test(cardText)) {',
      '        if (!autoAllowIsInlineAllowText(allowLabel, { explicit: true }) && !AUTO_ALLOW_PERMISSION_CONTEXT_RE.test(cardText)) {',
      'native-auto-allow.mjs inline dialog explicit check',
    );

    src = replaceOnce(
      src,
      '    if (!AUTO_ALLOW_SUBMIT_RE.test(label)) continue;',
      '    if (!autoAllowIsSubmitText(label)) continue;',
      'native-auto-allow.mjs findApprovalCards submit filter',
    );
    src = replaceOnce(
      src,
      '    const label = autoAllowReadNodeText(btn, getOriginalText);\n'
      + '    if (!label || AUTO_ALLOW_PERMANENT_RE.test(label) || AUTO_ALLOW_GLOBAL_RE.test(label)) continue;\n'
      + '    if (!AUTO_ALLOW_INLINE_ALLOW_RE.test(label)) continue;',
      '    if (!autoAllowIsInlineAllowText(autoAllowReadNodeText(btn, getOriginalText))) continue;',
      'native-auto-allow.mjs findApprovalCards inline allow filter',
    );

    src = replaceOnce(
      src,
      '      if (AUTO_ALLOW_TURBO_RE.test(text) || /\\bturbo\\b/i.test(aria)) return true;',
      '      if (autoAllowIsTurboButton(text, aria)) return true;',
      'native-auto-allow.mjs turbo button detection',
    );

    src = replaceOnce(
      src,
      "  text = text.replace(/\\b(?:Submit|Skip)\\b|提交\\s*[↵↩⏎]?|跳过|跳過/gi, ' ');",
      "  text = text.replace(/\\b(?:Submit|Skip)\\b|提交\\s*[↵↩⏎]?|跳过|跳過|略過/gi, ' ');\n"
      + '  for (const id of [...AUTO_ALLOW_NATIVE_IDS.submit, ...AUTO_ALLOW_NATIVE_IDS.skip]) {\n'
      + '    const msg = autoAllowGetNativeMessage(id);\n'
      + "    if (msg) text = text.split(msg).join(' ');\n"
      + '  }',
      'native-auto-allow.mjs summarize prompt strip localized labels',
    );

    return src;
  });
}
