'use strict';

const { isDeepStrictEqual } = require('node:util');
const { usesResponses, usesAnthropic, usesGemini, isOfficialOpenAI, isDeepSeekModel } = require('./reasoning.cjs');
const { digest } = require('./prefix-shape.cjs');
const { chatReasoningSignatureFrom } = require('./provider-wire.cjs');
const { signatureFrom, hasPlainReasoning } = require('./responses-output.cjs');
const { matchToolResults } = require('./tool-history.cjs');

const CONTINUE = '请根据以上工具结果继续完成任务。';
const MAX_CALLS = 4096;
const MAX_SCOPES = 256;

function trailingResults(contents) {
  const results = [];
  const list = contents || [];
  let callIndex = list.length - 1;
  for (; callIndex >= 0; callIndex--) {
    const parts = list[callIndex]?.parts;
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

function signedOwnBatch(contents, callIndex, results, responses) {
  if (!results.length || callIndex < 0) return false;
  const assistant = contents[callIndex];
  const parts = assistant?.parts;
  if (assistant?.role !== 'model' || !Array.isArray(parts) || parts.some(part => part.functionResponse)) return false;
  const callParts = parts.filter(part => part.functionCall);
  const hasReasoning = responses
    ? callParts.some(hasResponsesReasoning)
    : callParts.some(part => chatReasoningSignatureFrom(part.thoughtSignature));
  if (!callParts.length || !hasReasoning) return false;
  if (results.length !== callParts.length) return false;
  const calls = callParts.map(part => ({ hostId: part.functionCall.id, name: part.functionCall.name }));
  const matches = matchToolResults(calls, results);
  return matches.every(Boolean) && new Set(matches).size === calls.length;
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
    const { results, callIndex } = trailingResults(request.contents);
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
