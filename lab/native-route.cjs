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
const { modelFailureMessage } = require('./model-provider-error.cjs');
const { requestServiceTier } = require('./subscription-speed.cjs');
const { LIMIT_EXCEEDED_CODES } = require('./chatgpt-quota.cjs');
const { cacheSample } = require('./provider-usage.cjs');
const { isAutoReviewRequest } = require('./auto-review.cjs');
const { extractConversationId, declaredToolNames } = require('./external-activity.cjs');

function errorBody(status, message) {
  return JSON.stringify({ error: { code: status, message, status: 'FAILED_PRECONDITION' } });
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

function addReportedUsage(result, usage) {
  if (!usage) return;
  result.usageReports++;
  const totals = result.usage ??= {};
  for (const [field, value] of Object.entries(usage)) {
    if (Number.isFinite(value)) totals[field] = (totals[field] ?? 0) + value;
  }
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
  for (;;) {
    options.signal.throwIfAborted();
    const reply = screenReply(offered);
    let usage, cacheWriteTokens;
    result.generations++;
    try {
      const outcome = await generate({
        ...options, request,
        onPost: () => { result.postAttempts++; },
        onTransportFailure: ({ stage, elapsedMs, code, syscall, httpStatus, retry }) => {
          (result.transportFailures ??= []).push({
            attempt: result.postAttempts || undefined, stage, elapsedMs, code, syscall, httpStatus, retry,
          });
        },
        onUsage: (report, written) => {
          usage = report;
          cacheWriteTokens = written;
        },
        onChunk: async chunk => {
          const screened = reply.screen(chunk);
          if (screened) await forward(screened);
        },
      });
      if (outcome?.serviceTier) result.serviceTier = outcome.serviceTier;
    } finally {
      // Stream usage is cumulative within a generation; count its last report once.
      addReportedUsage(result, usage);
      if (Number.isFinite(cacheWriteTokens)) {
        result.cacheWriteTokens = (result.cacheWriteTokens ?? 0) + cacheWriteTokens;
      }
    }
    if (!reply.rejected.length) return;
    result.unofferedCalls = (result.unofferedCalls || 0) + reply.rejected.length;
    if (result.generations >= maxGenerations) throw new Error('模型多次调用本轮未提供的工具，已停止自动续写。');
    request = reply.continued(request);
  }
}

// Sends a stable tool list and system prompt, stating changes after the history. The official
// OpenAI Responses API limits the callable tools with `allowed_tools`; other providers are
// told which tools are unavailable, and `offered` lets the route screen calls to them.
// The subscription uses the local tool check during plan-mode workflows.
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
    keepToolsWhenEmpty: serverLimitsTools,
    normalizeToolJson: subscription,
    isolateTools: subscription,
  });
  if (stable.request === request && !stable.allowedTools && !stable.systemUpdate && !stable.historyUpdates?.length) {
    return plain;
  }
  return {
    request: stable.request,
    cache: {
      key, session,
      allowedTools: serverLimitsTools ? stable.allowedTools : undefined,
      systemUpdate: stable.systemUpdate,
      historyUpdates: stable.historyUpdates,
      preserveTools: Boolean(stable.preserveTools),
    },
    offered: stable.offered,
  };
}

