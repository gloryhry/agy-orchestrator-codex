'use strict';

// Serves language-server generation requests for external models. The request is rebuilt
// from the inner Gemini-format body only: the Cloud Code wrapper (project, labels, user agent)
// and every incoming header are dropped, and the provider is called with its own credential.
const { once } = require('node:events');
const { MODEL_PREFIX, injectCatalogue, resolveVariant } = require('./native-models.cjs');
const { prefixShape, digest } = require('./prefix-shape.cjs');
const { usesResponses, isOfficialOpenAI } = require('./reasoning.cjs');
const { screenReply } = require('./unoffered-tools.cjs');
const { modelFailureMessage } = require('./model-provider-error.cjs');
const { siwcRequestTier } = require('./siwc.cjs');

// How often one generation may continue after calls to tools AGY did not offer.
const MAX_CONTINUATIONS = 2;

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

// Sends a stable tool list and system prompt, pinning plan-mode switches in history and
// stating other small changes after the history. The official OpenAI Responses API limits
// callable tools with `allowed_tools`; subscriptions and compatible providers use Option A
// (availability instructions plus local screening of unoffered calls).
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

function createNativeRoute({ listConnections, getConnection, generate, slotTable, signatures, stability, onCatalogueSkipped }) {
  function matches(model) {
    // The host keeps its catalogue until restart. Removed Lab IDs still belong to this route.
    return typeof model === 'string' && model.startsWith(MODEL_PREFIX);
  }

  // Resolves with the provider's token usage and the shape of the cacheable prefix, for diagnosis.
  async function handle(envelope, response, { geminiRest = false, cacheSessionId } = {}) {
    const controller = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) controller.abort();
    });
    let variant, connection;
    try {
      variant = resolveVariant(envelope.model, listConnections());
      if (!variant) throw new Error('该模型选项已不可用，请重新选择模型。');
      connection = await getConnection(variant.connectionId, controller.signal);
    } catch (error) {
      const reason = modelFailureMessage(error);
      writeError(response, 400, variant ? `外部模型 ${variant.label} 无法连接：${reason}` : reason);
      return;
    }
    const provider = `${connection.model}（${connection.authType === 'siwc' ? 'ChatGPT 订阅' : new URL(connection.baseUrl).host}）`;
    const original = structuredClone(envelope.request || {});
    const sessionId = geminiRest ? cacheSessionId : original.sessionId;
    // CLI and desktop expose different tool sets even when they use the same connection.
    const stabilityId = geminiRest ? `cli:${connection.id}` : connection.id;
    let signatureContext, prepared;
    try {
      signatureContext = signatures.track({
        connectionId: connection.id, sessionId: original.sessionId, cliReferences: geminiRest,
      }, original.contents);
      prepared = await cacheFor(connection, original, variant.effort, stability, stabilityId, sessionId);
    } catch (error) {
      const reason = error instanceof SyntaxError ? '状态文件不是有效的 JSON' : modelFailureMessage(error, connection.apiKey);
      writeError(response, 500, `无法读取本机模型状态：${reason}`);
      return;
    }
    const { request, cache, offered } = prepared;
    const result = {
      // A hashed session marker shows whether Orchestrator sub-calls share one conversation key.
      session: sessionId ? digest(sessionId).slice(0, 8) : null,
      requestType: envelope.requestType,
      // User messages that carry text, which maps each call to the user turn it serves.
      userTurns: (request.contents || []).filter(content => content.role === 'user' &&
        (content.parts || []).some(part => typeof part.text === 'string')).length,
      shape: prefixShape(request),
      systemUpdate: Boolean(cache.systemUpdate || cache.historyUpdates?.at(-1)?.after === (request.contents?.length ?? 0)),
      requestedServiceTier: siwcRequestTier(variant.serviceTier),
      usage: undefined,
    };
    async function forward(chunk) {
      if (chunk.usageMetadata) result.usage = chunk.usageMetadata;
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
    try {
      let current = request;
      for (let continuations = 0; ; continuations++) {
        const reply = screenReply(offered);
        const outcome = await generate({
          connection, request: current, reasoningEffort: variant.effort, serviceTier: variant.serviceTier,
          signal: controller.signal, cache,
          onChunk: async chunk => {
            const screened = reply.screen(chunk);
            if (screened) await forward(screened);
          },
        });
        result.cacheWriteTokens = outcome?.cacheWriteTokens;
        result.serviceTier = outcome?.serviceTier;
        if (!reply.rejected.length) break;
        if (continuations === MAX_CONTINUATIONS) throw new Error('模型多次调用本轮未提供的工具');
        result.unofferedCalls = (result.unofferedCalls || 0) + reply.rejected.length;
        current = reply.continued(current);
      }
      response.end();
    } catch (error) {
      if (controller.signal.aborted) return result;
      result.failed = true;
      const message = `外部模型 ${provider} 调用失败：${modelFailureMessage(error, connection.apiKey)}`;
      // A non-retryable status keeps the language server from repeating a billed request.
      if (!response.headersSent) writeError(response, 400, message);
      else if (geminiRest) response.destroy(error);
      // The Cloud Code receiver reads JSON error blocks separately from SSE data fields.
      else response.end(errorBody(400, message) + '\r\n\r\n');
    }
    return result;
  }

  function rewriteCatalogue(catalogue) {
    const result = injectCatalogue(catalogue, listConnections(), slotTable);
    onCatalogueSkipped?.(result.skipped);
    return result.catalogue;
  }

  return { matches, handle, rewriteCatalogue };
}

module.exports = { createNativeRoute };
