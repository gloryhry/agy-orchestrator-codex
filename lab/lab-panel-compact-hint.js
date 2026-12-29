'use strict';

// Renders a quiet, dismissible /compact hint above the active conversation's composer
// when the conversation context is large and the matching account/model quota is low.
(() => {
  if (typeof window === 'undefined' || window !== window.top) return;
  if (globalThis.__agyLabCompactHintInstalled) return;
  const ui = globalThis.__agyLabUi;
  const api = ui?.createLabApi?.();
  if (!ui || !api || typeof api.compactAdvisory !== 'function') return;
  globalThis.__agyLabCompactHintInstalled = true;

  const { el, formatCompact } = ui;
  const PANES_SELECTOR = '[data-testid="conversation-view"][data-cascade-id], [data-testid="side-question-tab-conversation"][data-cascade-id]';
  const MARKER_ATTR = 'data-agy-lab-compact-hint';

  let snapshot = null;
  let dismissedOptimistically = new Set();

  function detectChinese() {
    const nativeLocale = String(
      globalThis.__agyLabNativeI18n?.getLocaleSnapshot?.()?.locale
      || globalThis.chrome?.i18n?.getUILanguage?.()
      || ''
    ).trim();
    if (nativeLocale) return /^zh\b/i.test(nativeLocale);
    const activeLang = typeof globalThis.__agyLocalization?.language === 'string'
      ? globalThis.__agyLocalization.language : '';
    if (activeLang) return /^zh\b/i.test(activeLang);
    if (globalThis.__agyLocalePack && typeof globalThis.__agyLocalePack === 'object') {
      const lang = String(globalThis.__agyLocalePack.language || globalThis.__agyLocalePack.lang || '');
      if (lang) return /^zh\b/i.test(lang);
    }
    return /^zh\b/i.test(String(document.documentElement?.lang || navigator?.language || ''));
  }

  function findComposerAnchor(pane) {
    const input = pane.querySelector('[data-testid="agent-input-box"]')
      || pane.querySelector('[aria-label="Message input"], [data-agy-original-aria-label="Message input"]');
    if (!input) return null;
    if (typeof window.getComputedStyle !== 'function') return input;
    for (let current = input; current && current !== pane; current = current.parentElement) {
      const style = window.getComputedStyle(current);
      if (!style) continue;
      const radius = parseFloat(style.borderRadius || style.borderTopLeftRadius || '') || 0;
      const border = parseFloat(style.borderTopWidth || style.borderWidth || '') || 0;
      if (radius > 0 || border > 0) return current;
    }
    return input;
  }

  function messageParts(item, isZh) {
    const ctx = formatCompact(item.promptTokens);
    const pct = Number.isFinite(item.remainingPercent)
      ? item.remainingPercent
      : Math.round((Number(item.remainingFraction) || 0) * 100);
    if (isZh) {
      if (item.limitReached) {
        return {
          head: `额度已接近上限 · 上下文 ${ctx}，建议及时 `,
          tail: ' 以减少切号后产生大量的额外消耗',
        };
      }
      const label = item.window === '5h' ? '5h 额度'
        : item.window === 'weekly' ? '周额度'
          : item.window === 'model' ? '当前模型额度' : '额度';
      return {
        head: `${label}剩余 ${pct}% · 上下文 ${ctx}，建议及时 `,
        tail: ' 以减少切号后产生大量的额外消耗',
      };
    }
    if (item.limitReached) {
      return {
        head: `Quota limit reached · context ${ctx}. Run `,
        tail: ' now to avoid heavy cold-cache cost after switching accounts.',
      };
    }
    const label = item.window === '5h' ? '5-hour'
      : item.window === 'weekly' ? 'Weekly'
        : item.window === 'model' ? 'Model' : 'Quota';
    return {
      head: `${label} quota at ${pct}% · context ${ctx}. Run `,
      tail: ' now to avoid heavy cold-cache cost after switching accounts.',
    };
  }

  function buildCloseIcon() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M4 4l8 8M12 4l-8 8');
    svg.append(path);
    return svg;
  }

  function placeHost(host, parent, anchor) {
    if (anchor && anchor.parentElement === parent) {
      if (host.parentElement !== parent || host.nextSibling !== anchor) {
        parent.insertBefore(host, anchor);
      }
      return;
    }
    if (host.parentElement !== parent || parent.lastElementChild !== host) {
      parent.appendChild(host);
    }
  }

  function renderPane(pane) {
    const cascadeId = pane.getAttribute('data-cascade-id');
    const existing = pane.querySelector(`[${MARKER_ATTR}]`);
    const item = cascadeId && !dismissedOptimistically.has(cascadeId)
      ? snapshot?.conversations?.[cascadeId] : null;
    if (!item || item.dismissed) {
      existing?.remove();
      return;
    }
    const anchor = findComposerAnchor(pane);
    if (!anchor) {
      existing?.remove();
      return;
    }
    const isZh = detectChinese();
    const critical = Boolean(item.limitReached)
      || (Number.isFinite(item.remainingPercent) && item.remainingPercent <= 10);
    const tone = critical ? 'critical' : 'warning';
    const sig = JSON.stringify([
      isZh, tone, item.window || '', item.remainingPercent ?? null,
      item.limitReached === true, item.promptTokens ?? 0, item.updatedAt ?? 0,
    ]);
    const parent = anchor.parentElement || pane;
    if (existing && existing.dataset.sig === sig) {
      placeHost(existing, parent, anchor);
      return;
    }
    const host = existing || el('div', { className: 'agy-lab-compact-hint' });
    host.className = 'agy-lab-compact-hint';
    host.setAttribute('role', 'status');
    host.setAttribute(MARKER_ATTR, 'true');
    host.dataset.testid = 'agy-lab-compact-hint';
    host.dataset.tone = tone;
    host.dataset.sig = sig;
    host.dataset.conversationId = cascadeId;

    const { head, tail } = messageParts(item, isZh);
    const closeLabel = isZh ? '忽略提示' : 'Dismiss';
    const closeBtn = el('button', {
      type: 'button',
      className: 'agy-lab-compact-hint-close',
      'aria-label': closeLabel,
      title: closeLabel,
      onClick: event => {
        event?.stopPropagation?.();
        host.remove();
        dismissedOptimistically.add(cascadeId);
        try {
          const pending = api.dismissCompactAdvisory?.(cascadeId);
          if (pending && typeof pending.catch === 'function') pending.catch(() => {});
        } catch { /* Best-effort dismissal. */ }
      },
    }, buildCloseIcon());

    host.replaceChildren(
      el('span', { className: 'agy-lab-compact-hint-dot', 'aria-hidden': 'true' }),
      el('span', { className: 'agy-lab-compact-hint-text' },
        document.createTextNode(head),
        el('code', null, '/compact'),
        document.createTextNode(tail)),
      closeBtn,
    );
    placeHost(host, parent, anchor);
  }

  function syncAll() {
    const panes = document.querySelectorAll(PANES_SELECTOR);
    for (const pane of panes) renderPane(pane);
  }

  function acceptSnapshot(next) {
    snapshot = next && typeof next === 'object' ? next : null;
    if (!snapshot?.conversations) {
      dismissedOptimistically = new Set();
    } else {
      for (const id of [...dismissedOptimistically]) {
        const item = snapshot.conversations[id];
        if (!item || item.dismissed) dismissedOptimistically.delete(id);
      }
    }
    syncAll();
  }

  const observer = new MutationObserver(syncAll);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  api.onCompactAdvisoryChange?.(acceptSnapshot);
  globalThis.__agyLabNativeI18n?.subscribe?.(syncAll);
  void Promise.resolve(api.compactAdvisory()).then(acceptSnapshot).catch(() => {});
  syncAll();
})();
