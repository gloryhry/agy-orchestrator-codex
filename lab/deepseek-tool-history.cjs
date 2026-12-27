'use strict';

const { isDeepStrictEqual } = require('node:util');
const { usesResponses, usesAnthropic, usesGemini, isOfficialOpenAI, isDeepSeekModel } = require('./reasoning.cjs');
const { digest } = require('./prefix-shape.cjs');
const { chatReasoningSignatureFrom, upstreamModelParts } = require('./provider-wire.cjs');
const { signatureFrom, hasPlainReasoning } = require('./responses-output.cjs');
const { matchToolResults } = require('./tool-history.cjs');

const CONTINUE = '请根据以上工具结果继续完成任务。';
const MAX_CALLS = 4096;
const MAX_SCOPES = 256;

function trailingResults(contents, responses) {
  const results = [];
  const list = contents || [];
  let callIndex = list.length - 1;
  for (; callIndex >= 0; callIndex--) {
    const item = list[callIndex];
    const parts = item?.role === 'model' ? upstreamModelParts(item, responses) : item?.parts;
    if (item?.role === 'model' && !parts.length) continue;
    if (!parts?.length || !parts.every(part => part.functionResponse)) break;
    for (const part of parts) results.push(part.functionResponse);
  }
  return { results, callIndex };
}

function hasResponsesReasoning(part) {
  try {
    const metadata = signatureFrom(part.thoughtSignature, { allowPlainReasoning: true });
    if (!metadata || metadata.call.name !== part.functionCall.name) return false;
    if (!isDeepStrictEqual(JSON.parse(metadata.call.arguments || '{}'), JSON.parse(JSON.stringify(part.functionCall.args ?? {})))) return false;
    return metadata.prefix.some(item => item.type === 'reasoning' && (Boolean(item.encrypted_content) || hasPlainReasoning(item)));
  } catch {
    return false;
  }
}

// Mirror messagesFor: only consecutive identified call-only continuations
// extend a batch. A user turn, a result or new commentary ends it.
function trailingCalls(contents, index, count, responses) {
  const calls = [];
  for (; index >= 0 && calls.length <= count; index--) {
    const item = contents[index];
    if (item?.role !== 'model') break;
    const parts = upstreamModelParts(item, responses);
    if (!parts.length) continue;
    if (parts.some(part => part.functionResponse)) break;
    const batch = parts.filter(part => part.functionCall);
    if (!batch.length || (calls.length && batch.some(part => !part.functionCall.id))) break;
    calls.push(...batch);
    if (batch.length !== parts.length || batch.some(part => !part.functionCall.id)) break;
  }
  return calls;
}

function signedOwnBatch(contents, callIndex, results, responses) {
  if (!results.length || callIndex < 0) return false;
  const callParts = trailingCalls(contents, callIndex, results.length, responses);
  const hasReasoning = responses
    ? callParts.some(hasResponsesReasoning)
    : callParts.some(part => chatReasoningSignatureFrom(part.thoughtSignature));
  if (!callParts.length || !hasReasoning) return false;
  if (results.length !== callParts.length) return false;
  const calls = callParts.map(part => ({ hostId: part.functionCall.id, name: part.functionCall.name }));
  const matches = matchToolResults(calls, results);
  return new Set(matches.filter(Boolean)).size === calls.length;
}

function continueFromResults(request) {
  const turn = { role: 'user', parts: [{ text: CONTINUE }] };
  return { ...request, contents: [...request.contents, turn] };
}

function missingReasoning(error, status) {
  const message = error?.message || '';
  if (status !== 400) return false;
  return /\breasoning_(?:content|text)\b/i.test(message) &&
    /must be passed back|\bmissing\b|\bis required\b|must be provided|must be returned/i.test(message);
}

function isOfficialDeepSeek(connection) {
  try {
    const hostname = new URL(connection.baseUrl).hostname.toLowerCase();
    return hostname === 'api.deepseek.com' || hostname.endsWith('.deepseek.com');
  } catch {
    return false;
  }
}

// An executor can inherit a planner's results, but its gateway cannot resume the
// planner's private thinking state. Keep only bounded, scoped fingerprints.
function createDeepSeekToolHistory() {
  const issued = new Map();
  const requiredBridge = new Set();
  const rememberRequiredBridge = endpointKey => {
    requiredBridge.delete(endpointKey);
    requiredBridge.add(endpointKey);
    if (requiredBridge.size > MAX_SCOPES) requiredBridge.delete(requiredBridge.keys().next().value);
  };
  return (connection, request, effort, scope) => {
    if (effort === 'none' || connection.authType === 'siwc' || isOfficialOpenAI(connection) ||
        usesAnthropic(connection) || usesGemini(connection)) return;
    const deepSeek = isDeepSeekModel(connection.model);
    const responses = usesResponses(connection, request, effort);
    const endpointKey = digest(connection.id || '', connection.baseUrl || '', connection.model || '', responses ? 'responses' : 'chat');
    const proactive = (deepSeek && (!responses || isOfficialDeepSeek(connection))) || requiredBridge.has(endpointKey);
    const key = call => digest(scope, responses ? 'responses' : 'chat', call.id);
    const { results, callIndex } = trailingResults(request.contents, responses);
    // Third-party Responses relays often accept stateless function_call_output turns without
    // reasoning items; only bridge proactively when required or learned from a 400 refusal.
    const foreign = proactive && results.length > 0 && !signedOwnBatch(request.contents, callIndex, results, responses) &&
      results.some(result => {
        if (!result.id) return true;
        const nameHash = issued.get(key(result));
        return !nameHash || (result.name && nameHash !== digest(result.name));
      });
    return {
      request: foreign ? continueFromResults(request) : request,
      remember(chunk) {
        for (const candidate of chunk.candidates || []) {
          for (const { functionCall } of candidate.content?.parts || []) {
            if (!functionCall?.id) continue;
            const fingerprint = key(functionCall);
            issued.delete(fingerprint);
            issued.set(fingerprint, digest(functionCall.name));
            if (issued.size > MAX_CALLS) issued.delete(issued.keys().next().value);
          }
        }
      },
      recover(current, error, status) {
        // Only the unchanged first continuation can lose previously known state.
        if (current !== request || !results.length || !missingReasoning(error, status)) return;
        rememberRequiredBridge(endpointKey);
        return continueFromResults(request);
      },
    };
  };
}

module.exports = { createDeepSeekToolHistory };
