// Shared with the standalone Context & Speed patch; keep that embedded copy in sync.
export const SPEED_SAMPLE = 20;
export const MIN_STREAM_MS = 500;
export const MIN_SHORT_STREAM_MS = 100;
export const MIN_STREAM_OUTPUT = 20;
export const BUFFERED_TAIL_MAX_MS = 1500;
export const BUFFERED_TAIL_MAX_RATIO = 0.06;
export const BUFFERED_TAIL_MIN_OUTPUT = 500;
const SUSTAINED_MIN_MS = 3000;
const SUSTAINED_MIN_OUTPUT = 100;
const MIN_OUTLIER_SAMPLES = 5;

const positive = value => Number.isFinite(value) && value > 0 ? value : null;
const round = value => Number(value.toFixed(1));

export function isBufferedTailFlush(output, streamMs, durationMs) {
  return durationMs > 0 && streamMs > 0 && streamMs < BUFFERED_TAIL_MAX_MS
    && streamMs / durationMs < BUFFERED_TAIL_MAX_RATIO && output >= BUFFERED_TAIL_MIN_OUTPUT;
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
  return values.length ? quantile(values.sort((a, b) => a - b), 0.5) : null;
}

function tukeyUpperFence(values) {
  if (values.length < MIN_OUTLIER_SAMPLES) return Infinity;
  const sorted = [...values].sort((a, b) => a - b);
  const q1 = quantile(sorted, 0.25);
  const q3 = quantile(sorted, 0.75);
  return Math.max(q3 + 1.5 * (q3 - q1), q3 * 1.25);
}

function isSustainedAnchor(m) {
  return m.out >= SUSTAINED_MIN_OUTPUT && (
    m.streamMs >= SUSTAINED_MIN_MS
    || (m.streamMs >= MIN_STREAM_MS && (m.effectiveMs == null || m.streamMs >= m.effectiveMs * 0.5))
  );
}

function isReliableBaseline(baseline, measured) {
  return baseline.length > 0
    && (measured.length < MIN_OUTLIER_SAMPLES || baseline.length * 4 >= measured.length);
}

function baselineUpperRef(baseline) {
  const values = baseline.map(m => m.tps);
  return baseline.length >= MIN_OUTLIER_SAMPLES ? tukeyUpperFence(values) : Math.max(...values);
}

export function filterSpeedOutliers(items, {
  groupBy, tpsOf = item => item.out * 1000 / item.streamMs,
  streamMsOf = item => item.streamMs, outOf = item => item.out,
  effectiveMsOf = item => item.effectiveMs,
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
    const sustained = measured.filter(isSustainedAnchor);
    const sustainedRef = isReliableBaseline(sustained, measured) ? baselineUpperRef(sustained) : null;
    const medium = sustained.length ? [] : measured.filter(m => m.streamMs >= MIN_STREAM_MS && m.out >= SUSTAINED_MIN_OUTPUT);
    const mediumRef = !sustained.length && isReliableBaseline(medium, measured) ? baselineUpperRef(medium) : null;
    const withoutBursts = measured.filter(m => {
      const isTailBurst = m.effectiveMs > 0 && m.streamMs > 0 && m.streamMs < m.effectiveMs * 0.5;
      if (sustainedRef != null && !isSustainedAnchor(m)) {
        return !(isTailBurst && m.tps > sustainedRef * 2);
      }
      if (mediumRef != null && m.streamMs < MIN_STREAM_MS) {
        return !(isTailBurst && m.tps > mediumRef * 2);
      }
      return true;
    });
    const fence = tukeyUpperFence(withoutBursts.map(m => m.tps));
    for (const measurement of withoutBursts) {
      if (measurement.tps <= fence) kept.add(measurement.item);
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
    pool = filterSpeedOutliers(pool, { groupBy: item => peakGroup?.(item.request) });
    for (const item of pool) peak = Math.max(peak ?? 0, round(item.out * 1000 / item.streamMs));
  }
  let mode = 'unavailable';
  if (pool.length) mode = streaming ? 'streaming' : 'effective';
  const sample = pool.slice(-SPEED_SAMPLE).map(item => {
    const usedDurationMs = streaming ? item.streamMs : item.effectiveMs;
    return { ...item, usedDurationMs, tps: round(item.out * 1000 / usedDurationMs) };
  });
  let tps = null;
  if (streaming) {
    const output = sample.reduce((sum, item) => sum + item.out, 0);
    const duration = sample.reduce((sum, item) => sum + item.usedDurationMs, 0);
    tps = round(output * 1000 / duration);
  } else if (sample.length) {
    tps = round(median(sample.map(item => item.out * 1000 / item.usedDurationMs)));
    peak = Math.max(...sample.map(item => item.tps));
  }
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
