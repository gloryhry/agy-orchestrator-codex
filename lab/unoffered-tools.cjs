'use strict';

// Screen tool calls against this step even when the provider enforces its own tool list.
// Only the stable tool list's existing correction path can ask the model to continue.

const { signatureFor, signatureFrom } = require('./responses-output.cjs');
const { anthropicSignatureFor, anthropicSignatureFrom } = require('./anthropic-output.cjs');
const { geminiSignatureFrom, geminiSignatureFor } = require('./gemini-output.cjs');
const { plainSystemInstructionText, chatReasoningSignatureFor, chatReasoningSignatureFrom } = require('./provider-wire.cjs');

// The native plan_mode_gate checks these names even if the request declares them.
// An automatic review can change roles without an enter_plan_mode call. Inspect only
// the current host protocol, before prefix caching adds earlier instructions.
const workspaceWrites = new Set([
  'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'write_file', 'edit_file',
]);
const twoPhase = 'This conversation runs in two phases, on two models, and each phase is a turn. ';
const planner = twoPhase + 'This turn is a planning turn: you are the planning model ' +
  '(the strongest and most expensive one), and plan mode is on.';

function isPlanningTurn(request, allowed) {
  if (!allowed?.has('exit_plan_mode')) return false;
  const text = plainSystemInstructionText(request.systemInstruction?.parts || []);
  return Boolean(text?.includes(planner) && !text.includes('This turn is an execution turn: you are the execution model'));
}

// Narrow only this turn's permissions. Rewriting the cached declarations on
// every review invalidates the shared prefix even when the host tools are identical.
function restrictPlanningTools(request, allowed) {
  const allowedFunctionNames = [...allowed].filter(name => !workspaceWrites.has(name));
  if (allowedFunctionNames.length === allowed.size) return request;
  const toolConfig = request.toolConfig || {};
  const functionCallingConfig = { ...toolConfig.functionCallingConfig, allowedFunctionNames };
  return { ...request, toolConfig: { ...toolConfig, functionCallingConfig } };
}

function unavailableResult(part, planning) {
  const { id, name } = part.functionCall;
  const error = planning && workspaceWrites.has(name)
    ? 'This planning turn is read-only. Finish the plan and call exit_plan_mode to hand changes to the execution model.'
    : `Tool ${name} is not available at this step.`;
  return { functionResponse: { id, name, response: { error } } };
}

function rebaseSignature(partsValues) {
  const openai = [];
  const anthropic = [];
  const chat = [];
  let gemini;
  for (const signature of partsValues) {
    const openaiMeta = signatureFrom(signature, { allowPlainReasoning: true });
    if (openaiMeta?.prefix?.length) openai.push(...openaiMeta.prefix);
    const anthropicMeta = anthropicSignatureFrom(signature);
    if (anthropicMeta?.prefix?.length) anthropic.push(...anthropicMeta.prefix);
    const geminiSig = geminiSignatureFrom(signature);
    if (geminiSig) gemini = geminiSig;
    const chatReasoning = chatReasoningSignatureFrom(signature);
    if (chatReasoning) chat.push(chatReasoning);
  }
  return { openai, anthropic, gemini, chat };
}

