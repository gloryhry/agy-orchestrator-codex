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
const fs = require('node:fs');
const http = require('node:http');

const CLOUD_HOST = 'agy-lab-cloud.invalid';
const CHECK_PREFIX = '/agy-lab-ssh-check/';
const CHECK_TTL_MS = 10 * 60 * 1000;
const PORT_MIN = 20000;
const PORT_SPAN = 40000;

function digest(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

class ForwardStore {
  constructor({ file, encryption, randomBytes = crypto.randomBytes }) {
    this.file = file;
    this.encryption = encryption;
    this.randomBytes = randomBytes;
    this.hosts = null;
  }

  load() {
    if (this.hosts) return this.hosts;
    this.hosts = new Map();
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return this.hosts;
      throw error;
    }
    for (const [hostId, row] of Object.entries(saved.hosts || {})) {
      const token = this.encryption.decrypt(Buffer.from(row.token, 'base64'));
      this.hosts.set(hostId, { port: row.port, token });
    }
    return this.hosts;
  }

  save() {
    const hosts = {};
    for (const [hostId, { port, token }] of this.hosts) {
      hosts[hostId] = { port, token: this.encryption.encrypt(token).toString('base64') };
    }
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ version: 1, hosts }), { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }

  has(hostId) {
    return this.load().has(hostId);
  }

  get(hostId) {
    const hosts = this.load();
    if (!hosts.has(hostId)) this.rotate(hostId);
    return hosts.get(hostId);
  }

  rotate(hostId) {
    if (!this.encryption.isAvailable()) throw new Error('系统密钥存储不可用。');
    const bytes = this.randomBytes(34);
    const port = PORT_MIN + (bytes.readUInt16BE(32) % PORT_SPAN);
    this.load().set(hostId, { port, token: bytes.subarray(0, 32).toString('hex') });
    this.save();
  }

  knows(token) {
    if (!token) return false;
    const wanted = digest(token);
    for (const entry of this.load().values()) {
      if (crypto.timingSafeEqual(Buffer.from(digest(entry.token)), Buffer.from(wanted))) return true;
    }
    return false;
  }
}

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

// `handle` resolves to the model proxy's request handler (cloud-proxy.cjs).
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

function createSshProxy({ store, gate, hasConnections, warn = () => {}, log = console.error }) {
  return {
    // What one connection to `hostId` forwards, checks and offers a new server, or null.
    async prepare(hostId) {
      if (!hostId) return null;
      const enable = hasConnections();
      try {
        // A host that had a forward keeps it: its running server may use it.
        if (!enable && !store.has(hostId)) return null;
        const gatePort = await gate.port();
        const { port, token } = store.get(hostId);
        return {
          forward: `127.0.0.1:${port}:127.0.0.1:${gatePort}`,
          port,
          token,
          check: gate.expectCheck(),
          offer: enable,
        };
      } catch (error) {
        log('[agy-lab] SSH 主机无法使用第三方模型：' + error.message);
        return null;
      }
    },
    // Whether `text` was the bootstrap's report for Lab; acts on it if so.
    statusLine(hostId, text) {
      if (text !== FOREIGN_STATUS) return false;
      if (!hostId || !store.has(hostId)) return true;
      log('[agy-lab] SSH 主机上的转发端口被其他用户占用，更换端口和令牌。');
      try {
        store.rotate(hostId);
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
  const { sharedProxy } = require('./cloud-proxy.cjs');
  const { LS_CLOUD_CODE_ENDPOINT } = require('../lsDefaults');
  const store = new ForwardStore({
    file: path.join(app.getPath('userData'), 'ssh-forwards.json'),
    encryption: require('./credential-storage.cjs').credentialStorage(safeStorage),
  });
  let warned = false;
  shared = createSshProxy({
    store,
    gate: createGate({ store, handle: async () => (await sharedProxy(LS_CLOUD_CODE_ENDPOINT)).handle }),
    hasConnections: () => require('./connections.cjs').listConnections().length > 0,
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
  ForwardStore,
  createGate,
  createSshProxy,
  proxyToken,
  prepare: hostId => sshProxy().prepare(hostId),
  statusLine: (hostId, text) => sshProxy().statusLine(hostId, text),
};
