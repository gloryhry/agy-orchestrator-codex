'use strict';

// Local pass-through in front of the Cloud Code endpoint used by the main language server.
// Requests are forwarded to the official endpoint unchanged. The inventory sees request and
// response bodies only to record their structure; header values are never passed to it.
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const { createProxyRequestPool } = require('./proxy-transport.cjs');
const { Inventory, MAX_SAMPLE, decodeBody, modelOf } = require('./cloud-inventory.cjs');
const { readBody, MAX_BODY } = require('./http-body.cjs');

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

function jsonBody(body, contentType) {
  if (!body.length || !/json/i.test(contentType || '')) return undefined;
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return undefined;
  }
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

async function forward({ upstream, transport, inventory }, request, response, body, model, rewrite) {
  // Only origin-form paths are accepted, so a request can never redirect the proxy to another host.
  const target = new URL(upstream.origin + request.url);
  let recorded = false;
  const record = status => {
    if (recorded) return;
    recorded = true;
    inventory.record({ method: request.method, url: request.url, model, status });
  };
  // Raw header arrays bypass Node's defaults, so Host and the body length are set explicitly.
  const headers = ['Host', target.host, ...forwardedHeaders(request.rawHeaders)];
  if (request.headers['content-length'] === undefined && body.length) headers.push('Content-Length', String(body.length));
  const controller = new AbortController();
  response.once('close', () => { if (!response.writableFinished) controller.abort(); });
  const onResponse = incoming => {
    incoming.on('error', () => {
      record('upstream-error');
      if (!response.destroyed && !response.writableEnded) response.destroy();
    });
    if (rewrite && incoming.statusCode === 200) {
      rewriteResponse(incoming, response, inventory, request, rewrite, record);
      return;
    }
    record(incoming.statusCode);
    response.writeHead(incoming.statusCode, incoming.statusMessage, forwardedHeaders(incoming.rawHeaders));
    if (inventory.wantsResponse(request.url)) collectResponse(incoming, inventory, request);
    incoming.pipe(response);
  };
  function onError(error) {
    record('upstream-error');
    if (response.writableEnded || response.destroyed) return;
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: { code: 502, message: `Cloud endpoint unreachable: ${error.code || error.message}` } }));
  }
  try {
    const outgoing = await transport.request(target, { method: request.method, headers, signal: controller.signal }, onResponse);
    outgoing.on('error', onError);
    outgoing.end(body);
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
// { matches(model), handle(envelope, response), rewriteCatalogue(catalogue),
//   rewriteExperiments?(document, fetchCatalogue) }.
async function startCloudProxy({ upstream, inventoryFile, external, resolveProxy, allowLoopback }) {
  const upstreamUrl = new URL(upstream);
  if (upstreamUrl.pathname !== '/' || upstreamUrl.search) throw new Error('Cloud endpoint must be an origin');
  const inventory = new Inventory(inventoryFile);
  const transport = createProxyRequestPool({ resolveProxy, allowLoopback });
  const context = { upstream: upstreamUrl, transport, inventory };
  const externalGenerations = new Map();

  async function serveExternal(method, url, model, value, response) {
    inventory.outline(url, value.request?.contents);
    const result = await external.handle(value, response);
    if (result) inventory.externalCall(url, { ...result, model });
    const aborted = result?.cancelled || (response.destroyed && !response.writableFinished);
    inventory.record({ method, url, model, status: aborted ? 'aborted' : response.statusCode });
  }

  const handle = async (request, response) => {
    if (probes.has(request.url)) {
      probes.get(request.url).arrived = true;
      probes.delete(request.url);
      response.writeHead(204);
      response.end();
      return;
    }
    let body;
    try {
      body = await readBody(request);
    } catch (error) {
      inventory.record({ method: request.method, url: request.url, status: 'rejected' });
      response.writeHead(413, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: { code: 413, message: error.message } }));
      return;
    }
    if (!request.url.startsWith('/') || request.url.startsWith('//')) {
      inventory.record({ method: request.method, url: '/', status: 'rejected' });
      response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: { code: 400, message: 'Only Cloud Code paths are forwarded' } }));
      return;
    }
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const value = jsonBody(body, request.headers['content-type']);
    const model = modelOf(value);
    if (external && pathname === GENERATE_PATH && external.matches(model, value)) {
      // External generations never reach Google and are listed apart from Google traffic.
      const generation = serveExternal(request.method, '/agy-lab-external' + pathname, model, value, response);
      externalGenerations.set(response, generation);
      try {
        await generation;
      } finally {
        externalGenerations.delete(response);
      }
      return;
    }
    if (body.length) inventory.sampleRequest(request.method, request.url, value);
    let rewrite;
    if (pathname === CATALOGUE_PATH) rewrite = external?.rewriteCatalogue;
    if (pathname === EXPERIMENTS_PATH && external?.rewriteExperiments) {
      rewrite = document => external.rewriteExperiments(document, () => fetchExperimentCatalogue(context, request, response, value));
    }
    await forward(context, request, response, body, model, rewrite);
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
