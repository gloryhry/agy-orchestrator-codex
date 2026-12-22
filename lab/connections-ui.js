'use strict';
const api = window.modelConnections;
const $ = id => document.getElementById(id);

let busy = false;
let sourceId;
let sourceMode = 'custom';
let accounts = [];
let signingIn = false;
let availableModels = [];
const selectedModels = new Set();
const activeAccount = () => accounts.find(account => account.active);
const accountName = account => account.account?.email || account.account?.name || 'ChatGPT 账号';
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
let wireApiTouched = false;
let manualOpen = false;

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

function syncFormatUi() {
  $('baseUrl').placeholder = BASE_URL_PLACEHOLDERS[$('wireApi').value] || BASE_URL_PLACEHOLDERS.chat;
}

function cleanError(error) {
  return error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function reportError(error) {
  $('status').textContent = cleanError(error);
}

function updateControls() {
  const googleDisabled = busy || !$('googleIdentityNotice').hidden;
  $('googleSection').querySelectorAll('button, textarea, select, input[type="file"]').forEach(control => {
    control.disabled = googleDisabled;
  });
  $('googleBackupCancel').disabled = busy;
  $('googleBackupRows').inert = googleDisabled;
  $('historyMode').disabled = busy;
  $('proxySettings').inert = busy;
  $('mcpSettings').inert = busy;
  $('wireApi').disabled = busy || sourceMode !== 'custom';
  $('baseUrl').disabled = busy || sourceMode !== 'custom';
  $('apiKey').disabled = busy || sourceMode !== 'custom';
  $('manualToggle').disabled = busy || sourceMode === 'siwc';
  $('manualRow').hidden = !manualOpen || sourceMode === 'siwc';
  $('manualToggle').setAttribute('aria-expanded', String(!$('manualRow').hidden));
  $('manualModelId').disabled = busy;
  $('manualAdd').disabled = busy || !$('manualModelId').value.trim();
  $('fetchModels').disabled = busy || (sourceMode === 'siwc' && !activeAccount()?.sharing);
  $('siwcAdd').disabled = busy;
  $('siwcCancel').hidden = !signingIn;
  $('siwcModels').disabled = busy || !activeAccount()?.sharing;
  $('siwcAccounts').querySelectorAll('button').forEach(control => { control.disabled = busy; });
  const quotaBusy = busy || Boolean(window.siwcQuotaUi?.isRefreshing?.());
  if ($('siwcQuotaRefresh')) $('siwcQuotaRefresh').disabled = quotaBusy;
  if ($('siwcUsageLink')) $('siwcUsageLink').disabled = busy;
  if ($('siwcCodexBridge')) $('siwcCodexBridge').disabled = quotaBusy || !window.siwcQuotaUi?.canSetBridge();
  $('newSource').hidden = sourceMode === 'custom';
  $('newSource').disabled = busy;
  $('picker').hidden = !availableModels.length;
  $('filter').disabled = busy;
  $('selectAll').disabled = busy || !visibleModels().length;
  $('models').querySelectorAll('input').forEach(control => { control.disabled = busy; });
  $('list').querySelectorAll('input, select').forEach(control => { control.disabled = busy; });
  $('save').disabled = busy || !selectedModels.size;
  $('list').querySelectorAll('button').forEach(control => { control.disabled = busy; });
  document.dispatchEvent(new CustomEvent('agy-lab:busy-changed', { detail: busy }));
}

function visibleModels() {
  const query = $('filter').value.toLocaleLowerCase().trim();
  return availableModels.filter(model => `${model.id} ${model.displayName || ''}`.toLocaleLowerCase().includes(query));
}

function updateSelection() {
  const visible = visibleModels();
  const chosen = visible.filter(model => selectedModels.has(model.id)).length;
  $('selectAll').checked = visible.length > 0 && chosen === visible.length;
  $('selectAll').indeterminate = chosen > 0 && chosen < visible.length;
  $('modelCount').textContent = `已选 ${selectedModels.size} / ${availableModels.length}`;
  updateControls();
}

function renderModels() {
  $('models').replaceChildren(...visibleModels().map(model => {
    const row = document.createElement('label');
    const box = document.createElement('input');
    const name = document.createElement('span');
    row.className = 'check';
    box.type = 'checkbox';
    box.value = model.id;
    box.checked = selectedModels.has(model.id);
    name.textContent = model.displayName || model.id;
    row.append(box, name);
    if (model.displayName && model.displayName !== model.id) {
      const id = document.createElement('span');
      id.className = 'id';
      id.textContent = model.id;
      row.append(id);
    }
    return row;
  }));
  updateSelection();
}

function clearModels() {
  availableModels = [];
  selectedModels.clear();
  $('filter').value = '';
  renderModels();
}

function sourceInput() {
  if (sourceMode === 'siwc') return { authType: 'siwc' };
  if (sourceId) return { connectionId: sourceId };
  const wireApi = $('wireApi').value || 'chat';
  return {
    baseUrl: $('baseUrl').value, apiKey: $('apiKey').value,
    ...(wireApi !== 'chat' || wireApiTouched ? { wireApi } : {}),
  };
}

function savedStatusMessage(saved) {
  const host = new URL(saved[0].baseUrl);
  const cleartext = host.protocol === 'http:' && !/^(localhost|127\.[\d.]+|\[::1\])$/.test(host.hostname);
  return `已保存 ${saved.length} 个模型。重启 Antigravity Lab 后刷新模型菜单和 Orchestrator Settings。` +
    (cleartext ? '该地址使用未加密的 HTTP，API Key 和对话会在内网中明文传输。' : '');
}

async function runBusy(message, operation, status = $('status')) {
  if (busy) return;
  busy = true;
  updateControls();
  status.textContent = message;
  try {
    await operation();
  } catch (error) {
    status.textContent = cleanError(error);
  } finally {
    busy = false;
    updateControls();
  }
}

// Edits a context size in thousands of tokens; the language server picks it up on restart.
function tokenField({ label, title, tokens, executor = false, onSave, statusText }) {
  const field = document.createElement('label');
  const input = document.createElement('input');
  field.className = 'context';
  field.title = title;
  input.type = 'number';
  input.min = '8';
  input.max = '10000';
  input.step = 'any';
  if (executor) input.placeholder = '跟随主模型';
  if (tokens != null) input.value = String(tokens / 1000);
  input.disabled = busy;
  input.onchange = () => runBusy('正在保存…', async () => {
    try {
      const reset = executor && !input.value && !input.validity?.badInput;
      const saved = await onSave(reset ? null : Math.round(Number(input.value) * 1000));
      $('status').textContent = statusText(saved, reset);
    } finally {
      await renderConnections();
    }
  });
  const unit = document.createElement('span');
  unit.textContent = 'K';
  field.append(label, input, unit);
  return field;
}

function contextField(row) {
  return tokenField({
    label: '上下文',
    title: '上下文大小，重启 Lab 后生效',
    tokens: row.contextTokens,
    onSave: tokens => api.setContext(row.id, tokens),
    statusText: saved => `${row.model} 的上下文已设为 ${saved.contextTokens / 1000}K，重启 Lab 后生效。`,
  });
}

function orchestratorContextField(row) {
  return tokenField({
    label: '编排执行',
    title: '单位为 K，留空跟随当前会话的主模型上限，重启 Lab 后生效',
    tokens: row.orchestratorContextTokens,
    executor: true,
    onSave: tokens => api.setOrchestratorContext(row.id, tokens),
    statusText: (saved, reset) => reset
      ? `${row.model} 的编排执行已恢复跟随当前会话的主模型，重启 Lab 后生效。`
      : `${row.model} 的编排执行上下文已设为 ${saved.orchestratorContextTokens / 1000}K，重启 Lab 后生效。`,
  });
}

// Picks the request format of a compatible provider; it applies from the next request.
function wireApiField(row) {
  const select = document.createElement('select');
  select.className = 'choice';
  select.title = '接口格式';
  select.disabled = busy;
  for (const [value, label] of [['chat', 'Chat'], ['responses', 'Responses'], ['anthropic', 'Claude'], ['gemini', 'Gemini']]) {
    select.append(new Option(label, value, false, (row.wireApi || 'chat') === value));
  }
  select.value = row.wireApi || 'chat';
  select.onchange = () => runBusy('正在保存…', async () => {
    const chosen = select.value;
    try {
      await api.setWireApi(row.id, chosen);
      if (sourceId === row.id) {
        $('wireApi').value = chosen;
        syncFormatUi();
        clearModels();
      }
      $('status').textContent = `${row.model} 改用 ${FORMAT_DESCRIPTIONS[chosen] || chosen} 接口。`;
    } finally {
      await renderConnections();
    }
  });
  return select;
}

const CACHE_PROFILE_OPTIONS = [
  ['auto', '缓存：自动'],
  ['key-only', '缓存：仅键'],
  ['openai', '缓存：OpenAI'],
  ['anthropic', '缓存：Anthropic'],
  ['xai', '缓存：xAI'],
  ['off', '缓存：关闭提示'],
];

// Picks the prompt-cache profile of an API connection; applies from the next request.
function cacheProfileField(row) {
  const select = document.createElement('select');
  select.className = 'choice';
  select.title = '缓存策略（下一次请求生效；Responses 自动模式默认发送 prompt_cache_key 与 session-id 头，关闭提示不关闭服务商自动缓存）';
  select.disabled = busy;
  const current = row.cacheProfile || 'auto';
  for (const [value, label] of CACHE_PROFILE_OPTIONS) {
    select.append(new Option(label, value, false, current === value));
  }
  select.onchange = () => runBusy('正在保存…', async () => {
    try {
      await api.setCacheProfile(row.id, select.value);
      const chosen = CACHE_PROFILE_OPTIONS.find(([value]) => value === select.value)?.[1] || select.value;
      $('status').textContent = `${row.model} 的缓存策略已设为「${chosen}」，下一次请求生效。`;
    } finally {
      await renderConnections();
    }
  });
  return select;
}

function imageField(row) {
  const label = document.createElement('label');
  label.className = 'check';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = row.supportsImages === true;
  box.disabled = busy;
  box.onchange = () => runBusy('正在保存…', async () => {
    try {
      await api.setImageSupport(row.id, box.checked);
      $('status').textContent = '重启 Lab 后生效。';
    } finally { await renderConnections(); }
  });
  label.append(box, '图片附件');
  return label;
}

// Chooses catalogue placement; review-only connections stay out of all model pickers.
function placementField(row) {
  const select = document.createElement('select');
  select.className = 'choice';
  select.title = '显示位置，重启 Lab 后生效';
  select.disabled = busy;
  select.append(new Option('对话与编排', 'all'), new Option('仅编排', 'orchestrator'));
  if (row.authType !== 'siwc') select.append(new Option('仅审查', 'review'));
  select.value = row.reviewOnly ? 'review' : row.orchestratorOnly ? 'orchestrator' : 'all';
  select.onchange = () => runBusy('正在保存…', async () => {
    const placement = select.value;
    try {
      await api.setPlacement(row.id, placement);
      $('status').textContent = placement === 'review'
        ? `重启 Lab 后，${row.model} 仅用于 Auto 权限审查，不显示在对话与 Orchestrator 模型列表中。`
        : `重启 Lab 后，${row.model} ${placement === 'orchestrator' ? '只在 Orchestrator 中可选' : '在对话和 Orchestrator 中都可选'}。`;
    } finally {
      await renderConnections();
    }
  });
  return select;
}

function speedField(row, speed, test) {
  const field = document.createElement('div');
  const label = document.createElement('label');
  const box = document.createElement('input');
  const testSpeed = button(`测试 ${speed.label}`, () => test(speed.id));
  const caption = `同时提供 ${speed.label} 版`;
  field.className = 'subscription-speed';
  label.className = 'check';
  label.title = row.authType === 'siwc' ? `选用 ${speed.label} 版可能消耗更多订阅额度` : '选用 Fast 版可能产生更高的 API 费用';
  box.type = 'checkbox';
  box.checked = speed.enabled;
  box.disabled = busy;
  box.setAttribute('aria-label', `${row.model}：${caption}`);
  testSpeed.hidden = !speed.enabled;
  testSpeed.title = `发送一次 ${speed.label} 请求，检查服务端是否接受并查看返回档位`;
  box.onchange = () => runBusy('正在保存…', async () => {
    const enabled = box.checked;
    try {
      await api.setSubscriptionSpeed(row.id, speed.id, enabled);
    } catch (error) {
      box.checked = !enabled;
      throw error;
    }
    testSpeed.hidden = !enabled;
    $('status').textContent = `重启 Lab 后，模型选择器和 Orchestrator 将${enabled ? '显示' : '隐藏'} ${row.model} 的 ${speed.label} 版。`;
  });
  label.append(box, caption);
  field.append(label, testSpeed);
  return field;
}

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

// Chooses the reasoning levels a model is offered with. Unchecking all of them offers the
// plain model, which sends no reasoning parameter.
function effortsField(row) {
  const field = document.createElement('details');
  const summary = document.createElement('summary');
  const panel = document.createElement('div');
  const boxes = EFFORTS.map(effort => {
    const label = document.createElement('label');
    const box = document.createElement('input');
    label.className = 'check';
    box.type = 'checkbox';
    box.value = effort;
    box.checked = row.efforts.includes(effort);
    box.disabled = busy;
    label.append(box, effort.charAt(0).toUpperCase() + effort.slice(1));
    return { label, box };
  });
  const describe = count => { summary.textContent = count ? `推理 ${count} 档` : '推理 无'; };
  field.className = 'efforts';
  summary.title = '推理档位，重启 Lab 后生效';
  describe(row.efforts.length);
  const reset = button('恢复自动识别', () => runBusy('正在保存…', async () => {
    await api.setEfforts(row.id, null);
    await renderConnections();
    $('status').textContent = `${row.model} 的推理档位已恢复自动识别，重启 Lab 后生效。`;
  }));
  reset.hidden = !row.customEfforts;
  panel.onchange = () => runBusy('正在保存…', async () => {
    const chosen = boxes.filter(({ box }) => box.checked).map(({ box }) => box.value);
    try {
      await api.setEfforts(row.id, chosen);
    } catch (error) {
      await renderConnections();
      throw error;
    }
    describe(chosen.length);
    reset.hidden = false;
    $('status').textContent = `${row.model} 的推理档位已更新，重启 Lab 后生效。`;
  });
  panel.append(...boxes.map(({ label }) => label), reset);
  field.append(summary, panel);
  return field;
}

function button(label, action, className = 'quiet') {
  const control = document.createElement('button');
  control.type = 'button';
  control.className = className;
  control.textContent = label;
  control.onclick = action;
  control.disabled = busy;
  return control;
}

async function fetchModels() {
  if (sourceMode === 'custom' && !$('baseUrl').reportValidity()) return;
  const input = sourceInput();
  clearModels();
  await runBusy('正在获取模型…', async () => {
    availableModels = await api.discover(input).finally(() => { if (input.authType === 'siwc' || sourceMode === 'siwc') return refreshAccounts(); });
    renderModels();
    $('status').textContent = availableModels.length ? '' : '服务未返回可用模型。';
  });
}

async function addManualModel() {
  const id = $('manualModelId').value.trim();
  if (busy || sourceMode === 'siwc' || !id) return;
  if (sourceMode === 'custom' && !$('baseUrl').reportValidity()) return;
  await runBusy('正在保存模型…', async () => {
    const saved = await api.saveDiscovered({ ...sourceInput(), models: [{ id }], manual: true });
    if (saved === null) {
      $('status').textContent = '已取消，本批更改未保存。';
      return;
    }
    $('manualModelId').value = '';
    sourceMode = saved[0].authType === 'siwc' ? 'siwc' : 'saved';
    sourceId = saved[0].id;
    wireApiTouched = false;
    $('wireApi').value = saved[0].wireApi || 'chat';
    $('baseUrl').value = saved[0].baseUrl;
    $('apiKey').value = '';
    $('apiKey').placeholder = sourceMode === 'siwc' ? '使用 ChatGPT 订阅授权' : '使用已保存的密钥';
    syncFormatUi();
    selectedModels.clear();
    renderModels();
    await renderConnections();
    $('status').textContent = savedStatusMessage(saved);
  });
}

function useSavedSource(row) {
  sourceMode = row.authType === 'siwc' ? 'siwc' : 'saved';
  sourceId = row.id;
  if (sourceMode === 'siwc') manualOpen = false;
  wireApiTouched = false;
  $('wireApi').value = row.wireApi || 'chat';
  $('baseUrl').value = row.baseUrl;
  $('apiKey').value = '';
  $('apiKey').placeholder = sourceMode === 'siwc' ? '使用 ChatGPT 订阅授权' : '使用已保存的密钥';
  syncFormatUi();
  clearModels();
  return fetchModels();
}

async function renderConnections() {
  const rows = await api.list();
  $('list').replaceChildren();
  for (const row of rows) {
    const item = document.createElement('li');
    const title = document.createElement('div');
    const name = document.createElement('div');
    const address = document.createElement('div');
    title.className = 'grow';
    name.className = 'name';
    address.className = 'address';
    name.textContent = row.label ?? row.model;
    address.textContent = row.authType === 'siwc' ? `ChatGPT 订阅 · ${row.baseUrl}` : row.baseUrl;
    title.append(name, address);
    if (row.skippedLevels) {
      const { regular, execution } = row.skippedLevels;
      const warning = document.createElement('div');
      warning.className = 'slot-warning';
      warning.textContent = '模型目录已满。' +
        (regular ? `${regular} 个档位未加载。` : '') +
        (execution ? `${execution} 个档位的部分编排执行上下文不可用。` : '');
      title.append(warning);
    }
    const add = button('用此密钥添加', () => useSavedSource(row));
    add.title = '使用已保存的密钥获取或手动添加更多模型';
    const test = mode => runBusy('正在测试 ' + row.model + '…', async () => {
      const result = await api.test(row.id, mode).finally(() => { if (row.authType === 'siwc') return refreshAccounts(); });
      $('status').textContent = row.model + '：' + result;
    });
    const chat = button('测试对话', () => test('chat'));
    const tools = button('测试工具', () => test('tools'));
    const remove = button('移除', () => runBusy('正在移除…', async () => {
      await api.remove(row.id);
      if (sourceId === row.id) {
        sourceId = undefined;
        sourceMode = 'custom';
        wireApiTouched = false;
        $('wireApi').value = 'chat';
        syncFormatUi();
        $('apiKey').placeholder = '本机模型可留空';
        clearModels();
      }
      $('status').textContent = '已移除 ' + row.model;
      await renderConnections();
    }), 'quiet danger');
    const header = document.createElement('div');
    const controls = document.createElement('div');
    const actions = document.createElement('div');
    header.className = 'model-header';
    controls.className = 'model-controls';
    actions.className = 'model-actions';
    header.append(title, remove);
    actions.append(add, chat, tools);
    for (const speed of row.speedOptions || []) controls.append(speedField(row, speed, test));
    if (row.wireApiChoosable) controls.append(wireApiField(row));
    if (row.cacheProfileChoosable) controls.append(cacheProfileField(row));
    controls.append(placementField(row), imageField(row), effortsField(row), contextField(row), orchestratorContextField(row), actions);
    item.append(header, controls);
    $('list').append(item);
  }
  document.dispatchEvent(new CustomEvent('agy-lab:connections-updated', { detail: rows }));
}

function accountState({ status, sharing }) {
  if (status === 'unreadable') return '登录文件无法读取，请移除后重新添加';
  if (status !== 'connected') return '登录已失效';
  return sharing ? '已授权订阅共享' : '已登录，未授权订阅共享';
}

function renderAccounts(next) {
  accounts = next;
  $('siwcAccounts').replaceChildren(...accounts.map(account => {
    const item = document.createElement('li');
    item.dataset.accountId = account.id;
    const title = document.createElement('div');
    const name = document.createElement('div');
    const address = document.createElement('div');
    title.className = 'grow';
    name.className = 'name';
    address.className = 'address';
    if (account.active) {
      const current = document.createElement('span');
      current.className = 'current';
      current.textContent = '当前';
      name.append(current);
    }
    name.append(document.createTextNode(accountName(account)));
    address.textContent = accountState(account);
    title.append(name, address);
    item.append(title);
    if (!account.active) item.append(button('切换', () => runBusy('正在切换账号…', async () => {
      renderAccounts(await api.siwcActivate(account.id));
      if (sourceMode === 'siwc') clearModels();
      $('status').textContent = `已切换到 ${accountName(account)}，后续请求使用该账号。`;
    })));
    if (account.status !== 'unreadable') {
      item.append(button(account.status === 'connected' ? '重新授权' : '重新登录',
        () => signIn(() => api.siwcSignIn(account.id, account.status === 'connected'))));
    }
    item.append(button('移除', () => runBusy('正在移除 ChatGPT 账号…', async () => {
      const result = await api.siwcRemove(account.id);
      renderAccounts(result.accounts);
      if (sourceMode === 'siwc') clearModels();
      $('status').textContent = result.warning || `已移除 ${accountName(account)}。`;
    }), 'quiet danger'));
    return item;
  }));
  $('siwcEmpty').hidden = accounts.length > 0;
  $('siwcAdd').textContent = accounts.length ? '添加 ChatGPT 账号' : 'Sign in with ChatGPT';
  document.dispatchEvent(new CustomEvent('agy-lab:accounts-updated', { detail: accounts }));
  window.siwcQuotaUi?.decorateAccounts();
  updateControls();
}
async function refreshAccounts() {
  try { renderAccounts(await api.siwcAccounts()); } catch { /* Preserve the request result. */ }
}
document.addEventListener('agy-lab:refresh-accounts', () => { void refreshAccounts(); });
function signIn(operation) {
  return runBusy('请在系统浏览器完成 ChatGPT 授权…', async () => {
    signingIn = true;
    updateControls();
    try {
      renderAccounts(await operation());
      if (sourceMode === 'siwc') clearModels();
      $('status').textContent = '已完成 ChatGPT 登录。';
    } finally { signingIn = false; await refreshAccounts(); }
  });
}
$('siwcAdd').onclick = () => signIn(() => api.siwcAdd());
$('siwcCancel').onclick = () => api.siwcCancelSignIn().catch(reportError);
$('siwcModels').onclick = () => {
  sourceMode = 'siwc';
  sourceId = undefined;
  manualOpen = false;
  wireApiTouched = false;
  $('wireApi').value = 'chat';
  $('baseUrl').value = 'https://api.openai.com/v1';
  $('apiKey').value = '';
  $('apiKey').placeholder = '使用 ChatGPT 订阅授权';
  $('manualRow').hidden = true;
  $('manualToggle').setAttribute('aria-expanded', 'false');
  syncFormatUi();
  return fetchModels();
};
document.addEventListener('click', event => {
  for (const field of $('list').querySelectorAll('.efforts[open]')) {
    if (!field.contains(event.target)) field.open = false;
  }
});
$('fetchModels').onclick = fetchModels;
$('manualToggle').onclick = () => {
  manualOpen = !manualOpen;
  if (manualOpen) $('manualModelId').focus();
  updateControls();
};
$('manualAdd').onclick = () => void addManualModel();
$('manualModelId').oninput = updateControls;
$('manualModelId').onkeydown = event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    void addManualModel();
  }
};
$('newSource').onclick = () => {
  sourceMode = 'custom';
  sourceId = undefined;
  manualOpen = false;
  wireApiTouched = false;
  $('wireApi').value = 'chat';
  $('baseUrl').value = '';
  $('apiKey').value = '';
  $('apiKey').placeholder = '本机模型可留空';
  $('manualRow').hidden = true;
  $('manualToggle').setAttribute('aria-expanded', 'false');
  syncFormatUi();
  $('status').textContent = '';
  clearModels();
  $('baseUrl').focus();
};
$('wireApi').onchange = () => {
  wireApiTouched = true;
  syncFormatUi();
  clearModels();
};
$('baseUrl').oninput = () => {
  if (!wireApiTouched && sourceMode === 'custom') {
    $('wireApi').value = detectFormat($('baseUrl').value) || 'chat';
    syncFormatUi();
  }
  clearModels();
};
$('apiKey').oninput = clearModels;
$('filter').oninput = renderModels;
$('models').onchange = event => {
  if (event.target.checked) selectedModels.add(event.target.value);
  else selectedModels.delete(event.target.value);
  updateSelection();
};
$('selectAll').onchange = () => {
  const select = $('selectAll').checked;
  for (const model of visibleModels()) {
    if (select) selectedModels.add(model.id);
    else selectedModels.delete(model.id);
  }
  renderModels();
};
$('form').onsubmit = event => {
  event.preventDefault();
  const input = { ...sourceInput(), models: availableModels.filter(model => selectedModels.has(model.id)) };
  runBusy('正在保存模型…', async () => {
    const saved = await api.saveDiscovered(input);
    if (saved === null) {
      $('status').textContent = '已取消，本批更改未保存。';
      return;
    }
    sourceMode = saved[0].authType === 'siwc' ? 'siwc' : 'saved';
    sourceId = saved[0].id;
    wireApiTouched = false;
    $('wireApi').value = saved[0].wireApi || 'chat';
    $('baseUrl').value = saved[0].baseUrl;
    $('apiKey').value = '';
    $('apiKey').placeholder = sourceMode === 'siwc' ? '使用 ChatGPT 订阅授权' : '使用已保存的密钥';
    syncFormatUi();
    selectedModels.clear();
    renderModels();
    await renderConnections();
    $('status').textContent = savedStatusMessage(saved);
  });
};
Promise.all([renderConnections(), api.siwcAccounts().then(renderAccounts)]).catch(reportError);
api.storageWarning().then(warning => {
  const notice = $('weakStorage');
  if (warning === 'legacy') {
    notice.textContent = 'Lab 已检测到系统密钥环，但以前保存的部分凭据仍使用较弱保护。启用密钥环不会自动更新旧凭据。';
  }
  notice.hidden = !warning;
}).catch(reportError);
updateControls();
