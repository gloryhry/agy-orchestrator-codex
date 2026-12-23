'use strict';

// Appends the active ChatGPT subscription's live quota (when connected via wham-oauth,
// local Codex bridge, or SIWC headers) into Antigravity's native Context Window / Usage
// popover ([data-testid="model-quota-panel"]), matching its exact native row & ring style.
(() => {
  if (typeof window === 'undefined' || window !== window.top) return;
  if (globalThis.__agyLabPopoverInstalled) return;
  const ui = globalThis.__agyLabUi;
  const api = ui?.createLabApi?.();
  if (!ui || !api || typeof api.siwcQuota !== 'function') return;
  globalThis.__agyLabPopoverInstalled = true;

  const { el } = ui;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const RING_RADIUS = 13;
  const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
  const MARKER_ATTR = 'data-agy-lab-quota-popover';
  const SCROLL_LIST_CLASS_RE = /(?:^|\s)(?:overflow-y-(?:auto|scroll)|custom-scrollbar)(?:\s|$)/;

  const quotaState = ui.createQuotaSnapshotState(() => { if (open) getPanels().forEach(renderIntoPanel); });
  let open = false;
  let revision = 0;
  let fetching = false;
  let retryAfterFetch = false;

  function collectNativeText(node, skip) {
    if (!node || node === skip) return '';
    if (node.childNodes && node.childNodes.length > 0) {
      let text = '';
      for (const child of node.childNodes) {
        if (child === skip) continue;
        text += child.nodeType === 3 ? (child.nodeValue || '') : ` ${collectNativeText(child, skip)}`;
      }
      return text;
    }
    if (node.children && node.children.length > 0) {
      let text = typeof node._text === 'string' ? node._text : '';
      for (const child of node.children) {
        if (child !== skip) text += ` ${collectNativeText(child, skip)}`;
      }
      return text;
    }
    return node.textContent || '';
  }

  function detectChinese(panel, existing) {
    const nativeLocale = String(
      globalThis.__agyLabNativeI18n?.getLocaleSnapshot?.()?.locale
      || globalThis.chrome?.i18n?.getUILanguage?.()
      || ''
    ).trim();
    if (nativeLocale) return /^zh\b/i.test(nativeLocale);
    const activeLang = typeof globalThis.__agyLocalization?.language === 'string'
      ? globalThis.__agyLocalization.language : '';
    if (activeLang) return /^zh\b/i.test(activeLang);
    const sample = collectNativeText(panel, existing);
    if (/[\u4e00-\u9fff]/.test(sample)) return true;
    if (/Weekly limit|5-hour limit/i.test(sample)) return false;
    if (globalThis.__agyLocalePack && typeof globalThis.__agyLocalePack === 'object') {
      const lang = String(globalThis.__agyLocalePack.language || globalThis.__agyLocalePack.lang || '');
      if (lang) return /^zh\b/i.test(lang);
    }
    return /^zh\b/i.test(String(document.documentElement?.lang || navigator.language || ''));
  }

  function formatResetLine(resetsAtSec, isZh) {
    if (!Number.isFinite(resetsAtSec) || resetsAtSec <= 0) return '';
    const diffMs = resetsAtSec * 1000 - Date.now();
    if (diffMs <= 0) return '';
    const totalMin = Math.max(1, Math.ceil(diffMs / 60_000));
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    if (isZh) {
      if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时后重置` : `${days} 天后重置`;
      if (hours > 0) return mins > 0 ? `${hours} 小时 ${mins} 分钟后重置` : `${hours} 小时后重置`;
      return `${mins} 分钟后重置`;
    }
    if (days > 0) return hours > 0 ? `Resets in ${days}d ${hours}h` : `Resets in ${days}d`;
    if (hours > 0) return mins > 0 ? `Resets in ${hours}h ${mins}m` : `Resets in ${hours}h`;
    return `Resets in ${mins}m`;
  }

  function buildQuotaRing(remainingFraction) {
    const clamped = Math.max(0, Math.min(1, Number(remainingFraction) || 0));
    const strokeClass = clamped < 0.1
      ? 'stroke-red-500 dark:stroke-red-600'
      : clamped < 0.25
        ? 'stroke-yellow-500 dark:stroke-yellow-600'
        : 'stroke-green-500 dark:stroke-green-600';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('viewBox', '0 0 32 32');
    svg.setAttribute('shape-rendering', 'geometricPrecision');
    svg.setAttribute('class', 'w-full h-full transform -rotate-90');

    const track = document.createElementNS(SVG_NS, 'circle');
    track.setAttribute('cx', '16');
    track.setAttribute('cy', '16');
    track.setAttribute('r', String(RING_RADIUS));
    track.setAttribute('fill', 'transparent');
    track.setAttribute('stroke', 'currentColor');
    track.setAttribute('stroke-opacity', '0.4');
    track.setAttribute('class', 'text-muted-foreground');
    track.setAttribute('stroke-width', '3');

    const progress = document.createElementNS(SVG_NS, 'circle');
    progress.setAttribute('data-testid', 'agy-lab-quota-progress-circle');
    progress.setAttribute('cx', '16');
    progress.setAttribute('cy', '16');
    progress.setAttribute('r', String(RING_RADIUS));
    progress.setAttribute('fill', 'transparent');
    progress.setAttribute('class', strokeClass);
    progress.setAttribute('stroke-width', '4');
    progress.setAttribute('stroke-dasharray', String(RING_CIRCUMFERENCE));
    progress.setAttribute('stroke-dashoffset', String(RING_CIRCUMFERENCE - clamped * RING_CIRCUMFERENCE));
    progress.setAttribute('stroke-linecap', 'butt');

    svg.append(track, progress);
    return el('div', {
      className: 'relative rounded-full bg-muted/20 dark:bg-muted/10 flex items-center justify-center flex-shrink-0 w-4 h-4 shrink-0',
    }, svg);
  }

  function buildBucketRow(title, win, resetText) {
    const frac = Math.max(0, Math.min(1, Number(win.remainingFraction)));
    const pct = Math.round(frac * 100);
    const low = pct <= 20;
    return el('div', { className: 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 rounded-md text-sm' },
      el('span', { className: 'truncate text-muted-foreground' }, title),
      el('span', { className: 'flex items-center justify-end gap-1.5' },
        el('span', { className: low ? 'font-medium text-warning' : 'text-muted-foreground' }, `${pct}% left`),
        buildQuotaRing(frac)),
      resetText && el('span', { className: 'col-span-2 truncate text-muted-foreground' }, resetText));
  }

  function activeLiveChatgpt() {
    const active = quotaState.read()?.accounts.find(a => a.active && a.status === 'connected' && a.sharing);
    return active?.fiveHour || active?.weekly ? active : null;
  }

  function findQuotaListContainer(panel, existing) {
    const candidates = [];
    for (const child of panel.children) {
      if (child === existing) continue;
      const testId = child.getAttribute?.('data-testid');
      if (testId === 'model-quota-plan-footer' || testId === 'model-quota-refreshing') continue;
      const cls = typeof child.className === 'string' ? child.className : '';
      if (SCROLL_LIST_CLASS_RE.test(cls)) return child;
      candidates.push(child);
    }
    if (typeof window.getComputedStyle === 'function') {
      for (const child of candidates) {
        const overflowY = window.getComputedStyle(child)?.overflowY;
        if (overflowY === 'auto' || overflowY === 'scroll') return child;
      }
    }
    return null;
  }

  function placeHost(host, targetParent, beforeNode) {
    if (beforeNode && beforeNode.parentElement === targetParent) {
      if (host.parentElement !== targetParent || host.nextSibling !== beforeNode) {
        targetParent.insertBefore(host, beforeNode);
      }
      return;
    }
    if (host.parentElement !== targetParent || targetParent.lastElementChild !== host) {
      targetParent.appendChild(host);
    }
  }

  function renderIntoPanel(panel) {
    const existing = panel.querySelector(`[${MARKER_ATTR}]`);
    const acct = activeLiveChatgpt();
    if (!acct) {
      existing?.remove();
      return;
    }
    const listContainer = findQuotaListContainer(panel, existing);
    const targetParent = listContainer || panel;
    const footer = listContainer ? null : panel.querySelector('[data-testid="model-quota-plan-footer"]');
    const beforeNode = footer?.previousElementSibling || footer || null;
    const desiredClass = listContainer ? 'flex flex-col gap-px' : 'flex flex-col gap-px mt-1';

    const isZh = detectChinese(panel, existing);
    const weeklyReset = Number.isFinite(acct.weekly?.remainingFraction) ? formatResetLine(acct.weekly.resetsAt, isZh) : '';
    const fiveReset = Number.isFinite(acct.fiveHour?.remainingFraction) ? formatResetLine(acct.fiveHour.resetsAt, isZh) : '';
    const sig = JSON.stringify([
      isZh,
      acct.email || '',
      acct.planLabel || '',
      acct.weekly?.remainingFraction ?? null,
      weeklyReset,
      acct.fiveHour?.remainingFraction ?? null,
      fiveReset,
    ]);
    if (existing && existing.dataset.sig === sig) {
      if (existing.className !== desiredClass) existing.className = desiredClass;
      placeHost(existing, targetParent, beforeNode);
      return;
    }

    const rows = [];
    if (Number.isFinite(acct.weekly?.remainingFraction)) {
      rows.push(buildBucketRow(isZh ? '周限额' : 'Weekly limit', acct.weekly, weeklyReset));
    }
    if (Number.isFinite(acct.fiveHour?.remainingFraction)) {
      rows.push(buildBucketRow(isZh ? '5 小时限额' : '5-hour limit', acct.fiveHour, fiveReset));
    }
    const heading = isZh ? 'ChatGPT 订阅' : 'ChatGPT Subscription';
    const host = existing || el('div', { className: desiredClass, role: 'group' });
    host.className = desiredClass;
    host.setAttribute('role', 'group');
    host.setAttribute(MARKER_ATTR, 'true');
    host.dataset.testid = 'agy-lab-popover-chatgpt-quota';
    host.dataset.sig = sig;
    host.replaceChildren(
      el('div', {
        className: 'text-sm px-2 pt-1 pb-0 text-foreground font-medium select-none',
        title: [acct.email, acct.planLabel].filter(Boolean).join(' · ') || undefined,
      }, heading),
      ...rows,
    );
    placeHost(host, targetParent, beforeNode);
  }

  const getPanels = () => document.querySelectorAll('[data-testid="model-quota-panel"]');

  async function refreshSnapshot() {
    if (!open) return;
    const requested = ++revision;
    if (fetching) {
      retryAfterFetch = true;
      return;
    }
    fetching = true;
    retryAfterFetch = false;
    try {
      const snapshot = await api.siwcQuota(false);
      if ((requested === revision || Number.isFinite(snapshot?.revision)) && quotaState.accept(snapshot) && open) {
        getPanels().forEach(renderIntoPanel);
      }
    } catch { /* Keep any unexpired quota when the refresh fails. */
    } finally {
      fetching = false;
      // Account switches or queued reopens can invalidate a quota lookup while it is still in flight.
      if (open && retryAfterFetch) {
        retryAfterFetch = false;
        void refreshSnapshot();
      }
    }
  }

  function checkDom() {
    const panels = getPanels();
    const wasOpen = open;
    open = panels.length > 0;
    if (!open) return;
    panels.forEach(renderIntoPanel);
    if (!wasOpen && !fetching) void refreshSnapshot();
  }

  const observer = new MutationObserver(checkDom);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  api.onSiwcQuotaChange?.(snapshot => {
    if (Array.isArray(snapshot?.accounts)) {
      if (quotaState.accept(snapshot)) {
        revision++;
        retryAfterFetch = false;
        if (open) getPanels().forEach(renderIntoPanel);
      }
      return;
    }
    revision++;
    quotaState.clear();
    if (open) void refreshSnapshot();
  });
  globalThis.__agyLabNativeI18n?.subscribe?.(() => {
    if (open) getPanels().forEach(renderIntoPanel);
  });
  checkDom();
})();
