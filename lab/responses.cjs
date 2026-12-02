'use strict';

const { normalizeBaseUrl, messagesFor, toolsFor, sseData, responseChunk, httpError, postStream, clientHeaders,
  cacheProfileFor } = require('./provider-wire.cjs');
const { consumeProviderStream, withProviderDetails } = require('./model-provider-error.cjs');
const { isOfficialOpenAI } = require('./reasoning.cjs');

const { SIWC_RESOURCE_URL, formatSiwcError, siwcRequestTier } = require('./siwc.cjs');

const SIGNATURE_PREFIX = 'agy-openai-reasoning-v1:';

// Redundant wireApi fields in CLI configs must not turn the official endpoint into a gateway.
function isCompatible(connection) {
  return connection.wireApi === 'responses' && connection.authType !== 'siwc' &&
    (!connection.baseUrl || !isOfficialOpenAI(connection));
}

function signatureFor(call, prefix) {
  if (prefix.some(item => item.type === 'reasoning' && !item.encrypted_content)) {
    throw new Error('The model provider did not return encrypted reasoning for the tool call');
  }
  return Buffer.from(SIGNATURE_PREFIX + JSON.stringify({ call, prefix })).toString('base64');
}

function signatureFrom(signature) {
  if (!signature) return undefined;
  const decoded = Buffer.from(signature, 'base64').toString();
  if (!decoded.startsWith(SIGNATURE_PREFIX)) return undefined;
  const metadata = JSON.parse(decoded.slice(SIGNATURE_PREFIX.length));
  if (metadata.call?.type !== 'function_call' || !metadata.call.call_id ||
      !Array.isArray(metadata.prefix) || metadata.prefix.some(item =>
        item.type !== 'message' && (item.type !== 'reasoning' || !item.encrypted_content))) {
    throw new Error('The conversation contains invalid encrypted reasoning');
  }
  return metadata;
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

function replayPrefix(input, content, prefix) {
  const messages = prefix.filter(item => item.type === 'message');
  if (!messages.length) {
    if (content) input.push({ role: 'assistant', content: inputContent(content) });
    input.push(...prefix);
    return;
  }
  const expected = messages.flatMap(item => item.content).map(part => {
    if (part.type === 'output_text') return part.text;
    if (part.type === 'refusal') return part.refusal;
    throw new Error(`Unsupported assistant message content: ${part.type}`);
  }).join('');
  if (content && typeof content !== 'string') throw new Error('Cannot replay this assistant message');
  let actual = content || '';
  while (actual.length < expected.length && input.at(-1)?.role === 'assistant' &&
         typeof input.at(-1).content === 'string') {
    actual = input.pop().content + actual;
  }
  // A reply continued after a rejected tool call reaches the host as one message, so it can
  // start with text that precedes the provider's own message.
  if (!actual.endsWith(expected)) throw new Error('Cannot replay the assistant message preceding this tool call');
  const earlier = actual.slice(0, actual.length - expected.length);
  if (earlier) input.push({ role: 'assistant', content: earlier });
  input.push(...prefix);
}

function inputFor(request, historyUpdates, updateRole) {
  const signatures = callSignatures(request);
  const originalCallIds = new Map();
  const input = [];
  for (const message of messagesFor(request, historyUpdates, updateRole)) {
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

// `cache` carries the prompt-cache key, the callable tools when `request.tools` is a stable
// superset, and a system-instruction update to append after the history.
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
  const input = inputFor(request, cache.historyUpdates, updateRole);
  if (cache.systemUpdate) input.push({ role: updateRole, content: cache.systemUpdate });
  const tools = toolFields(request, cache.allowedTools, Boolean(cache.preserveTools) || connection.authType === 'siwc');
  if (connection.authType === 'siwc') return subscriptionRequest(connection, input, effort, tools, cache.key, serviceTier);
  const payload = {
    model: connection.model,
    input,
    store: false,
    stream: true,
    // The AGY language server discards call IDs from tool results.
    parallel_tool_calls: false,
  };
  // Compatible gateways may reject OpenAI's optional request fields. Any encrypted reasoning
  // they return is still replayed with the corresponding tool call.
  if (openaiStyle) {
    payload.include = ['reasoning.encrypted_content'];
    if (cache.key && profile !== 'off') payload.prompt_cache_key = cache.key;
  }
  if (effort) payload.reasoning = { effort };
  if (request.generationConfig?.maxOutputTokens != null) {
    payload.max_output_tokens = request.generationConfig.maxOutputTokens;
  }
  return { ...payload, ...tools };
}

// The ChatGPT subscription endpoint rejects system-role items, an output-token limit and
// `prompt_cache_options` (tested 2026-11-26); reasoning replay and the single-call rule apply only
// when tools are sent. The system prompt goes in a leading developer message: from GPT-6.2 on,
// top-level `instructions` follow the input and are never cached.
function subscriptionRequest(connection, input, effort, tools, cacheKey, serviceTier) {
  if (input[0]?.role === 'system') input[0] = { ...input[0], role: 'developer' };
  const payload = { model: connection.model, input, store: false, stream: true };
  const tier = siwcRequestTier(serviceTier);
  if (tier) payload.service_tier = tier;
  if (effort) payload.reasoning = { effort };
  if (cacheKey) payload.prompt_cache_key = cacheKey;
  if (tools.tools) {
    payload.parallel_tool_calls = false;
    payload.include = ['reasoning.encrypted_content'];
  }
  return { ...payload, ...tools };
}

// OpenAI's own endpoints return only these item types and always encrypt reasoning. Other
// providers may add item types of their own and send plain reasoning, which cannot be
// replayed, so those items are left out of the history.
function toolParts(output, openai) {
  const parts = [];
  let prefix = [];
  for (const item of output) {
    if (item.type === 'reasoning' && !openai && !item.encrypted_content) continue;
    if (item.type === 'reasoning' || item.type === 'message') {
      prefix.push(item);
      continue;
    }
    if (item.type !== 'function_call') {
      if (!openai) continue;
      throw new Error(`Unsupported OpenAI output item: ${item.type}`);
    }
    if (!item.call_id || !item.name) throw new Error('The model returned an incomplete function call');
    const args = JSON.parse(item.arguments || '{}');
    if (!args || Array.isArray(args) || typeof args !== 'object') {
      throw new Error(`The model returned non-object arguments for tool ${item.name}`);
    }
    const part = { functionCall: { id: item.call_id, name: item.name, args } };
    part.thoughtSignature = signatureFor(item, prefix);
    prefix = [];
    parts.push(part);
  }
  return parts;
}

function cachedTokens(usage) {
  return usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ??
    usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens ?? usage.cached_tokens ?? 0;
}

function cacheWriteTokens(usage) {
  return usage?.input_tokens_details?.cache_write_tokens ?? usage?.input_tokens_details?.cache_creation_tokens ??
    usage?.prompt_tokens_details?.cache_write_tokens ?? usage?.cache_creation_input_tokens;
}

async function emitCompleted(response, onChunk, openai) {
  let parts = [];
  let reason;
  if (response.status === 'completed') {
    parts = toolParts(response.output || [], openai);
    reason = 'STOP';
  } else if (response.status === 'incomplete' && response.incomplete_details?.reason === 'max_output_tokens') {
    reason = 'MAX_TOKENS';
  } else if (response.status === 'incomplete' && response.incomplete_details?.reason === 'content_filter') {
    reason = 'SAFETY';
  } else {
    throw new Error(`The model response did not complete: ${response.incomplete_details?.reason || response.status}`);
  }
  await onChunk(responseChunk(parts, reason));
  const usage = response.usage;
  if (usage) {
    await onChunk({ usageMetadata: {
      promptTokenCount: usage.input_tokens,
      candidatesTokenCount: usage.output_tokens,
      totalTokenCount: usage.total_tokens,
      cachedContentTokenCount: cachedTokens(usage),
      thoughtsTokenCount: usage.output_tokens_details?.reasoning_tokens ?? 0,
    } });
  }
}

// Also returns subscription service-tier and cache-write metadata outside the Gemini stream.
async function generateResponses({ connection, request, signal, onChunk, reasoningEffort, serviceTier, cache }) {
  const isSiwc = connection?.authType === 'siwc';
  const openai = !isCompatible(connection);
  const url = (isSiwc ? SIWC_RESOURCE_URL : normalizeBaseUrl(connection?.baseUrl)) + '/responses';
  const payload = requestFor(connection, request, reasoningEffort, cache, serviceTier);
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream', ...clientHeaders(connection, cache?.session) };
  if (connection.apiKey) headers.authorization = `Bearer ${connection.apiKey}`;
  const response = await postStream(url, {
    method: 'POST', headers, body: JSON.stringify(payload), signal, redirect: 'error',
  });
  const formatError = isSiwc ? (body, status) => formatSiwcError(body, status, serviceTier) : undefined;
  if (!response.ok) throw await httpError(response, connection.apiKey, formatError);
  return consumeProviderStream(response, signal, connection.apiKey,
    () => readResponses(response, onChunk, { openai, isSiwc, formatError, apiKey: connection.apiKey }));
}

async function readResponses(response, onChunk, { openai, isSiwc, formatError, apiKey }) {
  let finished = false;
  let completed;
  for await (const data of sseData(response.body)) {
    if (data === '[DONE]') break;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      throw new Error('The model provider returned invalid stream data');
    }
    if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
      await onChunk(responseChunk([{ text: event.delta }]));
    } else if (event.type === 'response.reasoning_summary_text.delta' ||
               (!openai && event.type === 'response.reasoning_text.delta')) {
      await onChunk(responseChunk([{ text: event.delta, thought: true }]));
    } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      if (finished) throw new Error('The model returned multiple finish events');
      await emitCompleted(event.response, onChunk, openai);
      completed = event.response;
      finished = true;
    } else if (event.type === 'response.failed' || event.type === 'error') {
      const error = formatError ? formatError(event.response || event, response.status)
        : new Error('The model provider reported a response error');
      throw withProviderDetails(error, response, event, apiKey);
    }
  }
  if (!finished) throw new Error('The model stream ended before a finish event');
  const outcome = { cacheWriteTokens: cacheWriteTokens(completed.usage) };
  const actualTier = completed.service_tier;
  if (isSiwc && ['auto', 'default', 'flex', 'scale', 'fast', 'priority', 'ultrafast'].includes(actualTier)) {
    outcome.serviceTier = actualTier;
  }
  return outcome;
}

module.exports = { generateResponses, requestFor };
