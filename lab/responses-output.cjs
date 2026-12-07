'use strict';

const { usageTracker } = require('./provider-usage.cjs');

const { responseFrames, responseChunk } = require('./provider-wire.cjs');
const { withProviderDetails } = require('./model-provider-error.cjs');

const SIGNATURE_PREFIX = 'agy-openai-reasoning-v1:';
const DELTA_TYPES = new Map([
  ['response.output_text.delta', 'output_text'],
  ['response.refusal.delta', 'refusal'],
  ['response.reasoning_summary_text.delta', 'summary_text'],
  ['response.reasoning_text.delta', 'reasoning_text'],
]);
// Reports may be shared. Record protocol names only, never an arbitrary upstream string.
const REPORTABLE_EVENTS = new Set([
  ...DELTA_TYPES.keys(), 'error', 'response.created', 'response.queued', 'response.in_progress',
  'response.completed', 'response.incomplete', 'response.failed',
  'response.output_item.added', 'response.output_item.done', 'response.content_part.added',
  'response.content_part.done', 'response.output_text.done', 'response.refusal.done',
  'response.reasoning_summary_part.added', 'response.reasoning_summary_part.done',
  'response.reasoning_summary_text.done', 'response.reasoning_text.done',
  'response.function_call_arguments.delta', 'response.function_call_arguments.done',
]);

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
      throw new Error('The model returned an unsupported output item');
    }
    if (!item.call_id || !item.name) throw new Error('The model returned an incomplete function call');
    let args;
    try {
      args = JSON.parse(item.arguments || '{}');
    } catch {
      throw new Error('The model returned invalid JSON arguments for a tool call');
    }
    if (!args || Array.isArray(args) || typeof args !== 'object') {
      throw new Error('The model returned non-object arguments for a tool call');
    }
    const part = { functionCall: { id: item.call_id, name: item.name, args } };
    part.thoughtSignature = signatureFor(item, prefix);
    prefix = [];
    parts.push(part);
  }
  return parts;
}

function textPart(kind, text) {
  if (typeof text !== 'string') throw new Error('The model returned invalid text content');
  return kind === 'summary_text' || kind === 'reasoning_text' ? { text, thought: true } : { text };
}

function partKey(kind, outputIndex, partIndex) {
  // Compatible providers sometimes omit both indices from deltas.
  if (!Number.isInteger(outputIndex) || !Number.isInteger(partIndex)) return kind;
  return `${outputIndex}:${partIndex}:${kind}`;
}

// A complete JSON response has no deltas. Some streams also send text only in the final
// snapshot. Keep these chunks separate from tool calls so tool screening can forward the text.
function snapshotText(output, streamed, openai) {
  const parts = [];
  for (const [outputIndex, item] of output.entries()) {
    const wasStreamed = (kind, index) => streamed.has(kind) || streamed.has(partKey(kind, outputIndex, index));
    if (item.type === 'message') {
      for (const [index, part] of (item.content || []).entries()) {
        if (wasStreamed(part.type, index)) continue;
        if (part.type === 'output_text') parts.push(textPart(part.type, part.text));
        if (part.type === 'refusal') parts.push(textPart(part.type, part.refusal));
      }
    } else if (item.type === 'reasoning') {
      const summary = item.summary || [];
      const content = summary.length || openai ? summary : item.content || [];
      for (const [index, part] of content.entries()) {
        if (wasStreamed(part.type, index)) continue;
        if (part.type === 'summary_text' || (!openai && part.type === 'reasoning_text')) {
          parts.push(textPart(part.type, part.text));
        }
      }
    }
  }
  return parts;
}

async function emitCompleted(response, onChunk, { openai, isSiwc }, streamed, usage) {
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
    const status = ['queued', 'in_progress', 'incomplete', 'cancelled'].includes(response.status) ? response.status : 'unknown';
    throw new Error(`The model response did not complete: ${status}`);
  }
  const text = snapshotText(response.output || [], streamed, openai);
  if (text.length) await onChunk(responseChunk(text));
  await onChunk(responseChunk(parts, reason));
  if (usage) await onChunk({ usageMetadata: usage.metadata });
  const outcome = { cacheWriteTokens: usage?.cacheWriteTokens };
  if (isSiwc && ['auto', 'default', 'flex', 'scale', 'fast', 'priority', 'ultrafast'].includes(response.service_tier)) {
    outcome.serviceTier = response.service_tier;
  }
  return outcome;
}

