'use strict';

// The desktop's single Cloud Code proxy, with state in the Electron user data directory.
const path = require('node:path');
const { startCloudProxy } = require('./cloud-proxy.cjs');
const { disableAicodeRouting } = require('./orchestrator-roles.cjs');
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
let skippedByConnection = new Map();

function skippedModelLabels(connectionId) {
  return skippedByConnection.get(connectionId)?.map(variant => variant.label);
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
  const { SlotTable } = require('./native-models.cjs');
  const { SignatureStore } = require('./native-signatures.cjs');
  const { createNativeRoute } = require('./native-route.cjs');
  const { PromptStability } = require('./prompt-stability.cjs');
  const chatgptQuota = require('./chatgpt-quota-desktop.cjs');
  const data = app.getPath('userData');
  return {
    ...createNativeRoute({
      listConnections: connections.listConnections,
      getConnection: connections.resolveConnection,
      autoReview: autoReviewController(),
      compact: compactController(),
      compactTracker,
      generate,
      activity: externalActivity,
      onSiwcGeneration: event => chatgptQuota.recordGeneration(event),
      slotTable: new SlotTable(path.join(data, 'native-model-slots.json')),
      signatures: new SignatureStore(path.join(data, 'native-signatures.json')),
      stability: new PromptStability(path.join(data, 'native-tool-catalog.json'), undefined, {
        sessionsFile: path.join(data, 'native-prompt-sessions.json'),
      }),
      onCatalogueSkipped(variants) {
        skippedByConnection = Map.groupBy(variants, variant => variant.connectionId);
      },
    }),
    rewriteExperiments: disableAicodeRouting,
  };
}

// The proxy in front of `officialEndpoint`, started once per process.
function sharedProxy(officialEndpoint) {
  if (!shared) {
    const { app } = require('electron');
    const runInventory = desktopInventory(app.getPath('userData'));
    activeInventory = runInventory;
    app.once?.('will-quit', () => { runInventory.close(); });
    shared = startCloudProxy({
      upstream: officialEndpoint, inventoryFile: runInventory.file, external: nativeRoute(),
    }).then(proxy => ({
      ...proxy,
      async close() {
        try {
          await proxy.close();
        } finally {
          runInventory.close();
        }
      },
    })).catch(error => {
      shared = undefined;
      if (activeInventory === runInventory) activeInventory = undefined;
      throw error;
    });
  }
  return shared;
}

async function cloudEndpoint(officialEndpoint) {
  return (await sharedProxy(officialEndpoint)).url;
}

module.exports = {
  sharedProxy, cloudEndpoint, inventoryPath, skippedModelLabels, autoReviewController, compactController,
};
