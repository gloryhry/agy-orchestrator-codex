import path from 'node:path';

const LAB_RISKY_RESET = {
  stageUpdates: false, efficientIO: false, contextLimit: 0, sessionContextLimit: false,
  localHtmlPreview: false, includeSafetyMonitor: false, labBackgroundQuotaSync: false,
  betaThinkingTranslate: false, betaActivityTranslate: false, betaSidebarTitleTranslate: false,
  betaComposerPredict: false, betaPromptEnhance: false, webdavEnabled: false,
  labForceQuotaRefresh: false, betaPromptEnhanceContext: false,
  betaPromptEnhanceHistory: false, betaPromptEnhanceGlobalRules: false,
  autoAllow: false, autoAllowScope: 'once', autoAllowTurboOnly: true, labSideQuestionFork: false,
};
const NON_PORTABLE = [...Object.keys(LAB_RISKY_RESET), 'labRiskyMigrated', 'updateChannel'];

function patchSettings(src, replace) {
  // A stale backup cannot establish current consent. Reuse the existing migration gate.
  if (src.includes('const backupPath =')) {
    src = replace(src, 'normalizeSettings(backup.data)',
      'normalizeSettings(globalThis.__agyLabPowertoolsPaths ? { ...backup.data, labRiskyMigrated: false } : backup.data)',
      'do not restore experimental permissions from a settings backup');
  }
  src = replace(src, '  ...WEBDAV_DEFAULTS,', '  ...WEBDAV_DEFAULTS,\n  labBackgroundQuotaSync: false,\n  labForceQuotaRefresh: false,\n  labSideQuestionFork: false,\n  labRiskyMigrated: false,', 'risk settings defaults');
  src = replace(src, 'betaPromptEnhanceContext: true,', 'betaPromptEnhanceContext: !globalThis.__agyLabPowertoolsPaths,', 'workspace context defaults off in Lab');
  src = replace(src, '      return this.set({ ...DEFAULT_SETTINGS });',
    '      return this.set({ ...DEFAULT_SETTINGS, ...(globalThis.__agyLabPowertoolsPaths && { betaPromptEnhanceContext: false, overviewCodexQuota: true }) });', 'restore Lab defaults');
  src = replace(src, '  return Object.fromEntries(Object.entries(DEFAULT_SETTINGS).map(',
    `  if (globalThis.__agyLabPowertoolsPaths && raw.labRiskyMigrated !== true) {
    effective = { ...effective, ...${JSON.stringify(LAB_RISKY_RESET)}, labRiskyMigrated: false };
  }
  return Object.fromEntries(Object.entries(DEFAULT_SETTINGS).map(`, 'never activate pre-upgrade risk settings');
  src = replace(src, '      const syncedPatch = { ...patch };',
    '      const syncedPatch = { ...patch, ...(globalThis.__agyLabPowertoolsPaths && { labRiskyMigrated: true }) };', 'persist locally opted-in settings');
  return replace(src, 'new Set([...Object.keys(WEBDAV_DEFAULTS),',
    `new Set([...Object.keys(WEBDAV_DEFAULTS), ...${JSON.stringify(NON_PORTABLE)},`, 'exclude local opt-ins from import');
}

function patchProviders(src, replace) {
  const sanitizeAnchor = src.includes('function sanitizeStoredProviderWithReason(raw) {')
    ? 'function sanitizeStoredProviderWithReason(raw) {'
    : 'function sanitizeStoredProvider(raw) {';
  src = replace(src, sanitizeAnchor,
    `const getSecretEncryption = () => globalThis.__agyLabPowertoolsPaths?.secretEncryption;

${sanitizeAnchor}`, 'provider encryption helper');
  src = replace(src, "  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';",
    `  let apiKey = '';
  if (typeof raw.apiKeyEnc === 'string' && raw.apiKeyEnc) {
    apiKey = getSecretEncryption()?.decrypt(Buffer.from(raw.apiKeyEnc, 'base64')) ?? '';
  }`, 'only read encrypted provider keys');
  src = replace(src, '    const cleanList = providers.map(toStoredRecord);',
    `    const cleanList = providers.map(provider => {
      const { apiKey, ...record } = toStoredRecord(provider);
      return apiKey ? { ...record, apiKeyEnc: getSecretEncryption().encrypt(apiKey).toString('base64') } : record;
    });`, 'encrypt provider keys before persistence');
  const baseUrl = `    const rawBaseUrl = input.baseUrl === undefined
      ? (existing ? existing.baseUrl : DEFAULT_BASE_URLS[protocol])
      : input.baseUrl;`;
  src = replace(src, `${baseUrl}\n    const endpoint`, '    const endpoint', 'move provider endpoint validation');
  src = replace(src, `    let apiKey;
    if (input.apiKey === undefined) {
      apiKey = existing ? existing.apiKey : '';`,
    `${baseUrl}
    const target = validateAiEndpoint({ protocol, baseUrl: rawBaseUrl, apiKey: '', requireKeyForRemote: false });
    if (!target.ok) return { ok: false, code: target.code, error: target.error };
    const sameTarget = existing?.protocol === protocol && existing.baseUrl === target.baseUrl;
    let apiKey;
    if (input.apiKey === undefined) {
      apiKey = sameTarget ? existing.apiKey : '';`, 'bind saved provider key to the endpoint');
  return replace(src, `    const endpoint = validateAiEndpoint({
      protocol,
      baseUrl: rawBaseUrl,`,
    `    if (apiKey && !getSecretEncryption()?.isAvailable()) {
      return { ok: false, code: 'encryption-unavailable', error: 'Secure key encryption is unavailable' };
    }
    const endpoint = validateAiEndpoint({
      protocol,
      baseUrl: target.baseUrl,`, 'fail closed when provider key storage is unavailable');
}

