'use strict';

// Shared ChatGPT subscription accounts, quota cards, and combined accounts panel UI module.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, svgIcon, btn, cleanError, formatCompact, formatResetDate, makeText } = ui;

  const BRIDGE_NOTES = {
    not_found: ['未检测到本机 Codex', 'Local Codex not found'],
    unauthenticated: ['本机 Codex 未登录', 'Local Codex not signed in'],
    no_limits: ['本机 Codex 暂无额度数据', 'No quota data from local Codex'],
    store_blocked: ['微软商店版 Codex 受限', 'Microsoft Store Codex restricted'],
    proxy_conflict: ['分流代理不支持自动读取', 'Split proxy prevents reading Codex'],
    error: ['读取本机 Codex 失败', 'Failed to read local Codex'],
  };

  const REFRESH_ICON = ['M21 12a9 9 0 1 1-2.64-6.36', 'M21 3v6h-6'];
  const EXTERNAL_ICON = ['M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6', 'M15 3h6v6', 'M10 14L21 3'];

  function mountChatgptAccounts(container, { api = ui.createLabApi(), lang = 'zh-CN', includeModels = true, onFetchModels = null, onChanged = null } = {}) {
    if (!api) return { destroy() {}, refresh() {} };
    const txt = makeText(lang);
    let destroyed = false;
    let busy = false;
    let signingIn = false;
    let refreshingQuota = false;
    let accounts = [];
    let accountRevision = 0;
    let activeIdentity;
    const quotaState = ui.createQuotaSnapshotState(render);
    const acceptQuota = snapshot => !destroyed && quotaState.accept(snapshot);

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack', dataset: { testid: 'agy-lab-chatgpt-quota-section' } });
    const refreshBtn = btn(svgIcon(REFRESH_ICON, 14), () => void refreshQuota(true), 'ghost icon', {
      title: txt('刷新 ChatGPT 额度', 'Refresh ChatGPT quota'),
      'aria-label': txt('刷新 ChatGPT 额度', 'Refresh ChatGPT quota'),
      hidden: true,
    });
    const usageBtn = btn([el('span', null, txt('官网用量', 'Usage')), svgIcon(EXTERNAL_ICON, 12)], () => { void api.siwcOpenUsage?.(); }, 'ghost', {
      dataset: { testid: 'agy-lab-chatgpt-open-usage' },
      hidden: true,
    });
    const modelsBtn = btn(txt('获取订阅模型', 'Fetch models'), () => {
      if (onFetchModels) onFetchModels();
      else void siwcModels?.fetchSiwcModels({ scrollIntoView: true });
    }, '', { hidden: true });
    const cancelBtn = btn(txt('取消登录', 'Cancel'), () => { void api.siwcCancelSignIn().catch(e => { statusEl.textContent = cleanError(e); }); }, 'ghost', { hidden: true });
    const addBtn = btn('Sign in with ChatGPT', () => void runSignIn(() => api.siwcAdd()), 'primary');

    const sectionHead = el('div', { className: 'agy-lab-section-head' },
      el('h2', { className: 'agy-lab-section-title' }, txt('ChatGPT 订阅', 'ChatGPT Subscription')),
      el('div', { className: 'agy-lab-toolbar' }, refreshBtn, usageBtn, modelsBtn, cancelBtn, addBtn));
    const cardsHost = el('div', { className: 'agy-lab-stack' });
    const bridgeBox = el('input', { type: 'checkbox' });
    const bridgeNote = el('span', { className: 'agy-lab-muted' });
    const bridgeBar = el('div', { className: 'agy-lab-row agy-lab-row-between agy-lab-card', style: { minHeight: '40px', padding: '8px 14px' }, hidden: true },
      el('label', { className: 'agy-lab-check' }, bridgeBox, el('span', null, txt('读取本机 Codex 剩余额度', 'Read local Codex remaining quota'))),
      bridgeNote);
    const statusEl = el('div', { className: 'agy-lab-status', role: 'status' });
    const modelsSlot = includeModels && !onFetchModels && ui.mountModelsPanel
      ? el('div', { style: { display: 'contents' } }) : null;
    root.append(sectionHead, cardsHost, bridgeBar);
    if (modelsSlot) root.append(modelsSlot);
    root.append(statusEl);
    container.replaceChildren(root);
    const activeAccount = () => accounts.find(a => a.active);
    const siwcModels = modelsSlot ? ui.mountModelsPanel(modelsSlot, {
      api, lang, scope: 'siwc', getSiwcAccountId: () => activeAccount()?.id ?? null,
    }) : null;

    function setAccounts(next) {
      accounts = next;
      accountRevision++;
      const active = activeAccount();
      const identity = JSON.stringify([active?.id ?? null, active?.sharing === true, active?.status ?? '']);
      if (activeIdentity !== undefined && identity !== activeIdentity) siwcModels?.invalidateSiwc?.();
      activeIdentity = identity;
    }

    function accountChanged() {
      void siwcModels?.refresh();
      onChanged?.();
    }

    const accountLabel = a => a.account?.email || a.account?.name || txt('ChatGPT 账号', 'ChatGPT Account');

    function syncControls() {
      const hasAccounts = accounts.length > 0;
      const sharingAccounts = accounts.filter(a => a.status === 'connected' && a.sharing);
      const hasSharing = sharingAccounts.length > 0;
      const quotaSnapshot = quotaState.read();
      const quotaById = new Map((quotaSnapshot?.accounts || []).map(a => [a.accountId, a]));
      const allOauthReady = hasSharing && sharingAccounts.every(a => quotaById.get(a.id)?.quotaAuthStatus === 'connected');
      refreshBtn.hidden = !hasSharing;
      refreshBtn.disabled = busy || refreshingQuota;
      usageBtn.hidden = !hasAccounts;
      usageBtn.disabled = busy;
      modelsBtn.hidden = !((onFetchModels || siwcModels) && activeAccount()?.sharing);
      modelsBtn.disabled = busy;
      cancelBtn.hidden = !signingIn;
      cancelBtn.disabled = false;
      addBtn.textContent = hasAccounts ? txt('添加账号', 'Add account') : 'Sign in with ChatGPT';
      addBtn.disabled = busy;
      bridgeBar.hidden = !hasAccounts || allOauthReady;
      if (quotaSnapshot) {
        bridgeBox.checked = quotaSnapshot.bridgeEnabled !== false;
        const notePair = quotaSnapshot.bridgeEnabled ? BRIDGE_NOTES[quotaSnapshot.bridgeStatus] : null;
        bridgeNote.textContent = notePair ? txt(notePair[0], notePair[1]) : '';
      }
      bridgeBox.disabled = busy || refreshingQuota;
      cardsHost.querySelectorAll('button').forEach(b => { b.disabled = busy; });
    }

    async function runBusy(message, fn) {
      if (busy || destroyed) return;
      busy = true;
      siwcModels?.setAccountLocked?.(true);
      syncControls();
      statusEl.textContent = message;
      try { await fn(); }
      catch (error) { statusEl.textContent = cleanError(error); }
      finally {
        busy = false;
        siwcModels?.setAccountLocked?.(false);
        if (!destroyed) syncControls();
      }
    }

    function runSignIn(operation) {
      return runBusy(txt('请在系统浏览器完成 ChatGPT 授权…', 'Complete ChatGPT sign-in in your browser…'), async () => {
        signingIn = true;
        syncControls();
        try {
          setAccounts(await operation());
          statusEl.textContent = txt('已完成 ChatGPT 登录。', 'ChatGPT sign-in complete.');
          render();
          await refreshQuota(false);
          accountChanged();
        } finally {
          signingIn = false;
          await refreshAccountsOnly();
        }
      });
    }

    function renderQuotaCell(label, win, localWin, isFiveHour, info) {
      const hasPct = Number.isFinite(win?.remainingFraction);
      const frac = hasPct ? win.remainingFraction : null;
      const pct = frac != null ? Math.max(0, Math.min(100, frac * 100)) : 0;
      const tone = frac != null ? (frac < 0.1 ? 'critical' : frac < 0.25 ? 'warning' : 'ok') : (isFiveHour && info?.limitHitAt ? 'critical' : 'ok');
      const resetText = win?.resetsAt ? formatResetDate(win.resetsAt * 1000, lang) : '';
      const totalTok = (localWin?.inputTokens || 0) + (localWin?.outputTokens || 0);
      const reqs = localWin?.requests || 0;
      const rightVal = hasPct ? `${pct.toFixed(1)}%` : (isFiveHour && info?.limitHitAt ? txt('已触达限额', 'Limit hit') : '-');
      const footRight = resetText || (isFiveHour && info?.codexAccountMismatch
        ? txt('本机 Codex 为其他账号', 'Local Codex: other account')
        : txt(isFiveHour ? '本机近 5 小时' : '本机近 7 天', isFiveHour ? 'Local 5h' : 'Local 7d'));
      return el('div', { className: 'agy-lab-qcell' },
        el('div', { className: 'agy-lab-qrow' },
          el('span', null, label),
          el('span', { style: { fontWeight: '500', color: isFiveHour && info?.limitHitAt && !hasPct ? 'var(--lab-error)' : undefined } }, rightVal)),
        el('div', { className: 'agy-lab-qbar' },
          el('div', { className: 'agy-lab-qfill', dataset: { tone }, style: { width: `${pct}%` } })),
        el('div', { className: 'agy-lab-qrow agy-lab-muted' },
          el('span', null, reqs > 0 ? `${formatCompact(totalTok)} · ${reqs} ${txt('次', 'req')}` : '-'),
          el('span', null, footRight)));
    }

    function authorizeQuota(acct) {
      if (!api.siwcQuotaAuthorize) return;
      return runBusy(txt(`请在系统浏览器完成 ${accountLabel(acct)} 的额度查询授权…`, `Authorize quota access for ${accountLabel(acct)} in your browser…`), async () => {
        signingIn = true;
        syncControls();
        try {
          acceptQuota(await api.siwcQuotaAuthorize(acct.id));
          statusEl.textContent = txt(`已连接 ${accountLabel(acct)} 的实时额度查询。`, `Connected live quota for ${accountLabel(acct)}.`);
          render();
          onChanged?.();
        } finally {
          signingIn = false;
          syncControls();
        }
      });
    }

    function accountActionButtons(acct, info, isReady) {
      const items = [];
      if (isReady && api.siwcQuotaAuthorize) {
        const authStatus = info?.quotaAuthStatus || 'disconnected';
        if (authStatus === 'connected') {
          items.push(btn(txt('断开额度', 'Disconnect quota'), () => void runBusy(txt('正在断开额度授权…', 'Disconnecting quota…'), async () => {
            acceptQuota(await api.siwcQuotaDisconnect(acct.id));
            statusEl.textContent = txt(`已断开 ${accountLabel(acct)} 的额度授权。`, `Disconnected quota for ${accountLabel(acct)}.`);
            render();
            onChanged?.();
          }), 'ghost'));
        } else {
          items.push(btn(
            authStatus === 'reauth_required' ? txt('重连额度', 'Reconnect quota') : txt('授权查额度', 'Authorize quota'),
            () => void authorizeQuota(acct),
            authStatus === 'reauth_required' ? 'primary' : '',
          ));
        }
      }
      if (!acct.active) {
        items.push(btn(txt('切换', 'Switch'), () => void runBusy(txt('正在切换账号…', 'Switching account…'), async () => {
          setAccounts(await api.siwcActivate(acct.id));
          statusEl.textContent = txt(`已切换到 ${accountLabel(acct)}，后续请求使用该账号。`, `Switched to ${accountLabel(acct)}.`);
          render();
          await refreshQuota(false);
          accountChanged();
        }), 'ghost'));
      }
      if (acct.status !== 'unreadable') {
        items.push(btn(acct.status === 'connected' ? txt('重新授权', 'Reauthorize') : txt('重新登录', 'Sign in again'),
          () => void runSignIn(() => api.siwcSignIn(acct.id, acct.status === 'connected')), 'ghost'));
      }
      items.push(btn(txt('移除', 'Remove'), () => void runBusy(txt('正在移除 ChatGPT 账号…', 'Removing account…'), async () => {
        const res = await api.siwcRemove(acct.id);
        setAccounts(res.accounts || []);
        statusEl.textContent = res.warning || txt(`已移除 ${accountLabel(acct)}。`, `Removed ${accountLabel(acct)}.`);
        render();
        await refreshQuota(false);
        accountChanged();
      }), 'ghost danger'));
      return el('div', { className: 'agy-lab-toolbar' }, items);
    }

    function render() {
      if (destroyed) return;
      if (!accounts.length) {
        cardsHost.replaceChildren(el('section', { className: 'agy-lab-card' },
          el('div', { className: 'agy-lab-empty' }, txt('还没有登录 ChatGPT 账号。', 'No ChatGPT account signed in yet.'))));
        syncControls();
        return;
      }
      const quotaSnapshot = quotaState.read();
      const quotaById = new Map((quotaSnapshot?.accounts || []).map(a => [a.accountId, a]));
      const sorted = [...accounts].sort((a, b) => Number(b.active) - Number(a.active));
      cardsHost.replaceChildren(...sorted.map(acct => {
        const info = quotaById.get(acct.id);
        const isReady = acct.status === 'connected' && acct.sharing;
        const srcBadge = info?.source === 'wham-oauth' ? txt('实时额度', 'Live quota')
          : info?.source === 'codex-bridge' ? txt('本机 Codex', 'Local Codex')
            : info?.source === 'siwc-header' ? 'SIWC' : txt('本机统计', 'Local');
        const headTitle = el('div', { className: 'agy-lab-card-title' },
          el('span', null, accountLabel(acct)),
          acct.active && el('span', { className: 'agy-lab-pill', dataset: { tone: 'active' } }, txt('当前', 'Active')),
          info?.planLabel && el('span', { className: 'agy-lab-pill' }, info.planLabel),
          isReady && el('span', { className: 'agy-lab-muted', style: { fontWeight: '400', fontSize: '11.5px' } }, srcBadge));
        if (!isReady) {
          const reason = acct.status === 'unreadable'
            ? txt('登录文件无法读取，请移除后重新添加', 'Credentials unreadable; remove and re-add')
            : acct.status !== 'connected' ? txt('登录已失效', 'Session expired') : txt('已登录，未授权订阅共享', 'Signed in without subscription sharing');
          return el('section', { className: 'agy-lab-card' },
            el('div', { className: 'agy-lab-row agy-lab-row-between' },
              el('div', { className: 'agy-lab-grow' }, headTitle, el('div', { className: 'agy-lab-sub' }, reason)),
              accountActionButtons(acct, info, false)));
        }
        return el('section', { className: 'agy-lab-card' },
          el('div', { className: 'agy-lab-card-head' }, headTitle, accountActionButtons(acct, info, true)),
          el('div', { className: 'agy-lab-qgrid' },
            renderQuotaCell(txt('周限额', 'Weekly limit'), info?.weekly, info?.localUsage?.window7d, false, info),
            renderQuotaCell(txt('5 小时限额', '5-hour limit'), info?.fiveHour, info?.localUsage?.window5h, true, info)),
          info?.quotaAuthError && el('div', { className: 'agy-lab-error-text', style: { padding: '0 16px 12px' } }, info.quotaAuthError));
      }));
      syncControls();
    }

    async function refreshAccountsOnly() {
      if (destroyed) return;
      const revision = accountRevision;
      try {
        const next = await api.siwcAccounts();
        if (destroyed || revision !== accountRevision) return;
        setAccounts(next);
        render();
      } catch { /* keep previous state */ }
    }

    async function refreshQuota(force = false) {
      if (destroyed || refreshingQuota || !api.siwcQuota) return;
      refreshingQuota = true;
      syncControls();
      try { acceptQuota(await api.siwcQuota(force)); }
      catch { /* preserve previous quota */ }
      finally {
        refreshingQuota = false;
        if (!destroyed) render();
      }
    }

    bridgeBox.addEventListener('change', () => {
      if (!api.siwcSetCodexBridge) return;
      const enabled = Boolean(bridgeBox.checked);
      refreshingQuota = true;
      syncControls();
      void api.siwcSetCodexBridge(enabled)
        .then(acceptQuota)
        .catch(() => {})
        .finally(() => { refreshingQuota = false; if (!destroyed) render(); });
    });

    const onFocus = () => { if (!busy && !destroyed) { void refreshAccountsOnly(); void refreshQuota(false); } };
    window.addEventListener('focus', onFocus);
    const offQuota = api.onSiwcQuotaChange?.(snapshot => {
      if (Array.isArray(snapshot?.accounts)) {
        if (acceptQuota(snapshot)) render();
        return;
      }
      void refreshQuota(false);
    });
    void Promise.all([refreshAccountsOnly(), refreshQuota(false)]);

    return {
      refresh(force = false) { return Promise.all([refreshAccountsOnly(), refreshQuota(force), siwcModels?.refresh()]); },
      destroy() {
        destroyed = true;
        siwcModels?.destroy();
        quotaState.clear();
        window.removeEventListener('focus', onFocus);
        if (typeof offQuota === 'function') offQuota();
      },
    };
  }

  function mountAccountsPanel(container, opts = {}) {
    const wrap = el('div', { className: 'agy-lab-ui agy-lab-stack' });
    const googleSlot = el('div', null);
    const chatgptSlot = el('div', null);
    wrap.append(googleSlot, chatgptSlot);
    container.replaceChildren(wrap);
    const g = ui.mountGoogleAccounts
      ? ui.mountGoogleAccounts(googleSlot, opts)
      : { refresh() {}, updateQuota() {}, destroy() {} };
    const c = mountChatgptAccounts(chatgptSlot, opts);
    return {
      refresh(force = false) { return Promise.all([g.refresh(), c.refresh(force)]); },
      updateQuota(overlay) { g.updateQuota(overlay); },
      destroy() { g.destroy(); c.destroy(); },
    };
  }

  Object.assign(ui, { mountChatgptAccounts, mountAccountsPanel });
})();