function createNativeRoute({
  listConnections, getConnection, generate, slotTable, signatures, stability, onCatalogueSkipped, activity, onSiwcGeneration,
  autoReview,
}) {
  function matches(model, envelope) {
    // The host keeps its catalogue until restart. Removed Lab IDs still belong to this route.
    return (typeof model === 'string' && model.startsWith(MODEL_PREFIX)) ||
      Boolean(autoReview && isAutoReviewRequest(envelope?.request) && autoReview.isActive());
  }

  // Resolves with the provider's token usage and the shape of the cacheable prefix, for diagnosis.
  async function handle(envelope, response, { geminiRest = false, cacheSessionId } = {}) {
    const controller = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) controller.abort();
    });
    const original = structuredClone(envelope.request || {});
    const sessionId = geminiRest ? cacheSessionId : original.sessionId;
    let isReview = Boolean(autoReview && isAutoReviewRequest(original) && autoReview.isActive());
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
    let variant, connection, reviewTarget;
    try {
      if (isReview) {
        reviewTarget = await autoReview.resolve(controller.signal);
        if (reviewTarget) ({ variant, connection } = reviewTarget);
        else {
          if (!envelope.model?.startsWith(MODEL_PREFIX)) throw new Error('审查配置已切回原版默认，请重试。');
          isReview = false;
        }
      }
      if (!reviewTarget) {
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
    let signatureContext, prepared;
    try {
      signatureContext = await signatures.track({
        connectionId: isReview ? `auto-review:${reviewTarget.targetKey}` : connection.id,
        sessionId: original.sessionId, cliReferences: geminiRest,
      }, original.contents);
      if (isReview) {
        const key = `agy-lab-review-${digest(reviewTarget.targetKey, connection.model, sessionId || '')}`;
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
    const { request, cache, offered } = prepared;
    const result = {
      ...(isReview ? { autoReview: true, originalModel: envelope.model } : {}),
      // A hashed session marker shows whether Orchestrator sub-calls share one conversation key.
      session: sessionId ? digest(sessionId).slice(0, 8) : null,
      providerModel: connection.model,
      reasoningEffort: variant.effort,
      requestType: envelope.requestType,
      // User messages that carry text, which maps each call to the user turn it serves.
      userTurns: (request.contents || []).filter(content => content.role === 'user' &&
        (content.parts || []).some(part => typeof part.text === 'string')).length,
      shape: prefixShape(request),
      systemUpdate: Boolean(cache.systemUpdate || cache.historyUpdates?.at(-1)?.after === (request.contents?.length ?? 0)),
      requestedServiceTier: requestServiceTier(connection, variant.serviceTier),
      generations: 0, postAttempts: 0, usageReports: 0,
      cacheUsage: { promptTokens: 0, cachedTokens: 0 },
    };
    async function forward(chunk) {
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
      const payload = geminiRest ? chunk : { response: chunk };
      if (!response.write(`data: ${JSON.stringify(payload)}\r\n\r\n`)) {
        await once(response, 'drain', { signal: controller.signal });
      }
    }
    const startedAt = performance.now();
    const conversationId = activity && extractConversationId(envelope);
    const liveActivity = conversationId && activity.begin({ conversationId, allowedToolNames: declaredToolNames(original) });
    let responseHeaders;
    let limitHit = false;
    try {
      await generateWithOfferedTools(generate, {
        connection, request, reasoningEffort: variant.effort, serviceTier: variant.serviceTier,
        signal: controller.signal, cache, onPhase: liveActivity?.update,
        onResponseHeaders: headers => { responseHeaders = headers; },
      }, offered, forward, result);
      response.end();
    } catch (error) {
      if (LIMIT_EXCEEDED_CODES.has(error?.code)) limitHit = true;
      if (controller.signal.aborted) {
        result.cancelled = true;
        return result;
      }
      result.failed = true;
      const message = `${isReview ? 'Auto 审查模型' : '外部模型'} ${provider} 调用失败：${modelFailureMessage(error, connection.apiKey)}`;
      // A non-retryable status keeps the language server from repeating a billed request.
      if (!response.headersSent) writeError(response, 400, message);
      else {
        // Gemini REST reads an SSE data error; resetting the socket makes the CLI resend the POST.
        // Cloud Code reads its JSON error block outside the SSE data field.
        const prefix = geminiRest ? 'data: ' : '';
        response.end(prefix + errorBody(400, message) + '\r\n\r\n');
      }
    } finally {
      liveActivity?.end();
      if (connection.authType === 'siwc' && onSiwcGeneration && (result.postAttempts > 0 || result.generations > 0 || limitHit)) {
        try {
          await onSiwcGeneration({
            accountId: connection.siwcAccountId || reviewTarget?.config?.accountId,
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
    return result.catalogue;
  }

  function canSkipParse(body) {
    // Auto-review verdict requests must be parsed so they can be rerouted to the review model.
    return !(autoReview?.isActive() && body.includes('submit_verdict'));
  }

  return { matches, handle, rewriteCatalogue, modelPrefix: MODEL_PREFIX, canSkipParse };
}

module.exports = { createNativeRoute };
