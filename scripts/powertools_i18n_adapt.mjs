// Adapt Agy Powertools localization so host-UI DOM translation yields when Antigravity enables
// built-in i18n (or activates a non-English locale), and bridge Powertools' own panel language
// to Antigravity's built-in language controller when available (SSOT).
import path from 'node:path';

const patchFileIn = (libDir, name) => path.join(libDir, name);

export async function adaptI18nBackend(libDir, { patchFile, replaceOnce }) {
  await patchFile(patchFileIn(libDir, 'native-host.mjs'), src => replaceOnce(
    src,
    'return `if(${SWARM_TARGET_RE}.test(location.href)){\nglobalThis.__agyInitialSettings=${JSON.stringify(initial)};',
    'return `if(${SWARM_TARGET_RE}.test(location.href)){\nglobalThis.__agyLabManaged=${JSON.stringify(Boolean(globalThis.__agyLabPowertoolsPaths))};\nglobalThis.__agyInitialSettings=${JSON.stringify(initial)};',
    'native-host.mjs swarmI18nSource lab flag',
  ));
}

export async function adaptI18nFrontend(libDir, { patchFile, replaceOnce }) {
  const nativeI18nHelpers = [
    "  const NATIVE_PSEUDO_LOCALE_RE = /^(?:en-xa|en-xb)$/i;",
    "  function isNativeI18nManaged(){return Boolean(globalThis.__agyLabManaged&&globalThis.__agyLabNativeI18n);}",
    "  function hasNativeI18nControl(){return isNativeI18nManaged()&&typeof globalThis.__agyLabNativeI18n.setLocale==='function';}",
    "  function readNativeLocale(){const snap=globalThis.__agyLabNativeI18n?.getLocaleSnapshot?.()?.locale;const api=globalThis.chrome?.i18n?.getUILanguage?.();const dom=typeof document!=='undefined'?(document.documentElement?.lang||document.documentElement?.getAttribute?.('lang')):'';return String(snap||api||dom||'').trim();}",
    "  function readNativeLocaleSnapshot(){const ctrl=isNativeI18nManaged()?globalThis.__agyLabNativeI18n:null;const snap=ctrl?.getLocaleSnapshot?.();if(snap&&typeof snap==='object')return snap;return { locale:readNativeLocale(), preference:ctrl&&'preference' in ctrl?ctrl.preference:undefined };}",
    "  function formatNativeLocaleLabel(code){const raw=String(code||'').trim();if(!raw)return '';if(raw.toLowerCase()==='en-xa')return 'English (Pseudo-Accents)';const builtin=globalThis.__agyLanguages;if(builtin&&Object.prototype.hasOwnProperty.call(builtin,raw))return builtin[raw];if(typeof Intl!=='object'||Intl===null||typeof Intl.DisplayNames!=='function')return raw;try{const label=new Intl.DisplayNames([raw],{type:'language'}).of(raw);if(!label)return raw;const cp=label.codePointAt(0);if(cp===undefined)return label;const first=String.fromCodePoint(cp);const upper=first.toLocaleUpperCase(raw);return upper!==first?upper+label.slice(first.length):label;}catch{return raw;}}",
    "  function nativeSupportedLocales(){const official=Array.isArray(globalThis.__agyLabNativeI18n?.supportedLocales)&&globalThis.__agyLabNativeI18n.supportedLocales.length?globalThis.__agyLabNativeI18n.supportedLocales:Object.keys(globalThis.__agyLanguages||{'zh-CN':1,'zh-TW':1,en:1});const seen=new Set();const out=[];for(const item of official){const code=String(item||'').trim();if(!code||NATIVE_PSEUDO_LOCALE_RE.test(code))continue;const key=code.toLowerCase();if(seen.has(key))continue;seen.add(key);out.push(code);}return out;}",
    "  function nativeLanguageValue(){const snap=readNativeLocaleSnapshot();const locale=String(snap?.locale||readNativeLocale()||'').trim();const pref=typeof snap?.preference==='string'?snap.preference.trim():snap?.preference;if(locale&&NATIVE_PSEUDO_LOCALE_RE.test(locale))return locale;if(typeof pref==='string'&&pref)return locale&&locale!==pref?locale:pref;if(pref===null)return 'auto';return locale||'auto';}",
    "  function nativeLocaleStateKey(){const snap=readNativeLocaleSnapshot();const pref=snap?.preference===null?'auto':String(snap?.preference||'');const locale=String(snap?.locale||readNativeLocale()||'');return pref+'|'+locale;}",
    "  function nativeLanguageItems(autoFallback){const autoMsg=globalThis.chrome?.i18n?.getMessage?.('7158474452023953560');const autoLabel=typeof autoMsg==='string'&&autoMsg.trim()?autoMsg.trim():(autoFallback||'System default');const items=[['auto',autoLabel],...nativeSupportedLocales().map(code=>[code,formatNativeLocaleLabel(code)])];const current=nativeLanguageValue();if(current&&!items.some(([key])=>key===current))items.push([current,formatNativeLocaleLabel(current)]);return items;}",
    "  function mapNativeLanguage(locale){const raw=String(locale||'').trim();if(!raw)return'en';const lower=raw.toLowerCase();const supported=Object.keys(globalThis.__agyLanguages||{'zh-CN':1,'zh-TW':1,en:1});const exact=supported.find(code=>code.toLowerCase()===lower);if(exact)return exact;if(/^zh[-_](?:tw|hk|mo|hant)(?:$|[-_])/i.test(raw))return supported.includes('zh-TW')?'zh-TW':'en';if(/^zh(?:$|[-_])/i.test(raw))return supported.includes('zh-CN')?'zh-CN':'en';const base=lower.split(/[-_]/)[0];return supported.find(code=>code.toLowerCase()===base)||'en';}",
    "  function nativePanelLanguage(){return mapNativeLanguage(readNativeLocale());}",
    "  function isNativeLocalized(){if(!globalThis.__agyLabManaged)return false;if(isNativeI18nManaged())return true;const apiLocale=globalThis.chrome?.i18n?.getUILanguage?.();const domLocale=typeof document!=='undefined'?(document.documentElement?.lang||document.documentElement?.getAttribute?.('lang')):'';const isNonEnglish=value=>{const locale=String(value||'').trim();return Boolean(locale)&&!/^en(?:$|[-_])/i.test(locale);};return isNonEnglish(apiLocale)||isNonEnglish(domLocale);}",
    '  function localizer(){',
  ].join('\n');

  await patchFile(patchFileIn(libDir, 'native-i18n.js'), src => {
    src = replaceOnce(
      src,
      '  function localizer(){',
      nativeI18nHelpers,
      'native-i18n.js isNativeLocalized helper',
    );
    src = replaceOnce(
      src,
      "if(globalThis.__agyInitialSettings?.enabled===false||globalThis.__agyInitialSettings?.localizeHostUi===false)language='en';",
      "if(globalThis.__agyInitialSettings?.enabled===false||globalThis.__agyInitialSettings?.localizeHostUi===false)language='en';\n    let requestedLanguage=language,nativeLocalized=isNativeLocalized();if(nativeLocalized)language='en';const nativeListeners=new Set();let nativeLangObserver=null;",
      'native-i18n.js initial native yield state',
    );
    src = replaceOnce(
      src,
      "if(disposed||language==='en')return;",
      "if(disposed)return;if(syncNativeLocale()||language==='en')return;",
      'native-i18n.js observer native locale sync',
    );
    src = replaceOnce(
      src,
      "    function rescan(){\n      if(disposed)return;\n      previousCustom=undefined;\n      translationCache.clear();\n      initialized=true;\n      if(language==='en'){",
      "    function rescan(){\n      if(disposed)return;\n      previousCustom=undefined;\n      translationCache.clear();\n      initialized=true;\n      if(isNativeLocalized())language='en';\n      if(language==='en'){",
      'native-i18n.js rescan native yield guard',
    );
    src = replaceOnce(
      src,
      "function apply(next,persist=true,force=false){const changed=language!==next;language=next;if(changed&&persist){try{localStorage.setItem('agy-powertools-language',language);}catch{}}if(changed||force||!initialized){rescan();}}\n    function dispose(){disposed=true;ensureObserving(false);restoreAllTracked();}\n    initialized=true;\n    if(language!=='en'){scan(document.body||document);ensureObserving(true);}\n    return{apply,rescan,dispose,originalText,get language(){return language;}};",
      "function notifyNativeLocaleChange(){\n      for(const listener of [...nativeListeners]){try{listener(nativeLocalized);}catch{}}\n    }\n    function syncNativeLocale(){\n      const prev=nativeLocalized;\n      nativeLocalized=isNativeLocalized();\n      const effective=nativeLocalized?'en':requestedLanguage;\n      if(effective!==language){language=effective;rescan();}\n      if(prev!==nativeLocalized)notifyNativeLocaleChange();\n      return nativeLocalized;\n    }\n    function onNativeLocaleChange(listener){\n      if(typeof listener!=='function')return()=>{};\n      nativeListeners.add(listener);\n      return()=>{nativeListeners.delete(listener);};\n    }\n    function apply(next,persist=true,force=false){\n      const reqChanged=requestedLanguage!==next;\n      requestedLanguage=next;\n      const prevNative=nativeLocalized;\n      nativeLocalized=isNativeLocalized();\n      const effective=nativeLocalized?'en':requestedLanguage;\n      const changed=language!==effective;\n      language=effective;\n      if(reqChanged&&persist){try{localStorage.setItem('agy-powertools-language',requestedLanguage);}catch{}}\n      if(changed||force||!initialized){rescan();}\n      if(prevNative!==nativeLocalized)notifyNativeLocaleChange();\n    }\n    function dispose(){disposed=true;nativeLangObserver?.disconnect();nativeLangObserver=null;nativeListeners.clear();ensureObserving(false);restoreAllTracked();}\n    if(typeof MutationObserver==='function'&&document?.documentElement){nativeLangObserver=new MutationObserver(()=>{syncNativeLocale();});try{nativeLangObserver.observe(document.documentElement,{attributes:true,attributeFilter:['lang']});}catch{}}\n    initialized=true;\n    if(language!=='en'){scan(document.body||document);ensureObserving(true);}\n    return{apply,rescan,dispose,originalText,onNativeLocaleChange,get language(){return language;}};",
      'native-i18n.js localizer native yield controls',
    );
    return replaceOnce(
      src,
      'globalThis.__agyI18n={t,tAttr,uiText,localizer};',
      'globalThis.__agyI18n={t,tAttr,uiText,localizer,isNativeLocalized,isNativeI18nManaged,hasNativeI18nControl,mapNativeLanguage,nativePanelLanguage,formatNativeLocaleLabel,nativeSupportedLocales,nativeLanguageValue,nativeLocaleStateKey,nativeLanguageItems};',
      'native-i18n.js export isNativeLocalized',
    );
  });

  await patchFile(patchFileIn(libDir, 'native-ui.js'), src => {
    src = replaceOnce(
      src,
      'const localizer = globalThis.__agyLocalization;',
      "const localizer = globalThis.__agyLocalization; let offNativeLocale = null; let offNativeI18n = null; let lastNativeLocaleKey = '';",
      'native-ui.js native locale subscription handle',
    );
    src = replaceOnce(
      src,
      'const nextLang = next?.language ?? defaults.language;',
      'const bridgedLang = globalThis.__agyI18n?.hasNativeI18nControl?.() ? globalThis.__agyI18n.nativePanelLanguage() : null;\n      const nextLang = bridgedLang || next?.language || defaults.language;',
      'native-ui.js acceptSettings native i18n bridge language',
    );
    // Switching back to the loaded pack does not advance the upstream settings revision.
    src = replaceOnce(
      src,
      'if (revision !== settingsRevision) return;',
      'if (revision !== settingsRevision) return;\n        if (bridgedLang && (disposed || bridgedLang !== globalThis.__agyI18n.nativePanelLanguage())) return;',
      'native-ui.js discard stale native language packs',
    );
    src = replaceOnce(
      src,
      'options = { ...defaults, ...next };',
      'options = { ...defaults, ...next };\n      if (bridgedLang) options.language = bridgedLang;',
      'native-ui.js apply bridged native language to options',
    );
    src = replaceOnce(
      src,
      'options = { ...defaults, ...res.settings };',
      'options = { ...defaults, ...res.settings };\n          if (globalThis.__agyI18n?.hasNativeI18nControl?.()) options.language = globalThis.__agyI18n.nativePanelLanguage();',
      'native-ui.js preserve bridged native language after provider delete',
    );
    src = replaceOnce(
      src,
      'const merged = { ...defaults, ...mainReply.settings };',
      'const merged = { ...defaults, ...mainReply.settings };\n            if (globalThis.__agyI18n?.hasNativeI18nControl?.()) merged.language = globalThis.__agyI18n.nativePanelLanguage();',
      'native-ui.js keep polled settings aligned with native language',
    );
    src = replaceOnce(
      src,
      'const merged = { ...defaults, ...options, ...patch };',
      'const merged = { ...defaults, ...options, ...patch };\n        if (globalThis.__agyI18n?.hasNativeI18nControl?.()) merged.language = globalThis.__agyI18n.nativePanelLanguage();',
      'native-ui.js keep synced settings aligned with native language',
    );
    src = replaceOnce(
      src,
      "(options.localizeHostUi !== false && options.language !== 'en') ||",
      "(options.localizeHostUi !== false && options.language !== 'en' && !globalThis.__agyI18n?.isNativeLocalized?.()) ||",
      'native-ui.js overview title promotion native yield',
    );
    src = replaceOnce(
      src,
      "if (options.enabled === false || options.localizeHostUi === false || options.language === 'en') return origTip;",
      "if (options.enabled === false || options.localizeHostUi === false || options.language === 'en' || globalThis.__agyI18n?.isNativeLocalized?.()) return origTip;",
      'native-ui.js translateNativeTip native yield',
    );
    src = replaceOnce(
      src,
      "const workedLang = options.enabled && options.localizeHostUi !== false ? options.language : 'en';",
      "const nativeLocalized = Boolean(globalThis.__agyI18n?.isNativeLocalized?.());\n      const workedLang = nativeLocalized ? '' : (options.enabled && options.localizeHostUi !== false ? options.language : 'en');",
      'native-ui.js workedLang native yield',
    );
    const restoreModern = src.includes('function restoreLabel(label, original) {');
    if (restoreModern) {
      src = replaceOnce(
        src,
        `              const origRecord = changedLabels.get(label);
              const text = formatWorkedLabel(origRecord.combined || origRecord.text, turn.durationMs);
              origRecord.rendered = text;
              origRecord.renderedTooltip = tooltipId;
              if (label.textContent !== text) label.textContent = text;
              for (const extra of extraUpdateSpans) {
                if (!changedLabels.has(extra)) changedLabels.set(extra, { response, text: extra.textContent, target: extra, tooltip: null, hideExtra: true, rendered: '' });
                if (extra.textContent !== '') extra.textContent = '';
              }
            }
            if (nativeWorked.getAttribute?.('data-tooltip-id') !== tooltipId) nativeWorked.setAttribute?.('data-tooltip-id', tooltipId);`,
        `              const origRecord = changedLabels.get(label);
              if (!nativeLocalized) {
                const text = formatWorkedLabel(origRecord.combined || origRecord.text, turn.durationMs);
                origRecord.rendered = text;
                if (label.textContent !== text) label.textContent = text;
                for (const extra of extraUpdateSpans) {
                  if (!changedLabels.has(extra)) changedLabels.set(extra, { response, text: extra.textContent, target: extra, tooltip: null, hideExtra: true, rendered: '' });
                  changedLabels.get(extra).rendered = '';
                  if (extra.textContent !== '') extra.textContent = '';
                }
              }
            }
            if (nativeWorked.getAttribute?.('data-tooltip-id') !== tooltipId) {
              if (!label && !changedLabels.has(nativeWorked)) changedLabels.set(nativeWorked, { response, text: '', target: nativeWorked, tooltip: nativeWorked.getAttribute?.('data-tooltip-id') ?? null });
              const tooltipRecord = changedLabels.get(label ?? nativeWorked);
              if (tooltipRecord) tooltipRecord.renderedTooltip = tooltipId;
              nativeWorked.setAttribute?.('data-tooltip-id', tooltipId);
            }`,
        'native-ui.js preserve native localized worked label and tooltip tracking',
      );
    } else {
      src = replaceOnce(
        src,
        `              const origRecord = changedLabels.get(label);
              const text = formatWorkedLabel(origRecord.combined || origRecord.text, turn.durationMs);
              if (label.textContent !== text) label.textContent = text;
              for (const extra of extraUpdateSpans) {
                if (!changedLabels.has(extra)) changedLabels.set(extra, { text: extra.textContent, target: extra, tooltip: null, hideExtra: true });
                if (extra.textContent !== '') extra.textContent = '';
              }
            }
            if (nativeWorked.getAttribute?.('data-tooltip-id') !== tooltipId) nativeWorked.setAttribute?.('data-tooltip-id', tooltipId);`,
        `              const origRecord = changedLabels.get(label);
              if (!nativeLocalized) {
                const text = formatWorkedLabel(origRecord.combined || origRecord.text, turn.durationMs);
                origRecord.applied = text;
                if (label.textContent !== text) label.textContent = text;
                for (const extra of extraUpdateSpans) {
                  if (!changedLabels.has(extra)) changedLabels.set(extra, { text: extra.textContent, target: extra, tooltip: null, hideExtra: true });
                  changedLabels.get(extra).applied = '';
                  if (extra.textContent !== '') extra.textContent = '';
                }
              }
            }
            if (nativeWorked.getAttribute?.('data-tooltip-id') !== tooltipId) {
              if (!label && !changedLabels.has(nativeWorked)) changedLabels.set(nativeWorked, { text: '', target: nativeWorked, tooltip: nativeWorked.getAttribute?.('data-tooltip-id') ?? null });
              const tooltipRecord = changedLabels.get(label ?? nativeWorked);
              if (tooltipRecord) tooltipRecord.appliedTooltip = tooltipId;
              nativeWorked.setAttribute?.('data-tooltip-id', tooltipId);
            }`,
        'native-ui.js preserve native localized worked label and tooltip tracking',
      );
    }
    src = replaceOnce(
      src,
      "if (enabled && localizeHostUi !== false && language !== 'en') {",
      "if (enabled && localizeHostUi !== false && language !== 'en' && !globalThis.__agyI18n?.isNativeLocalized?.()) {",
      'native-ui.js localizedNativeContextMenu native yield',
    );
    src = replaceOnce(
      src,
      "if (!options.enabled || options.localizeHostUi === false || options.language === 'en') return label;",
      "if (!options.enabled || options.localizeHostUi === false || options.language === 'en' || globalThis.__agyI18n?.isNativeLocalized?.()) return label;",
      'native-ui.js localizeConvMenuLabel native yield',
    );
    if (restoreModern) {
      src = replaceOnce(
        src,
        `    function restoreLabel(label, original) {
      // Detached nodes can be mounted again. Only undo our own last write.
      if (label.textContent === original.rendered) label.textContent = original.text;
      const target = original.target;
      if (!original.hideExtra && target?.getAttribute?.('data-tooltip-id') === original.renderedTooltip) {`,
        `    function restoreLabel(label, original) {
      // Detached nodes can be mounted again. Only undo our own last write.
      if (original.rendered !== undefined && label.textContent === original.rendered) label.textContent = original.text;
      const target = original.target;
      if (!original.hideExtra && original.renderedTooltip !== undefined && target?.getAttribute?.('data-tooltip-id') === original.renderedTooltip) {`,
        'native-ui.js restore only Lab-written worked labels and tooltips',
      );
    } else {
      src = replaceOnce(
        src,
        `    function restoreLabels() {
      for (const [label, original] of changedLabels) {
        if (label.isConnected) label.textContent = original.text;
        if (!original.hideExtra && original.target?.isConnected) original.tooltip == null ? original.target.removeAttribute?.('data-tooltip-id') : original.target.setAttribute?.('data-tooltip-id', original.tooltip);
      }
      changedLabels.clear();
    }`,
        `    function restoreLabels() {
      for (const [label, original] of changedLabels) {
        if (original.applied !== undefined && label.isConnected && label.textContent === original.applied) label.textContent = original.text;
        if (!original.hideExtra && original.target?.isConnected && original.appliedTooltip !== undefined
          && original.target.getAttribute?.('data-tooltip-id') === original.appliedTooltip) {
          original.tooltip == null ? original.target.removeAttribute?.('data-tooltip-id') : original.target.setAttribute?.('data-tooltip-id', original.tooltip);
        }
      }
      changedLabels.clear();
    }`,
        'native-ui.js restore only Lab-written worked labels and tooltips',
      );
    }
    src = replaceOnce(
      src,
      'localizer?.dispose();',
      'offNativeI18n?.(); offNativeI18n = null; offNativeLocale?.(); offNativeLocale = null; localizer?.dispose();',
      'native-ui.js dispose native locale subscription',
    );
    const bootApply = src.includes('try { applyOptions({initialRender:true}); } catch {}')
      ? 'try { applyOptions({initialRender:true}); } catch {}'
      : 'try { applyOptions(); } catch {}';
    const syncNativeSnippet = [
      'function syncNativePanelLanguage() {',
      '      if (disposed || !globalThis.__agyI18n?.hasNativeI18nControl?.()) return;',
      '      const nextLang = globalThis.__agyI18n.nativePanelLanguage();',
      "      const nextStateKey = globalThis.__agyI18n.nativeLocaleStateKey?.() || '';",
      '      const stateChanged = nextStateKey !== lastNativeLocaleKey;',
      '      lastNativeLocaleKey = nextStateKey;',
      "      const needsPack = nextLang !== options.language || (!['en', 'zh-CN', 'zh-TW'].includes(nextLang) && globalThis.__agyLocalePack?.lang !== nextLang);",
      '      if (!needsPack) {',
      '        if (stateChanged) {',
      '          mount();',
      '          emit();',
      '        }',
      '        return;',
      '      }',
      '      acceptSettings({ ...options, language: nextLang }).then(() => {',
      '        if (disposed || options.language !== nextLang) return;',
      '        try { applyOptions(); } catch {}',
      '        mount();',
      '        emit();',
      '      }).catch(() => {});',
      '    }',
      '    offNativeLocale = localizer?.onNativeLocaleChange?.(nativeActive => {',
      '      if (disposed) return;',
      '      if (nativeActive) restoreLabels();',
      '      try { applyOptions(); } catch {}',
      '      syncNativePanelLanguage();',
      '      mount();',
      '      emit();',
      '    }) || null;',
      '    offNativeI18n = globalThis.__agyI18n?.hasNativeI18nControl?.() ? (globalThis.__agyLabNativeI18n.subscribe?.(() => { syncNativePanelLanguage(); }) || null) : null;',
      "    lastNativeLocaleKey = globalThis.__agyI18n?.nativeLocaleStateKey?.() || '';",
      '    syncNativePanelLanguage();',
      '    ',
    ].join('\n');
    return replaceOnce(
      src,
      bootApply,
      syncNativeSnippet + bootApply,
      'native-ui.js subscribe native locale changes',
    );
  });

  await patchFile(patchFileIn(libDir, 'native-panels.js'), src => {
    const desc205 = 'On by default. Turn off to keep Antigravity native UI in English and apply the selected language only to Powertools itself.';
    const desc209 = 'On by default. Turn this off to keep Antigravity in English and use the selected language only in Powertools.';
    const desc = src.includes(desc205) ? desc205 : desc209;
    const target = `            {\n              id:'language',\n              search:[t('语言'),text('切换插件面板与客户端常用原生菜单的显示语言。','Switch display language for Powertools and common native UI menus.'),'Language','language','locale','i18n','语言','中文','英文'],\n              render:()=>[h(UP,{key:'language',label:t('语言'),description:text('切换插件面板与客户端常用原生菜单的显示语言。','Switch display language for Powertools and common native UI menus.'),'data-testid':'agy-setting-row-language',rightElement:h(Select,{value:options.language,onChange:language=>{void env.change({language});},label:'语言',testId:'agy-language-select',items:Object.entries(globalThis.__agyLanguages || {'zh-CN':'简体中文','zh-TW':'繁體中文',en:'English'})})})]\n            },\n            {\n              id:'localizeHostUi',\n              search:[text('翻译 Antigravity 原生界面','Localize Antigravity native UI'),text('默认开启。关闭后保持 Antigravity 原生界面为英文，仅将所选语言应用于 Powertools 自身界面。','${desc}'),'Localize Antigravity native UI','localizeHostUi','host','native','language','i18n','english','翻译','翻譯','汉化','漢化','原生界面','原生介面','英文','界面语言'],\n              render:()=>[toggle('localizeHostUi',text('翻译 Antigravity 原生界面','Localize Antigravity native UI'),text('默认开启。关闭后保持 Antigravity 原生界面为英文，仅将所选语言应用于 Powertools 自身界面。','${desc}'))]\n            },`;
    const replacement = [
      '            {',
      "              id:'language',",
      "              search:[t('语言'),text('切换插件面板与客户端常用原生菜单的显示语言。','Switch display language for Powertools and common native UI menus.'),'Language','language','locale','i18n','语言','中文','英文'],",
      '              render:()=>{',
      '                const nativeCtrl=Boolean(globalThis.__agyI18n?.hasNativeI18nControl?.());',
      '                const description=nativeCtrl',
      "                  ?text('与 Antigravity 官方语言包同步，支持全部官方语言与跟随系统（未内置翻译的语种面板显示英文）。','Synced with Antigravity built-in language pack (all official languages and System default; languages without a Powertools pack keep Powertools UI in English).')",
      '                  :(globalThis.__agyLabManaged&&globalThis.__agyI18n?.isNativeLocalized?.())',
      "                    ?text('切换 Powertools 自身界面的显示语言。','Switch display language for Powertools UI.')",
      "                    :text('切换插件面板与客户端常用原生菜单的显示语言。','Switch display language for Powertools and common native UI menus.');",
      '                const items=nativeCtrl',
      "                  ?globalThis.__agyI18n.nativeLanguageItems(text('跟随系统','System default'))",
      "                  :Object.entries(globalThis.__agyLanguages || {'zh-CN':'简体中文','zh-TW':'繁體中文',en:'English'});",
      '                const value=nativeCtrl?globalThis.__agyI18n.nativeLanguageValue():options.language;',
      "                return [h(UP,{key:'language',label:t('语言'),description,'data-testid':'agy-setting-row-language',rightElement:h(Select,{value,onChange:language=>{if(nativeCtrl){void globalThis.__agyLabNativeI18n.setLocale(language==='auto'?null:language);return;}void env.change({language});},label:'语言',testId:'agy-language-select',preserveValueText:nativeCtrl,items})})];",
      '              }',
      '            },',
      '            ...(globalThis.__agyLabManaged&&globalThis.__agyI18n?.isNativeLocalized?.()?[]:[{',
      "              id:'localizeHostUi',",
      `              search:[text('翻译 Antigravity 原生界面','Localize Antigravity native UI'),text('默认开启。关闭后保持 Antigravity 原生界面为英文，仅将所选语言应用于 Powertools 自身界面。','${desc}'),'Localize Antigravity native UI','localizeHostUi','host','native','language','i18n','english','翻译','翻譯','汉化','漢化','原生界面','原生介面','英文','界面语言'],`,
      `              render:()=>[toggle('localizeHostUi',text('翻译 Antigravity 原生界面','Localize Antigravity native UI'),text('默认开启。关闭后保持 Antigravity 原生界面为英文，仅将所选语言应用于 Powertools 自身界面。','${desc}'))]`,
      '            }]),',
    ].join('\n');
    return replaceOnce(src, target, replacement, 'native-panels.js language & localizeHostUi native yield');
  });
}
