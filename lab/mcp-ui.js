'use strict';

const mcpText = $('mcpImportText');
const mcpRows = $('mcpImportRows');
const mcpStatus = $('mcpImportStatus');
const mcpMode = $('mcpSyncMode');
let mcpSyncState;
const mcpImportDisabled = () => !mcpSyncState || mcpSyncState.mode === 'shared' || mcpSyncState.active === 'shared';
let mcpRevision = 0;
let mcpPreview;
const mcpSelection = () => Array.from(mcpRows.querySelectorAll('input:checked:not(:disabled)'), box => box.value);
const matchingMcpPreview = () => mcpPreview?.text === mcpText.value ? mcpPreview : undefined;
const updateMcpApply = () => { $('mcpImportApply').disabled = !matchingMcpPreview() || !mcpSelection().length; };

function invalidateMcpPreview() {
  mcpRevision += 1;
  mcpPreview = undefined;
  mcpRows.replaceChildren();
  updateMcpApply();
}

function showMcpImport(show, { restoreFocus = true } = {}) {
  if (show && mcpImportDisabled()) return;
  const trigger = $('mcpImportOpen');
  $('mcpImport').hidden = !show;
  trigger.setAttribute('aria-expanded', String(show));
  if (show) return mcpText.focus();
  mcpText.value = '';
  invalidateMcpPreview();
  if (restoreFocus && !trigger.disabled) trigger.focus();
}

function mcpSyncNote({ mode, active, sourceStatus, serverCount }) {
  if (mode !== active) return mode === 'shared'
    ? '重启后每次启动将单向同步原版全局 MCP 配置，包括其中的命令和静态凭据；不修改原版。'
    : '重启后停止同步并恢复 Lab 原有的全局 MCP 配置。';
  if (mode === 'separate') return '';
  if (sourceStatus === 'error') return '未能在当前 WSL 发行版同步全局 MCP 配置，当前保留发行版原有配置。';
  if (sourceStatus === 'missing') return '未找到原版全局 MCP 配置，当前使用空配置。下次启动会重新检查。';
  return `已从原版同步 ${serverCount} 个全局 MCP 服务。请在原版编辑全局配置，Lab 下次启动时更新。`;
}

function renderMcpSyncState(state) {
  mcpSyncState = state;
  mcpMode.value = state.mode;
  mcpMode.disabled = false;
  $('mcpSyncNote').textContent = mcpSyncNote(state);
  $('mcpImportOpen').disabled = mcpImportDisabled();
  if (mcpImportDisabled() && !$('mcpImport').hidden) showMcpImport(false, { restoreFocus: false });
}

mcpMode.onchange = () => {
  const mode = mcpMode.value;
  mcpMode.value = mcpSyncState.mode;
  return runBusy('正在保存…', async () => {
    renderMcpSyncState(await api.setMcpSyncMode(mode));
    mcpStatus.textContent = '';
  }, mcpStatus);
};
api.mcpSyncMode().then(renderMcpSyncState, error => { mcpStatus.textContent = cleanError(error); });

function mcpRow({ name, transport, blockedReason, existsInLab, defaultSelected }) {
  const row = document.createElement('label');
  row.className = 'import-row';
  const choice = document.createElement('input');
  choice.type = 'checkbox';
  choice.disabled = Boolean(blockedReason || existsInLab);
  choice.value = name || '';
  choice.checked = !choice.disabled && defaultSelected;
  const label = document.createElement('span');
  label.className = 'grow';
  label.textContent = name || '无法导入的服务';
  const state = document.createElement('span');
  state.className = 'state';
  state.textContent = blockedReason || (existsInLab ? '已有' : transport);
  row.append(choice, label, state);
  return row;
}

function previewMcpImport(file) {
  invalidateMcpPreview();
  const revision = mcpRevision;
  return runBusy('正在读取配置…', async () => {
    if (file) {
      if (file.size > 1024 * 1024) throw new Error('MCP 配置不能超过 1 MB。');
      const contents = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
      if (revision !== mcpRevision) return;
      mcpText.value = contents;
    }
    const text = mcpText.value;
    const { servers, contentId } = await api.mcpImportPreview(text);
    if (revision !== mcpRevision || text !== mcpText.value) return;
    mcpPreview = { text, contentId };
    mcpRows.replaceChildren(...servers.map(mcpRow));
    updateMcpApply();
    mcpStatus.textContent = '只导入你信任的 MCP 服务。';
  }, mcpStatus);
}

$('mcpConfigDir').onclick = () => runBusy('正在打开…', async () => {
  await api.openLabConfigDir();
  mcpStatus.textContent = '';
}, mcpStatus);
$('mcpImportOpen').onclick = () => showMcpImport($('mcpImport').hidden);
$('mcpImportClose').onclick = () => showMcpImport(false);
$('mcpImportChoose').onclick = () => $('mcpImportFile').click();
$('mcpImportPreview').onclick = () => previewMcpImport();
mcpText.oninput = () => { invalidateMcpPreview(); mcpStatus.textContent = ''; };
mcpRows.onchange = updateMcpApply;
$('mcpImportFile').onchange = event => {
  const [file] = event.target.files;
  event.target.value = '';
  if (file) return previewMcpImport(file);
};
$('mcpImportApply').onclick = () => {
  const preview = matchingMcpPreview();
  const names = mcpSelection();
  if (!preview || !names.length) return;
  return runBusy('正在导入…', async () => {
    const { imported } = await api.mcpImportApply(preview.text, preview.contentId, names);
    showMcpImport(false);
    mcpStatus.textContent = `已向 Lab 本机配置导入 ${imported.length} 个 MCP 服务。可在当前任务结束后重启 Lab，使配置生效。`;
  }, mcpStatus);
};
