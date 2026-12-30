'use strict';

const { wireBody } = require('./wire-cache-observer.cjs');
const { isDeepStrictEqual } = require('node:util');
const { normalizeBaseUrl, messagesFor, toolsFor, requestProviderStream, clientHeaders, generationSession,
  cacheProfileFor, sendsPromptCacheKey, orderedToolJson,
  latestToolBatchUnpaired, toolCallSignature, isUnpairedToolHistory, isOpencodeUrl } = require('./provider-wire.cjs');
const { isOpenAIModel, isOfficialOpenAI } = require('./reasoning.cjs');
const { SIWC_RESOURCE_URL, formatSiwcError } = require('./siwc.cjs');
const { requestServiceTier } = require('./subscription-speed.cjs');
const { readResponses, signatureFrom } = require('./responses-output.cjs');
const { wirePayloadDescriptor } = require('./cache-diagnostics.cjs');

// Redundant wireApi fields in CLI configs must not turn the official endpoint into a gateway.
function isCompatible(connection) {
  return connection.wireApi === 'responses' && connection.authType !== 'siwc' &&
    (!connection.baseUrl || !isOfficialOpenAI(connection));
}

function allowsPlainReasoning(connection) {
  return isCompatible(connection) && connection.authType !== 'siwc' &&
    !isOfficialOpenAI(connection);
}

const MAX_UNSUPPORTED_SCOPES = 64;
const unsupportedSummaryScopes = new Set();
const unsupportedIncludeScopes = new Set();

function capabilityScope(connection) {
  if (connection.authType === 'siwc') {
    return `${connection.siwcAccountId || connection.id || ''}\0${connection.model || ''}`;
  }
  const baseUrl = connection.baseUrl ? normalizeBaseUrl(connection.baseUrl) : '';
  return `${connection.id || ''}\0${baseUrl}\0${connection.model || ''}`;
}

function rememberUnsupported(scopes, scope) {
  scopes.delete(scope);
  scopes.add(scope);
  if (scopes.size > MAX_UNSUPPORTED_SCOPES) {
    scopes.delete(scopes.values().next().value);
  }
}

// Read the rejected field next to the refusal, never the diagnostics or a list of supported fields.
function rejectedField(description) {
  const text = description.toLowerCase().replace(/['"`]/g, '').replace(/\s+/g, ' ').trim();
  const before = /\b(?:unsupported|unknown|unrecognized|invalid parameter|does not support|must be verified to (?:use|generate))\b/;
  const after = /^(?:(?:is|was|are) )?(?:not supported|unsupported|not allowed|unknown|unrecognized|extra inputs are not permitted)\b/;
  const prefix = before.exec(text);
  const fields = /(?:^|[ :])((?:body\.)?(?:include(?:\[\d+\]|\.\d+)?|reasoning\.(?:summary|encrypted_content)|reasoning summar(?:y|ies)))[: ]+/g;
  for (const match of text.matchAll(fields)) {
    if (prefix && match.index >= prefix.index) break;
    if (after.test(text.slice(match.index + match[0].length))) return match[1];
  }
  if (!prefix) return undefined;
  const tail = text.slice(prefix.index + prefix[0].length)
    .replace(/^(?: (?:request )?(?:parameter|argument|field|key|value)(?: supplied)?)?[: ]*/, '');
  return /^(?:reasoning summar(?:y|ies)\b|[\w.[\]-]+)/.exec(tail)?.[0].replace(/\.$/, '');
}

function downgradableCapability(error, status, { includeSummary, includeEncrypted }) {
  if (status !== 400) return undefined;
  const param = error?.providerParam?.toLowerCase().replace(/^body\./, '');
  const message = error?.providerMessage;
  if (includeSummary && !param && !message &&
      error?.code === 'subscription_sharing_unsupported_capability') return 'summary';

  const field = param && param !== 'reasoning' ? param : rejectedField(message || '')?.replace(/^body\./, '');
  if (!field) return undefined;
  if (includeSummary && /^(?:reasoning\.summary|reasoning summar(?:y|ies))$/.test(field)) return 'summary';
  if (param === 'reasoning' || !includeEncrypted) return undefined;
  if (/^include(?:\[\d+\]|\.\d+)?$/.test(field) || (!param && field === 'reasoning.encrypted_content')) {
    return 'include';
  }
}

function signatureForCall(call, allowPlainReasoning = false) {
  try {
    const metadata = signatureFrom(toolCallSignature(call), { allowPlainReasoning });
    if (metadata?.call.name !== call.function.name) return;
    if (isDeepStrictEqual(JSON.parse(metadata.call.arguments || '{}'), JSON.parse(call.function.arguments))) return metadata;
  } catch {
    // Archived provider metadata may no longer describe the call as recorded by AGY.
    // Keep the visible pair and omit private reasoning we cannot verify.
  }
}

function inputContent(content) {
  if (typeof content === 'string') return content;
  return content.map(part => {
    if (part.type === 'text') return { type: 'input_text', text: part.text };
    return { type: 'input_image', image_url: part.image_url.url, detail: 'auto' };
  });
}

function prefixMessageParts(messages) {
  const parts = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) return null;
    for (const part of message.content) {
      let text;
      if (part?.type === 'output_text') text = part.text;
      else if (part?.type === 'refusal') text = part.refusal;
      if (typeof text !== 'string') return null;
      parts.push(text);
    }
  }
  return parts;
}

