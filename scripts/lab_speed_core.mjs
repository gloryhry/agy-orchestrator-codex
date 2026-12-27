// Shared with the standalone Context & Speed patch; keep that embedded copy in sync.
export const SPEED_SAMPLE = 20;
export const MIN_STREAM_MS = 500;
export const MIN_SHORT_STREAM_MS = 100;
export const MIN_STREAM_OUTPUT = 20;
export const BUFFERED_TAIL_MAX_MS = 1500;
export const BUFFERED_TAIL_MAX_RATIO = 0.06;
export const BUFFERED_TAIL_MIN_OUTPUT = 500;
export const BUFFERED_TAIL_MIN_TPS = 800;
const SUSTAINED_MIN_OUTPUT = 100;
const MIN_OUTLIER_SAMPLES = 5;
const TAIL_BURST_RATIO = 0.5;
const TAIL_BURST_MULT = 3;
const TAIL_MAD_FACTOR = 4.5;
const STREAM_MULT = 4;
const STREAM_MAD_FACTOR = 6;

const positive = value => Number.isFinite(value) && value > 0 ? value : null;
const round = value => Number(value.toFixed(1));

export function isBufferedTailFlush(output, streamMs, durationMs) {
  return durationMs > 0 && streamMs > 0 && streamMs < BUFFERED_TAIL_MAX_MS
    && streamMs / durationMs < BUFFERED_TAIL_MAX_RATIO && output >= BUFFERED_TAIL_MIN_OUTPUT
    && output * 1000 / streamMs >= BUFFERED_TAIL_MIN_TPS;
}

export function isAuxRequest(request) {
  return request?.kind === 'compaction' || request?.role === 'compaction'
    || request?.kind === 'checkpoint' || request?.role === 'checkpoint';
}

function effectiveDuration(streamMs, ttftMs, durationMs) {
  if (streamMs != null && ttftMs != null) return ttftMs + streamMs;
  if (streamMs == null || durationMs > streamMs) return durationMs;
  return null;
}

function classify(request, index) {
  const out = positive(Number(request?.outputTokens));
  if (out == null || isAuxRequest(request)) return null;
  const streamMs = positive(request.streamingMs);
  const ttftMs = positive(request.ttftMs);
  const effectiveMs = effectiveDuration(streamMs, ttftMs, positive(request.durationMs));
  const bufferedTail = isBufferedTailFlush(out, streamMs, effectiveMs);
  const stream = !bufferedTail && out >= MIN_STREAM_OUTPUT;
  return {
    request, source: request.source, idx: index + 1, out, streamMs, ttftMs, effectiveMs, bufferedTail,
    sustainedStream: stream && streamMs >= MIN_STREAM_MS,
    shortStream: stream && streamMs >= MIN_SHORT_STREAM_MS,
  };
}

function quantile(sorted, fraction) {
  const index = (sorted.length - 1) * fraction;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
}

