'use strict';

// Local pass-through in front of the Cloud Code endpoint used by the main language server.
// Requests are forwarded to the official endpoint unchanged. The inventory sees request and
// response bodies only to record their structure; header values are never passed to it.
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const { createProxyRequestPool } = require('./proxy-transport.cjs');
const { Inventory, MAX_SAMPLE, decodeBody, modelOf } = require('./cloud-inventory.cjs');
const { readBody, MAX_BODY, MAX_REQUEST_BODY } = require('./http-body.cjs');

const GENERATE_PATH = '/v1internal:streamGenerateContent';
const CATALOGUE_PATH = '/v1internal:fetchAvailableModels';
const EXPERIMENTS_PATH = '/v1internal:listExperiments';
const CATALOGUE_TIMEOUT_MS = 5000;

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host',
]);

function forwardedHeaders(rawHeaders, dropped = []) {
  const headers = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase();
    if (!HOP_BY_HOP.has(name) && !dropped.includes(name)) headers.push(rawHeaders[i], rawHeaders[i + 1]);
  }
  return headers;
}

function isJson(contentType) {
  return /json/i.test(contentType || '');
}

function jsonBody(body, contentType) {
  if (!body.length || !isJson(contentType)) return undefined;
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return undefined;
  }
}

function canSkipExternalParse(body, external) {
  const prefix = external?.modelPrefix;
  // Only a Unicode escape can spell one of these ASCII characters without its literal byte.
  return body.length > MAX_SAMPLE && typeof prefix === 'string' && prefix.length > 0 &&
    !/[^A-Za-z0-9_.:-]/.test(prefix) && !body.includes(prefix) && !body.includes('\\u') &&
    (typeof external?.canSkipParse !== 'function' || external.canSkipParse(body));
}

function collectResponse(incoming, inventory, request) {
  const chunks = [];
  let size = 0;
  incoming.on('data', chunk => {
    size += chunk.length;
    if (size <= MAX_SAMPLE) chunks.push(chunk);
  });
  incoming.on('end', () => {
    if (size > MAX_SAMPLE) return;
    inventory.sampleResponse(request.method, request.url, Buffer.concat(chunks), incoming.headers);
  });
}

async function fetchExperimentCatalogue({ upstream, transport, inventory }, request, response, value) {
  const project = value?.project || value?.metadata?.duetProject;
  if (typeof project !== 'string' || !project) {
    throw Object.assign(new Error('Missing Cloud Code project'), { code: 'CLOUD_CATALOGUE_PROJECT_MISSING' });
  }

  const target = new URL(CATALOGUE_PATH, upstream);
  const body = JSON.stringify({ project });
  const headers = [
    'Host', target.host,
    ...forwardedHeaders(request.rawHeaders, ['content-type', 'content-encoding', 'content-length', 'x-goog-request-params']),
    'Content-Type', 'application/json', 'Content-Length', String(Buffer.byteLength(body)),
  ];
  const controller = new AbortController();
  const abort = () => controller.abort();
  response.once('close', abort);
  const deadline = AbortSignal.timeout(CATALOGUE_TIMEOUT_MS);
  const signal = AbortSignal.any([controller.signal, deadline]);
  let status = 'upstream-error';
  try {
    const incoming = await new Promise((resolve, reject) => {
      transport.request(target, { method: 'POST', headers, signal }, resolve).then(outgoing => {
        outgoing.on('error', reject);
        outgoing.end(body);
      }, reject);
    });
    status = incoming.statusCode;
    if (status !== 200) {
      incoming.destroy();
      throw Object.assign(new Error('Unexpected Cloud Code catalogue status'), { statusCode: status });
    }
    const original = await readBody(incoming);
    return JSON.parse(decodeBody(original, incoming.headers['content-encoding'], MAX_BODY).toString('utf8'));
  } catch (error) {
    if (deadline.aborted) throw deadline.reason;
    throw error;
  } finally {
    response.off('close', abort);
    inventory.record({ method: 'POST', url: CATALOGUE_PATH, status });
  }
}

