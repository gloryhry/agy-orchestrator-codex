// Build the Chinese UI script for the Lab copy from an antigravity-zh checkout.
// Usage: node zh_bundle.mjs <zh-project> <renderer-main.js> <output.js> [renderer-en.json]
import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function buildChineseScript({ isAppPathSource, runtimeScriptSource }) {
  return `(() => {
${isAppPathSource}
function isNonEnglishLocale(value) {
  const locale = String(value || '').trim();
  return Boolean(locale) && !/^en(?:$|[-_])/i.test(locale);
}
function isNativeLocalized() {
  const apiLocale = globalThis.chrome?.i18n?.getUILanguage?.();
  const domLocale = document.documentElement?.lang || document.documentElement?.getAttribute?.('lang');
  return isNonEnglishLocale(apiLocale) || isNonEnglishLocale(domLocale);
}
function loadChinese() {
  if (window.top !== window || !['http:', 'https:'].includes(location.protocol) || location.hostname !== '127.0.0.1'
    || !isAppPath(location.pathname)) return;
  if (window.__AGY_ZH_LAB_GUARD__) return;
  window.__AGY_ZH_LAB_GUARD__ = true;
  const NativeMutationObserver = globalThis.MutationObserver;
  let translated = new WeakMap();
  const trackedObservers = [];
  const deferredTimers = new Set();
  let loaded = false;
  let paused = false;
  function recordMutation(records) {
    const first = new Map();
    for (const record of records || []) {
      if (!record?.target || !['characterData', 'attributes'].includes(record.type)) continue;
      if (record.type === 'attributes' && !record.attributeName) continue;
      const key = record.type === 'characterData' ? null : record.attributeName;
      let fields = first.get(record.target);
      if (!fields) first.set(record.target, fields = new Map());
      if (!fields.has(key)) fields.set(key, record.oldValue ?? null);
    }
    for (const [target, fields] of first) {
      let entries = translated.get(target);
      if (!entries) translated.set(target, entries = new Map());
      for (const [key, firstOld] of fields) {
        const original = entries.has(key) && firstOld === entries.get(key).target ? entries.get(key).original : firstOld;
        const current = key === null ? target.nodeValue : (target.getAttribute?.(key) ?? null);
        if (current === original) entries.delete(key);
        else entries.set(key, { original, target: current });
      }
      if (!entries.size) translated.delete(target);
    }
  }
  let captureObserver = null;
  function guardTranslation(callback) {
    if (paused || isNativeLocalized()) {
      syncNativeState();
      return undefined;
    }
    if (typeof NativeMutationObserver !== 'function' || !document.body) return callback();
    if (!captureObserver) {
      captureObserver = new NativeMutationObserver(() => {});
      captureObserver.observe(document.body, {
        subtree: true, characterData: true, characterDataOldValue: true,
        attributes: true, attributeOldValue: true, attributeFilter: ['title', 'placeholder', 'aria-label', 'data-tooltip'],
      });
    }
    try {
      return callback();
    } finally {
      recordMutation(captureObserver.takeRecords?.());
      captureObserver.disconnect();
    }
  }
  function createScheduler() {
    return (callback, delay, ...args) => {
      const nativeSetTimeout = typeof globalThis.setTimeout === 'function' ? globalThis.setTimeout : undefined;
      if (!nativeSetTimeout) return undefined;
      const run = () => guardTranslation(() => callback(...args));
      return nativeSetTimeout(() => {
        if (paused || isNativeLocalized()) {
          syncNativeState();
          if (paused) {
            deferredTimers.add(run);
            return;
          }
        }
        run();
      }, delay);
    };
  }
  function restoreTranslatedDOM() {
    const restore = target => {
      const entries = translated.get(target);
      if (!entries) return;
      for (const [key, entry] of entries) {
        if (key === null) {
          if (target.nodeValue === entry.target) target.nodeValue = entry.original;
        } else if (target.getAttribute?.(key) === entry.target) {
          if (entry.original == null) target.removeAttribute?.(key);
          else target.setAttribute?.(key, entry.original);
        }
      }
    };
    const root = document.body;
    if (root) {
      restore(root);
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode?.())) restore(node);
    }
    translated = new WeakMap();
  }
  function ScopedMutationObserver(callback) {
    const inner = typeof NativeMutationObserver === 'function'
      ? new NativeMutationObserver(records => {
          if (paused || isNativeLocalized()) {
            syncNativeState();
            return;
          }
          return guardTranslation(() => callback(records));
        })
      : null;
    const entry = { observer: this, target: null, options: null, pause: () => inner?.disconnect() };
    trackedObservers.push(entry);
    this.observe = (target, options) => {
      entry.target = target;
      entry.options = options;
      if (!paused && !isNativeLocalized()) inner?.observe(target, options);
    };
    this.disconnect = () => {
      entry.target = null;
      entry.options = null;
      inner?.disconnect();
    };
    this.takeRecords = () => inner?.takeRecords?.() || [];
  }
  function runTranslator(MutationObserver, setTimeout, clearTimeout) {
${runtimeScriptSource}
  }
  function syncNativeState() {
    if (isNativeLocalized()) {
      if (!paused) {
        paused = true;
        captureObserver?.disconnect();
        for (const entry of trackedObservers) entry.pause();
        if (loaded) restoreTranslatedDOM();
      }
      return;
    }
    const resuming = paused;
    paused = false;
    if (!loaded) {
      loaded = true;
      guardTranslation(() => runTranslator(
        typeof NativeMutationObserver === 'function' ? ScopedMutationObserver : NativeMutationObserver,
        createScheduler(),
        globalThis.clearTimeout?.bind(globalThis),
      ));
      return;
    }
    if (!resuming) return;
    for (const entry of trackedObservers) {
      if (entry.target && entry.target.isConnected !== false) entry.observer.observe(entry.target, entry.options);
    }
    if (typeof window.__AGY_ZH_RUNTIME__?.translate === 'function') {
      guardTranslation(() => window.__AGY_ZH_RUNTIME__.translate());
    }
    const callbacks = [...deferredTimers];
    deferredTimers.clear();
    for (const callback of callbacks) callback();
  }
  if (typeof NativeMutationObserver === 'function' && document.documentElement) {
    new NativeMutationObserver(syncNativeState).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
  }
  syncNativeState();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', loadChinese, { once: true });
else loadChinese();
})();
`;
}

