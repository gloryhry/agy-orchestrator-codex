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
const WORKSPACE_WRITES = new Set([
  'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'write_file', 'edit_file',
]);
const twoPhase = 'This conversation runs in two phases, on two models, and each phase is a turn. ';
const executionMarker = 'This turn is an execution turn: you are the execution model';
const planner = twoPhase + 'This turn is a planning turn: you are the planning model ' +
  '(the strongest and most expensive one), and plan mode is on.';
const executor = twoPhase + executionMarker;

function turnPhase(request, allowed) {
  const text = plainSystemInstructionText(request.systemInstruction?.parts || []);
  if (!text) return;
  if (allowed?.has('exit_plan_mode') && text.includes(planner) && !text.includes(executionMarker)) return 'planning';
  if (allowed?.has('enter_plan_mode') && text.includes(executor)) return 'execution';
}

function isPlanningTurn(request, allowed) {
  return turnPhase(request, allowed) === 'planning';
}

const PLANNING_GUIDANCE = '\n\nWorkspace write tools are restricted only during this read-only planning step; ' +
  'the execution model has them after exit_plan_mode when permitted by the host. ' +
  'Plan normal file edits instead of shell workarounds. ' +
  'During planning, prefer read_file for reading source files (reading long files by line range), ' +
  'use rg for search and symbol lookup rather than concatenating multiple large files in one shell command, ' +
  'read any missing key sections on demand if command output is truncated, ' +
  'and include concrete file paths, symbol or function names, and exact edit locations in the handoff plan.';

// Narrow only this turn's permissions. Rewriting the cached declarations on
// every review invalidates the shared prefix even when the host tools are identical.
function restrictPlanningTools(request, allowed) {
  const allowedFunctionNames = [...allowed].filter(name => !WORKSPACE_WRITES.has(name));
  // The host can omit write declarations entirely. Explain the role boundary
  // independently of the tool catalogue, including on stateless requests.
  const instruction = request.systemInstruction;
  const systemInstruction = { ...instruction, parts: [...instruction.parts, { text: PLANNING_GUIDANCE }] };
  if (allowedFunctionNames.length === allowed.size) return { ...request, systemInstruction };
  const toolConfig = request.toolConfig || {};
  const functionCallingConfig = { ...toolConfig.functionCallingConfig, allowedFunctionNames };
  return { ...request, systemInstruction, toolConfig: { ...toolConfig, functionCallingConfig } };
}

function unavailableResult(part, planning) {
  const { id, name } = part.functionCall;
  const error = planning && WORKSPACE_WRITES.has(name)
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

const MAX_REPLAY_CHARS = 512 * 1024;
const MAX_REPLAY_PARTS = 4096;

function createReplayBuffer() {
  const parts = [];
  const rejected = [];
  const responses = [];
  let chars = 0;
  let overflow = false;

  function reserve(group) {
    for (const part of group) {
      chars += 64 + JSON.stringify(part).length;
      if (chars > MAX_REPLAY_CHARS) return false;
    }
    return true;
  }

  function push(next, answers = []) {
    if (overflow) return false;
    // Reserve the entire batch before cloning any calls. Include signatures,
    // serialized arguments and the local tool errors in the same budget.
    const count = parts.length + responses.length + next.length + answers.length;
    if (count > MAX_REPLAY_PARTS || !reserve(next) || !reserve(answers)) {
      overflow = true;
      parts.length = rejected.length = responses.length = 0;
      return false;
    }
    for (const part of structuredClone(next)) {
      parts.push(part);
      if (part.functionCall) rejected.push(part);
    }
    responses.push(...answers);
    return true;
  }

  return { parts, rejected, responses, push };
}

function safeCallIds(calls) {
  const ids = calls.map(({ functionCall }) => functionCall.id);
  return ids.every(id => typeof id === 'string' && id.length > 0) && new Set(ids).size === ids.length;
}

// Screens one reply stream. `screen` returns the chunk to forward, or undefined to hold it.
function screenReply(allowed, { mayCorrect = Boolean(allowed), phaseTools, planning, validator } = {}) {
  // Some native requests omit the tool table. Preserve that legacy behavior
  // for ordinary tools, but a phase transition always needs an explicit offer.
  const permits = name => allowed ? allowed.has(name) : name !== 'enter_plan_mode' && name !== 'exit_plan_mode';
  const replay = createReplayBuffer();
  const { rejected } = replay;
  let held = false;
  let forwardedTool = false;
  let dropped = 0;
  let blocked = false;
  let validationFailures = 0;
  let unofferedRejected = 0;

  return {
    rejected,
    get dropped() { return dropped; },
    get blocked() { return blocked; },
    get validationFailures() { return validationFailures; },
    get unofferedRejected() { return unofferedRejected; },
    screen(chunk) {
      if (blocked || held) return;
      const candidate = chunk.candidates?.[0];
      if (!candidate) return chunk;
      const parts = candidate.content?.parts || [];
      const unoffered = parts.filter(({ functionCall }) => {
        if (!functionCall) return false;
        const accepted = permits(functionCall.name);
        if (phaseTools) countPhaseTool(phaseTools, functionCall.name, accepted);
        return !accepted;
      });
      if (unoffered.length) {
        const kept = parts.filter(part => !unoffered.includes(part));
        if (kept.some(part => part.functionCall)) {
          if (mayCorrect) replay.push(kept.filter(part => !part.functionCall));
          forwardedTool = true;
          dropped += unoffered.length;
          return { ...chunk, candidates: [{ ...candidate, content: { ...candidate.content, parts: filterOfferedParts(parts, permits) } }] };
        }
        if (mayCorrect && replay.push(parts, unoffered.map(part => unavailableResult(part, planning)))) {
          unofferedRejected += unoffered.length;
        } else {
          dropped += unoffered.length;
          blocked = true;
        }
        return undefined;
      }
      const calls = parts.filter(part => part.functionCall);
      if (validator && calls.length && candidate.finishReason === 'STOP') {
        const outcomes = calls.map(({ functionCall }) => validator.validate(functionCall.name, functionCall.args));
        const invalid = outcomes.filter(outcome => outcome.status === 'invalid');
        validationFailures += invalid.length;
        if (invalid.length === calls.length && !forwardedTool && safeCallIds(calls)) {
          const answers = calls.map(({ functionCall: { id, name } }, index) => ({
            functionResponse: { id, name, response: { error: outcomes[index].message } },
          }));
          if (replay.push(parts, answers)) {
            held = true;
            return undefined;
          }
        }
      }
      if (!calls.length && (mayCorrect || (validator && !candidate.finishReason))) replay.push(parts);
      if (calls.length) forwardedTool = true;
      return chunk;
    },
    // The request that continues the reply after unoffered or invalid calls were answered.
    continued(request) {
      return {
        ...request,
        contents: [
          ...(request.contents || []),
          { role: 'model', parts: replay.parts },
          { role: 'user', parts: replay.responses },
        ],
      };
    },
  };
}

module.exports = { screenReply, turnPhase, isPlanningTurn, restrictPlanningTools };
