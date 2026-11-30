'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');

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
    this.routes = new Map();
  }

  load() {
    if (this.hosts) return this.hosts;
    const hosts = new Map();
    const routes = new Map();
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      saved = {};
    }
    for (const [hostId, row] of Object.entries(saved.hosts || {})) {
      const token = this.encryption.decrypt(Buffer.from(row.token, 'base64'));
      hosts.set(hostId, { port: row.port, token, marker: row.marker });
    }
    for (const row of saved.routes || []) {
      const route = this.encryption.decrypt(Buffer.from(row.route, 'base64'));
      if (hosts.has(row.hostId)) routes.set(route, row.hostId);
    }
    this.hosts = hosts;
    this.routes = routes;
    return this.hosts;
  }

  save() {
    const hosts = {};
    for (const [hostId, { port, token, marker }] of this.hosts) {
      hosts[hostId] = { port, token: this.encryption.encrypt(token).toString('base64'), ...(marker ? { marker } : {}) };
    }
    const temp = `${this.file}.${process.pid}.tmp`;
    const routes = [...this.routes].map(([route, hostId]) => ({
      route: this.encryption.encrypt(route).toString('base64'), hostId,
    }));
    fs.writeFileSync(temp, JSON.stringify({ version: 1, hosts, routes }), { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }

  owner(hostId, route) {
    const hosts = this.load();
    if (route && this.routes.has(route)) return this.routes.get(route);
    if (!hosts.has(hostId)) return undefined;
    // A changed SSH config may now address another account.
    if (route && [...this.routes.values()].includes(hostId)) return undefined;
    return hostId;
  }

  has(hostId, route) {
    return this.owner(hostId, route) !== undefined;
  }

  get(hostId, route) {
    const hosts = this.load();
    let owner = this.owner(hostId, route);
    if (!owner) {
      owner = hosts.has(hostId) ? crypto.randomUUID() : hostId;
    }
    const previous = hosts.get(owner);
    const previousRoute = route && this.routes.get(route);
    const next = previous ? { ...previous, marker: previous.marker || crypto.randomUUID() } : this.newForward();
    if (previous && previous.marker && (!route || previousRoute === owner)) return previous;
    hosts.set(owner, next);
    if (route) this.routes.set(route, owner);
    try {
      this.save();
    } catch (error) {
      if (previous) hosts.set(owner, previous);
      else hosts.delete(owner);
      if (route) {
        if (previousRoute) this.routes.set(route, previousRoute);
        else this.routes.delete(route);
      }
      throw error;
    }
    return hosts.get(owner);
  }

  knowsMarker(marker, port) {
    return [...this.load().values()].some(entry => entry.marker === marker && entry.port === port);
  }

  rotate(hostId, route) {
    const owner = this.owner(hostId, route) || hostId;
    const hosts = this.load();
    const previous = hosts.get(owner);
    hosts.set(owner, this.newForward());
    try {
      this.save();
    } catch (error) {
      if (previous) hosts.set(owner, previous);
      else hosts.delete(owner);
      throw error;
    }
  }

  rotateMarker(marker, port) {
    for (const [hostId, entry] of this.load()) {
      if (entry.marker !== marker || entry.port !== port) continue;
      return this.rotate(hostId);
    }
  }

  newForward() {
    if (!this.encryption.isAvailable()) throw new Error('系统密钥存储不可用。');
    const bytes = this.randomBytes(34);
    const port = PORT_MIN + (bytes.readUInt16BE(32) % PORT_SPAN);
    return { port, token: bytes.subarray(0, 32).toString('hex'), marker: crypto.randomUUID() };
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

// ssh -G is run by the original connection code. Keep only effective routing
// options and decline expansion-dependent routes that may differ by alias.
function routeFromConfig(dump) {
  const values = {};
  for (const line of dump.split(/\r?\n/)) {
    const match = /^(hostname|user|port|proxyjump|proxycommand|addressfamily|hostkeyalias)\s+(.+)$/.exec(line);
    if (match) values[match[1]] = match[2];
  }
  if (!values.hostname || !values.user || !/^\d+$/.test(values.port || '')) return undefined;
  if ((values.proxycommand || '').includes('%') || (values.proxyjump || '').includes('%')) return undefined;
  return JSON.stringify([
    values.hostname.toLowerCase(), values.user, values.port,
    values.proxyjump || '', values.proxycommand || '', values.addressfamily || '', values.hostkeyalias || '',
  ]);
}

module.exports = { ForwardStore, routeFromConfig };
