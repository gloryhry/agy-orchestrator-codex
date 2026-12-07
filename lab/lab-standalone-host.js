'use strict';

// Standalone in-app sidebar entry and management page for non-Powertools desktop builds
// (original English UI and antigravity-zh Chinese UI). Reuses __agyLabUi modules directly
// without depending on Powertools or minified renderer symbols.
(() => {
  if (typeof window === 'undefined' || window !== window.top) return;
  if (globalThis.__agyLabManaged || globalThis.__agyLabStandaloneInstalled) return;
  const ui = globalThis.__agyLabUi;
  const api = ui?.createLabApi?.();
  if (!ui || !api) return;
  globalThis.__agyLabStandaloneInstalled = true;

  const { el, svgIcon, btn, makeText } = ui;
  const LAB_ICON = [
    'M9 3h6', 'M10 3v6.5L5.2 18.2A2 2 0 0 0 7 21h10a2 2 0 0 0 1.8-2.8L14 9.5V3',
    'M8.5 14h7',
  ];
  const CLOSE_ICON = ['M18 6L6 18', 'M6 6l12 12'];

  let open = false;
  let activeTab = 'accounts';
  let pendingSiwcFetch = false;
  let pageEl = null;
  let activeMount = null;
  let layoutObserver = null;
  let navButton = null;
  let navWrap = null;
  let trackedPath = location.pathname;

  function currentLang() {
    const nav = String(navigator.language || '').trim();
    if (/^zh\b/i.test(nav)) return nav;
    const htmlLang = String(document.documentElement?.lang || '').trim();
    if (/^zh\b/i.test(htmlLang)) return htmlLang;
    return nav || htmlLang || 'zh-CN';
  }

  function isHorizontalRow(node) {
    const style = globalThis.getComputedStyle?.(node);
    if (style) return /^(inline-)?flex$/.test(style.display) && /^row(-reverse)?$/.test(style.flexDirection);
    return false;
  }

  function resolveSidebarTarget() {
    const selector = '[data-testid="sidebar-navigation-items"]';
    const customLink = document.querySelector('a[href="/customizations"]');
    const navContainer = customLink?.closest?.(selector) || document.querySelector(selector);
    for (let anchor = customLink; anchor?.parentElement && navContainer; anchor = anchor.parentElement) {
      if (anchor.parentElement === navContainer) {
        return { parent: navContainer, before: anchor.nextSibling || null };
      }
    }
    if (customLink?.parentElement) {
      let anchor = customLink;
      let row = anchor.parentElement;
      while (row?.parentElement && row.parentElement !== document.body &&
        row.parentElement !== document.documentElement && isHorizontalRow(row)) {
        anchor = row;
        row = anchor.parentElement;
      }
      return { parent: anchor.parentElement, before: anchor.nextSibling || null };
    }
    return navContainer ? { parent: navContainer, before: null } : null;
  }

  function findLayoutBounds() {
    const navContainer = document.querySelector('[data-testid="sidebar-navigation-items"]')
      || document.querySelector('a[href="/customizations"]')?.parentElement;
    if (navContainer) {
      let node = navContainer;
      while (node?.parentElement && node.parentElement !== document.body && node.parentElement !== document.documentElement) {
        const parent = node.parentElement;
        const style = globalThis.getComputedStyle?.(parent);
        if (style && /^(inline-)?flex$/.test(style.display) && /^row$/.test(style.flexDirection)) {
          const nodeRect = node.getBoundingClientRect();
          if (nodeRect.width > 0 && nodeRect.width < window.innerWidth * 0.55) {
            for (const sib of parent.children) {
              if (sib === node) continue;
              const r = sib.getBoundingClientRect();
              if (r.width >= 200 && r.height >= 200 && r.left >= nodeRect.right - 8) {
                return { pane: sib, rect: r };
              }
            }
          }
        }
        node = parent;
      }
      const fallbackSidebar = navContainer.getBoundingClientRect();
      if (fallbackSidebar.width > 0 && fallbackSidebar.right < window.innerWidth * 0.55) {
        const top = fallbackSidebar.top > 0 && fallbackSidebar.top < 80 ? Math.round(fallbackSidebar.top) : 0;
        const left = Math.round(fallbackSidebar.right);
        return {
          pane: null,
          rect: { top, left, width: Math.max(320, window.innerWidth - left), height: Math.max(240, window.innerHeight - top) },
        };
      }
    }
    return { pane: null, rect: { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight } };
  }

  function applyPageBounds() {
    if (!pageEl) return;
    const { rect } = findLayoutBounds();
    pageEl.style.top = `${Math.max(0, Math.round(rect.top))}px`;
    pageEl.style.left = `${Math.max(0, Math.round(rect.left))}px`;
    pageEl.style.width = `${Math.max(320, Math.round(rect.width))}px`;
    pageEl.style.height = `${Math.max(240, Math.round(rect.height))}px`;
  }

  function syncNavHighlight() {
    if (!navButton) return;
    navButton.setAttribute('aria-current', open ? 'page' : 'false');
    navButton.className = `flex w-full items-center justify-start h-8 min-w-0 gap-1.5 px-2 py-1 rounded-lg text-secondary-foreground hover:bg-sidebar-muted transition-colors duration-150 ${open ? 'bg-sidebar-muted text-foreground font-medium' : ''}`;
  }

  function ensureSidebarTrigger() {
    const target = resolveSidebarTarget();
    if (!target) return;
    if (!navWrap) {
      navButton = el('button', {
        type: 'button',
        dataset: { testid: 'agy-lab-nav-trigger' },
        style: { border: '0', background: 'transparent', cursor: 'pointer', font: 'inherit', textAlign: 'left' },
        onClick: () => {
          if (open) closePage();
          else openPage(activeTab);
        },
      }, svgIcon(LAB_ICON, 16), el('span', { className: 'truncate' }, 'AGY Lab'));
      navWrap = el('span', { className: 'block w-full', dataset: { agyLabRoot: 'sidebar-nav' } }, navButton);
      syncNavHighlight();
    }
    // Once placed after Customizations, the anchor's next sibling is the trigger itself.
    const { parent, before } = target;
    if (before === navWrap || (navWrap.parentElement === parent && navWrap.nextSibling === before)) return;
    parent.insertBefore(navWrap, before);
  }

  function unmountActiveTab() {
    try { activeMount?.destroy?.(); } catch { /* ignore */ }
    activeMount = null;
  }

  function normalizeTab(tab) {
    if (tab === 'models') return 'models';
    if (tab === 'env' || tab === 'settings') return 'env';
    return 'accounts';
  }

  function renderPage() {
    if (!open || !pageEl) return;
    const lang = currentLang();
    const txt = makeText(lang);
    const tabs = [
      ['accounts', txt('账号', 'Accounts')],
      ['models', txt('模型', 'Models')],
      ['env', txt('环境与工具', 'Environment & Tools')],
    ];
    const bodyEl = el('div', { className: 'agy-lab-body' });
    const contentEl = el('div', { className: 'agy-lab-content' }, bodyEl);
    contentEl.addEventListener('scroll', () => {
      pageEl?.setAttribute('data-scrolled', contentEl.scrollTop > 4 ? 'true' : 'false');
    }, { passive: true });

    const tabBar = el('nav', { className: 'agy-lab-tabs', role: 'tablist', dataset: { testid: 'agy-lab-page-tabs' } },
      ...tabs.map(([id, label]) => el('button', {
        type: 'button',
        className: 'agy-lab-tab',
        role: 'tab',
        'aria-selected': String(activeTab === id),
        dataset: { testid: `agy-lab-tab-${id}` },
        onClick: () => {
          if (activeTab === id) return;
          activeTab = id;
          renderPage();
        },
      }, label)));

    const closeBtn = btn(svgIcon(CLOSE_ICON, 15), () => closePage(), 'ghost icon', {
      title: txt('返回', 'Back'),
      'aria-label': txt('返回', 'Back'),
      dataset: { testid: 'agy-lab-page-close' },
    });

    const header = el('div', { className: 'agy-lab-header-wrap' },
      el('header', { className: 'agy-lab-header' },
        el('h1', { className: 'agy-lab-brand' },
          el('span', { className: 'agy-lab-brand-icon' }, svgIcon(LAB_ICON, 16)),
          'AGY Lab'),
        el('div', { className: 'agy-lab-toolbar' }, tabBar, closeBtn)));

    unmountActiveTab();
    pageEl.setAttribute('data-scrolled', 'false');
    pageEl.replaceChildren(header, contentEl);

    if (activeTab === 'accounts') {
      activeMount = ui.mountAccountsPanel(bodyEl, {
        api,
        lang,
        onFetchModels: () => {
          pendingSiwcFetch = true;
          activeTab = 'models';
          renderPage();
        },
      });
    } else if (activeTab === 'models') {
      const autoFetchSiwc = pendingSiwcFetch;
      pendingSiwcFetch = false;
      activeMount = ui.mountModelsPanel(bodyEl, { api, lang, autoFetchSiwc });
    } else {
      activeMount = ui.mountEnvPanel(bodyEl, { api, lang, showTools: true });
    }
  }

  function openPage(tab = 'accounts') {
    activeTab = normalizeTab(tab);
    trackedPath = location.pathname;
    if (!pageEl) {
      pageEl = el('div', {
        className: 'agy-lab-page',
        role: 'region',
        'aria-label': 'AGY Lab',
        dataset: { testid: 'agy-lab-standalone-page' },
      });
      document.body.appendChild(pageEl);
    }
    open = true;
    applyPageBounds();
    if (typeof ResizeObserver === 'function' && !layoutObserver) {
      layoutObserver = new ResizeObserver(() => applyPageBounds());
      const { pane } = findLayoutBounds();
      if (pane) layoutObserver.observe(pane);
      layoutObserver.observe(document.documentElement);
    }
    syncNavHighlight();
    renderPage();
  }

  function closePage() {
    if (!open) return;
    open = false;
    unmountActiveTab();
    layoutObserver?.disconnect?.();
    layoutObserver = null;
    pageEl?.remove();
    pageEl = null;
    syncNavHighlight();
  }

  document.addEventListener('click', event => {
    if (!open) return;
    const target = event.target;
    if (!target || pageEl?.contains(target) || navWrap?.contains(target)) return;
    // Any click on sidebar links / conversations outside the Lab page dismisses it cleanly.
    if (target.closest?.('a[href], button, [role="button"], [data-testid="sidebar-navigation-items"]')) {
      closePage();
    }
  }, true);

  document.addEventListener('keydown', event => {
    if (!open || event.key !== 'Escape') return;
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    closePage();
  });

  window.addEventListener('resize', () => { if (open) applyPageBounds(); });
  window.addEventListener('popstate', () => { if (open && location.pathname !== trackedPath) closePage(); });

  const observer = new MutationObserver(() => {
    ensureSidebarTrigger();
    if (open && location.pathname !== trackedPath) closePage();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  ensureSidebarTrigger();

  api.onOpenPanel?.(payload => {
    openPage(payload?.tab || 'accounts');
  });

  globalThis.__agyLabStandalone = { openPage, closePage, isOpen: () => open };
})();
