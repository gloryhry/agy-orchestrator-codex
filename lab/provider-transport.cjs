'use strict';
const { proxyFetch } = require('./proxy-transport.cjs');
const { isTunnelSetupFailure } = require('./proxy-tunnel.cjs');

const { performance } = require('node:perf_hooks');
const { setTimeout: sleep } = require('node:timers/promises');

const CONNECT_RETRIES = 5;
const RETRY_DELAY_MS = 1000;
const TLS_HANDSHAKE_CLOSED = 'Client network socket disconnected before secure TLS connection was established';
const NETWORK_CODES = new Set([
  'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE',
  'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'EPROTO', 'ENOTCONN',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'ERR_STREAM_PREMATURE_CLOSE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT',
]);
const NETWORK_SYSCALLS = new Set(['getaddrinfo', 'connect', 'read', 'write']);
const TRANSIENT_TUNNEL_CODES = new Set([
  'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
  'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL',
]);

function networkCause(error) {
  const cause = error.cause;
  return [...new Set([cause.code, cause.message].filter(Boolean))].join(': ');
}

function failedBeforeSending(cause) {
  return cause.syscall === 'getaddrinfo' || cause.syscall === 'connect' || cause.code === 'UND_ERR_CONNECT_TIMEOUT'
    || cause.message === TLS_HANDSHAKE_CLOSED || isTunnelSetupFailure(cause);
}

function isRetryableTunnelFailure(cause) {
  return !isTunnelSetupFailure(cause) || TRANSIENT_TUNNEL_CODES.has(cause.code);
}

function isReadReset(cause) {
  return cause.code === 'ECONNRESET' && (cause.syscall === 'read' || (!cause.syscall && cause.message === 'read ECONNRESET'));
}

function retryFor({ error, beforeSending, avoidReplay, retriedReadReset, attempt }) {
  if (!(error instanceof TypeError) || typeof error.cause?.code !== 'string' || retriedReadReset) return undefined;
  if (!isRetryableTunnelFailure(error.cause)) return undefined;
  // Only this known pre-header reset can replay a subscription request that may have reached the server.
  if (avoidReplay && !beforeSending) return isReadReset(error.cause) ? 'read_reset' : undefined;
  if (attempt > CONNECT_RETRIES) return undefined;
  return beforeSending ? 'connect' : 'before_response';
}

function reportTransportFailure(report, { stage, started, error, retry, httpStatus }) {
  if (!report) return;
  const code = [error?.cause?.code, error?.code].find(value => NETWORK_CODES.has(value));
  const syscall = error?.cause?.syscall ?? error?.syscall;
  report({
    stage, elapsedMs: Math.round(performance.now() - started),
    ...(code && { code }),
    ...(NETWORK_SYSCALLS.has(syscall) && { syscall }),
    ...(Number.isInteger(httpStatus) && { httpStatus }),
    ...(retry && { retry }),
  });
}

function transportError(error, { avoidReplay, beforeSending, retriedReadReset, attempt }) {
  if (!(error instanceof TypeError) || typeof error.cause?.code !== 'string') return error;
  const cause = networkCause(error);
  const message = cause ? `${error.message} (${cause})` : error.message;
  if (retriedReadReset) return new Error(`${message}。断连后已自动补试 1 次，仍未收到响应。`, { cause: error });
  if (avoidReplay && !beforeSending) return new Error(`${message}。服务端可能已收到请求，本次未自动重发。`, { cause: error });
  if (attempt === 1) return new Error(message, { cause: error });
  return new Error(`${message}，已自动重试 ${attempt - 1} 次`, { cause: error });
}

async function postStream(url, init, {
  fetch: send = proxyFetch, delay = RETRY_DELAY_MS, avoidReplay = false, onPost, onTransportFailure,
} = {}) {
  let retriedReadReset = false;
  for (let attempt = 1; ; attempt += 1) {
    init.signal?.throwIfAborted();
    const started = performance.now();
    onPost?.();
    try {
      return await send(url, init);
    } catch (error) {
      init.signal?.throwIfAborted();
      const httpStatus = error?.httpStatus;
      if (Number.isInteger(httpStatus)) {
        reportTransportFailure(onTransportFailure, { stage: 'http_response', started, error, httpStatus });
        throw error;
      }
      const beforeSending = Boolean(error?.cause && failedBeforeSending(error.cause));
      const retry = retryFor({ error, beforeSending, avoidReplay, retriedReadReset, attempt });
      reportTransportFailure(onTransportFailure, {
        stage: beforeSending ? 'connect' : 'awaiting_headers', started, error, retry,
      });
      if (!retry) throw transportError(error, { avoidReplay, beforeSending, retriedReadReset, attempt });
      retriedReadReset = retry === 'read_reset';
      console.error(`[agy-lab] Model request failed before an HTTP response; retry=${retry} attempt=${attempt}.`);
      await sleep(retriedReadReset ? delay : delay * 2 ** (attempt - 1), undefined, { signal: init.signal });
    }
  }
}

module.exports = { postStream, reportTransportFailure };
