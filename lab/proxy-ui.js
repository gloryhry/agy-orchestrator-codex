'use strict';

let savedProxy;

function renderProxyControls() {
  const custom = $('proxyMode').value === 'custom';
  $('proxyUrlRow').hidden = !custom;
  $('proxyApply').textContent = savedProxy?.mode === 'system' && $('proxyMode').value === 'system'
    ? '重新探测' : '应用并重启服务';
  $('proxyApply').disabled = custom && !$('proxyUrl').value.trim();
}

function renderProxyState(state) {
  savedProxy = state;
  $('proxyMode').value = state.mode;
  $('proxyMode').disabled = false;
  $('proxyUrl').value = state.url;
  $('proxySummary').textContent = state.activeSummary;
  renderProxyControls();
}

$('proxyMode').onchange = renderProxyControls;
$('proxyUrl').oninput = renderProxyControls;
$('proxyApply').onclick = () => {
  const mode = $('proxyMode').value;
  const refresh = mode === 'system' && savedProxy?.mode === mode;
  return runBusy(refresh ? '正在探测系统代理…' : '正在应用代理设置…', async () => {
    const state = refresh ? await api.refreshProxy() : await api.setProxy({ mode, url: $('proxyUrl').value });
    renderProxyState(state);
  }, $('proxySummary'));
};
api.proxyState().then(renderProxyState, error => { $('proxySummary').textContent = cleanError(error); });
