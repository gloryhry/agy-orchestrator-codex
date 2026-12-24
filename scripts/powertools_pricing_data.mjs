// Verified official external API pricing baseline (USD per 1M tokens, Standard / Fast / Ultra Fast + >272K).
// OpenAI source verified from https://developers.openai.com/api/docs/pricing on 2026-12-06.
// DeepSeek V4.1 Flash source verified from https://api-docs.deepseek.com/quick_start/pricing on 2026-12-18.
// Gemini Helium source verified from https://aistudio.google.com/docs/pricing on 2026-12-18.
// Tencent Hunyuan Hy4 / Hy4-Flash source verified from https://cloud.tencent.com/document/product/1759/115456 on 2026-12-19.

export const OPENAI_PRICING_SOURCE = 'https://developers.openai.com/api/docs/pricing';
export const OPENAI_PRICING_VERIFIED_AT = '2026-12-06';
export const OPENAI_LONG_CONTEXT_TOKENS = 272000;
export const DEEPSEEK_PRICING_SOURCE = 'https://api-docs.deepseek.com/quick_start/pricing';
export const DEEPSEEK_PRICING_VERIFIED_AT = '2026-12-18';
export const GEMINI_PRICING_SOURCE = 'https://aistudio.google.com/docs/pricing';
export const GEMINI_PRICING_VERIFIED_AT = '2026-12-18';
export const TENCENT_PRICING_SOURCE = 'https://cloud.tencent.com/document/product/1759/115456';
export const TENCENT_PRICING_VERIFIED_AT = '2026-12-19';
export const DEEPSEEK_FLASH_TIME_OF_DAY = Object.freeze({
  // Peak: 01:00-04:00 & 06:00-10:00 UTC (09:00-12:00 & 14:00-18:00 UTC+8), Mon-Fri excl. CN public holidays.
  utcOffsetMinutes: 480,
  peakDays: Object.freeze([1, 2, 3, 4, 5]),
  peakWindows: Object.freeze([[9 * 60, 12 * 60], [14 * 60, 18 * 60]]),
  holidayCalendar: 'CN',
  peak: Object.freeze({ input: 0.3, cache: 0.006, output: 1.2 }),
  offPeak: Object.freeze({ input: 0.15, cache: 0.003, output: 0.6 }),
});

function deepseekFlashRate(model) {
  return Object.freeze({
    model,
    ...DEEPSEEK_FLASH_TIME_OF_DAY.peak,
    timeOfDay: DEEPSEEK_FLASH_TIME_OF_DAY,
    source: DEEPSEEK_PRICING_SOURCE,
    verifiedAt: DEEPSEEK_PRICING_VERIFIED_AT,
    external: true,
  });
}

function geminiRate({ model, input, cache, output }) {
  return Object.freeze({
    model,
    input,
    cache,
    output,
    source: GEMINI_PRICING_SOURCE,
    verifiedAt: GEMINI_PRICING_VERIFIED_AT,
    external: true,
  });
}

function tencentRate({ model, input, cache, output, until, next, timeZone }) {
  return Object.freeze({
    model,
    input,
    cache,
    output,
    ...(until && next ? { until, next: Object.freeze({ ...next }), timeZone } : {}),
    source: TENCENT_PRICING_SOURCE,
    verifiedAt: TENCENT_PRICING_VERIFIED_AT,
    external: true,
  });
}

function roundRate(value) {
  return Number(value.toFixed(6));
}

function buildLongContext(rate) {
  return Object.freeze({
    input: roundRate(rate.input * 2),
    ...(rate.cache != null ? { cache: roundRate(rate.cache * 2) } : {}),
    ...(rate.cacheWrite != null ? { cacheWrite: roundRate(rate.cacheWrite * 2) } : {}),
    output: roundRate(rate.output * 1.5),
  });
}

