'use strict';

const { normalizeBaseUrl, messagesFor, toolsFor, requestProviderStream, clientHeaders, generationSession,
  cacheProfileFor, sendsPromptCacheKey, orderedToolJson } = require('./provider-wire.cjs');
const { isOfficialOpenAI } = require('./reasoning.cjs');
const { SIWC_RESOURCE_URL, formatSiwcError } = require('./siwc.cjs');
const { requestServiceTier } = require('./subscription-speed.cjs');
const { readResponses, signatureFrom } = require('./responses-output.cjs');
const { wirePayloadDescriptor } = require('./cache-diagnostics.cjs');

// Redundant wireApi fields in CLI configs must not turn the official endpoint into a gateway.
function isCompatible(connection) {
  return connection.wireApi === 'responses' && connection.authType !== 'siwc' &&
    (!connection.baseUrl || !isOfficialOpenAI(connection));
}

function callSignatures(request) {
  const signatures = new Map();
  let generatedId = 0;
  for (const content of request.contents || []) {
    if (content.role !== 'model') continue;
    for (const part of content.parts || []) {
      if (!part.functionCall) continue;
      const id = part.functionCall.id || `call_history_${++generatedId}`;
      const metadata = signatureFrom(part.thoughtSignature);
      if (metadata) signatures.set(id, metadata);
    }
  }
  return signatures;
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

function replayPrefix(input, content, prefix) {
  const messages = prefix.filter(item => item.type === 'message');
  function fallback() {
    if (content) input.push({ role: 'assistant', content: inputContent(content) });
    input.push(...prefix.filter(item => item.type !== 'message'));
  }
  if (!messages.length || (content && typeof content !== 'string')) return fallback();
  const parts = prefixMessageParts(messages);
  if (!parts) return fallback();
  const expected = parts.join('');
  if (!expected.trim()) {
    if (content?.trim()) return fallback();
    input.push(...prefix);
    return;
  }

  const candidates = [...new Set([expected, parts.join(' ')].map(text => collapseWhitespace(text).normalized))];
  let start = input.length;
  let actual = content || '';
  let spaced = actual;
  let match = matchPrefixSuffix(actual, expected, candidates);
  // A continued reply can contain earlier commentary, and the host may split its text across turns.
  while (match < 0 && input[start - 1]?.role === 'assistant' && typeof input[start - 1].content === 'string') {
    const previous = input[--start].content;
    actual = previous + actual;
    spaced = spaced ? `${previous}\n${spaced}` : previous;
    match = matchPrefixSuffix(actual, expected, candidates);
    if (match < 0 && matchPrefixSuffix(spaced, expected, candidates) === 0) match = 0;
  }
  if (match < 0) return fallback();
  input.length = start;
  const earlier = actual.slice(0, match);
  if (earlier) input.push({ role: 'assistant', content: earlier });
  input.push(...prefix);
}

function inputFor(request, historyUpdates, updateRole, stringifyToolValue = orderedToolJson) {
  const signatures = callSignatures(request);
  const originalCallIds = new Map();
  const input = [];
  for (const message of messagesFor(request, historyUpdates, updateRole, stringifyToolValue)) {
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: originalCallIds.get(message.tool_call_id) || message.tool_call_id,
        output: message.content,
      });
      continue;
    }
    if (message.role !== 'assistant') {
      input.push({ role: message.role, content: inputContent(message.content) });
      continue;
    }
    let content = message.content;
    for (const call of message.tool_calls || []) {
      const metadata = signatures.get(call.id);
      if (metadata) {
        replayPrefix(input, content, metadata.prefix);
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

function hasStrippedToolIds(request) {
  for (const content of request.contents || []) {
    for (const part of content.parts || []) {
      if (part.functionCall && !part.functionCall.id) return true;
      if (part.functionResponse && !part.functionResponse.id) return true;
    }
  }
  return false;
}

// `cache` carries the prompt-cache key, callable tools for a stable tool superset,
// and checkpointed instruction updates to insert at history boundaries.
function requestFor(connection, request, effort, cache = {}, serviceTier) {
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
  const input = inputFor(request, cache.historyUpdates, updateRole, orderedToolJson);
  const tools = toolFields(request, cache.allowedTools, Boolean(cache.preserveTools) || isSiwc);
  // Fall back to single tool calls if the host omitted call IDs from this session's history.
  const singleToolCall = Boolean(tools.tools) && (Boolean(cache.singleToolCall) || hasStrippedToolIds(request));
  if (isSiwc) return subscriptionRequest(connection, input, effort, tools, cache.key, serviceTier, singleToolCall);
  const payload = {
    model: connection.model,
    input,
    store: false,
    stream: true,
  };
  if (singleToolCall) payload.parallel_tool_calls = false;
  const tier = requestServiceTier(connection, serviceTier);
  if (tier) payload.service_tier = tier;
  // Compatible gateways may reject OpenAI's optional reasoning include field or developer updates,
  // while `prompt_cache_key` is sent by default on Responses unless the connection opts out (`off`).
  if (openaiStyle) {
    payload.include = ['reasoning.encrypted_content'];
  }
  if (cache.key && sendsPromptCacheKey(connection, 'responses')) {
    payload.prompt_cache_key = cache.key;
  }
  if (effort) payload.reasoning = { effort };
  if (request.generationConfig?.maxOutputTokens != null) {
    payload.max_output_tokens = request.generationConfig.maxOutputTokens;
  }
  return { ...payload, ...tools };
}

// The ChatGPT subscription endpoint rejects system-role items, an output-token limit and
// `prompt_cache_options` (tested 2026-11-26); reasoning replay applies only when tools are
// sent. The system prompt goes in a leading developer message: from GPT-6.2 on, top-level
// `instructions` follow the input and are never cached.
function subscriptionRequest(connection, input, effort, tools, cacheKey, serviceTier, singleToolCall) {
  if (input[0]?.role === 'system') input[0] = { ...input[0], role: 'developer' };
  const payload = { model: connection.model, input, store: false, stream: true };
  const tier = requestServiceTier(connection, serviceTier);
  if (tier) payload.service_tier = tier;
  if (effort) payload.reasoning = { effort };
  if (cacheKey) payload.prompt_cache_key = cacheKey;
  if (tools.tools) {
    if (singleToolCall) payload.parallel_tool_calls = false;
    payload.include = ['reasoning.encrypted_content'];
  }
  return { ...payload, ...tools };
}

// Also returns subscription service-tier and cache-write metadata outside the Gemini stream.
async function generateResponses({
  connection, request, signal, onChunk, onPost, onTransportFailure, onResponseHeaders, onUsage, onUsageDiagnostic, onPhase, reasoningEffort, serviceTier, cache,
  canRetryStream, streamRetries, streamRetryDelay,
}) {
  const isSiwc = connection?.authType === 'siwc';
  const openai = !isCompatible(connection);
  const url = (isSiwc ? SIWC_RESOURCE_URL : normalizeBaseUrl(connection?.baseUrl)) + '/responses';
  const payload = requestFor(connection, request, reasoningEffort, cache, serviceTier);
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...clientHeaders(connection, generationSession(connection, cache?.session), { wireApi: 'responses' }),
  };
  if (connection.apiKey) headers.authorization = `Bearer ${connection.apiKey}`;
  const body = JSON.stringify(payload);
  const wireDescriptor = wirePayloadDescriptor({ wireApi: 'responses', connection, payload, headers, body });
  const formatError = isSiwc ? (body, status) => formatSiwcError(body, status, serviceTier) : undefined;
  return requestProviderStream(url, {
    method: 'POST', headers, body, signal, redirect: 'error',
  }, {
    apiKey: connection.apiKey, formatError, avoidReplay: isSiwc,
    onPost: onPost ? () => onPost(wireDescriptor) : undefined,
    onTransportFailure, onResponseHeaders,
    onChunk, canRetryStream, streamRetries, streamRetryDelay,
  }, (response, emitChunk) => readResponses(response, emitChunk, {
    openai, formatError, apiKey: connection.apiKey, signal, onUsage, onUsageDiagnostic, onPhase, fallbackModel: connection.model,
  }));
}

module.exports = { generateResponses, hasStrippedToolIds, requestFor };
