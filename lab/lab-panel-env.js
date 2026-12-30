'use strict';

// Shared AGY Lab environment (Proxy, History sync, Global MCP sync & import) and diagnostics/update UI module.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError, makeText } = ui;

  function mountEnvPanel(container, { api = ui.createLabApi(), lang = 'zh-CN', showTools = true } = {}) {
    if (!api) return { destroy() {}, refresh() {} };
    const txt = makeText(lang);
    let destroyed = false;
    let busy = false;
    let reviewState;
    let reviewUnsubscribe;
    let modelIdleState;
    let modelIdleUnsubscribe;
    let savedProxy;
    let mcpSyncState;
    let mcpRevision = 0;
    let mcpPreview;

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack', dataset: { testid: 'agy-lab-env-panel' } });
    const weakAlert = el('div', { className: 'agy-lab-alert', role: 'alert', hidden: true });

    // 0. Orchestrator scheduled review cadence card
    const REVIEW_PRESETS = new Set(['30', '40', '45', '50', '60']);
    const reviewPreset = el('select', { className: 'agy-lab-select', disabled: true, dataset: { testid: 'agy-lab-review-preset' } });
    for (const [val, lbl] of [
      ['30', txt('30 次（官方默认）', '30 steps (Official default)')],
      ['40', txt('40 次', '40 steps')],
      ['45', txt('45 次（推荐）', '45 steps (Recommended)')],
      ['50', txt('50 次', '50 steps')],
      ['60', txt('60 次', '60 steps')],
      ['custom', txt('自定义 (30–60)', 'Custom (30–60)')],
    ]) {
      reviewPreset.append(new Option(lbl, val));
    }
    const reviewCustom = el('input', {
      className: 'agy-lab-input',
      type: 'number',
      min: 30,
      max: 60,
      step: 1,
      disabled: true,
      dataset: { testid: 'agy-lab-review-custom' },
    });
    const reviewCustomRow = el('div', { className: 'agy-lab-row agy-lab-field', hidden: true },
      el('span', null, txt('自定义次数', 'Custom steps')), reviewCustom);
    const reviewStatus = el('span', { className: 'agy-lab-grow agy-lab-muted', role: 'status' }, txt('正在读取定时复核设置…', 'Loading review cadence…'));
    const reviewApply = btn(txt('应用并重启服务', 'Apply & restart'), () => void handleReviewApply(), 'primary', {
      disabled: true,
      dataset: { testid: 'agy-lab-review-apply' },
    });
    const reviewCard = el('section', { className: 'agy-lab-card', hidden: true, dataset: { testid: 'agy-lab-review-card' } },
      el('div', { className: 'agy-lab-card-head' },
        el('h2', { className: 'agy-lab-card-title' }, txt('Orchestrator 定时复核', 'Orchestrator Scheduled Review'))),
      el('div', { className: 'agy-lab-row agy-lab-field' },
        el('span', null, txt('触发间隔', 'Review interval')), reviewPreset),
      reviewCustomRow,
      el('div', { className: 'agy-lab-row' }, reviewStatus, reviewApply));

    // 1. Proxy card
    const proxyMode = el('select', { className: 'agy-lab-select', disabled: true });
    for (const [val, lbl] of [['system', txt('跟随系统代理', 'System proxy')], ['custom', txt('自定义代理', 'Custom proxy')], ['direct', txt('直连', 'Direct')]]) {
      proxyMode.append(new Option(lbl, val));
    }
    const proxyUrl = el('input', { className: 'agy-lab-input', type: 'url', placeholder: 'http://127.0.0.1:7890', autocomplete: 'off', spellcheck: false });
    const proxyUrlRow = el('div', { className: 'agy-lab-row agy-lab-field', hidden: true }, el('span', null, txt('代理地址', 'Proxy URL')), proxyUrl);
    const proxySummary = el('span', { className: 'agy-lab-grow agy-lab-muted', role: 'status' }, txt('正在读取代理设置…', 'Loading proxy settings…'));
    const proxyApply = btn(txt('应用', 'Apply'), () => void handleProxyApply(), 'primary', { disabled: true });
    const proxyCard = el('section', { className: 'agy-lab-card' },
      el('div', { className: 'agy-lab-card-head' }, el('h2', { className: 'agy-lab-card-title' }, txt('网络代理', 'Network Proxy'))),
      el('div', { className: 'agy-lab-row agy-lab-field' }, el('span', null, txt('连接方式', 'Mode')), proxyMode),
      proxyUrlRow,
      el('div', { className: 'agy-lab-row' }, proxySummary, proxyApply));

    const modelIdleSelect = el('select', { className: 'agy-lab-select', id: 'agy-lab-model-idle-select', disabled: true, dataset: { testid: 'agy-lab-model-idle' } });
    for (let minutes = 3; minutes <= 15; minutes++) {
      modelIdleSelect.append(new Option(minutes === 15
        ? txt('15 分钟（默认）', '15 minutes (default)') : txt(`${minutes} 分钟`, `${minutes} minutes`), String(minutes)));
    }
    const modelIdleStatus = el('div', { className: 'agy-lab-sub', style: { padding: '0 16px 10px' }, role: 'status', hidden: true });
    const modelIdleCard = el('section', { className: 'agy-lab-card', hidden: true, dataset: { testid: 'agy-lab-model-idle-card' } },
      el('div', { className: 'agy-lab-row agy-lab-field' },
        el('label', { htmlFor: 'agy-lab-model-idle-select' }, txt('外部模型空闲超时', 'External model idle timeout')), modelIdleSelect),
      modelIdleStatus);

    // 2. History sync card
    const historyMode = el('select', { className: 'agy-lab-select' });
    historyMode.append(new Option(txt('独立', 'Separate'), 'separate'), new Option(txt('同步', 'Shared'), 'shared'));
    const historyNoteEl = el('div', { className: 'agy-lab-row agy-lab-muted', style: { minHeight: '0', paddingTop: '0' }, hidden: true });
    const historyCard = el('section', { className: 'agy-lab-card' },
      el('div', { className: 'agy-lab-card-head' }, el('h2', { className: 'agy-lab-card-title' }, txt('对话记录与项目', 'Conversations & Projects'))),
      el('div', { className: 'agy-lab-row agy-lab-field' }, el('span', null, txt('与原版 Antigravity', 'With original Antigravity')), historyMode),
      historyNoteEl);

    // 3. MCP sync & manual import card
    const mcpMode = el('select', { className: 'agy-lab-select', disabled: true });
    mcpMode.append(new Option(txt('独立', 'Separate'), 'separate'), new Option(txt('同步', 'Shared'), 'shared'));
    const mcpDirBtn = btn(txt('打开本机配置目录', 'Open local config folder'), () => void runBusy(txt('正在打开…', 'Opening…'), async () => {
      await api.openLabConfigDir();
      mcpStatus.textContent = '';
    }, mcpStatus));
    const mcpImportOpenBtn = btn(txt('导入 MCP 配置…', 'Import MCP JSON…'), () => showMcpImport(mcpDrawer.hidden), '', { disabled: true });
    const mcpSyncNoteEl = el('div', { className: 'agy-lab-sub', style: { padding: '0 16px 10px' }, hidden: true });
    const mcpStatus = el('div', { className: 'agy-lab-status', style: { padding: '0 16px 10px' }, role: 'status' });

    const mcpText = el('textarea', {
      className: 'agy-lab-textarea',
      rows: 4,
      spellcheck: false,
      autocomplete: 'off',
      placeholder: txt('粘贴已清除凭据的 MCP JSON，或选择文件', 'Paste credential-free MCP JSON or choose a file'),
    });
    const mcpFile = el('input', { type: 'file', accept: '.json,.jsonc,application/json', hidden: true });
    const mcpRows = el('div', { className: 'agy-lab-import-rows', role: 'group' });
    const mcpChooseBtn = btn(txt('选择文件…', 'Choose file…'), () => mcpFile.click());
    const mcpCloseBtn = btn(txt('关闭', 'Close'), () => showMcpImport(false), 'ghost');
    const mcpPreviewBtn = btn(txt('预览', 'Preview'), () => void previewMcpImport());
    const mcpApplyBtn = btn(txt('导入所选项', 'Import selected'), () => void handleMcpApply(), 'primary', { disabled: true });
    const mcpDrawer = el('div', { className: 'agy-lab-drawer', hidden: true },
      el('div', { className: 'agy-lab-muted' }, txt('不含凭据的 MCP 配置', 'Credential-free MCP config')),
      mcpText, mcpFile, mcpRows,
      el('div', { className: 'agy-lab-toolbar', style: { justifyContent: 'flex-end' } }, mcpChooseBtn, mcpCloseBtn, mcpPreviewBtn, mcpApplyBtn));

    const mcpCard = el('section', { className: 'agy-lab-card' },
      el('div', { className: 'agy-lab-card-head' },
        el('h2', { className: 'agy-lab-card-title' }, txt('MCP 与插件', 'MCP & Plugins')),
        el('div', { className: 'agy-lab-toolbar' }, mcpDirBtn, mcpImportOpenBtn)),
      el('div', { className: 'agy-lab-row agy-lab-field' }, el('span', null, txt('全局 MCP 与原版 Antigravity', 'Global MCP with original Antigravity')), mcpMode),
      mcpSyncNoteEl,
      mcpStatus,
      mcpDrawer);

    // 4. Diagnostics & updates card
    const toolsStatus = el('div', { className: 'agy-lab-status', role: 'status' });
    const toolsCard = showTools ? el('section', { className: 'agy-lab-card', dataset: { testid: 'agy-lab-tools-card' } },
      el('div', { className: 'agy-lab-card-head' }, el('h2', { className: 'agy-lab-card-title' }, txt('诊断与更新', 'Diagnostics & Updates'))),
      el('div', { className: 'agy-lab-row agy-lab-row-between' },
        el('span', null, txt('云端请求清单', 'Cloud request inventory')),
        btn(txt('显示文件', 'Reveal file'), () => void api.showCloudInventory?.().catch(e => { toolsStatus.textContent = cleanError(e); }))),
      el('div', { className: 'agy-lab-row agy-lab-row-between' },
        el('span', null, txt('会话错误信息', 'Conversation error logs')),
        btn(txt('导出错误信息…', 'Export errors…'), () => void api.exportErrors?.().catch(e => { toolsStatus.textContent = cleanError(e); }))),
      el('div', { className: 'agy-lab-row agy-lab-row-between' },
        el('span', null, txt('Antigravity Lab 更新', 'Antigravity Lab updates')),
        btn(txt('检查更新…', 'Check for updates…'), () => void api.checkForUpdates?.().catch(e => { toolsStatus.textContent = cleanError(e); })))) : null;

    root.append(...[weakAlert, reviewCard, proxyCard, modelIdleCard, historyCard, mcpCard, toolsCard, toolsStatus].filter(Boolean));
    container.replaceChildren(root);

    const mcpImportDisabled = () => !mcpSyncState || mcpSyncState.mode === 'shared' || mcpSyncState.active === 'shared';
    const mcpSelection = () => [...mcpRows.querySelectorAll('input:checked:not(:disabled)')].map(b => b.value);
    const matchingMcpPreview = () => (mcpPreview?.text === mcpText.value ? mcpPreview : undefined);

    function selectedReviewInterval() {
      if (reviewPreset.value === 'custom') {
        const raw = String(reviewCustom.value || '').trim();
        if (!/^\d+$/.test(raw)) return null;
        const n = Number(raw);
        return Number.isSafeInteger(n) && n >= 30 && n <= 60 ? n : null;
      }
      return Number(reviewPreset.value);
    }

    function renderReviewControls() {
      const custom = reviewPreset.value === 'custom';
      reviewCustomRow.hidden = !custom;
      if (!reviewState || reviewState.supported === false) {
        reviewPreset.disabled = true;
        reviewCustom.disabled = true;
        reviewApply.disabled = true;
        return;
      }
      reviewPreset.disabled = busy;
      reviewCustom.disabled = busy;
      const chosen = selectedReviewInterval();
      reviewApply.disabled = busy || chosen === null || chosen === reviewState.interval;
    }

    function renderReviewState(state) {
      if (destroyed || !state) return;
      const supported = state.supported !== false;
      reviewCard.hidden = !supported;
      reviewState = state;
      reviewStatus.textContent = '';
      if (!supported) {
        renderReviewControls();
        return;
      }
      const interval = String(state.interval);
      if (REVIEW_PRESETS.has(interval)) {
        reviewPreset.value = interval;
        reviewCustom.value = interval;
      } else {
        reviewPreset.value = 'custom';
        reviewCustom.value = interval;
      }
      renderReviewControls();
    }

    async function handleReviewApply() {
      if (!reviewState || reviewState.supported === false) return;
      const chosen = selectedReviewInterval();
      if (chosen === null) {
        reviewStatus.textContent = txt('定时复核间隔需为 30 至 60 的整数。', 'Review interval must be an integer between 30 and 60.');
        return;
      }
      await runBusy(txt('正在保存并重启语言服务…', 'Saving & restarting language service…'), async () => {
        const next = await api.setOrchestratorReview(chosen);
        renderReviewState(next);
        if (next.interval === 30) {
          reviewStatus.textContent = next.restarted
            ? txt('已保存官方默认 30 次，正在重启语言服务（SSH 远端需重启语言服务后生效）。', 'Saved the official default of 30 steps; restarting the language service (restart the remote language service for SSH).')
            : txt('已保存官方默认 30 次，语言服务启动后生效（SSH 请重启远端语言服务）。', 'Saved the official default of 30 steps; takes effect when the language service starts (restart the remote language service for SSH).');
        } else {
          reviewStatus.textContent = next.restarted
            ? txt(`已保存：每 ${next.interval} 次执行复核一次，正在重启语言服务（SSH 远端需重启语言服务后生效）。`, `Saved: review every ${next.interval} steps; restarting the language service (restart the remote language service for SSH).`)
            : txt(`已保存：每 ${next.interval} 次执行复核一次，语言服务启动后生效（SSH 请重启远端语言服务）。`, `Saved: review every ${next.interval} steps; takes effect when the language service starts (restart the remote language service for SSH).`);
        }
      }, reviewStatus);
    }

    function renderModelIdleControls() {
      modelIdleSelect.disabled = busy || !modelIdleState
        || modelIdleState.envOverride === true || modelIdleState.clone === true;
    }

    function renderModelIdleState(state) {
      if (destroyed || !state) return;
      modelIdleState = state;
      modelIdleCard.hidden = false;
      if (Number.isSafeInteger(state.minutes)) modelIdleSelect.value = String(state.minutes);
      renderModelIdleControls();
      let note = '';
      if (state.clone === true) {
        note = txt('分身模式下请在主体应用设置外部模型空闲超时。', 'Set the external model idle timeout in the master app; clones inherit the master setting.');
      } else if (state.envOverride === true) {
        note = txt(`已由启动环境变量 AGY_LAB_MODEL_IDLE_MINUTES 设为 ${state.minutes} 分钟。`, `Set to ${state.minutes} minutes by startup environment variable AGY_LAB_MODEL_IDLE_MINUTES.`);
      } else if (state.configInvalid === true) {
        note = txt('空闲超时配置文件无效，当前使用默认 15 分钟；重新选择即可修复。', 'Idle timeout config was invalid; using the default 15 minutes. Choose a value to repair it.');
      }
      modelIdleStatus.textContent = note;
      modelIdleStatus.hidden = !note;
    }

    async function handleModelIdleChange() {
      if (!modelIdleState || busy || destroyed) return;
      const chosen = Number(modelIdleSelect.value);
      const previous = modelIdleState.minutes;
      modelIdleStatus.hidden = false;
      await runBusy(txt('正在保存…', 'Saving…'), async () => {
        const next = await api.setModelIdle(chosen);
        renderModelIdleState(next);
      }, modelIdleStatus);
      if (!destroyed && modelIdleState && modelIdleState.minutes !== chosen) {
        modelIdleSelect.value = String(modelIdleState.minutes ?? previous);
      }
    }

    function syncDisabled() {
      reviewCard.inert = busy;
      proxyCard.inert = busy;
      modelIdleCard.inert = busy;
      historyCard.inert = busy;
      mcpCard.inert = busy;
      renderReviewControls();
      renderProxyControls();
      renderModelIdleControls();
      mcpApplyBtn.disabled = busy || !matchingMcpPreview() || !mcpSelection().length;
    }

    async function runBusy(message, fn, target = toolsStatus) {
      if (busy || destroyed) return;
      busy = true;
      syncDisabled();
      target.textContent = message;
      try { await fn(); }
      catch (error) { target.textContent = cleanError(error); }
      finally {
        busy = false;
        if (!destroyed) syncDisabled();
      }
    }

    function renderProxyControls() {
      const custom = proxyMode.value === 'custom';
      proxyUrlRow.hidden = !custom;
      proxyApply.textContent = savedProxy?.mode === 'system' && proxyMode.value === 'system'
        ? txt('重新探测', 'Redetect') : txt('应用并重启服务', 'Apply & restart');
      proxyApply.disabled = busy || !savedProxy || (custom && !proxyUrl.value.trim());
    }

    function renderProxyState(state) {
      if (destroyed || !state) return;
      savedProxy = state;
      proxyMode.value = state.mode;
      proxyMode.disabled = false;
      proxyUrl.value = state.url || '';
      proxySummary.textContent = state.activeSummary || '';
      renderProxyControls();
    }

    async function handleProxyApply() {
      const mode = proxyMode.value;
      const refresh = mode === 'system' && savedProxy?.mode === mode;
      await runBusy(refresh ? txt('正在探测系统代理…', 'Detecting system proxy…') : txt('正在应用代理设置…', 'Applying proxy settings…'), async () => {
        const state = refresh ? await api.refreshProxy() : await api.setProxy({ mode, url: proxyUrl.value });
        renderProxyState(state);
      }, proxySummary);
    }

    function renderHistoryState({ mode, active }) {
      if (destroyed) return;
      historyMode.value = mode;
      let note = '';
      if (mode !== active) {
        note = mode === 'shared'
          ? txt('重启后同步对话和项目，包括项目权限和启动脚本。', 'After restart, conversations and projects will sync with original Antigravity.')
          : txt('重启后恢复 Lab 自己的对话和项目。', 'After restart, Lab will use its own separate conversations and projects.');
      } else if (mode === 'shared') {
        note = txt('与原版共用对话和项目，请勿同时运行两个应用。', 'Shared with original Antigravity. Avoid running both apps simultaneously.');
      }
      historyNoteEl.textContent = note;
      historyNoteEl.hidden = !note;
    }

    function invalidateMcpPreview() {
      mcpRevision += 1;
      mcpPreview = undefined;
      mcpRows.replaceChildren();
      mcpApplyBtn.disabled = true;
    }

    function showMcpImport(open) {
      if (open && mcpImportDisabled()) return;
      mcpDrawer.hidden = !open;
      mcpImportOpenBtn.setAttribute('aria-expanded', String(open));
      if (open) mcpText.focus();
      else { mcpText.value = ''; invalidateMcpPreview(); }
    }

    function renderMcpSyncState(state) {
      if (destroyed || !state) return;
      mcpSyncState = state;
      mcpMode.value = state.mode;
      mcpMode.disabled = false;
      let note = '';
      if (state.mode !== state.active) {
        note = state.mode === 'shared'
          ? txt('重启后每次启动将单向同步原版全局 MCP 配置（不修改原版）。', 'After restart, global MCP will sync one-way from original Antigravity.')
          : txt('重启后停止同步并恢复 Lab 原有的全局 MCP 配置。', 'After restart, global MCP will return to Lab-local config.');
      } else if (state.mode === 'shared') {
        if (state.sourceStatus === 'error') {
          note = txt('未能在当前 WSL 发行版同步全局 MCP 配置，当前保留发行版原有配置。', 'Could not sync global MCP config in this WSL distro; keeping the distro copy.');
        } else {
          note = state.sourceStatus === 'missing'
            ? txt('未找到原版全局 MCP 配置，当前使用空配置。', 'Original global MCP config not found; using empty config.')
            : txt(`已从原版同步 ${state.serverCount} 个全局 MCP 服务。`, `Synced ${state.serverCount} global MCP server(s) from original.`);
        }
      }
      mcpSyncNoteEl.textContent = note;
      mcpSyncNoteEl.hidden = !note;
      mcpImportOpenBtn.disabled = mcpImportDisabled();
      if (mcpImportDisabled() && !mcpDrawer.hidden) showMcpImport(false);
    }

    async function previewMcpImport(file) {
      invalidateMcpPreview();
      const rev = mcpRevision;
      await runBusy(txt('正在读取配置…', 'Inspecting config…'), async () => {
        if (file) {
          if (file.size > 1024 * 1024) throw new Error(txt('MCP 配置不能超过 1 MB。', 'MCP config must be under 1 MB.'));
          const contents = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
          if (destroyed || rev !== mcpRevision) return;
          mcpText.value = contents;
        }
        const text = mcpText.value;
        const { servers, contentId } = await api.mcpImportPreview(text);
        if (destroyed || rev !== mcpRevision || text !== mcpText.value) return;
        mcpPreview = { text, contentId };
        mcpRows.replaceChildren(...servers.map(s => {
          const disabled = Boolean(s.blockedReason || s.existsInLab);
          const box = el('input', { type: 'checkbox', value: s.name || '', checked: !disabled && s.defaultSelected, disabled });
          return el('label', { className: 'agy-lab-check agy-lab-import-row' },
            box,
            el('span', { className: 'agy-lab-grow', style: { fontWeight: '500' } }, s.name || txt('无法导入的服务', 'Unsupported server')),
            el('span', { className: 'agy-lab-import-state' }, s.blockedReason || (s.existsInLab ? txt('已有', 'Exists') : s.transport)));
        }));
        mcpApplyBtn.disabled = !mcpSelection().length;
        mcpStatus.textContent = txt('只导入你信任的 MCP 服务。', 'Only import MCP servers you trust.');
      }, mcpStatus);
    }

    async function handleMcpApply() {
      const preview = matchingMcpPreview();
      const names = mcpSelection();
      if (!preview || !names.length) return;
      await runBusy(txt('正在导入…', 'Importing…'), async () => {
        const { imported } = await api.mcpImportApply(preview.text, preview.contentId, names);
        showMcpImport(false);
        mcpStatus.textContent = txt(`已向 Lab 本机配置导入 ${imported.length} 个 MCP 服务，重启 Lab 后生效。`, `Imported ${imported.length} MCP server(s) into the local desktop config; restart Lab to apply.`);
      }, mcpStatus);
    }

    reviewPreset.addEventListener('change', () => {
      if (reviewPreset.value === 'custom' && !String(reviewCustom.value || '').trim()) {
        reviewCustom.value = String(reviewState?.interval ?? 45);
      }
      reviewStatus.textContent = '';
      renderReviewControls();
    });
    reviewCustom.addEventListener('input', () => {
      reviewStatus.textContent = '';
      renderReviewControls();
    });
    proxyMode.addEventListener('change', renderProxyControls);
    proxyUrl.addEventListener('input', renderProxyControls);
    historyMode.addEventListener('change', () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
      await api.setHistoryMode(historyMode.value);
      renderHistoryState(await api.historyMode());
    }));
    modelIdleSelect.addEventListener('change', () => void handleModelIdleChange());
    mcpMode.addEventListener('change', () => {
      const next = mcpMode.value;
      if (mcpSyncState) mcpMode.value = mcpSyncState.mode;
      void runBusy(txt('正在保存…', 'Saving…'), async () => {
        renderMcpSyncState(await api.setMcpSyncMode(next));
        mcpStatus.textContent = '';
      }, mcpStatus);
    });
    mcpText.addEventListener('input', () => { invalidateMcpPreview(); mcpStatus.textContent = ''; });
    mcpRows.addEventListener('change', () => { mcpApplyBtn.disabled = busy || !matchingMcpPreview() || !mcpSelection().length; });
    mcpFile.addEventListener('change', () => {
      const [file] = mcpFile.files || [];
      mcpFile.value = '';
      if (file) void previewMcpImport(file);
    });

    async function refresh() {
      if (destroyed) return;
      await Promise.all([
        api.orchestratorReview?.().then(renderReviewState, e => {
          if (destroyed) return;
          reviewCard.hidden = false;
          reviewStatus.textContent = cleanError(e);
        }),
        api.modelIdle?.().then(renderModelIdleState, e => {
          if (destroyed) return;
          modelIdleCard.hidden = false;
          modelIdleSelect.disabled = true;
          modelIdleStatus.hidden = false;
          modelIdleStatus.textContent = cleanError(e);
        }),
        api.proxyState().then(renderProxyState, e => { if (!destroyed) proxySummary.textContent = cleanError(e); }),
        api.historyMode().then(renderHistoryState, () => {}),
        api.mcpSyncMode().then(renderMcpSyncState, e => { if (!destroyed) mcpStatus.textContent = cleanError(e); }),
        api.storageWarning?.().then(warning => {
          if (destroyed) return;
          weakAlert.textContent = warning === 'legacy'
            ? txt('Lab 已检测到系统密钥环，但以前保存的部分凭据仍使用较弱保护。', 'System keyring detected, but earlier credentials still use weaker storage.')
            : txt('当前未使用系统密钥环保护 Lab 的凭据，本地保护较弱。', 'System keyring unavailable; saved credentials use weaker local storage.');
          weakAlert.hidden = !warning;
        }, () => {}),
      ]);
    }

    if (typeof api.onOrchestratorReviewChange === 'function') {
      reviewUnsubscribe = api.onOrchestratorReviewChange(state => renderReviewState(state));
    }
    if (typeof api.onModelIdleChange === 'function') {
      modelIdleUnsubscribe = api.onModelIdleChange(state => renderModelIdleState(state));
    }
    void refresh();
    return {
      refresh,
      destroy() {
        destroyed = true;
        if (typeof reviewUnsubscribe === 'function') reviewUnsubscribe();
        reviewUnsubscribe = undefined;
        if (typeof modelIdleUnsubscribe === 'function') modelIdleUnsubscribe();
        modelIdleUnsubscribe = undefined;
      },
    };
  }

  Object.assign(ui, { mountEnvPanel });
})();
