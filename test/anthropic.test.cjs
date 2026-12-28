'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { anthropicBaseUrl, ANTHROPIC_VERSION, requestFor } = require('../lab/anthropic.cjs');
const { generate } = require('../lab/provider.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { probeChat } = require('../lab/chat-probe.cjs');
const { probeTools } = require('../lab/tool-probe.cjs');
const { screenReply } = require('../lab/unoffered-tools.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { anthropicSignatureFrom } = require('../lab/anthropic-output.cjs');

function sse(events, done = false) {
  const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('') +
    (done ? 'data: [DONE]\n\n' : '');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function partition(s) {
  return sse([
    { type: 'message_start', message: { id: 'msg_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 1 } } },
    { type: 'ping' },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Plan first.' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_think_1' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello ' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'world' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } },
    { type: 'message_stop' },
  ]);
}

test('normalizes Anthropic endpoints and builds headers, caching, and role blocks', () => {
  assert.equal(anthropicBaseUrl('https://api.anthropic.com'), 'https://api.anthropic.com/v1');
  assert.equal(anthropicBaseUrl('https://api.anthropic.com/v1'), 'https://api.anthropic.com/v1');
  assert.equal(anthropicBaseUrl('https://api.anthropic.com/v1/'), 'https://api.anthropic.com/v1');
  assert.equal(anthropicBaseUrl('https://proxy.example/custom'), 'https://proxy.example/custom/v1');
  assert.equal(anthropicBaseUrl('https://proxy.example/custom/v1'), 'https://proxy.example/custom/v1');
  assert.equal(ANTHROPIC_VERSION, '2023-06-01');

  const connection = {
    model: 'claude-sonnet-4-5', baseUrl: 'https://api.anthropic.com', wireApi: 'anthropic', apiKey: 'sk-ant-test',
  };
  const payload = requestFor(connection, {
    systemInstruction: { parts: [{ text: 'Be concise.' }] },
    contents: [
      { role: 'user', parts: [{ text: 'Hi' }, { inlineData: { mimeType: 'image/png', data: 'YWJj' } }] },
      { role: 'model', parts: [{ text: '' }] },
      { role: 'model', parts: [{ functionCall: { id: 'call:bad/id', name: 'read_file', args: { path: 'a.ts' } } }] },
      { role: 'model', parts: [{ functionResponse: { id: 'call:bad/id', name: 'read_file', response: { text: 'ok' } } }] },
      { role: 'user', parts: [{ text: 'Next' }] },
    ],
    tools: [{ functionDeclarations: [
      { name: 'read_file', description: 'Read', parametersTx: undefined, parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } }, required: ['path'] } },
      { name: 'search', description: 'Search', parametersJsonSchema: { type: 'object', properties: { q: { type: 'string' } } } },
    ] }],
    generationConfig: { temperature: 0.4, topP: 0.9, maxOutputTokens: 1024, stopSequences: ['END'] },
  }, 'high');
  assert.equal(payload.model, 'claude-sonnet-4-5');
  assert.equal(payload.max_tokens, 1024);
  assert.equal(payload.stream, true);
  assert.equal(payload.temperature, 0.4);
  assert.equal(payload.top_p, undefined, 'Claude rejects temperature together with top_p');
  assert.deepEqual(payload.stop_sequences, ['END']);
  assert.deepEqual(payload.system[0], { type: 'text', text: 'Be concise.', cache_control: { type: 'ephemeral' } });
  assert.equal(payload.tools.length, 2);
  assert.deepEqual(payload.tools[0].input_schema.properties.path.type, 'string');
  assert.deepEqual(payload.tools[1].input_schema, { type: 'object', properties: { q: { type: 'string' } } });
  assert.deepEqual(payload.tools[1].cache_control, { type: 'ephemeral' });
  // Bad tool IDs sanitized, empty assistant text omitted, consecutive user turns merged.
  assert.match(payload.messages[0].content[0].text, /^Hi/);
  assert.equal(payload.messages[0].content[1].type, 'image');
  assert.equal(payload.messages[0].content[1].source.media_type, 'image/png');
  assert.equal(payload.messages[1].role, 'assistant');
  assert.equal(payload.messages[1].content[0].type, 'tool_use');
  assert.match(payload.messages[1].content[0].id, /^toolu_/);
  assert.equal(payload.messages[2].role, 'user');
  assert.equal(payload.messages[2].content[0].type, 'tool_result');
  assert.equal(payload.messages[2].content[0].tool_use_id, payload.messages[1].content[0].id);
  assert.equal(payload.messages[2].content[1].type, 'text');
  assert.equal(payload.messages[2].content[1].text, 'Next');
});

test('maps thinking effort for adaptive Claude and legacy budget Claude, and enforces tool_choice rules', () => {
  const base = { baseUrl: 'https://api.anthropic.com', wireApi: 'anthropic' };
  const adaptive = requestFor({ ...base, model: 'claude-sonnet-4-5' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'high');
  assert.deepEqual(adaptive.thinking, { type: 'enabled', budget_tokens: 24576 });
  assert.equal(adaptive.max_tokens, 64000);

  const claude47 = requestFor({ ...base, model: 'claude-sonnet-4-7' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'xhigh');
  assert.deepEqual(claude47.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(claude47.output_config, { effort: 'xhigh' });

  const claude46 = requestFor({ ...base, model: 'claude-opus-4-6' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'xhigh');
  assert.deepEqual(claude46.output_config, { effort: 'high' });
  assert.equal(claude46.max_tokens, 128000);

  const claude45Max = requestFor({ ...base, model: 'claude-sonnet-4-5' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'max');
  assert.equal(claude45Max.max_tokens, 64000);
  assert.deepEqual(claude45Max.thinking, { type: 'enabled', budget_tokens: 49152 });

  const claude41 = requestFor({ ...base, model: 'claude-opus-4-1' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'high');
  assert.equal(claude41.max_tokens, 32000);

  const claude35 = requestFor({ ...base, model: 'claude-3-5-sonnet-20241022' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
  assert.equal(claude35.max_tokens, 8192);

  const claude3 = requestFor({ ...base, model: 'claude-3-opus' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
  assert.equal(claude3.max_tokens, 4096);

  const request = {
    contents: [{ role: 'user', parts: [{ text: 'call tool' }] }],
    tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
    toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['read_file'] } },
  };
  const forced = requestFor({ ...base, model: 'claude-sonnet-4-7' }, request, 'high');
  assert.equal(forced.tool_choice.type, 'any');
  assert.equal(forced.thinking, undefined, 'Anthropic forbids thinking with forced tool_choice');

  const noneRequest = {
    ...request,
    toolConfig: { functionCallingConfig: { mode: 'NONE' } },
  };
  const none = requestFor({ ...base, model: 'claude-sonnet-4-7' }, noneRequest, 'high');
  assert.deepEqual(none.tool_choice, { type: 'none' });
  assert.equal('disable_parallel_tool_use' in none.tool_choice, false, 'Anthropic forbids disable_parallel_tool_use with none');
});

test('streams Anthropic SSE thinking, text, usage, and headers and preserves signature across turns', async context => {
  const sent = [];
  const store = new SignatureStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-anthropic-sig-')), 'sig.json'));
  const connection = { model: 'claude-sonnet-4-5', baseUrl: 'https://api.anthropic.com', wireApi: 'anthropic', apiKey: 'sk-ant-secret' };
  mockUpstream(context, async (url, init) => {
    sent.push({ url, headers: init.headers, payload: JSON.parse(init.body) });
    if (sent.length === 1) return partition();
    return sse([
      { type: 'message_start', message: { id: 'msg_2', model: 'claude-sonnet-4-5', usage: { input_tokens: 50, cache_read_input_tokens: 30, cache_creation_input_tokens: 10, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ]);
  });

  const firstReq = {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT' } }] }],
  };
  const chunks = [];
  const usageCalls = [];
  const phases = [];
  const outcome = await generate({
    connection, request: firstReq, reasoningEffort: 'low',
    onChunk(chunk) { chunks.push(chunk); },
    onUsage(counts, cacheWrite) { usageCalls.push({ counts, cacheWrite }); },
    onPhase(phase) { phases.push(phase); },
  });
  assert.equal(sent[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(sent[0].headers['x-api-key'], 'sk-ant-secret');
  assert.equal(sent[0].headers['anthropic-version'], '2023-06-01');
  assert.equal(sent[0].headers.authorization, undefined);
  assert.equal(sent[0].headers['user-agent'], 'agy-lab');
  const candidateChunks = chunks.filter(c => c.candidates);
  assert.deepEqual(candidateChunks.map(c => c.candidates[0].content.parts), [
    [{ text: 'Plan first.', thought: true }],
    [{ text: 'Hello ' }],
    [{ text: 'world' }],
    [],
  ]);
  assert.equal(candidateChunks.at(-1).candidates[0].finishReason, 'STOP');
  assert.equal(candidateChunks.at(-1).modelVersion, 'claude-sonnet-4-5');
  assert.equal(candidateChunks.at(-1).responseId, 'msg_1');
  assert.equal(chunks.at(-1).usageMetadata.promptTokenCount, 100);
  assert.equal(chunks.at(-1).usageMetadata.candidatesTokenCount, 12);
  assert.equal(usageCalls.at(-1).counts.promptTokenCount, 100);
  assert.equal(usageCalls.at(-1).counts.outputTokenCount, 12);
  assert.ok(phases.some(p => p.phase === 'thinking'));
  assert.ok(phases.some(p => p.phase === 'streaming'));
  assert.deepEqual(outcome, { cacheWriteTokens: undefined });
});

test('generates Anthropic tool calls, caches thinking prefixes, and replays them in follow-up turns', async context => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-anthropic-tools-'));
  context.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const store = new SignatureStore(path.join(tmp, 'sig.json'));
  const connection = { id: 'conn-a', model: 'claude-sonnet-4-7', baseUrl: 'https://api.anthropic.com', wireApi: 'anthropic', apiKey: 'sk-ant-secret' };
  const scopes = { connectionId: 'conn-a', sessionId: 'sess-1' };
  let toolPart;
  mockUpstream(context, () => sse([
    { type: 'message_start', message: { id: 'msg_t1', model: 'claude-sonnet-4-7', usage: { input_tokens: 20, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Need file.' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_tool_abc' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: '_end' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_123', name: 'read_file', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'README.md"}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } },
    { type: 'message_stop' },
  ]));
  const chunks = [];
  await generate({
    connection,
    request: { contents: [{ role: 'user', parts: [{ text: 'Read README' }] }], tools: [{ functionDeclarations: [{ name: 'read_file' }] }] },
    reasoningEffort: 'high',
    cache: { session: 'sess-1' },
    onChunk(chunk) { chunks.push(chunk); },
  });
  const calls = chunks.find(c => c.candidates && c.candidates[0].finishReason).candidates[0].content.parts;
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].functionCall, { id: 'toolu_123', name: 'read_file', args: { path: 'README.md' } });
  assert.ok(calls[0].thoughtSignature);
  toolPart = calls[0];

  // Tracking and replaying must re-create Anthropic thinking block before tool_use.
  const history = [
    { role: 'user', parts: [{ text: 'Read README' }] },
    { role: 'model', parts: [toolPart] },
    { role: 'user', parts: [{ functionResponse: { id: 'toolu_123', name: 'read_file', response: { content: 'hello' } } }] },
  ];
  const concealed = structuredClone(history);
  store.track(scopes, concealed).conceal([concealed[1].parts[0]]);
  assert.equal(concealed[1].parts[0].thoughtSignature, 'skip_thought_signature_validator');
  store.track(scopes, history);
  const follow = requestFor(connection, { contents: history }, 'high');
  assert.deepEqual(follow.messages[1].content[0], { type: 'thinking', thinking: 'Need file.', signature: 'sig_tool_abc_end' });
  assert.equal(follow.messages[1].content[1].type, 'tool_use');
  assert.equal(follow.messages[1].content[1].id, 'toolu_123');
  assert.equal(follow.messages[2].content[0].tool_use_id, 'toolu_123');
});

test('handles Anthropic JSON fallback, errors, ping idle behavior, and chat/tool probes', async context => {
  const connection = { model: 'claude-sonnet-4-7', baseUrl: 'https://api.anthropic.com', wireApi: 'anthropic', apiKey: 'sk-ant-test' };
  let mode = 'json';
  mockUpstream(context, (url, init) => {
    if (mode === 'json') {
      return new Response(JSON.stringify({
        id: 'msg_json', type: 'message', model: 'claude-sonnet-4-7', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'OK' }],
        usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 4, cache_creation_input_tokens: 3 },
      }), { headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'error') {
      return new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (mode === 'http-error') {
      return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'bad request sk-ant-test' } }), {
        status: 400, headers: { 'content-type': 'application/json', 'request-id': 'req_abc' },
      });
    }
    if (mode === 'ping') {
      return sse([
        { type: 'message_start', message: { id: 'mp', usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: 'ping' },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'OK' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ]);
    }
    if (mode === 'tools') {
      const payload = JSON.parse(init.body);
      const hasResult = payload.messages.some(m => (m.content || []).some(b => b.type === 'tool_result'));
      if (!hasResult) {
        return sse([
          { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 1, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_sample', input: {} } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
          { type: 'message_stop' },
        ]);
      }
      const sample = JSON.parse(payload.messages.flatMap(m => m.content || []).find(b => b.type === 'tool_result').content).content;
      return sse([
        { type: 'message_start', message: { id: 'm2', usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: `Got ${sample}` } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ]);
    }
    return sse([
      { type: 'message_start', message: { id: 'm2', usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ]);
  });

  assert.equal(await probeChat(connection), 'OK');
  mode = 'tools';
  const toolResult = await probeTools(connection);
  assert.equal(toolResult.ok, true);
  mode = 'ping';
  const pingChunks = [];
  await generate({
    connection,
    request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    onChunk(c) { pingChunks.push(c); },
  });
  const pingCandidates = pingChunks.filter(c => c.candidates);
  assert.equal(pingCandidates.length, 2);
  assert.equal(pingCandidates.at(-1).candidates[0].finishReason, 'STOP');
  mode = 'error';
  await assert.rejects(generate({ connection, request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, onChunk() {} }), /stream error/);
  mode = 'http-error';
  await assert.rejects(generate({ connection, request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, onChunk() {} }), /HTTP 400.*req_abc.*已隐去/);
});

test('transfers Anthropic thinking prefix from a dropped leading tool call to the next kept call', () => {
  const reply = screenReply(new Set(['read_file']), { mayCorrect: false });
  const prefixSig = Buffer.from('agy-anthropic-thinking-v1:' + JSON.stringify({
    prefix: [{ type: 'thinking', thinking: 'plan', signature: 'sig_1' }], callId: 'toolu_drop',
  })).toString('base64');
  const chunk = {
    candidates: [{
      index: 0,
      content: { role: 'model', parts: [
        { functionCall: { id: 'toolu_drop', name: 'exit_plan_mode', args: {} }, thoughtSignature: prefixSig },
        { functionCall: { id: 'toolu_keep', name: 'read_file', args: { path: 'a' } } },
      ] },
      finishReason: 'STOP',
    }],
  };
  const screened = reply.screen(chunk);
  const parts = screened.candidates[0].content.parts;
  assert.equal(parts.length, 1);
  assert.equal(parts[0].functionCall.name, 'read_file');
  const decoded = anthropicSignatureFrom(parts[0].thoughtSignature);
  assert.equal(decoded.prefix[0].signature, 'sig_1');
  assert.equal(decoded.callId, 'toolu_keep');
});

const { Readable } = require('node:stream');
const { readAnthropic, anthropicSignatureFor } = require('../lab/anthropic-output.cjs');
const { createIdleDeadline } = require('../lab/provider-transport.cjs');

function streamResponse(text, contentType = 'text/event-stream') {
  return new Response(Readable.toWeb(Readable.from([Buffer.from(text)])), { headers: { 'content-type': contentType } });
}

test('Anthropic ping does not advance idle progress, redacted_thinking round-trips, and cache breakpoints cap at 4', async () => {
  let progress = 0;
  const idle = createIdleDeadline(60000);
  const origProgress = idle.progress.bind(idle);
  idle.progress = () => { progress++; origProgress(); };
  const body = [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm1', model: 'claude-sonnet-4-7', usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`,
    `event: ping\ndata: ${JSON.stringify({ type: 'ping' })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
  ].join('');
  await readAnthropic(streamResponse(body), () => {}, { providerIdle: idle });
  // message_start(1) + content_block_start(2) + text_delta(3) + content_block_stop(4) + message_delta stop_reason(5) + usage(6) + message_stop(7); ping adds none.
  assert.equal(progress, 7);

  // redacted_thinking round-trips before tool_use and never receives cache_control.
  const redactedPrefix = [
    { type: 'thinking', thinking: 'plan', signature: 'sig_r' },
    { type: 'redacted_thinking', data: 'opaque_blob' },
  ];
  const sig = anthropicSignatureFor(redactedPrefix, 'toolu_r');
  const redactedPayload = requestFor(
    { model: 'claude-sonnet-4-7', baseUrl: 'https://api.anthropic.com', wireApi: 'anthropic' },
    {
      systemInstruction: { parts: [{ text: 'Sys' }] },
      contents: [
        { role: 'user', parts: [{ text: 'Turn 1' }] },
        { role: 'model', parts: [{ functionCall: { id: 'toolu_r', name: 'read_file', args: { path: 'a' } }, thoughtSignature: sig }] },
        { role: 'user', parts: [{ functionResponse: { id: 'toolu_r', name: 'read_file', response: { text: 'ok' } } }, { text: 'Turn 2' }] },
        { role: 'model', parts: [{ text: 'Answer 2' }] },
        { role: 'user', parts: [{ text: 'Turn 3' }] },
        { role: 'model', parts: [{ text: 'Answer 3' }] },
        { role: 'user', parts: [{ text: 'Turn 4' }] },
      ],
      tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { properties: { path: { type: 'STRING' } }, type: 'OBJECT' } }] }],
    },
    'high',
  );
  assert.deepEqual(redactedPayload.messages[1].content.slice(0, 2), redactedPrefix);
  assert.equal(redactedPayload.messages[1].content[0].cache_control, undefined);
  assert.equal(redactedPayload.messages[1].content[1].cache_control, undefined);
  // Rolling 4-breakpoint cache_control: 1 tool + 1 system + 2 latest user turns.
  const cacheCount = [
    ...(redactedPayload.tools || []).filter(t => t.cache_control),
    ...(redactedPayload.system || []).filter(b => b.cache_control),
    ...redactedPayload.messages.flatMap(m => m.content.filter(b => b.cache_control)),
  ].length;
  assert.equal(cacheCount, 4);
  assert.ok(redactedPayload.messages.at(-1).content[0].cache_control);
  // input_schema keys stay sorted alphabetically when type is added.
  assert.deepEqual(Object.keys(redactedPayload.tools[0].input_schema), ['properties', 'type']);

  // Explicit [DONE] without message_stop and JSON 200 errors are not transient.
  await assert.rejects(
    readAnthropic(streamResponse('data: [DONE]\n\n'), () => {}, {}),
    err => err.transientStream !== true && /finish event/.test(err.message),
  );
  await assert.rejects(
    readAnthropic(streamResponse(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), 'application/json'), () => {}, {}),
    err => err.transientStream !== true && /stream error/.test(err.message),
  );

  // Claude 3.5 / 3.0 output token limits align between native-models and anthropic adapter.
  const { variantsFor } = require('../lab/native-models.cjs');
  assert.equal(variantsFor({ id: 'c35', model: 'claude-3-5-sonnet', baseUrl: 'https://api.anthropic.com', wireApi: 'anthropic', contextTokens: 200000 })[0].outputTokens, 8192);
  assert.equal(variantsFor({ id: 'c30', model: 'claude-3-opus', baseUrl: 'https://api.anthropic.com', wireApi: 'anthropic', contextTokens: 200000 })[0].outputTokens, 4096);
});

test('defers Anthropic tool input validation until STOP and rejects explicit non-object inputs', async () => {
  const start = { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_cut', name: 'write_file', input: {} } };
  const partial = { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } };
  const stop = { type: 'content_block_stop', index: 0 };
  const sseMessage = stopReason => sse([
    { type: 'message_start', message: { id: 'msg_cut', usage: { input_tokens: 5, output_tokens: 1 } } },
    start, partial, stop,
    { type: 'message_delta', delta: { stop_reason: stopReason } },
    { type: 'message_stop' },
  ]);
  const truncated = [];
  await readAnthropic(sseMessage('max_tokens'), chunk => truncated.push(chunk), {});
  const finish = truncated.find(chunk => chunk.candidates);
  assert.equal(finish.candidates[0].finishReason, 'MAX_TOKENS');
  assert.deepEqual(finish.candidates[0].content.parts, []);
  assert.doesNotMatch(JSON.stringify(truncated), /functionCall/);

  const rejected = [];
  await assert.rejects(readAnthropic(sseMessage('tool_use'), chunk => rejected.push(chunk), {}),
    error => /invalid JSON arguments/.test(error.message) && error.code === 'MODEL_INVALID_TOOL_ARGUMENTS');
  assert.doesNotMatch(JSON.stringify(rejected), /functionCall/);

  for (const input of [null, [], 'not-an-object', 1, false]) {
    const json = new Response(JSON.stringify({
      type: 'message', model: 'claude-sonnet-4-7', stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'toolu_invalid', name: 'write_file', input }],
    }), { headers: { 'content-type': 'application/json' } });
    await assert.rejects(readAnthropic(json, () => assert.fail('invalid input must not emit'), {}),
      /non-object arguments/);
    const events = sse([
      { type: 'message_start', message: { id: 'msg_invalid', usage: { input_tokens: 5, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_invalid', name: 'write_file', input } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      { type: 'message_stop' },
    ]);
    await assert.rejects(readAnthropic(events, () => assert.fail('invalid input must not emit'), {}),
      /non-object arguments/);
  }

  const omitted = [];
  await readAnthropic(sse([
    { type: 'message_start', message: { id: 'msg_missing', usage: { input_tokens: 5, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_empty', name: 'read_file' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    { type: 'message_stop' },
  ]), chunk => omitted.push(chunk), {});
  assert.deepEqual(omitted.find(chunk => chunk.candidates).candidates[0].content.parts[0].functionCall.args, {});
});

test('Anthropic native requests honor an explicit cache-off profile', () => {
  const payload = requestFor({
    model: 'claude-test', baseUrl: 'https://anthropic.example.test/v1', cacheProfile: 'off',
  }, {
    systemInstruction: { parts: [{ text: 'Fixture system text' }] },
    contents: [{ role: 'user', parts: [{ text: 'Fixture user text' }] }],
  });
  assert.doesNotMatch(JSON.stringify(payload), /cache_control/);
});

test('caps Anthropic output and thinking at the discovered limit even with explicit generation settings', () => {
  const contents = [{ role: 'user', parts: [{ text: 'Hi' }] }];
  for (const model of ['claude-sonnet-4-6', 'custom']) {
    const connection = { model, providerOutputTokens: 8192 };
    for (const maxOutputTokens of [undefined, 4096, 32768]) {
      const payload = requestFor(connection, { contents, generationConfig: { maxOutputTokens } }, 'max');
      assert.equal(payload.max_tokens, maxOutputTokens === 4096 ? 4096 : 8192);
      if (model === 'custom') assert.equal(payload.thinking.budget_tokens, payload.max_tokens - 1024);
    }
  }
  const small = requestFor({ model: 'custom', providerOutputTokens: 1024 }, { contents }, 'high');
  assert.equal(small.max_tokens, 1024);
  assert.equal(small.thinking, undefined);
});

test('Anthropic shares the catalogue output budget even when the host omits maxOutputTokens', () => {
  const { variantsFor } = require('../lab/native-models.cjs');
  for (const providerOutputTokens of [undefined, 128000, 8192]) {
    const connection = { id: 'test', model: 'claude-sonnet-4-5', baseUrl: 'https://relay.example/v1',
      wireApi: 'anthropic', contextTokens: 64000, providerOutputTokens };
    const [variant] = variantsFor(connection);
    assert.equal(variant.outputTokens, providerOutputTokens === 8192 ? 8192 : 32000);
    for (const maxOutputTokens of [undefined, 96000, 4096]) {
      const payload = requestFor(connection, {
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens },
      }, 'max');
      assert.equal(payload.max_tokens, Math.min(variant.outputTokens, maxOutputTokens ?? Infinity));
      assert.ok(payload.thinking.budget_tokens < payload.max_tokens);
    }
  }
});
