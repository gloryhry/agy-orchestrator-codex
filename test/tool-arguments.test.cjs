'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createToolValidator } = require('../lab/tool-arguments.cjs');

function validatorFor(declarations, allowed) {
  const request = { tools: [{ functionDeclarations: declarations }] };
  return createToolValidator(request, allowed ?? new Set(declarations.map(item => item.name)));
}

test('validates required fields, types, enums, closed objects, arrays and Unicode length conservatively', () => {
  const validator = validatorFor([{
    name: 'edit_file',
    parametersJsonSchema: {
      type: 'object', additionalProperties: false, required: ['path', 'limit'],
      properties: {
        path: { type: 'string', minLength: 2, maxLength: 3 },
        mode: { type: 'string', enum: ['read', 'write'] },
        limit: { type: 'integer' },
        steps: {
          type: 'array', minItems: 1, maxItems: 2,
          items: {
            type: 'object', additionalProperties: false, required: ['title'],
            properties: { title: { type: 'string', minLength: 1 }, count: { type: 'integer' } },
          },
        },
      },
    },
  }]);
  assert.deepEqual(validator.validate('edit_file', { path: '😀😀', limit: 1 }), { status: 'valid' });
  assert.equal(validator.validate('edit_file', { path: 'a', limit: 1 }).status, 'invalid');
  assert.equal(validator.validate('edit_file', { path: 'abcd', limit: 1 }).status, 'invalid');
  assert.equal(validator.validate('edit_file', { path: 'ab', limit: 1.5 }).errors[0].code, 'type_mismatch');
  assert.equal(validator.validate('edit_file', { path: 'ab', limit: 1, mode: 'other' }).errors[0].code, 'enum_mismatch');
  assert.equal(validator.validate('edit_file', { path: 'ab' }).errors[0].code, 'missing_required');
  const extra = validator.validate('edit_file', { path: 'ab', limit: 1, SecretKey: 'private-value' });
  assert.deepEqual(extra.errors, [{ code: 'unexpected_property', path: [] }]);
  assert.match(extra.message, /unexpected_property/);
  assert.doesNotMatch(extra.message, /SecretKey|private-value/);
  assert.deepEqual(validator.validate('edit_file', { path: 'ab', limit: 1, steps: [] }).errors[0],
    { code: 'too_few_items', path: ['steps'] });
  assert.deepEqual(validator.validate('edit_file', { path: 'ab', limit: 1, steps: [{ title: '' }] }).errors[0],
    { code: 'too_short', path: ['steps', 0, 'title'] });
  assert.deepEqual(validator.validate('edit_file', { path: 'ab', limit: 1, steps: [{ title: 'a' }, { title: 'b' }, { title: 'c' }] }).errors[0].code,
    'too_many_items');
  assert.deepEqual(validator.validate('edit_file', { path: 'ab', limit: 1, steps: [{ title: 'ok', extra: true }] }).errors[0],
    { code: 'unexpected_property', path: ['steps', 0] });
  assert.equal(validator.validate('edit_file', { path: 'ab', limit: 1, unknown: { nested: 'private-value' } }).status, 'invalid');
});

test('allows missing type keywords and validates only applicable constraints', () => {
  const validator = validatorFor([{
    name: 'search',
    parametersJsonSchema: {
      required: ['q'], additionalProperties: false,
      properties: { q: { enum: ['one', 'two'] }, tags: { properties: { k: { minLength: 2 } } } },
    },
  }]);
  assert.deepEqual(validator.validate('search', { q: 'one', tags: { k: 'ab' } }), { status: 'valid' });
  assert.equal(validator.validate('search', { q: 'one', tags: 'plain string' }).status, 'valid');
  assert.equal(validator.validate('search', { q: 'three' }).status, 'invalid');
  assert.equal(validator.validate('search', { q: 'one', tags: { k: 'x' } }).status, 'invalid');
  assert.equal(validator.validate('search', { q: 'one', extra: 1 }).status, 'invalid');
});

