// Adapt bundled Agy Powertools modules so AGY Lab external models (e.g. "gpt-6.2-sol · ChatGPT 订阅 (High)")
// are recognized cleanly across Overview, Quota isolation, Orchestrator context, Subagents, and Cache.
import path from 'node:path';
export { EXTERNAL_PRICING_BASELINE } from './powertools_pricing_adapt.mjs';

export async function adaptExternalModelBackend(libDir, { patchFile, replaceOnce }) {
  // Note: dashboard.mjs and account-helpers.mjs are concatenated into a shared browser IIFE
  // via .replaceAll('export function', 'function'), so avoid top-level export const or colliding names.
  await patchFile(path.join(libDir, 'dashboard.mjs'), src => {
    src = replaceOnce(
      src,
      `export function modelIdentity(label='') {
  const raw=String(label||'').trim();
  const effort=raw.match(/\\((low|medium|high|xhigh|extra\\s+high|max|minimal|thinking)\\)|[-_\\s](low|medium|high|xhigh|extra\\s+high|max|minimal)$/i);
  const depth=(effort?.[1]||effort?.[2]||'').toLowerCase().replace(/^extra\\s+high$/,'xhigh');`,
      `function isLabExternalModel(label='') {
  return /^(?:agy-ext-|MODEL_PLACEHOLDER_)|·/i.test(String(label || ''));
}
export function modelIdentity(label='') {
  const raw=String(label||'').trim();
  const effort=raw.match(/\\((none|low|medium|high|xhigh|extra\\s+high|max|minimal|thinking)\\)|[-_\\s](none|low|medium|high|xhigh|extra\\s+high|max|minimal)$/i);
  const depth=(effort?.[1]||effort?.[2]||'').toLowerCase().replace(/^extra\\s+high$/,'xhigh');
  if(raw.includes('·')){
    const cleanId=raw.replace(/\\s*\\([^)]*\\)\\s*/g,' ').split('·').map(part=>part.trim().replace(/\\s+/g,' ')).filter(Boolean).join(' · ');
    return {id:cleanId,effort:depth};
  }`,
      'dashboard.mjs modelIdentity external models',
    );
    src = replaceOnce(
      src,
      `function requestQuotaPoolKey(modelLabel = '', hasArgonPool = false) {
  const raw = String(modelLabel || '');`,
      `function requestQuotaPoolKey(modelLabel = '', hasArgonPool = false) {
  const raw = String(modelLabel || '');
  if (isLabExternalModel(raw)) return '';`,
      'dashboard.mjs requestQuotaPoolKey external exclusion',
    );
    src = replaceOnce(
      src,
      `    const billedAt = request.timestampMs + (Number.isFinite(request.durationMs) && request.durationMs > 0 ? request.durationMs : 0);
    if (billedAt < start || billedAt > now) return false;`,
      `    const billedAt = request.timestampMs + (Number.isFinite(request.durationMs) && request.durationMs > 0 ? request.durationMs : 0);
    if (isLabExternalModel(request.model)) {
      const extStart = (status === 'active' || status === 'expired') ? start : rollingStart;
      return billedAt >= extStart && billedAt <= now;
    }
    if (billedAt < start || billedAt > now) return false;`,
      'dashboard.mjs resolveWeeklyQuotaWindow external match',
    );
    src = replaceOnce(
      src,
      'for(const model of catalog){const {id}=modelIdentity(model.modelId||model.label);if(!models.has(id))models.set(id,emptyModel(id));}',
      "for(const model of catalog){const rawCatalogId=(model.modelId&&!/^(?:agy-ext-|MODEL_PLACEHOLDER_)/i.test(model.modelId))?model.modelId:model.label;const {id}=modelIdentity(rawCatalogId);if(id&&!models.has(id))models.set(id,emptyModel(id));}",
      'dashboard.mjs summarizeRequests catalog external labels',
    );
    src = replaceOnce(
      src,
      `  const width=Math.max(1,range.end-range.start);
  for(const r of selected){`,
      `  const bucketStart=range?.status==='unstarted'&&selected.some(r=>isLabExternalModel(r.model))?Math.min(range.start,range.end-WEEKLY_QUOTA_DURATION_MS):range.start;
  const width=Math.max(1,range.end-bucketStart);
  for(const r of selected){`,
      'dashboard.mjs summarizeRequests unstarted external bucket span',
    );
    return replaceOnce(
      src,
      'const index=Math.min(31,Math.max(0,Math.floor((r.timestampMs-range.start)/width*32)));',
      'const index=Math.min(31,Math.max(0,Math.floor((r.timestampMs-bucketStart)/width*32)));',
      'dashboard.mjs summarizeRequests bucket index',
    );
  });

  await patchFile(path.join(libDir, 'quota.mjs'), src => replaceOnce(
    src,
    `function requestQuotaPoolKey(modelLabel = '', hasArgonPool = false) {
  const raw = String(modelLabel || '');`,
    `function requestQuotaPoolKey(modelLabel = '', hasArgonPool = false) {
  const raw = String(modelLabel || '');
  if (/^(?:agy-ext-|MODEL_PLACEHOLDER_)|·/i.test(raw)) return '';`,
    'quota.mjs requestQuotaPoolKey external exclusion',
  ));

  await patchFile(path.join(libDir, 'account-helpers.mjs'), src => replaceOnce(
    src,
    `export function resolveModelQuotaGroup(modelLabel = '', groups = []) {
  let raw = String(modelLabel || '').trim();
  if (!raw) return '';`,
    `export function resolveModelQuotaGroup(modelLabel = '', groups = []) {
  let raw = String(modelLabel || '').trim();
  if (!raw || /^(?:agy-ext-|MODEL_PLACEHOLDER_)|·/i.test(raw)) return '';`,
    'account-helpers.mjs resolveModelQuotaGroup external exclusion',
  ));

  await patchFile(path.join(libDir, 'context.mjs'), src => {
    src = replaceOnce(
      src,
      `export function shortModelName(name) {
  const clean = String(name || '').replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim();
  if (!clean) return 'Unknown';`,
      `export function shortModelName(name) {
  const clean = String(name || '').replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim();
  if (!clean) return 'Unknown';
  if (clean.includes('·')) {
    const [head, ...rest] = clean.split('·');
    const base = head.trim().replace(/^(?:openai|anthropic|google|deepseek|xai|meta-llama|mistralai|qwen)\\//i, '');
    const tail = rest.join('·').trim();
    const speedMatch = tail.match(/\\b(Ultra\\s+Fast|Fast)$/i);
    const speedTag = speedMatch ? speedMatch[1].replace(/\\s+/g, ' ').replace(/\\b\\w/g, ch => ch.toUpperCase()) : '';
    const suffix = speedTag && !new RegExp(\`\\\\b\${speedTag.replace(/\\s+/g, '\\\\s+')}$\`, 'i').test(base) ? \` \${speedTag}\` : '';
    if (base) return \`\${base}\${suffix}\`;
  }`,
      'context.mjs shortModelName external models',
    );
    src = replaceOnce(
      src,
      `    const shortName = shortModelName(g.modelName);
    const key = \`\${role}:\${shortName.toLowerCase()}\`;`,
      `    const shortName = shortModelName(g.modelName);
    const modelIdentityKey = g.modelName.includes('·')
      ? g.modelName.replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim().toLowerCase()
      : shortName.toLowerCase();
    const key = \`\${role}:\${modelIdentityKey}\`;`,
      'context.mjs modelContexts distinct external providers',
    );
    return replaceOnce(
      src,
      `  const models = [...map.values()].map(entry => {
    const isCurrent = entry.key === lastKey;`,
      `  const distinctLabelsByShort = new Map();
  for (const entry of map.values()) {
    const labelNoEffort = entry.fullName.replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim();
    if (!distinctLabelsByShort.has(entry.shortName)) distinctLabelsByShort.set(entry.shortName, new Set());
    distinctLabelsByShort.get(entry.shortName).add(labelNoEffort.toLowerCase());
  }
  const models = [...map.values()].map(rawEntry => {
    const entry = (distinctLabelsByShort.get(rawEntry.shortName)?.size || 0) > 1
      ? { ...rawEntry, shortName: rawEntry.fullName.replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim() }
      : rawEntry;
    const isCurrent = entry.key === lastKey;`,
      'context.mjs modelContexts disambiguate duplicate shortNames',
    );
  });

  await patchFile(path.join(libDir, 'subagents.mjs'), src => replaceOnce(
    src,
    `  const stripped = raw.replace(/\\s*\\([^)]*\\)\\s*/g, ' ').replace(/\\s+/g, ' ').trim();`,
    `  let stripped = raw.replace(/\\s*\\([^)]*\\)\\s*/g, ' ').replace(/\\s+/g, ' ').trim();
  if (stripped.includes('·')) {
    const [head, ...rest] = stripped.split('·');
    const base = head.trim().replace(/^(?:openai|anthropic|google|deepseek|xai|meta-llama|mistralai|qwen)\\//i, '');
    const tail = rest.join('·').trim();
    const speedMatch = tail.match(/\\b(Ultra\\s+Fast|Fast)$/i);
    const speedTag = speedMatch ? speedMatch[1].replace(/\\s+/g, ' ').replace(/\\b\\w/g, ch => ch.toUpperCase()) : '';
    const suffix = speedTag && !new RegExp(\`\\\\b\${speedTag.replace(/\\s+/g, '\\\\s+')}$\`, 'i').test(base) ? \` \${speedTag}\` : '';
    if (base) stripped = \`\${base}\${suffix}\`;
  }`,
    'subagents.mjs shortSubagentModel external models',
  ));

  await patchFile(path.join(libDir, 'analytics.mjs'), src => {
    src = replaceOnce(
      src,
      '  if (options?.includeCli !== false) {',
      '  if (options?.includeCli !== false && !globalThis.__agyLabPowertoolsPaths) {',
      'analytics.mjs disable external CLI dir scan in Lab',
    );
    src = replaceOnce(
      src,
      `function loadDbEventsCache(dataDir, convDir) {
  if (loadedDiskDirs.has(dataDir)) return;
  loadedDiskDirs.add(dataDir);
  const cachePath = join(dataDir, 'plugin_data', 'agy-powertools', 'db-events-cache.json');`,
      `function normalizePathKey(target) {
  const resolved = resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function powertoolsCacheDir(dataDir) {
  const lab = globalThis.__agyLabPowertoolsPaths;
  if (lab?.dataDir && lab?.appDataDir && normalizePathKey(dataDir) === normalizePathKey(lab.appDataDir)) return lab.dataDir;
  return join(dataDir, 'plugin_data', 'agy-powertools');
}

function loadDbEventsCache(dataDir, convDir) {
  if (loadedDiskDirs.has(dataDir)) return;
  loadedDiskDirs.add(dataDir);
  const cachePath = join(powertoolsCacheDir(dataDir), 'db-events-cache.json');`,
      'analytics.mjs loadDbEventsCache dataDir',
    );
    src = replaceOnce(
      src,
      `function saveDbEventsCache(dataDir, convDir, activeFileNames) {
  const directory = join(dataDir, 'plugin_data', 'agy-powertools');`,
      `function saveDbEventsCache(dataDir, convDir, activeFileNames) {
  const directory = powertoolsCacheDir(dataDir);`,
      'analytics.mjs saveDbEventsCache dataDir',
    );
    src = replaceOnce(
      src,
      `function mergeUsageArchive(dataDir, parsedIds, liveEvents, now) {
  const directory = join(dataDir, 'plugin_data', 'agy-powertools');`,
      `function mergeUsageArchive(dataDir, parsedIds, liveEvents, now) {
  const directory = powertoolsCacheDir(dataDir);`,
      'analytics.mjs mergeUsageArchive dataDir',
    );
    src = replaceOnce(
      src,
      "    const archivePath = join(dataDir, 'plugin_data', 'agy-powertools', 'usage-history-cache.json');",
      "    const archivePath = join(powertoolsCacheDir(dataDir), 'usage-history-cache.json');",
      'analytics.mjs usageDashboard archivePath',
    );
    return replaceOnce(
      src,
      "    const dbCachePath = join(dataDir, 'plugin_data', 'agy-powertools', 'db-events-cache.json');",
      "    const dbCachePath = join(powertoolsCacheDir(dataDir), 'db-events-cache.json');",
      'analytics.mjs usageDashboard dbCachePath',
    );
  });

  await patchFile(path.join(libDir, 'native-host.mjs'), src => replaceOnce(
    src,
    "      ? entry.modelName.replace(/\\s*\\((?:low|medium|high|xhigh|extra\\s+high|max|minimal|thinking)\\)\\s*/gi, ' ').trim()",
    "      ? entry.modelName.replace(/\\s*\\((?:none|low|medium|high|xhigh|extra\\s+high|max|minimal|thinking)\\)\\s*/gi, ' ').trim()",
    'native-host.mjs buildSessionModelBreakdown none effort',
  ));
}

