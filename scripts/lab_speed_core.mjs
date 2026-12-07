// Shared with the standalone Context & Speed patch; keep that embedded copy in sync.
export const SPEED_SAMPLE = 20;
export const MIN_STREAM_MS = 500;
export const MIN_SHORT_STREAM_MS = 100;
export const MIN_STREAM_OUTPUT = 20;
export const BUFFERED_TAIL_MAX_MS = 1500;
export const BUFFERED_TAIL_MAX_RATIO = 0.06;
export const BUFFERED_TAIL_MIN_OUTPUT = 500;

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

function robustPeak(values) {
  values.sort((a, b) => a - b);
  if (values.length < 5) return round(values.at(-1));
  const q1 = quantile(values, 0.25);
  const q3 = quantile(values, 0.75);
  const upperFence = Math.max(q3 + 1.5 * (q3 - q1), q3 * 1.25);
  return round(values.findLast(value => value <= upperFence));
}

function peakTps(pool, sample, streaming, peakGroup) {
  const sustained = streaming ? pool.filter(item => item.streamMs >= 3000 && item.out >= 100) : [];
  if (!sustained.length) return sample.length ? Math.max(...sample.map(item => item.tps)) : null;
  const groups = new Map();
  for (const item of sustained) {
    const key = peakGroup?.(item.request);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item.out * 1000 / item.streamMs);
  }
  let peak = null;
  for (const values of groups.values()) peak = Math.max(peak ?? 0, robustPeak(values));
  return peak;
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
  const sustained = calls.filter(item => item.sustainedStream);
  const streamed = sustained.length ? sustained : calls.filter(item => item.shortStream);
  const streaming = streamed.length > 0;
  const pool = streaming ? streamed : calls.filter(item => item.effectiveMs != null);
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
  }
  const last = calls.at(-1);
  const lastInStream = sustained.length ? last?.sustainedStream : last?.shortStream;
  const lastTimedMs = streaming ? (lastInStream ? last.streamMs : null) : last?.effectiveMs;
  const ttfts = calls.filter(item => item.ttftMs != null);
  const genuine = ttfts.filter(item => !item.bufferedTail);
  return {
    mode, tps, sample, sampleCount: sample.length, peakTps: peakTps(pool, sample, streaming, peakGroup),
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
