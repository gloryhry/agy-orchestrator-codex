'use strict';

const { isPlainObject, parametersFor } = require('./provider-wire.cjs');

const MAX_SCHEMA_DEPTH = 16;
const MAX_SCHEMA_NODES = 512;
const MAX_VALUE_DEPTH = 24;
const MAX_VALUE_NODES = 2048;
const MAX_ERRORS = 8;
const SAFE_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const ANNOTATIONS = new Set([
  'description', 'title', 'default', 'examples', 'example', '$schema', '$id', 'format',
  'deprecated', 'readOnly', 'writeOnly',
]);
const VALIDATION = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items', 'enum',
  'minItems', 'maxItems', 'minLength', 'maxLength',
]);

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function primitive(value) {
  return value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value));
}

function compileSchema(schema) {
  let nodes = 0;
  function visit(node, depth) {
    if (depth > MAX_SCHEMA_DEPTH || ++nodes > MAX_SCHEMA_NODES) return false;
    if (!isPlainObject(node)) return false;
    for (const key of Object.keys(node)) {
      if (!ANNOTATIONS.has(key) && !VALIDATION.has(key)) return false;
    }
    if (node.type !== undefined && (typeof node.type !== 'string' || !TYPES.has(node.type))) return false;
    if (node.properties !== undefined) {
      if (!isPlainObject(node.properties)) return false;
      const names = Object.keys(node.properties);
      if (names.length > MAX_SCHEMA_NODES) return false;
      for (const name of names) {
        if (!visit(node.properties[name], depth + 1)) return false;
      }
    }
    if (node.required !== undefined) {
      if (!Array.isArray(node.required) || node.required.length > MAX_SCHEMA_NODES ||
          node.required.some(name => typeof name !== 'string')) return false;
    }
    if (node.additionalProperties !== undefined &&
        typeof node.additionalProperties !== 'boolean' && !isPlainObject(node.additionalProperties)) return false;
    if (node.items !== undefined && !visit(node.items, depth + 1)) return false;
    if (node.enum !== undefined) {
      if (!Array.isArray(node.enum) || !node.enum.length || node.enum.length > MAX_SCHEMA_NODES ||
          node.enum.some(value => !primitive(value))) return false;
    }
    for (const key of ['minItems', 'maxItems', 'minLength', 'maxLength']) {
      if (node[key] !== undefined && !nonNegativeInteger(node[key])) return false;
    }
    return true;
  }
  return visit(schema, 0) ? schema : undefined;
}

function pushPath(path, key) {
  if (path.length >= MAX_VALUE_DEPTH) return path;
  if (typeof key === 'number') return [...path, key];
  return SAFE_KEY.test(key) ? [...path, key] : path;
}

function stringLengthError(value, minLength, maxLength) {
  if (minLength === undefined && maxLength === undefined) return undefined;
  if ((minLength ?? 0) === 0 && maxLength === undefined) return undefined;
  let length = 0;
  for (const _ of value) {
    length++;
    if (maxLength !== undefined && length > maxLength) return 'too_long';
    if (maxLength === undefined && length >= minLength) return undefined;
  }
  if (maxLength !== undefined && length > maxLength) return 'too_long';
  if (minLength !== undefined && length < minLength) return 'too_short';
  return undefined;
}

