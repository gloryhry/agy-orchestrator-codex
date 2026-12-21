'use strict';

// Third-party models on SSH hosts: the host's language server reaches this
// computer's model proxy through `ssh -R`. Anyone on the host can connect to
// that loopback port, so the gate here only takes proxy-form requests for
// CLOUD_HOST that carry the host's token in Proxy-Authorization. The token
// reaches the server in its HTTP_PROXY environment (readable only by the user
// and root), never on a command line, which every user of the host can read.
//
// The remote server persists across connections with the port and token it
// started with, so both are kept per host and every later connection forwards
// the same port. The bootstrap reports when a process of another user holds
// that port (it could collect the token): the host then gets a new port and
// token, and a server still running with the old ones can't reach any model
// until it restarts. A port our own stale session still holds is left alone.

const crypto = require('node:crypto');
const { ForwardStore } = require('./ssh-forward-store.cjs');
const http = require('node:http');

const CLOUD_HOST = 'agy-lab-cloud.invalid';
const CHECK_PREFIX = '/agy-lab-ssh-check/';
const CHECK_TTL_MS = 10 * 60 * 1000;

function proxyToken(header) {
  const match = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header || '');
  if (!match) return '';
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  return decoded.startsWith('lab:') ? decoded.slice(4) : '';
}

function reply(response, status, message) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify({ error: { code: status, message } }));
}

// `handle` resolves to the model proxy's request handler (cloud-desktop.cjs).
function createGate({ store, handle }) {
  const checks = new Map();
  let listening;
  let server;

  async function onRequest(request, response) {
    if (request.url.startsWith(CHECK_PREFIX)) {
      const id = request.url.slice(CHECK_PREFIX.length);
      const check = checks.get(id);
      if (!check) return reply(response, 404, 'Unknown check');
      checks.delete(id);
      clearTimeout(check.timer);
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(check.value);
      return undefined;
    }
    let target;
    try {
      target = new URL(request.url);
    } catch {
      return reply(response, 400, 'Only proxy requests pass this gate');
    }
    if (target.protocol !== 'http:' || target.host !== CLOUD_HOST) {
      return reply(response, 403, 'AGY Lab: this proxy carries only the language server\'s Cloud Code requests; run this command without HTTP_PROXY');
    }
    if (!store.knows(proxyToken(request.headers['proxy-authorization']))) {
      return reply(response, 407, 'Proxy authorization required');
    }
    request.url = target.pathname + target.search;
    return (await handle())(request, response);
  }

  return {
    // The loopback port ssh -R forwards to; the gate starts on first use.
    port() {
      listening ??= new Promise((resolve, reject) => {
        server = http.createServer((request, response) => {
          onRequest(request, response).catch(error => {
            if (!response.headersSent) reply(response, 502, error.message);
            else response.destroy();
          });
        });
        server.requestTimeout = 0;
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
      }).catch(error => {
        listening = undefined;
        throw error;
      });
      return listening;
    },
    close() {
      for (const { timer } of checks.values()) clearTimeout(timer);
      checks.clear();
      server?.closeAllConnections();
      server?.close();
    },
    // A one-time answer proving to the bootstrap that its port reaches this gate.
    expectCheck() {
      const id = crypto.randomUUID();
      const value = crypto.randomBytes(16).toString('hex');
      const timer = setTimeout(() => checks.delete(id), CHECK_TTL_MS);
      timer.unref?.();
      checks.set(id, { value, timer });
      return { path: CHECK_PREFIX + id, value };
    },
  };
}

const FOREIGN_STATUS = 'agy-lab-forward-foreign';
const ALIAS_STATUS = 'agy-lab-forward-port:';
const UNKNOWN_STATUS = 'agy-lab-forward-unknown';
const UNAVAILABLE_STATUS = 'agy-lab-forward-unavailable';
const FORWARD_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];
const FORWARD_UNAVAILABLE_MESSAGE = '远端服务的模型转发未能恢复（转发端口仍被占用或未就绪），请稍后重试，或在远端结束残留 SSH 会话后重新连接。';

function forwardRetryDelay(attempt, overrides) {
  const delays = overrides?.labForwardRetryDelaysMs ?? FORWARD_RETRY_DELAYS_MS;
  return attempt < delays.length ? delays[attempt] : undefined;
}

// Strips OpenSSH's warning for Lab's own -R forward port before upstream
// classifySshFailure(), which otherwise matches "remote port forwarding
// failed" as non-retryable UNKNOWN when a reconnect drops before bootstrap.
function stderrForClassification(stderr, port) {
  if (!stderr || !Number.isInteger(port) || port < 1 || port > 65535) return stderr;
  const pattern = new RegExp(`^\\s*(?:warning:\\s*)?remote port forwarding failed for listen port ${port}\\s*$`, 'i');
  return stderr.split(/\r\n|\r|\n/).filter(line => !pattern.test(line)).join('\n');
}

