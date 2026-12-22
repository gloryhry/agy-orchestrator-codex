'use strict';

// Shared third-party & ChatGPT subscription model connections UI module.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError, makeText } = ui;

  const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const API_FORMATS = [
    ['chat', 'OpenAI Chat'],
    ['responses', 'OpenAI Responses'],
    ['anthropic', 'Claude (Anthropic)'],
    ['gemini', 'Google Gemini'],
  ];
  const BASE_URL_PLACEHOLDERS = {
    chat: 'http://127.0.0.1:1234/v1',
    responses: 'https://api.example.com/v1',
    anthropic: 'https://api.anthropic.com/v1',
    gemini: 'https://generativelanguage.googleapis.com/v1beta',
  };
  const FORMAT_DESCRIPTIONS = {
    chat: 'Chat Completions',
    responses: 'Responses',
    anthropic: 'Anthropic Messages',
    gemini: 'Gemini API',
  };

  function detectFormat(urlText) {
    try {
      const url = new URL(urlText.trim());
      const host = url.hostname.toLowerCase();
      if (host === 'anthropic.com' || host.endsWith('.anthropic.com')) return 'anthropic';
      if (host === 'generativelanguage.googleapis.com') {
        const path = url.pathname.replace(/\/+$/, '').toLowerCase();
        if (!/(?:^|\/)openai(?:\/|$)/.test(path)) return 'gemini';
      }
    } catch { /* ignore malformed URL while typing */ }
    return undefined;
  }

  function mountModelsPanel(container, { api = ui.createLabApi(), lang = 'zh-CN', scope = 'all', autoFetchSiwc = false, getSiwcAccountId } = {}) {
    if (!api) return { destroy() {}, refresh() {}, fetchSiwcModels() {} };
    const txt = makeText(lang);
    const subscriptionOnly = scope === 'siwc';
    const matchesScope = row => scope === 'all' || (row.authType === 'siwc') === subscriptionOnly;
    let destroyed = false;
    let busy = false;
    let sourceId;
    let sourceMode = subscriptionOnly ? 'siwc' : 'custom';
    let savedCount = 0;
    let hasSiwcSharing = false;
    let savedApiModels = new Set();
    let availableModels = [];
    let discoverSeq = 0;
    let discoveredSiwcAccountId;
    let accountLocked = false;
    let wireApiTouched = false;
    let manualOpen = false;
    const selectedModels = new Set();

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack', dataset: { testid: 'agy-lab-models-panel' } });
    const statusEl = el('div', { className: 'agy-lab-status', role: 'status' });

    const listEl = el('ul', { className: subscriptionOnly ? 'agy-lab-list' : 'agy-lab-list agy-lab-divider', hidden: true });
    const titleEl = el('h2', { className: 'agy-lab-section-title' }, txt('API 接入', 'API Access'));

    const wireApiSelect = el('select', {
      className: 'agy-lab-select',
      disabled: busy,
      'aria-label': txt('接口格式', 'API Format'),
    });
    for (const [value, label] of API_FORMATS) wireApiSelect.append(new Option(label, value));
    wireApiSelect.value = 'chat';

    const baseUrlInput = el('input', {
      className: 'agy-lab-input',
      type: 'url',
      required: true,
      placeholder: BASE_URL_PLACEHOLDERS.chat,
    });
    const apiKeyInput = el('input', {
      className: 'agy-lab-input',
      type: 'password',
      autocomplete: 'off',
      placeholder: txt('本机模型可留空', 'Optional for local servers'),
    });
    const manualIdInput = el('input', {
      className: 'agy-lab-input',
      type: 'text',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: txt('例如 claude-sonnet-4-5 / gemini-2.5-pro', 'e.g. claude-sonnet-4-5 / gemini-2.5-pro'),
      'aria-label': txt('模型 ID', 'Model ID'),
    });
    const manualAddBtn = btn(txt('添加', 'Add'), () => void addManualModel(), '', { disabled: true });
    const manualRow = el('div', {
      className: 'agy-lab-row agy-lab-field',
      hidden: true,
      dataset: { testid: 'agy-lab-manual-model' },
    }, el('span', null, txt('模型 ID', 'Model ID')), manualIdInput, manualAddBtn);
    const manualToggleBtn = btn(txt('手动添加', 'Add manually'), () => {
      manualOpen = !manualOpen;
      manualRow.hidden = !manualOpen;
      manualToggleBtn.setAttribute('aria-expanded', String(manualOpen));
      if (manualOpen) manualIdInput.focus();
      syncControls();
    }, 'ghost', { hidden: scope === 'siwc', 'aria-expanded': 'false' });
    const newSourceBtn = btn(txt('使用新服务', 'New endpoint'), () => resetSource(true), 'ghost', { hidden: true });
    const siwcFetchBtn = btn(txt('获取 ChatGPT 订阅模型', 'Fetch ChatGPT models'), () => void fetchSiwcModels(), '', { hidden: true });
    const closePickerBtn = btn(txt('关闭', 'Close'), () => {
      if (sourceMode === 'siwc') resetSource();
      else clearModels();
    }, 'ghost');
    const fetchBtn = btn(txt('获取模型', 'Fetch models'), null, 'primary', { type: 'submit' });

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
    const pickerCard = el('div', {
      className: subscriptionOnly ? 'agy-lab-card' : 'agy-lab-divider',
      hidden: true, dataset: { testid: 'agy-lab-model-picker' },
    },
      el('div', { className: 'agy-lab-row' },
        el('label', { className: 'agy-lab-check' }, selectAllBox, txt('全选', 'All')),
        filterInput),
      pickerList,
      el('div', { className: 'agy-lab-row' }, countSpan, closePickerBtn, saveBtn));

    const fetchForm = el('form', null,
      el('label', { className: 'agy-lab-row agy-lab-field' },
        el('span', null, txt('接口格式', 'API Format')), wireApiSelect),
      el('label', { className: 'agy-lab-row agy-lab-field' },
        el('span', null, txt('接口根地址', 'Base URL')), baseUrlInput),
      el('label', { className: 'agy-lab-row agy-lab-field' },
        el('span', null, 'API Key'), apiKeyInput),
      manualRow,
      el('div', { className: 'agy-lab-row', style: { justifyContent: 'flex-end', flexWrap: 'wrap' } },
        newSourceBtn, manualToggleBtn, scope === 'all' && siwcFetchBtn, fetchBtn));
    const pickerForm = el('form', { hidden: true }, pickerCard);
    const savedCard = subscriptionOnly ? el('div', { className: 'agy-lab-card', hidden: true }, listEl) : null;
    if (subscriptionOnly) root.append(savedCard, pickerForm);
    else root.append(el('div', { className: 'agy-lab-section-head' }, titleEl), el('div', { className: 'agy-lab-card' }, fetchForm, pickerForm, listEl));

    const reviewEnabled = !subscriptionOnly && typeof api.autoReviewGet === 'function';
    const review = { config: { mode: 'default' }, saved: { mode: 'default' }, error: '', rows: [], accounts: [], ready: false };
    const reviewMode = el('select', { className: 'agy-lab-select', 'aria-label': txt('审查模型', 'Review model') });
    reviewMode.append(new Option(txt('原版默认', 'Default'), 'default'),
      new Option(txt('ChatGPT 订阅', 'ChatGPT subscription'), 'chatgpt'),
      new Option(txt('第三方 API 模型', 'Third-party API model'), 'connection'));
    const reviewAccount = el('select', { className: 'agy-lab-select', 'aria-label': txt('ChatGPT 账号', 'ChatGPT account') });
    const reviewConnection = el('select', { className: 'agy-lab-select', 'aria-label': txt('第三方模型', 'Third-party model') });
    const reviewEffort = el('select', { className: 'agy-lab-select', 'aria-label': txt('推理强度', 'Reasoning effort') });
    const reviewNote = el('div', { className: 'agy-lab-sub' });
    const reviewTestBtn = btn(txt('测试审查模型', 'Test review model'), () => void testReview(), 'ghost');
    const reviewField = (label, control) => el('label', { className: 'agy-lab-row agy-lab-field' }, el('span', null, label), control);
    const reviewAccountRow = reviewField(txt('账号', 'Account'), reviewAccount);
    const reviewConnectionRow = reviewField(txt('模型', 'Model'), reviewConnection);
    const reviewEffortRow = reviewField(txt('推理强度', 'Effort'), reviewEffort);
    const reviewSection = reviewEnabled ? el('div', { dataset: { testid: 'agy-lab-auto-review-section' } },
      el('div', { className: 'agy-lab-section-head' },
        el('h2', { className: 'agy-lab-section-title' }, txt('Auto 权限审查模型', 'Auto Permission Review'))),
      el('div', { className: 'agy-lab-card' },
        reviewField(txt('审查方式', 'Reviewer'), reviewMode),
        reviewAccountRow, reviewConnectionRow, reviewEffortRow, reviewNote,
        el('div', { className: 'agy-lab-row', style: { justifyContent: 'flex-end' } }, reviewTestBtn))) : null;
    if (reviewSection) root.append(reviewSection);

    function reviewLabel(account) { return account.account?.email || account.account?.name || txt('ChatGPT 账号', 'ChatGPT account'); }
    function reviewHost(baseUrl) { try { return new URL(baseUrl).host; } catch { return baseUrl; } }
    function reviewConnections() { return review.rows.filter(row => row.authType !== 'siwc'); }
    function chosenReviewConnection() { return reviewConnections().find(row => row.id === review.config.connectionId); }
    function chosenReviewAccount() {
      const { accountId } = review.config;
      return accountId ? review.accounts.find(a => a.id === accountId) : review.accounts.find(a => a.active);
    }
    function disabledOption(text, value) { const option = new Option(text, value); option.disabled = true; return option; }

    function renderReview() {
      if (!reviewEnabled || destroyed) return;
      const config = review.config;
      reviewMode.replaceChildren(
        ...(review.error ? [disabledOption(txt('配置损坏（请选择以修复）', 'Corrupt config (choose to fix)'), '')] : []),
        new Option(txt('原版默认', 'Default'), 'default'),
        new Option(txt('ChatGPT 订阅', 'ChatGPT subscription'), 'chatgpt'),
        new Option(txt('第三方 API 模型', 'Third-party API model'), 'connection'),
      );
      reviewMode.value = review.error ? '' : config.mode;
      reviewAccountRow.hidden = config.mode !== 'chatgpt';
      reviewConnectionRow.hidden = config.mode !== 'connection';
      reviewEffortRow.hidden = config.mode === 'default';

      const active = review.accounts.find(a => a.active);
      const activeSuffix = active ? ` · ${reviewLabel(active)}` : '';
      const accountOptions = [new Option(txt(`跟随当前活动账号${activeSuffix}`, `Follow active account${activeSuffix}`), ''),
        ...review.accounts.map(a => new Option(reviewLabel(a), a.id))];
      if (config.accountId && !review.accounts.some(a => a.id === config.accountId)) {
        accountOptions.push(disabledOption(txt('已移除的账号', 'Removed account'), config.accountId));
      }
      reviewAccount.replaceChildren(...accountOptions);
      reviewAccount.value = config.accountId || '';

      const connections = reviewConnections();
      const connectionOptions = [disabledOption(connections.length
        ? txt('请选择第三方模型', 'Choose a third-party model')
        : txt('请先添加第三方 API 模型', 'Add a third-party API model first'), ''),
        ...connections.map(row => new Option(
          `${row.model} · ${reviewHost(row.baseUrl)}${row.reviewOnly ? txt(' [仅审查]', ' [Review only]') : ''}`, row.id))];
      if (config.connectionId && !connections.some(row => row.id === config.connectionId)) {
        connectionOptions.push(disabledOption(txt('已移除的连接', 'Removed connection'), config.connectionId));
      }
      reviewConnection.replaceChildren(...connectionOptions);
      reviewConnection.value = config.connectionId || '';

      const efforts = config.mode === 'chatgpt' ? ['low', 'medium', 'high', 'xhigh'] : chosenReviewConnection()?.efforts || [];
      const choices = [...new Set([...efforts, ...(config.effort ? [config.effort] : [])])];
      reviewEffort.replaceChildren(new Option(txt('默认（不指定）', 'Default (unset)'), ''), ...choices.map(e => new Option(e, e)));
      reviewEffort.value = config.effort || '';

      let warning = review.error;
      if (!warning && config.mode === 'chatgpt') {
        const account = chosenReviewAccount();
        if (!account) warning = txt('所选 ChatGPT 账号不可用。请登录或重新选择；不会自动回退模型，审查失败时需手动确认。',
          'The selected ChatGPT account is unavailable. Sign in or choose another; there is no fallback, so failed reviews need manual approval.');
        else if (account.status !== 'connected' || !account.sharing) warning = txt('所选账号需要重新登录或授权订阅共享；审查失败时需手动确认。',
          'The selected account needs to sign in again or allow subscription sharing; failed reviews need manual approval.');
      }
      if (!warning && config.mode === 'connection' && !chosenReviewConnection()) {
        warning = config.connectionId
          ? txt('指定连接已移除，请重新选择。不会自动回退模型，审查失败时需手动确认。',
            'The chosen connection was removed. Choose another; there is no fallback, so failed reviews need manual approval.')
          : txt('请先添加并选择第三方 API 模型。选择后才会保存；当前仍使用原来的审查配置。',
            'Add and choose a third-party API model. Nothing is saved until you choose; the previous review setting stays active.');
      }
      reviewNote.className = warning ? 'agy-lab-error-text' : 'agy-lab-sub';
      reviewNote.textContent = warning || (config.mode === 'default'
        ? txt('保持原版审查流程（CLI 本地模式可能使用当前对话模型）。', 'Keeps the original review flow (CLI local mode may use the current chat model).')
        : txt('保存后下次 Auto 审查立即生效。测试会发起模型请求，可能消耗订阅额度或产生 API 费用；失败时请手动确认，不自动回退。',
          'Applies to the next Auto review once saved. Testing sends a model request that may use quota or incur API charges; failures need manual approval, with no fallback.'));
      for (const control of [reviewMode, reviewAccount, reviewConnection, reviewEffort]) control.disabled = !review.ready || busy;
      reviewTestBtn.disabled = !review.ready || busy || Boolean(review.error) || config.mode === 'default' ||
        (config.mode === 'connection' && !chosenReviewConnection()) || (config.mode === 'chatgpt' && !chosenReviewAccount());
    }

    async function saveReview(next) {
      review.config = next;
      review.error = '';
      renderReview();
      if (next.mode === 'connection' && !chosenReviewConnection()) return;
      await runBusy(txt('正在保存 Auto 审查模型…', 'Saving Auto review model…'), async () => {
        try {
          review.config = review.saved = await api.autoReviewSet(next);
          setStatus(txt('Auto 权限审查模型已保存，下次审查立即生效，无需重启。', 'Auto review model saved; it applies to the next review without a restart.'));
        } catch (error) {
          review.config = review.saved;
          throw error;
        } finally { renderReview(); }
      });
    }

    async function loadReviewAccounts() {
      if (typeof api.siwcAccounts !== 'function') return;
      try { review.accounts = await api.siwcAccounts(); } catch { review.accounts = []; }
      renderReview();
    }

    function testReview() {
      return runBusy(txt('正在测试 Auto 审查模型…', 'Testing Auto review model…'), async () => {
        try { setStatus(await api.autoReviewTest()); }
        finally { if (review.config.mode === 'chatgpt') await loadReviewAccounts(); }
      });
    }

    async function loadReview() {
      if (!reviewEnabled) return;
      try {
        const [state, accounts] = await Promise.all([api.autoReviewGet(),
          typeof api.siwcAccounts === 'function' ? api.siwcAccounts().catch(() => []) : []]);
        if (destroyed) return;
        review.config = review.saved = state?.config || { mode: 'default' };
        review.error = state?.error || '';
        review.accounts = accounts || [];
        review.ready = true;
      } catch (error) {
        review.ready = false;
        review.error = cleanError(error);
      }
      renderReview();
    }

    if (reviewEnabled) {
      reviewMode.addEventListener('change', () => {
        const mode = reviewMode.value;
        if (!mode) return;
        void saveReview(mode === 'chatgpt' ? { mode, accountId: null, effort: null }
          : mode === 'connection' ? { mode, connectionId: '', effort: null } : { mode });
      });
      reviewAccount.addEventListener('change', () => void saveReview({ ...review.config, accountId: reviewAccount.value || null }));
      reviewConnection.addEventListener('change', () => void saveReview({ mode: 'connection', connectionId: reviewConnection.value, effort: null }));
      reviewEffort.addEventListener('change', () => void saveReview({ ...review.config, effort: reviewEffort.value || null }));
    }
    const compactEnabled = !subscriptionOnly && typeof api.compactGet === 'function';
    const COMPACT_DEFAULTS = { mode: 'default', autoCompactEnabled: false, autoCompactThreshold: 100 };
    const compact = { config: { ...COMPACT_DEFAULTS }, saved: { ...COMPACT_DEFAULTS }, error: '', rows: [], accounts: [], ready: false };
    const compactMode = el('select', { className: 'agy-lab-select', 'aria-label': txt('Compact 模型', 'Compact model') });
    const compactConnection = el('select', { className: 'agy-lab-select', 'aria-label': txt('已保存模型', 'Saved model') });
    const compactAccount = el('select', { className: 'agy-lab-select', 'aria-label': txt('ChatGPT 账号', 'ChatGPT account') });
    const compactEffort = el('select', { className: 'agy-lab-select', 'aria-label': txt('推理强度', 'Reasoning effort') });
    const compactAuto = el('input', { type: 'checkbox', 'aria-label': txt('达到轮次自动 Compact', 'Auto Compact at round limit') });
    const compactThreshold = el('input', {
      className: 'agy-lab-input compact', type: 'number', min: '1', max: '10000', step: '1',
      'aria-label': txt('每模型触发轮次', 'Rounds per model'),
    });
    const compactNote = el('div', { className: 'agy-lab-sub' });
    const compactTestBtn = btn(txt('测试 Compact 模型', 'Test Compact model'), () => void testCompact(), 'ghost');
    const compactConnectionRow = reviewField(txt('模型', 'Model'), compactConnection);
    const compactAccountRow = reviewField(txt('账号', 'Account'), compactAccount);
    const compactEffortRow = reviewField(txt('推理强度', 'Effort'), compactEffort);
    const compactSection = compactEnabled ? el('div', { dataset: { testid: 'agy-lab-compact-section' } },
      el('div', { className: 'agy-lab-section-head' },
        el('h2', { className: 'agy-lab-section-title' }, txt('上下文 Compact', 'Context Compact'))),
      el('div', { className: 'agy-lab-card' },
        reviewField(txt('Compact 模型', 'Compact model'), compactMode),
        compactConnectionRow, compactAccountRow, compactEffortRow,
        el('div', { className: 'agy-lab-row', style: { justifyContent: 'flex-end' } }, compactTestBtn),
        el('div', { className: 'agy-lab-row agy-lab-field' },
          el('label', { className: 'agy-lab-check' }, compactAuto, txt('达到轮次自动 Compact', 'Auto Compact at round limit')),
          el('label', { className: 'agy-lab-context' }, txt('每模型轮次', 'Rounds per model'), compactThreshold)),
        compactNote)) : null;
    if (compactSection) root.append(compactSection);
    root.append(statusEl);

    function compactRowLabel(row) {
      return row.authType === 'siwc'
        ? `${row.model} · ${txt('ChatGPT 订阅', 'ChatGPT subscription')}`
        : `${row.model} · ${reviewHost(row.baseUrl)}${row.reviewOnly ? txt(' [仅审查]', ' [Review only]') : ''}`;
    }
    function chosenCompactConnection(config = compact.config) {
      return compact.rows.find(row => row.id === config.connectionId);
    }
    function chosenCompactAccount() {
      const { accountId } = compact.config;
      return accountId ? compact.accounts.find(a => a.id === accountId) : compact.accounts.find(a => a.active);
    }
    function compactAutoFields(source = compact.config) {
      return { autoCompactEnabled: Boolean(source.autoCompactEnabled), autoCompactThreshold: source.autoCompactThreshold ?? 100 };
    }
    // Model fields the backend accepts: an unfinished connection pick keeps the saved model.
    function compactModelFields() {
      const config = compact.config.mode === 'connection' && !chosenCompactConnection() ? compact.saved : compact.config;
      if (config.mode !== 'connection') return { mode: 'default' };
      return { mode: 'connection', connectionId: config.connectionId, accountId: config.accountId ?? null, effort: config.effort ?? null };
    }

    function renderCompact() {
      if (!compactEnabled || destroyed) return;
      const config = compact.config;
      compactMode.replaceChildren(
        ...(compact.error ? [disabledOption(txt('配置损坏（请选择以修复）', 'Corrupt config (choose to fix)'), '')] : []),
        new Option(txt('原版默认', 'Default'), 'default'),
        new Option(txt('指定已保存模型', 'Saved model'), 'connection'),
      );
      compactMode.value = compact.error ? '' : config.mode;
      const chosen = chosenCompactConnection();
      compactConnectionRow.hidden = config.mode !== 'connection';
      compactAccountRow.hidden = config.mode !== 'connection' || chosen?.authType !== 'siwc';
      compactEffortRow.hidden = config.mode !== 'connection';

      const connectionOptions = [disabledOption(compact.rows.length
        ? txt('请选择已保存模型', 'Choose a saved model')
        : txt('请先添加第三方 API 或 ChatGPT 订阅模型', 'Add a third-party API or ChatGPT model first'), ''),
        ...compact.rows.map(row => new Option(compactRowLabel(row), row.id))];
      if (config.connectionId && !chosen) connectionOptions.push(disabledOption(txt('已移除的连接', 'Removed connection'), config.connectionId));
      compactConnection.replaceChildren(...connectionOptions);
      compactConnection.value = config.connectionId || '';

      const active = compact.accounts.find(a => a.active);
      const activeSuffix = active ? ` · ${reviewLabel(active)}` : '';
      const accountOptions = [new Option(txt(`跟随当前活动账号${activeSuffix}`, `Follow active account${activeSuffix}`), ''),
        ...compact.accounts.map(a => new Option(reviewLabel(a), a.id))];
      if (config.accountId && !compact.accounts.some(a => a.id === config.accountId)) {
        accountOptions.push(disabledOption(txt('已移除的账号', 'Removed account'), config.accountId));
      }
      compactAccount.replaceChildren(...accountOptions);
      compactAccount.value = config.accountId || '';

      const choices = [...new Set([...(chosen?.efforts || []), ...(config.effort ? [config.effort] : [])])];
      compactEffort.replaceChildren(new Option(txt('默认（不指定）', 'Default (unset)'), ''), ...choices.map(e => new Option(e, e)));
      compactEffort.value = config.effort || '';
      compactAuto.checked = Boolean(config.autoCompactEnabled);
      compactThreshold.value = String(config.autoCompactThreshold ?? 100);

      let warning = compact.error;
      if (!warning && config.mode === 'connection' && !chosen) {
        warning = config.connectionId
          ? txt('指定连接已移除，请重新选择；在此之前 Compact 会回退到原模型。', 'The chosen connection was removed. Choose another; until then Compact falls back to the original model.')
          : txt('请选择已保存模型。选择后才会保存；当前仍使用原来的 Compact 配置。', 'Choose a saved model. Nothing is saved until you choose; the previous Compact setting stays active.');
      }
      if (!warning && config.mode === 'connection' && chosen?.authType === 'siwc') {
        const account = chosenCompactAccount();
        if (!account) warning = txt('所选 ChatGPT 账号不可用，Compact 会回退到原模型。', 'The selected ChatGPT account is unavailable; Compact falls back to the original model.');
        else if (account.status !== 'connected' || !account.sharing) warning = txt('所选账号需要重新登录或授权订阅共享，否则 Compact 会回退到原模型。', 'The selected account needs to sign in again or allow subscription sharing; otherwise Compact falls back to the original model.');
      }
      compactNote.className = warning ? 'agy-lab-error-text' : 'agy-lab-sub';
      compactNote.textContent = warning || [
        config.mode === 'default'
          ? txt('Compact 摘要使用原版默认模型。', 'Compact summaries use the original default model.')
          : txt('Compact 摘要改用所选模型；该模型在返回响应前失败时回退到原模型。测试会消耗额度或产生 API 费用。', 'Compact summaries use the chosen model; if it fails before responding, the original model is used. Testing may use quota or incur API charges.'),
        txt('自动 Compact 按「对话 + 模型」分别计数，每次 Compact 只重置对应模型；触发那一轮宿主与 Powertools 的 token 显示会出现一次峰值，实际服务商用量与额度统计不受影响。',
          'Auto Compact counts each conversation and model separately; a Compact resets only that model. The trigger round shows one token spike in the host and Powertools, while real provider usage and quota stay accurate.'),
      ].join(' ');
      for (const control of [compactMode, compactConnection, compactAccount, compactEffort, compactAuto, compactThreshold]) {
        control.disabled = !compact.ready || busy;
      }
      compactTestBtn.disabled = !compact.ready || busy || Boolean(compact.error) || config.mode === 'default' || !chosen ||
        (chosen.authType === 'siwc' && !chosenCompactAccount());
    }

    async function saveCompact(next, { requireConnection = true } = {}) {
      compact.config = next;
      compact.error = '';
      renderCompact();
      if (requireConnection && next.mode === 'connection' && !chosenCompactConnection(next)) return;
      await runBusy(txt('正在保存 Compact 设置…', 'Saving Compact settings…'), async () => {
        try {
          compact.config = compact.saved = await api.compactSet(next);
          setStatus(txt('Compact 设置已保存，立即生效，无需重启。', 'Compact settings saved; they apply immediately without a restart.'));
        } catch (error) {
          compact.config = compact.saved;
          throw error;
        } finally { renderCompact(); }
      });
    }

    function saveCompactAuto(fields) {
      const next = { ...compactModelFields(), ...compactAutoFields(), ...fields };
      return saveCompact(next, { requireConnection: false });
    }

    async function loadCompactAccounts() {
      if (typeof api.siwcAccounts !== 'function') return;
      try { compact.accounts = await api.siwcAccounts(); } catch { compact.accounts = []; }
      renderCompact();
    }

    function testCompact() {
      return runBusy(txt('正在测试 Compact 模型…', 'Testing Compact model…'), async () => {
        try { setStatus(await api.compactTest()); }
        finally { if (chosenCompactConnection()?.authType === 'siwc') await loadCompactAccounts(); }
      });
    }

    async function loadCompact() {
      if (!compactEnabled) return;
      try {
        const [state, accounts] = await Promise.all([api.compactGet(),
          typeof api.siwcAccounts === 'function' ? api.siwcAccounts().catch(() => []) : []]);
        if (destroyed) return;
        compact.config = compact.saved = { ...COMPACT_DEFAULTS, ...(state?.config || {}) };
        compact.error = state?.error || '';
        compact.accounts = accounts || [];
        compact.ready = true;
      } catch (error) {
        compact.ready = false;
        compact.error = cleanError(error);
      }
      renderCompact();
    }

    if (compactEnabled) {
      compactMode.addEventListener('change', () => {
        const mode = compactMode.value;
        if (!mode) return;
        const auto = compactAutoFields(compact.error ? compact.saved : compact.config);
        void saveCompact(mode === 'connection'
          ? { mode, connectionId: '', accountId: null, effort: null, ...auto }
          : { mode: 'default', ...auto });
      });
      compactConnection.addEventListener('change', () => void saveCompact({
        mode: 'connection', connectionId: compactConnection.value, accountId: null, effort: null, ...compactAutoFields(),
      }));
      compactAccount.addEventListener('change', () => void saveCompact({ ...compact.config, accountId: compactAccount.value || null }));
      compactEffort.addEventListener('change', () => void saveCompact({ ...compact.config, effort: compactEffort.value || null }));
      compactAuto.addEventListener('change', () => void saveCompactAuto({ autoCompactEnabled: compactAuto.checked }));
      compactThreshold.addEventListener('change', () => {
        const value = Number(compactThreshold.value);
        if (!Number.isInteger(value) || value < 1 || value > 10000) {
          compactThreshold.value = String(compact.saved.autoCompactThreshold ?? 100);
          setStatus(txt('自动 Compact 轮次需为 1 至 10000 的整数。', 'Auto Compact rounds must be an integer from 1 to 10000.'));
          return;
        }
        void saveCompactAuto({ autoCompactThreshold: value });
      });
    }
    container.replaceChildren(root);

    function visibleModels() {
      const q = filterInput.value.toLocaleLowerCase().trim();
      return availableModels.filter(m => `${m.id} ${m.displayName || ''}`.toLocaleLowerCase().includes(q));
    }

    function syncVisibility() {
      const hasPicker = availableModels.length > 0;
      pickerCard.hidden = !hasPicker;
      pickerForm.hidden = !hasPicker;
      if (!subscriptionOnly) return;
      savedCard.hidden = savedCount === 0;
      root.hidden = !savedCount && !hasPicker && !statusEl.textContent;
    }

    function setStatus(text) {
      statusEl.textContent = text;
      syncVisibility();
    }

    function syncFormatUi() {
      baseUrlInput.placeholder = BASE_URL_PLACEHOLDERS[wireApiSelect.value] || BASE_URL_PLACEHOLDERS.chat;
    }

    function syncControls() {
      const pickerLocked = busy || (sourceMode === 'siwc' && accountLocked);
      wireApiSelect.disabled = busy || sourceMode !== 'custom';
      baseUrlInput.disabled = busy || sourceMode !== 'custom';
      apiKeyInput.disabled = busy || sourceMode !== 'custom';
      newSourceBtn.hidden = sourceMode === 'custom';
      newSourceBtn.disabled = busy;
      closePickerBtn.disabled = pickerLocked;
      siwcFetchBtn.hidden = !hasSiwcSharing || sourceMode === 'siwc';
      siwcFetchBtn.disabled = busy || accountLocked;
      manualToggleBtn.hidden = scope === 'siwc' || sourceMode === 'siwc';
      manualToggleBtn.disabled = busy;
      manualRow.hidden = !manualOpen || manualToggleBtn.hidden;
      manualToggleBtn.setAttribute('aria-expanded', String(!manualRow.hidden));
      manualIdInput.disabled = busy;
      manualAddBtn.disabled = busy || !manualIdInput.value.trim();
      fetchBtn.disabled = busy || (sourceMode === 'siwc' && (accountLocked || !hasSiwcSharing));
      syncVisibility();
      filterInput.disabled = pickerLocked;
      selectAllBox.disabled = pickerLocked || !visibleModels().length;
      saveBtn.disabled = pickerLocked || !selectedModels.size;
      pickerList.querySelectorAll('input').forEach(node => { node.disabled = pickerLocked; });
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
        const matchSaved = sourceMode === 'saved' && baseUrlInput.value;
        pickerList.replaceChildren(...items.map(model => {
          const box = el('input', { type: 'checkbox', value: model.id, checked: selectedModels.has(model.id), disabled: busy });
          const isSaved = matchSaved && savedApiModels.has(`${baseUrlInput.value}\0${model.id}`);
          return el('label', { className: 'agy-lab-check' },
            box,
            el('span', null, model.displayName || model.id),
            isSaved && el('span', { className: 'agy-lab-pill' }, txt('已添加', 'Added')),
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

    function resetSource(focusInput = false, { clearStatus = true } = {}) {
      sourceMode = subscriptionOnly ? 'siwc' : 'custom';
      sourceId = undefined;
      wireApiTouched = false;
      manualOpen = false;
      wireApiSelect.value = 'chat';
      baseUrlInput.value = '';
      apiKeyInput.value = '';
      apiKeyInput.placeholder = txt('本机模型可留空', 'Optional for local servers');
      manualIdInput.value = '';
      syncFormatUi();
      if (clearStatus) setStatus('');
      clearModels();
      if (focusInput) baseUrlInput.focus();
    }

    function sourceInput() {
      if (sourceMode === 'siwc') return { authType: 'siwc' };
      if (sourceId) return { connectionId: sourceId };
      const wireApi = wireApiSelect.value || 'chat';
      return {
        baseUrl: baseUrlInput.value, apiKey: apiKeyInput.value,
        ...(wireApi !== 'chat' || wireApiTouched ? { wireApi } : {}),
      };
    }

    function savedStatusMessage(saved) {
      const host = new URL(saved[0].baseUrl);
      const cleartext = host.protocol === 'http:' && !/^(localhost|127\.[\d.]+|\[::1\])$/.test(host.hostname);
      return txt(
        `已保存 ${saved.length} 个模型。重启 Antigravity Lab 后刷新模型菜单。`,
        `Saved ${saved.length} model(s). Restart Antigravity Lab to refresh the model menu.`,
      ) + (cleartext ? txt(' 该地址使用未加密 HTTP，凭据与对话在内网明文传输。', ' Unencrypted HTTP sends keys & messages in cleartext.') : '');
    }

    async function runBusy(message, fn) {
      if (busy || destroyed) return;
      busy = true;
      syncControls();
      renderReview();
      renderCompact();
      setStatus(message);
      try { await fn(); }
      catch (error) { setStatus(cleanError(error)); }
      finally {
        busy = false;
        if (!destroyed) { syncControls(); renderReview(); renderCompact(); }
      }
    }

    async function fetchModels() {
      if (busy || destroyed || (sourceMode === 'siwc' && accountLocked)) return;
      if (sourceMode === 'custom' && !baseUrlInput.reportValidity()) return;
      const input = sourceInput();
      const seq = ++discoverSeq;
      const isSiwc = sourceMode === 'siwc';
      const siwcId = isSiwc ? getSiwcAccountId?.() : undefined;
      const stale = () => destroyed || seq !== discoverSeq || (isSiwc && siwcId !== getSiwcAccountId?.());
      discoveredSiwcAccountId = undefined;
      clearModels();
      await runBusy(txt('正在获取模型…', 'Fetching models…'), async () => {
        let models;
        try { models = await api.discover(input).finally(refreshSiwcAvailability); }
        catch (error) { if (stale()) return; throw error; }
        if (stale()) return;
        availableModels = models;
        discoveredSiwcAccountId = siwcId;
        renderPicker();
        setStatus(availableModels.length ? '' : txt('服务未返回可用模型。', 'No models returned by endpoint.'));
      });
    }

    function applySavedSource(row) {
      const isSiwc = row.authType === 'siwc';
      sourceMode = isSiwc ? 'siwc' : 'saved';
      sourceId = isSiwc ? undefined : row.id;
      if (isSiwc) manualOpen = false;
      wireApiTouched = false;
      wireApiSelect.value = row.wireApi || 'chat';
      baseUrlInput.value = row.baseUrl;
      apiKeyInput.value = '';
      apiKeyInput.placeholder = isSiwc
        ? txt('使用 ChatGPT 订阅授权', 'Uses ChatGPT subscription')
        : txt('使用已保存的密钥', 'Uses saved key');
      syncFormatUi();
    }

    async function finishSave(saved) {
      const rows = await renderConnections();
      if (destroyed || !rows) return;
      if (saved[0]?.authType === 'siwc') {
        resetSource(false, { clearStatus: false });
      } else {
        if (saved[0] && (sourceMode !== 'saved' || !sourceId || !rows.some(r => r.id === sourceId))) {
          applySavedSource(saved[0]);
        }
        selectedModels.clear();
        renderPicker();
      }
      setStatus(savedStatusMessage(saved));
    }

    async function addManualModel() {
      const id = manualIdInput.value.trim();
      if (busy || destroyed || !id || sourceMode === 'siwc') return;
      if (sourceMode === 'custom' && !baseUrlInput.reportValidity()) return;
      await runBusy(txt('正在保存模型…', 'Saving model…'), async () => {
        const saved = await api.saveDiscovered({ ...sourceInput(), models: [{ id }], manual: true });
        if (saved === null) return setStatus(txt('已取消，本批更改未保存。', 'Cancelled. No changes saved.'));
        manualIdInput.value = '';
        await finishSave(saved);
      });
    }

    async function fetchSiwcModels({ scrollIntoView = false } = {}) {
      if (busy || destroyed || accountLocked || scope === 'api') return;
      sourceMode = 'siwc';
      sourceId = undefined;
      manualOpen = false;
      wireApiTouched = false;
      wireApiSelect.value = 'chat';
      baseUrlInput.value = 'https://api.openai.com/v1';
      apiKeyInput.value = '';
      apiKeyInput.placeholder = txt('使用 ChatGPT 订阅授权', 'Uses ChatGPT subscription');
      syncFormatUi();
      await fetchModels();
      if (!destroyed && scrollIntoView) (pickerCard.hidden ? statusEl : pickerCard).scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }

    async function useSavedSource(row) {
      applySavedSource(row);
      await fetchModels();
      if (!destroyed) (pickerCard.hidden ? fetchForm : pickerCard).scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }

    function tokenControl({ label, title, tokens, executor = false, onSave, statusText }) {
      const followsPlanner = executor && tokens == null;
      const input = el('input', {
        className: 'agy-lab-input compact',
        type: 'number',
        min: '8',
        max: '10000',
        step: 'any',
        value: followsPlanner ? '' : String(tokens / 1000),
        placeholder: executor ? txt('跟随主模型', 'Use planner') : undefined,
        disabled: busy,
      });
      input.addEventListener('change', () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
        try {
          const reset = executor && !input.value && !input.validity?.badInput;
          const saved = await onSave(reset ? null : Math.round(Number(input.value) * 1000));
          setStatus(statusText(saved, reset));
        } finally { await renderConnections(); }
      }));
      return el('label', { className: 'agy-lab-context', title }, label, input, el('span', {}, 'K'));
    }

    function contextControl(row) {
      return tokenControl({
        label: txt('上下文', 'Ctx'),
        title: txt('上下文大小，重启 Lab 后生效', 'Context window (restart to apply)'),
        tokens: row.contextTokens,
        onSave: tokens => api.setContext(row.id, tokens),
        statusText: saved => txt(
          `${row.model} 的上下文已设为 ${saved.contextTokens / 1000}K，重启 Lab 后生效。`,
          `${row.model} context set to ${saved.contextTokens / 1000}K (restart to apply).`,
        ),
      });
    }

    function orchestratorContextControl(row) {
      return tokenControl({
        label: txt('编排执行', 'Orch Exec'),
        title: txt('单位为 K，留空跟随当前会话的主模型上限，重启 Lab 后生效', 'In K tokens. Leave blank to follow this conversation’s planner. Restart Lab to apply.'),
        tokens: row.orchestratorContextTokens,
        executor: true,
        onSave: tokens => api.setOrchestratorContext(row.id, tokens),
        statusText: (saved, reset) => reset ? txt(
          `${row.model} 的编排执行已恢复跟随当前会话的主模型，重启 Lab 后生效。`,
          `${row.model} execution will use the conversation’s planner window. Restart Lab to apply.`,
        ) : txt(
          `${row.model} 的编排执行上下文已设为 ${saved.orchestratorContextTokens / 1000}K，重启 Lab 后生效。`,
          `${row.model} orchestrator executor context set to ${saved.orchestratorContextTokens / 1000}K (restart to apply).`,
        ),
      });
    }

    function wireApiControl(row) {
      const select = el('select', { className: 'agy-lab-select compact', title: txt('接口格式', 'Wire API'), disabled: busy });
      for (const [val, lbl] of [['chat', 'Chat'], ['responses', 'Responses'], ['anthropic', 'Claude'], ['gemini', 'Gemini']]) {
        select.append(new Option(lbl, val, false, (row.wireApi || 'chat') === val));
      }
      select.value = row.wireApi || 'chat';
      select.addEventListener('change', () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
        const chosen = select.value;
        const description = FORMAT_DESCRIPTIONS[chosen] ?? chosen;
        try {
          await api.setWireApi(row.id, chosen);
          if (sourceId === row.id) {
            wireApiSelect.value = chosen;
            syncFormatUi();
            clearModels();
          }
          setStatus(txt(`${row.model} 改用 ${description} 接口。`, `${row.model} now uses ${description}.`));
        } finally { await renderConnections(); }
      }));
      return select;
    }

    function cacheProfileControl(row) {
      const options = [
        ['auto', txt('缓存：自动', 'Cache: Auto')],
        ['key-only', txt('缓存：仅键', 'Cache: Key only')],
        ['openai', txt('缓存：OpenAI', 'Cache: OpenAI')],
        ['anthropic', txt('缓存：Anthropic', 'Cache: Anthropic (Chat)')],
        ['xai', txt('缓存：xAI', 'Cache: xAI')],
        ['off', txt('缓存：关闭提示', 'Cache: Off (hints)')],
      ];
      const select = el('select', {
        className: 'agy-lab-select compact',
        title: txt(
          '缓存策略（下一次请求生效；Responses 自动模式默认发送 prompt_cache_key 与 session-id 头，关闭提示不关闭服务商自动缓存）',
          'Prompt-cache profile (applies on next request; Responses Auto sends prompt_cache_key and session-id; Off omits optional hints without disabling provider caching)'
        ),
        disabled: busy,
      });
      const current = row.cacheProfile || 'auto';
      for (const [val, lbl] of options) select.append(new Option(lbl, val, false, current === val));
      select.addEventListener('change', () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
        try {
          await api.setCacheProfile(row.id, select.value);
          const chosen = options.find(([val]) => val === select.value)?.[1] || select.value;
          setStatus(txt(`${row.model} 的缓存策略已设为「${chosen}」，下一次请求生效。`, `${row.model} cache profile set to ${chosen} (applies on next request).`));
        } finally { await renderConnections(); }
      }));
      return select;
    }

    function imageControl(row) {
      const box = el('input', { type: 'checkbox', checked: row.supportsImages === true, disabled: busy });
      const label = txt('图片附件', 'Image attachments');
      box.addEventListener('change', () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
        try {
          await api.setImageSupport(row.id, box.checked);
          setStatus(txt('重启 Lab 后生效。', 'Restart Lab to apply.'));
        } finally { await renderConnections(); }
      }));
      return el('label', { className: 'agy-lab-context' }, box, label);
    }

    function placementControl(row) {
      const select = el('select', { className: 'agy-lab-select compact', title: txt('显示位置，重启 Lab 后生效', 'Placement (restart to apply)'), disabled: busy });
      select.append(new Option(txt('对话与编排', 'Chat & Orchestrator'), 'all'), new Option(txt('仅编排', 'Orchestrator only'), 'orchestrator'));
      if (row.authType !== 'siwc' && (typeof api.setPlacement === 'function' || row.reviewOnly)) {
        select.append(new Option(txt('仅审查', 'Review only'), 'review'));
      }
      select.value = row.reviewOnly ? 'review' : row.orchestratorOnly ? 'orchestrator' : 'all';
      select.addEventListener('change', () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
        const placement = select.value;
        try {
          if (typeof api.setPlacement === 'function') await api.setPlacement(row.id, placement);
          else if (placement === 'review') throw new Error(txt('当前界面桥接不支持设为仅审查。', 'This UI bridge does not support Review only placement.'));
          else await api.setOrchestratorOnly(row.id, placement === 'orchestrator');
          const zh = placement === 'review' ? '只用于 Auto 权限审查' : placement === 'orchestrator' ? '只在 Orchestrator 中可选' : '在对话和 Orchestrator 中都可选';
          const en = placement === 'review' ? 'used only for Auto permission review' : placement === 'orchestrator' ? 'Orchestrator-only' : 'available in Chat & Orchestrator';
          setStatus(txt(`重启 Lab 后，${row.model} ${zh}。`, `After restart, ${row.model} is ${en}.`));
        } finally { await renderConnections(); }
      }));
      return select;
    }

    function speedControl(row, speed, runTest) {
      const caption = txt(`同时提供 ${speed.label} 版`, `Offer ${speed.label}`);
      const billingHint = row.authType === 'siwc'
        ? txt(`选用 ${speed.label} 版可能消耗更多订阅额度`, `${speed.label} may consume more quota`)
        : txt('选用 Fast 版可能产生更高的 API 费用', 'Fast may incur higher API charges');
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
        setStatus(txt(`重启 Lab 后将${enabled ? '显示' : '隐藏'} ${row.model} 的 ${speed.label} 版。`, `After restart, ${row.model} ${speed.label} will be ${enabled ? 'shown' : 'hidden'}.`));
      }));
      return el('div', { className: 'agy-lab-toolbar', style: { gap: '4px' } },
        el('label', { className: 'agy-lab-check', style: { fontSize: '12px' }, title: billingHint }, box, caption),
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
        setStatus(txt(`${row.model} 的推理档位已恢复自动识别，重启 Lab 后生效。`, `${row.model} reasoning levels reset to auto (restart to apply).`));
      }), 'ghost', { hidden: !row.customEfforts });
      const pop = el('div', { className: 'agy-lab-efforts-pop' }, ...boxes.map(b => b.node), resetBtn);
      pop.addEventListener('change', () => void runBusy(txt('正在保存…', 'Saving…'), async () => {
        const chosen = boxes.filter(b => b.box.checked).map(b => b.box.value);
        try { await api.setEfforts(row.id, chosen); }
        catch (error) { await renderConnections(); throw error; }
        describe(chosen.length);
        resetBtn.hidden = false;
        setStatus(txt(`${row.model} 的推理档位已更新，重启 Lab 后生效。`, `${row.model} reasoning levels updated (restart to apply).`));
      }));
      return el('details', { className: 'agy-lab-efforts' }, summary, pop);
    }

    function catalogueWarning({ regular, execution }) {
      const message = [txt('模型目录已满。', 'Model catalog full.')];
      if (regular) message.push(txt(`${regular} 个档位未加载。`, `Could not load ${regular} model variant${regular === 1 ? '' : 's'}.`));
      if (execution) message.push(txt(`${execution} 个档位的部分编排执行上下文不可用。`,
        `Some execution contexts are unavailable for ${execution} variant${execution === 1 ? '' : 's'}.`));
      return el('div', { className: 'agy-lab-error-text' }, message.join(txt('', ' ')));
    }

    async function renderConnections() {
      if (destroyed) return null;
      const allRows = await api.list();
      const rows = allRows.filter(matchesScope);
      if (destroyed) return null;
      savedCount = rows.length;
      savedApiModels = new Set(rows.filter(r => r.authType !== 'siwc').map(r => `${r.baseUrl}\0${r.model}`));
      if (!subscriptionOnly) titleEl.textContent = savedCount ? txt(`API 接入 (${savedCount})`, `API Access (${savedCount})`) : txt('API 接入', 'API Access');
      listEl.hidden = savedCount === 0;
      listEl.replaceChildren(...rows.map(row => {
        const runTest = mode => void runBusy(txt(`正在测试 ${row.model}…`, `Testing ${row.model}…`), async () => {
          const result = await api.test(row.id, mode).finally(() => { if (row.authType === 'siwc') return refreshSiwcAvailability(); });
          setStatus(`${row.model}：${result}`);
        });
        const controls = el('div', { className: 'agy-lab-model-controls' });
        for (const speed of row.speedOptions || []) controls.append(speedControl(row, speed, runTest));
        if (row.wireApiChoosable) controls.append(wireApiControl(row));
        if (row.cacheProfileChoosable) controls.append(cacheProfileControl(row));
        controls.append(
          placementControl(row),
          imageControl(row),
          effortsControl(row),
          contextControl(row),
          orchestratorContextControl(row),
          el('div', { className: 'agy-lab-model-actions' },
            !subscriptionOnly && btn(txt('用此密钥添加', 'Use saved key'), () => void useSavedSource(row), 'ghost', {
              title: txt('使用已保存的密钥获取或手动添加更多模型', 'Fetch or manually add more models with this saved key'),
            }),
            btn(txt('测试对话', 'Test chat'), () => runTest('chat'), 'ghost'),
            btn(txt('测试工具', 'Test tools'), () => runTest('tools'), 'ghost')));
        return el('li', { className: 'agy-lab-row agy-lab-row-col' },
          el('div', { className: 'agy-lab-row-between', style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            el('div', { className: 'agy-lab-grow' },
              el('div', { className: 'agy-lab-name' }, row.label ?? row.model),
              !subscriptionOnly && el('div', { className: 'agy-lab-sub' }, row.authType === 'siwc' ? `ChatGPT 订阅 · ${row.baseUrl}` : row.baseUrl),
              row.skippedLevels && catalogueWarning(row.skippedLevels)),
            btn(txt('移除', 'Remove'), () => void runBusy(txt('正在移除…', 'Removing…'), async () => {
              await api.remove(row.id);
              const removedActive = sourceId === row.id;
              if (removedActive) resetSource(false);
              setStatus(txt(`已移除 ${row.model}`, `Removed ${row.model}`));
              await renderConnections();
              if (!removedActive && !destroyed && availableModels.length) renderPicker();
            }), 'ghost danger')),
          controls);
      }));
      syncControls();
      if (reviewEnabled) {
        review.rows = rows;
        renderReview();
      }
      if (compactEnabled) {
        compact.rows = allRows;
        renderCompact();
      }
      return rows;
    }

    async function refreshSiwcAvailability() {
      if (scope !== 'all' || destroyed) return;
      try {
        const list = await api.siwcAccounts();
        hasSiwcSharing = Boolean(list.find(a => a.active)?.sharing);
        syncControls();
      } catch { /* ignore */ }
    }

    baseUrlInput.addEventListener('input', () => {
      if (!wireApiTouched && sourceMode === 'custom') {
        wireApiSelect.value = detectFormat(baseUrlInput.value) || 'chat';
        syncFormatUi();
      }
      clearModels();
    });
    wireApiSelect.addEventListener('change', () => {
      wireApiTouched = true;
      syncFormatUi();
      clearModels();
    });
    apiKeyInput.addEventListener('input', clearModels);
    manualIdInput.addEventListener('input', syncControls);
    manualIdInput.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); void addManualModel(); } });
    filterInput.addEventListener('input', renderPicker);
    filterInput.addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault(); });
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
    fetchForm.addEventListener('submit', event => {
      event.preventDefault();
      void fetchModels();
    });
    pickerForm.addEventListener('submit', event => {
      event.preventDefault();
      if (busy || (sourceMode === 'siwc' && accountLocked) || !selectedModels.size) return;
      const input = { ...sourceInput(), models: availableModels.filter(m => selectedModels.has(m.id)),
        ...(sourceMode === 'siwc' && discoveredSiwcAccountId && { siwcAccountId: discoveredSiwcAccountId }) };
      void runBusy(txt('正在保存模型…', 'Saving models…'), async () => {
        const saved = await api.saveDiscovered(input);
        if (saved === null) return setStatus(txt('已取消，本批更改未保存。', 'Cancelled. No changes saved.'));
        await finishSave(saved);
      });
    });

    const onDocClick = event => {
      for (const details of listEl.querySelectorAll('.agy-lab-efforts[open]')) {
        if (!details.contains(event.target)) details.open = false;
      }
    };
    document.addEventListener('click', onDocClick);

    syncVisibility();
    void Promise.all([renderConnections(), refreshSiwcAvailability(), loadReview(), loadCompact()]).then(() => {
      if (autoFetchSiwc && hasSiwcSharing && !destroyed) void fetchSiwcModels({ scrollIntoView: true });
    }).catch(e => { if (!destroyed) setStatus(cleanError(e)); });

    return {
      refresh: () => Promise.all([renderConnections(), refreshSiwcAvailability(), loadReview(), loadCompact()])
        .catch(e => { if (!destroyed) setStatus(cleanError(e)); }),
      fetchSiwcModels,
      invalidateSiwc() {
        discoverSeq++;
        discoveredSiwcAccountId = undefined;
        if (sourceMode === 'siwc') clearModels();
      },
      setAccountLocked(locked) {
        accountLocked = Boolean(locked);
        syncControls();
      },
      destroy() {
        destroyed = true;
        discoverSeq++;
        document.removeEventListener('click', onDocClick);
      },
    };
  }

  Object.assign(ui, { mountModelsPanel });
})();
