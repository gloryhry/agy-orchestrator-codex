'use strict';

// Multi-clone management panel (Master) and identity badge (Clone).
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError, makeText } = ui;

  function mountClonesPanel(container, { api = ui.createLabApi(), lang = 'zh-CN' } = {}) {
    if (!api || typeof api.cloneState !== 'function') {
      return { destroy() {}, refresh() {} };
    }
    const txt = makeText(lang);
    let destroyed = false;
    let busy = false;
    let state = { supported: false, clones: [], accounts: [] };
    let historyState = null;

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack', dataset: { testid: 'agy-lab-clones-section' } });
    const titleEl = el('h2', { className: 'agy-lab-section-title' }, txt('分身', 'Clones'));
    const syncAllBtn = btn(txt('同步历史', 'Sync history'), () => void runAction(async () => {
      const res = await api.cloneSyncHistory?.();
      statusEl.textContent = txt(
        `已同步：归档 ${res?.committed?.length || 0}，分发 ${res?.updated?.length || 0}。`,
        `Synced: ${res?.committed?.length || 0} committed, ${res?.updated?.length || 0} distributed.`,
      );
    }), 'ghost');
    const addLoginBtn = btn(txt('主体添加账号', 'Add account in Master'), () => {
      void api.cloneOpenMasterLogin?.().catch(error => {
        statusEl.textContent = cleanError(error);
      });
    }, 'ghost');
    const header = el('div', { className: 'agy-lab-section-head' },
      titleEl,
      el('div', { className: 'agy-lab-toolbar' }, syncAllBtn, addLoginBtn));
    const unsupportedEl = el('div', { className: 'agy-lab-status', role: 'status', hidden: true }, txt(
      '当前版本的语言服务尚未启用分身凭据隔离，请使用新版构建产物。',
      'This language service build lacks clone credential isolation. Use a newly built app.'));
    const historyBar = el('div', { className: 'agy-lab-sub', dataset: { testid: 'agy-lab-history-summary' } });
    const listHost = el('div', { className: 'agy-lab-stack' });
    const nameInput = el('input', {
      type: 'text',
      className: 'agy-lab-input',
      placeholder: txt('分身名称（例如：项目 A）', 'Clone name (e.g. Project A)'),
      maxlength: '32',
    });
    const accountSelect = el('select', { className: 'agy-lab-select' });
    const createBtn = btn(txt('新建分身', 'New clone'), () => void handleCreate(), 'primary');
    const createRow = el('div', { className: 'agy-lab-toolbar agy-lab-clone-create' }, nameInput, accountSelect, createBtn);
    const statusEl = el('div', { className: 'agy-lab-status', role: 'status' });

    root.append(header, unsupportedEl, historyBar, listHost, createRow, statusEl);
    container.replaceChildren(root);

    function accountOptions(selected, runningCloneId) {
      const options = [el('option', { value: '' }, txt('选择 Google 账号（可选）', 'Select Google account (optional)'))];
      for (const acct of (state.accounts || [])) {
        const owner = acct.leasedBy && acct.leasedBy.cloneId !== runningCloneId
          ? txt(`（${acct.leasedBy.label} 占用）`, ` (${acct.leasedBy.label})`)
          : (acct.current ? txt('（主体当前）', ' (Master active)') : '');
        options.push(el('option', {
          value: acct.email,
          selected: selected && acct.email.toLowerCase() === selected.toLowerCase(),
          disabled: Boolean(owner && !selected),
        }, `${acct.email}${owner}`));
      }
      return options;
    }

    async function runAction(action) {
      if (busy || destroyed) return;
      busy = true;
      statusEl.textContent = '';
      try {
        await action();
        await refresh();
      } catch (error) {
        statusEl.textContent = cleanError(error);
      } finally {
        busy = false;
      }
    }

    function handleCreate() {
      const name = nameInput.value.trim();
      if (!name) {
        statusEl.textContent = txt('请输入分身名称。', 'Enter a clone name.');
        return;
      }
      const preferredGoogleEmail = accountSelect.value || undefined;
      return runAction(async () => {
        await api.cloneCreate({ name, preferredGoogleEmail });
        nameInput.value = '';
        statusEl.textContent = txt('已创建分身。', 'Clone created.');
      });
    }

    function renderCreateAccountSelect() {
      const current = accountSelect.value;
      accountSelect.replaceChildren(...accountOptions(current, null));
    }

    function renderCloneCard(clone) {
      const dot = el('span', { className: 'agy-lab-clone-dot', style: { background: clone.color || '#3b82f6' } });
      const nameNode = el('span', { className: 'agy-lab-clone-name' }, clone.name);
      const statusPill = el('span', {
        className: 'agy-lab-pill',
        dataset: { tone: clone.running ? 'active' : 'muted' },
      }, clone.running ? txt('运行中', 'Running') : txt('已停止', 'Stopped'));

      const select = el('select', {
        className: 'agy-lab-select agy-lab-clone-account',
        onChange: () => {
          const nextEmail = select.value;
          if (!nextEmail) return;
          void runAction(async () => {
            if (clone.running) await api.cloneSwitchAccount(clone.id, nextEmail);
            else await api.cloneUpdate(clone.id, { preferredGoogleEmail: nextEmail });
          });
        },
      }, ...accountOptions(clone.running ? clone.leasedEmail : clone.preferredGoogleEmail, clone.id));

      const actions = [];
      if (clone.running) {
        if (typeof api.cloneSyncHistory === 'function') {
          actions.push(btn(txt('同步', 'Sync'), () => void runAction(async () => {
            const res = await api.cloneSyncHistory(clone.id);
            statusEl.textContent = txt(
              `已同步：更新 ${res?.updated?.length || 0} 条。`,
              `Synced: ${res?.updated?.length || 0} updated.`,
            );
          }), 'ghost'));
        }
        actions.push(btn(txt('停止', 'Stop'), () => void runAction(async () => {
          await api.cloneStop(clone.id);
        }), 'ghost'));
      } else {
        actions.push(btn(txt('启动', 'Launch'), () => void runAction(async () => {
          await api.cloneLaunch(clone.id, select.value || clone.preferredGoogleEmail || undefined);
        }), 'primary'));
        actions.push(btn(txt('删除', 'Delete'), () => void runAction(async () => {
          await api.cloneDelete(clone.id);
        }), 'ghost danger'));
      }

      return el('div', { className: 'agy-lab-clone-card', dataset: { cloneId: clone.id } },
        el('div', { className: 'agy-lab-clone-card-head' },
          el('div', { className: 'agy-lab-clone-identity' }, dot, nameNode, statusPill),
          el('div', { className: 'agy-lab-toolbar' }, actions)),
        el('div', { className: 'agy-lab-clone-card-body' }, select));
    }

    function render() {
      root.hidden = false;
      unsupportedEl.hidden = state.supported !== false;
      createRow.hidden = !state.supported;
      if (historyState) {
        const pending = historyState.pendingUpdates || 0;
        historyBar.textContent = txt(
          `历史库：已归档 ${historyState.vaultCount || 0} 条空闲会话 · 待同步 ${pending} 条`,
          `History vault: ${historyState.vaultCount || 0} idle archived · ${pending} pending`,
        );
      } else {
        historyBar.textContent = '';
      }
      renderCreateAccountSelect();
      if (!state.clones.length) {
        listHost.replaceChildren(el('div', { className: 'agy-lab-empty' }, txt(
          '还没有分身。创建后可为每个分身绑定不同的 Google 账号并行工作。',
          'No clones yet. Create one and bind a Google account to work in parallel.')));
        return;
      }
      listHost.replaceChildren(...state.clones.map(renderCloneCard));
    }

    async function refresh() {
      if (destroyed) return;
      try {
        const [nextState, nextHistory] = await Promise.all([
          api.cloneState(),
          Promise.resolve(api.cloneHistoryStatus?.()).catch(() => null),
        ]);
        state = nextState;
        if (nextHistory) historyState = nextHistory;
        render();
      } catch (error) {
        statusEl.textContent = cleanError(error);
      }
    }

    const offChange = api.onClonesChange?.(() => void refresh()) || null;
    const offHistory = api.onCloneHistoryChange?.(() => void refresh()) || null;
    void refresh();

    return {
      destroy() {
        destroyed = true;
        try { offChange?.(); } catch { /* ignore */ }
        try { offHistory?.(); } catch { /* ignore */ }
        root.remove();
      },
      refresh,
    };
  }

  function mountCloneBadge({ api = ui.createLabApi() } = {}) {
    if (!api || typeof api.cloneSelf !== 'function') return { destroy() {} };
    let badgeEl = null;
    let syncBtn = null;
    let destroyed = false;
    void Promise.resolve(api.cloneSelf()).then(badge => {
      if (destroyed || !badge?.isClone) return;
      const nodes = [
        el('span', { className: 'agy-lab-clone-dot', style: { background: badge.color || '#3b82f6' } }),
        el('span', { className: 'agy-lab-clone-badge-text' }, `${badge.name} · ${badge.email}`),
      ];
      if (typeof api.cloneSyncHistory === 'function') {
        syncBtn = el('button', {
          type: 'button',
          className: 'agy-lab-clone-badge-sync',
          title: '同步历史会话（空闲时刷新）',
          onClick: () => {
            if (!syncBtn || syncBtn.disabled) return;
            syncBtn.disabled = true;
            syncBtn.textContent = '同步中…';
            void api.cloneSyncHistory().then(res => {
              syncBtn.textContent = '已同步';
              syncBtn.title = `已同步 ${res?.updated?.length || 0} 条`;
            }).catch(error => {
              syncBtn.textContent = '同步失败';
              syncBtn.title = error?.message || '同步失败';
            }).finally(() => {
              setTimeout(() => {
                if (syncBtn) { syncBtn.disabled = false; syncBtn.textContent = '同步'; }
              }, 2500);
            });
          },
        }, '同步');
        nodes.push(syncBtn);
      }
      badgeEl = el('div', {
        className: 'agy-lab-clone-badge',
        dataset: { testid: 'agy-lab-clone-badge' },
        title: badge.prefix || '',
      }, ...nodes);
      document.body.appendChild(badgeEl);
    }).catch(() => {});
    return {
      destroy() {
        destroyed = true;
        badgeEl?.remove();
      },
    };
  }

  Object.assign(ui, { mountClonesPanel, mountCloneBadge });
})();