function patchHost(src, replace, disabled) {
  src = replace(src, 'globalThis.__agyDefaultSettings=${JSON.stringify(DEFAULT_SETTINGS)};',
    'globalThis.__agyDefaultSettings=${JSON.stringify(globalThis.__agyLabPowertoolsPaths ? { ...DEFAULT_SETTINGS, overviewCodexQuota: true, betaPromptEnhanceContext: false, ...' + JSON.stringify(disabled) + ' } : DEFAULT_SETTINGS)};',
    'inject effective Lab defaults');
  src = replace(src, 'localHtmlPreview, getSidecarOrigin, getAllowedWorkspaceRoots:',
    'localHtmlPreview, getSidecarOrigin, ensureLocalHtmlPreview, stopLocalHtmlPreview, getAllowedWorkspaceRoots:', 'preview services');
  src = replace(src, '    if (!cur.enabled || !cur.localHtmlPreview) localHtmlPreview?.clear();',
    '    if (!cur.enabled || !cur.localHtmlPreview) { localHtmlPreview?.clear(); stopLocalHtmlPreview?.(); }', 'revoke HTML preview');
  src = replace(src, '          const sidecarOrigin = getSidecarOrigin?.();',
    `          await ensureLocalHtmlPreview?.(() => {
            const current = settings.get();
            return current.enabled && current.localHtmlPreview;
          });
          checkEnabled();
          const sidecarOrigin = getSidecarOrigin?.();`, 'start preview only on registration');
  src = replace(src, '  const resolveProviderEndpoint = request => {',
    `  const toPublicAiProvider = ({ apiKey, ...provider }) => ({ ...provider, hasApiKey: Boolean(apiKey) });
  const resolveProviderEndpoint = request => {`, 'keep saved provider keys in the host');
  src = replace(src, '      apiKey = request.apiKey !== undefined ? request.apiKey : saved.apiKey;',
    `      apiKey = request.apiKey;
      if (apiKey === undefined && saved.apiKey) {
        const target = aiProvider.validateAiEndpoint({ protocol, baseUrl, apiKey: '', requireKeyForRemote: false });
        if (!target.ok) return target;
        if (protocol.trim().toLowerCase() !== saved.protocol || target.baseUrl !== saved.baseUrl) {
          return { ok: false, code: 'endpoint-changed-key-required', error: 'Endpoint changed; enter an API key for the new endpoint' };
        }
        apiKey = saved.apiKey;
      }`, 'reject saved key use with endpoint overrides');
  for (const [before, after] of [
    ['providers: aiProviders.list()','providers: aiProviders.list().map(toPublicAiProvider)'],
    ['provider: saved.provider, providers: saved.providers','provider: toPublicAiProvider(saved.provider), providers: saved.providers.map(toPublicAiProvider)'],
    ['providers: removedRes.providers,','providers: removedRes.providers.map(toPublicAiProvider),'],
  ]) src = replace(src, before, after, 'sanitize provider RPC reply');
  return src;
}

