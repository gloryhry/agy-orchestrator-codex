'use strict';

const { cacheSample, classifyUsageCounts } = require('./provider-usage.cjs');

const MAX_ATTEMPT_DIAGNOSTICS = 16;

function addReportedUsage(result, usage, attemptUsageStatus) {
  if (!usage) return;
  result.usageReports++;
  if (result.subscription) {
    (result.attemptUsage ??= []).push({
      attempt: result.postAttempts, generation: result.generations,
      promptTokens: usage.promptTokenCount, cachedTokens: usage.cachedContentTokenCount,
      outputTokens: usage.outputTokenCount, reasoningTokens: usage.thoughtsTokenCount,
    });
  }
  const totals = result.usage ??= {};
  for (const [field, value] of Object.entries(usage)) {
    if (Number.isFinite(value)) totals[field] = (totals[field] ?? 0) + value;
  }
  if (attemptUsageStatus === 'invalid_or_inconsistent') return;
  const sample = cacheSample(usage);
  if (sample) {
    result.cacheUsage.promptTokens += sample.promptTokens;
    result.cacheUsage.cachedTokens += sample.cachedTokens;
  }
}

async function generateWithOfferedTools(generate, options, createReply, stream, result, history, canStartRetry = () => true) {
  // Each correction replays the conversation and can consume subscription quota.
  const maxGenerations = options.connection.authType === 'siwc' ? 2 : 3;
  let request = history?.request ?? options.request;
  let pendingCorrection = false;
  let sawInvalidUsage = false;
  for (;;) {
    // Screened-out calls can hold the reply without sending anything to the host.
    // Don't start a billable correction behind a blocked heartbeat or past the deadline.
    if (stream.draining) await stream.draining;
    options.signal.throwIfAborted();
    if (!canStartRetry()) throw new Error('本次自动纠正已超过等待时限，已停止自动续写，可手动重试。');
    if (pendingCorrection) {
      result.toolCorrectionAttempts = (result.toolCorrectionAttempts || 0) + 1;
      pendingCorrection = false;
    }
    let reply = createReply();
    let usage, cacheWriteTokens, status, attemptUsageStatus, currentAttempt;
    let headerResetRetries = 0;
    let retryAnnounced = false;
    const flushAttemptUsage = () => {
      addReportedUsage(result, usage, attemptUsageStatus);
      if (Number.isFinite(cacheWriteTokens)) {
        result.cacheWriteTokens = (result.cacheWriteTokens ?? 0) + cacheWriteTokens;
      }
      if (currentAttempt) {
        currentAttempt.usageStatus = attemptUsageStatus ?? classifyUsageCounts(usage);
        if (usage?.promptTokenCount !== undefined) currentAttempt.promptTokens = usage.promptTokenCount;
        if (usage?.cachedContentTokenCount !== undefined) currentAttempt.cachedTokens = usage.cachedContentTokenCount;
      }
      if (attemptUsageStatus === 'invalid_or_inconsistent') sawInvalidUsage = true;
      result.usageStatus = sawInvalidUsage ? 'invalid_or_inconsistent' : classifyUsageCounts(result.usage);
      attemptUsageStatus = undefined;
      currentAttempt = undefined;
      usage = undefined;
      cacheWriteTokens = undefined;
    };
    result.generations++;
    try {
      const outcome = await generate({
        ...options, request,
        canRetryStream: () => !reply.blocked && !reply.rejected.length && stream.canRetryStream() && canStartRetry(),
        onPost: descriptor => {
          status = undefined;
          flushAttemptUsage();
          result.postAttempts++;
          if (descriptor) {
            result.wire = descriptor;
            currentAttempt = { attempt: result.postAttempts, bodyIdentityHash: descriptor.bodyIdentityHash,
              cacheKeySent: descriptor.cacheKeySent, sessionHeaderSent: descriptor.sessionHeaderSent, usageStatus: 'no_usage' };
            if ((result.attempts?.length ?? 0) < MAX_ATTEMPT_DIAGNOSTICS) (result.attempts ??= []).push(currentAttempt);
            else result.attemptsTruncated = true;
          }
          options.wire.post();
          // A failed attempt may have held an unoffered tool call without forwarding it.
          if (reply.rejected.length || reply.dropped) reply = createReply();
        },
        onResponseHeaders: headers => {
          if (retryAnnounced) {
            retryAnnounced = false;
            options.onPhase?.({ phase: 'waiting-model' });
          }
          options.onResponseHeaders?.(headers);
        },
        onTransportFailure: ({ stage, elapsedMs, code, syscall, httpStatus, retry }) => {
          if (stage === 'http_response') status = httpStatus;
          (result.transportFailures ??= []).push({
            attempt: result.postAttempts || undefined, stage, elapsedMs, code, syscall, httpStatus, retry,
          });
          if (currentAttempt) {
            currentAttempt.transportStage = stage;
            if (stage === 'connect') currentAttempt.failedBeforeSending = true;
            if (httpStatus !== undefined) currentAttempt.httpStatus = httpStatus;
          }
          if (options.connection?.authType === 'siwc'  && stage === 'awaiting_headers'
              && code === 'ECONNRESET' && (retry === 'before_response' || retry === 'read_reset')) {
            headerResetRetries++;
            retryAnnounced = true;
            options.onPhase?.({ phase: 'retrying', retryCount: headerResetRetries });
          }
        },
        onUsage: (report, written) => {
          usage = report;
          cacheWriteTokens = written;
          options.wire.usage?.(report);
        },
        onUsageDiagnostic: status => {
          attemptUsageStatus = status;
          if (status === 'invalid_or_inconsistent') sawInvalidUsage = true;
        },
        onChunk: async chunk => {
          options.wire.chunk(chunk);
          const screened = reply.screen(chunk);
          if (!screened) return;
          await stream.forward(screened);
          history?.remember(screened);
        },
      });
      if (outcome?.serviceTier) result.serviceTier = outcome.serviceTier;
      if (outcome?.singleToolCall) result.sessionSingleTool = true;
      if (outcome?.recoveredTerminal) result.recoveredTerminal = true;
      if (outcome?.recoveredToolCalls) {
        result.recoveredToolCalls = (result.recoveredToolCalls ?? 0) + outcome.recoveredToolCalls;
      }
    } catch (error) {
      const recovery = history?.recover(request, error, status ?? error?.httpStatus);
      if (!recovery || !stream.canRetryStream() || stream.headersSent || options.signal.aborted) throw error;
      request = recovery;
      continue;
    } finally {
      // Stream usage is cumulative within a POST; count its last report once.
      flushAttemptUsage();
      options.wire.finish?.();
      const unoffered = reply.unofferedRejected + reply.dropped;
      if (unoffered) result.unofferedCalls = (result.unofferedCalls || 0) + unoffered;
      if (reply.validationFailures) {
        result.toolValidationFailures = (result.toolValidationFailures || 0) + reply.validationFailures;
      }
    }
    if (reply.blocked) throw new Error('模型只返回了本轮未提供的工具，已停止执行。');
    if (!reply.rejected.length) return;
    if (result.generations >= maxGenerations) {
      if (reply.validationFailures && !reply.unofferedRejected && !reply.dropped) {
        throw new Error('模型多次返回参数无效的工具，已停止自动纠正。');
      }
      if (reply.validationFailures) throw new Error('模型多次返回未提供或参数无效的工具，已停止自动续写。');
      throw new Error('模型多次调用本轮未提供的工具，已停止自动续写。');
    }
    request = reply.continued(request);
    pendingCorrection = true;
  }
}

module.exports = { generateWithOfferedTools };