function openaiRate({ model, input, cache = null, cacheWrite = null, output, longContext = false, until, next, timeZone }) {
  const withTier = entry => Object.freeze({
    input: entry.input,
    ...(entry.cache != null ? { cache: entry.cache } : {}),
    ...(entry.cacheWrite != null ? { cacheWrite: entry.cacheWrite, cacheWriteTtl: '30m' } : {}),
    output: entry.output,
    ...(longContext ? { longContextThreshold: OPENAI_LONG_CONTEXT_TOKENS, longContext: buildLongContext(entry) } : {}),
  });
  const base = withTier({ input, cache, cacheWrite, output });
  return Object.freeze({
    model,
    ...base,
    ...(until && next ? { until, next: withTier(next), timeZone } : {}),
    source: OPENAI_PRICING_SOURCE,
    verifiedAt: OPENAI_PRICING_VERIFIED_AT,
    external: true,
  });
}

// Marked external: true so the Pricing table only lists external models configured or observed in AGY Lab,
// while historical & active external requests still resolve API reference cost and cache savings.
export const EXTERNAL_PRICING_BASELINE = Object.freeze([
  // Standard tier (short <=272K, plus official >272K long-context tier where applicable).
  openaiRate({ model: 'gpt-6.2-astra', input: 8, cache: 0.4, cacheWrite: 10, output: 40, longContext: true }),
  openaiRate({ model: 'gpt-6.2-sol', input: 2, cache: 0.1, cacheWrite: 2.5, output: 10, longContext: true }),
  openaiRate({ model: 'gpt-6-astra', input: 10, cache: 1, cacheWrite: 12.5, output: 50, longContext: true }),
  openaiRate({ model: 'gpt-6.1-sol', input: 2, cache: 0.1, cacheWrite: 2.5, output: 10, longContext: true }),
  openaiRate({ model: 'gpt-6.1-terra', input: 1, cache: 0.05, cacheWrite: 1.25, output: 5, longContext: true }),
  openaiRate({ model: 'gpt-6-luna', input: 0.1, cache: 0.01, cacheWrite: 0.125, output: 0.5, longContext: true }),
  openaiRate({ model: 'gpt-6-sol', input: 2, cache: 0.2, cacheWrite: 2.5, output: 10, longContext: true }),
  openaiRate({ model: 'gpt-5.6-sol', input: 5, cache: 0.5, cacheWrite: 6.25, output: 30, longContext: true }),
  openaiRate({ model: 'gpt-5.6-terra', input: 2, cache: 0.2, cacheWrite: 2.5, output: 12, longContext: true }),
  openaiRate({ model: 'gpt-5.6-luna', input: 0.2, cache: 0.02, cacheWrite: 0.25, output: 1.2, longContext: true }),
  openaiRate({ model: 'gpt-5.5', input: 5, cache: 0.5, output: 30, longContext: true }),
  openaiRate({ model: 'gpt-5.5-pro', input: 30, output: 180, longContext: true }),
  openaiRate({ model: 'gpt-5.4', input: 2.5, cache: 0.25, output: 15, longContext: true }),
  openaiRate({ model: 'gpt-5.4-mini', input: 0.75, cache: 0.075, output: 4.5 }),
  openaiRate({ model: 'gpt-5.4-nano', input: 0.2, cache: 0.02, output: 1.25 }),
  openaiRate({ model: 'gpt-5.4-pro', input: 30, output: 180, longContext: true }),
  openaiRate({ model: 'gpt-5.3-codex', input: 1.75, cache: 0.175, output: 14 }),
  openaiRate({ model: 'gpt-5.2', input: 1.75, cache: 0.175, output: 14 }),
  openaiRate({ model: 'gpt-5.2-pro', input: 21, output: 168 }),
  // Fast mode (formerly Priority processing; 2x Standard, 2.5x for gpt-5.5).
  openaiRate({ model: 'gpt-6.2-astra-fast', input: 16, cache: 0.8, cacheWrite: 20, output: 80, longContext: true }),
  openaiRate({ model: 'gpt-6.2-sol-fast', input: 4, cache: 0.2, cacheWrite: 5, output: 20, longContext: true }),
  openaiRate({ model: 'gpt-6-astra-fast', input: 20, cache: 2, cacheWrite: 25, output: 100, longContext: true }),
  openaiRate({ model: 'gpt-6.1-sol-fast', input: 4, cache: 0.2, cacheWrite: 5, output: 20, longContext: true }),
  openaiRate({ model: 'gpt-6.1-terra-fast', input: 2, cache: 0.1, cacheWrite: 2.5, output: 10, longContext: true }),
  openaiRate({ model: 'gpt-6-luna-fast', input: 0.2, cache: 0.02, cacheWrite: 0.25, output: 1, longContext: true }),
  openaiRate({ model: 'gpt-6-sol-fast', input: 4, cache: 0.4, cacheWrite: 5, output: 20, longContext: true }),
  openaiRate({ model: 'gpt-5.6-sol-fast', input: 10, cache: 1, cacheWrite: 12.5, output: 60, longContext: true }),
  openaiRate({ model: 'gpt-5.6-terra-fast', input: 4, cache: 0.4, cacheWrite: 5, output: 24, longContext: true }),
  openaiRate({ model: 'gpt-5.6-luna-fast', input: 0.4, cache: 0.04, cacheWrite: 0.5, output: 2.4, longContext: true }),
  openaiRate({ model: 'gpt-5.5-fast', input: 12.5, cache: 1.25, output: 75 }),
  openaiRate({ model: 'gpt-5.4-fast', input: 5, cache: 0.5, output: 30 }),
  openaiRate({ model: 'gpt-5.4-mini-fast', input: 1.5, cache: 0.15, output: 9 }),
  openaiRate({ model: 'gpt-5.3-codex-fast', input: 3.5, cache: 0.35, output: 28 }),
  openaiRate({ model: 'gpt-5.2-fast', input: 3.5, cache: 0.35, output: 28 }),
  // Ultrafast mode (GPT-6.2 promo 3x through 2027-02-28, list 6x from 2027-03-01; GPT-6/6.1 6x).
  openaiRate({
    model: 'gpt-6.2-astra-ultrafast',
    input: 24, cache: 1.2, cacheWrite: 30, output: 120,
    until: '2027-03-01',
    timeZone: 'America/Los_Angeles',
    next: { input: 48, cache: 2.4, cacheWrite: 60, output: 240 },
    longContext: true,
  }),
  openaiRate({
    model: 'gpt-6.2-sol-ultrafast',
    input: 6, cache: 0.3, cacheWrite: 7.5, output: 30,
    until: '2027-03-01',
    timeZone: 'America/Los_Angeles',
    next: { input: 12, cache: 0.6, cacheWrite: 15, output: 60 },
    longContext: true,
  }),
  openaiRate({ model: 'gpt-6-astra-ultrafast', input: 60, cache: 6, cacheWrite: 75, output: 300, longContext: true }),
  openaiRate({ model: 'gpt-6.1-sol-ultrafast', input: 12, cache: 0.6, cacheWrite: 15, output: 60, longContext: true }),
  // DeepSeek V4.1 Flash (deepseek-flash / deepseek-v4.1-flash / routed deepseek-v4-flash),
  // 50% off-peak outside Mon-Fri peak windows and Chinese public holidays.
  deepseekFlashRate('deepseek-flash'),
  deepseekFlashRate('deepseek-v4.1-flash'),
  deepseekFlashRate('deepseek-v4-flash'),
  // Google Gemini Helium (official standard paid-tier rate; superseded automatically if live pricing.refresh() publishes it).
  geminiRate({ model: 'gemini-helium', input: 1.5, cache: 0.075, output: 7.5 }),
  geminiRate({ model: 'gemini-4-helium', input: 1.5, cache: 0.075, output: 7.5 }),
  // Tencent Hunyuan Hy4 / Hy4-Flash (TokenHub list rates; 50% promo through 2026-12-31 23:59:59 Beijing Time).
  tencentRate({
    model: 'hy4-flash',
    input: 0.035, cache: 0.0015, output: 0.1405,
    until: '2027-01-01',
    timeZone: 'Asia/Shanghai',
    next: { input: 0.07, cache: 0.003, output: 0.281 },
  }),
  tencentRate({
    model: 'hy4',
    input: 0.417, cache: 0.021, output: 1.2505,
    until: '2027-01-01',
    timeZone: 'Asia/Shanghai',
    next: { input: 0.834, cache: 0.042, output: 2.501 },
  }),
]);