function patchEnhancementWorkspace(src, replace) {
  src = replace(src, "import { dirname, join, resolve } from 'node:path';",
    "import { dirname, isAbsolute, join, resolve } from 'node:path';", 'verify absolute workspace roots');
  src = replace(src, 'const resolveClientWorkspaceRoots = async (client, target, resolveHostFn) => {',
    'const resolveClientWorkspaceRoots = async (client, target, resolveHostFn, { nativeOnly = false, contextId } = {}) => {', 'scope enhancement workspace discovery');
  src = replace(src, 'const extCtx = target?.id ? externalWindowContexts.get(target.id) : null;',
    'const extCtx = !nativeOnly && target?.id ? externalWindowContexts.get(target.id) : null;', 'exclude renderer-submitted workspace observations');
  src = replace(src, "        returnByValue: true\n      });\n      const val = evalRes?.result?.value;",
    "        returnByValue: true, contextId\n      });\n      const val = evalRes?.result?.value;", 'bind workspace query to the calling window context');
  return replace(src, '  const disposeOfficeOnAllClients = () => {',
    `  const canonicalWorkspaceDir = async input => {
    try {
      const value = input.startsWith('file://') ? fileURLToPath(input) : input;
      if (!isAbsolute(value)) return '';
      const canonical = await fsp.realpath(resolve(value));
      return (await fsp.stat(canonical)).isDirectory() ? canonical : '';
    } catch { return ''; }
  };
  const verifyEnhancementWorkspace = async (client, target, resolveHostFn, contextId, requested) => {
    const roots = await resolveClientWorkspaceRoots(client, target, resolveHostFn, { nativeOnly: true, contextId });
    const active = (await Promise.all(roots.filter(value => typeof value === 'string').map(canonicalWorkspaceDir))).filter(Boolean);
    if (!requested.length) return '';
    const supplied = await Promise.all(requested.map(canonicalWorkspaceDir));
    const normalize = value => platform === 'win32' ? value.toLowerCase() : value;
    return active.find(root => supplied.every(value => value && normalize(value) === normalize(root))) || '';
  };
  const disposeOfficeOnAllClients = () => {`, 'match only exact canonical native workspace roots');
}

function patchEnhancementHost(src, replace) {
  src = patchEnhancementWorkspace(src, replace);
  src = replace(src, 'const allowContext = liveCur.betaPromptEnhance === true && liveCur.betaPromptEnhanceContext === true && request.includeContext !== false;',
    'const allowContext = (!labMode || cur.betaPromptEnhanceContext === true) && liveCur.betaPromptEnhance === true && liveCur.betaPromptEnhanceContext === true && request.includeContext !== false;', 'retain initial workspace context consent');
  src = replace(src, 'const allowHistory = allowContext && liveCur.betaPromptEnhanceHistory === true && request.includeHistory === true;',
    'const allowHistory = allowContext && (!labMode || cur.betaPromptEnhanceHistory === true) && liveCur.betaPromptEnhanceHistory === true && request.includeHistory === true;', 'retain initial history consent');
  src = replace(src, '                  const forwardedTurns = allowHistory && Array.isArray(request.turns) ? request.turns : [];',
    `                  const allowGlobalRules = (!labMode || cur.betaPromptEnhanceGlobalRules === true) && liveCur.betaPromptEnhanceGlobalRules === true;
                  const requestedPaths = [request.workspacePath, request.workspaceUri]
                    .filter(value => typeof value === 'string' && value.trim()).map(value => value.trim());
                  const verifiedWorkspacePath = labMode && canReadLocalWorkspace && requestedPaths.length
                    ? await verifyEnhancementWorkspace(client, client.targetInfo || target, resolveHost, event.params.executionContextId, requestedPaths)
                    : '';
                  const hasWorkspaceContext = labMode ? Boolean(verifiedWorkspacePath) : allowContext;
                  const effectiveHistory = labMode ? (allowHistory && hasWorkspaceContext) : allowHistory;
                  const forwardedTurns = effectiveHistory && Array.isArray(request.turns) ? request.turns : [];
                  const verifyConsent = () => {
                    const latest = settings.get();
                    return latest.enabled === true && latest.betaPromptEnhance === true &&
                      (!hasWorkspaceContext || latest.betaPromptEnhanceContext === true) &&
                      (!effectiveHistory || latest.betaPromptEnhanceHistory === true) &&
                      (!allowGlobalRules || latest.betaPromptEnhanceGlobalRules === true);
                  };`, 'authorize prompt sources before collecting context');
  src = replace(src, `                    includeContext: allowContext,
                    includeWorkspaceContext: allowContext,
                    includeHistory: allowHistory,`, `                    includeContext: hasWorkspaceContext,
                    includeWorkspaceContext: hasWorkspaceContext,
                    includeHistory: effectiveHistory,`, 'use only authorized prompt context');
  src = replace(src, `                    workspaceUri: canReadLocalWorkspace && typeof request.workspaceUri === 'string' ? request.workspaceUri : '',
                    workspacePath: canReadLocalWorkspace && typeof request.workspacePath === 'string' ? request.workspacePath : '',`,
    `                    workspaceUri: !labMode && canReadLocalWorkspace && typeof request.workspaceUri === 'string' ? request.workspaceUri : '',
                    workspacePath: labMode ? verifiedWorkspacePath : (canReadLocalWorkspace && typeof request.workspacePath === 'string' ? request.workspacePath : ''),`, 'forward only the verified workspace in Lab');
  return replace(src, '                    includeGlobalRules: liveCur.betaPromptEnhanceGlobalRules === true,',
    '                    includeGlobalRules: allowGlobalRules,\n                    verifyConsent: labMode ? verifyConsent : undefined,', 'check live consent just before dispatch');
}

