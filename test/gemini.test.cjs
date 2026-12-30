'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { geminiBaseUrl, geminiModelPath, requestFor } = require('../lab/gemini.cjs');
const { generate } = require('../lab/provider.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { probeChat } = require('../lab/chat-probe.cjs');
const { probeTools } = require('../lab/tool-probe.cjs');
const { screenReply } = require('../lab/unoffered-tools.cjs');
const { geminiSignatureFrom, geminiSignatureFor } = require('../lab/gemini-output.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

function sse(data) {
  return new Response(data, { headers: { 'content-type': 'text/event-stream' } });
}

test('normalizes Gemini URLs and model paths safely', () => {
  assert.equal(geminiBaseUrl('https://generativelanguage.googleapis.com'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(geminiBaseUrl('https://generativelanguage.googleapis.com/v1beta'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(geminiBaseUrl('https://generativelanguage.googleapis.com/v1'), 'https://generativelanguage.googleapis.com/v1');
  assert.equal(geminiBaseUrl('https://generativelanguage.googleapis.com/v1alpha/'), 'https://generativelanguage.googleapis.com/v1alpha');
  assert.equal(geminiBaseUrl('https://proxy.example/prefix'), 'https://proxy.example/prefix/v1beta');
  assert.equal(geminiModelPath('gemini-2.5-pro'), 'gemini-2.5-pro');
  assert.equal(geminiModelPath('models/gemini-3-flash'), 'gemini-3-flash');
  assert.equal(geminiModelPath('publishers/google/models/gemini-2.5-pro'), 'publishers/google/models/gemini-2.5-pro');
  assert.throws(() => geminiModelPath('../evil'), /Invalid model name/);
  assert.throws(() => geminiModelPath('models/..'), /Invalid model name/);
  assert.throws(() => geminiModelPath('a//b'), /Invalid model name/);
});

test('builds Gemini contents, tools, toolConfig, and thinking config for 2.5 and 3/4 models', () => {
  const connection25 = { model: 'gemini-2.5-pro', baseUrl: 'https://generativelanguage.googleapis.com', wireApi: 'gemini', apiKey: 'AIza-test' };
  const payload25 = requestFor(connection25, {
    systemInstruction: { parts: [{ text: 'Sys.' }] },
    contents: [
      { role: 'user', parts: [{ text: 'Hello' }, { inlineData: { mimeType: 'image/png', data: 'YWJj' } }] },
      { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'read_file', args: { path: 'a.ts' } } }] },
      { role: 'model', parts: [{ functionResponse: { id: 'call_1', name: 'read_file', response: { content: 'ok' } } }] },
      { role: 'user', parts: [{ text: 'Continue' }] },
    ],
    tools: [{ functionDeclarations: [
      { name: 'read_file', description: 'Read', parameters: { type: 'OBJECT', properties: { z: { type: 'STRING' }, a: { type: 'INTEGER' } } } },
      { name: 'search', parametersJsonSchema: { type: 'object', properties: { q: { type: 'string' } } } },
    ] }],
    generationConfig: { temperature: 0.3, topP: 0.8, maxOutputTokens: 2048, stopSequences: ['STOP'] },
  }, 'high');

  assert.deepEqual(payload25.systemInstruction, { parts: [{ text: 'Sys.' }] });
  assert.deepEqual(payload25.contents[0], {
    role: 'user', parts: [{ text: 'Hello' }, { inlineData: { mimeType: 'image/png', data: 'YWJj' } }],
  });
  assert.deepEqual(payload25.contents[1], {
    role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'a.ts' } } }],
  });
  assert.equal('id' in payload25.contents[1].parts[0].functionCall, false, 'Gemini v1beta rejects id in functionCall');
  assert.deepEqual(payload25.contents[2], {
    role: 'user', parts: [
      { functionResponse: { name: 'read_file', response: { content: 'ok' } } },
      { text: 'Continue' },
    ],
  });
  assert.equal('id' in payload25.contents[2].parts[0].functionResponse, false);
  assert.equal(payload25.contents.length, 3);
  assert.deepEqual(Object.keys(payload25.tools[0].functionDeclarations[0].parameters.properties), ['a', 'z']);
  assert.deepEqual(payload25.generationConfig, {
    temperature: 0.3, topP: 0.8, maxOutputTokens: 2048, stopSequences: ['STOP'],
    thinkingConfig: { thinkingBudget: 1024, includeThoughts: true },
  });
  assert.equal('thinkingLevel' in payload25.generationConfig.thinkingConfig, false);

  // Gemini 2.5 Flash supports thinkingBudget: 0 on 'none', while 2.5 Pro omits thinkingConfig.
  const flashNone = requestFor({ ...connection25, model: 'gemini-2.5-flash' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'none');
  assert.deepEqual(flashNone.generationConfig.thinkingConfig, { thinkingBudget: 0 });
  const proNone = requestFor(connection25, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'none');
  assert.equal(proNone.generationConfig, undefined);

  // Gemini 3 / 4 uses thinkingLevel, never thinkingBudget.
  const g3 = requestFor({ ...connection25, model: 'gemini-3.1-flash' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'minimal');
  assert.deepEqual(g3.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL', includeThoughts: true });
  assert.equal('thinkingBudget' in g3.generationConfig.thinkingConfig, false);

  const g4Neon = requestFor({ ...connection25, model: 'gemini-4-neon' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'xhigh');
  assert.deepEqual(g4Neon.generationConfig.thinkingConfig, { thinkingLevel: 'XHIGH', includeThoughts: true });
  const g4Carbon = requestFor({ ...connection25, model: 'gemini-4-carbon' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'max');
  assert.deepEqual(g4Carbon.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH', includeThoughts: true });

  // Gemini Helium supports all 5 levels including MINIMAL and XHIGH, and needs Gemini thought signatures.
  const heliumMin = requestFor({ ...connection25, model: 'gemini-helium' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'minimal');
  assert.deepEqual(heliumMin.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL', includeThoughts: true });
  const heliumXhigh = requestFor({ ...connection25, model: 'gemini-4-helium' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'xhigh');
  assert.deepEqual(heliumXhigh.generationConfig.thinkingConfig, { thinkingLevel: 'XHIGH', includeThoughts: true });

  // Gemini 3+ requires thoughtSignature on historical functionCall; missing signature uses placeholder.
  assert.equal(payload25.contents[1].parts[0].thoughtSignature, undefined, 'Gemini 2.5 does not get placeholder signature');
  const heliumReq = requestFor({ ...connection25, model: 'gemini-helium' }, {
    contents: [
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
      { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: 'done' } }] },
    ],
  }, 'medium');
  assert.equal(heliumReq.contents[1].parts[0].thoughtSignature, 'skip_thought_signature_validator');
  const g3Req = requestFor({ ...connection25, model: 'gemini-3-flash' }, {
    contents: [
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
      { role: 'model', parts: [{ functionResponse: { name: 'read_file', response: 'done' } }] },
    ],
  }, 'medium');
  assert.equal(g3Req.contents[1].parts[0].thoughtSignature, 'skip_thought_signature_validator');

  // Gemini rejects empty OBJECT parameters schema; omit it while keeping parametersJsonSchema.
  const toolReq = requestFor(connection25, {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    tools: [{ functionDeclarations: [
      { name: 'no_args', parameters: { type: 'OBJECT', properties: {} } },
      { name: 'with_args', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } } },
      { name: 'raw_schema', parametersJsonSchema: { type: 'object', properties: { q: { type: 'string' } } } },
    ] }],
  });
  assert.equal('parameters' in toolReq.tools[0].functionDeclarations[0], false);
  assert.ok(toolReq.tools[0].functionDeclarations[1].parameters);
  assert.deepEqual(toolReq.tools[0].functionDeclarations[2].parametersJsonSchema, { properties: { q: { type: 'string' } }, type: 'object' });

  // Gemini 2.5 Flash caps thinkingBudget at 24576; Gemini 3.0 Pro maps medium to HIGH while 3.1 Pro keeps MEDIUM.
  const flashMax = requestFor({ ...connection25, model: 'gemini-2.5-flash' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'max');
  assert.equal(flashMax.generationConfig.thinkingConfig.thinkingBudget, 24576);
  const g3Pro = requestFor({ ...connection25, model: 'gemini-3-pro' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'medium');
  assert.equal(g3Pro.generationConfig.thinkingConfig.thinkingLevel, 'HIGH');
  const g31Pro = requestFor({ ...connection25, model: 'gemini-3.1-pro' }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'medium');
  assert.equal(g31Pro.generationConfig.thinkingConfig.thinkingLevel, 'MEDIUM');
});

test('coordinates Gemini 2.5 fixed thinking budgets with the effective output limit', () => {
  const contents = [{ role: 'user', parts: [{ text: 'hi' }] }];
  const request = maxOutputTokens => ({ contents, generationConfig: { maxOutputTokens } });
  const pro = { model: 'gemini-2.5-pro', baseUrl: 'https://generativelanguage.googleapis.com', wireApi: 'gemini' };
  assert.equal(requestFor(pro, request(8192), 'high').generationConfig.thinkingConfig.thinkingBudget, 7168);
  assert.equal(requestFor(pro, request(2048), 'high').generationConfig.thinkingConfig.thinkingBudget, 1024);
  assert.equal(requestFor(pro, request(undefined), 'high').generationConfig.thinkingConfig.thinkingBudget, 24576);
  assert.deepEqual(requestFor(pro, request(1024), 'high').generationConfig.thinkingConfig,
    { thinkingBudget: 128, includeThoughts: true });
  assert.deepEqual(requestFor(pro, request(128), 'high').generationConfig.thinkingConfig, { includeThoughts: true });
  assert.deepEqual(requestFor({ ...pro, model: 'gemini-2.5-flash-lite' }, request(1024), 'high').generationConfig.thinkingConfig,
    { thinkingBudget: 512, includeThoughts: true });
  assert.equal(requestFor({ ...pro, model: 'gemini-2.5-flash-lite' }, request(2048), 'high').generationConfig.thinkingConfig.thinkingBudget, 1024);
  assert.deepEqual(requestFor({ ...pro, model: 'gemini-2.5-flash' }, request(2048), 'none').generationConfig.thinkingConfig,
    { thinkingBudget: 0 });
  const level = requestFor({ ...pro, model: 'gemini-3.1-flash' }, request(1024), 'high').generationConfig.thinkingConfig;
  assert.deepEqual(level, { thinkingLevel: 'HIGH', includeThoughts: true });
});

test('maps toolConfig modes legally without sending allowedFunctionNames on non-ANY modes', () => {
  const connection = { model: 'gemini-3-flash', baseUrl: 'https://generativelanguage.googleapis.com', wireApi: 'gemini' };
  const tools = [{ functionDeclarations: [{ name: 'read_file' }, { name: 'search' }] }];
  const anyReq = requestFor(connection, {
    contents: [{ role: 'user', parts: [{ text: 'x' }] }],
    tools,
    toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['read_file'] } },
  });
  assert.deepEqual(anyReq.toolConfig, { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['read_file'] } });

  // mode NONE ignores allowedFunctionNames and keeps declarations with mode NONE.
  const forcedNoneReq = requestFor(connection, {
    contents: [{ role: 'user', parts: [{ text: 'x' }] }],
    tools,
    toolConfig: { functionCallingConfig: { mode: 'NONE', allowedFunctionNames: ['read_file'] } },
  });
  assert.deepEqual(forcedNoneReq.toolConfig, { functionCallingConfig: { mode: 'NONE' } });
  assert.deepEqual(forcedNoneReq.tools[0].functionDeclarations.map(d => d.name), ['read_file', 'search']);

  const autoReq = requestFor(connection, {
    contents: [{ role: 'user', parts: [{ text: 'x' }] }],
    tools,
    toolConfig: { functionCallingConfig: { mode: 'AUTO', allowedFunctionNames: ['read_file'] } },
  });
  assert.deepEqual(autoReq.tools[0].functionDeclarations.map(d => d.name), ['read_file']);
  assert.deepEqual(autoReq.toolConfig, { functionCallingConfig: { mode: 'AUTO' } });
  assert.equal('allowedFunctionNames' in autoReq.toolConfig.functionCallingConfig, false);

  const noneReq = requestFor(connection, {
    contents: [{ role: 'user', parts: [{ text: 'x' }] }],
    tools,
    toolConfig: { functionCallingConfig: { mode: 'NONE' } },
  });
  assert.deepEqual(noneReq.toolConfig, { functionCallingConfig: { mode: 'NONE' } });
});

test('streams Gemini SSE text, thoughts, wrapped thoughtSignature, and usageMetadata', async context => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gemini-sig-'));
  context.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const store = new SignatureStore(path.join(tmp, 'sig.json'));
  const connection = { model: 'gemini-4-neon', baseUrl: 'https://generativelanguage.googleapis.com', wireApi: 'gemini', apiKey: 'AIza-secret' };
  const received = [];
  mockUpstream(context, (url, init) => {
    received.push({ url, headers: init.headers, payload: JSON.parse(init.body) });
    if (received.length === 1) {
      return sse([
        `data: ${JSON.stringify({ modelVersion: 'gemini-4-neon-001', responseId: 'resp_1', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Thinking...', thought: true, thoughtSignature: 'RAW_TS_1' }] } }] })}\n\n`,
        `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read_file', args: { path: 'a' } }, thoughtSignature: 'RAW_CALL_SIG' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, thoughtsTokenCount: 40, cachedContentTokenCount: 20, totalTokenCount: 100 } })}\n\n`,
        'data: [DONE]\n\n',
      ].join(''));
    }
    return sse([
      `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] })}\n\n`,
    ].join(''));
  });

  const chunks = [];
  const usageReports = [];
  await generate({
    connection,
    request: {
      contents: [{ role: 'user', parts: [{ text: 'Read' }] }],
      tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
    },
    reasoningEffort: 'high',
    cache: { session: 's1' },
    onChunk(c) { chunks.push(c); },
    onUsage(counts) { usageReports.push(counts); },
  });
  assert.equal(received[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse');
  assert.equal(received[0].headers['x-goog-api-key'], 'AIza-secret');
  assert.equal(received[0].headers.authorization, undefined);
  assert.equal(received[0].url.includes('key='), false);
  assert.deepEqual(received[0].payload.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH', includeThoughts: true });

  // Thought text is forwarded without raw thoughtSignature; tool call signature is wrapped and opaque to host.
  assert.deepEqual(chunks[0].candidates[0].content.parts, [{ text: 'Thinking...', thought: true }]);
  const callPart = chunks[1].candidates[0].content.parts[0];
  assert.deepEqual(callPart.functionCall, { id: 'c1', name: 'read_file', args: { path: 'a' } });
  assert.ok(callPart.thoughtSignature);
  assert.equal(geminiSignatureFrom(callPart.thoughtSignature), 'RAW_CALL_SIG');
  assert.equal(chunks[1].candidates[0].finishReason, 'STOP');
  assert.equal(chunks[1].modelVersion, 'gemini-4-neon-001');
  assert.equal(chunks[1].responseId, 'resp_1');
  assert.deepEqual(usageReports.at(-1), {
    promptTokenCount: 50, outputTokenCount: 50, totalTokenCount: 100, cachedContentTokenCount: 20, thoughtsTokenCount: 40,
  });

  // Replay restores raw thoughtSignature via SignatureStore; concealed host placeholder works too.
  const history = [
    { role: 'user', parts: [{ text: 'Read' }] },
    { role: 'model', parts: [callPart] },
    { role: 'model', parts: [{ functionResponse: { id: 'c1', name: 'read_file', response: { text: 'data' } } }] },
  ];
  const concealed = structuredClone(history);
  store.track({ connectionId: 'g1', sessionId: 's1' }, concealed).conceal([concealed[1].parts[0]]);
  assert.equal(concealed[1].parts[0].thoughtSignature, 'skip_thought_signature_validator');
  store.track({ connectionId: 'g1', sessionId: 's1' }, history);
  const follow = requestFor(connection, { contents: history }, 'high');
  assert.equal(follow.contents[1].parts[0].thoughtSignature, 'RAW_CALL_SIG');
  assert.equal('id' in follow.contents[1].parts[0].functionCall, false);
  assert.equal(follow.contents[2].role, 'user');
});

test('handles Gemini JSON array/object responses, usage trailer, safety block, errors, and probes', async context => {
  const connection = { model: 'gemini-3-flash', baseUrl: 'https://generativelanguage.googleapis.com', wireApi: 'gemini', apiKey: 'AIza-mykey123' };
  let mode = 'json-array';
  mockUpstream(context, (url, init) => {
    if (mode === 'json-array') {
      return new Response(JSON.stringify([
        { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Part 1 ' }] } }] },
        { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Part 2' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 } },
      ]), { headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'http-array-error') {
      return new Response(JSON.stringify([{
        error: { code: 400, message: 'Invalid key AIza-mykey123 payload', status: 'INVALID_ARGUMENT' },
      }]), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'stream-error') {
      return sse(`data: ${JSON.stringify({ error: { code: 503, message: 'Overloaded', status: 'UNAVAILABLE' } })}\n\n`);
    }
    if (mode === 'safety') {
      return sse(`data: ${JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } })}\n\n`);
    }
    if (mode === 'json-error') {
      return new Response(JSON.stringify({ error: { code: 503, message: 'Unavailable', status: 'UNAVAILABLE' } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (mode === 'done-only') {
      return sse('data: [DONE]\n\n');
    }
    if (mode === 'tools') {
      const payload = JSON.parse(init.body);
      const result = payload.contents.flatMap(c => c.parts || []).find(p => p.functionResponse);
      if (!result) {
        return sse(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { name: 'read_sample', args: {} } }] }, finishReason: 'STOP' }] })}\n\n`);
      }
      return sse(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: `Got ${result.functionResponse.response.content}` }] }, finishReason: 'STOP' }] })}\n\n`);
    }
    return sse([
      `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] })}\n\n`,
    ].join(''));
  });

  // JSON array response
  const jsonChunks = [];
  await generate({ connection, request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, onChunk(c) { jsonChunks.push(c); } });
  const candidateJson = jsonChunks.filter(c => c.candidates);
  assert.deepEqual(candidateJson.map(c => c.candidates[0].content.parts[0]?.text).filter(Boolean), ['Part 1 ', 'Part 2']);
  assert.equal(candidateJson.at(-1).candidates[0].finishReason, 'STOP');
  assert.equal(jsonChunks.at(-1).usageMetadata.promptTokenCount, 5);

  // Probe chat & tools
  mode = 'ok';
  assert.equal(await probeChat(connection), 'OK');
  mode = 'tools';
  assert.equal((await probeTools(connection)).ok, true);

  // Error formatting from single-element JSON array and redaction
  mode = 'http-array-error';
  await assert.rejects(
    generate({ connection, request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, onChunk() {} }),
    /HTTP 400.*INVALID_ARGUMENT.*已隐去/,
  );
  mode = 'stream-error';
  await assert.rejects(
    generate({ connection, request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, onChunk() {} }),
    err => err.transientStream === true && /HTTP 200/.test(err.message),
  );
  // JSON 200 error is not an SSE transient stream failure.
  mode = 'json-error';
  await assert.rejects(
    generate({ connection, request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, onChunk() {} }),
    err => err.transientStream !== true && /HTTP 200/.test(err.message),
  );
  // SSE [DONE] without any finishReason is not transient.
  mode = 'done-only';
  await assert.rejects(
    generate({ connection, request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, onChunk() {} }),
    err => err.transientStream !== true && /finish event/.test(err.message),
  );
  mode = 'safety';
  const safetyChunks = [];
  await generate({ connection, request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, onChunk(c) { safetyChunks.push(c); } });
  assert.equal(safetyChunks.at(-1).candidates[0].finishReason, 'SAFETY');
});

const { Readable } = require('node:stream');
const { readGemini } = require('../lab/gemini-output.cjs');
const { createIdleDeadline } = require('../lab/provider-transport.cjs');

function streamResponse(text, contentType = 'text/event-stream') {
  return new Response(Readable.toWeb(Readable.from([Buffer.from(text)])), { headers: { 'content-type': contentType } });
}

test('retries empty Gemini STOP when trailing usageMetadata is present and avoids emitting usage', async context => {
  let attempts = 0;
  const connection = { model: 'gemini-3-flash', baseUrl: 'https://generativelanguage.googleapis.com', wireApi: 'gemini', apiKey: 'AIza-test' };
  mockUpstream(context, () => {
    attempts++;
    if (attempts === 1) {
      return sse(`data: ${JSON.stringify({
        candidates: [{ index: 0, content: { role: 'model', parts: [] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0, totalTokenCount: 10 },
      })}\n\n`);
    }
    return sse(`data: ${JSON.stringify({
      candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Recovered' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 },
    })}\n\n`);
  });
  const chunks = [];
  const firstAttemptChunks = [];
  await generate({
    connection, request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    onChunk(c) { (attempts === 1 ? firstAttemptChunks : chunks).push(c); },
  });
  assert.equal(attempts, 2);
  assert.equal(firstAttemptChunks.length, 0, 'first empty attempt must not emit anything before retry');
  assert.deepEqual(chunks.find(c => c.candidates)?.candidates[0].content.parts, [{ text: 'Recovered' }]);
});

test('Gemini idle progress only advances when usage counters advance and recovers buffered usage trailers after finish', async () => {
  let progress = 0;
  const providerIdle = createIdleDeadline(60000);
  const origProgress = providerIdle.progress.bind(providerIdle);
  providerIdle.progress = () => { progress++; origProgress(); };
  const usageFrame = `data: ${JSON.stringify({ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } })}\n\n`;
  const body = [
    `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } })}\n\n`,
    usageFrame,
    usageFrame,
  ].join('');
  const chunks = [];
  await readGemini(streamResponse(body), c => chunks.push(c), { providerIdle });
  // Text(1) + finish(2) + first advancing usage(3); replayed trailing usage frames do not advance.
  assert.equal(progress, 3);
  assert.equal(chunks.filter(c => c.usageMetadata).length, 3, 'finish frame plus each trailing usage frame emits once');

  // Simulate a buffered usage-only SSE trailer recovered on disconnect after finish.
  const raw = `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hi' }] }, finishReason: 'STOP' }] })}\n\ndata: ${JSON.stringify({ usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 } })}`;
  let failed = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(raw)); },
    pull(controller) {
      if (!failed) {
        failed = true;
        controller.error(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
      }
    },
  });
  const recovered = [];
  await readGemini(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), c => recovered.push(c), {});
  assert.deepEqual(recovered.find(c => c.candidates)?.candidates[0].content.parts, [{ text: 'Hi' }]);
  assert.equal(recovered.at(-1).usageMetadata.promptTokenCount, 5);
});

test('carries Gemini thoughtSignature from a dropped leading tool call to the next kept call', () => {
  const reply = screenReply(new Set(['read_file']), { mayCorrect: false });
  const sig = Buffer.from('agy-gemini-thought-v1:RAW_GEMINI_SIG').toString('base64');
  const screened = reply.screen({
    candidates: [{
      index: 0,
      content: { role: 'model', parts: [
        { functionCall: { id: 'c1', name: 'exit_plan_mode', args: {} }, thoughtSignature: sig },
        { functionCall: { id: 'c2', name: 'read_file', args: {} } },
      ] },
      finishReason: 'STOP',
    }],
  });
  assert.equal(screened.candidates[0].content.parts.length, 1);
  assert.equal(geminiSignatureFrom(screened.candidates[0].content.parts[0].thoughtSignature), 'RAW_GEMINI_SIG');
});

test('places the Gemini 3+ placeholder on an unsigned first call without replacing a later signature', () => {
  const signature = geminiSignatureFor('RAW_SECOND_SIGNATURE');
  const history = [
    { role: 'user', parts: [{ text: 'Read both files' }] },
    { role: 'model', parts: [
      { functionCall: { id: 'a', name: 'read_file', args: { path: 'a.ts' } } },
      { functionCall: { id: 'b', name: 'read_file', args: { path: 'b.ts' } }, thoughtSignature: signature },
    ] },
    { role: 'model', parts: [
      { functionResponse: { id: 'b', name: 'read_file', response: { content: 'B' } } },
      { functionResponse: { id: 'a', name: 'read_file', response: { content: 'A' } } },
    ] },
  ];
  const connection = { model: 'gemini-3.1-pro', baseUrl: 'https://generativelanguage.googleapis.com', wireApi: 'gemini', apiKey: 'AIza-test' };
  const payload = requestFor(connection, { contents: structuredClone(history) }, 'high');
  const called = payload.contents[1].parts;
  assert.equal(called[0].thoughtSignature, 'skip_thought_signature_validator');
  assert.equal(called[1].thoughtSignature, 'RAW_SECOND_SIGNATURE');
  assert.equal('id' in called[0].functionCall, false);
  assert.equal('id' in called[1].functionCall, false);
  assert.deepEqual(payload.contents[2].parts.map(part => part.functionResponse.response.content), ['A', 'B'],
    'same-name results follow call order rather than arrival order');
  assert.deepEqual(payload.contents[2].parts.map(part => part.functionResponse.name), ['read_file', 'read_file']);

  const prefixed = requestFor({ ...connection, model: 'publishers/google/models/gemini-3.0-pro' }, {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }, { role: 'model', parts: [
      { functionCall: { id: 'only', name: 'read_file', args: {} } },
    ] }, { role: 'user', parts: [{ functionResponse: { id: 'only', name: 'read_file', response: {} } }] }],
  });
  assert.equal(prefixed.contents[1].parts[0].thoughtSignature, 'skip_thought_signature_validator');
  const legacy = requestFor({ ...connection, model: 'models/gemini-2.5-pro' }, {
    contents: structuredClone(history),
  });
  assert.equal(legacy.contents[1].parts[0].thoughtSignature, undefined);
  assert.deepEqual(legacy.contents[2].parts.map(part => part.functionResponse.response.content), ['A', 'B']);

});

