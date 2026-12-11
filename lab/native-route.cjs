'use strict';

// Serves language-server generation requests for external models. The request is rebuilt
// from the inner Gemini-format body only: the Cloud Code wrapper (project, labels, user agent)
// and every incoming header are dropped, and the provider is called with its own credential.
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { MODEL_PREFIX, injectCatalogue, resolveVariant } = require('./native-models.cjs');
const { prefixShape, digest } = require('./prefix-shape.cjs');
const { usesResponses, isOfficialOpenAI } = require('./reasoning.cjs');
const { screenReply } = require('./unoffered-tools.cjs');
const { hasStrippedToolIds } = require('./responses.cjs');
const { modelFailureMessage } = require('./model-provider-error.cjs');
const { requestServiceTier } = require('./subscription-speed.cjs');
const { LIMIT_EXCEEDED_CODES } = require('./chatgpt-quota.cjs');
const { cacheSample, classifyUsageCounts } = require('./provider-usage.cjs');
const { isAutoReviewRequest } = require('./auto-review.cjs');
const { extractConversationId, declaredToolNames } = require('./external-activity.cjs');
const { isCompactRequest, isCountableConversationRequest } = require('./compact-config.cjs');
const { conversationKeyOf } = require('./compact-tracker.cjs');

const MAX_HOST_STREAM_RETRIES = 2;
const HOST_RETRY_WINDOW_MS = 120_000;
const MAX_TRACKED_RETRY_KEYS = 256;
const MAX_ATTEMPT_DIAGNOSTICS = 16;
const TOOL_ID_SESSION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function errorBody(status, message, grpcStatus = 'FAILED_PRECONDITION') {
  return JSON.stringify({ error: { code: status, message, status: grpcStatus } });
}

function writeError(response, status, message) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(errorBody(status, message));
}

// Scope routing keys to a conversation where possible, rather than concentrating every
// concurrent conversation on the same provider cache route. Never send raw session IDs.
function cacheKeyFor(connection, sessionId) {
  return sessionId ? `agy-lab-${digest(connection.id, connection.model, sessionId)}`
    : `agy-lab-${digest(connection.id, connection.model)}`;
}

function addReportedUsage(result, usage, attemptUsageStatus) {
  if (!usage) return;
  result.usageReports++;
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

async function generateWithOfferedTools(generate, options, offered, forward, result) {
  // Each correction replays the conversation and can consume subscription quota.
  const maxGenerations = options.connection.authType === 'siwc' ? 2 : 3;
  let request = options.request;
  let forwarded = false;
  let sawInvalidUsage = false;
  for (;;) {
    options.signal.throwIfAborted();
    let reply = screenReply(offered);
    let usage, cacheWriteTokens, attemptUsageStatus, currentAttempt;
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
      usage = undefined;
      cacheWriteTokens = undefined;
      attemptUsageStatus = undefined;
      currentAttempt = undefined;
    };
    result.generations++;
    try {
      const outcome = await generate({
        ...options, request,
        canRetryStream: () => !forwarded,
        // Counts every initiated POST attempt (including pre-send connect failures; see attempts[].failedBeforeSending).
        onPost: wire => {
          flushAttemptUsage();
          result.postAttempts++;
          if (wire) {
            result.wire = wire;
            const entry = {
              attempt: result.postAttempts,
              bodyIdentityHash: wire.bodyIdentityHash,
              cacheKeySent: wire.cacheKeySent,
              sessionHeaderSent: wire.sessionHeaderSent,
              usageStatus: 'no_usage',
            };
            currentAttempt = entry;
            if ((result.attempts?.length ?? 0) < MAX_ATTEMPT_DIAGNOSTICS) {
              (result.attempts ??= []).push(entry);
            } else {
              result.attemptsTruncated = true;
            }
          }
          // A failed attempt may have held an unoffered tool call without forwarding it.
          if (reply.rejected.length || reply.dropped) reply = screenReply(offered);
        },
        onTransportFailure: ({ stage, elapsedMs, code, syscall, httpStatus, retry }) => {
          (result.transportFailures ??= []).push({
            attempt: result.postAttempts || undefined, stage, elapsedMs, code, syscall, httpStatus, retry,
          });
          if (currentAttempt) {
            currentAttempt.transportStage = stage;
            if (stage === 'connect') currentAttempt.failedBeforeSending = true;
            if (httpStatus !== undefined) currentAttempt.httpStatus = httpStatus;
          }
        },
        onUsage: (report, written) => {
          usage = report;
          cacheWriteTokens = written;
        },
        onUsageDiagnostic: status => {
          attemptUsageStatus = status;
          if (status === 'invalid_or_inconsistent') sawInvalidUsage = true;
        },
        onChunk: async chunk => {
          const screened = reply.screen(chunk);
          if (!screened) return;
          forwarded = true;
          await forward(screened);
        },
      });
      if (outcome?.serviceTier) result.serviceTier = outcome.serviceTier;
    } finally {
      // Stream usage is cumulative within a POST; count its last report once.
      flushAttemptUsage();
    }
    const unoffered = reply.rejected.length + reply.dropped;
    if (unoffered) result.unofferedCalls = (result.unofferedCalls || 0) + unoffered;
    if (!reply.rejected.length) return;
    if (result.generations >= maxGenerations) throw new Error('模型多次调用本轮未提供的工具，已停止自动续写。');
    request = reply.continued(request);
  }
}

