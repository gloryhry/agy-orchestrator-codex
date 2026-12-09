// Dead/high-risk upstream modules removed or replaced with zero-risk stubs when bundling
// WhiteBr1ck/agy-powertools (MIT) into AGY Lab. Eliminates keychain/account switching,
// relaunch/taskkill workers, standalone updaters, external MCP/Codex scrapers, plaintext
// AI-key storage, SSH remote scrapers, and DOM auto-allow clickers from the built app.

export const REMOVED_LIB_FILES = [
  'mac-switch-worker.mjs',
  'sidecar-ui.mjs',
  'package.mjs',
  'runtime-control.mjs',
  'external-compaction.mjs',
  'worker-process.mjs',
  'model-context.mjs',
  'native-beta-ai.js',
  'claude-bridge.mjs',
  'companion-adapter-bridge.mjs',
  'external-wakeup.mjs',
  'local-html-preview.mjs',
  'sidecar-office-ui.mjs',
  'webdav-local.mjs',
  'webdav-snapshot.mjs',
];

export const STUBBED_LIB_MODULES = Object.freeze({
  'acp-discovery.mjs': `import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
export const EXTERNAL_ACP_SOURCES = new Set(['t3', 'orca', 'acp']);
export const isExternalAcpSource = source => EXTERNAL_ACP_SOURCES.has(source);
export function usageDirKey(dataDir, platform = process.platform) {
  const clean = typeof dataDir === 'string' ? dataDir : '';
  return platform === 'win32' ? clean.toLowerCase() : clean;
}
export function canonicalPathIdentity(targetPath) {
  let canonPath;
  try { canonPath = usageDirKey(realpathSync.native(targetPath)); }
  catch { canonPath = usageDirKey(resolve(targetPath)); }
  try {
    const stat = statSync(targetPath, { bigint: true });
    return { canonPath, devIno: stat.ino ? stat.dev + ':' + stat.ino : '', isFile: stat.isFile(), isDirectory: stat.isDirectory() };
  } catch {
    return { canonPath, devIno: '', isFile: false, isDirectory: false };
  }
}
export const isT3AcpEnabled = () => false;
export const isOrcaAcpEnabled = () => false;
export const discoverExternalAcpSources = () => [];
export const clearAcpDiscoveryCaches = () => {};
`,
  'safety-monitor.mjs': `export function createSafetyMonitor() {
  return { requests: async () => ({ events: [], revision: '' }), clear() {} };
}
`,
  'companion-mods.mjs': `export const isValidCompanionModId = () => false;
export const isValidCompanionAdapterId = () => false;
export const listCompanionMods = () => ({ ok: true, mods: [], catalog: [], labManaged: true });
`,
  'prompt-enhancer.mjs': `export const ENHANCE_TIMEOUT_MS = 45_000;
export function createPromptEnhancer() {
  return { enhance: async () => ({ ok: false, code: 'disabled', labManaged: true }), abort() {} };
}
`,
  'webdav-client.mjs': `export const SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;
export const webdavError = code => Object.assign(new Error('AGY Lab 已停用 WebDAV 同步'), { code });
`,
  'webdav-keyring.mjs': `export function createWebdavKeyring() {
  return { present: async () => false, read: async () => '', write: async () => {}, remove: async () => {} };
}
`,
  'webdav-sync.mjs': `export function createWebdavSync() {
  return {
    configure: async () => { throw new Error('AGY Lab 已停用 WebDAV 同步'); },
    dispatch: async () => ({ ok: false, enabled: false, labManaged: true }),
    invalidate() {},
  };
}
`,
  'native-scope-bridge.mjs': `async function evaluate(client, expression, contextId) {
  const response = await client.send('Runtime.evaluate', { expression, returnByValue: true, contextId });
  if (response?.exceptionDetails) throw new Error('Antigravity compatibility: renderer context unavailable');
  return response?.result?.value;
}
export async function exportClosedBundleScope(client, { contextId } = {}) {
  const exported = await evaluate(client, 'Object.keys(globalThis.__agyScopeExports || {}).length', contextId);
  if (!exported) throw new Error('Antigravity compatibility: build-time scope bridge is unavailable');
  return { ok: true, exported };
}
export async function installClosedBundleHooks(client, rawNames = [], { contextId } = {}) {
  const names = [...new Set((Array.isArray(rawNames) ? rawNames : []).filter(name =>
    typeof name === 'string' && /^[A-Za-z_$][\\w$]{0,63}$/.test(name)))].slice(0, 16);
  if (!names.length) return { ok: true, hooked: [], reused: [] };
  const reused = await evaluate(client, JSON.stringify(names) +
    '.filter(name => Object.hasOwn(globalThis.__agyScopeTrampolines || {}, name))', contextId);
  if (!Array.isArray(reused)) throw new Error('Antigravity compatibility: build-time hooks unavailable');
  return { ok: reused.length > 0, hooked: [], reused, failed: names.filter(name => !reused.includes(name)) };
}
`,
  'accounts.mjs': `export function createAccountsStore() {
  return {
    canRecordQuota: (_email, { multiAccountEnabled = false } = {}) => !multiAccountEnabled,
    count: () => 0,
    list: () => ({ accounts: [], activeId: '', vaultSupported: false, labManaged: true }),
    listAsync: async () => ({ accounts: [], activeId: '', vaultSupported: false, labManaged: true }),
  };
}
`,
  'credential-vault.mjs': `export function sshHostScope(host) {
  return String(host || '').trim().toLowerCase() || 'default';
}
`,
  'ssh-account.mjs': `export function sshConnectionKey(conn) {
  return typeof conn === 'string' ? conn : String(conn?.host || '');
}
export function createSshAccountStore() {
  return {
    observe: () => ({ email: '' }),
    resolveRequestEmail: () => '',
    activeEmail: () => '',
    accounts: () => [],
  };
}
`,
  'ssh-accounts-store.mjs': `export function createSshHostAccountsManager() {
  return {
    canRecordQuota: () => false,
    list: async () => ({ accounts: [], activeId: '', vaultSupported: false, labManaged: true }),
  };
}
`,
  'ssh-remote.mjs': `export function createRemoteTelemetryBridge() {
  return { close: async () => {}, resolveConnection: host => host };
}
export function parseSshWindowTitle() { return ''; }
export function resolveRemotePosixPath(uri) { return String(uri || '').trim(); }
export function discoverKnownSshHosts() { return []; }
export function validateSshDestination() { return { ok: false, error: 'AGY Lab 已停用 Powertools SSH 远端同步' }; }
`,
  'updates.mjs': `import { readFileSync } from 'node:fs';
export function projectInfo() {
  try { return JSON.parse(readFileSync(new URL('../project.json', import.meta.url), 'utf8')); }
  catch { return { name: 'Agy Powertools' }; }
}
export async function checkForUpdates({ currentVersion = '' } = {}) {
  return { status: 'current', version: currentVersion, labManaged: true };
}
export function createUpdateCheckStore() {
  const current = { status: 'current', labManaged: true };
  return {
    setChannel: channel => ({ channel: channel || 'stable' }),
    autoCheck: async () => current,
    recordResult: () => {},
    snapshot: () => current,
    dismiss: () => ({ ok: true, labManaged: true }),
    localizeNotes: async () => ({ ok: true, notes: '', labManaged: true }),
  };
}
`,
  'update-manager.mjs': `export async function startUpdate() {
  throw new Error('请通过 AGY Lab 内置更新功能检查和安装更新');
}
export function updateStatus() {
  return { status: 'idle', labManaged: true };
}
`,
  'lifecycle.mjs': `import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
export function installationPaths(home = homedir()) {
  const h = resolve(home);
  const lab = globalThis.__agyLabPowertoolsPaths;
  const root = lab?.userDataDir ? join(lab.userDataDir, 'gemini') : join(h, '.gemini');
  const data = lab?.dataDir || join(root, 'agy-lab', 'plugin_data', 'agy-powertools');
  return { home: h, root, config: join(root, 'config', 'config.json'), installed: data, data, sidecars: data, brain: join(root, 'agy-lab', 'brain') };
}
export async function updateInstalledComponentSettings(_ctx, _settings, update) {
  return update();
}
`,
  'external-agent.mjs': `export function normalizeConversationId(id) {
  const clean = typeof id === 'string' ? id.trim() : '';
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(clean) ? clean : '';
}
export function writeActiveConversationContext() {}
export function createExternalAgentService() {
  return {
    listWorkers: async () => ({ ok: true, enabled: false, active: [], recent: [], workers: [], labManaged: true }),
    getWorkerStatus: () => ({ ok: true, enabled: false, active: [], recent: [], labManaged: true }),
    getSessionDetail: () => ({ ok: false, labManaged: true }),
    continueWorker: async () => ({ ok: false, labManaged: true }),
    abortWorker: () => ({ ok: false, labManaged: true }),
    clearRecentWorkers: () => ({ ok: true, cleared: 0 }),
    deleteSession: () => ({ ok: false, labManaged: true }),
  };
}
`,
  'codex-bridge.mjs': `export function createCodexQuotaReader() {
  return async () => null;
}
`,
  'proxy-detect.mjs': `export async function detectLocalProxies() {
  return { ok: false, labManaged: true };
}
`,
  'ai-provider.mjs': `export const AI_PROTOCOLS = Object.freeze([]);
export const DEFAULT_BASE_URLS = Object.freeze({});
export function validateAiEndpoint() {
  return { ok: false, code: 'lab-disabled', error: '自定义 AI 供应商已由 AGY Lab 原生管理替代' };
}
export async function listModels() {
  return { ok: false, models: [], code: 'lab-disabled', error: '自定义 AI 供应商已由 AGY Lab 原生管理替代' };
}
export async function testConnection() {
  return { ok: false, latencyMs: 0, model: '', code: 'lab-disabled', error: '自定义 AI 供应商已由 AGY Lab 原生管理替代' };
}
export async function completeText() {
  throw new Error('AGY Lab 不向外部服务发送会话内容用于翻译');
}
export async function streamText() {
  throw new Error('AGY Lab 不向外部服务发送会话内容用于翻译');
}
`,
  'ai-providers-store.mjs': `export function createAiProvidersStore() {
  return {
    list: () => [],
    get: () => null,
    resolveModel: () => ({ ok: false, code: 'lab-disabled', error: '自定义 AI 供应商已由 AGY Lab 原生管理替代' }),
    upsert: () => ({ ok: false, code: 'lab-disabled', error: '自定义 AI 供应商已由 AGY Lab 原生管理替代' }),
    remove: () => ({ removed: false, providers: [] }),
  };
}
`,
  'intent-predictor.mjs': `export function createIntentPredictor() {
  return {
    predict: async () => ({ ok: false, suggestion: '', skipped: true, code: 'lab-disabled' }),
    clear() {},
  };
}
`,
  'translator.mjs': `export function createThinkingTranslator() {
  return { purgeCache() {} };
}
`,
  'conversation-title-translator.mjs': `export function createConversationTitleAutoRenamer() {
  return { sync() {}, stop() {}, pollOnce: async () => {} };
}
`,
  'native-auto-allow.mjs': `export function sanitizeAutoAllowLogEntry() { return null; }
export function installAutoAllow() { return { sync() {}, dispose() {} }; }
`,
  'relaunch-worker.mjs': `import { resolve } from 'node:path';
export function samePath(a, b) {
  if (!a || !b) return false;
  const left = resolve(String(a));
  const right = resolve(String(b));
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}
export function verifiedSwitchProfileDir() { return ''; }
export function resolveSwitchScopePath() { return ''; }
`,
});