export async function adaptExternalModelFrontend(libDir, { patchFile, replaceOnce }) {
  await patchFile(path.join(libDir, 'native-client.js'), src => replaceOnce(
    src,
    'cachedCapabilityModels = Array.isArray(rawConfigs) ? rawConfigs.map(m=>({label:m.label,modelId:m.modelId})) : EMPTY_CAPABILITY_MODELS;',
    "cachedCapabilityModels = Array.isArray(rawConfigs) ? rawConfigs.map(m=>({label:m.label,modelId:/^(?:agy-ext-|MODEL_PLACEHOLDER_)/i.test(m.modelId||'')?'':m.modelId})) : EMPTY_CAPABILITY_MODELS;",
    'native-client.js capabilities external modelId',
  ));

  await patchFile(path.join(libDir, 'native-ui.js'), src => {
    src = replaceOnce(
      src,
      `      const shortModelFallback = name => {
        const clean = String(name || '').replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim();
        if (!clean) return 'Unknown';`,
      `      const shortModelFallback = name => {
        const clean = String(name || '').replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim();
        if (!clean) return 'Unknown';
        if (clean.includes('·')) {
          const [head, ...rest] = clean.split('·');
          const base = head.trim().replace(/^(?:openai|anthropic|google|deepseek|xai|meta-llama|mistralai|qwen)\\//i, '');
          const tail = rest.join('·').trim();
          const speedMatch = tail.match(/\\b(Ultra\\s+Fast|Fast)$/i);
          const speedTag = speedMatch ? speedMatch[1].replace(/\\s+/g, ' ').replace(/\\b\\w/g, ch => ch.toUpperCase()) : '';
          const suffix = speedTag && !new RegExp(\`\\\\b\${speedTag.replace(/\\s+/g, '\\\\s+')}$\`, 'i').test(base) ? \` \${speedTag}\` : '';
          if (base) return \`\${base}\${suffix}\`;
        }`,
      'native-ui.js shortModelFallback external models',
    );
    src = replaceOnce(
      src,
      "            ? entry.modelName.replace(/\\s*\\((?:low|medium|high|xhigh|extra\\s+high|max|minimal|thinking)\\)\\s*/gi, ' ').trim()",
      "            ? entry.modelName.replace(/\\s*\\((?:none|low|medium|high|xhigh|extra\\s+high|max|minimal|thinking)\\)\\s*/gi, ' ').trim()",
      'native-ui.js modelBreakdown none effort',
    );
    return replaceOnce(
      src,
      `      const label = String(modelLabel || adapter.capabilities?.()?.model || '');
      const hasArgon = groups.some(`,
      `      const label = String(modelLabel || adapter.capabilities?.()?.model || '');
      if (/^(?:agy-ext-|MODEL_PLACEHOLDER_)|·/i.test(label)) return null;
      const hasArgon = groups.some(`,
      'native-ui.js resolveComposerQuotaBuckets external exclusion',
    );
  });
}
