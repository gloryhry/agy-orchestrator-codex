'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const { app, session, BrowserWindow, MenuItem, ipcMain, shell, safeStorage, dialog, powerMonitor } = require('electron');
const { createDesktopAction } = require('./linux-desktop.cjs');
const { secureStorageAvailable } = require('./credential-storage.cjs');
const menuActions = require('./menu-actions.cjs');
const { storageWarning } = require('./linux-storage-warning.cjs');
if (process.platform === 'linux') {
  app.setDesktopName('com.local.agy-lab.desktop');
}
// Runs before the language server starts, which reads these from the Lab's gemini directory.
require('./shared-config.cjs').linkSharedConfig(
  path.join(app.getPath('userData'), 'gemini'), path.join(require('node:os').homedir(), '.gemini'));
const history = require('./history-sync.cjs');
// Registered before the host's whenReady handler starts the language server.
app.once('ready', () => {
  try {
    history.startHistory({
      userData: app.getPath('userData'), originalAppDir: path.join(require('node:os').homedir(), '.gemini', 'antigravity'), dialog,
    });
  } finally {
    if (!history.activeMode()) app.exit(0);
  }
});
// Optional build features are initialized here before the language server starts.
const connections = require('./connections.cjs');
const { probeChat } = require('./chat-probe.cjs');
const { subscriptionSpeed } = require('./subscription-speed.cjs');
const { probeTools } = require('./tool-probe.cjs');
const { inventoryPath, skippedModelLabels, autoReviewController } = require('./cloud-desktop.cjs');
const { probeAutoReview } = require('./auto-review-probe.cjs');
const { modelFailureMessage } = require('./model-provider-error.cjs');
const showErrorExport = require('./error-export.cjs').installErrorExport();

const settingsFile = path.join(__dirname, 'connections.html');
let settingsWindow;
let pendingTest;
let pendingSignIn;
const siwc = require('./siwc.cjs');
const accounts = require('./siwc-desktop.cjs');
const google = require('./google-accounts.cjs');
require('./google-native-refresh.cjs').clearPreviousRenewal(app.getPath('userData'));
const googleBackup = require('./google-backup.cjs');
const googleOAuth = require('./google-oauth.cjs');
let pendingRestore;
let discovery;

app.once('ready', () => {
  const unsubscribe = google.onRenewalChange(() => settingsWindow?.webContents.send('agy-lab:google-renewal-changed'));
  const renew = () => {
    void google.renewSavedAccounts().catch(() => console.warn('[agy-lab] 无法检查已保存 Google 账号的续期状态。'));
  };
  const timer = setInterval(renew, 60000);
  timer.unref();
  powerMonitor.on('resume', renew);
  app.once('will-quit', () => {
    clearInterval(timer);
    powerMonitor.off('resume', renew);
    unsubscribe();
  });
  renew();
});
function register(command, fn) {
  ipcMain.handle('agy-lab:' + command, async (event, ...args) => {
    if (!settingsWindow || event.sender !== settingsWindow.webContents ||
        event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== pathToFileURL(settingsFile).href) {
      throw new Error('此操作仅限本地模型连接设置窗口。');
    }
    return fn(...args);
  });
}

async function runSiwcSignIn(operation) {
  if (pendingSignIn) throw new Error('正在登录 ChatGPT。');
  const controller = new AbortController();
  pendingSignIn = controller;
  try {
    return await operation({ signal: controller.signal, openBrowser: url => {
      const target = new URL(url);
      if (target.origin !== siwc.SIWC_ISSUER) throw new Error('无效的 ChatGPT 授权地址。');
      return shell.openExternal(target.href);
    } });
  } finally { pendingSignIn = undefined; }
}
function accountId(id) {
  if (typeof id !== 'string') throw new Error('该 ChatGPT 账号已移除。');
  return id;
}
register('siwc-accounts', accounts.list);
register('siwc-add', () => runSiwcSignIn(options => accounts.add(options)));
register('siwc-signin', (id, reconsent) => {
  accountId(id);
  return runSiwcSignIn(options => accounts.signIn(id, { ...options, reconsent: reconsent === true }));
});
register('siwc-activate', id => accounts.setActive(accountId(id)));
register('siwc-remove', id => accounts.remove(accountId(id)));
register('siwc-cancel-signin', () => pendingSignIn?.abort());
function googleEmail(email) {
  if (typeof email !== 'string') throw new Error('该 Google 账号已移除。');
  return email;
}
register('google-accounts', async () => ({ ...await google.list(), importAvailable: googleOAuth.isConfigured() }));
register('google-switch', email => google.switchTo(googleEmail(email)));
register('google-add', google.prepareAdd);
register('google-backup-preview', text => {
  if (!googleOAuth.isConfigured()) throw new Error('此版本未启用 Google 账号导入。');
  return googleBackup.preview(text);
});
register('google-backup-import', async (text, indexes) => {
  if (!googleOAuth.isConfigured()) throw new Error('此版本未启用 Google 账号导入。');
  if (pendingRestore) throw new Error('正在导入 Google 账号。');
  if (!Array.isArray(indexes) || !indexes.length || !indexes.every(Number.isInteger)) {
    throw new Error('请选择要导入的账号。');
  }
  const operation = new AbortController();
  pendingRestore = operation;
  try {
    const results = [];
    for (const index of [...new Set(indexes)]) {
      try {
        const signal = AbortSignal.any([operation.signal, AbortSignal.timeout(20000)]);
        const profile = await googleBackup.verifyBackup(text, index, { signal });
        signal.throwIfAborted();
        const saved = await google.restore(profile);
        results.push({ index, email: saved.email, current: saved.current });
      } catch (error) {
        if (operation.signal.aborted) throw error;
        results.push({ index, error: error.message });
      }
    }
    return { ...await google.list(), importAvailable: true, results };
  } finally { pendingRestore = undefined; }
});
register('google-remove', email => google.remove(googleEmail(email)));
register('storage-warning', () => process.platform === 'linux'
  ? storageWarning(secureStorageAvailable(safeStorage), app.getPath('userData')) : undefined);