function collapseWhitespace(text) {
  let normalized = '';
  const starts = [];
  let space = -1;
  for (let index = 0; index < text.length; index++) {
    if (/\s/.test(text[index])) {
      if (normalized && space < 0) space = index;
      continue;
    }
    if (space >= 0) {
      normalized += ' ';
      starts.push(space);
      space = -1;
    }
    normalized += text[index];
    starts.push(index);
  }
  return { normalized, starts };
}

function matchPrefixSuffix(actual, expected, candidates) {
  if (actual.endsWith(expected)) return actual.length - expected.length;
  const { normalized, starts } = collapseWhitespace(actual);
  for (const candidate of candidates) {
    if (normalized.endsWith(candidate)) return starts[normalized.length - candidate.length];
  }
  return -1;
}

function originalTextOffset(input, start, offset) {
  // The match was measured with one extra newline at each host message boundary.
  let originalOffset = offset;
  for (let index = start; index < input.length && offset > input[index].content.length; index++) {
    offset -= input[index].content.length + 1;
    originalOffset--;
  }
  return originalOffset;
}

function consumePrefixText(input, content, messages) {
  if (!messages.length || (content && typeof content !== 'string')) return false;
  const parts = prefixMessageParts(messages);
  if (!parts) return false;
  const expected = parts.join('');
  if (!expected.trim()) return !content?.trim();

  const candidates = [...new Set([expected, parts.join(' ')].map(text => collapseWhitespace(text).normalized))];
  let start = input.length;
  let actual = content || '';
  let spaced = actual;
  let match = matchPrefixSuffix(actual, expected, candidates);
  // A continued reply can contain earlier commentary, and the host may split its text across turns.
  while (match < 0 && input[start - 1]?.role === 'assistant' && typeof input[start - 1].content === 'string' &&
      !isUnpairedToolHistory(input[start - 1])) {
    const previous = input[--start].content;
    actual = previous + actual;
    spaced = spaced ? `${previous}\n${spaced}` : previous;
    match = matchPrefixSuffix(actual, expected, candidates);
    if (match < 0) {
      const spacedMatch = matchPrefixSuffix(spaced, expected, candidates);
      if (spacedMatch >= 0) match = originalTextOffset(input, start, spacedMatch);
    }
  }
  if (match < 0) return false;
  input.length = start;
  const earlier = actual.slice(0, match);
  if (earlier) input.push({ role: 'assistant', content: earlier });
  return true;
}

