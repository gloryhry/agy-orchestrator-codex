'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const { app, session, BrowserWindow, MenuItem, ipcMain, shell, safeStorage, dialog, powerMonitor } = require('electron');
const cloneEnv = require('./clone-env.cjs');
const cloneCtx = cloneEnv.CLONES_ENABLED
  ? cloneEnv.parseCloneContext(process.argv, process.env, app.getPath('userData'))
  : { isClone: false, masterDir: app.getPath('userData') };
const modelIdle = require('./model-idle.cjs');
if (!cloneCtx.isClone) modelIdle.initModelIdle(app.getPath('userData'));
const { createDesktopAction } = require('./linux-desktop.cjs');
const { secureStorageAvailable } = require('./credential-storage.cjs');
const menuActions = require('./menu-actions.cjs');
const { storageWarning } = require('./linux-storage-warning.cjs');
if (process.platform === 'linux') {
  app.setDesktopName('com.local.agy-lab.desktop');
}
const proxy = require('./proxy-desktop.cjs').initProxy(app, session);
const mcpImport = require('./mcp-import.cjs');
const powertoolsEnabled = Boolean(require('./powertools.cjs').enablePowertools(app, session, ipcMain));
const labShell = require('./lab-shell.cjs').createLabShell({
  app,
  session,
  BrowserWindow,
  powertoolsEnabled,
  onHubReady: contents => {
    if (cloneCtx.isClone) return;
    // Do not touch the keyring until the Hub has loaded and Lab UI listeners are attached.
    setImmediate(() => {
      if (!labShell.isEligibleHubSender({ sender: contents })) return;
      try { contents.send('agy-lab:siwc-quota-changed', chatgptQuota.warmUp()); } catch { /* window closing */ }
      try { contents.send('agy-lab:compact-advisory-changed', compactAdvisory.getSnapshot()); } catch { /* window closing */ }
      compactAdvisory.refresh();
    });
  },
});
// Runs before the language server starts, which reads these from the Lab's gemini directory.
require('./shared-config.cjs').linkSharedConfig(
  path.join(app.getPath('userData'), 'gemini'), path.join(require('node:os').homedir(), '.gemini'));
const history = require('./history-sync.cjs');
const mcpSync = require('./mcp-sync.cjs');
// Registered before the host's whenReady handler starts the language server.
if (!cloneCtx.isClone) {
  app.once('ready', () => {
    const userData = app.getPath('userData');
    const originalGeminiDir = path.join(require('node:os').homedir(), '.gemini');
    try {
      if (!history.startHistory({ userData, originalAppDir: path.join(originalGeminiDir, 'antigravity'), dialog })) return;
      mcpSync.startMcpSync({ userData, originalGeminiDir, dialog });
    } finally {
      if (!history.activeMode() || !mcpSync.activeMode()) app.exit(0);
    }
  });
}
// Optional build features are initialized here before the language server starts.
const connections = require('./connections.cjs');
const { probeChat } = require('./chat-probe.cjs');
const { subscriptionSpeed, supportsSpeed } = require('./subscription-speed.cjs');
const { probeTools } = require('./tool-probe.cjs');
const cloudDesktop = require('./cloud-desktop.cjs');
const { inventoryPath, skippedModelLevels, autoReviewController, compactController, closeProxyOnQuit, resetIdleSockets } = cloudDesktop;
const { probeAutoReview } = require('./auto-review-probe.cjs');
const { defaultCompactConfig } = require('./compact-config.cjs');
const { probeCompactModel } = require('./compact-probe.cjs');
const { modelFailureMessage } = require('./model-provider-error.cjs');
const { readSubagentPolicy, writeSubagentPolicy } = require('./subagent-models.cjs');
const orchestratorReview = require('./orchestrator-review.cjs');
const restarter = require('./ls-restart.cjs');
const { resetIdleProxySockets } = require('./proxy-transport.cjs');
closeProxyOnQuit(app);
const showErrorExport = require('./error-export.cjs').installErrorExport();

