'use strict';

// Provider reasoning stays local; the desktop receives a placeholder and CLI an opaque reference.
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PLACEHOLDER_SIGNATURE = 'skip_thought_signature_validator';
// Cloud Code can read the placeholder as base64url bytes and return standard base64 in history.
const PROTOJSON_PLACEHOLDER = Buffer.from(PLACEHOLDER_SIGNATURE, 'base64url').toString('base64');
const CLI_SIGNATURE_PREFIX = 'agy-lab-cli-v1:';
const CLI_SIGNATURE_PATTERN = /^agy-lab-cli-v1:([A-Za-z0-9_-]{32})$/;
const MAX_ENTRIES = 20000;
const CLI_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

function update(hash, value) {
  hash.update(JSON.stringify(canonical(value)) + '\n');
}

class SignatureStore {
  constructor(file, { cliDirectory, withLock } = {}) {
    this.file = file;
    this.cliDirectory = cliDirectory;
    this.withLock = withLock;
    this.entries = withLock ? new Map() : this.readEntries();
    if (cliDirectory) {
      fs.mkdirSync(cliDirectory, { recursive: true, mode: 0o700 });
      this.savedSincePrune = 0;
      this.pruneCliReferences();
    }
  }

  readEntries() {
    return new Map(this.file && fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : []);
  }

  referencePath(reference) {
    const match = CLI_SIGNATURE_PATTERN.exec(reference);
    return match && this.cliDirectory ? path.join(this.cliDirectory, match[1] + '.json') : undefined;
  }

  touch(key) {
    if (!key || !this.entries.has(key)) return;
    const value = this.entries.get(key);
    this.entries.delete(key);
    this.entries.set(key, value);
  }

  readCliReference(reference) {
    const file = this.referencePath(reference);
    let entry;
    if (this.entries.has(reference)) {
      entry = this.entries.get(reference);
      this.touch(reference);
    } else {
      if (!file) return;
      try {
        entry = JSON.parse(fs.readFileSync(file, 'utf8'));
        this.entries.set(reference, entry);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    if (entry && file) {
      // Persist activity at most hourly; a failed touch must not break reasoning replay.
      try {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (stat && Date.now() - stat.mtimeMs >= CLI_TOUCH_INTERVAL_MS) {
          const now = new Date();
          fs.utimesSync(file, now, now);
        }
      } catch { /* The reference remains usable even on a read-only filesystem. */ }
    }
    return entry;
  }

  saveCliReference(reference, entry) {
    fs.writeFileSync(this.referencePath(reference), JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
    this.savedSincePrune++;
    if (this.savedSincePrune >= 256) {
      this.pruneCliReferences();
      this.savedSincePrune = 0;
    }
  }

  pruneCliReferences() {
    const files = fs.readdirSync(this.cliDirectory).filter(name => /^[A-Za-z0-9_-]{32}\.json$/.test(name));
    if (files.length <= MAX_ENTRIES) return;
    const dated = files.map(name => {
      const file = path.join(this.cliDirectory, name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      return stat && { file, modified: stat.mtimeMs };
    }).filter(Boolean).sort((left, right) => right.modified - left.modified);
    for (const { file } of dated.slice(MAX_ENTRIES)) {
      try {
        fs.unlinkSync(file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }

  track({ connectionId, sessionId, cliReferences = false }, contents) {
    let reloadHistory = Boolean(this.withLock && sessionId);
    const touched = [];
    const hash = createHash('sha256');
    update(hash, [connectionId, sessionId]);
    const scope = hash.copy().digest('hex');
    const keyForId = id => id && `v2:id:${scope}:${id}`;
    const keyForCall = call => {
      const prefix = hash.copy();
      update(prefix, ['call', call.name, call.args ?? {}]);
      return `v2:history:${prefix.digest('hex')}`;
    };
    const addCall = call => update(hash, ['call', call.name, call.args ?? {}]);

    for (const content of contents || []) {
      for (const part of content.parts || []) {
        if (part.functionCall) {
          const call = part.functionCall;
          if (cliReferences && part.thoughtSignature?.startsWith(CLI_SIGNATURE_PREFIX)) {
            const entry = this.readCliReference(part.thoughtSignature);
            if (entry?.history === keyForCall(call) && entry.id === call.id) {
              part.thoughtSignature = entry.signature;
            } else {
              delete part.thoughtSignature;
            }
          }
          if (part.thoughtSignature === PLACEHOLDER_SIGNATURE || part.thoughtSignature === PROTOJSON_PLACEHOLDER) {
            if (reloadHistory) {
              this.entries = this.readEntries();
              reloadHistory = false;
            }
            // Earlier stores did not record ownership or call position, so their entries cannot
            // safely identify a call when AGY has discarded its ID.
            const signature = sessionId && (this.entries.get(keyForId(call.id)) || this.entries.get(keyForCall(call)));
            if (signature) {
              part.thoughtSignature = signature;
              for (const key of [keyForId(call.id), keyForCall(call)].filter(Boolean)) {
                this.touch(key);
                touched.push(key);
              }
            } else delete part.thoughtSignature;
          }
          addCall(call);
        } else if (part.functionResponse) {
          const { name, response, parts } = part.functionResponse;
          update(hash, ['result', name, response, parts]);
        } else if (content.role !== 'model') {
          update(hash, ['user', part]);
        }
      }
    }

    const conceal = parts => {
      let changed = false;
      for (const part of parts) {
        if (!part.functionCall) continue;
        const call = part.functionCall;
        if (cliReferences && part.thoughtSignature && part.thoughtSignature !== PLACEHOLDER_SIGNATURE) {
          const reference = CLI_SIGNATURE_PREFIX + randomBytes(24).toString('base64url');
          const entry = { history: keyForCall(call), id: call.id, signature: part.thoughtSignature };
          this.entries.set(reference, entry);
          if (this.cliDirectory) this.saveCliReference(reference, entry);
          part.thoughtSignature = reference;
          changed = true;
        } else if (sessionId && part.thoughtSignature && part.thoughtSignature !== PLACEHOLDER_SIGNATURE) {
          for (const key of [keyForId(call.id), keyForCall(call)].filter(Boolean)) {
            const previous = this.entries.get(key);
            // A regenerated reply can have identical history and arguments; never guess which
            // of two different provider states belongs to that position.
            this.entries.set(key, previous === undefined || previous === part.thoughtSignature ? part.thoughtSignature : null);
          }
          changed = true;
        }
        if (!cliReferences || !part.thoughtSignature || part.thoughtSignature === PLACEHOLDER_SIGNATURE) {
          part.thoughtSignature = PLACEHOLDER_SIGNATURE;
        }
        addCall(call);
      }
      if (changed) this.save();
    };
    return {
      conceal: parts => {
        if (!this.withLock || !sessionId || !parts.some(part => part.functionCall &&
            part.thoughtSignature && part.thoughtSignature !== PLACEHOLDER_SIGNATURE)) return conceal(parts);
        // Merge only when there is provider state to save. Streaming text never takes the lock.
        return this.withLock(this.file, () => {
          this.entries = this.readEntries();
          // Merge read activity into the latest shared store, not just the stale snapshot.
          for (const key of touched) this.touch(key);
          conceal(parts);
        });
      },
    };
  }

  save() {
    while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value);
    if (!this.file) return;
    fs.writeFileSync(this.file + '.tmp', JSON.stringify([...this.entries]), { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
  }
}

module.exports = { PLACEHOLDER_SIGNATURE, CLI_SIGNATURE_PREFIX, SignatureStore };