test('prefers parametersJsonSchema and reuses the legacy Gemini schema conversion', () => {
  const preferred = validatorFor([{
    name: 'update_steps',
    parameters: { type: 'OBJECT', properties: { old: { type: 'STRING' } }, required: ['old'] },
    parametersJsonSchema: {
      type: 'object', required: ['label'], additionalProperties: false,
      properties: { label: { type: 'string', minLength: 1 } },
    },
  }]);
  assert.deepEqual(preferred.validate('update_steps', { label: 'x' }), { status: 'valid' });
  assert.equal(preferred.validate('update_steps', { old: 'x' }).status, 'invalid');

  const legacy = validatorFor([{
    name: 'update_steps',
    parameters: {
      type: 'OBJECT', required: ['steps'],
      properties: {
        steps: {
          type: 'ARRAY', minItems: '1', maxItems: '2',
          items: { type: 'OBJECT', properties: { status: { type: 'STRING', enum: ['pending', 'done'] } }, required: ['status'] },
        },
      },
    },
  }]);
  assert.deepEqual(legacy.validate('update_steps', { steps: [{ status: 'done' }] }), { status: 'valid' });
  assert.equal(legacy.validate('update_steps', { steps: [] }).errors[0].code, 'too_few_items');
  assert.equal(legacy.validate('update_steps', { steps: [{ status: 'other' }] }).status, 'invalid');
  assert.equal(legacy.validate('update_steps', { steps: [{ status: 'done' }, { status: 'done' }, { status: 'done' }] }).status, 'invalid');
});

test('fails open on ambiguous, complex, disallowed or resource-heavy schemas', () => {
  assert.equal(validatorFor([{ name: 'plain' }]), undefined);
  assert.equal(validatorFor([{ name: 'read_file', parameters: { type: 'OBJECT' } }], new Set(['write_file'])), undefined);
  for (const schema of [
    { type: 'object', $ref: '#/defs/x' },
    { type: 'object', anyOf: [{ required: ['path'] }, { required: ['url'] }] },
    { type: 'object', oneOf: [{ type: 'object' }] },
    { type: 'object', allOf: [{ type: 'object' }] },
    { type: 'object', properties: { path: { type: ['string', 'null'] } } },
    { type: 'object', properties: { path: { type: 'string', nullable: true } } },
    { type: 'object', properties: { path: { type: 'string', pattern: '^a' } } },
    { type: 'object', patternProperties: { '^x': { type: 'string' } } },
    { type: 'object', properties: { path: { type: 'string', minimum: 1 } } },
    { type: 'object', prefixItems: [{ type: 'string' }] },
    { type: 'object', properties: { path: { type: 'string', const: 'fixed' } } },
  ]) {
    const validator = validatorFor([{ name: 'tool', parametersJsonSchema: schema }]);
    assert.equal(validator.validate('tool', { path: 123 }).status, 'unsupported', JSON.stringify(schema));
  }
  const duplicate = validatorFor([
    { name: 'tool', parametersJsonSchema: { type: 'object', required: ['a'] } },
    { name: 'tool', parametersJsonSchema: { type: 'object', required: ['b'] } },
  ]);
  assert.equal(duplicate, undefined, 'ambiguous duplicates do not create a validator');

  const arrayValidator = validatorFor([{
    name: 'tool',
    parametersJsonSchema: {
      type: 'object', properties: { values: { type: 'array', maxItems: 2, items: { type: 'string' } } },
    },
  }]);
  assert.equal(arrayValidator.validate('tool', { values: Array.from({ length: 3000 }, () => 'x') }).status, 'invalid');
  const unbounded = validatorFor([{
    name: 'tool',
    parametersJsonSchema: { type: 'object', properties: { values: { type: 'array', items: { type: 'string' } } } },
  }]);
  assert.equal(unbounded.validate('tool', { values: Array.from({ length: 3000 }, () => 'x') }).status, 'unsupported');

  const unsafe = validatorFor([{
    name: 'tool',
    parametersJsonSchema: { type: 'object', required: ['secret field'], properties: { 'secret field': { type: 'string' } } },
  }]);
  const result = unsafe.validate('tool', {});
  assert.equal(result.status, 'invalid');
  assert.doesNotMatch(result.message, /secret field|private/);
});
