'use strict';

// Serves language-server generation requests for external models. The request is rebuilt
// from the inner Gemini-format body only: the Cloud Code wrapper (project, labels, user agent)
// and every incoming header are dropped, and the provider is called with its own credential.
const { once } = require('node:events');
const { MODEL_PREFIX, injectCatalogue, resolveVariant } = require('./native-models.cjs');
const { prefixShape, digest } = require('./prefix-shape.cjs');
const { usesResponses, isOfficialOpenAI } = require('./reasoning.cjs');
const { PromptStability, withUnavailableTools } = require('./prompt-stability.cjs');
const { screenReply } = require('./unoffered-tools.cjs');

// How often one generation may continue after calls to tools AGY did not offer.
const MAX_CONTINUATIONS = 2;

function writeError(response, status, message) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify({ error: { code: status, message, status: 'FAILED_PRECONDITION' } }));
}

// The provider caches by prompt prefix and routes requests by this key. AGY's system prompt
// and tools are largely the same across conversations and subagents, so one key per
// connection and model lets a new conversation reuse the prefix an earlier one cached.
function cacheKeyFor(connection) {
  return `agy-lab-${digest(connection.id, connection.model)}`;
}

// Sends a stable tool list and system prompt, stating changes after the history. The official
// OpenAI Responses API limits the callable tools with `allowed_tools`; other providers are
// told which tools are unavailable, and `offered` lets the route screen calls to them.
// The subscription gets the request as AGY built it.
function cacheFor(connection, request, effort, stability) {
  const key = cacheKeyFor(connection);
  // Some providers route a conversation's calls to one cache only by a session header
  // (`provider-wire.clientHeaders`); the prompt cache key alone lands them on random servers.
  const session = request.sessionId ? `agy-lab-${digest(connection.id, connection.model, request.sessionId)}` : undefined;
  const plain = { request, cache: { key, session } };
  if (connection.authType === 'siwc' || !stability) return plain;
  if (isOfficialOpenAI(connection) && usesResponses(connection, request, effort)) {
    const stable = stability.apply(connection.id, request);
    return {
      request: stable.request,
      cache: { key, allowedTools: stable.allowedTools, systemUpdate: stable.systemUpdate },
    };
  }
  // A request without tools would be handed the whole list with nothing to restrict it.
  if (!request.tools?.length) return plain;
  const stable = stability.apply(connection.id, request);
  if (!stable.allowedTools) return plain;
  const unavailable = PromptStability.unavailableTools(stable.request, stable.allowedTools);
  return {
    request: stable.request,
    cache: { key, session, systemUpdate: withUnavailableTools(stable.systemUpdate, unavailable) },
    offered: unavailable.length ? new Set(stable.allowedTools) : undefined,
  };
}

function createNativeRoute({ listConnections, getConnection, generate, slotTable, signatures, stability }) {
  function matches(model) {
    // The host keeps its catalogue until restart. Removed Lab IDs still belong to this route.
    return typeof model === 'string' && model.startsWith(MODEL_PREFIX);
  }

  // Resolves with the provider's token usage and the shape of the cacheable prefix, for diagnosis.
  async function handle(envelope, response) {
    const controller = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) controller.abort();
    });
    let variant, connection;
    try {
      variant = resolveVariant(envelope.model, listConnections());
      if (!variant) throw new Error('该外部模型连接或推理档位已移除，请重新选择模型。');
      connection = await getConnection(variant.connectionId, controller.signal);
    } catch (error) {
      writeError(response, 400, error.message);
      return;
    }
    const provider = `${connection.model}（${connection.authType === 'siwc' ? 'ChatGPT 订阅' : new URL(connection.baseUrl).host}）`;
    const original = structuredClone(envelope.request || {});
    const signatureContext = signatures.track({ connectionId: connection.id, sessionId: original.sessionId }, original.contents);
    const { request, cache, offered } = cacheFor(connection, original, variant.effort, stability);
    const result = {
      // A hashed session marker shows whether Orchestrator sub-calls share one conversation key.
      session: request.sessionId ? digest(request.sessionId).slice(0, 8) : null,
      requestType: envelope.requestType,
      // User messages that carry text, which maps each call to the user turn it serves.
      userTurns: (request.contents || []).filter(content => content.role === 'user' &&
        (content.parts || []).some(part => typeof part.text === 'string')).length,
      shape: prefixShape(request),
      systemUpdate: Boolean(cache?.systemUpdate),
      usage: undefined,
    };
    async function forward(chunk) {
      if (chunk.usageMetadata) result.usage = chunk.usageMetadata;
      for (const candidate of chunk.candidates || []) signatureContext.conceal(candidate.content?.parts || []);
      if (!response.headersSent) {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      }
      if (!response.write(`data: ${JSON.stringify({ response: chunk })}\r\n\r\n`)) {
        await once(response, 'drain', { signal: controller.signal });
      }
    }
    try {
      let current = request;
      for (let continuations = 0; ; continuations++) {
        const reply = screenReply(offered);
        const outcome = await generate({
          connection, request: current, reasoningEffort: variant.effort, signal: controller.signal, cache,
          onChunk: async chunk => {
            const screened = reply.screen(chunk);
            if (screened) await forward(screened);
          },
        });
        result.cacheWriteTokens = outcome?.cacheWriteTokens;
        if (!reply.rejected.length) break;
        if (continuations === MAX_CONTINUATIONS) throw new Error('模型多次调用本轮未提供的工具');
        result.unofferedCalls = (result.unofferedCalls || 0) + reply.rejected.length;
        current = reply.continued(current);
      }
      response.end();
    } catch (error) {
      if (controller.signal.aborted) return result;
      // A non-retryable status keeps the language server from repeating a billed request.
      if (response.headersSent) response.destroy(error);
      else writeError(response, 400, `外部模型 ${provider} 调用失败：${error.message}`);
    }
    return result;
  }

  function rewriteCatalogue(catalogue) {
    return injectCatalogue(catalogue, listConnections(), slotTable).catalogue;
  }

  return { matches, handle, rewriteCatalogue };
}

module.exports = { createNativeRoute };
