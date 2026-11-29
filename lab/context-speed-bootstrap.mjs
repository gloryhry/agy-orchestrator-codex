// The host auto-injects its SDK only for the literal command "node". Enhanced
// builds run Electron as Node instead, so register the same host SDK explicitly.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const gemini = fileURLToPath(new URL('../../../../../', import.meta.url));
const roots = [join(gemini, 'config'), gemini, join(gemini, 'agy-lab')];
const loaders = roots.flatMap(root => [
  join(root, 'lib/node_modules/sidecar_sdk/register_loader.js'),
  join(root, 'node_modules/sidecar_sdk/register_loader.js'),
]);
const loader = loaders.find(file => existsSync(file));
if (!loader) throw new Error('The Lab language server has not prepared the Sidecar SDK');
await import(pathToFileURL(loader).href);
await import('./main.mjs');