const settingsFile = path.join(__dirname, 'connections.html');
let settingsWindow;
let proxyRecovery = false;
let quittingForClones = false;
let pendingTest;
let pendingSignIn;
const siwc = require('./siwc.cjs');
const accounts = require('./siwc-desktop.cjs');
const { CHATGPT_USAGE_URL } = require('./chatgpt-quota.cjs');
const chatgptQuota = require('./chatgpt-quota-desktop.cjs');
const google = require('./google-accounts.cjs');
const googleQuota = require('./google-quota-desktop.cjs');
const compactAdvisory = require('./compact-advisory-desktop.cjs');
require('./google-native-refresh.cjs').clearPreviousRenewal(app.getPath('userData'));
const googleBackup = require('./google-backup.cjs');
const googleOAuth = require('./google-oauth.cjs');
let pendingRestore;
const discovery = connections.createDiscoveryCoordinator();

function broadcastUiEvent(channel, payload) {
  settingsWindow?.webContents.send(channel, payload);
  labShell.broadcast(channel, payload);
}

function focusMasterForLogin() {
  const wins = BrowserWindow.getAllWindows();
  const win = wins[0];
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  void openConnections('accounts');
}

const cloneRuntime = cloneEnv.CLONES_ENABLED && cloneCtx.isClone
  ? require('./clone-runtime.cjs').initCloneRuntime(cloneCtx, { app })
  : null;
const errorBackends = require('./error-backends.cjs');
const cloneManager = cloneEnv.CLONES_ENABLED && !cloneCtx.isClone
  ? require('./clone-manager.cjs').createCloneManager({
      masterDir: app.getPath('userData'),
      google,
      cloudDesktop,
      electronApp: app,
      errorBackends,
      officialEndpoint: () => require('../lsDefaults').LS_CLOUD_CODE_ENDPOINT,
      onOpenMasterLogin: () => focusMasterForLogin(),
    })
  : null;
if (cloneManager) {
  google.setLeaseChecker(email => cloneManager.isAccountLeased(email));
  void cloneManager.start().catch(error => console.warn('[agy-lab] 无法启动分身控制通道：', error?.message || error));
}

app.once('ready', () => {
  if (cloneCtx.isClone) {
    app.once('will-quit', () => {
      void cloneStack?.dispose?.();
      cloneRuntime?.dispose();
      labShell.dispose();
    });
    return;
  }
  const unsubscribeCloneEvents = cloneManager
    ? cloneManager.onChange(() => broadcastUiEvent('agy-lab:clones-changed'))
    : () => {};
  const retryTimers = new Set();
  const unsubscribe = google.onRenewalChange(retryAt => {
    // The regular minute sweep can miss a short retry window. Recheck eligibility at the deadline.
    if (Number.isFinite(retryAt)) {
      const retry = setTimeout(() => {
        retryTimers.delete(retry);
        renew();
      }, Math.max(0, retryAt - Date.now()));
      retry.unref();
      retryTimers.add(retry);
    }
    broadcastUiEvent('agy-lab:google-renewal-changed');
    googleQuota.notifyChanged();
    if (cloneManager) broadcastUiEvent('agy-lab:clones-changed');
  });
  const unsubscribeSiwcQuota = chatgptQuota.subscribe(event =>
    broadcastUiEvent('agy-lab:siwc-quota-changed', event?.snapshot ?? null));
  const unsubscribeCompactAdvisory = compactAdvisory.subscribe(snapshot =>
    broadcastUiEvent('agy-lab:compact-advisory-changed', snapshot));
  const renew = () => {
    void google.renewSavedAccounts().catch(() => console.warn('[agy-lab] 无法检查已保存 Google 账号的续期状态。'));
  };
  const resetNetworkPools = () => {
    resetIdleProxySockets();
    resetIdleSockets();
  };
  const onResume = () => {
    resetNetworkPools();
    renew();
    chatgptQuota.warmUp();
  };
  const onUnlock = () => {
    resetNetworkPools();
  };
  const timer = setInterval(renew, 60000);
  timer.unref();
  powerMonitor.on('resume', onResume);
  powerMonitor.on('unlock-screen', onUnlock);
  app.once('will-quit', event => {
    if (cloneManager?.hasRunningClones() && !quittingForClones) {
      event.preventDefault();
      quittingForClones = true;
      void cloneManager.dispose().finally(() => app.quit());
      return;
    }
    clearInterval(timer);
    for (const retry of retryTimers) clearTimeout(retry);
    powerMonitor.off('resume', onResume);
    powerMonitor.off('unlock-screen', onUnlock);
    unsubscribe();
    unsubscribeSiwcQuota();
    unsubscribeCompactAdvisory();
    unsubscribeCloneEvents();
    compactAdvisory.dispose();
    void cloneStack?.dispose?.();
    void cloneManager?.dispose?.();
    labShell.dispose();
  });
  renew();
});
function isAuthorizedSettingsWindow(event) {
  return Boolean(settingsWindow && event.sender === settingsWindow.webContents &&
    event.senderFrame === event.sender.mainFrame &&
    event.senderFrame.url === pathToFileURL(settingsFile).href);
}

