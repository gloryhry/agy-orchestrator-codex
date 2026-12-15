'use strict';

// Providers can send cumulative snapshots containing different subsets of the fields.
// Keep the provider's total output for accounting; Gemini reports candidates and thoughts separately.
function classifyUsageCounts(counts, hadInvalid = false) {
  if (hadInvalid) return 'invalid_or_inconsistent';
  if (!counts || counts.promptTokenCount === undefined) return 'no_usage';
  if (counts.cachedContentTokenCount === undefined) return 'cache_not_reported';
  if (counts.cachedContentTokenCount > counts.promptTokenCount) return 'invalid_or_inconsistent';
  return counts.cachedContentTokenCount > 0 ? 'positive' : 'explicit_zero';
}

function usageTracker(onUsage, { onDiagnostic } = {}) {
  const latest = {};
  const peaks = {};
  let sawInvalid = false;
  return usage => {
    if (!usage) return;
    const fields = {
      promptTokenCount: usage.input_tokens ?? usage.prompt_tokens,
      outputTokenCount: usage.output_tokens ?? usage.completion_tokens,
      totalTokenCount: usage.total_tokens,
      cachedContentTokenCount: usage.input_tokens_details?.cached_tokens ??
        usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ??
        usage.cache_read_input_tokens ?? usage.cached_tokens,
      thoughtsTokenCount: usage.output_tokens_details?.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens,
      cacheWriteTokens: usage.input_tokens_details?.cache_write_tokens ?? usage.input_tokens_details?.cache_creation_tokens ??
        usage.prompt_tokens_details?.cache_write_tokens ?? usage.cache_creation_input_tokens,
    };
    let reported = false;
    let advanced = false;
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || value === null) continue;
      if (!Number.isSafeInteger(value) || value < 0) {
        sawInvalid = true;
        continue;
      }
      // Keep corrections for accounting. Replaying an earlier count cannot extend the wait.
      if (value > (peaks[key] ?? 0)) {
        peaks[key] = value;
        advanced = true;
      }
      latest[key] = value;
      reported = true;
    }
    if (!reported) {
      onDiagnostic?.(classifyUsageCounts(latest, sawInvalid));
      return;
    }
    const { cacheWriteTokens, ...counts } = latest;
    onDiagnostic?.(classifyUsageCounts(counts, sawInvalid));
    onUsage?.(counts, cacheWriteTokens);
    const { outputTokenCount, ...gemini } = counts;
    if (outputTokenCount !== undefined) {
      gemini.candidatesTokenCount = Math.max(0, outputTokenCount - (gemini.thoughtsTokenCount ?? 0));
    }
    return { metadata: gemini, cacheWriteTokens, counts, advanced };
  };
}

function validCacheSample(sample) {
  if (!sample || typeof sample !== 'object') return;
  const { promptTokens, cachedTokens } = sample;
  if (!Number.isSafeInteger(promptTokens) || promptTokens < 0) return;
  if (!Number.isSafeInteger(cachedTokens) || cachedTokens < 0) return;
  if (cachedTokens > promptTokens) return;
  return { promptTokens, cachedTokens };
}

function cacheSample(usage) {
  if (usage?.promptTokenCount === undefined || usage.cachedContentTokenCount === undefined) return;
  return validCacheSample({
    promptTokens: usage.promptTokenCount,
    cachedTokens: usage.cachedContentTokenCount,
  });
}

module.exports = { usageTracker, cacheSample, validCacheSample, classifyUsageCounts };