function patchPromptEnhancer(src, replace) {
  src = replace(src, '    for (const relName of GLOBAL_RULE_RELATIVE_FILES) {',
    `    const ruleFiles = globalThis.__agyLabPowertoolsPaths ? [join('.gemini', 'GEMINI.md')] : GLOBAL_RULE_RELATIVE_FILES;
    for (const relName of ruleFiles) {`, 'limit Lab global context to the shared rule file');
  src = replace(src, '        if (!lstatSync(ruleDir).isDirectory()) continue;',
    `        if (!lstatSync(ruleDir).isDirectory()) continue;
        if (globalThis.__agyLabPowertoolsPaths && !lstatSync(join(ruleDir, basename(relName))).isFile()) continue;`,
    'do not follow redirected Lab global rules');
  src = replace(src, '    execFileFn = execFile,\n    signal\n  } = {}) {', '    execFileFn = execFile,\n    verifyConsent,\n    signal\n  } = {}) {', 'accept host consent check');
  src = replace(src, '    const contextBundle = await collectWorkspaceContext({',
    `    if (verifyConsent && !verifyConsent()) {
      return { ok: false, aborted: true, enhanced: '', code: 'disabled', error: 'Prompt enhancement settings changed' };
    }
    const contextBundle = await collectWorkspaceContext({`, 'check consent before collecting context');
  return replace(src, '    try {\n      const raw = await completeText({',
    `    if (verifyConsent && !verifyConsent()) {
      return { ok: false, aborted: true, enhanced: '', code: 'disabled', error: 'Prompt enhancement settings changed' };
    }
    try {
      const raw = await completeText({`, 'do not send the prompt after consent changes');
}

function patchWebdavConsent(src, replace) {
  src = replace(src, '  const gate = () => {', `  let permission = new AbortController();
  let pendingDisables = 0;
  const revokePermission = () => {
    permission.abort(webdavError('webdavStale'));
    permission = new AbortController();
    pendingStatus = null;
    invalidate();
  };
  const gate = () => {`, 'WebDAV permission lifetime');
  src = replace(src, '  async function run(action, args, owner) {\n    const current = gate();',
    '  async function run(action, args, owner, signal) {\n    signal.throwIfAborted();\n    const current = gate();', 'reject queued work from a revoked WebDAV session');
  src = replace(src, '    const client = createWebdavClient(target, { username: current.webdavUsername, password, fetchImpl });\n',
    '', 'create WebDAV client after consent check');
  src = replace(src, `    const assertScope = () => {
      if (!enabled(settings.peek()) || JSON.stringify(configOf(settings.peek())) !== scope) throw webdavError('webdavStale');
    };`, `    const assertScope = () => {
      signal.throwIfAborted();
      const latest = settings.peek();
      if (!enabled(latest) || JSON.stringify(configOf(latest)) !== scope) throw webdavError('webdavStale');
    };
    assertScope();
    const client = createWebdavClient(target, { username: current.webdavUsername, password, fetchImpl, operationSignal: signal, assertScope });`,
    'check current WebDAV permission at transport boundary');
  const validate = "if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => !CONFIG_KEYS.includes(key) || typeof patch[key] !== typeof WEBDAV_DEFAULTS[key]))";
  src = replace(src, `    invalidate,
    configure(patch, write = next => settings.set(next), { resetting = false } = {}) {
      pendingStatus = null;
      return serialize(async () => {`, `    invalidate: revokePermission,
    configure(patch, write = next => settings.set(next), { resetting = false } = {}) {
      ${validate} return Promise.reject(webdavError('webdavEndpoint'));
      const disabling = patch.webdavEnabled === false;
      // Revoke now, but keep settings and keyring writes serialized.
      if (disabling) {
        pendingDisables++;
        revokePermission();
      } else {
        pendingStatus = null;
      }
      const result = serialize(async () => {`, 'revoke WebDAV permission before queued settings write');
  src = replace(src, `        ${validate} throw webdavError('webdavEndpoint');\n`, '', 'validate WebDAV configuration before revocation');
  src = replace(src, `      });
    },
    dispatch(action, args = {}, owner) {
      if (!enabled(settings.peek())) {`, `      });
      return disabling ? result.finally(() => { pendingDisables--; }) : result;
    },
    dispatch(action, args = {}, owner) {
      if (pendingDisables || !enabled(settings.peek())) {`, 'block WebDAV jobs while switch-off is pending');
  return replace(src, `      const result = serialize(async () => {
        try { return await run(action, args, owner ?? defaultOwner); }`, `      const { signal } = permission;
      const result = serialize(async () => {
        try {
          const reply = await run(action, args, owner ?? defaultOwner, signal);
          signal.throwIfAborted();
          return reply;
        }`, 'bind WebDAV jobs to current permission');
}