function createSshProxy({ store, gate, hasConnections, warn = () => {}, warnAlias = () => {}, log = console.error }) {
  return {
    // What one connection to `hostId` forwards, checks and offers a new server, or null.
    async prepare(hostId, route, existing) {
      if (!hostId) return null;
      const enable = hasConnections();
      try {
        const known = store.has(hostId, route);
        if (existing && !store.knowsMarker(existing.marker, existing.port)) {
          throw new Error('远端服务的转发记录已变化。');
        }
        if (!existing && !enable && !known) return null;
        const gatePort = await gate.port();
        const forward = existing ? { ...existing, token: '' } : store.get(hostId, route);
        const { port, token, marker } = forward;
        return {
          forward: `127.0.0.1:${port}:127.0.0.1:${gatePort}`,
          port,
          token,
          marker,
          check: gate.expectCheck(),
          offer: enable && !existing,
        };
      } catch (error) {
        log('[agy-lab] SSH 主机无法使用第三方模型：' + error.message);
        return null;
      }
    },
    // Whether `text` was the bootstrap's report for Lab; acts on it if so.
    statusLine(hostId, text, lab, route) {
      if (text === UNKNOWN_STATUS) {
        warnAlias();
        return true;
      }
      if (text === UNAVAILABLE_STATUS) {
        if (!lab || !store.knowsMarker(lab.marker, lab.port)) return true;
        log('[agy-lab] SSH 远端服务的模型转发暂未就绪。');
        return { retry: 'forward' };
      }
      if (text.startsWith(ALIAS_STATUS)) {
        const match = /^agy-lab-forward-port:([0-9]{1,5}):([0-9a-f-]{36})$/.exec(text);
        const port = Number(match?.[1]);
        const marker = match?.[2];
        if (!marker || !store.knowsMarker(marker, port)) {
          warnAlias();
          return true;
        }
        return { port, marker };
      }
      if (text !== FOREIGN_STATUS) return false;
      if (lab && !store.knowsMarker(lab.marker, lab.port)) return true;
      if (!lab && (!hostId || !store.has(hostId, route))) return true;
      log('[agy-lab] SSH 主机上的转发端口被其他用户占用，更换端口和令牌。');
      try {
        if (lab) store.rotateMarker(lab.marker, lab.port);
        else store.rotate(hostId, route);
      } catch (error) {
        log('[agy-lab] 无法更换 SSH 转发端口：' + error.message);
        return true;
      }
      warn();
      return true;
    },
  };
}

let shared;

function sshProxy() {
  if (shared) return shared;
  const path = require('node:path');
  const { app, dialog, safeStorage } = require('electron');
  const { sharedProxy } = require('./cloud-desktop.cjs');
  const { LS_CLOUD_CODE_ENDPOINT } = require('../lsDefaults');
  const store = new ForwardStore({
    file: path.join(app.getPath('userData'), 'ssh-forwards.json'),
    encryption: require('./credential-storage.cjs').credentialStorage(safeStorage),
  });
  let warned = false;
  let warnedAlias = false;
  shared = createSshProxy({
    store,
    gate: createGate({ store, handle: async () => (await sharedProxy(LS_CLOUD_CODE_ENDPOINT)).handle }),
    hasConnections: () => require('./connections.cjs').listConnections().length > 0 ||
      require('./auto-review.cjs').hasAutoReviewOverride(app.getPath('userData')) ||
      require('./compact-config.cjs').hasCompactConfigActive(app.getPath('userData')),
    warnAlias() {
      if (warnedAlias) return;
      warnedAlias = true;
      void dialog.showMessageBox({
        type: 'warning',
        title: 'SSH 模型转发未能接续',
        message: '远端现有服务的模型转发无法确认属于这台电脑。',
        detail: '可使用原来的 SSH 地址重新连接，或在远端窗口停止服务器后重新连接。',
        buttons: ['知道了'],
      });
    },
    warn() {
      if (warned) return;
      warned = true;
      void dialog.showMessageBox({
        type: 'warning',
        title: 'SSH 转发端口已更换',
        message: 'SSH 主机上 Lab 的模型转发端口被其他用户的进程占用，已为该主机换用新的端口和令牌。',
        detail: '主机上仍在运行的 Lab 语言服务在重启前无法调用任何模型。在远端窗口停止服务器后重新连接即可。',
        buttons: ['知道了'],
      });
    },
  });
  return shared;
}

module.exports = {
  CLOUD_HOST,
  FOREIGN_STATUS,
  ALIAS_STATUS,
  UNKNOWN_STATUS,
  UNAVAILABLE_STATUS,
  FORWARD_RETRY_DELAYS_MS,
  FORWARD_UNAVAILABLE_MESSAGE,
  forwardRetryDelay,
  stderrForClassification,
  createGate,
  createSshProxy,
  prepare: (hostId, route, existing) => sshProxy().prepare(hostId, route, existing),
  statusLine: (hostId, text, lab, route) => sshProxy().statusLine(hostId, text, lab, route),
};