// Sends a stable tool list and system prompt, stating changes after the history. The official
// OpenAI Responses API limits the callable tools with `allowed_tools`; other providers are
// told which tools are unavailable, and `offered` lets the route screen calls to them.
// The subscription isolates tool definitions per session and uses local tool checks.
async function cacheFor(connection, request, effort, stability, stabilityId, sessionId) {
  const key = cacheKeyFor(connection, sessionId);
  const session = sessionId ? `agy-lab-${digest(connection.id, connection.model, sessionId)}` : undefined;
  const plain = { request, cache: { key, session } };
  if (!stability) return plain;
  const subscription = connection.authType === 'siwc';
  const serverLimitsTools = !subscription && isOfficialOpenAI(connection) && usesResponses(connection, request, effort);
  // Even tool-less turns stabilize instructions without inventing callable tools.
  const stable = await stability.apply(stabilityId, request, {
    sessionId,
    describeUnavailable: !serverLimitsTools,
    sessionOnly: subscription,
    keepToolsWhenEmpty: serverLimitsTools,
    normalizeToolJson: true,
    isolateTools: subscription,
  });
  if (stable.request === request && !stable.allowedTools && !stable.historyUpdates?.length) {
    return plain;
  }
  return {
    request: stable.request,
    cache: {
      key, session,
      allowedTools: serverLimitsTools ? stable.allowedTools : undefined,
      historyUpdates: stable.historyUpdates,
      preserveTools: Boolean(stable.preserveTools),
    },
    offered: stable.offered,
  };
}

