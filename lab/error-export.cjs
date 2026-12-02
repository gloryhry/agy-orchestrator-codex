'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const { conversationGroupId, errorScopes, formatErrorReport } = require('./error-report.cjs');
const { trackConversationErrors } = require('./error-tracking.cjs');

// Executed only in the host's conversation view. Its native pane exposes the conversation ID.
function visibleConversationId() {
  const main = '[data-testid="conversation-view"][data-cascade-id]';
  const side = '[data-testid="side-question-tab-conversation"][data-cascade-id]';
  let pane = document.activeElement?.closest(side + ',' + main);
  if (!pane) {
    const visible = Array.from(document.querySelectorAll(main)).filter(node => node.checkVisibility());
    if (visible.length === 1) pane = visible[0];
  }
  const id = pane?.getAttribute('data-cascade-id');
  return id && id !== 'conversation' ? id : null;
}

async function saveReport(window, records) {
  const now = new Date();
  const text = formatErrorReport(records, { exportedAt: now, appVersion: app.getVersion(), platform: process.platform });
  if (!text) throw new Error('所选会话暂无可导出的错误。');
  const filename = 'Antigravity-Lab-错误-' + now.toISOString().replace(/:/g, '-') + '.txt';
  const { canceled, filePath } = await dialog.showSaveDialog(window, {
    title: '导出错误信息', defaultPath: path.join(app.getPath('downloads'), filename),
    filters: [{ name: '文本文件', extensions: ['txt'] }],
  });
  if (canceled || !filePath) return false;
  await fs.writeFile(filePath, text, { mode: 0o600 });
  shell.showItemInFolder(filePath);
  return true;
}

function installErrorExport() {
  const file = path.join(__dirname, 'error-export.html');
  const pageUrl = pathToFileURL(file).href;
  let picker;
  let currentId;
  const list = trackConversationErrors(app, () => picker?.webContents.send('agy-lab:errors-changed'));

  function handle(channel, action) {
    ipcMain.handle(channel, (event, ...args) => {
      if (!picker || event.sender !== picker.webContents || event.senderFrame !== event.sender.mainFrame ||
          event.senderFrame?.url !== pageUrl) throw new Error('此操作仅限错误导出窗口。');
      return action(...args);
    });
  }
  handle('agy-lab:error-scopes', () => errorScopes(list(), currentId));
  handle('agy-lab:save-errors', scope => {
    const records = list();
    return saveReport(picker, scope === '*' ? records : records.filter(row => conversationGroupId(row) === scope));
  });

  return async (_item, focusedWindow) => {
    if (picker) return picker.focus();
    const { getFocusedHubWindow, getHubWindows, getHubWebContents } = require('../utils');
    const windows = getHubWindows();
    const focused = windows.includes(focusedWindow) ? focusedWindow : getFocusedHubWindow();
    const parent = focused ?? (windows.length === 1 ? windows[0] : undefined);
    const contents = parent && getHubWebContents(parent);
    currentId = null;
    picker = new BrowserWindow({
      title: '导出错误信息', parent, modal: !!parent, show: false, width: 520, height: 248,
      minWidth: 410, minHeight: 230, autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, 'error-export-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    const window = picker;
    require('../hubWindows').registerAuxWindow(window);
    if (process.platform !== 'darwin') window.setMenu(null);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.once('closed', () => { picker = undefined; });
    try {
      if (contents && !contents.isDestroyed() && !contents.isLoadingMainFrame()) {
        currentId = await contents.executeJavaScript('(' + visibleConversationId.toString() + ')()');
      }
    } catch {
      // The conversation can close or navigate while the menu opens. Saved groups remain available.
      currentId = null;
    }
    if (window.isDestroyed()) return;
    try {
      await window.loadFile(file);
      if (!window.isDestroyed()) window.show();
    } catch (error) {
      if (window.isDestroyed()) return;
      window.close();
      dialog.showErrorBox('无法打开错误导出窗口', error.message);
    }
  };
}

module.exports = { installErrorExport };