// Preserves reasoning/message prefixes from dropped leading calls on the next kept call.
function filterOfferedParts(parts, permits) {
  const kept = [];
  const pending = { openai: [], anthropic: [], gemini: undefined, chat: [] };
  for (const part of parts) {
    if (part.functionCall && !permits(part.functionCall.name)) {
      const extra = rebaseSignature([part.thoughtSignature]);
      pending.openai.push(...extra.openai);
      pending.anthropic.push(...extra.anthropic);
      pending.chat.push(...extra.chat);
      if (extra.gemini) pending.gemini = extra.gemini;
      continue;
    }
    if (part.functionCall && (pending.openai.length || pending.anthropic.length || pending.gemini || pending.chat.length)) {
      const metadata = signatureFrom(part.thoughtSignature, { allowPlainReasoning: true });
      if (pending.openai.length) {
        const prefix = [...pending.openai, ...(metadata?.prefix || [])];
        if (metadata) {
          kept.push({ ...part, thoughtSignature: signatureFor(metadata.call, prefix, { allowPlainReasoning: true }) });
          pending.openai = [];
          continue;
        }
      }
      if (pending.anthropic.length) {
        const anthropicMeta = anthropicSignatureFrom(part.thoughtSignature);
        kept.push({
          ...part,
          thoughtSignature: anthropicSignatureFor(
            [...pending.anthropic, ...(anthropicMeta?.prefix || [])],
            anthropicMeta?.callId ?? part.functionCall.id,
          ),
        });
        pending.anthropic = [];
        continue;
      }
      if (pending.gemini) {
        const sig = geminiSignatureFrom(part.thoughtSignature);
        kept.push({ ...part, thoughtSignature: geminiSignatureFor(sig || pending.gemini) });
        pending.gemini = undefined;
        continue;
      }
      if (pending.chat.length) {
        const existing = chatReasoningSignatureFrom(part.thoughtSignature);
        const merged = [...pending.chat, ...(existing ? [existing] : [])].join('');
        kept.push({ ...part, thoughtSignature: chatReasoningSignatureFor(merged) });
        pending.chat = [];
        continue;
      }
    }
    kept.push(part);
  }
  return kept;
}

// Count only these known calls. The proxy can observe its own decision, not
// the native hook's state or whether the host actually ran an accepted call.
function countPhaseTool(counts, name, allowed) {
  let key;
  if (name === 'enter_plan_mode') key = allowed ? 'enter' : 'blockedEnter';
  else if (name === 'exit_plan_mode') key = allowed ? 'exit' : 'blockedExit';
  else if (name === 'edit_file') key = allowed ? 'edit' : 'blockedEdit';
  else return;
  counts[key] = (counts[key] ?? 0) + 1;
}

// Screens one reply stream. `screen` returns the chunk to forward, or undefined to hold it.
function screenReply(allowed, { mayCorrect = Boolean(allowed), phaseTools, planning } = {}) {
  // Some native requests omit the tool table. Preserve that legacy behavior
  // for ordinary tools, but a phase transition always needs an explicit offer.
  const permits = name => allowed ? allowed.has(name) : name !== 'enter_plan_mode' && name !== 'exit_plan_mode';
  const said = [];
  const rejected = [];
  let dropped = 0;
  let blocked = false;
  return {
    rejected,
    get dropped() { return dropped; },
    get blocked() { return blocked; },
    screen(chunk) {
      if (blocked) return;
      const candidate = chunk.candidates?.[0];
      if (!candidate) return chunk;
      const parts = candidate.content?.parts || [];
      const unoffered = parts.filter(({ functionCall }) => {
        if (!functionCall) return false;
        const accepted = permits(functionCall.name);
        if (phaseTools) countPhaseTool(phaseTools, functionCall.name, accepted);
        return !accepted;
      });
      if (!mayCorrect && !unoffered.length) return chunk;
      const kept = parts.filter(part => !unoffered.includes(part));
      if (!unoffered.length || kept.some(part => part.functionCall)) {
        if (mayCorrect) said.push(...structuredClone(kept.filter(part => !part.functionCall)));
        if (!unoffered.length) return chunk;
        dropped += unoffered.length;
        return { ...chunk, candidates: [{ ...candidate, content: { ...candidate.content, parts: filterOfferedParts(parts, permits) } }] };
      }
      // Chat usage can arrive after the tool finish. Let the provider reader
      // collect it without forwarding any more chunks or allowing a retry.
      if (!mayCorrect) {
        dropped += unoffered.length;
        blocked = true;
        return;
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
          { role: 'user', parts: rejected.map(part => unavailableResult(part, planning)) },
        ],
      };
    },
  };
}

module.exports = { screenReply, isPlanningTurn, restrictPlanningTools };
