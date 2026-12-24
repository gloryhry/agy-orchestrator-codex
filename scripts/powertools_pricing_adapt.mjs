// Adapt bundled Agy Powertools pricing backend (speed tiers, >272K long-context, manual overrides)
// and Pricing panel inline editor.
import path from 'node:path';
import { EXTERNAL_PRICING_BASELINE, PRICING_MATCH_SOURCE } from './powertools_pricing_data.mjs';
import { PRICING_PANEL_BODY, PRICING_PANEL_CSS } from './powertools_pricing_ui.mjs';

export { EXTERNAL_PRICING_BASELINE };

const EXTERNAL_BASELINE_JS = JSON.stringify(EXTERNAL_PRICING_BASELINE);

const PRICING_OVERRIDES_HELPERS = `const externalBaseline=${EXTERNAL_BASELINE_JS};
const PRICING_MAX_RATE=100000;
${PRICING_MATCH_SOURCE}
export { modelKey, overrideModelKey };
function parseOverrideNumber(value, { required = false, field = '' } = {}) {
  if(value===undefined||value===null||value===''){
    if(required)throw new Error(\`\${field}价格不能为空\`);
    return null;
  }
  const num=Number(value);
  if(!Number.isFinite(num)||num<0||num>PRICING_MAX_RATE)throw new Error(\`\${field}价格须为 0 至 \${PRICING_MAX_RATE} 的有效数字\`);
  return Number(num.toFixed(6));
}
function sanitizeOverrides(raw) {
  const src=raw&&typeof raw==='object'&&!Array.isArray(raw)?(raw.overrides&&typeof raw.overrides==='object'&&!Array.isArray(raw.overrides)?raw.overrides:raw):{};
  const clean={};
  for(const [k,v] of Object.entries(src)){
    if(!v||typeof v!=='object'||Array.isArray(v))continue;
    const key=overrideModelKey(k);
    if(!key||key.length>200)continue;
    const input=Number(v.input),output=Number(v.output);
    if(!Number.isFinite(input)||input<0||input>PRICING_MAX_RATE)continue;
    if(!Number.isFinite(output)||output<0||output>PRICING_MAX_RATE)continue;
    const cache=v.cache===null||v.cache===undefined||v.cache===''?null:Number(v.cache);
    if(cache!==null&&(!Number.isFinite(cache)||cache<0||cache>PRICING_MAX_RATE))continue;
    const cacheWrite=v.cacheWrite===null||v.cacheWrite===undefined||v.cacheWrite===''?null:Number(v.cacheWrite);
    if(cacheWrite!==null&&(!Number.isFinite(cacheWrite)||cacheWrite<0||cacheWrite>PRICING_MAX_RATE))continue;
    clean[key]={
      displayModel:typeof v.displayModel==='string'&&v.displayModel.trim()?v.displayModel.trim().slice(0,200):k,
      input:Number(input.toFixed(6)),
      output:Number(output.toFixed(6)),
      cache:cache===null?null:Number(cache.toFixed(6)),
      ...(cacheWrite!==null?{cacheWrite:Number(cacheWrite.toFixed(6))}:{}),
      ...(typeof v.updatedAt==='string'&&v.updatedAt?{updatedAt:v.updatedAt}:{})
    };
  }
  return clean;
}`;

