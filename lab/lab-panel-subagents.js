'use strict';

// Global subagent model policy panel and runtime hydration for AGY Lab.
(function () {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError, makeText } = ui;

  function normalizeModels(list) {
    const seen = new Set();
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      const id = typeof item === 'string' ? item : item?.id;
      if (!id || typeof id !== 'string' || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, label: String(item?.label || id).trim() || id });
    }
    return out;
  }

  // Hydrate enforcement state once per page load even if Settings is never opened.
  const runtimeApi = ui.createLabApi ? ui.createLabApi() : null;
  if (runtimeApi?.subagentModels) {
    Promise.resolve(runtimeApi.subagentModels()).then(snapshot => {
      if (snapshot?.policy) globalThis.__agyLabSubagentModels = snapshot.policy;
    }).catch(() => {});
    runtimeApi.onSubagentModelsChange?.(policy => {
      if (policy) globalThis.__agyLabSubagentModels = policy;
    });
  }

  function mergeModels(available, live) {
    const groups = { official: [], siwc: [], api: [] };
    const byId = new Map();
    const add = (id, label, group, unavailable = false) => {
      if (!id || typeof id !== 'string') return;
      const existing = byId.get(id);
      if (existing) {
        if (label && label !== id) existing.label = label;
        if (group && group !== 'official') existing.group = group;
        if (!unavailable) existing.unavailable = false;
        return;
      }
      const item = {
        id,
        label: String(label || id).trim() || id,
        group: groups[group] ? group : 'api',
        unavailable,
      };
      byId.set(id, item);
      groups[item.group].push(item);
    };
    for (const item of Array.isArray(available) ? available : []) {
      add(item?.id, item?.label, item?.group || 'api', Boolean(item?.unavailable));
    }
    for (const item of Array.isArray(live) ? live : []) {
      if (!item?.id || /^gemini-pro-orchestrator(?:-|$)/.test(item.id)) continue;
      const guessed = item.id.startsWith('agy-ext-') ? 'api' : 'official';
      add(item.id, item.label, guessed, false);
    }
    return { byId, groups };
  }

  function mountSubagentModelsPanel(container, { api = ui.createLabApi(), lang = 'zh-CN' } = {}) {
    if (!api) return { destroy() {}, refresh() {} };
    const txt = makeText(lang);
    let destroyed = false;
    let busy = false;
    let savedPolicy = { enabled: false, allowInherit: false, models: [] };
    let availableModels = [];
    let selected = new Set();
    let enabled = false;
    let allowInherit = false;
    let filterText = '';

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack', dataset: { testid: 'agy-lab-subagent-models-panel' } });
    const statusEl = el('div', { className: 'agy-lab-status agy-lab-grow', role: 'status' });

    const enableBox = el('input', {
      type: 'checkbox',
      'data-testid': 'agy-lab-subagent-enable',
      'aria-label': txt('启用子代理模型限制', 'Enable subagent model policy'),
    });
    const inheritBox = el('input', {
      type: 'checkbox',
      'data-testid': 'agy-lab-subagent-inherit',
    });
    const searchInput = el('input', {
      className: 'agy-lab-input',
      type: 'search',
      style: { flex: '1' },
      placeholder: txt('筛选模型', 'Filter models'),
      'aria-label': txt('筛选模型', 'Filter models'),
    });
    const countSpan = el('span', { className: 'agy-lab-grow agy-lab-muted' });
    const clearBtn = btn(txt('清空', 'Clear'), () => {
      selected.clear();
      render();
    }, 'ghost', { disabled: true });
    const modelList = el('div', { className: 'agy-lab-picker-list agy-lab-subagent-model-list', role: 'group' });
    const saveBtn = el('button', { type: 'submit', className: 'agy-lab-btn primary', disabled: true }, txt('保存', 'Save'));

    const inheritRow = el('label', { className: 'agy-lab-check', 'data-testid': 'agy-lab-subagent-inherit-row' },
      inheritBox, txt('允许跟随主代理 (inherit)', 'Allow inherit parent model'));

    const bodyEl = el('div', { className: 'agy-lab-divider', dataset: { testid: 'agy-lab-subagent-body' } },
      el('div', { className: 'agy-lab-row' }, inheritRow),
      el('div', { className: 'agy-lab-row' }, searchInput, countSpan, clearBtn),
      modelList);

    const footerRow = el('div', { className: 'agy-lab-row agy-lab-divider', dataset: { testid: 'agy-lab-subagent-footer' } },
      statusEl, saveBtn);

    const form = el('form', {
      onSubmit: event => {
        event.preventDefault();
        void handleSave();
      },
    },
      el('div', { className: 'agy-lab-card-head' },
        el('h2', { className: 'agy-lab-card-title' }, txt('子代理模型限制', 'Subagent Model Policy')),
        el('label', { className: 'agy-lab-check' }, enableBox, txt('启用', 'Enable'))),
      bodyEl,
      footerRow);

    const card = el('section', { className: 'agy-lab-card' }, form);
    root.append(card);
    container.replaceChildren(root);

    function isDirty() {
      if (enabled !== savedPolicy.enabled || allowInherit !== savedPolicy.allowInherit) return true;
      const savedIds = new Set(savedPolicy.models.map(m => m.id));
      if (selected.size !== savedIds.size) return true;
      for (const id of selected) if (!savedIds.has(id)) return true;
      return false;
    }

    function renderFooter(dirty) {
      footerRow.hidden = !enabled && !dirty && !statusEl.textContent;
    }

    function syncControls() {
      const dirty = isDirty();
      bodyEl.hidden = !enabled;
      renderFooter(dirty);
      enableBox.checked = enabled;
      enableBox.disabled = busy;
      inheritBox.checked = allowInherit;
      inheritBox.disabled = busy;
      searchInput.disabled = busy;
      modelList.inert = busy;
      clearBtn.disabled = busy || selected.size === 0;
      countSpan.textContent = txt(`已选 ${selected.size} 个模型`, `${selected.size} selected`);
      saveBtn.disabled = busy || !dirty;
    }

    function renderModels() {
      const liveList = Array.isArray(globalThis.__agyLabLiveModels) ? globalThis.__agyLabLiveModels : [];
      const merged = mergeModels(availableModels, liveList);
      // Ensure saved models that are missing from both catalogue and live list appear checked with an unavailable badge.
      for (const model of savedPolicy.models) {
        if (!merged.byId.has(model.id)) {
          const item = { id: model.id, label: model.label || model.id, group: 'api', unavailable: true };
          merged.byId.set(model.id, item);
          merged.groups.api.push(item);
        }
      }

      const q = filterText.toLowerCase().trim();
      const groupMeta = [
        ['official', txt('官方模型', 'Official')],
        ['siwc', txt('ChatGPT 订阅', 'ChatGPT Subscription')],
        ['api', txt('API 接入', 'API Access')],
      ];
      modelList.replaceChildren();
      let shown = 0;
      for (const [key, title] of groupMeta) {
        const items = (merged.groups[key] || []).filter(item =>
          !q || `${item.id} ${item.label}`.toLowerCase().includes(q));
        if (!items.length) continue;
        const header = el('div', { className: 'agy-lab-muted', style: { padding: '6px 12px 2px', fontSize: '11px', fontWeight: '600' } }, title);
        modelList.append(header);
        for (const item of items) {
          shown++;
          const box = el('input', {
            type: 'checkbox',
            checked: selected.has(item.id),
            dataset: { modelId: item.id },
            'aria-label': item.label,
            onChange: event => {
              if (event.target.checked) selected.add(item.id);
              else selected.delete(item.id);
              syncControls();
            },
          });
          const label = el('label', { className: 'agy-lab-check agy-lab-grow', style: { cursor: 'pointer', minWidth: '0' } },
            box,
            el('span', { className: 'truncate', title: item.id }, item.label),
            item.unavailable && el('span', { className: 'agy-lab-badge', style: { fontSize: '11px' } }, txt('不可用', 'Unavailable')));
          modelList.append(el('div', { className: 'agy-lab-row', style: { padding: '3px 12px' } }, label));
        }
      }
      if (!shown) {
        modelList.append(el('div', { className: 'agy-lab-row agy-lab-muted', style: { padding: '12px' } },
          txt('没有可用的模型', 'No models available')));
      }
      syncControls();
    }

    function render() {
      renderModels();
    }

    function applySnapshot(snapshot) {
      if (destroyed || !snapshot) return;
      if (snapshot.policy) {
        savedPolicy = {
          enabled: snapshot.policy.enabled === true,
          allowInherit: snapshot.policy.allowInherit === true,
          models: normalizeModels(snapshot.policy.models),
        };
        enabled = savedPolicy.enabled;
        allowInherit = savedPolicy.allowInherit;
        selected = new Set(savedPolicy.models.map(m => m.id));
        globalThis.__agyLabSubagentModels = savedPolicy;
      }
      if (Array.isArray(snapshot.availableModels)) {
        availableModels = snapshot.availableModels;
      }
      render();
    }

    async function refresh() {
      if (!api.subagentModels) return;
      try {
        applySnapshot(await api.subagentModels());
      } catch (error) {
        if (!destroyed) {
          statusEl.textContent = cleanError(error);
          syncControls();
        }
      }
    }

    async function handleSave() {
      if (busy || destroyed) return;
      const candidates = [...selected];
      if (enabled && !allowInherit && !candidates.length) {
        statusEl.textContent = txt(
          '启用子代理模型限制时，请至少勾选一个模型或开启「允许跟随主代理」。',
          'Select at least one model or allow inherit when enabling the policy.');
        return;
      }
      busy = true;
      statusEl.textContent = txt('正在保存…', 'Saving…');
      syncControls();
      const known = new Map();
      for (const m of availableModels) known.set(m.id, m);
      for (const m of globalThis.__agyLabLiveModels || []) if (!known.has(m.id)) known.set(m.id, m);
      for (const m of savedPolicy.models) if (!known.has(m.id)) known.set(m.id, m);
      const models = candidates.map(id => ({ id, label: String(known.get(id)?.label || id) }));
      try {
        const snapshot = await api.setSubagentModels({ enabled, allowInherit, models });
        applySnapshot(snapshot);
        statusEl.textContent = txt('已保存，下次发消息生效。', 'Saved. Applies on the next turn.');
      } catch (error) {
        statusEl.textContent = cleanError(error);
      } finally {
        busy = false;
        if (!destroyed) syncControls();
      }
    }

    enableBox.addEventListener('change', () => {
      enabled = enableBox.checked;
      statusEl.textContent = '';
      syncControls();
    });
    inheritBox.addEventListener('change', () => {
      allowInherit = inheritBox.checked;
      statusEl.textContent = '';
      syncControls();
    });
    searchInput.addEventListener('input', () => {
      filterText = searchInput.value;
      renderModels();
    });

    const onLiveChange = () => renderModels();
    const offPolicyChange = api.onSubagentModelsChange?.(policy => {
      if (!policy || destroyed) return;
      globalThis.__agyLabSubagentModels = policy;
      if (!busy) {
        savedPolicy = {
          enabled: policy.enabled === true,
          allowInherit: policy.allowInherit === true,
          models: normalizeModels(policy.models),
        };
        enabled = savedPolicy.enabled;
        allowInherit = savedPolicy.allowInherit;
        selected = new Set(savedPolicy.models.map(m => m.id));
        render();
      }
    });
    window.addEventListener?.('agy-lab-live-models-changed', onLiveChange);

    void refresh();

    return {
      refresh,
      destroy() {
        destroyed = true;
        window.removeEventListener?.('agy-lab-live-models-changed', onLiveChange);
        if (typeof offPolicyChange === 'function') offPolicyChange();
      },
    };
  }

  Object.assign(ui, { mountSubagentModelsPanel });
})();
