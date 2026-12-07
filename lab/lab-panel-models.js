'use strict';

// Shared third-party & ChatGPT subscription model connections UI module.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError, makeText } = ui;

  const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

  function mountModelsPanel(container, { api = ui.createLabApi(), lang = 'zh-CN', autoFetchSiwc = false } = {}) {
    if (!api) return { destroy() {}, refresh() {}, fetchSiwcModels() {} };
    const txt = makeText(lang);
    let destroyed = false;
    let busy = false;
    let sourceId;
    let sourceMode = 'custom';
    let hasSiwcSharing = false;
    let availableModels = [];
    const selectedModels = new Set();

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack', dataset: { testid: 'agy-lab-models-panel' } });
    const statusEl = el('div', { className: 'agy-lab-status', role: 'status' });

    // 1. Saved connections card
    const listEl = el('ul', { className: 'agy-lab-list' });
    const emptyEl = el('div', { className: 'agy-lab-empty' }, txt('还没有已添加的模型。', 'No models added yet.'));
    const savedCard = el('section', { className: 'agy-lab-card' },
      el('div', { className: 'agy-lab-card-head' },
        el('h2', { className: 'agy-lab-card-title' }, txt('已添加的模型', 'Added Models'))),
      listEl,
      emptyEl);

    // 2. Add model form & picker
    const baseUrlInput = el('input', {
      className: 'agy-lab-input',
      type: 'url',
      required: true,
      placeholder: 'http://127.0.0.1:1234/v1',
    });
    const apiKeyInput = el('input', {
      className: 'agy-lab-input',
      type: 'password',
      autocomplete: 'off',
      placeholder: txt('本机模型可留空', 'Optional for local servers'),
    });
    const newSourceBtn = btn(txt('使用新服务', 'New endpoint'), () => resetSource(true), 'ghost', { hidden: true });
    const siwcFetchBtn = btn(txt('获取 ChatGPT 订阅模型', 'Fetch ChatGPT models'), () => void fetchSiwcModels(), '', { hidden: true });
    const fetchBtn = btn(txt('获取模型', 'Fetch models'), () => void fetchModels(), 'primary');

    const selectAllBox = el('input', { type: 'checkbox' });
    const filterInput = el('input', {
      className: 'agy-lab-input',
      type: 'search',
      style: { flex: '1' },
      placeholder: txt('搜索模型', 'Filter models'),
      'aria-label': txt('搜索模型', 'Filter models'),
    });
    const pickerList = el('div', { className: 'agy-lab-picker-list', role: 'group' });
    const countSpan = el('span', { className: 'agy-lab-grow agy-lab-muted' });
    const saveBtn = el('button', { type: 'submit', className: 'agy-lab-btn primary', disabled: true }, txt('添加所选模型', 'Add selected'));
    const pickerCard = el('div', { className: 'agy-lab-card', hidden: true },
      el('div', { className: 'agy-lab-row' },
        el('label', { className: 'agy-lab-check' }, selectAllBox, txt('全选', 'All')),
        filterInput),
      pickerList,
      el('div', { className: 'agy-lab-row' }, countSpan, saveBtn));

    const addForm = el('form', { className: 'agy-lab-stack' },
      el('section', { className: 'agy-lab-card' },
        el('div', { className: 'agy-lab-card-head' },
          el('h2', { className: 'agy-lab-card-title' }, txt('添加模型', 'Add Models')),
          el('div', { className: 'agy-lab-toolbar' }, siwcFetchBtn)),
        el('div', { className: 'agy-lab-row agy-lab-field' },
          el('span', null, txt('接口根地址', 'Base URL')), baseUrlInput),
        el('div', { className: 'agy-lab-row agy-lab-field' },
          el('span', null, 'API Key'), apiKeyInput),
        el('div', { className: 'agy-lab-row', style: { justifyContent: 'flex-end' } },
          newSourceBtn, fetchBtn)),
      pickerCard);

    root.append(savedCard, addForm, statusEl);
    container.replaceChildren(root);

    function visibleModels() {
      const q = filterInput.value.toLocaleLowerCase().trim();
      return availableModels.filter(m => `${m.id} ${m.displayName || ''}`.toLocaleLowerCase().includes(q));
    }

    function syncControls() {
      baseUrlInput.disabled = busy || sourceMode !== 'custom';
      apiKeyInput.disabled = busy || sourceMode !== 'custom';
      newSourceBtn.hidden = sourceMode === 'custom';
      newSourceBtn.disabled = busy;
      siwcFetchBtn.hidden = !hasSiwcSharing;
      siwcFetchBtn.disabled = busy;
      fetchBtn.disabled = busy || (sourceMode === 'siwc' && !hasSiwcSharing);
      pickerCard.hidden = !availableModels.length;
      filterInput.disabled = busy;
      selectAllBox.disabled = busy || !visibleModels().length;
      saveBtn.disabled = busy || !selectedModels.size;
      pickerList.querySelectorAll('input').forEach(node => { node.disabled = busy; });
      listEl.querySelectorAll('input, select, button').forEach(node => { node.disabled = busy; });
    }

    function updateSelection() {
      const visible = visibleModels();
      const chosen = visible.filter(m => selectedModels.has(m.id)).length;
      selectAllBox.checked = visible.length > 0 && chosen === visible.length;
      selectAllBox.indeterminate = chosen > 0 && chosen < visible.length;
      countSpan.textContent = txt(`已选 ${selectedModels.size} / ${availableModels.length}`, `${selectedModels.size} / ${availableModels.length} selected`);
      syncControls();
    }

    function renderPicker() {
      const items = visibleModels();
      if (!items.length) {
        pickerList.replaceChildren(el('div', { className: 'agy-lab-empty' }, txt('没有匹配的模型', 'No matching models')));
      } else {
        pickerList.replaceChildren(...items.map(model => {
          const box = el('input', { type: 'checkbox', value: model.id, checked: selectedModels.has(model.id), disabled: busy });
          return el('label', { className: 'agy-lab-check' },
            box,
            el('span', null, model.displayName || model.id),
            model.displayName && model.displayName !== model.id && el('span', { className: 'agy-lab-picker-id' }, model.id));
        }));
      }
      updateSelection();
    }

    function clearModels() {
      availableModels = [];
      selectedModels.clear();
      filterInput.value = '';
      renderPicker();
    }

    function resetSource(focusInput = false) {
      sourceMode = 'custom';
      sourceId = undefined;
      baseUrlInput.value = '';
      apiKeyInput.value = '';
      apiKeyInput.placeholder = txt('本机模型可留空', 'Optional for local servers');
      statusEl.textContent = '';
      clearModels();
      if (focusInput) baseUrlInput.focus();
    }

    function sourceInput() {
      if (sourceMode === 'siwc') return { authType: 'siwc' };
      return sourceId ? { connectionId: sourceId } : { baseUrl: baseUrlInput.value, apiKey: apiKeyInput.value };
    }

    async function runBusy(message, fn) {
      if (busy || destroyed) return;
      busy = true;
      syncControls();
      statusEl.textContent = message;
      try { await fn(); }
      catch (error) { statusEl.textContent = cleanError(error); }
      finally {
        busy = false;
        if (!destroyed) syncControls();
      }
    }

    async function fetchModels() {
      if (sourceMode === 'custom' && !baseUrlInput.reportValidity()) return;
      const input = sourceInput();
      clearModels();
      await runBusy(txt('正在获取模型…', 'Fetching models…'), async () => {
        availableModels = await api.discover(input).finally(() => refreshSiwcAvailability());
        renderPicker();
        statusEl.textContent = availableModels.length ? '' : txt('服务未返回可用模型。', 'No models returned by endpoint.');
      });
    }

    async function fetchSiwcModels() {
      sourceMode = 'siwc';
      sourceId = undefined;
      baseUrlInput.value = 'https://api.openai.com/v1';
      apiKeyInput.value = '';
      apiKeyInput.placeholder = txt('使用 ChatGPT 订阅授权', 'Uses ChatGPT subscription');
      await fetchModels();
    }

    function useSavedSource(row) {
      sourceMode = row.authType === 'siwc' ? 'siwc' : 'saved';
      sourceId = row.id;
      baseUrlInput.value = row.baseUrl;
      apiKeyInput.value = '';
      apiKeyInput.placeholder = sourceMode === 'siwc' ? txt('使用 ChatGPT 订阅授权', 'Uses ChatGPT subscription') : txt('使用已保存的密钥', 'Uses saved key');
      clearModels();
      return fetchModels();
    }

    function contextControl(row) {
      const input = el('input', {
        className: 'agy-lab-input compact',
        type: 'number',
        min: '8',
        max: '10000',
        step: 'any',
        value: String(row.contextTokens / 1000),
        disabled: busy,
      });
      input.addEventListener('change', () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
        try {
          const saved = await api.setContext(row.id, Math.round(Number(input.value) * 1000));
          statusEl.textContent = txt(`${row.model} 的上下文已设为 ${saved.contextTokens / 1000}K，重启 Lab 后生效。`, `${row.model} context set to ${saved.contextTokens / 1000}K (restart to apply).`);
        } finally { await renderConnections(); }
      }));
      return el('label', { className: 'agy-lab-context', title: txt('上下文大小，重启 Lab 后生效', 'Context window (restart to apply)') },
        txt('上下文', 'Ctx'), input, 'K');
    }

    function wireApiControl(row) {
      const select = el('select', { className: 'agy-lab-select compact', title: txt('接口格式', 'Wire API'), disabled: busy });
      for (const [val, lbl] of [['chat', 'Chat'], ['responses', 'Responses']]) {
        select.append(new Option(lbl, val, false, (row.wireApi || 'chat') === val));
      }
      select.addEventListener('change', () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
        try {
          await api.setWireApi(row.id, select.value);
          statusEl.textContent = txt(`${row.model} 改用 ${select.value === 'responses' ? 'Responses' : 'Chat Completions'} 接口。`, `${row.model} now uses ${select.value === 'responses' ? 'Responses' : 'Chat Completions'}.`);
        } finally { await renderConnections(); }
      }));
      return select;
    }

    function placementControl(row) {
      const select = el('select', { className: 'agy-lab-select compact', title: txt('显示位置，重启 Lab 后生效', 'Placement (restart to apply)'), disabled: busy });
      select.append(new Option(txt('对话与编排', 'Chat & Orchestrator'), 'all'), new Option(txt('仅编排', 'Orchestrator only'), 'orchestrator'));
      select.value = row.orchestratorOnly ? 'orchestrator' : 'all';
      select.addEventListener('change', () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
        const orchestratorOnly = select.value === 'orchestrator';
        try {
          await api.setOrchestratorOnly(row.id, orchestratorOnly);
          statusEl.textContent = txt(`重启 Lab 后，${row.model} ${orchestratorOnly ? '只在 Orchestrator 中可选' : '在对话和 Orchestrator 中都可选'}。`, `After restart, ${row.model} is ${orchestratorOnly ? 'Orchestrator-only' : 'available in Chat & Orchestrator'}.`);
        } finally { await renderConnections(); }
      }));
      return select;
    }

    function speedControl(row, speed, runTest) {
      const caption = txt(`同时提供 ${speed.label} 版`, `Offer ${speed.label}`);
      const box = el('input', { type: 'checkbox', checked: speed.enabled, disabled: busy, 'aria-label': `${row.model}: ${caption}` });
      const probeBtn = btn(txt(`测试 ${speed.label}`, `Test ${speed.label}`), () => runTest(speed.id), 'ghost', {
        hidden: !speed.enabled,
        title: txt(`发送一次 ${speed.label} 请求检查服务端响应`, `Send a ${speed.label} test request`),
      });
      box.addEventListener('change', () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
        const enabled = box.checked;
        try { await api.setSubscriptionSpeed(row.id, speed.id, enabled); }
        catch (error) { box.checked = !enabled; throw error; }
        probeBtn.hidden = !enabled;
        statusEl.textContent = txt(`重启 Lab 后将${enabled ? '显示' : '隐藏'} ${row.model} 的 ${speed.label} 版。`, `After restart, ${row.model} ${speed.label} will be ${enabled ? 'shown' : 'hidden'}.`);
      }));
      return el('div', { className: 'agy-lab-toolbar', style: { gap: '4px' } },
        el('label', { className: 'agy-lab-check', style: { fontSize: '12px' }, title: txt(`选用 ${speed.label} 版可能消耗更多订阅额度`, `${speed.label} may consume more quota`) }, box, caption),
        probeBtn);
    }

    function effortsControl(row) {
      const summary = el('summary', { title: txt('推理档位，重启 Lab 后生效', 'Reasoning levels (restart to apply)') });
      const describe = count => { summary.textContent = count ? txt(`推理 ${count} 档`, `Effort (${count})`) : txt('推理 无', 'Effort: none'); };
      describe(row.efforts.length);
      const boxes = EFFORTS.map(effort => {
        const box = el('input', { type: 'checkbox', value: effort, checked: row.efforts.includes(effort), disabled: busy });
        return { box, node: el('label', { className: 'agy-lab-check' }, box, effort.charAt(0).toUpperCase() + effort.slice(1)) };
      });
      const resetBtn = btn(txt('恢复自动识别', 'Auto-detect'), () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
        await api.setEfforts(row.id, null);
        await renderConnections();
        statusEl.textContent = txt(`${row.model} 的推理档位已恢复自动识别，重启 Lab 后生效。`, `${row.model} reasoning levels reset to auto (restart to apply).`);
      }), 'ghost', { hidden: !row.customEfforts });
      const pop = el('div', { className: 'agy-lab-efforts-pop' }, ...boxes.map(b => b.node), resetBtn);
      pop.addEventListener('change', () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
        const chosen = boxes.filter(b => b.box.checked).map(b => b.box.value);
        try { await api.setEfforts(row.id, chosen); }
        catch (error) { await renderConnections(); throw error; }
        describe(chosen.length);
        resetBtn.hidden = false;
        statusEl.textContent = txt(`${row.model} 的推理档位已更新，重启 Lab 后生效。`, `${row.model} reasoning levels updated (restart to apply).`);
      }));
      return el('details', { className: 'agy-lab-efforts' }, summary, pop);
    }

    async function renderConnections() {
      if (destroyed) return;
      const rows = await api.list();
      emptyEl.hidden = rows.length > 0;
      listEl.replaceChildren(...rows.map(row => {
        const runTest = mode => void runBusy(txt(`正在测试 ${row.model}…`, `Testing ${row.model}…`), async () => {
          const result = await api.test(row.id, mode).finally(() => { if (row.authType === 'siwc') return refreshSiwcAvailability(); });
          statusEl.textContent = `${row.model}：${result}`;
        });
        const controls = el('div', { className: 'agy-lab-model-controls' });
        for (const speed of row.speedOptions || []) controls.append(speedControl(row, speed, runTest));
        if (row.wireApiChoosable) controls.append(wireApiControl(row));
        controls.append(
          placementControl(row),
          effortsControl(row),
          contextControl(row),
          el('div', { className: 'agy-lab-model-actions' },
            btn(txt('获取模型', 'Fetch'), () => void useSavedSource(row), 'ghost'),
            btn(txt('测试对话', 'Test chat'), () => runTest('chat'), 'ghost'),
            btn(txt('测试工具', 'Test tools'), () => runTest('tools'), 'ghost')));
        return el('li', { className: 'agy-lab-row agy-lab-row-col' },
          el('div', { className: 'agy-lab-row-between', style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            el('div', { className: 'agy-lab-grow' },
              el('div', { className: 'agy-lab-name' }, row.model),
              el('div', { className: 'agy-lab-sub' }, row.authType === 'siwc' ? `ChatGPT 订阅 · ${row.baseUrl}` : row.baseUrl),
              row.skippedModels?.length > 0 && el('div', { className: 'agy-lab-error-text' }, txt('目录已满，本次未加载：', 'Catalog full, skipped: ') + row.skippedModels.join('、'))),
            btn(txt('移除', 'Remove'), () => void runBusy(txt('正在移除…', 'Removing…'), async () => {
              await api.remove(row.id);
              if (sourceId === row.id) resetSource(false);
              statusEl.textContent = txt(`已移除 ${row.model}`, `Removed ${row.model}`);
              await renderConnections();
            }), 'ghost danger')),
          controls);
      }));
      syncControls();
    }

    async function refreshSiwcAvailability() {
      if (destroyed) return;
      try {
        const list = await api.siwcAccounts();
        hasSiwcSharing = Boolean(list.find(a => a.active)?.sharing);
        syncControls();
      } catch { /* ignore */ }
    }

    baseUrlInput.addEventListener('input', clearModels);
    apiKeyInput.addEventListener('input', clearModels);
    filterInput.addEventListener('input', renderPicker);
    pickerList.addEventListener('change', event => {
      if (event.target?.checked) selectedModels.add(event.target.value);
      else selectedModels.delete(event.target?.value);
      updateSelection();
    });
    selectAllBox.addEventListener('change', () => {
      const checked = selectAllBox.checked;
      for (const m of visibleModels()) {
        if (checked) selectedModels.add(m.id);
        else selectedModels.delete(m.id);
      }
      renderPicker();
    });
    addForm.addEventListener('submit', event => {
      event.preventDefault();
      const input = { ...sourceInput(), models: availableModels.filter(m => selectedModels.has(m.id)) };
      void runBusy(txt('正在添加模型…', 'Adding models…'), async () => {
        const saved = await api.saveDiscovered(input);
        sourceMode = saved[0].authType === 'siwc' ? 'siwc' : 'saved';
        sourceId = saved[0].id;
        baseUrlInput.value = saved[0].baseUrl;
        apiKeyInput.value = '';
        apiKeyInput.placeholder = sourceMode === 'siwc' ? txt('使用 ChatGPT 订阅授权', 'Uses ChatGPT subscription') : txt('使用已保存的密钥', 'Uses saved key');
        selectedModels.clear();
        renderPicker();
        await renderConnections();
        const host = new URL(saved[0].baseUrl);
        const cleartext = host.protocol === 'http:' && !/^(localhost|127\.[\d.]+|\[::1\])$/.test(host.hostname);
        statusEl.textContent = txt(
          `已添加 ${saved.length} 个模型。重启 Antigravity Lab 后生效。`,
          `Added ${saved.length} model(s). Restart Antigravity Lab to apply.`,
        ) + (cleartext ? txt(' 该地址使用未加密 HTTP，凭据与对话在内网明文传输。', ' Unencrypted HTTP sends keys & messages in cleartext.') : '');
      });
    });

    const onDocClick = event => {
      for (const details of listEl.querySelectorAll('.agy-lab-efforts[open]')) {
        if (!details.contains(event.target)) details.open = false;
      }
    };
    document.addEventListener('click', onDocClick);

    void Promise.all([renderConnections(), refreshSiwcAvailability()]).then(() => {
      if (autoFetchSiwc && hasSiwcSharing && !destroyed) void fetchSiwcModels();
    }).catch(e => { if (!destroyed) statusEl.textContent = cleanError(e); });

    return {
      refresh: () => Promise.all([renderConnections(), refreshSiwcAvailability()]),
      fetchSiwcModels,
      destroy() {
        destroyed = true;
        document.removeEventListener('click', onDocClick);
      },
    };
  }

  Object.assign(ui, { mountModelsPanel });
})();