export async function adaptPricingBackend(libDir, { patchFile, replaceOnce }) {
  await patchFile(path.join(libDir, 'pricing.mjs'), src => {
    src = replaceOnce(
      src,
      "export function modelKey(label) { return String(label||'').toLowerCase().replace(/\\([^)]*\\)/g,'').trim().replace(/\\s+/g,'-').replace(/(claude-(?:opus|sonnet|haiku)-\\d+)\\.(\\d+)/,'$1-$2'); }",
      PRICING_OVERRIDES_HELPERS,
      'pricing.mjs modelKey, externalBaseline & override helpers',
    );
    src = replaceOnce(
      src,
      "const day = date || new Date().toISOString().slice(0, 10);",
      "const day = date || pricingDate(Date.now(), rate.timeZone);",
      'pricing.mjs current effective date of a rate',
    );
    if (!src.includes("if (/helium/i.test(raw)) return 'gemini-helium';")) {
      src = replaceOnce(
        src,
        "    if (/hydrogen/i.test(raw)) return 'gemini-4-hydrogen';",
        "    if (/helium/i.test(raw)) return 'gemini-helium';\n    if (/hydrogen/i.test(raw)) return 'gemini-4-hydrogen';",
        'pricing.mjs pricingKey orchestrator helium',
      );
    }
    const resolveActiveAnchor = src.includes('let rate = findRateByKey(key, rates);')
      ? `function resolveActiveRate(request, rates, options = {}) {
  if (!request || !Array.isArray(rates) || !rates.length) return null;
  const key = pricingKey(request);
  let rate = findRateByKey(key, rates);
  if (!rate) {
    if (/^gemini-4-[a-z]/.test(key)) {
      rate = findRateByKey(\`gemini-\${key.slice('gemini-4-'.length)}\`, rates);
    } else if (/^gemini-(?!\\d)[a-z]/.test(key)) {
      rate = findRateByKey(\`gemini-4-\${key.slice('gemini-'.length)}\`, rates);
    }
  }
  if (!rate) return null;
  const date = request.timestampMs ? new Date(request.timestampMs).toISOString().slice(0, 10) : options?.date;
  const pricingMode = options?.pricingMode === 'standard' ? 'standard' : 'promo';
  return resolveRate(rate, { pricingMode, date })?.active || null;
}`
      : `function resolveActiveRate(request, rates, options = {}) {
  if (!request || !Array.isArray(rates) || !rates.length) return null;
  const key = pricingKey(request);
  let rate = rates.find(candidate => key === candidate.model);
  if (!rate) {
    for (const candidate of rates) {
      if (key.startsWith(\`\${candidate.model}-\`) && (!rate || candidate.model.length > rate.model.length)) {
        rate = candidate;
      }
    }
  }
  if (!rate) return null;
  const date = request.timestampMs ? new Date(request.timestampMs).toISOString().slice(0, 10) : options?.date;
  const pricingMode = options?.pricingMode === 'standard' ? 'standard' : 'promo';
  return resolveRate(rate, { pricingMode, date })?.active || null;
}`;
    src = replaceOnce(
      src,
      resolveActiveAnchor,
      `function resolveActiveRate(request, rates, options = {}) {
  if (!request || !Array.isArray(rates) || !rates.length) return null;
  const rate = findModelRate(request.model, rates, { key: pricingKey(request), serviceTier: request.serviceTier });
  if (!rate) return null;
  const date = request.timestampMs ? pricingDate(request.timestampMs, rate.timeZone) : options?.date;
  const pricingMode = options?.pricingMode === 'standard' ? 'standard' : 'promo';
  let active = resolveRate(rate, { pricingMode, date })?.active || null;
  if (!active) return null;
  if (!rate.custom && active.timeOfDay) {
    const tod = resolveTimeOfDayRate(active, Number.isFinite(request.timestampMs) ? request.timestampMs : options?.timestampMs);
    if (tod?.active) active = tod.active;
  }
  if (!rate.custom && active.longContext && Number.isFinite(active.longContextThreshold)) {
    const promptTokens = (Number.isFinite(request.inputTokens) ? request.inputTokens : 0)
      + (Number.isFinite(request.cacheReadTokens) ? request.cacheReadTokens : 0);
    if (promptTokens > active.longContextThreshold) return active.longContext;
  }
  return active;
}`,
      'pricing.mjs resolveActiveRate overrides, speed tiers & long-context',
    );
    src = replaceOnce(
      src,
      `  const cost = (
    finiteTokens(request.inputTokens) * active.input +
    finiteTokens(request.cacheReadTokens) * active.cache +
    finiteTokens(request.outputTokens) * active.output
  ) / 1e6;`,
      `  const cacheRate = Number.isFinite(active.cache) ? active.cache : active.input;
  const cost = (
    finiteTokens(request.inputTokens) * active.input +
    finiteTokens(request.cacheReadTokens) * cacheRate +
    finiteTokens(request.outputTokens) * active.output
  ) / 1e6;`,
      'pricing.mjs estimateCost null cache fallback',
    );
    const storeAnchor = src.includes('canonicalRateModel(p.model) === canonicalRateModel(r.model)')
      ? `  const path=join(directory,'pricing.json');
  const defaults=[...baseline,...partnerBaseline];
  const snapshot = { rates: defaults, checkedAt: verifiedAt, source: SOURCE, status: 'snapshot' };
  const file = cachedJsonFile(path, data => {
    if (!Array.isArray(data?.rates)) return null;
    return { ...data, rates: [...data.rates, ...defaults.filter(r => !data.rates.some(p => canonicalRateModel(p.model) === canonicalRateModel(r.model)))] };
  });
  const get = () => file.read() ?? snapshot;
  return {get,async refresh(){`
      : `  const path=join(directory,'pricing.json');
  const defaults=[...baseline,...partnerBaseline];
  const snapshot = { rates: defaults, checkedAt: verifiedAt, source: SOURCE, status: 'snapshot' };
  const file = cachedJsonFile(path, data => {
    if (!Array.isArray(data?.rates)) return null;
    return { ...data, rates: [...data.rates, ...defaults.filter(r => !data.rates.some(p => p.model === r.model))] };
  });
  const get = () => file.read() ?? snapshot;
  return {get,async refresh(){`;
    src = replaceOnce(
      src,
      storeAnchor,
      `  const path=join(directory,'pricing.json');
  const overridesPath=join(directory,'pricing-overrides.json');
  const officialDefaults=[...baseline,...partnerBaseline];
  const defaults=[...officialDefaults,...externalBaseline];
  const sameRate=(a,b)=>typeof canonicalRateModel==='function'?canonicalRateModel(a)===canonicalRateModel(b):a===b;
  const snapshot = { rates: defaults, checkedAt: verifiedAt, source: SOURCE, status: 'snapshot' };
  const file = cachedJsonFile(path, data => {
    if (!Array.isArray(data?.rates)) return null;
    const liveNative = data.rates.filter(r => !r?.external && !r?.custom);
    const nativeMerged = [...liveNative, ...officialDefaults.filter(r => !liveNative.some(p => sameRate(p.model, r.model)))];
    return {
      ...data,
      rates: [...nativeMerged, ...externalBaseline.filter(r => !nativeMerged.some(p => sameRate(p.model, r.model)))],
    };
  });
  const overridesFile = cachedJsonFile(overridesPath, data => sanitizeOverrides(data));
  const emptyOverrides = Object.freeze({});
  let mergedCache = null;
  const mergeRates = (base, overrides) => {
    const entries = Object.entries(overrides || {});
    if (!entries.length) return base;
    const byKey = new Map(entries);
    const matched = new Set();
    const nextRates = base.rates.map(r => {
      const ov = byKey.get(r.model);
      if (!ov) return r;
      matched.add(r.model);
      const { until: _u, next: _n, timeZone: _tz, timeOfDay: _tod, longContext: _lc, longContextThreshold: _lt, cacheWrite: _cw, cacheWriteTtl: _cwt, ...rest } = r;
      return {
        ...rest,
        input: ov.input,
        output: ov.output,
        cache: ov.cache,
        ...(ov.cacheWrite != null ? { cacheWrite: ov.cacheWrite } : {}),
        custom: true,
        hasDefault: true,
        overrideKey: r.model,
        updatedAt: ov.updatedAt,
      };
    });
    for (const [key, ov] of entries) {
      if (matched.has(key)) continue;
      const baseMatch = findModelRate(ov.displayModel || key, base.rates);
      nextRates.push({
        model: key,
        displayModel: ov.displayModel || key,
        overrideKey: key,
        input: ov.input,
        output: ov.output,
        cache: ov.cache,
        ...(ov.cacheWrite != null ? { cacheWrite: ov.cacheWrite } : {}),
        ...(baseMatch?.source ? { source: baseMatch.source } : {}),
        custom: true,
        hasDefault: Boolean(baseMatch),
        external: true,
        updatedAt: ov.updatedAt,
      });
    }
    return { ...base, rates: nextRates, customCount: entries.length };
  };
  const get = () => {
    const base = file.read() ?? snapshot;
    const overrides = overridesFile.read(emptyOverrides) ?? emptyOverrides;
    if (mergedCache && mergedCache.base === base && mergedCache.overrides === overrides) return mergedCache.value;
    const value = mergeRates(base, overrides);
    mergedCache = { base, overrides, value };
    return value;
  };
  const saveOverrides = next => {
    atomicWriteJson(overridesPath, { version: 1, overrides: next });
    overridesFile.invalidate();
    mergedCache = null;
    return get();
  };
  return {
    get,
    setOverride(payload = {}) {
      const rawModel = typeof payload?.model === 'string' ? payload.model.trim() : '';
      const key = overrideModelKey(rawModel);
      if (!key || key.length > 200) throw new Error('模型名称无效');
      const input = parseOverrideNumber(payload.input, { required: true, field: '输入' });
      const output = parseOverrideNumber(payload.output, { required: true, field: '输出' });
      const cache = parseOverrideNumber(payload.cache, { required: false, field: '缓存读取' });
      const cacheWrite = parseOverrideNumber(payload.cacheWrite, { required: false, field: '缓存写入' });
      const current = { ...(overridesFile.read(emptyOverrides) ?? emptyOverrides) };
      current[key] = {
        displayModel: rawModel.slice(0, 200),
        input,
        output,
        cache,
        ...(cacheWrite != null ? { cacheWrite } : {}),
        updatedAt: new Date().toISOString(),
      };
      return saveOverrides(current);
    },
    resetOverride(payload = {}) {
      if (payload?.all === true) return saveOverrides({});
      const rawModel = typeof payload?.model === 'string' ? payload.model.trim() : '';
      const key = overrideModelKey(rawModel);
      if (!key) throw new Error('模型名称无效');
      const current = { ...(overridesFile.read(emptyOverrides) ?? emptyOverrides) };
      delete current[key];
      const baseKey = modelKey(rawModel);
      if (baseKey && baseKey !== key && !rawModel.includes('·')) delete current[baseKey];
      return saveOverrides(current);
    },
    async refresh(){`,
      'pricing.mjs createPricingStore persistent overrides & fresh external baseline',
    );
    return replaceOnce(
      src,
      `    const merged=[...rates,...(partnerRates.length?partnerRates:get().rates.filter(r=>r.model.startsWith('claude-')))];
    const data={rates:[...merged,...defaults.filter(r=>!merged.some(p=>p.model===r.model))],checkedAt:new Date().toISOString(),source:SOURCE,status:'live'};
    atomicWriteJson(path,data);
    file.invalidate();
    return data;`,
      `    const cachedNative=(file.read()??snapshot).rates.filter(r=>!r.external&&!r.custom);
    const merged=[...rates,...(partnerRates.length?partnerRates:cachedNative.filter(r=>r.model.startsWith('claude-')))];
    const data={rates:[...merged,...officialDefaults.filter(r=>!merged.some(p=>sameRate(p.model,r.model)))],checkedAt:new Date().toISOString(),source:SOURCE,status:'live'};
    atomicWriteJson(path,data);
    file.invalidate();
    mergedCache=null;
    return get();`,
      'pricing.mjs refresh preserves overrides cleanly',
    );
  });

  await patchFile(path.join(libDir, 'native-host.mjs'), src => replaceOnce(
    src,
    `        else if (request.method === 'pricing.refresh') {
          reply = await pricing.refresh();
          triggerFxRefresh({ force: true });
        }`,
    `        else if (request.method === 'pricing.refresh') {
          reply = await pricing.refresh();
          triggerFxRefresh({ force: true });
        }
        else if (request.method === 'pricing.setOverride') {
          reply = pricing.setOverride(request);
        }
        else if (request.method === 'pricing.resetOverride') {
          reply = pricing.resetOverride(request);
        }`,
    'native-host.mjs pricing override RPCs',
  ));
}

export async function adaptPricingFrontend(libDir, { patchFile, replaceOnce }) {
  await patchFile(path.join(libDir, 'native-panels.js'), src => {
    src = replaceOnce(
      src,
      '.pt-price-promo-tag[data-active=true]{background:color-mix(in srgb,var(--warning) 14%,transparent);border-color:color-mix(in srgb,var(--warning) 34%,transparent);color:var(--warning)}',
      '.pt-price-promo-tag[data-active=true]{background:color-mix(in srgb,var(--warning) 14%,transparent);border-color:color-mix(in srgb,var(--warning) 34%,transparent);color:var(--warning)}' + PRICING_PANEL_CSS,
      'native-panels.js Pricing edit CSS',
    );
    const start = '    function Pricing({dashboard}){';
    const end = '\n    function About(){';
    const from = src.indexOf(start);
    const to = src.indexOf(end, from + start.length);
    if (from < 0 || to < 0 || src.indexOf(start, from + start.length) >= 0) {
      throw new Error('Agy Powertools adaptation anchor mismatch (native-panels.js Pricing)');
    }
    return src.slice(0, from) + PRICING_PANEL_BODY + src.slice(to);
  });
}