test('rejects Gemini candidate payloads after a terminal finish and keeps usage-only trailers', async () => {
  const event = payload => `data: ${JSON.stringify(payload)}\n\n`;
  const read = async body => {
    const chunks = [];
    await readGemini(new Response(body, { headers: { 'content-type': 'text/event-stream' } }), chunk => chunks.push(chunk), {});
    return chunks;
  };
  const stopped = event({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }] });
  const leaked = event({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'after-stop' }] } }] });
  const usageOnly = event({ usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 } });
  const chunks = [];
  await assert.rejects(readGemini(new Response(stopped + leaked + usageOnly, { headers: { 'content-type': 'text/event-stream' } }),
    chunk => chunks.push(chunk), {}), /multiple finish events/);
  assert.doesNotMatch(JSON.stringify(chunks), /after-stop/);
  assert.ok(chunks.some(chunk => chunk.candidates?.[0]?.finishReason === 'STOP'));

  const safety = event({ candidates: [{ index: 0, content: { role: 'model', parts: [] }, finishReason: 'SAFETY' }] });
  const safetyLeaked = event({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'after-safety' }] } }] });
  const safetyChunks = [];
  await assert.rejects(readGemini(new Response(safety + safetyLeaked, { headers: { 'content-type': 'text/event-stream' } }),
    chunk => safetyChunks.push(chunk), {}), /multiple finish events/);
  assert.doesNotMatch(JSON.stringify(safetyChunks), /after-safety/);

  const accepted = await read(stopped + usageOnly);
  assert.equal(accepted.find(chunk => chunk.usageMetadata)?.usageMetadata.promptTokenCount, 7);
  assert.equal(accepted.filter(chunk => chunk.candidates?.[0]?.finishReason === 'STOP').length, 1);
});

test('Gemini retains separate reasoning and candidate counts across partial usage updates', async () => {
  const { readGemini } = require('../lab/gemini-output.cjs');
  const frames = [
    { usageMetadata: { thoughtsTokenCount: 12 } },
    { usageMetadata: { candidatesTokenCount: 4 }, candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] },
    { usageMetadata: { thoughtsTokenCount: 10 } },
    { usageMetadata: { candidatesTokenCount: 0 } },
  ];
  const chunks = [];
  const totals = [];
  await readGemini(sse(frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')),
    chunk => chunks.push(chunk), { onUsage: counts => totals.push(counts.outputTokenCount) });
  assert.deepEqual(totals, [12, 16, 14, 10]);
  assert.deepEqual(chunks.filter(chunk => chunk.usageMetadata).map(chunk => chunk.usageMetadata.candidatesTokenCount), [4, 4, 0]);
});
