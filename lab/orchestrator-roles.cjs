'use strict';

// The CLI picks Orchestrator planners and executors from the `orchestrator-model-roles`
// experiment flag: {"orchestrators": [...], "executors": [...]}, model names without the
// effort suffix. Lab models are added to both lists, as the desktop renderer patch does.
const { groupsFor } = require('./native-models.cjs');

const ROLE_FLAG = 'orchestrator-model-roles';
// Keep Lab's desktop and CLI language services on the Cloud Code transport so the local
// proxy sees experiment polls and generations. Desktop role selection stays in the renderer.
const AICODE_ROUTING = new Set([
  'use-aicode-mendel', 'shadow-call-aicode-mendel', 'use-aicode-jetski-endpoint',
  'use-aicode-preprod-endpoint', 'enable-inference-traffic-migration', 'shadow-call-aicode-models',
]);

function disableAicodeRouting(document) {
  for (const item of document?.flags ?? []) {
    if (AICODE_ROUTING.has(item?.name) && item.boolValue === true) item.boolValue = false;
  }
  return document;
}

function labModelNames(connections) {
  return connections.flatMap(groupsFor).flatMap(({ group, variants }) => [group, ...variants.map(variant => variant.id)]);
}

function allowLabRoles(document, connections) {
  disableAicodeRouting(document);
  const flag = document?.flags?.find(item => item?.name === ROLE_FLAG && typeof item.stringValue === 'string');
  if (!flag) return document;
  const roles = JSON.parse(flag.stringValue);
  const names = labModelNames(connections);
  for (const key of ['orchestrators', 'executors']) {
    if (!Array.isArray(roles[key])) throw new Error(`Unsupported ${ROLE_FLAG} flag`);
    roles[key] = [...new Set([...roles[key], ...names])];
  }
  flag.stringValue = JSON.stringify(roles);
  return document;
}

module.exports = { allowLabRoles, disableAicodeRouting };