function replayPrefix(input, content, prefix) {
  if (consumePrefixText(input, content, prefix.filter(item => item.type === 'message'))) {
    input.push(...prefix);
    return;
  }
  if (content) input.push({ role: 'assistant', content: inputContent(content) });
  input.push(...prefix.filter(item => item.type !== 'message'));
}

function consumeMergedPrefix(input, content, signatures) {
  // The host presents the visible text for a generation before its batch of tool calls.
  // Match the entire signed text before replaying commentary at each original call boundary.
  if (signatures.length < 2 || signatures.some(metadata => !metadata)) return false;
  if (!signatures.slice(1).some(({ prefix }) => prefix.some(item => item.type === 'message'))) return false;
  const messages = signatures.flatMap(({ prefix }) => prefix.filter(item => item.type === 'message'));
  return consumePrefixText(input, content, messages);
}

function inputFor(messages, allowPlainReasoning = false) {
  const originalCallIds = new Map();
  const input = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: originalCallIds.get(message.tool_call_id) || message.tool_call_id,
        output: message.content,
      });
      originalCallIds.delete(message.tool_call_id);
      continue;
    }
    if (message.role !== 'assistant' || isUnpairedToolHistory(message)) {
      // Preserve the identity of tool history notes so replay cannot consume them as commentary.
      message.content = inputContent(message.content);
      input.push(message);
      continue;
    }
    let content = message.content;
    const calls = message.tool_calls || [];
    const metadataByCall = calls.map(call => signatureForCall(call, allowPlainReasoning));
    const merged = consumeMergedPrefix(input, content, metadataByCall);
    for (const [index, call] of calls.entries()) {
      const metadata = metadataByCall[index];
      if (metadata) {
        if (merged) input.push(...metadata.prefix);
        else replayPrefix(input, content, metadata.prefix);
        input.push(metadata.call);
        originalCallIds.set(call.id, metadata.call.call_id);
      } else {
        if (content) input.push({ role: 'assistant', content: inputContent(content) });
        input.push({
          type: 'function_call', call_id: call.id,
          name: call.function.name, arguments: call.function.arguments,
        });
      }
      content = null;
    }
    if (content) input.push({ role: 'assistant', content: inputContent(content) });
  }
  return input;
}

// Builds the tool fields. With `allowedTools`, `request.tools` is the stable list for the
// prompt cache and only the named tools may be called, as OpenAI recommends for caching.
function toolFields(request, allowedTools, preserveTools = false) {
  const calling = request.toolConfig?.functionCallingConfig;
  if (calling?.mode && !['AUTO', 'ANY', 'NONE'].includes(calling.mode)) {
    throw new Error(`Unsupported tool calling mode: ${calling.mode}`);
  }
  const tools = toolsFor(request).map(({ function: fn }) => ({ type: 'function', ...fn, strict: false }));
  let callable = allowedTools ?? tools.map(tool => tool.name);
  if (calling?.allowedFunctionNames?.length) {
    callable = callable.filter(name => calling.allowedFunctionNames.includes(name));
    if (!callable.length) throw new Error('No requested tool is available for this model');
  }
  if (!tools.length) return {};
  if (calling?.mode === 'NONE' || !callable.length) {
    if (calling?.mode === 'ANY') throw new Error('No requested tool is available for this model');
    return { tools, tool_choice: 'none' };
  }
  const mode = calling?.mode === 'ANY' ? 'required' : 'auto';
  // Option A uses host notes and local screening. Do not send allowed_tools to a
  // subscription or unknown gateway, even when allowedFunctionNames narrows the set.
  if ((preserveTools && allowedTools === undefined) || callable.length === tools.length) {
    return mode === 'required' ? { tools, tool_choice: mode } : { tools };
  }
  return {
    tools,
    tool_choice: {
      type: 'allowed_tools', mode, tools: callable.map(name => ({ type: 'function', name })),
    },
  };
}