register('list', () => connections.describeConnections().map(row => ({
  ...row, skippedModels: skippedModelLabels(row.id),
})));
register('discover', async input => {
  discovery?.abort();
  const controller = new AbortController();
  discovery = controller;
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    return await connections.discoverModels(input, signal);
  } finally {
    if (discovery === controller) discovery = undefined;
  }
});
// The language server reads the model catalogue at startup, so changes apply after a restart.
register('save-discovered', connections.saveDiscoveredModels);
register('remove', connections.removeConnection);
register('set-context', connections.setContextTokens);
register('set-efforts', connections.setReasoningEfforts);
register('set-wire-api', connections.setWireApi);
register('set-orchestrator-only', connections.setOrchestratorOnly);
register('set-placement', connections.setPlacement);
register('set-subscription-speed', connections.setSubscriptionSpeed);
register('auto-review-get', () => {
  try { return { config: autoReviewController().read() }; }
  catch (error) { return { config: { mode: 'default' }, error: modelFailureMessage(error) }; }
});
register('auto-review-set', input => autoReviewController().write(input));
register('auto-review-test', async overrideConfig => {
  if (pendingTest) throw new Error('正在测试连接。');
  const controller = new AbortController();
  pendingTest = controller;
  let target;
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
    target = await autoReviewController().resolve(signal, overrideConfig);
    if (!target) throw new Error('请先选择 ChatGPT 或第三方 API 审查模型。');
    const result = await probeAutoReview({ connection: target.connection, reasoningEffort: target.variant.effort }, signal);
    return result.message;
  } catch (error) {
    throw new Error(modelFailureMessage(error, target?.connection.apiKey));
  } finally { pendingTest = undefined; }
});
register('history-mode', () => ({ mode: history.readMode(app.getPath('userData')), active: history.activeMode() }));
register('set-history-mode', mode => history.writeMode(app.getPath('userData'), mode));
register('test', async (id, mode) => {
  if (pendingTest) throw new Error('正在测试连接。');
  const controller = new AbortController();
  pendingTest = controller;
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
    const connection = await connections.resolveConnection(id, signal);
    if (mode === 'tools') {
      const result = await probeTools(connection, signal);
      return (result.ok ? '工具测试通过。' : '工具测试未通过。') + result.message;
    }
    const speed = subscriptionSpeed(mode);
    if (speed) {
      if (connection.authType !== 'siwc' || !connection[speed.field]) {
        throw new Error(`请先为这个订阅模型勾选「同时提供 ${speed.label} 版」。`);
      }
      return await probeChat(connection, signal, { serviceTier: speed.id });
    }
    return await probeChat(connection, signal);
  } finally {
    pendingTest = undefined;
  }
});

function openConnections() {
  if (settingsWindow) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }
  settingsWindow = new BrowserWindow({
    title: '账号与模型连接',
    width: 580, height: 680, minWidth: 430, minHeight: 460,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'settings-preload.cjs'),
      sandbox: true, nodeIntegration: false, contextIsolation: true,
    },
  });
  require('../hubWindows').registerAuxWindow(settingsWindow);
  if (process.platform === 'win32' || process.platform === 'linux') settingsWindow.setMenu(null);
  settingsWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  settingsWindow.webContents.on('will-navigate', event => event.preventDefault());
  settingsWindow.on('closed', () => {
    pendingRestore?.abort();
    pendingTest?.abort();
    pendingSignIn?.abort();
    discovery?.abort();
    settingsWindow = undefined;
  });
  void settingsWindow.loadFile(settingsFile);
}

function showCloudInventory() {
  const file = inventoryPath();
  if (fs.existsSync(file)) shell.showItemInFolder(file);
  else void shell.openPath(path.dirname(file));
}

const menuHandlers = {
  Connections: openConnections,
  CloudInventory: showCloudInventory,
  ExportErrors: showErrorExport,
};

function labMenuItems() {
  return menuActions.map(({ actionId, menuId, label }) => ({ id: menuId, label, click: menuHandlers[actionId] }));
}

function addModelMenu(menu) {
  if (menu.getMenuItemById('agy-lab-connections')) return;
  const submenu = menu.items[0]?.submenu;
  if (!submenu) return;
  labMenuItems().forEach((item, index) => {
    submenu.insert(Math.min(index + 1, submenu.items.length), new MenuItem(item));
  });
}

function addTrayMenu(insertTrayMenuItem) {
  insertTrayMenuItem(3, { type: 'separator' });
  labMenuItems().forEach((item, index) => insertTrayMenuItem(4 + index, item));
}

const linuxDesktopAction = createDesktopAction(menuHandlers);
module.exports = { addModelMenu, addTrayMenu, linuxDesktopAction };