function createNativeRoute({
  listConnections, getConnection, generate, slotTable, signatures, stability, onCatalogueSkipped, activity, onSiwcGeneration,
  autoReview, compact, compactTracker,
}) {
  const hostStreamRetries = new Map();
  const strippedToolIdSessions = new Map();
  function tracksStrippedToolIds(scope, request) {
    const now = performance.now();
    for (const [key, expiresAt] of strippedToolIdSessions) if (expiresAt <= now) strippedToolIdSessions.delete(key);
    if (!scope || (!hasStrippedToolIds(request) && !strippedToolIdSessions.has(scope))) return false;
    strippedToolIdSessions.delete(scope);
    strippedToolIdSessions.set(scope, now + TOOL_ID_SESSION_WINDOW_MS);
    if (strippedToolIdSessions.size > MAX_TRACKED_RETRY_KEYS) strippedToolIdSessions.delete(strippedToolIdSessions.keys().next().value);
    return true;
  }

  function allowHostStreamRetry(fingerprint) {
    const now = performance.now();
    for (const [key, record] of hostStreamRetries) {
      if (record.expiresAt <= now) hostStreamRetries.delete(key);
    }
    const record = hostStreamRetries.get(fingerprint);
    if (record) {
      if (record.count >= MAX_HOST_STREAM_RETRIES) return false;
      record.count++;
      return true;
    }
    if (hostStreamRetries.size >= MAX_TRACKED_RETRY_KEYS) return false;
    hostStreamRetries.set(fingerprint, { count: 1, expiresAt: now + HOST_RETRY_WINDOW_MS });
    return true;
  }

  function matches(model, envelope) {
    // The host keeps its catalogue until restart. Removed Lab IDs still belong to this route.
    return (typeof model === 'string' && model.startsWith(MODEL_PREFIX)) ||
      Boolean(autoReview && isAutoReviewRequest(envelope?.request) && autoReview.isActive()) ||
      Boolean(compact?.isModelOverrideActive() && isCompactRequest(envelope));
  }

  // Resolves with the provider's token usage and the shape of the cacheable prefix, for diagnosis.
  async function handle(envelope, response, { geminiRest = false, cacheSessionId, skipCompactOverride = false } = {}) {
    const controller = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) controller.abort();
    });
    const original = structuredClone(envelope.request || {});
    const sessionId = geminiRest ? cacheSessionId : original.sessionId;
    const convKey = conversationKeyOf(envelope, cacheSessionId);
    let isReview = Boolean(autoReview && isAutoReviewRequest(original) && autoReview.isActive());
    const isCompact = !isReview && isCompactRequest(envelope, { geminiRest });
    let compactOverride = false;
    let compactFallback = false;
    const reviewFailure = () => ({
      autoReview: true, originalModel: envelope.model,
      session: sessionId ? digest(sessionId).slice(0, 8) : null,
      requestType: envelope.requestType,
      userTurns: (original.contents || []).filter(content => content.role === 'user' &&
        (content.parts || []).some(part => typeof part.text === 'string')).length,
      shape: prefixShape(original), systemUpdate: false,
      generations: 0, postAttempts: 0, usageReports: 0,
      cacheUsage: { promptTokens: 0, cachedTokens: 0 }, failed: true,
    });
    const buildCompactFallbackResult = (extra = {}) => ({
      compact: true, originalModel: envelope.model,
      session: sessionId ? digest(sessionId).slice(0, 8) : null,
      requestType: envelope.requestType,
      userTurns: (original.contents || []).filter(content => content.role === 'user' &&
        (content.parts || []).some(part => typeof part.text === 'string')).length,
      shape: prefixShape(original), systemUpdate: false,
      generations: 0, postAttempts: 0, usageReports: 0,
      cacheUsage: { promptTokens: 0, cachedTokens: 0 }, ...extra,
    });
    let variant, connection, reviewTarget, compactTarget;
    try {
      if (isReview) {
        reviewTarget = await autoReview.resolve(controller.signal);
        if (reviewTarget) ({ variant, connection } = reviewTarget);
        else {
          if (!envelope.model?.startsWith(MODEL_PREFIX)) throw new Error('审查配置已切回原版默认，请重试。');
          isReview = false;
        }
      } else if (isCompact && !skipCompactOverride && compact?.isModelOverrideActive()) {
        try {
          compactTarget = await compact.resolve(controller.signal);
          if (compactTarget) {
            ({ variant, connection } = compactTarget);
            compactOverride = true;
          } else if (!envelope.model?.startsWith(MODEL_PREFIX)) {
            return { fallbackToUpstream: true };
          }
        } catch (error) {
          if (controller.signal.aborted) return buildCompactFallbackResult({ cancelled: true });
          compactFallback = true;
          console.warn(`[agy-lab] 自定义 Compact 模型不可用，稍后回退到原模型：${modelFailureMessage(error)}`);
          if (!envelope.model?.startsWith(MODEL_PREFIX)) {
            return buildCompactFallbackResult({ compactFallback: true, fallbackToUpstream: true, failed: true });
          }
        }
      }
      if (!isReview && !compactOverride) {
        variant = resolveVariant(envelope.model, listConnections());
        if (!variant) throw new Error('该模型选项已不可用，请重新选择模型。');
        connection = await getConnection(variant.connectionId, controller.signal);
      }
    } catch (error) {
      const reason = modelFailureMessage(error);
      if (isReview) {
        writeError(response, 400, `Auto 审查模型不可用：${reason}`);
        return reviewFailure();
      }
      writeError(response, 400, variant ? `外部模型 ${variant.label} 无法连接：${reason}` : reason);
      return;
    }
    const provider = `${connection.model}（${connection.authType === 'siwc' ? 'ChatGPT 订阅' : new URL(connection.baseUrl).host}）`;
    // CLI and desktop expose different tool sets even when they use the same connection.
    const stabilityId = geminiRest ? `cli:${connection.id}` : connection.id;
    // Recovery hints are scoped separately from provider cache keys: auxiliary calls and
    // account/model switches must never share retry budgets or single-tool-call fallbacks.
    const purpose = isReview ? `auto-review:${reviewTarget.targetKey}`
      : isCompact ? `compact:${compactTarget?.targetKey || 'default'}` : envelope.requestType || 'agent';
    const recoveryScope = digest(stabilityId, connection.model, connection.baseUrl || '',
      connection.authType || '', connection.siwcAccountId || '', purpose, sessionId || '');
    const retryKey = digest(recoveryScope, variant.effort || '', variant.serviceTier || '', original);
    const retryFingerprint = () => retryKey;
    let signatureContext, prepared;
    try {
      signatureContext = await signatures.track({
        connectionId: isReview ? `auto-review:${reviewTarget.targetKey}`
          : compactOverride ? `compact:${compactTarget.targetKey}` : connection.id,
        sessionId: original.sessionId, cliReferences: geminiRest,
      }, original.contents);
      if (isReview) {
        // Auto-review turns share one static system prompt and tool set across conversations.
        const key = `agy-lab-review-${digest(reviewTarget.targetKey, connection.model)}`;
        const offeredNames = (original.tools || []).flatMap(group => group.functionDeclarations || []).map(tool => tool.name);
        prepared = {
          request: original, cache: { key, session: key },
          offered: offeredNames.length ? new Set(offeredNames) : undefined,
        };
      } else if (compactOverride) {
        const key = `agy-lab-compact-${digest(compactTarget.targetKey, connection.model, sessionId || '')}`;
        const offeredNames = (original.tools || []).flatMap(group => group.functionDeclarations || []).map(tool => tool.name);
        prepared = {
          request: original, cache: { key, session: sessionId ? key : undefined },
          offered: offeredNames.length ? new Set(offeredNames) : undefined,
        };
      } else prepared = await cacheFor(connection, original, variant.effort, stability, stabilityId, sessionId);
    } catch (error) {
      const reason = error instanceof SyntaxError ? '状态文件不是有效的 JSON' : modelFailureMessage(error, connection.apiKey);
      writeError(response, isReview ? 400 : 500, `无法读取本机模型状态：${reason}`);
      return isReview ? reviewFailure() : undefined;
    }
    const { request, offered } = prepared;
    const singleToolCall = tracksStrippedToolIds(sessionId ? recoveryScope : undefined, original);
    const cache = { ...prepared.cache, ...(singleToolCall ? { singleToolCall: true } : {}) };
    const result = {
      ...(isReview ? { autoReview: true, originalModel: envelope.model } : {}),
      ...(compactOverride ? { originalModel: envelope.model } : {}),
      ...(compactOverride || isCompact ? { compact: true } : {}),
      ...(compactFallback ? { compactFallback: true } : {}),
      // A hashed session marker shows whether Orchestrator sub-calls share one conversation key.
      session: sessionId ? digest(sessionId).slice(0, 8) : null,
      providerModel: connection.model,
      reasoningEffort: variant.effort,
      requestType: envelope.requestType,
      // User messages that carry text, which maps each call to the user turn it serves.
      userTurns: (request.contents || []).filter(content => content.role === 'user' &&
        (content.parts || []).some(part => typeof part.text === 'string')).length,
      shape: prefixShape(request),
      systemUpdate: Boolean(cache.historyUpdates?.at(-1)?.after === (request.contents?.length ?? 0)),
      requestedServiceTier: requestServiceTier(connection, variant.serviceTier),
      generations: 0, postAttempts: 0, usageReports: 0,
      cacheUsage: { promptTokens: 0, cachedTokens: 0 },
    };
    let forwardedChunks = 0;
    let terminalForwarded = false;
    async function forward(chunk) {
      forwardedChunks++;
      for (const candidate of chunk.candidates || []) {
        const parts = candidate.content?.parts || [];
        await signatureContext.conceal(parts);
        if (geminiRest) {
          for (const part of parts) {
            if (part.thoughtSignature) part.thoughtSignature = Buffer.from(part.thoughtSignature).toString('base64');
          }
        }
      }
      if (!response.headersSent) {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      }
      terminalForwarded ||= Boolean(chunk.candidates?.some(candidate => candidate.finishReason));
      const payload = geminiRest ? chunk : { response: chunk };
      if (!response.write(`data: ${JSON.stringify(payload)}\r\n\r\n`)) {
        await once(response, 'drain', { signal: controller.signal });
      }
    }
    const startedAt = performance.now();
    const conversationId = activity && extractConversationId(envelope);
    let liveActivity = conversationId && activity.begin({ conversationId, allowedToolNames: declaredToolNames(original) });
    let responseHeaders;
    let limitHit = false;
    try {
      await generateWithOfferedTools(generate, {
        connection, request, reasoningEffort: variant.effort, serviceTier: variant.serviceTier,
        signal: controller.signal, cache, onPhase: liveActivity?.update,
        onResponseHeaders: headers => { responseHeaders = headers; },
      }, offered, forward, result);
      const produced = forwardedChunks > 0 && !controller.signal.aborted;
      if (isCompact && produced) compactTracker?.recordCompactSuccess(convKey, envelope.model);
      else if (!isCompact && !isReview && produced && compact && compactTracker &&
          isCountableConversationRequest(envelope, { geminiRest })) {
        const settings = compact.autoCompactSettings();
        if (settings.enabled) {
          const outcome = compactTracker.recordModelSuccess(convKey, envelope.model, settings.threshold);
          if (outcome.trigger) {
            const triggerTokens = compactTracker.triggerTokensFor(envelope.model, variant.contextTokens);
            const trigger = { usageMetadata: { promptTokenCount: triggerTokens, totalTokenCount: triggerTokens } };
            if (!response.headersSent) response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
            const payload = geminiRest ? trigger : { response: trigger };
            if (!response.write(`data: ${JSON.stringify(payload)}\r\n\r\n`)) {
              await once(response, 'drain', { signal: controller.signal });
            }
            result.autoCompactTriggered = true;
          }
        }
      }
      response.end();
      if (hostStreamRetries.size) hostStreamRetries.delete(retryFingerprint());
    } catch (error) {
      if (LIMIT_EXCEEDED_CODES.has(error?.code)) limitHit = true;
      if (controller.signal.aborted) {
        result.cancelled = true;
        return result;
      }
      if (compactOverride && !response.headersSent && forwardedChunks === 0) {
        liveActivity?.end();
        liveActivity = null;
        console.warn(`[agy-lab] 自定义 Compact 模型调用失败，正在回退到原模型：${modelFailureMessage(error, connection.apiKey)}`);
        if (!envelope.model?.startsWith(MODEL_PREFIX)) {
          result.compact = true;
          result.compactFallback = true;
          result.fallbackToUpstream = true;
          result.failed = true;
          return result;
        }
        const fallback = await handle(envelope, response, { geminiRest, cacheSessionId, skipCompactOverride: true });
        if (fallback) {
          fallback.compact = true;
          fallback.compactFallback = true;
        }
        return fallback;
      }
      result.failed = true;
      const message = `${isReview ? 'Auto 审查模型' : '外部模型'} ${provider} 调用失败：${modelFailureMessage(error, connection.apiKey)}`;
      if (!response.headersSent) writeError(response, 400, message);
      else {
        // HTTP 200 is already committed. Send a bounded retry hint, never reset the socket.
        const retryable = !isReview && !terminalForwarded && error?.transientStreamFailure === true && allowHostStreamRetry(retryFingerprint());
        const status = retryable ? 503 : 400;
        const grpcStatus = retryable ? 'UNAVAILABLE' : 'FAILED_PRECONDITION';
        // Cloud Code reads its JSON error block outside the SSE data field.
        const prefix = geminiRest ? 'data: ' : '';
        response.end(prefix + errorBody(status, message, grpcStatus) + '\r\n\r\n');
      }
    } finally {
      liveActivity?.end();
      if (connection.authType === 'siwc' && onSiwcGeneration && (result.postAttempts > 0 || result.generations > 0 || limitHit)) {
        try {
          await onSiwcGeneration({
            accountId: connection.siwcAccountId || reviewTarget?.config?.accountId || compactTarget?.config?.accountId,
            email: connection.siwcAccountEmail,
            usage: result.usage,
            serviceTier: variant.serviceTier,
            headers: responseHeaders,
            limitHit,
          });
        } catch { /* Quota recording must never disrupt model traffic. */ }
      }
      if (result.transportFailures) result.durationMs = Math.round(performance.now() - startedAt);
    }
    return result;
  }

  function rewriteCatalogue(catalogue) {
    const result = injectCatalogue(catalogue, listConnections(), slotTable);
    onCatalogueSkipped?.(result.skipped);
    compactTracker?.recordCatalogue(result.catalogue);
    return result.catalogue;
  }

  function observeCatalogue(catalogue) {
    compactTracker?.recordCatalogue(catalogue);
  }

  function observeNativeGeneration(envelope) {
    const convKey = conversationKeyOf(envelope);
    const model = envelope?.model ?? envelope?.request?.model;
    if (!convKey || !model) return null;
    if (isCompactRequest(envelope)) {
      return { isCompact: true, willTrigger: false, onSuccess: () => compactTracker?.recordCompactSuccess(convKey, model) };
    }
    if (!compact || !compactTracker || !isCountableConversationRequest(envelope)) return null;
    const settings = compact.autoCompactSettings();
    if (!settings.enabled) return null;
    const willTrigger = compactTracker.willTriggerOnSuccess(convKey, model, settings.threshold);
    return {
      isCompact: false, willTrigger,
      onSuccess: () => {
        const outcome = compactTracker.recordModelSuccess(convKey, model, settings.threshold);
        return outcome.trigger ? { triggerTokens: compactTracker.triggerTokensFor(model) } : null;
      },
    };
  }

  function canSkipParse(body) {
    // Auto-review and Compact requests must be parsed for routing and round tracking.
    return !(autoReview?.isActive() && body.includes('submit_verdict')) &&
      !(compact?.isModelOverrideActive() && body.includes('checkpoint')) &&
      !compact?.autoCompactSettings().enabled;
  }

  return { matches, handle, rewriteCatalogue, observeCatalogue, observeNativeGeneration, modelPrefix: MODEL_PREFIX, canSkipParse };
}

module.exports = { createNativeRoute };