// Sends a rewritten copy of a successful JSON response; the original bytes are still sampled.
function rewriteResponse(incoming, response, inventory, request, rewrite, record) {
  const chunks = [];
  let size = 0;
  function rejectOversizedResponse() {
    record(502);
    response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: { code: 502, message: 'Cloud response exceeds the proxy limit' } }));
  }
  incoming.on('data', chunk => {
    if (response.writableEnded || response.destroyed) return;
    size += chunk.length;
    if (size > MAX_BODY) {
      chunks.length = 0;
      rejectOversizedResponse();
      incoming.destroy();
      return;
    }
    chunks.push(chunk);
  });
  incoming.on('end', async () => {
    if (response.writableEnded || response.destroyed) return;
    const original = Buffer.concat(chunks);
    inventory.sampleResponse(request.method, request.url, original, incoming.headers);
    const headers = forwardedHeaders(incoming.rawHeaders, ['content-encoding', 'content-length']);
    let body;
    try {
      const decoded = decodeBody(original, incoming.headers['content-encoding'], MAX_BODY);
      body = Buffer.from(JSON.stringify(await rewrite(JSON.parse(decoded.toString('utf8')))));
    } catch (error) {
      if (response.writableEnded || response.destroyed) return;
      if (error.code === 'ERR_BUFFER_TOO_LARGE') {
        rejectOversizedResponse();
        return;
      }
      console.error('无法在云端响应中加入外部模型：', error.message);
      record(incoming.statusCode);
      response.writeHead(incoming.statusCode, incoming.statusMessage, forwardedHeaders(incoming.rawHeaders));
      response.end(original);
      return;
    }
    if (response.writableEnded || response.destroyed) return;
    record(incoming.statusCode);
    response.writeHead(incoming.statusCode, incoming.statusMessage, [...headers, 'Content-Length', String(body.length)]);
    response.end(body);
  });
}

function trackForward(inventory, request, streaming, { model, jsonParsingSkipped }) {
  const { method, url } = request;
  const contentType = request.headers['content-type'];
  let recorded = false;
  let done = !streaming;
  let pendingStatus;
  let chunks = streaming ? [] : undefined;
  let size = 0;

  function flush(status) {
    if (recorded) return;
    recorded = true;
    inventory.record({ method, url, model, status, jsonParsingSkipped });
  }
  function sample(chunk) {
    if (!chunks) return;
    size += chunk.length;
    if (size > MAX_SAMPLE) chunks = undefined;
    else chunks.push(chunk);
  }
  function finish(status) {
    if (!done) {
      done = true;
      request.off('data', sample);
      if (status === undefined && size) {
        if (chunks) {
          const value = jsonBody(Buffer.concat(chunks, size), contentType);
          model = modelOf(value);
          inventory.sampleRequest(method, url, value);
        } else {
          jsonParsingSkipped = isJson(contentType);
        }
      }
      chunks = undefined;
    }
    const finalStatus = pendingStatus ?? status;
    if (finalStatus !== undefined) flush(finalStatus);
  }
  function record(status) {
    // An upstream may respond before we finish sampling a small upload.
    if (done) flush(status);
    else pendingStatus ??= status;
  }
  return { sample, finish, record };
}