// `cache` carries the prompt-cache key, callable tools for a stable tool superset,
// and checkpointed instruction updates to insert at history boundaries.
function requestFor(connection, request, effort, cache = {}, serviceTier, { includeSummary = true, includeEncrypted = true } = {}) {
  if (!connection?.model) throw new Error('A model name is required');
  if (request.generationConfig?.responseMimeType &&
      request.generationConfig.responseMimeType !== 'text/plain') {
    throw new Error('The selected provider does not support this response format');
  }
  const profile = cacheProfileFor(connection);
  const openaiStyle = !isCompatible(connection) || profile === 'openai';
  // Other providers may not accept developer messages after the history.
  const updateRole = openaiStyle ? 'developer' : 'user';
  const isSiwc = connection.authType === 'siwc';
  const messages = messagesFor(request, cache.historyUpdates, updateRole, orderedToolJson, { mergeAssistant: false, ignorePlainThoughts: true });
  const input = inputFor(messages, allowsPlainReasoning(connection));
  const tools = toolFields(request, cache.allowedTools, Boolean(cache.preserveTools) || isSiwc);
  const singleToolCall = Boolean(tools.tools) && tools.tool_choice !== 'none' && latestToolBatchUnpaired(messages);
  if (isSiwc) return subscriptionRequest(connection, input, effort, tools, cache.key, serviceTier, singleToolCall, { includeSummary });
  const payload = {
    model: connection.model,
    input,
    store: false,
    stream: true,
  };
  if (singleToolCall && !isCompatible(connection)) payload.parallel_tool_calls = false;
  const tier = requestServiceTier(connection, serviceTier);
  if (tier) payload.service_tier = tier;
  // Keep fork cache-profile scope/opt-out; negotiate only optional reasoning fields.
  if (!isCompatible(connection) || (includeEncrypted && (openaiStyle || (effort && effort !== 'none')))) {
    payload.include = ['reasoning.encrypted_content'];
  }
  if (sendsPromptCacheKey(connection, 'responses')) {
    const opencode = isOpencodeUrl(connection.baseUrl);
    const cacheKey = opencode && profile === 'none' ? cache.session : cache.key || (opencode ? cache.session : undefined);
    if (cacheKey) payload.prompt_cache_key = cacheKey;
  }
  if (effort) {
    const allowSummary = !isCompatible(connection) || isOpenAIModel(connection.model);
    payload.reasoning = effort !== 'none' && includeSummary && allowSummary ? { effort, summary: 'auto' } : { effort };
  }
  if (request.generationConfig?.maxOutputTokens != null) {
    payload.max_output_tokens = request.generationConfig.maxOutputTokens;
  }
  return { ...payload, ...tools };
}

// The ChatGPT subscription endpoint rejects system-role items, an output-token limit and
// `prompt_cache_options` (tested 2026-11-26); reasoning replay applies only when tools are
// sent. The system prompt goes in a leading developer message: from GPT-6.2 on, top-level
// `instructions` follow the input and are never cached.
function subscriptionRequest(connection, input, effort, tools, cacheKey, serviceTier, singleToolCall, { includeSummary = true } = {}) {
  if (input[0]?.role === 'system') input[0] = { ...input[0], role: 'developer' };
  const payload = { model: connection.model, input, store: false, stream: true };
  const tier = requestServiceTier(connection, serviceTier);
  if (tier) payload.service_tier = tier;
  if (effort) {
    payload.reasoning = effort !== 'none' && includeSummary ? { effort, summary: 'auto' } : { effort };
  }
  if (cacheKey) payload.prompt_cache_key = cacheKey;
  if (tools.tools) {
    if (singleToolCall) payload.parallel_tool_calls = false;
    payload.include = ['reasoning.encrypted_content'];
  }
  return { ...payload, ...tools };
}

