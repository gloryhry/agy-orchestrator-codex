'use strict';

// The language server keeps the history open, so the choice applies on the next start.
function historyNote(mode, active) {
  if (mode !== active) return '重启 Lab 后生效。';
  return mode === 'shared' ? '与原版共用对话记录，请不要同时运行两个应用。' : '';
}

function renderHistoryMode({ mode, active }) {
  $('historyMode').value = mode;
  $('historyNote').textContent = historyNote(mode, active);
}

$('historyMode').onchange = () => runBusy('正在保存…', async () => {
  await api.setHistoryMode($('historyMode').value);
  renderHistoryMode(await api.historyMode());
});
api.historyMode().then(renderHistoryMode, reportError);