// Watches a generation stream without changing it: whether it carried data, ended on a
// complete line, and (for identity streams) whether any event or body was an error.
const ERROR_LINE = /^\s*(?:data:\s*)?\{\s*"error"\s*:/;
const MAX_LINE_SCAN = 4096;

function watchStream(incoming, scanText) {
  const state = { sawData: false, sawError: false, lastByte: 0 };
  let line = '';
  incoming.on('data', chunk => {
    if (!chunk.length) return;
    state.lastByte = chunk[chunk.length - 1];
    if (!state.sawData && /\S/.test(chunk.toString('latin1'))) state.sawData = true;
    if (!scanText || state.sawError) return;
    const text = line + chunk.toString('utf8');
    const parts = text.split(/\r?\n/);
    line = parts.pop().slice(0, MAX_LINE_SCAN);
    if (parts.some(part => ERROR_LINE.test(part)) || ERROR_LINE.test(line)) state.sawError = true;
  });
  return state;
}

// Reads a catalogue response passively, for context limits, while it is forwarded unchanged.
function observeResponse(incoming, observe) {
  const chunks = [];
  let size = 0;
  incoming.on('data', chunk => {
    size += chunk.length;
    if (size <= MAX_BODY) chunks.push(chunk);
  });
  incoming.once('end', () => {
    if (size > MAX_BODY || !incoming.complete) return;
    try {
      const body = decodeBody(Buffer.concat(chunks), incoming.headers['content-encoding'], MAX_BODY);
      observe(JSON.parse(body.toString('utf8')));
    } catch { /* Diagnostic observation must not break the catalogue response. */ }
  });
}

async function forward({ upstream, transport, inventory }, request, response, { body, model, jsonParsingSkipped, rewrite, observeCatalogue, nativeCompact }) {
  // Only origin-form paths are accepted, so a request can never redirect the proxy to another host.
  const target = new URL(upstream.origin + request.url);
  const streaming = body === undefined;
  const { record, sample, finish } = trackForward(inventory, request, streaming, { model, jsonParsingSkipped });
  // The local HTTP server has already handled Expect: 100-continue.
  const droppedHeaders = streaming ? ['expect'] : [];
  if (nativeCompact?.willTrigger) droppedHeaders.push('accept-encoding');
  const headers = ['Host', target.host, ...forwardedHeaders(request.rawHeaders, droppedHeaders)];
  if (streaming && request.headers['transfer-encoding']) headers.push('Transfer-Encoding', 'chunked');
  if (body?.length && request.headers['content-length'] === undefined) headers.push('Content-Length', String(body.length));
  const controller = new AbortController();
  let outgoing;
  let replied = false;

  function abortUpload() {
    if (streaming && outgoing) request.unpipe(outgoing);
    finish('aborted');
    controller.abort();
    outgoing?.destroy();
  }
  response.once('close', () => {
    if (!response.writableFinished || (streaming && !request.readableEnded)) abortUpload();
  });
  if (streaming) {
    request.once('aborted', abortUpload);
    request.once('error', abortUpload);
    request.once('close', () => finish(request.complete ? undefined : 'aborted'));
  }
  const onResponse = incoming => {
    replied = true;
    incoming.on('error', () => {
      finish('upstream-error');
      if (!response.destroyed && !response.writableEnded) response.destroy();
    });
    if (streaming && !request.readableEnded) response.setHeader('connection', 'close');
    if (rewrite && incoming.statusCode === 200) {
      rewriteResponse(incoming, response, inventory, request, rewrite, record);
      return;
    }
    if (observeCatalogue && incoming.statusCode === 200) observeResponse(incoming, observeCatalogue);
    const encoding = (incoming.headers['content-encoding'] || '').trim().toLowerCase();
    const plain = !encoding || encoding === 'identity';
    const isSse = /text\/event-stream/i.test(incoming.headers['content-type'] || '');
    const tracking = Boolean(nativeCompact?.onSuccess && incoming.statusCode === 200);
    const canAppendTrigger = Boolean(tracking && nativeCompact.willTrigger && isSse && plain);
    const stream = tracking ? watchStream(incoming, plain) : undefined;
    const succeeded = () => !controller.signal.aborted && incoming.complete && stream.sawData && !stream.sawError;
    record(incoming.statusCode);
    if (canAppendTrigger) {
      response.writeHead(incoming.statusCode, incoming.statusMessage, forwardedHeaders(incoming.rawHeaders, ['content-length']));
      if (inventory.wantsResponse(request.url)) collectResponse(incoming, inventory, request);
      incoming.pipe(response, { end: false });
      incoming.once('end', () => {
        if (response.writableEnded || response.destroyed || controller.signal.aborted) return;
        let trigger;
        if (succeeded()) {
          try { trigger = nativeCompact.onSuccess(); } catch { /* Count bookkeeping must not break model traffic. */ }
        }
        if (trigger?.triggerTokens) {
          if (stream.lastByte && stream.lastByte !== 0x0a) response.write('\r\n\r\n');
          const payload = { response: { usageMetadata: {
            promptTokenCount: trigger.triggerTokens, totalTokenCount: trigger.triggerTokens,
          } } };
          response.write(`data: ${JSON.stringify(payload)}\r\n\r\n`);
        }
        response.end();
      });
      return;
    }
    response.writeHead(incoming.statusCode, incoming.statusMessage, forwardedHeaders(incoming.rawHeaders));
    if (inventory.wantsResponse(request.url)) collectResponse(incoming, inventory, request);
    if (tracking) {
      incoming.once('end', () => {
        if (!succeeded()) return;
        try { nativeCompact.onSuccess(); } catch { /* Count bookkeeping must not break model traffic. */ }
      });
    }
    incoming.pipe(response);
  };
  function onError(error) {
    if (streaming && outgoing) request.unpipe(outgoing);
    // The upstream response stream owns errors after its headers arrive.
    if (streaming && replied) return;
    finish(controller.signal.aborted ? 'aborted' : 'upstream-error');
    if (response.writableEnded || response.destroyed) return;
    if (response.headersSent) {
      response.destroy();
      return;
    }
    if (streaming && !request.complete) response.setHeader('connection', 'close');
    response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: { code: 502, message: `Cloud endpoint unreachable: ${error.code || error.message}` } }));
  }
  try {
    outgoing = await transport.request(target, { method: request.method, headers, signal: controller.signal }, onResponse);
    outgoing.on('error', onError);
    if (controller.signal.aborted || response.destroyed || request.aborted) {
      abortUpload();
    } else if (!streaming) {
      outgoing.end(body);
    } else if (request.readableEnded) {
      finish();
      outgoing.end();
    } else {
      request.on('data', sample);
      request.once('end', () => finish());
      request.pipe(outgoing);
    }
  } catch (error) {
    onError(error);
  }
}

