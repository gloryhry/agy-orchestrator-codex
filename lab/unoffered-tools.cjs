'use strict';

// Providers other than OpenAI have no `allowed_tools`, so a request with the stable tool list
// lets the model call a tool AGY did not offer at this step. Such a call never reaches the
// language server: Lab answers it with an error and asks the model to continue, within the
// same generation request.

function unavailableResult(part) {
  const { id, name } = part.functionCall;
  return { functionResponse: { id, name, response: { error: `Tool ${name} is not available at this step.` } } };
}

// Screens one reply stream. `screen` returns the chunk to forward, or undefined to hold it.
function screenReply(offered) {
  const said = [];
  const rejected = [];
  return {
    rejected,
    screen(chunk) {
      const candidate = chunk.candidates?.[0];
      if (!offered || !candidate) return chunk;
      const parts = candidate.content?.parts || [];
      const unoffered = parts.filter(part => part.functionCall && !offered.has(part.functionCall.name));
      const kept = parts.filter(part => !unoffered.includes(part));
      if (!unoffered.length || kept.some(part => part.functionCall)) {
        said.push(...structuredClone(kept.filter(part => !part.functionCall)));
        if (!unoffered.length) return chunk;
        return { ...chunk, candidates: [{ ...candidate, content: { ...candidate.content, parts: kept } }] };
      }
      // Only unoffered calls: the reply goes on after Lab's answer, so its finish is held.
      said.push(...structuredClone(kept));
      rejected.push(...structuredClone(unoffered));
      return undefined;
    },
    // The request that continues the reply after the unoffered calls were answered.
    continued(request) {
      return {
        ...request,
        contents: [
          ...(request.contents || []),
          { role: 'model', parts: [...said, ...rejected] },
          { role: 'user', parts: rejected.map(unavailableResult) },
        ],
      };
    },
  };
}

module.exports = { screenReply };
