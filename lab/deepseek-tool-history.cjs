'use strict';

const { usesResponses, usesAnthropic, usesGemini } = require('./reasoning.cjs');
const { digest } = require('./prefix-shape.cjs');

const CONTINUE = '请根据以上工具结果继续完成任务。';
const MAX_CALLS = 4096;

function trailingResults(contents) {
  const results = [];
  for (let i = (contents?.length || 0) - 1; i >= 0; i--) {
    const parts = contents[i].parts;
    if (!parts?.length || !parts.every(part => part.functionResponse)) break;
    for (const part of parts) results.push(part.functionResponse);
  }
  return results;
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

// An executor can inherit a planner's results, but its gateway cannot resume the
// planner's private thinking state. Keep only bounded, scoped fingerprints.
function createDeepSeekToolHistory() {
  const issued = new Map();
  return (connection, request, effort, scope) => {
    if (effort === 'none' || !/(?:^|[/:.])deepseek(?:[-_.:]|v?\d|$)/i.test(connection.model) ||
        usesResponses(connection, request, effort) || usesAnthropic(connection) || usesGemini(connection)) return;
    const key = call => digest(scope, call.id);
    const results = trailingResults(request.contents);
    const foreign = results.some(result => {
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
        return continueFromResults(request);
      },
    };
  };
}

module.exports = { createDeepSeekToolHistory };
