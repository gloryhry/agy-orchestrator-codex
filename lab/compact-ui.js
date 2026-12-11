'use strict';

// Context Compact settings in the legacy connections window.
(() => {
  const api = window.modelConnections;
  const $ = id => document.getElementById(id);
  const DEFAULTS = { mode: 'default', autoCompactEnabled: false, autoCompactThreshold: 100 };
  let config = { ...DEFAULTS };
  let saved = config;
  let configError = '';
  let rows = [];
  let accounts = [];
  let ready = false;
  let busy = false;
  const label = account => account.account?.email || account.account?.name || 'ChatGPT 账号';
  const host = baseUrl => { try { return new URL(baseUrl).host; } catch { return baseUrl; } };
  const chosenConnection = (value = config) => rows.find(row => row.id === value.connectionId);
  const chosenAccount = () => config.accountId ? accounts.find(account => account.id === config.accountId)
    : accounts.find(account => account.active);
  const autoFields = (source = config) => ({
    autoCompactEnabled: Boolean(source.autoCompactEnabled), autoCompactThreshold: source.autoCompactThreshold ?? 100,
  });
  // An unfinished connection pick keeps the saved model when only the automatic switch changes.
  function modelFields() {
    const source = config.mode === 'connection' && !chosenConnection() ? saved : config;
    if (source.mode !== 'connection') return { mode: 'default' };
    return { mode: 'connection', connectionId: source.connectionId, accountId: source.accountId ?? null, effort: source.effort ?? null };
  }
  function disabledOption(text, value) {
    const option = new Option(text, value);
    option.disabled = true;
    return option;
  }

  function render() {
    $('compactMode').value = configError ? '' : config.mode;
    const chosen = chosenConnection();
    $('compactConnectionRow').hidden = config.mode !== 'connection';
    $('compactAccountRow').hidden = config.mode !== 'connection' || chosen?.authType !== 'siwc';
    $('compactEffortRow').hidden = config.mode !== 'connection';

    const connectionOptions = [disabledOption(rows.length ? '请选择已保存模型' : '请先添加第三方 API 或 ChatGPT 订阅模型', '')];
    connectionOptions.push(...rows.map(row => new Option(row.authType === 'siwc'
      ? `${row.model} · ChatGPT 订阅` : `${row.model} · ${host(row.baseUrl)}${row.reviewOnly ? ' [仅审查]' : ''}`, row.id)));
    if (config.connectionId && !chosen) connectionOptions.push(disabledOption('已移除的连接', config.connectionId));
    $('compactConnection').replaceChildren(...connectionOptions);
    $('compactConnection').value = config.connectionId || '';

    const active = accounts.find(account => account.active);
    const accountOptions = [new Option(`跟随当前活动账号${active ? ` · ${label(active)}` : ''}`, '')];
    accountOptions.push(...accounts.map(account => new Option(label(account), account.id)));
    if (config.accountId && !accounts.some(account => account.id === config.accountId)) {
      accountOptions.push(disabledOption('已移除的账号', config.accountId));
    }
    $('compactAccount').replaceChildren(...accountOptions);
    $('compactAccount').value = config.accountId || '';

    const choices = [...new Set([...(chosen?.efforts || []), ...(config.effort ? [config.effort] : [])])];
    $('compactEffort').replaceChildren(new Option('默认（不指定）', ''), ...choices.map(effort => new Option(effort, effort)));
    $('compactEffort').value = config.effort || '';
    $('compactAutoEnabled').checked = Boolean(config.autoCompactEnabled);
    $('compactAutoThreshold').value = String(config.autoCompactThreshold ?? 100);

    let warning = configError;
    if (!warning && config.mode === 'connection' && !chosen) {
      warning = config.connectionId
        ? '指定连接已移除，请重新选择；在此之前 Compact 会回退到原模型。'
        : '请选择已保存模型。选择后才会保存；当前仍使用原来的 Compact 配置。';
    }
    if (!warning && config.mode === 'connection' && chosen?.authType === 'siwc') {
      const account = chosenAccount();
      if (!account) warning = '所选 ChatGPT 账号不可用，Compact 会回退到原模型。';
      else if (account.status !== 'connected' || !account.sharing) warning = '所选账号需要重新登录或授权订阅共享，否则 Compact 会回退到原模型。';
    }
    $('compactNote').classList.toggle('warning', Boolean(warning));
    $('compactNote').textContent = warning || [
      config.mode === 'default' ? 'Compact 摘要使用原版默认模型。'
        : 'Compact 摘要改用所选模型；该模型在返回响应前失败时回退到原模型。测试会消耗额度或产生 API 费用。',
      '自动 Compact 按「对话 + 模型」分别计数，每次 Compact 只重置对应模型；触发那一轮宿主与 Powertools 的 token 显示会出现一次峰值，实际服务商用量与额度统计不受影响。',
    ].join(' ');
    for (const control of $('compactSection').querySelectorAll('select, input')) control.disabled = !ready || busy;
    $('compactTest').disabled = !ready || busy || Boolean(configError) || config.mode === 'default' || !chosen ||
      (chosen.authType === 'siwc' && !chosenAccount());
  }

  async function save(next, { requireConnection = true } = {}) {
    config = next;
    configError = '';
    render();
    if (requireConnection && next.mode === 'connection' && !chosenConnection(next)) return;
    await runBusy('正在保存 Compact 设置…', async () => {
      try {
        config = await api.compactSet(next);
        saved = config;
        $('status').textContent = 'Compact 设置已保存，立即生效，无需重启。';
      } catch (error) {
        config = saved;
        throw error;
      } finally { render(); }
    });
  }
  const saveAuto = fields => save({ ...modelFields(), ...autoFields(), ...fields }, { requireConnection: false });

  $('compactMode').onchange = () => {
    const mode = $('compactMode').value;
    if (!mode) return;
    const auto = autoFields(configError ? saved : config);
    return save(mode === 'connection' ? { mode, connectionId: '', accountId: null, effort: null, ...auto } : { mode: 'default', ...auto });
  };
  $('compactConnection').onchange = () => save({
    mode: 'connection', connectionId: $('compactConnection').value, accountId: null, effort: null, ...autoFields(),
  });
  $('compactAccount').onchange = () => save({ ...config, accountId: $('compactAccount').value || null });
  $('compactEffort').onchange = () => save({ ...config, effort: $('compactEffort').value || null });
  $('compactAutoEnabled').onchange = () => saveAuto({ autoCompactEnabled: $('compactAutoEnabled').checked });
  $('compactAutoThreshold').onchange = () => {
    const value = Number($('compactAutoThreshold').value);
    if (!Number.isInteger(value) || value < 1 || value > 10000) {
      $('compactAutoThreshold').value = String(saved.autoCompactThreshold ?? 100);
      $('status').textContent = '自动 Compact 轮次需为 1 至 10000 的整数。';
      return undefined;
    }
    return saveAuto({ autoCompactThreshold: value });
  };
  $('compactTest').onclick = () => runBusy('正在测试 Compact 模型…', async () => {
    try { $('status').textContent = await api.compactTest(); }
    finally {
      if (chosenConnection()?.authType === 'siwc') document.dispatchEvent(new Event('agy-lab:refresh-accounts'));
    }
  });
  document.addEventListener('agy-lab:connections-updated', event => { rows = event.detail; render(); });
  document.addEventListener('agy-lab:accounts-updated', event => { accounts = event.detail; render(); });
  document.addEventListener('agy-lab:busy-changed', event => { busy = event.detail; render(); });

  Promise.all([api.compactGet(), api.list(), api.siwcAccounts()]).then(([state, initialRows, initialAccounts]) => {
    config = saved = { ...DEFAULTS, ...state.config };
    configError = state.error || '';
    rows = initialRows;
    accounts = initialAccounts;
    ready = true;
    if (configError) $('compactMode').prepend(disabledOption('配置损坏（请选择以修复）', ''));
    render();
  }).catch(error => {
    configError = cleanError(error);
    render();
  });
})();