function patchWebdav(src, replace) {
  src = replace(src, "settings.enabled && settings.updateChannel === 'beta' && settings.webdavEnabled",
    "settings.enabled && (globalThis.__agyLabPowertoolsPaths || settings.updateChannel === 'beta') && settings.webdavEnabled", 'WebDAV Lab runtime consent');
  src = replace(src, "!current.enabled || current.updateChannel !== 'beta'",
    "!current.enabled || (!globalThis.__agyLabPowertoolsPaths && current.updateChannel !== 'beta')", 'WebDAV Lab configuration');
  src = replace(src, '  async function run(action, args, owner) {',
    "  const credentialScope = (endpoint, username) => JSON.stringify([endpoint.server.href, username]);\n  async function run(action, args, owner) {", 'WebDAV credential identity');
  const start = '    const target = endpoint(current);';
  const end = '    const client = createWebdavClient(target,';
  const range = src.slice(src.indexOf(start), src.indexOf(end));
  if (!range.startsWith(start) || range.split('target.origin').length !== 10) {
    throw new Error('Agy Powertools adaptation anchor mismatch (WebDAV credential operations)');
  }
  src = replace(src, range,
    range.replace(start, `${start}\n    const targetScope = credentialScope(target, current.webdavUsername);`).replaceAll('target.origin', 'targetScope'),
    'bind WebDAV password use to server and username');
  src = replace(src, 'webdavEndpoint(current.webdavUrl).origin',
    'credentialScope(webdavEndpoint(current.webdavUrl), current.webdavUsername)', 'previous WebDAV credential scope');
  src = replace(src, 'endpoint(next).origin', 'credentialScope(endpoint(next), next.webdavUsername)', 'next WebDAV credential scope');
  return patchWebdavConsent(src, replace);
}

function patchWebdavClient(src, replace) {
  src = replace(src, "    if (authority.includes('@') || url.username || url.password) throw new Error();",
    `    if (authority.includes('@') || url.username || url.password) throw new Error();
    if (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error();`, 'require TLS for non-local WebDAV');
  src = replace(src, "password = '', fetchImpl = fetch } = {})", "password = '', fetchImpl = fetch, operationSignal, assertScope = () => {} } = {})", 'receive WebDAV permission at HTTP boundary');
  src = replace(src, `    const signal = AbortSignal.timeout(15000);
    try {
      for (let redirects = 0; redirects <= 3; redirects++) {
        const response = await fetchImpl(url, {`, `    const timeout = AbortSignal.timeout(15000);
    const signal = operationSignal ? AbortSignal.any([operationSignal, timeout]) : timeout;
    try {
      for (let redirects = 0; redirects <= 3; redirects++) {
        assertScope();
        const response = await fetchImpl(url, {`, 'check WebDAV permission before each request, including redirects');
  return replace(src, `    } catch (error) {
      if (String(error?.code).startsWith('webdav')) throw error;`, `    } catch (error) {
      operationSignal?.throwIfAborted();
      if (String(error?.code).startsWith('webdav')) throw error;`, 'preserve WebDAV revoke reason');
}

export async function adaptRiskyBackend(libDir, { patchFile, replaceOnce, labDisabledSettings }) {
  const patch = (file, fn) => patchFile(path.join(libDir, file), fn);
  await patch('settings.mjs', src => patchSettings(src, replaceOnce));
  await patch('ai-providers-store.mjs', src => patchProviders(src, replaceOnce));
  await patch('safety-monitor.mjs', src => replaceOnce(src, '    if (includeCliUsage) {',
    '    if (false && includeCliUsage) {', 'only read Lab safety monitor logs'));
  await patch('prompt-enhancer.mjs', src => patchPromptEnhancer(src, replaceOnce));
  await patch('ai-provider.mjs', src => replaceOnce(src, '      const nextUrl = new URL(location, currentUrl);',
    `      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.origin !== currentUrl.origin) throw new Error('AI endpoint cannot redirect to another origin');`, 'do not redirect AI requests across origins'));
  await patch('webdav-client.mjs', src => patchWebdavClient(src, replaceOnce));
  await patch('webdav-sync.mjs', src => patchWebdav(src, replaceOnce));
  await patch('native-host.mjs', src => patchEnhancementHost(patchHost(src, replaceOnce, labDisabledSettings), replaceOnce));
}