function register(command, fn, { withWindow = false } = {}) {
  ipcMain.handle('agy-lab:' + command, async (event, ...args) => {
    if (!isAuthorizedSettingsWindow(event) && !labShell.isEligibleHubSender(event)) {
      throw new Error('此操作仅限 AGY Lab 本地主窗口或设置窗口。');
    }
    if (withWindow) return fn(BrowserWindow.fromWebContents(event.sender), ...args);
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
register('gemini-external-models', planners => require('./cloud-desktop.cjs').geminiModels(planners));
const cloneOnlyError = () => { throw new Error('请在主体窗口管理此设置。'); };
register('siwc-accounts', () => cloneCtx.isClone ? [] : accounts.list());
register('siwc-add', async () => {
  if (cloneCtx.isClone) cloneOnlyError();
  discovery.abort('siwc');
  try {
    const list = await runSiwcSignIn(options => accounts.add(options));
    chatgptQuota.notifyChanged();
    return list;
  } finally { discovery.abort('siwc'); }
});
register('siwc-signin', async (id, reconsent) => {
  if (cloneCtx.isClone) cloneOnlyError();
  accountId(id);
  discovery.abort('siwc');
  try {
    const list = await runSiwcSignIn(options => accounts.signIn(id, { ...options, reconsent: reconsent === true }));
    chatgptQuota.notifyChanged();
    return list;
  } finally { discovery.abort('siwc'); }
});
register('siwc-activate', id => {
  if (cloneCtx.isClone) cloneOnlyError();
  discovery.abort('siwc');
  try {
    const list = accounts.setActive(accountId(id));
    chatgptQuota.notifyChanged();
    compactAdvisory.onAccountSwitched('chatgpt');
    return list;
  } finally { discovery.abort('siwc'); }
});
register('siwc-remove', async id => {
  if (cloneCtx.isClone) cloneOnlyError();
  const target = accountId(id);
  discovery.abort('siwc');
  try {
    const result = await accounts.remove(target);
    try {
      chatgptQuota.removeAccount(target);
    } catch {
      result.warning = [result.warning, '订阅账号已移除，但未能清理该账号的本机额度数据。'].filter(Boolean).join(' ');
    }
    return result;
  } finally { discovery.abort('siwc'); }
});
register('siwc-cancel-signin', () => cloneCtx.isClone ? undefined : pendingSignIn?.abort());
register('siwc-quota', force => cloneCtx.isClone ? null : chatgptQuota.getSnapshot({ force: force === true }));
register('siwc-quota-authorize', id => {
  if (cloneCtx.isClone) cloneOnlyError();
  return runSiwcSignIn(options => chatgptQuota.authorizeQuota(accountId(id), options));
});
register('siwc-quota-disconnect', id => {
  if (cloneCtx.isClone) cloneOnlyError();
  return chatgptQuota.disconnectQuota(accountId(id));
});
register('siwc-set-codex-bridge', enabled => {
  if (cloneCtx.isClone) cloneOnlyError();
  return chatgptQuota.setCodexBridgeEnabled(Boolean(enabled));
});
register('siwc-open-usage', () => shell.openExternal(CHATGPT_USAGE_URL));
function googleEmail(email) {
  if (typeof email !== 'string') throw new Error('该 Google 账号已移除。');
  return email;
}
register('google-accounts', async () => {
  if (cloneCtx.isClone) return cloneRuntime.listAccounts();
  return { ...await google.list(), importAvailable: googleOAuth.isConfigured() };
});
register('google-switch', async email => {
  const target = googleEmail(email);
  if (cloneCtx.isClone) return cloneRuntime.requestSwitch(target);
  const result = await google.switchTo(target);
  compactAdvisory.onAccountSwitched('google');
  googleQuota.notifyChanged();
  return result;
});
register('compact-advisory', () => cloneCtx.isClone
  ? { thresholds: { contextTokens: 200_000, quotaFraction: 0.2 }, conversations: {}, switchGuard: { chatgpt: null, google: null } }
  : compactAdvisory.getSnapshot());
register('dismiss-compact-advisory', conversationId => cloneCtx.isClone ? null : compactAdvisory.dismiss(conversationId));
register('google-add', async () => {
  if (cloneCtx.isClone) {
    await cloneRuntime.openMasterLogin();
    return cloneRuntime.listAccounts();
  }
  return google.prepareAdd();
});
register('google-backup-preview', text => {
  if (cloneCtx.isClone) cloneOnlyError();
  if (!googleOAuth.isConfigured()) throw new Error('此版本未启用 Google 账号导入。');
  return googleBackup.preview(text, { selectionIds: true });
});
register('google-backup-import', async (text, indexes) => {
  if (cloneCtx.isClone) cloneOnlyError();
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
        const saved = await google.importBackup(text, index, { signal: operation.signal });
        results.push({ index, email: saved.email, current: saved.current });
      } catch (error) {
        if (operation.signal.aborted) throw error;
        results.push({ index, error: error.message });
      }
    }
    googleQuota.notifyChanged();
    return { ...await google.list(), importAvailable: true, results };
  } finally { pendingRestore = undefined; }
});
register('google-remove', async email => {
  if (cloneCtx.isClone) cloneOnlyError();
  const target = googleEmail(email);
  const result = await google.remove(target);
  googleQuota.removeAccount(target);
  return result;
});
register('storage-warning', () => process.platform === 'linux'
  ? storageWarning(secureStorageAvailable(safeStorage), app.getPath('userData')) : undefined);
