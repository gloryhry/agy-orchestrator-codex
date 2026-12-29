'use strict';

// Extraction of clone, history-sync, Master Bot, and remote IM channel IPC lifetimes.
// Keeps lab/main.cjs lean while giving Master and Clone modes clean handler registration.
function createCloneStack({
  cloneCtx,
  register,
  broadcastUiEvent,
  cloneManager = null,
  cloneRuntime = null,
  googleQuota = null,
  chatgptQuota = null,
  connections = null,
  electronApp,
  onMasterLogin = null,
  botChannelsFactory = null,
} = {}) {
  if (cloneCtx?.isClone) {
    register('clone-self', () => cloneRuntime.getBadge());
    register('clone-open-master-login', () => cloneRuntime.openMasterLogin());
    register('clone-sync-history', () => cloneRuntime.syncHistoryNow());
    register('clone-history-status', () => cloneRuntime.getHistoryStatus());
    return { dispose: () => cloneRuntime?.dispose() };
  }

  const masterDir = electronApp.getPath('userData');
  const conversationClient = require('./clone-conversation-client.cjs');
  const { createWorkspaceGuard } = require('./workspace-guard.cjs');
  const { createBotTools } = require('./bot-tools.cjs');
  const { createBotEngine } = require('./bot-engine.cjs');
  const { createBotChannelManager } = require('./bot-channels.cjs');

  const botTools = createBotTools({
    masterDir,
    cloneManager,
    googleQuota,
    chatgptQuota,
    conversationClient,
    workspaceGuard: createWorkspaceGuard(),
  });
  const botEngine = createBotEngine({
    masterDir,
    botTools,
    listConnections: () => (connections ? connections.describeConnections() : []),
    resolveConnection: (id, signal) => connections.resolveConnection(id, signal),
    generateFn: require('./provider.cjs').generate,
  });

  cloneManager.setMasterRunningIdsProvider(async () => {
    const ep = cloneManager.getMasterEndpoint();
    if (!ep) return [];
    try {
      const res = await conversationClient.listConversations(ep, { pageSize: 50, includeArchived: false });
      return (res?.conversations || [])
        .filter(c => c.state?.runState === 'RUN_STATE_RUNNING' || c.state?.runState === 'RUN_STATE_CANCELLING')
        .map(c => c.id);
    } catch {
      return [];
    }
  });

  const { safeStorage } = require('electron');
  const encryption = {
    isAvailable: () => safeStorage.isEncryptionAvailable(),
    encrypt: text => safeStorage.encryptString(text),
    decrypt: bytes => safeStorage.decryptString(bytes),
  };
  const botChannels = (botChannelsFactory || createBotChannelManager)({
    masterDir,
    encryption,
    botEngine,
  });

  botEngine.startMonitor(15_000);
  void botChannels.startEnabledChannels().catch(() => {});

  const offBotEvent = botEngine.onEvent(event => broadcastUiEvent('agy-lab:bot-event', event));
  const offChannels = botChannels.onChange?.((state) => broadcastUiEvent('agy-lab:bot-channels-changed', state)) || null;

  register('clone-self', () => ({ isClone: false }));
  register('clone-state', () => cloneManager.getState());
  register('clone-create', input => cloneManager.createClone(input));
  register('clone-update', (id, patch) => cloneManager.updateClone(id, patch));
  register('clone-delete', id => cloneManager.deleteClone(id));
  register('clone-launch', (id, googleEmail) => cloneManager.launchClone(id, googleEmail ? { googleEmail } : {}));
  register('clone-stop', id => cloneManager.stopClone(id));
  register('clone-switch-account', (id, email) => cloneManager.switchCloneAccount(id, email));
  register('clone-open-master-login', async () => {
    onMasterLogin?.();
    return true;
  });
  register('clone-sync-history', async cloneId => {
    const result = await cloneManager.syncHistory(cloneId ? { cloneId } : {});
    broadcastUiEvent('agy-lab:clone-history-changed');
    return result;
  });
  register('clone-history-status', () => cloneManager.getHistoryStatus());
  register('clone-tasks', opts => botTools.execute('list_tasks', opts || {}, { scope: 'desktop' }));
  register('clone-dispatch-task', args => botTools.execute('dispatch_task', args || {}, { scope: 'desktop' }));
  register('clone-handoff-task', args => botTools.execute('handoff_task', args || {}, { scope: 'desktop' }));
  register('bot-state', () => botEngine.getState());
  register('bot-config', patch => botEngine.setConfig(patch || {}));
  register('bot-send', ({ text } = {}) => botEngine.sendMessage({ text, channel: 'desktop', senderId: 'local' }));
  register('bot-clear', () => botEngine.clearHistory());
  register('bot-channels-state', () => ({ channels: botChannels.getState(), audit: botChannels.readAuditLog(20) }));
  register('bot-channel-save', (type, patch) => botChannels.saveChannel(type, patch || {}));
  register('bot-channel-toggle', (type, enabled) => botChannels.toggleChannel(type, enabled));
  register('bot-channel-test', type => botChannels.testChannel(type));
  register('bot-audit-log', (limit = 50) => botChannels.readAuditLog(limit));

  return {
    botEngine,
    botTools,
    botChannels,
    async dispose() {
      offBotEvent?.();
      offChannels?.();
      botEngine.stopMonitor();
      await botChannels.dispose?.();
    },
  };
}

module.exports = { createCloneStack };