function patchProviderEditor(src, replace) {
  src = replace(src, "R.useState(()=>provider?.apiKey||'')", "R.useState('')", 'do not repopulate saved provider keys');
  src = replace(src, "setApiKey(provider?.apiKey||'');", "setApiKey('');", 'clear key input on open');
  const before = "            apiKey:String(apiKey||'').trim(),\n";
  if (src.split(before).length !== 4) throw new Error('Agy Powertools adaptation anchor mismatch (provider key payloads)');
  src = src.replaceAll(before, "            ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),\n");
  return replace(src, "placeholder:text('粘贴 API 密钥','Paste API key'),\n                  value:apiKey,",
    "placeholder:provider?.hasApiKey?text('已安全保存；留空保留，修改地址需重填','Saved securely; leave blank to keep. Re-enter for a new endpoint.'):text('粘贴 API 密钥','Paste API key'),\n                  value:apiKey,", 'saved provider key placeholder');
}

function patchEnhancementCopy(src, replace) {
  for (const [key, label, copy] of [
    ['betaPromptEnhance', "text('输入框提示词增强','Prompt enhancement')",
      "text('默认只发送当前草稿。下方选项会把所选上下文一并发送给配置的 AI 供应商。','Only the draft is sent by default. The options below send extra context to the configured AI provider.')"],
    ['betaPromptEnhanceContext', "text('注入项目规则与工作区上下文','Include project rules & workspace context')",
      "text('默认关闭。仅附带当前窗口已验证工作区的项目规则、目录概况、技术栈和 Git 变更路径。','Off by default. Includes project rules, directory overview, tech stack and Git status paths only from the verified workspace in this window.')"],
    ['betaPromptEnhanceGlobalRules', "text('同时读取用户级全局规则','Also read user global rules')",
      "text('默认关闭。仅附带 Lab 共享的 ~/.gemini/GEMINI.md 中经脱敏和截断的规则。','Off by default. Only includes redacted, length-capped rules from Lab’s shared ~/.gemini/GEMINI.md.')"],
  ]) {
    const control = `${key === 'betaPromptEnhance' ? 'toggle' : 'subToggle'}('${key}',${label},text(`;
    src = replace(src, control, `${control.slice(0, -5)}globalThis.__agyLabManaged?${copy}:text(`, 'describe Lab prompt enhancer data scope');
  }
  return replace(src, "options.betaPromptEnhanceContext!==false&&subToggle('betaPromptEnhanceHistory',",
    "(globalThis.__agyLabManaged?options.betaPromptEnhanceContext===true:options.betaPromptEnhanceContext!==false)&&subToggle('betaPromptEnhanceHistory',",
    'only offer history when project context is enabled');
}