register('list', () => connections.describeConnections().map(row => ({
  ...row, skippedLevels: skippedModelLevels(row.id),
})));
register('discover', input => discovery.run(input));
// The language server reads the model catalogue at startup, so changes apply after a restart.
register('save-discovered', (parent, input) => connections.saveDiscoveredModels(input, async ({ host, models }) => {
  if (!parent || parent.isDestroyed()) return false;
  const zh = parent === settingsWindow || app.getLocale().startsWith('zh');
  const names = models.slice(0, 6).map(name => name.replace(/[\p{Cc}\p{Cf}]/gu, ' ')).join('\n');
  const list = models.length > 6 ? names + '\n…' : names;
  const effect = zh
    ? '这些模型的现有会话和编排从下次请求起使用新 Key，保留原设置。取消将放弃本批更改。'
    : 'Existing chats and Orchestrator tasks will use the new key on their next request. Settings stay the same. Cancel to discard this batch.';
  const { response } = await dialog.showMessageBox(parent, {
    type: 'question', buttons: zh ? ['取消', '替换并保存'] : ['Cancel', 'Replace and save'],
    cancelId: 0, defaultId: 0, noLink: true,
    message: zh ? `替换 ${host} 上 ${models.length} 个模型的 API Key？` : `Replace the API key for ${models.length} model(s) on ${host}?`,
    detail: effect + '\n\n' + list,
  });
  return response === 1 && !parent.isDestroyed();
}), { withWindow: true });
register('remove', connections.removeConnection);
register('set-context', connections.setContextTokens);
register('set-orchestrator-context', connections.setOrchestratorContextTokens);
register('set-efforts', connections.setReasoningEfforts);
register('set-wire-api', connections.setWireApi);
register('set-cache-profile', connections.setCacheProfile);
register('set-orchestrator-only', connections.setOrchestratorOnly);
register('set-placement', connections.setPlacement);
register('set-image-support', connections.setImageSupport);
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
register('compact-get', () => {
  try { return { config: compactController().read() }; }
  catch (error) { return { config: defaultCompactConfig(), error: modelFailureMessage(error) }; }
});
register('compact-set', input => compactController().write(input));
register('compact-test', async overrideConfig => {
  if (pendingTest) throw new Error('正在测试连接。');
  const controller = new AbortController();
  pendingTest = controller;
  let target;
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
    target = await compactController().resolve(signal, overrideConfig);
    if (!target) throw new Error('请先选择用于 Compact 的模型连接。');
    const result = await probeCompactModel({ connection: target.connection, reasoningEffort: target.variant.effort }, signal);
    if (!result.ok) throw new Error(result.message);
    return result.message;
  } catch (error) {
    throw new Error(modelFailureMessage(error, target?.connection.apiKey));
  } finally { pendingTest = undefined; }
});
register('history-mode', () => ({ mode: history.readMode(app.getPath('userData')), active: history.activeMode() }));
register('set-history-mode', mode => history.writeMode(app.getPath('userData'), mode));
function subagentModelsSnapshot(userData) {
  return {
    policy: readSubagentPolicy(userData),
    availableModels: require('./cloud-desktop.cjs').availableSubagentModels(),
  };
}
register('subagent-models', () => subagentModelsSnapshot(app.getPath('userData')));
register('set-subagent-models', input => {
  const userData = app.getPath('userData');
  const policy = writeSubagentPolicy(userData, input);
  broadcastUiEvent('agy-lab:subagent-models-changed', policy);
  return { policy, availableModels: require('./cloud-desktop.cjs').availableSubagentModels() };
});
register('orchestrator-review', () => orchestratorReview.reviewState(app.getPath('userData')));
register('model-idle', () => ({ ...modelIdle.getModelIdleState(), ...(cloneCtx.isClone ? { clone: true } : {}) }));
register('set-model-idle', value => {
  if (cloneCtx.isClone) throw new Error('分身模式下请在主体应用设置外部模型空闲超时。');
  const state = modelIdle.saveModelIdle(value);
  broadcastUiEvent('agy-lab:model-idle-changed', state);
  return state;
});
register('set-orchestrator-review', async value => {
  const result = await orchestratorReview.saveReviewInterval(value, {
    userDataDir: app.getPath('userData'),
    proxyRecovery,
    restartWith: proxyRecovery ? undefined : restarter.restartWith,
  });
  if (result.changed) {
    const { changed, restarted, ...state } = result;
    broadcastUiEvent('agy-lab:orchestrator-review-changed', state);
  }
  return result;
});
async function saveProxy(input, { onlyRestartIfChanged = false } = {}) {
  const state = await proxy.saveProxySettings(input, { restart: !proxyRecovery, onlyRestartIfChanged });
  if (!proxyRecovery) return state;
  return { ...state, activeSummary: '代理设置已保存，请退出并重新打开 Lab。' };
}
register('proxy-state', () => proxy.getProxyState({ startupRecovery: proxyRecovery }));
register('set-proxy', input => saveProxy(input));
register('refresh-proxy', () => saveProxy({ mode: 'system' }, { onlyRestartIfChanged: true }));
register('mcp-sync-mode', () => mcpSync.getSyncState(app.getPath('userData')));
register('set-mcp-sync-mode', mode => {
  const userData = app.getPath('userData');
  mcpSync.writeMode(userData, mode);
  return mcpSync.getSyncState(userData);
});
function assertMcpManualImportAllowed(userData) {
  if (mcpSync.activeMode() === 'shared' || mcpSync.readMode(userData) === 'shared') {
    throw new Error('已开启全局 MCP 同步，切回「独立」并重启 Lab 后才能手动导入。');
  }
}
register('mcp-import-preview', text => {
  const userData = app.getPath('userData');
  assertMcpManualImportAllowed(userData);
  return mcpImport.inspectMcpJson(text, userData);
});
register('mcp-import-apply', (text, previewId, names) => {
  const userData = app.getPath('userData');
  assertMcpManualImportAllowed(userData);
  return mcpImport.importMcpJson(text, previewId, names, userData);
});
register('open-lab-config-dir', async () => {
  const directory = mcpImport.ensureMcpConfigDir(app.getPath('userData'));
  if (await shell.openPath(directory)) throw new Error('无法打开 Lab 配置目录。');
});
register('show-cloud-inventory', () => showCloudInventory());
register('export-errors', () => showErrorExport());
register('check-for-updates', () => {
  if (cloneCtx.isClone) throw new Error('请在主体窗口检查更新。');
  return require('./updater-desktop.cjs').handleMenuClick();
});
const cloneStack = cloneEnv.CLONES_ENABLED
  ? require('./clone-ipc.cjs').createCloneStack({
      cloneCtx,
      register,
      broadcastUiEvent,
      cloneManager,
      cloneRuntime,
      googleQuota,
      chatgptQuota,
      connections,
      electronApp: app,
      onMasterLogin: () => focusMasterForLogin(),
    })
  : null;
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
      if (!supportsSpeed(connection, speed.id)) throw new Error(`该连接不支持 ${speed.label} 版。`);
      if (connection[speed.field] !== true) throw new Error(`请先为这个模型勾选「同时提供 ${speed.label} 版」。`);
      return await probeChat(connection, signal, { serviceTier: speed.id });
    }
    return await probeChat(connection, signal);
  } finally {
    pendingTest = undefined;
  }
});

