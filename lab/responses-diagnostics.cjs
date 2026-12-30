'use strict';

function hasText(value) {
  return typeof value === 'string' && Boolean(value.trim());
}

function visibleKind(part) {
  if (part?.type === 'output_text' && hasText(part.text)) return 'text';
  if (part?.type === 'refusal' && hasText(part.refusal)) return 'refusal';
}

function messageParts(item) {
  return item?.type === 'message' && Array.isArray(item.content) ? item.content : [];
}

function describeOutput(output) {
  const items = Array.isArray(output) ? output : [];
  let shape = 'invalid';
  if (output == null) shape = 'missing';
  else if (Array.isArray(output)) shape = items.length ? 'list' : 'empty';

  const counts = { message: 0, text: 0, refusal: 0, tool: 0, reasoning: 0, other: 0 };
  for (const item of items) {
    switch (item?.type) {
      case 'message':
        counts.message++;
        for (const part of messageParts(item)) {
          const kind = visibleKind(part);
          if (kind) counts[kind]++;
        }
        break;
      case 'function_call': counts.tool++; break;
      case 'reasoning': counts.reasoning++; break;
      default: counts.other++;
    }
  }
  return { output_shape: shape, ...counts };
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 'unknown';
}

function validReasoningItem(item) {
  if (item?.type !== 'reasoning') return false;
  if (typeof item.encrypted_content === 'string' && hasText(item.encrypted_content)) return true;
  if (typeof item.reasoning_text === 'string' && hasText(item.reasoning_text)) return true;
  for (const field of ['content', 'summary', 'reasoning_text']) {
    if (!Array.isArray(item[field])) continue;
    if (item[field].some(part => typeof part === 'string' ? hasText(part) :
      hasText(part?.text) || hasText(part?.thinking))) return true;
  }
  return false;
}

function responseOutputDiagnostics() {
  const events = {
    visible_deltas: 0, blank_deltas: 0, visible_done_events: 0, tool_done_events: 0, reasoning_events: 0,
  };
  const evidence = { visible: false, reasoning: false, toolStarted: false };
  function observe(type, event) {
    // Stream counts describe events, not unique output: a part may occur in several done events.
    switch (type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        if (typeof event.delta === 'string') {
          if (hasText(event.delta)) {
            events.visible_deltas++;
            evidence.visible = true;
          } else events.blank_deltas++;
        }
        break;
      case 'response.output_text.done':
        if (hasText(event.text)) {
          events.visible_done_events++;
          evidence.visible = true;
        }
        break;
      case 'response.refusal.done':
        if (hasText(event.refusal)) {
          events.visible_done_events++;
          evidence.visible = true;
        }
        break;
      case 'response.content_part.added':
        if (visibleKind(event.part)) evidence.visible = true;
        break;
      case 'response.content_part.done':
        if (visibleKind(event.part)) {
          events.visible_done_events++;
          evidence.visible = true;
        }
        break;
      case 'response.output_item.done':
        if (event.item?.type === 'function_call') {
          events.tool_done_events++;
          evidence.toolStarted = true;
        } else if (event.item?.type === 'reasoning') {
          events.reasoning_events++;
          if (validReasoningItem(event.item)) evidence.reasoning = true;
        } else if (messageParts(event.item).some(visibleKind)) {
          events.visible_done_events++;
          evidence.visible = true;
        }
        break;
      case 'response.output_item.added':
        if (event.item?.type === 'reasoning') {
          events.reasoning_events++;
          if (validReasoningItem(event.item)) evidence.reasoning = true;
        } else if (event.item?.type === 'function_call') evidence.toolStarted = true;
        else if (messageParts(event.item).some(visibleKind)) evidence.visible = true;
        break;
      case 'response.reasoning_summary_part.added':
      case 'response.reasoning_summary_part.done':
        events.reasoning_events++;
        if (event.part?.type === 'summary_text' && hasText(event.part.text)) evidence.reasoning = true;
        break;
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        events.reasoning_events++;
        if (hasText(event.delta)) evidence.reasoning = true;
        break;
      case 'response.reasoning_summary_text.done':
      case 'response.reasoning_text.done':
        events.reasoning_events++;
        if (hasText(event.text)) evidence.reasoning = true;
        break;
      case 'response.function_call_arguments.delta':
        if (typeof event.delta === 'string' && event.delta.length) evidence.toolStarted = true;
        break;
      case 'response.function_call_arguments.done':
        if (typeof event.arguments === 'string' && event.arguments.length) evidence.toolStarted = true;
        break;
    }
  }
  function describe(output, usageCounts) {
    const fields = {
      ...describeOutput(output), ...events,
      output_tokens: tokenCount(usageCounts?.outputTokenCount),
      reasoning_tokens: tokenCount(usageCounts?.thoughtsTokenCount),
    };
    return Object.entries(fields).map(([label, value]) => `${label}=${value}`).join(';');
  }
  function snapshotEvidence() {
    return { ...evidence };
  }
  return { observe, describe, evidence: snapshotEvidence };
}

module.exports = { responseOutputDiagnostics };
