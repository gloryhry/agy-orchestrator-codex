'use strict';

(() => {
  const api = window.modelConnections;
  const $ = id => document.getElementById(id);
  let config = { mode: 'default' };
  let saved = config;
  let configError = '';
  let rows = [];
  let accounts = [];
  let ready = false;
  let busy = false;
  const label = account => account.account?.email || account.account?.name || 'ChatGPT 账号';
  const thirdParty = () => rows.filter(row => row.authType !== 'siwc');
  const chosenConnection = () => thirdParty().find(row => row.id === config.connectionId);
  const chosenAccount = () => config.accountId ? accounts.find(account => account.id === config.accountId)
    : accounts.find(account => account.active);

  function render() {
    $('autoReviewMode').value = configError ? '' : config.mode;
    $('autoReviewAccountRow').hidden = config.mode !== 'chatgpt';
    $('autoReviewConnectionRow').hidden = config.mode !== 'connection';
    $('autoReviewEffortRow').hidden = config.mode === 'default';
    const active = accounts.find(account => account.active);
    const accountOptions = [new Option(`跟随当前活动账号${active ? ` · ${label(active)}` : ''}`, '')];
    accountOptions.push(...accounts.map(account => new Option(label(account), account.id)));
    if (config.accountId && !accounts.some(account => account.id === config.accountId)) {
      const missing = new Option('已移除的账号', config.accountId);
      missing.disabled = true;
      accountOptions.push(missing);
    }
    $('autoReviewAccount').replaceChildren(...accountOptions);
    $('autoReviewAccount').value = config.accountId || '';

    const connections = thirdParty();
    const connectionOptions = [new Option(connections.length ? '请选择第三方模型' : '请先添加第三方 API 模型', '')];
    connectionOptions[0].disabled = true;
    connectionOptions.push(...connections.map(row => new Option(
      `${row.model} · ${new URL(row.baseUrl).host}${row.reviewOnly ? ' [仅审查]' : ''}`, row.id)));
    if (config.connectionId && !connections.some(row => row.id === config.connectionId)) {
      const missing = new Option('已移除的连接', config.connectionId);
      missing.disabled = true;
      connectionOptions.push(missing);
    }
    $('autoReviewConnection').replaceChildren(...connectionOptions);
    $('autoReviewConnection').value = config.connectionId || '';

    const efforts = config.mode === 'chatgpt' ? ['low', 'medium', 'high', 'xhigh'] : chosenConnection()?.efforts || [];
    const choices = [...new Set([...efforts, ...(config.effort ? [config.effort] : [])])];
    $('autoReviewEffort').replaceChildren(new Option('默认（不指定）', ''), ...choices.map(effort => new Option(effort, effort)));
    $('autoReviewEffort').value = config.effort || '';

    let warning = configError;
    if (!warning && config.mode === 'chatgpt') {
      const account = chosenAccount();
      if (!account) warning = '所选 ChatGPT 账号不可用。请登录或重新选择；不会自动回退模型，审查失败时需手动确认。';
      else if (account.status !== 'connected' || !account.sharing) warning = '所选账号需要重新登录或授权订阅共享；审查失败时需手动确认。';
    }
    if (!warning && config.mode === 'connection' && !chosenConnection()) {
      warning = config.connectionId
        ? '指定连接已移除，请重新选择。不会自动回退模型，审查失败时需手动确认。'
        : '请先添加并选择第三方 API 模型。选择后才会保存；当前仍使用原来的审查配置。';
    }
    $('autoReviewNote').classList.toggle('warning', Boolean(warning));
    $('autoReviewNote').textContent = warning || (config.mode === 'default'
      ? '保持原版审查流程（CLI 本地模式可能使用当前对话模型）。'
      : '保存后下次 Auto 审查立即生效。测试会发起模型请求，可能消耗订阅额度或产生 API 费用；失败时请手动确认，不自动回退。');
    for (const control of $('autoReviewSection').querySelectorAll('select')) control.disabled = !ready || busy;
    $('autoReviewTest').disabled = !ready || busy || Boolean(configError) || config.mode === 'default' ||
      (config.mode === 'connection' && !chosenConnection()) || (config.mode === 'chatgpt' && !chosenAccount());
  }

  async function save(next) {
    config = next;
    configError = '';
    render();
    if (next.mode === 'connection' && !chosenConnection()) return;
    await runBusy('正在保存 Auto 审查模型…', async () => {
      try {
        config = await api.autoReviewSet(next);
        saved = config;
        $('status').textContent = 'Auto 权限审查模型已保存，下次审查立即生效，无需重启。';
      } catch (error) {
        config = saved;
        throw error;
      } finally { render(); }
    });
  }

  $('autoReviewMode').onchange = () => {
    const mode = $('autoReviewMode').value;
    if (!mode) return;
    return save(mode === 'chatgpt' ? { mode, accountId: null, effort: null }
      : mode === 'connection' ? { mode, connectionId: '', effort: null } : { mode });
  };
  $('autoReviewAccount').onchange = () => save({ ...config, accountId: $('autoReviewAccount').value || null });
  $('autoReviewConnection').onchange = () => save({ mode: 'connection', connectionId: $('autoReviewConnection').value, effort: null });
  $('autoReviewEffort').onchange = () => save({ ...config, effort: $('autoReviewEffort').value || null });
  $('autoReviewTest').onclick = () => runBusy('正在测试 Auto 审查模型…', async () => {
    try { $('status').textContent = await api.autoReviewTest(); }
    finally {
      if (config.mode === 'chatgpt') document.dispatchEvent(new Event('agy-lab:refresh-accounts'));
    }
  });
  document.addEventListener('agy-lab:connections-updated', event => { rows = event.detail; render(); });
  document.addEventListener('agy-lab:accounts-updated', event => { accounts = event.detail; render(); });
  document.addEventListener('agy-lab:busy-changed', event => { busy = event.detail; render(); });

  Promise.all([api.autoReviewGet(), api.list(), api.siwcAccounts()]).then(([state, initialRows, initialAccounts]) => {
    config = saved = state.config;
    configError = state.error || '';
    rows = initialRows;
    accounts = initialAccounts;
    ready = true;
    if (configError) {
      const corrupt = new Option('配置损坏（请选择以修复）', '');
      corrupt.disabled = true;
      $('autoReviewMode').prepend(corrupt);
    }
    render();
  }).catch(error => {
    configError = cleanError(error);
    render();
  });
})();