function openConnectionsWindow() {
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
    discovery.abort();
    settingsWindow = undefined;
  });
  void settingsWindow.loadFile(settingsFile);
}

function openConnections() {
  // The fork's full settings include Auto review and model placement controls
  // which are not part of the upstream Hub panel.
  openConnectionsWindow();
}

function openProxyRecovery(message) {
  proxyRecovery = true;
  openConnectionsWindow();
  return dialog.showMessageBox(settingsWindow, {
    type: 'warning', title: '语言服务未启动', message,
    detail: '请在「网络代理」中保存设置，然后退出并重新打开 Lab。',
  });
}

function showCloudInventory() {
  const file = inventoryPath();
  if (fs.existsSync(file)) shell.showItemInFolder(file);
  else void shell.openPath(path.dirname(file));
}

const menuHandlers = {
  Connections: () => openConnections(),
  CloudInventory: showCloudInventory,
  ExportErrors: showErrorExport,
  CheckForUpdates: () => require('./updater-desktop.cjs').handleMenuClick(),
};

function labMenuItems() {
  return menuActions.map(({ actionId, menuId, label }) => ({ id: menuId, label, click: menuHandlers[actionId] }));
}

function addModelMenu(menu) {
  if (cloneCtx.isClone || menu.getMenuItemById('agy-lab-connections')) return;
  const submenu = menu.items[0]?.submenu;
  if (!submenu) return;
  labMenuItems().forEach((item, index) => {
    submenu.insert(Math.min(index + 1, submenu.items.length), new MenuItem(item));
  });
}

function addTrayMenu(insertTrayMenuItem) {
  if (cloneCtx.isClone) return;
  insertTrayMenuItem(3, { type: 'separator' });
  labMenuItems().forEach((item, index) => insertTrayMenuItem(4 + index, item));
}

const linuxDesktopAction = cloneCtx.isClone
  ? { ready() {}, handle() { return false; } }
  : createDesktopAction(menuHandlers);
module.exports = { addModelMenu, addTrayMenu, linuxDesktopAction, openProxyRecovery };
