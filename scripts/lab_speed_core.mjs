// Shared with the standalone Context & Speed patch; keep that embedded copy in sync.
export const SPEED_SAMPLE = 20;
export const MIN_STREAM_MS = 500;
export const MIN_SHORT_STREAM_MS = 100;
export const MIN_STREAM_OUTPUT = 20;
export const BUFFERED_TAIL_MAX_MS = 1500;
export const BUFFERED_TAIL_MAX_RATIO = 0.06;
export const BUFFERED_TAIL_MIN_OUTPUT = 500;
export const BUFFERED_TAIL_MIN_TPS = 800;
const RECENT_REQUEST_WINDOW = 40;
const SUSTAINED_MIN_OUTPUT = 100;
const MIN_OUTLIER_SAMPLES = 5;
const TAIL_BURST_RATIO = 0.5;
const TAIL_BURST_MULT = 3;
const TAIL_MAD_FACTOR = 4.5;
const STREAM_MULT = 4;
const STREAM_MAD_FACTOR = 6;
const SPEEDUP_RUN = 3;
const SPEEDUP_MAX_RATIO = 1.25;

const positive = value => Number.isFinite(value) && value > 0 ? value : null;
const round = value => Number(value.toFixed(1));

export function isBufferedTailFlush(output, streamMs, durationMs) {
  const out = positive(Number(output));
  if (out == null || !(durationMs > 0 && streamMs > 0)) return false;
  if (!(streamMs < BUFFERED_TAIL_MAX_MS && streamMs / durationMs < BUFFERED_TAIL_MAX_RATIO)) return false;
  // Smaller outputs need a correspondingly higher burst rate before they can be called a buffered flush.
  const minTps = BUFFERED_TAIL_MIN_TPS * Math.max(1, Math.sqrt(BUFFERED_TAIL_MIN_OUTPUT / out));
  return out * 1000 / streamMs >= minTps;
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

export function isQualifiedStream(output, streamMs, durationMs) {
  return output >= MIN_STREAM_OUTPUT && streamMs != null
    && streamMs >= MIN_SHORT_STREAM_MS && !isBufferedTailFlush(output, streamMs, durationMs);
}

export function classifySpeedSample(request, index = 0) {
  const out = positive(Number(request?.outputTokens));
  if (out == null || isAuxRequest(request)) return null;
  const streamMs = positive(Number(request?.streamingMs));
  const ttftMs = positive(Number(request?.ttftMs));
  const durationMs = positive(Number(request?.durationMs));
  const effectiveMs = effectiveDuration(streamMs, ttftMs, durationMs);
  const bufferedTail = isBufferedTailFlush(out, streamMs, effectiveMs);
  const stream = isQualifiedStream(out, streamMs, effectiveMs);
  return {
    request, source: request.source, idx: index + 1, out, streamMs, ttftMs, durationMs, effectiveMs, bufferedTail,
    sustainedStream: stream && streamMs >= MIN_STREAM_MS,
    shortStream: stream,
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

function isTrustedSpeedup(m) {
  return m.tps > 0 && m.streamMs >= MIN_STREAM_MS && m.out >= SUSTAINED_MIN_OUTPUT && !m.buffered
    && !(m.effectiveMs > 0 && m.streamMs / m.effectiveMs < BUFFERED_TAIL_MAX_RATIO);
}

function recoverConsecutiveSpeedups(measured, globalFences, checkBurst, kept) {
  for (let index = 0; index <= measured.length - SPEEDUP_RUN; index++) {
    const run = measured.slice(index, index + SPEEDUP_RUN);
    if (!run.every(m => isTrustedSpeedup(m) && !passesFences(m, globalFences, checkBurst))) continue;
    const rates = run.map(m => m.tps);
    if (Math.max(...rates) > Math.min(...rates) * SPEEDUP_MAX_RATIO) continue;
    for (const m of run) kept.add(m.item);
  }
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
    const streamMs = streamMsOf(item);
    const out = outOf(item);
    const effectiveMs = effectiveMsOf(item);
    groups.get(key).push({
      item, tps: tpsOf(item), streamMs, out, effectiveMs,
      buffered: Boolean(item.bufferedTail) || isBufferedTailFlush(out, streamMs, effectiveMs),
    });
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
    if (checkBurst) recoverConsecutiveSpeedups(measured, globalFences, checkBurst, kept);
  }
  return items.filter(item => kept.has(item));
}

export function splitSpeedBuckets(calls = [], { groupBy, recentWindow = SPEED_SAMPLE } = {}) {
  const stream = [];
  const whole = [];
  for (const item of calls) {
    if (item.shortStream) stream.push(item);
    else if (item.effectiveMs != null) whole.push(item);
  }
  return { stream: filterSpeedOutliers(stream, { groupBy, recentWindow }), whole };
}

export function summarizeSpeedPool(items = [], streaming = true) {
  const values = [];
  let output = 0;
  let duration = 0;
  for (const item of items) {
    const used = streaming ? item.streamMs : item.effectiveMs;
    if (!(item.out > 0 && used > 0)) continue;
    values.push(item.out * 1000 / used);
    output += item.out;
    duration += used;
  }
  if (!values.length) return { tps: null, peakTps: null, output: 0, duration: 0, count: 0 };
  return {
    tps: round(streaming ? mean(values) : median(values)),
    peakTps: round(Math.max(...values)),
    output, duration, count: values.length,
  };
}

function historyPoint({ request, idx, tps, out, ttftMs, usedDurationMs }, mode) {
  return {
    idx, tps, outputTokens: out, thinkingTokens: request.thinkingTokens ?? null, ttftMs,
    durationMs: usedDurationMs, mode, model: request.model || '',
    timestampMs: request.timestampMs ?? null, retries: request.retries || 0,
  };
}

export function analyzePureStreamSpeed(items = [], { peakGroup } = {}) {
  const ordinary = [];
  items.forEach((request, index) => {
    if (!isAuxRequest(request)) ordinary.push({ request, index });
  });
  const freshStart = ordinary.length > RECENT_REQUEST_WINDOW
    ? ordinary[ordinary.length - RECENT_REQUEST_WINDOW].index + 1
    : 1;
  const calls = ordinary.map(({ request, index }) => classifySpeedSample(request, index)).filter(Boolean);
  const freshCalls = calls.filter(item => item.idx >= freshStart);
  const streamed = calls.filter(item => item.shortStream);
  const groupBy = item => peakGroup?.(item.request);
  const cleanStreams = filterSpeedOutliers(streamed, { groupBy, recentWindow: SPEED_SAMPLE });
  const freshStreams = cleanStreams.filter(item => item.idx >= freshStart);
  const streaming = freshStreams.length > 0;
  const pool = streaming
    ? freshStreams.slice(-SPEED_SAMPLE)
    : freshCalls.filter(item => item.effectiveMs != null).slice(-SPEED_SAMPLE);
  const summary = summarizeSpeedPool(pool, streaming);
  const mode = streaming ? 'streaming' : (pool.length ? 'effective' : 'unavailable');
  const peak = streaming
    ? summarizeSpeedPool(cleanStreams, true).peakTps
    : (pool.length ? summary.peakTps : null);
  const sample = pool.map(item => {
    const usedDurationMs = streaming ? item.streamMs : item.effectiveMs;
    return { ...item, usedDurationMs, tps: round(item.out * 1000 / usedDurationMs) };
  });
  const last = freshCalls.at(-1);
  const lastInPool = streaming ? freshStreams.includes(last) : last?.effectiveMs != null;
  const lastTimedMs = lastInPool ? (streaming ? last.streamMs : last.effectiveMs) : null;
  const ttfts = calls.filter(item => item.ttftMs != null);
  const genuine = ttfts.filter(item => !item.bufferedTail);
  return {
    mode, tps: summary.tps, sample, sampleCount: sample.length, peakTps: peak,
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