function patchRiskySections(src, replace) {
  src = replace(src, "['webdavSyncI18n','i18n'],['webdavSyncAccountMeta','accounts']];",
    "['webdavSyncI18n','i18n'],...(globalThis.__agyLabManaged?[]:[['webdavSyncAccountMeta','accounts']])];", 'hide account metadata sync');
  src = patchEnhancementCopy(src, replace);
  src = replace(src, "?['general','lab','beams','features','system']:",
    "?['general','lab','beams','features','system','risky']:", 'Lab risk category');
  src = replace(src, "...(globalThis.__agyLabManaged?[]:[['beta',text('高级功能','Advanced')]])",
    "...(globalThis.__agyLabManaged?[['risky',text('实验与风险','Experimental & Risky')]]:[['beta',text('高级功能','Advanced')]])", 'Lab risk category label');
  src = replace(src, "const needsProviders=options.enabled&&(activeCat==='beta'||Boolean(searchQuery.trim()));",
    "const needsProviders=options.enabled&&((globalThis.__agyLabManaged?activeCat==='risky':activeCat==='beta')||Boolean(searchQuery.trim()));",
    'load custom providers under Lab risky category');
  src = replace(src,
    "const origin=useMemo(()=>{try{return new URL(options.webdavUrl).origin;}catch{return '';}},[options.webdavUrl]);",
    "const origin=useMemo(()=>{try{const u=new URL(options.webdavUrl);return globalThis.__agyLabManaged?JSON.stringify([u.href,options.webdavUsername||'']):u.origin;}catch{return '';}},[options.webdavUrl,options.webdavUsername]);",
    'refresh WebDAV password status when Lab credential scope changes');
  src = replace(src, "options.updateChannel==='beta'&&!env.isRemoteSsh?.()&&env.webdav",
    "(globalThis.__agyLabManaged||options.updateChannel==='beta')&&!env.isRemoteSsh?.()&&env.webdav", 'WebDAV is independent of update channel');
  const sessionDesc = "text('在输入框上下文圆环浮窗中显示当前会话上限切换器，可单独覆盖全局目标且不影响后台任务。','Show a per-session context target switcher inside the composer context ring popover without affecting background tasks.')";
  if (src.split(sessionDesc).length !== 3) throw new Error('Agy Powertools adaptation anchor mismatch (context target copy)');
  src = src.replaceAll(sessionDesc, `globalThis.__agyLabManaged?text('在速度码表浮窗中显示当前会话上限切换器；需开启「速度与统计」。','Add a session context target to the speed dial popover; requires Speed & statistics.'):${sessionDesc}`);
  const branchDesc = `text('在侧栏菜单与每条回复底部提供「分支会话 (Powertools)」入口；兼容调用过子智能体的会话，并自动按序号重命名分支。','Adds "Fork conversation (Powertools)" to sidebar menus and reply footers; supports conversations with subagents and auto-numbers forked titles.')`;
  if (src.split(branchDesc).length !== 3) throw new Error('Agy Powertools adaptation anchor mismatch (conversation branching copy)');
  src = src.replaceAll(branchDesc, `globalThis.__agyLabManaged?text('在侧栏菜单与每条回复底部提供「分支会话 (AGY Lab)」入口，并自动按序号重命名分支；子智能体会话分支回退需在「实验与风险」中单独开启。','Adds "Fork conversation (AGY Lab)" to sidebar menus and reply footers with auto-numbered titles; subagent fork fallback is opt-in under Experimental & Risky.'):${branchDesc}`);
  return replace(src, '      const trimmedQuery=searchQuery.trim();',
    `      if(globalThis.__agyLabManaged){
        const byId=new Map(sections.map(sec=>[sec.id,sec]));
        const chat=byId.get('features-chat');
        const riskKeys=['stageUpdates','efficientIO','localHtmlPreview','autoAllow','autoAllowScope','autoAllowTurboOnly'];
        const pick=id=>chat.items.find(it=>it.id===id);
        const option=(id,label,desc)=>({id,search:[label,desc],render:()=>[toggle(id,label,desc)]});
        const group=(id,title,items,resetKeys)=>({id,category:'risky',title,items,resetKeys});
        const move=id=>byId.has(id)?[{...byId.get(id),category:'risky'}]:[];
        const context=byId.get('system-context');
        const assist=byId.get('beta-assist');
        const local=pick('localHtmlPreview');
        const autoAllowItem=pick('autoAllow');
        const protocol=[pick('stageUpdates'),pick('efficientIO'),
          option('labBackgroundQuotaSync',text('后台刷新 Google 额度','Refresh Google quota in the background'),
            text('定期刷新显示的额度，不发送强制刷新请求。','Periodically update the displayed quota without forcing a refresh.')),
          option('labForceQuotaRefresh',text('手动强制刷新 Google 额度','Manual forced Google quota refresh'),
            text('默认关闭。开启后，手动点击刷新可向 Google 请求实时额度；不用于后台刷新，也不会绕过额度限制。','Off by default. Clicking Refresh can request live quota from Google. Background refreshes and quota limits are unchanged.')),
          ...context.items];
        const hidden=new Set(['accounts-switch','accounts-proxy','system-macos','system-sync','system-context','system-webdav','beta-translate','beta-assist','beta-ai-model','beta-companion-mods']);
        const blocked=new Set(['contextRing','composerQuota','externalSubagents','extraUsageSources']);
        const ordinary=sections.filter(sec=>!hidden.has(sec.id)).map(sec=>{
          if(!sec.items)return sec;
          return {...sec,items:sec.items.filter(it=>!blocked.has(it.id)&&!riskKeys.includes(it.id)),
            resetKeys:sec.resetKeys?.filter(k=>!riskKeys.includes(k)&&!blocked.has(k)&&k!=='includeSafetyMonitor')};
        });
        sections.splice(0,sections.length,...ordinary,
          {id:'risky-banner',category:'risky',custom:true,alwaysInTab:true,search:[],render:()=>h('div',{
            key:'risky-banner',className:'pt-acct-warn-box','data-testid':'agy-lab-risky-banner'
          },icon('warning',16,{'aria-hidden':true}),text(
            '以下功能会改写请求、自动操作界面或创建临时分支，默认关闭，请谨慎使用',
            'The following features modify requests, automate the UI, or create temporary branches. They are off by default; use with caution.'))},
          group('risky-protocol',text('请求与额度','Requests and quota'),protocol,['stageUpdates','efficientIO','labBackgroundQuotaSync','labForceQuotaRefresh',...context.resetKeys]),
          group('risky-permissions',text('权限与分支','Permissions & branching'),[
            ...(autoAllowItem?[autoAllowItem]:[]),
            option('labSideQuestionFork',text('子智能体会话分支回退','Side-question fork fallback'),
              text('默认关闭。原生分支因会话调用过子智能体而失败时，先创建临时 side question 分支再从中派生；原生分支可用时不会使用。','Off by default. When native forking fails because the conversation invoked subagents, create a temporary side-question branch and fork from it; unused when native forking works.'))
          ],['autoAllow','autoAllowScope','autoAllowTurboOnly','labSideQuestionFork']),
          group('risky-local',text('本地预览','Local preview'),[local],['localHtmlPreview']),
          ...move('beta-translate'),{...assist,category:'risky',items:assist.items.filter(it=>!blocked.has(it.id)),
            resetKeys:assist.resetKeys.filter(k=>!k.startsWith('external'))},...move('beta-ai-model'),
          group('risky-data',text('本地诊断','Local diagnostics'),[
            option('includeSafetyMonitor',text('统计安全检查用量','Include safety check usage'),
              text('读取 Lab 本地日志，将原生安全检查加入请求统计。不读取原版或 CLI 日志。','Include native safety checks from Lab’s local logs. Does not read original app or CLI logs.'))
          ],['includeSafetyMonitor']),...move('system-webdav'));
      }
      const trimmedQuery=searchQuery.trim();`, 'group only supported risk features');
}