// Also returns subscription service-tier and cache-write metadata outside the Gemini stream.
async function generateResponses({
  connection, request, signal, wire, onChunk, onPost, onTransportFailure, onResponseHeaders, onUsage, onUsageDiagnostic, onPhase, reasoningEffort, serviceTier, cache,
  canRetryStream, streamRetries, streamRetryDelay, idleTimeoutMs,
}) {
  const isSiwc = connection?.authType === 'siwc';
  const openai = !isCompatible(connection);
  const allowPlainReasoning = allowsPlainReasoning(connection);
  const url = (isSiwc ? SIWC_RESOURCE_URL : normalizeBaseUrl(connection?.baseUrl)) + '/responses';
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...clientHeaders(connection, generationSession(connection, cache?.session), { wireApi: 'responses' }),
  };
  if (connection.apiKey) headers.authorization = `Bearer ${connection.apiKey}`;
  const formatError = isSiwc ? (body, status) => formatSiwcError(body, status, serviceTier) : undefined;
  const wantsSummary = Boolean(reasoningEffort && reasoningEffort !== 'none' &&
    (isSiwc || !isCompatible(connection) || isOpenAIModel(connection?.model)));
  const wantsEncrypted = Boolean((cacheProfileFor(connection) === 'openai' || (reasoningEffort && reasoningEffort !== 'none')) &&
    isCompatible(connection) && !isSiwc && !isOfficialOpenAI(connection));
  const scope = (wantsSummary || wantsEncrypted) ? capabilityScope(connection) : '';
  let includeSummary = Boolean(wantsSummary && !unsupportedSummaryScopes.has(scope));
  let includeEncrypted = Boolean(wantsEncrypted && !unsupportedIncludeScopes.has(scope));
  let lastStatus;
  const recordFailure = failure => {
    if (failure?.stage === 'http_response' && Number.isInteger(failure.httpStatus)) lastStatus = failure.httpStatus;
    onTransportFailure?.(failure);
  };
  async function send(useSummary, useEncrypted) {
    lastStatus = undefined;
    const payload = requestFor(connection, request, reasoningEffort, cache, serviceTier, {
      includeSummary: useSummary, includeEncrypted: useEncrypted,
    });
    const body = JSON.stringify(payload);
    const wireDescriptor = wirePayloadDescriptor({ wireApi: 'responses', connection, payload, headers, body });
    const outcome = await requestProviderStream(url, {
      method: 'POST', headers, body: wireBody(payload, headers, wire), signal, redirect: 'error',
    }, {
      apiKey: connection.apiKey, formatError, avoidReplay: isSiwc, onPost: onPost ? () => onPost(wireDescriptor) : undefined, onTransportFailure: recordFailure, onResponseHeaders,
      onChunk, canRetryStream, streamRetries, streamRetryDelay, idleTimeoutMs,
    }, (response, emitChunk, providerIdle) => readResponses(response, emitChunk, {
      openai, allowPlainReasoning, formatError, apiKey: connection.apiKey, signal, onUsage, onUsageDiagnostic, onPhase, fallbackModel: connection.model,
      subscription: isSiwc, providerIdle, wire,
      callableTools: payload.tool_choice === 'none' ? undefined : payload.tool_choice?.tools ?? payload.tools,
    }));
    return isSiwc && payload.parallel_tool_calls === false ? { ...outcome, singleToolCall: true } : outcome;
  }
  const downgraded = [];
  for (;;) {
    try {
      const outcome = await send(includeSummary, includeEncrypted);
      for (const capability of downgraded) {
        rememberUnsupported(capability === 'summary' ? unsupportedSummaryScopes : unsupportedIncludeScopes, scope);
      }
      return outcome;
    } catch (error) {
      if (signal?.aborted) throw error;
      const capability = downgradableCapability(error, lastStatus ?? error?.httpStatus, { includeSummary, includeEncrypted });
      if (!capability) throw error;
      if (capability === 'summary') includeSummary = false;
      else includeEncrypted = false;
      downgraded.push(capability);
    }
  }
}

module.exports = { generateResponses, requestFor };