// The pricing table and usage estimates run in separate processes and use the same model identity.
export const PRICING_MATCH_SOURCE = String.raw`
const PRICING_TIER_RE = /^(?:pro|mini|nano|lite|flash|ultra|turbo|codex|spark|sol|terra|luna|astra|opus|sonnet|haiku|fast|ultrafast|priority|flex)(?:-|$)/i;
const PRICING_SPEED_SUFFIX = /-(?:ultrafast|fast)$/;

function extractSpeedTier(label) {
  const clean = String(label || '').replace(/\([^)]*\)/g, ' ').trim();
  const model = clean.split('·', 1)[0].trim();
  for (const part of [clean, model]) {
    if (/(?:^|[\s\-_·])ultra[\s\-_]?fast$/i.test(part)) return 'ultrafast';
    if (/(?:^|[\s\-_·])(?:fast|priority)$/i.test(part)) return 'fast';
  }
  return '';
}

function normalizeServiceTier(tier) {
  const normalized = String(tier || '').trim().toLowerCase();
  if (/^ultra[ -]?fast$/.test(normalized)) return 'ultrafast';
  if (normalized === 'fast' || normalized === 'priority') return 'fast';
  return '';
}

function modelKey(label) {
  const speedTier = extractSpeedTier(label);
  const base = String(label || '').split('·', 1)[0]
    .toLowerCase().replace(/\([^)]*\)/g, '').trim()
    .replace(/^(?:openai|anthropic|google|deepseek|xai|meta-llama|mistralai|qwen)\//, '')
    .replace(/\s+/g, '-')
    .replace(/(?:-(?:ultra-fast|ultrafast|fast|priority|flex|none|minimal|low|medium|high|xhigh|extra-high|max|thinking))+$/, '')
    .replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2')
    .replace(/(^|\/)(deepseek-v\d+)-(\d+)(?=-|$)/, '$1$2.$3');
  return base && speedTier ? base + '-' + speedTier : base;
}

function overrideModelKey(label) {
  const raw = String(label || '').trim();
  if (raw.includes('·')) {
    return raw.replace(/\s*\([^)]*\)\s*/g, ' ').split('·')
      .map(part => part.trim().replace(/\s+/g, ' ')).filter(Boolean).join(' · ').toLowerCase();
  }
  return modelKey(raw);
}

function geminiCodenameAlias(k) {
  if (!k) return '';
  const short = k.match(/^gemini-(neon|carbon|argon|hydrogen|helium)(-.*)?$/);
  if (short) return 'gemini-4-' + short[1] + (short[2] || '');
  const numbered = k.match(/^gemini-4-(neon|carbon|argon|hydrogen|helium)(-.*)?$/);
  if (numbered) return 'gemini-' + numbered[1] + (numbered[2] || '');
  return '';
}

function findModelRate(label, rates, { key = modelKey(label), serviceTier } = {}) {
  const inferredTier = PRICING_SPEED_SUFFIX.test(key) ? '' : normalizeServiceTier(serviceTier);
  let exactKey = overrideModelKey(label);
  if (key && inferredTier) {
    key += '-' + inferredTier;
    exactKey = overrideModelKey(label + (inferredTier === 'ultrafast' ? ' Ultra Fast' : ' Fast'));
  }
  const tailKey = key.includes('/') ? key.slice(key.lastIndexOf('/') + 1) : '';
  const aliasKey = geminiCodenameAlias(key);
  const aliasTailKey = geminiCodenameAlias(tailKey);
  const matchExact = (k, custom) => k && rates.find(rate =>
    Boolean(rate.custom) === custom && (rate.model === k || rate.overrideKey === k));
  const speedSuffix = key.match(PRICING_SPEED_SUFFIX)?.[0] || '';
  const matchPrefix = (k, custom) => {
    if (!k) return null;
    const base = speedSuffix ? k.slice(0, -speedSuffix.length) : k;
    let best = null;
    for (const rate of rates) {
      if (Boolean(rate.custom) !== custom || rate.model.includes('·')) continue;
      const rateSpeed = rate.model.match(PRICING_SPEED_SUFFIX)?.[0] || '';
      if (rateSpeed !== speedSuffix) continue;
      const rateBase = rateSpeed ? rate.model.slice(0, -rateSpeed.length) : rate.model;
      if (!base.startsWith(rateBase + '-')) continue;
      const suffix = base.slice(rateBase.length + 1);
      if (suffix && !PRICING_TIER_RE.test(suffix) && (!best || rate.model.length > best.model.length)) best = rate;
    }
    return best;
  };
  return matchExact(exactKey, true)
    || matchExact(key, true)
    || matchExact(tailKey, true)
    || matchExact(aliasKey, true)
    || matchExact(aliasTailKey, true)
    || matchPrefix(key, true)
    || matchPrefix(tailKey, true)
    || matchPrefix(aliasKey, true)
    || matchPrefix(aliasTailKey, true)
    || matchExact(key, false)
    || matchExact(tailKey, false)
    || matchExact(aliasKey, false)
    || matchExact(aliasTailKey, false)
    || matchPrefix(key, false)
    || matchPrefix(tailKey, false)
    || matchPrefix(aliasKey, false)
    || matchPrefix(aliasTailKey, false)
    || null;
}

const pacificPricingDate = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});

function pricingDate(timestampMs, timeZone) {
  if (timeZone === 'Asia/Shanghai') return new Date(timestampMs + 8 * 3600000).toISOString().slice(0, 10);
  if (timeZone !== 'America/Los_Angeles') return new Date(timestampMs).toISOString().slice(0, 10);
  const parts = Object.fromEntries(pacificPricingDate.formatToParts(timestampMs)
    .map(({ type, value }) => [type, value]));
  return parts.year + '-' + parts.month + '-' + parts.day;
}

const CN_PUBLIC_HOLIDAYS = new Set([
  // 2026 State Council notice (国办发明电〔2025〕7号)
  '2026-01-01', '2026-01-02',
  '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-23',
  '2026-04-06',
  '2026-05-01', '2026-05-04', '2026-05-05',
  '2026-06-19',
  '2026-09-25',
  '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07',
  // 2027 State Council notice (国办发明电〔2026〕10号)
  '2027-01-01',
  '2027-02-05', '2027-02-08', '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12',
  '2027-04-05',
  '2027-05-03', '2027-05-04', '2027-05-05',
  '2027-06-09',
  '2027-09-15',
  '2027-10-01', '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07',
]);

function resolveTimeOfDayRate(rate, timestampMs) {
  const schedule = rate?.timeOfDay;
  if (!schedule?.peak || !schedule?.offPeak) return null;
  const ts = Number.isFinite(timestampMs) ? timestampMs : Date.now();
  const shifted = new Date(ts + (schedule.utcOffsetMinutes || 0) * 60000);
  const day = shifted.getUTCDay();
  const dateStr = shifted.toISOString().slice(0, 10);
  const minuteOfDay = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  const isHoliday = schedule.holidayCalendar === 'CN' && CN_PUBLIC_HOLIDAYS.has(dateStr);
  const isPeakDay = !isHoliday && Array.isArray(schedule.peakDays) && schedule.peakDays.includes(day);
  const isPeak = isPeakDay && Array.isArray(schedule.peakWindows)
    && schedule.peakWindows.some(([start, end]) => minuteOfDay >= start && minuteOfDay < end);
  return {
    isPeak,
    active: { ...rate, ...(isPeak ? schedule.peak : schedule.offPeak) },
    peak: schedule.peak,
    offPeak: schedule.offPeak,
  };
}`;