export async function adaptRiskyFrontend(libDir, { patchFile, replaceOnce }) {
  await patchFile(path.join(libDir, 'native-ui.js'), src => {
    const syncForce = 'globalThis.__agyLabForceQuotaRefresh = options.labForceQuotaRefresh === true;';
    const initialOptions = '    let options = { ...defaults,...globalThis.__agyInitialSettings }, settingsLoaded = false;';
    src = replaceOnce(src, initialOptions, `${initialOptions}\n    ${syncForce}`, 'initialize manual force preference');
    const applyOptionsHead = src.includes('    const applyOptions=({initialRender=false}={})=>{')
      ? '    const applyOptions=({initialRender=false}={})=>{'
      : '    const applyOptions=()=>{';
    src = replaceOnce(src, applyOptionsHead, `${applyOptionsHead}${syncForce}`, 'sync manual force preference');
    src = replaceOnce(src, '    function needsBackgroundQuotaSync() {',
      `    const canSyncBackgroundQuota = () => !globalThis.__agyLabManaged || options.labBackgroundQuotaSync === true;
    function needsBackgroundQuotaSync() {
      if (!canSyncBackgroundQuota()) return false;`, 'gate passive quota sync');
    src = replaceOnce(src, '{ refreshQuota = true, replacePending = false, skipKnownVersion = false }',
      '{ refreshQuota = true, manualQuota = false, replacePending = false, skipKnownVersion = false }', 'distinguish manual quota requests from dashboard reloads');
    src = replaceOnce(src, 'if (options.enabled && refreshQuota && shouldRefreshQuota)',
      'if (options.enabled && refreshQuota && shouldRefreshQuota && (manualQuota || canSyncBackgroundQuota()))', 'gate dashboard background Google quota');
    return replaceOnce(src, '(patch.composerQuota || patch.composerQuotaHalo || patch.overviewQuota) && !currentQuota() && options.enabled)',
      '(patch.composerQuota || patch.composerQuotaHalo || patch.overviewQuota) && !currentQuota() && options.enabled && canSyncBackgroundQuota())', 'gate automatic quota refresh when showing quota');
  });
  await patchFile(path.join(libDir, 'native-panels.js'), src => {
    src = replaceOnce(src, 'await env.loadDashboard(force);', 'await env.loadDashboard(force,{manualQuota:force});', 'allow explicit dashboard quota refresh');
    src = replaceOnce(src, 'env.loadDashboard?.(true)', 'env.loadDashboard?.(true,{manualQuota:true})', 'allow explicit quick panel quota refresh');
    src = patchProviderEditor(src, replaceOnce);
    src = patchRiskySections(src, replaceOnce);
    return replaceOnce(src, 'if(!trimmedQuery||matchesSearch(sec.search))renderedSections.push(sec.render());',
      'if(!trimmedQuery||(sec.alwaysInTab&&sec.category===activeCat)||matchesSearch(sec.search))renderedSections.push(sec.render());', 'keep risk notice visible while searching the category');
  });
}
