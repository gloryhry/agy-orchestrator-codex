'use strict';

const http = require('node:http');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { createGeminiRestHandler } = require('./gemini-rest.cjs');
const { cliInventory } = require('./cli-inventories.cjs');
const { Inventory } = require('./cloud-inventory.cjs');
const { startCloudProxy } = require('./cloud-proxy.cjs');
const { SlotTable } = require('./native-models.cjs');
const { createNativeRoute } = require('./native-route.cjs');
const { allowLabRoles } = require('./orchestrator-roles.cjs');
const { SignatureStore } = require('./native-signatures.cjs');
const { CliSignatures } = require('./cli-signatures.cjs');
const { PromptStability } = require('./prompt-stability.cjs');
const { generate } = require('./provider.cjs');
const { withCliLock } = require('./cli-lock.cjs');
const { createAutoReviewController } = require('./auto-review.cjs');
const { createChatgptQuotaStore } = require('./chatgpt-quota.cjs');
const { createCompactController } = require('./compact-config.cjs');
const { createCompactTracker } = require('./compact-tracker.cjs');

function cliQuotaObserver(stateDir) {
  const store = createChatgptQuotaStore({ file: path.join(stateDir, 'chatgpt-quota.json'), lock: withCliLock });
  return event => store.recordGeneration(event);
}

// Each terminal run counts its own conversations; counts are not shared across runs.
function cliCompact({ listConnections, getConnection, chatgptToken, listChatgptAccounts }, stateDir) {
  return {
    compact: createCompactController({
      directory: stateDir, listConnections, getConnection, getChatgptAccessToken: chatgptToken,
      listChatgptAccounts, withLock: withCliLock,
    }),
    compactTracker: createCompactTracker(),
  };
}

async function startCliRuntime(connections, stateDir) {
  const { listConnections, getConnection, chatgptToken } = connections;
  const key = randomBytes(32).toString('hex');
  const route = createNativeRoute({
    listConnections,
    getConnection,
    generate,
    ...cliCompact(connections, stateDir),
    autoReview: createAutoReviewController({
      directory: stateDir, listConnections, getConnection, getChatgptAccessToken: chatgptToken, withLock: withCliLock,
    }),
    onSiwcGeneration: cliQuotaObserver(stateDir),
    signatures: new SignatureStore(undefined, { cliDirectory: path.join(stateDir, 'signatures') }),
    stability: new PromptStability(path.join(stateDir, 'native-tool-catalog.json'), withCliLock, {
      sessionsFile: path.join(stateDir, 'native-prompt-sessions.json'),
    }),
  });
  const inventoryRun = cliInventory(stateDir, 'local');
  const inventory = new Inventory(inventoryRun.file);
  const handle = createGeminiRestHandler({
    route, listConnections, token: key, inventory, appDataDir: path.join(stateDir, 'gemini', 'agy-lab-cli'),
  });
  const pending = new Set();
  const server = http.createServer(async (request, response) => {
    const handling = handle(request, response);
    pending.add(handling);
    try {
      await handling;
    } finally {
      pending.delete(handling);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    key,
    async close() {
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
      // Closing the socket aborts an active generation, whose diagnostic still belongs to this run.
      await Promise.all(pending);
      inventory.close();
      inventoryRun.close();
    },
  };
}

// Google sign-in mode: the official CLI talks to Cloud Code through this proxy. Google requests
// are forwarded byte for byte. Lab's models join the catalogue and are answered locally.
// The CLI uses the experiments response to choose which models can take either role.
async function startCliCloudProxy(connections, stateDir, upstream) {
  const { listConnections, getConnection, chatgptToken } = connections;
  const inventory = cliInventory(stateDir, 'google');
  const slotFile = path.join(stateDir, 'native-model-slots.json');
  const signatureFile = path.join(stateDir, 'native-signatures.json');
  const route = createNativeRoute({
    listConnections, getConnection, generate,
    ...cliCompact(connections, stateDir),
    autoReview: createAutoReviewController({
      directory: stateDir, listConnections, getConnection, getChatgptAccessToken: chatgptToken, withLock: withCliLock,
    }),
    onSiwcGeneration: cliQuotaObserver(stateDir),
    slotTable: new SlotTable(slotFile),
    signatures: new SignatureStore(signatureFile, { cliStore: new CliSignatures(signatureFile, withCliLock) }),
    stability: new PromptStability(path.join(stateDir, 'native-tool-catalog.json'), withCliLock, {
      sessionsFile: path.join(stateDir, 'native-prompt-sessions.json'),
    }),
  });
  const proxy = await startCloudProxy({
    upstream,
    inventoryFile: inventory.file,
    external: {
      ...route,
      // Two terminals can be using different snapshots of the same model configuration.
      rewriteCatalogue: document => withCliLock(slotFile, () => route.rewriteCatalogue(document)),
      rewriteExperiments: (document, fetchCatalogue) => allowLabRoles(document, listConnections(), fetchCatalogue),
    },
  });
  return {
    url: proxy.url,
    async close() {
      await proxy.close();
      inventory.close();
    },
  };
}

module.exports = { startCliRuntime, startCliCloudProxy };