function median(values) {
  return values.length ? quantile([...values].sort((a, b) => a - b), 0.5) : null;
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function isTailBurst(m) {
  return m.effectiveMs > 0 && m.streamMs > 0 && m.streamMs < m.effectiveMs * TAIL_BURST_RATIO;
}

function madFences(values) {
  const med = median(values);
  const mad = median(values.map(value => Math.abs(value - med)));
  return {
    tail: Math.max(med + TAIL_MAD_FACTOR * mad, med * TAIL_BURST_MULT),
    stream: Math.max(med + STREAM_MAD_FACTOR * mad, med * STREAM_MULT),
  };
}

function passesFences(m, fences, checkBurst) {
  return m.tps <= (checkBurst && isTailBurst(m) ? fences.tail : fences.stream);
}

function keepSmallGroup(measured, checkBurst, kept) {
  if (!checkBurst) {
    for (const m of measured) kept.add(m.item);
    return;
  }
  const nonTail = measured.filter(m => !isTailBurst(m) && m.streamMs >= MIN_STREAM_MS && m.out >= SUSTAINED_MIN_OUTPUT);
  if (nonTail.length * 2 >= measured.length) {
    const ref = Math.max(...nonTail.map(m => m.tps));
    for (const m of measured) {
      if (!(isTailBurst(m) && m.tps > ref * TAIL_BURST_MULT)) kept.add(m.item);
    }
    return;
  }
  const medium = measured.filter(m => m.streamMs >= MIN_STREAM_MS && m.out >= SUSTAINED_MIN_OUTPUT);
  if (medium.length * 2 >= measured.length) {
    const ref = Math.max(...medium.map(m => m.tps));
    for (const m of measured) {
      if (!(m.streamMs < MIN_STREAM_MS && isTailBurst(m) && m.tps > ref * TAIL_BURST_MULT)) kept.add(m.item);
    }
    return;
  }
  for (const m of measured) kept.add(m.item);
}

export function filterSpeedOutliers(items, {
  groupBy, tpsOf = item => item.out * 1000 / item.streamMs,
  streamMsOf = item => item.streamMs, outOf = item => item.out,
  effectiveMsOf = item => item.effectiveMs,
  checkBurst = true, recentWindow = 0,
} = {}) {
  const groups = new Map();
  for (const item of items) {
    const key = groupBy?.(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ item, tps: tpsOf(item), streamMs: streamMsOf(item),
      out: outOf(item), effectiveMs: effectiveMsOf(item) });
  }
  const kept = new Set();
  for (const measured of groups.values()) {
    if (measured.length < MIN_OUTLIER_SAMPLES) {
      keepSmallGroup(measured, checkBurst, kept);
      continue;
    }
    const globalFences = madFences(measured.map(m => m.tps));
    const hasRecent = recentWindow >= MIN_OUTLIER_SAMPLES && measured.length > recentWindow;
    const recentStart = hasRecent ? measured.length - recentWindow : measured.length;
    const recentFences = hasRecent ? madFences(measured.slice(recentStart).map(m => m.tps)) : null;
    for (const [index, m] of measured.entries()) {
      if (passesFences(m, globalFences, checkBurst)
        || (hasRecent && index >= recentStart && passesFences(m, recentFences, checkBurst))) {
        kept.add(m.item);
      }
    }
  }
  return items.filter(item => kept.has(item));
}

function historyPoint({ request, idx, tps, out, ttftMs, usedDurationMs }, mode) {
  return {
    idx, tps, outputTokens: out, thinkingTokens: request.thinkingTokens ?? null, ttftMs,
    durationMs: usedDurationMs, mode, model: request.model || '',
    timestampMs: request.timestampMs ?? null, retries: request.retries || 0,
  };
}

export function analyzePureStreamSpeed(items = [], { peakGroup } = {}) {
  const calls = items.map(classify).filter(Boolean);
  const streamed = calls.filter(item => item.shortStream);
  const streaming = streamed.length > 0;
  let pool = streaming ? streamed : calls.filter(item => item.effectiveMs != null);
  let peak = null;
  if (streaming) {
    pool = filterSpeedOutliers(pool, {
      groupBy: item => peakGroup?.(item.request),
      recentWindow: SPEED_SAMPLE,
    });
    for (const item of pool) peak = Math.max(peak ?? 0, round(item.out * 1000 / item.streamMs));
  }
  let mode = 'unavailable';
  if (pool.length) mode = streaming ? 'streaming' : 'effective';
  const sample = pool.slice(-SPEED_SAMPLE).map(item => {
    const usedDurationMs = streaming ? item.streamMs : item.effectiveMs;
    return { ...item, usedDurationMs, tps: round(item.out * 1000 / usedDurationMs) };
  });
  const tps = sample.length
    ? round((streaming ? mean : median)(sample.map(item => item.out * 1000 / item.usedDurationMs)))
    : null;
  if (!streaming && sample.length) peak = Math.max(...sample.map(item => item.tps));
  const last = calls.at(-1);
  const lastInPool = streaming ? pool.includes(last) : last?.effectiveMs != null;
  const lastTimedMs = lastInPool ? (streaming ? last.streamMs : last.effectiveMs) : null;
  const ttfts = calls.filter(item => item.ttftMs != null);
  const genuine = ttfts.filter(item => !item.bufferedTail);
  return {
    mode, tps, sample, sampleCount: sample.length, peakTps: peak,
    lastTps: lastTimedMs ? round(last.out * 1000 / lastTimedMs) : null,
    lastDurationMs: lastTimedMs ?? (streaming ? last?.effectiveMs ?? last?.streamMs : null) ?? null,
    ttftMs: ttfts.at(-1)?.ttftMs ?? null,
    ttftMedianMs: median((genuine.length ? genuine : ttfts).slice(-SPEED_SAMPLE).map(item => item.ttftMs)),
    lastOutputTokens: last?.out ?? null,
    lastThinkingTokens: last?.request.thinkingTokens ?? null,
    lastResponseTokens: last?.request.responseTokens ?? null,
    history: sample.map(item => historyPoint(item, mode)),
  };
}