function parseFrame({ data, format }) {
  try {
    const value = JSON.parse(data);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // JSON.parse errors may quote model text or tool arguments.
  }
  throw new Error(format === 'JSON' ? 'The model provider returned invalid JSON' : 'The model provider returned invalid stream data');
}

function emitPhase(type, event, onPhase) {
  if (!onPhase) return;
  if (type === 'response.output_item.added') {
    const item = event.item;
    if (item?.type === 'reasoning') onPhase({ phase: 'thinking' });
    else if (item?.type === 'function_call') onPhase({ phase: 'tool-args', toolName: item.name });
    else if (item?.type === 'message') onPhase({ phase: 'streaming' });
    return;
  }
  if (type === 'response.function_call_arguments.delta') onPhase({ phase: 'tool-args' });
  else if (type === 'response.reasoning_summary_part.added') onPhase({ phase: 'thinking' });
  else if (DELTA_TYPES.has(type)) {
    const part = DELTA_TYPES.get(type);
    onPhase({ phase: part === 'summary_text' || part === 'reasoning_text' ? 'thinking' : 'streaming' });
  }
}

async function emitDelta(type, event, onChunk, openai, streamed) {
  const kind = DELTA_TYPES.get(type);
  if (!kind || (openai && kind === 'reasoning_text')) return;
  const part = textPart(kind, event.delta);
  const index = kind === 'summary_text' ? event.summary_index : event.content_index;
  if (part.text) streamed.add(partKey(kind, event.output_index, index));
  await onChunk(responseChunk([part]));
}

async function readResponses(response, onChunk, options) {
  const { openai, formatError, apiKey, signal } = options;
  const streamed = new Set();
  const observeUsage = usageTracker(options.onUsage);
  let format;
  let lastEvent = 'none';
  let end = 'EOF';
  let usage;
  let problem;
  try {
    for await (const frame of responseFrames(response)) {
      format = frame.format;
      if (format === 'SSE' && frame.data === '[DONE]') {
        end = '[DONE]';
        break;
      }
      end = 'invalid_data';
      const event = parseFrame(frame);
      const type = event.type ?? frame.event ?? (event.error ? 'error' : undefined);
      const snapshot = event.response ?? event;
      usage = observeUsage(snapshot.usage) ?? usage;
      if (format === 'SSE') lastEvent = REPORTABLE_EVENTS.has(type) ? type : 'unknown';
      if (snapshot.error || event.error || type === 'response.failed' || type === 'error' ||
          (format === 'JSON' && snapshot.status === 'failed')) {
        end = 'provider_error';
        problem = event;
        throw formatError ? formatError(event.error ? event : snapshot, response.status)
          : new Error('The model provider reported a response error');
      }
      if (format === 'JSON' || type === 'response.completed' || type === 'response.incomplete') {
        if ((format === 'JSON' || snapshot.output != null) && !Array.isArray(snapshot.output)) {
          throw new Error('The model provider returned a response without a valid output list');
        }
        // A valid terminal snapshot is authoritative even if the transport stays open or drops next.
        return await emitCompleted(snapshot, onChunk, options, streamed, usage);
      }
      emitPhase(type, event, options.onPhase);
      await emitDelta(type, event, onChunk, openai, streamed);
      end = 'read_error';
    }
    format ??= 'SSE';
    if (end !== '[DONE]') end = 'EOF';
    throw new Error('The model stream ended before a finish event');
  } catch (error) {
    if (signal?.aborted || !format) throw error;
    const details = [`format=${format}`];
    if (format === 'SSE') details.push(`last_event=${lastEvent}`);
    details.push(`end=${end}`);
    throw withProviderDetails(error, response, problem, apiKey, details);
  }
}

module.exports = { readResponses, signatureFrom };
