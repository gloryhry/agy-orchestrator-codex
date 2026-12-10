'use strict';

const { timingSafeEqual } = require('node:crypto');
const { readBody, MAX_REQUEST_BODY } = require('./http-body.cjs');
const { cliConversationId } = require('./cli-session.cjs');
const { resolveVariant, variantsFor } = require('./native-models.cjs');
const { CLI_SIGNATURE_PREFIX, PLACEHOLDER_SIGNATURE } = require('./native-signatures.cjs');

const STREAM_PATH = /^\/v1beta\/models\/(?:(?:127\.0\.0\.1|localhost)(?::\d+)?\/models\/)?(agy-ext-[a-z0-9-]+):streamGenerateContent$/;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function reply(response, status, message, extraHeaders) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
  response.end(JSON.stringify({ error: { code: status, message } }));
}

function matchesToken(value, token) {
  const incoming = Buffer.from(typeof value === 'string' ? value : '');
  return incoming.length === token.length && timingSafeEqual(incoming, token);
}

function requestStatus(response, streamFailed) {
  if (streamFailed) return 'stream-error';
  if (response.destroyed && !response.writableFinished) return 'aborted';
  return response.statusCode;
}

// This endpoint only accepts Lab's local capability key; provider credentials are resolved
// by the existing native route and do not come from the caller's request headers.
function createCliHandler({ route, listConnections, token, appDataDir, inventory, maxRequestBody = MAX_REQUEST_BODY }) {
  const accessKey = Buffer.from(token);
  if (!accessKey.length) throw new Error('CLI access key is required');

  async function handle(request, response, observed) {
    if (!LOOPBACK.has(request.socket.remoteAddress) || request.headers.authorization ||
        request.headers['proxy-authorization'] || !matchesToken(request.headers['x-goog-api-key'], accessKey)) {
      return reply(response, 401, 'CLI access denied');
    }

    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (request.method === 'GET' && pathname === '/models') {
      observed.url = '/models';
      const models = listConnections().flatMap(variantsFor)
        .map(({ id, label, contextTokens }) => ({ id, label, contextTokens }));
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ models }));
      return;
    }

    const match = request.method === 'POST' && STREAM_PATH.exec(pathname);
    if (!match || !resolveVariant(match[1], listConnections())) {
      return reply(response, 404, 'Unknown CLI model or request');
    }
    const [, model] = match;
    // The native CLI may embed a loopback address in the model name. Only record the Lab model ID.
    observed.url = `/agy-lab-external/v1beta/models/${model}:streamGenerateContent`;
    observed.model = model;
    let body;
    try {
      body = await readBody(request, maxRequestBody);
    } catch (error) {
      if (error.code === 'BODY_TOO_LARGE') {
        return reply(response, 413, error.message, { connection: 'close' });
      }
      if (request.aborted || response.destroyed || response.writableEnded) return;
      throw error;
    }
    let generation;
    try {
      generation = JSON.parse(body);
    } catch {
      return reply(response, 400, 'Invalid JSON request');
    }
    if (!generation || typeof generation !== 'object' || Array.isArray(generation) ||
        !Array.isArray(generation.contents) ||
        generation.contents.some(content => !content || typeof content !== 'object' ||
          !Array.isArray(content.parts) || content.parts.some(part =>
            !part || typeof part !== 'object' || Array.isArray(part) ||
            (part.thoughtSignature !== undefined && typeof part.thoughtSignature !== 'string')))) {
      return reply(response, 400, 'Invalid Gemini request');
    }
    // Gemini's REST JSON uses base64 for byte fields, while the desktop host passes the
    // placeholder as text. The provider's own state remains in the native signature store.
    for (const content of generation.contents) {
      for (const part of content.parts) {
        if (!part.thoughtSignature) continue;
        const signature = Buffer.from(part.thoughtSignature, 'base64').toString('utf8');
        if (signature === PLACEHOLDER_SIGNATURE || signature.startsWith(CLI_SIGNATURE_PREFIX)) {
          part.thoughtSignature = signature;
        } else {
          delete part.thoughtSignature;
        }
      }
    }
    // Gemini REST has no session field; use the CLI's own session metadata for cache routing.
    const cacheSessionId = cliConversationId(generation.systemInstruction, appDataDir);
    delete generation.sessionId;
    inventory?.outline(observed.url, generation.contents);
    return route.handle({ model, request: generation }, response, { geminiRest: true, cacheSessionId });
  }

  return async function cliHandler(request, response) {
    const observed = { method: request.method };
    let result;
    let streamFailed = false;
    try {
      result = await handle(request, response, observed);
      streamFailed = result?.failed && response.statusCode === 200;
    } catch (error) {
      streamFailed = response.headersSent;
      if (streamFailed) response.destroy(error);
      else reply(response, 500, 'Unable to process CLI request');
    }
    if (!inventory || !observed.url) return;
    const { url, model } = observed;
    if (result) inventory.externalCall(url, { ...result, model });
    inventory.record({ ...observed, status: requestStatus(response, streamFailed) });
  };
}

module.exports = { createCliHandler };
