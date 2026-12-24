'use strict';

// The desktop's single Cloud Code proxy, with state in the Electron user data directory.
const path = require('node:path');
const { startCloudProxy } = require('./cloud-proxy.cjs');
const { disableAicodeRouting } = require('./orchestrator-roles.cjs');
const { applySubagentPolicyToExperiments, extractCatalogueModels, readSubagentPolicy } = require('./subagent-models.cjs');
const { createExternalActivityTracker } = require('./external-activity.cjs');
const { createCompactController } = require('./compact-config.cjs');
const { createCompactTracker } = require('./compact-tracker.cjs');
const { desktopInventory, latestDesktopInventory } = require('./desktop-inventories.cjs');

const externalActivity = createExternalActivityTracker();
globalThis.__agyLabExternalActivity = externalActivity;
// Model call counts for automatic Compact, shared by local, SSH and WSL language servers.
const compactTracker = createCompactTracker();

let shared;
let activeInventory;
let activeProxy;
let gemini;
let cachedCatalogue = null;
let skippedByConnection = new Map();

function skippedModelLevels(connectionId) {
  return skippedByConnection.get(connectionId);
}

function inventoryPath() {
  const { app } = require('electron');
  return latestDesktopInventory(app.getPath('userData'), activeInventory?.currentPath());
}

function autoReviewController() {
  const { app } = require('electron');
  const connections = require('./connections.cjs');
  return require('./auto-review.cjs').createAutoReviewController({
    directory: app.getPath('userData'),
    listConnections: connections.listConnections,
    getConnection: connections.resolveConnection,
    getChatgptAccessToken: require('./siwc-desktop.cjs').getAccessToken,
  });
}

function compactController() {
  const { app } = require('electron');
  const connections = require('./connections.cjs');
  const siwcAccounts = require('./siwc-desktop.cjs');
  return createCompactController({
    directory: app.getPath('userData'),
    listConnections: connections.listConnections,
    getConnection: connections.resolveConnection,
    getChatgptAccessToken: siwcAccounts.getAccessToken,
    listChatgptAccounts: siwcAccounts.list,
  });
}

// Returns the endpoint the main language server should use; starts the proxy once per process.
function nativeRoute() {
  const { app } = require('electron');
  const connections = require('./connections.cjs');
  const { generate } = require('./provider.cjs');
  const { SlotTable, skippedLevels } = require('./native-models.cjs');
  const { SignatureStore } = require('./native-signatures.cjs');
  const { createNativeRoute } = require('./native-route.cjs');
  const { PromptStability } = require('./prompt-stability.cjs');
  const chatgptQuota = require('./chatgpt-quota-desktop.cjs');
  const data = app.getPath('userData');
  const slotTable = new SlotTable(path.join(data, 'native-model-slots.json'));
  const route = createNativeRoute({
    listConnections: connections.listConnections,
    getConnection: connections.resolveConnection,
    autoReview: autoReviewController(),
    compact: compactController(),
    compactTracker,
    generate,
    activity: externalActivity,
    onSiwcGeneration: event => chatgptQuota.recordGeneration(event),
    slotTable,
    signatures: new SignatureStore(path.join(data, 'native-signatures.json')),
    stability: new PromptStability(path.join(data, 'native-tool-catalog.json'), undefined, {
      sessionsFile: path.join(data, 'native-prompt-sessions.json'),
    }),
    includeOrchestratorExec: true,
    onCatalogueSkipped(variants) {
      const groups = Map.groupBy(variants, variant => variant.connectionId);
      skippedByConnection = new Map(Array.from(groups, ([id, group]) => [id, skippedLevels(group)]));
    },
  });
  gemini = require('./desktop-gemini.cjs').desktopGemini({
    route, slotTable, listConnections: connections.listConnections, appDataDir: path.join(data, 'gemini', 'agy-lab'),
  });
  return {
    ...route,
    rewriteCatalogue(catalogue) {
      const rewritten = route.rewriteCatalogue(catalogue);
      cachedCatalogue = rewritten;
      return rewritten;
    },
    rewriteExperiments: document =>
      applySubagentPolicyToExperiments(disableAicodeRouting(document), readSubagentPolicy(data)),
    gemini,
  };
}

function availableSubagentModels() {
  const connections = require('./connections.cjs');
  return extractCatalogueModels(cachedCatalogue, connections.listConnections());
}

function geminiModels(planners) {
  return gemini?.models(planners) ?? { models: [], groupedModels: {} };
}

function geminiEnvironment(url) {
  return gemini.environment(url);
}

// The proxy in front of `officialEndpoint`, started once per process.
function sharedProxy(officialEndpoint) {
  if (!shared) {
    const { app } = require('electron');
    const runInventory = desktopInventory(app.getPath('userData'));
    activeInventory = runInventory;
    app.once?.('will-quit', () => { runInventory.close(); });
    const pending = startCloudProxy({
      upstream: officialEndpoint, inventoryFile: runInventory.file, external: nativeRoute(),
      subscriptionDirectory: app.getPath('userData'), observeNativeCache: true,
    }).then(proxy => {
      if (shared === pending) activeProxy = proxy;
      return {
        ...proxy,
        async close() {
          try {
            await proxy.close();
          } finally {
            if (activeProxy === proxy) activeProxy = undefined;
            runInventory.close();
          }
        },
      };
    }).catch(error => {
      if (shared === pending) {
        shared = undefined;
        activeProxy = undefined;
      }
      if (activeInventory === runInventory) activeInventory = undefined;
      throw error;
    });
    shared = pending;
  }
  return shared;
}

function resetIdleSockets() {
  activeProxy?.resetIdleSockets();
}

async function cloudEndpoint(officialEndpoint) {
  return (await sharedProxy(officialEndpoint)).url;
}

function closeProxyOnQuit(app) {
  app.once('will-quit', () => {
    if (!shared) return;
    // The host owns the quit sequence. Open spool handles are removed by the OS.
    void shared.then(proxy => proxy.close()).catch(error => {
      const code = /^[A-Z0-9_]{1,32}$/.test(error.code || '') ? error.code : 'INTERNAL_ERROR';
      console.error(`[agy-lab] Could not close the local cloud proxy (${code})`);
    });
  });
}

module.exports = {
  availableSubagentModels, geminiModels, geminiEnvironment, closeProxyOnQuit, resetIdleSockets,
  sharedProxy, cloudEndpoint, inventoryPath, skippedModelLevels, autoReviewController, compactController,
};