const probes = new Map();

function expectProbe() {
  const probePath = '/agy-lab-wsl-probe/' + randomUUID();
  const state = { arrived: false };
  probes.set(probePath, state);
  return {
    path: probePath,
    seen() {
      return state.arrived;
    },
    cancel() {
      probes.delete(probePath);
    },
  };
}

// `external` optionally serves generations for external models and extends the catalogue:
// { matches(model, value), handle(envelope, response), rewriteCatalogue(catalogue),
//   rewriteExperiments?(document, fetchCatalogue), modelPrefix?, canSkipParse?(body) }.
// `modelPrefix` must match a mandatory, literal ASCII prefix for every intercepted model.
async function startCloudProxy({
  upstream, inventoryFile, external, resolveProxy, allowLoopback, maxRequestBody = MAX_REQUEST_BODY,
}) {
  const upstreamUrl = new URL(upstream);
  if (upstreamUrl.pathname !== '/' || upstreamUrl.search) throw new Error('Cloud endpoint must be an origin');
  const inventory = new Inventory(inventoryFile);
  const transport = createProxyRequestPool({ resolveProxy, allowLoopback });
  const context = { upstream: upstreamUrl, transport, inventory };
  const externalGenerations = new Map();

  async function serveExternal(method, url, model, value, response) {
    inventory.outline(url, value.request?.contents);
    const result = await external.handle(value, response);
    if (result?.shape) inventory.externalCall(url, { ...result, model });
    // A Lab model ID must never reach Google, even when its Compact override fails.
    const isExternalModel = typeof external.modelPrefix === 'string' && external.modelPrefix.length > 0 &&
      typeof model === 'string' && model.startsWith(external.modelPrefix);
    if (result?.fallbackToUpstream && !isExternalModel && !response.headersSent && !response.destroyed) return 'fallback';
    const aborted = result?.cancelled || (response.destroyed && !response.writableFinished);
    inventory.record({ method, url, model, status: aborted ? 'aborted' : response.statusCode });
    return undefined;
  }

  const handle = async (request, response) => {
    if (probes.has(request.url)) {
      probes.get(request.url).arrived = true;
      probes.delete(request.url);
      response.writeHead(204);
      response.end();
      return;
    }
    if (!request.url.startsWith('/') || request.url.startsWith('//')) {
      inventory.record({ method: request.method, url: '/', status: 'rejected' });
      response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: { code: 400, message: 'Only Cloud Code paths are forwarded' } }));
      return;
    }
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const routesGeneration = Boolean(external && pathname === GENERATE_PATH);
    const rewritesExperiments = pathname === EXPERIMENTS_PATH && external?.rewriteExperiments;
    if (!routesGeneration && !rewritesExperiments) {
      const rewrite = pathname === CATALOGUE_PATH ? external?.rewriteCatalogue : undefined;
      const observeCatalogue = pathname === CATALOGUE_PATH && !rewrite ? external?.observeCatalogue : undefined;
      await forward(context, request, response, { rewrite, observeCatalogue });
      return;
    }
    let body;
    try {
      body = await readBody(request, maxRequestBody);
    } catch (error) {
      if (error.code === 'BODY_TOO_LARGE') {
        inventory.record({ method: request.method, url: request.url, status: 'rejected' });
        response.writeHead(413, { 'content-type': 'application/json; charset=utf-8', connection: 'close' });
        response.end(JSON.stringify({ error: { code: 413, message: error.message } }));
        return;
      }
      if (request.aborted || response.destroyed || response.writableEnded) {
        inventory.record({ method: request.method, url: request.url, status: 'aborted' });
        return;
      }
      throw error;
    }
    const skipLargeParse = routesGeneration && canSkipExternalParse(body, external);
    const contentType = request.headers['content-type'];
    const value = skipLargeParse ? undefined : jsonBody(body, contentType);
    const model = modelOf(value);
    if (routesGeneration && !skipLargeParse && external.matches(model, value)) {
      // External generations never reach Google and are listed apart from Google traffic.
      const generation = serveExternal(request.method, '/agy-lab-external' + pathname, model, value, response);
      externalGenerations.set(response, generation);
      let disposition;
      try {
        disposition = await generation;
      } finally {
        externalGenerations.delete(response);
      }
      if (disposition !== 'fallback') return;
    }
    if (body.length && body.length <= MAX_SAMPLE) inventory.sampleRequest(request.method, request.url, value);
    const rewrite = rewritesExperiments
      ? document => external.rewriteExperiments(document, () => fetchExperimentCatalogue(context, request, response, value))
      : undefined;
    const nativeCompact = routesGeneration && value ? external?.observeNativeGeneration?.(value) : undefined;
    await forward(context, request, response, {
      body, model, jsonParsingSkipped: skipLargeParse && isJson(contentType), rewrite, nativeCompact,
    });
  };
  let host;
  const server = http.createServer((request, response) => {
    // Web pages can reach loopback ports, directly or through DNS rebinding. Language servers
    // send no Origin and address the proxy by its own URL. The WSL probe has no Host header.
    if (!probes.has(request.url) && (request.headers.origin !== undefined || request.headers.host !== host)) {
      inventory.record({ method: request.method, url: '/', status: 'rejected' });
      response.writeHead(403, { 'content-type': 'application/json; charset=utf-8', connection: 'close' });
      response.end(JSON.stringify({ error: { code: 403, message: 'Only local language servers may use this proxy' } }));
      return undefined;
    }
    return handle(request, response).catch(error => {
      const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code)
        ? error.code : 'INTERNAL_ERROR';
      console.error(`[agy-lab] Local cloud proxy request failed (${code})`);
      if (response.writableEnded || response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: { code: 502, message: 'Local cloud proxy error' } }));
    });
  });
  // Generation responses are long-lived streams.
  server.requestTimeout = 0;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  host = `127.0.0.1:${server.address().port}`;
  return {
    url: `http://${host}`,
    inventory,
    // For other entry points (the SSH gate) that authenticate before handing over.
    handle,
    async close() {
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
        transport.destroy();
      });
      // The socket close aborts generation; wait for its final diagnostic before flushing.
      // Generations from the SSH gate may live on another HTTP server.
      for (const response of externalGenerations.keys()) response.destroy();
      try {
        await Promise.all(externalGenerations.values());
      } finally {
        inventory.close();
      }
    },
  };
}

module.exports = { startCloudProxy, expectProbe };