export async function bundleChinese({ project, rendererFile, outputFile, catalogFile }) {
  const load = file => import(pathToFileURL(path.join(project, file)).href);
  const { checkUiCompatibility } = await load('src/ui-compatibility.mjs');
  const { createRuntimeScript } = await load('src/runtime-script.mjs');
  const { isAppPath } = await load('src/app-page.mjs');

  // The localization project's content-protection rules decide whether this renderer is safe to translate.
  const catalog = catalogFile ? JSON.parse(await readFile(catalogFile, 'utf8')) : null;
  const result = checkUiCompatibility(await readFile(rendererFile, 'utf8'), catalog);
  if (!result.compatible) {
    throw new Error(`Renderer is not compatible with the Chinese UI: ${result.missing.join(', ')}`);
  }

  // Same scope as the localization project's CDP injection: only the app's own top-level pages.
  // The page origin's port is chosen at runtime, so the scope checks the loopback host instead.
  const script = buildChineseScript({
    isAppPathSource: isAppPath.toString(),
    runtimeScriptSource: await createRuntimeScript(),
  });
  await writeFile(outputFile, script, 'utf8');
}

function sameScriptPath(a, b) {
  const canonical = target => {
    let resolved;
    try { resolved = realpathSync(target); } catch { resolved = path.resolve(target); }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return canonical(a) === canonical(b);
}

const invokedDirectly = Boolean(process.argv[1]) && sameScriptPath(process.argv[1], fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const [project, rendererFile, outputFile, catalogFile] = process.argv.slice(2);
  if (!project || !rendererFile || !outputFile) {
    throw new Error('Usage: zh_bundle.mjs <zh-project> <renderer-main.js> <output.js> [renderer-en.json]');
  }
  await bundleChinese({ project, rendererFile, outputFile, catalogFile });
}
