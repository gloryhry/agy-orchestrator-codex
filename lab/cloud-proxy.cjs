'use strict';

// Local pass-through in front of the Cloud Code endpoint used by the main language server.
// Requests are forwarded to the official endpoint unchanged. The inventory sees request and
// response bodies only to record their structure; header values are never passed to it.
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { Inventory, MAX_SAMPLE, decodeBody, modelOf } = require('./cloud-inventory.cjs');
const { readBody, MAX_BODY } = require('./http-body.cjs');

const GENERATE_PATH = '/v1internal:streamGenerateContent';
const CATALOGUE_PATH = '/v1internal:fetchAvailableModels';
const EXPERIMENTS_PATH = '/v1internal:listExperiments';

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
  incoming.on('end', () => {
    if (response.writableEnded || response.destroyed) return;
    const original = Buffer.concat(chunks);
    inventory.sampleResponse(request.method, request.url, original, incoming.headers);
    const headers = forwardedHeaders(incoming.rawHeaders, ['content-encoding', 'content-length']);
    let body;
    try {
      const decoded = decodeBody(original, incoming.headers['content-encoding'], MAX_BODY);
      body = Buffer.from(JSON.stringify(rewrite(JSON.parse(decoded.toString('utf8')))));
    } catch (error) {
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
    record(incoming.statusCode);
    response.writeHead(incoming.statusCode, incoming.statusMessage, [...headers, 'Content-Length', String(body.length)]);
    response.end(body);
  });
}

function forward({ upstream, agent, inventory }, request, response, body, model, rewrite) {
  // Only origin-form paths are accepted, so a request can never redirect the proxy to another host.
  const target = new URL(upstream.origin + request.url);
  const client = target.protocol === 'https:' ? https : http;
  let recorded = false;
  const record = status => {
    if (recorded) return;
    recorded = true;
    inventory.record({ method: request.method, url: request.url, model, status });
  };
  // Raw header arrays bypass Node's defaults, so Host and the body length are set explicitly.
  const headers = ['Host', target.host, ...forwardedHeaders(request.rawHeaders)];
  if (request.headers['content-length'] === undefined && body.length) headers.push('Content-Length', String(body.length));
  const outgoing = client.request(target, { method: request.method, agent, headers }, incoming => {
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
  });
  response.on('close', () => {
    if (!response.writableFinished) outgoing.destroy();
  });
  outgoing.on('error', error => {
    record('upstream-error');
    if (response.writableEnded || response.destroyed) return;
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: { code: 502, message: `Cloud endpoint unreachable: ${error.code || error.message}` } }));
  });
  outgoing.end(body);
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
// { matches(model), handle(envelope, response), rewriteCatalogue(catalogue), rewriteExperiments?(document) }.
async function startCloudProxy({ upstream, inventoryFile, external }) {
  const upstreamUrl = new URL(upstream);
  if (upstreamUrl.pathname !== '/' || upstreamUrl.search) throw new Error('Cloud endpoint must be an origin');
  const inventory = new Inventory(inventoryFile);
  const agent = new (upstreamUrl.protocol === 'https:' ? https : http).Agent({ keepAlive: true });
  const context = { upstream: upstreamUrl, agent, inventory };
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
    if (external && pathname === GENERATE_PATH && external.matches(model)) {
      // External generations never reach Google and are listed apart from Google traffic.
      inventory.outline('/agy-lab-external' + pathname, value.request?.contents);
      const result = await external.handle(value, response);
      if (result) inventory.externalCall('/agy-lab-external' + pathname, { ...result, model });
      inventory.record({ method: request.method, url: '/agy-lab-external' + pathname, model, status: response.statusCode });
      return;
    }
    if (body.length) inventory.sampleRequest(request.method, request.url, value);
    const rewrites = { [CATALOGUE_PATH]: external?.rewriteCatalogue, [EXPERIMENTS_PATH]: external?.rewriteExperiments };
    const rewrite = Object.hasOwn(rewrites, pathname) ? rewrites[pathname] : undefined;
    forward(context, request, response, body, model, rewrite);
  };
  const server = http.createServer(handle);
  // Generation responses are long-lived streams.
  server.requestTimeout = 0;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    inventory,
    // For other entry points (the SSH gate) that authenticate before handing over.
    handle,
    async close() {
      server.closeAllConnections();
      agent.destroy();
      await new Promise(resolve => server.close(resolve));
      inventory.close();
    },
  };
}

module.exports = { startCloudProxy, expectProbe };
