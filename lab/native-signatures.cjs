'use strict';

// Provider reasoning stays local; the desktop receives a placeholder and CLI an opaque reference.
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DesktopSignatures } = require('./desktop-signatures.cjs');
const { readJson } = require('./json-file.cjs');
const { orderedJsonValue } = require('./canonical-json.cjs');

const PLACEHOLDER_SIGNATURE = 'skip_thought_signature_validator';
// Cloud Code can read the placeholder as base64url bytes and return standard base64 in history.
const PROTOJSON_PLACEHOLDER = Buffer.from(PLACEHOLDER_SIGNATURE, 'base64url').toString('base64');
const CLI_SIGNATURE_PREFIX = 'agy-lab-cli-v1:';
const CLI_SIGNATURE_PATTERN = /^agy-lab-cli-v1:([A-Za-z0-9_-]{32})$/;
const CLI_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

function update(hash, value) {
  hash.update(JSON.stringify(orderedJsonValue(value)) + '\n');
}

function isPlaceholder(signature) {
  return signature === PLACEHOLDER_SIGNATURE || signature === PROTOJSON_PLACEHOLDER;
}

class SignatureStore {
  // `cliStore` is Google-mode CLI storage, passed in so the desktop bundle never loads CLI modules.
  constructor(file, { cliDirectory, cliStore } = {}) {
    this.cliDirectory = cliDirectory;
    if (cliStore) this.cloud = cliStore;
    else if (file) this.desktop = new DesktopSignatures(file, () => new Map(readJson(file) || []));
    this.entries = new Map();
    if (cliDirectory) {
      fs.mkdirSync(cliDirectory, { recursive: true, mode: 0o700 });
    }
  }

  referencePath(reference) {
    const match = CLI_SIGNATURE_PATTERN.exec(reference);
    return match && this.cliDirectory ? path.join(this.cliDirectory, match[1] + '.json') : undefined;
  }

  readCliReference(reference) {
    const file = this.referencePath(reference);
    const entry = file ? readJson(file) : this.entries.get(reference);
    if (entry && file) {
      // Preserve reference activity without letting a read-only filesystem break replay.
      try {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (stat && Date.now() - stat.mtimeMs >= CLI_TOUCH_INTERVAL_MS) {
          const now = new Date();
          fs.utimesSync(file, now, now);
        }
      } catch { /* The provider state remains readable even when touching fails. */ }
    }
    return entry;
  }

  restoreHistory(contents, { sessionId, cliReferences, hash, keyForId, keyForCall, addCall }) {
    let lookup;
    const get = key => {
      if (!key) return undefined;
      if (this.desktop) {
        lookup ??= this.desktop.lookup();
        return lookup.get(key);
      }
      if (this.cloud) return this.cloud.get(key);
      return this.entries.get(key);
    };

    try {
      for (const content of contents || []) {
        for (const part of content.parts || []) {
          if (part.functionCall) {
            const call = part.functionCall;
            if (cliReferences && part.thoughtSignature?.startsWith(CLI_SIGNATURE_PREFIX)) {
              const entry = this.readCliReference(part.thoughtSignature);
              if (entry?.history === keyForCall(call) && entry.id === call.id) part.thoughtSignature = entry.signature;
              else delete part.thoughtSignature;
            }
            if (isPlaceholder(part.thoughtSignature)) {
              // A native placeholder only identifies private reasoning through its scoped
              // call ID or position in the original conversation history.
              const signature = sessionId && (get(keyForId(call.id)) || get(keyForCall(call)));
              if (signature) part.thoughtSignature = signature;
              else delete part.thoughtSignature;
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
    } finally {
      lookup?.close();
    }
  }

  track(scope, contents) {
    if (this.cloud && scope.sessionId && contents?.some(content => content.parts?.some(part =>
      part.functionCall && isPlaceholder(part.thoughtSignature)))) {
      const pending = this.cloud.prepare();
      if (pending) return pending.then(() => this.trackReady(scope, contents));
    }
    return this.trackReady(scope, contents);
  }

  trackReady({ connectionId, sessionId, cliReferences = false }, contents) {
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
    this.restoreHistory(contents, { sessionId, cliReferences, hash, keyForId, keyForCall, addCall });

    const conceal = parts => {
      const scoped = [];
      for (const part of parts) {
        if (!part.functionCall) continue;
        const call = part.functionCall;
        if (cliReferences && part.thoughtSignature && part.thoughtSignature !== PLACEHOLDER_SIGNATURE) {
          const reference = CLI_SIGNATURE_PREFIX + randomBytes(24).toString('base64url');
          const entry = { history: keyForCall(call), id: call.id, signature: part.thoughtSignature };
          const file = this.referencePath(reference);
          if (file) fs.writeFileSync(file, JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
          else this.entries.set(reference, entry);
          part.thoughtSignature = reference;
        } else if (sessionId && part.thoughtSignature && part.thoughtSignature !== PLACEHOLDER_SIGNATURE) {
          const keys = [keyForId(call.id), keyForCall(call)].filter(Boolean);
          scoped.push({ keys, value: part.thoughtSignature });
        }
        if (!cliReferences || !part.thoughtSignature || part.thoughtSignature === PLACEHOLDER_SIGNATURE) {
          part.thoughtSignature = PLACEHOLDER_SIGNATURE;
        }
        addCall(call);
      }
      if (!scoped.length) return;
      if (this.desktop) return this.desktop.write(scoped);
      if (this.cloud) return this.cloud.write(scoped);
      for (const { keys, value } of scoped) {
        for (const key of keys) {
          const previous = this.entries.get(key);
          this.entries.set(key, previous === undefined || previous === value ? value : null);
        }
      }
    };
    return { conceal };
  }
}

module.exports = { PLACEHOLDER_SIGNATURE, CLI_SIGNATURE_PREFIX, SignatureStore };