function validateArguments(schema, value) {
  const errors = [];
  let nodes = 0;
  let overLimit = false;
  function add(code, path) {
    if (errors.length < MAX_ERRORS) errors.push({ code, path });
  }
  function checkType(expected, item) {
    if (expected === 'object') return isPlainObject(item);
    if (expected === 'array') return Array.isArray(item);
    if (expected === 'string') return typeof item === 'string';
    if (expected === 'boolean') return typeof item === 'boolean';
    if (expected === 'null') return item === null;
    if (expected === 'number') return typeof item === 'number' && Number.isFinite(item);
    if (expected === 'integer') return typeof item === 'number' && Number.isInteger(item);
    return true;
  }
  function walk(current, item, path) {
    if (overLimit) return;
    if (++nodes > MAX_VALUE_NODES || path.length > MAX_VALUE_DEPTH) {
      overLimit = true;
      return;
    }
    if (current.type !== undefined && !checkType(current.type, item)) {
      add('type_mismatch', path);
      return;
    }
    if (Array.isArray(current.enum) && !current.enum.some(option =>
      Object.is(option, item) || (typeof option === 'number' && typeof item === 'number' &&
        Number.isFinite(item) && option === item))) {
      add('enum_mismatch', path);
      return;
    }
    if (isPlainObject(item)) {
      const properties = current.properties || {};
      if (Array.isArray(current.required)) {
        for (const key of current.required) {
          if (!Object.hasOwn(item, key)) add('missing_required', pushPath(path, key));
        }
      }
      const keys = Object.keys(item);
      if (keys.length + nodes > MAX_VALUE_NODES) {
        overLimit = true;
        return;
      }
      if (current.additionalProperties === false) {
        for (const key of keys) {
          if (!Object.hasOwn(properties, key)) add('unexpected_property', path);
        }
      }
      for (const key of keys) {
        if (overLimit || errors.length >= MAX_ERRORS) return;
        if (Object.hasOwn(properties, key)) {
          walk(properties[key], item[key], pushPath(path, key));
        }
      }
    }
    if (Array.isArray(item)) {
      if (current.minItems !== undefined && item.length < current.minItems) add('too_few_items', path);
      if (current.maxItems !== undefined && item.length > current.maxItems) add('too_many_items', path);
      if (current.items && item.length) {
        if (item.length + nodes > MAX_VALUE_NODES) {
          overLimit = true;
          return;
        }
        for (let index = 0; index < item.length; index++) {
          if (overLimit || errors.length >= MAX_ERRORS) return;
          walk(current.items, item[index], pushPath(path, index));
        }
      }
    }
    if (typeof item === 'string') {
      const lengthError = stringLengthError(item, current.minLength, current.maxLength);
      if (lengthError) add(lengthError, path);
    }
  }
  walk(schema, value, []);
  if (!errors.length && overLimit) return undefined;
  return errors;
}

function formatPath(path) {
  let out = '$';
  for (const key of path) {
    out += typeof key === 'number' ? `[${key}]` : `.${key}`;
  }
  return out;
}

function validationMessage(name, errors) {
  const details = errors.slice(0, 5).map(error =>
    `${error.code}${error.path.length ? ` at ${formatPath(error.path)}` : ''}`).join(', ');
  return `Tool ${name} arguments are invalid: ${details}. Correct the arguments and call ${name} again.`;
}

function createToolValidator(request, allowed) {
  const declarations = new Map();
  const ambiguous = new Set();
  for (const group of request?.tools || []) {
    if (!Array.isArray(group?.functionDeclarations)) continue;
    for (const declaration of group.functionDeclarations) {
      const name = declaration?.name;
      if (typeof name !== 'string' || !name) continue;
      if (allowed !== undefined && !allowed.has(name)) continue;
      if (ambiguous.has(name)) continue;
      if (declarations.has(name)) {
        declarations.delete(name);
        ambiguous.add(name);
        continue;
      }
      if (declaration.parametersJsonSchema == null && declaration.parameters == null) continue;
      declarations.set(name, { declaration, checked: false, schema: undefined });
    }
  }
  if (!declarations.size) return undefined;
  return {
    validate(name, args) {
      const entry = declarations.get(name);
      if (!entry || ambiguous.has(name) || !isPlainObject(args)) return { status: 'unsupported' };
      if (!entry.checked) {
        entry.checked = true;
        try {
          entry.schema = compileSchema(parametersFor(entry.declaration));
        } catch {
          entry.schema = undefined;
        }
      }
      if (!entry.schema) return { status: 'unsupported' };
      const errors = validateArguments(entry.schema, args);
      if (!errors) return { status: 'unsupported' };
      if (errors.length) return { status: 'invalid', errors, message: validationMessage(name, errors) };
      return { status: 'valid' };
    },
  };
}

module.exports = { createToolValidator };
