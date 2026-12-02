'use strict';

function readFields(bytes) {
  const fields = new Map();
  if (!bytes) return fields;
  if (!(bytes instanceof Uint8Array)) throw new Error('CLI 会话的 protobuf 字段类型无效。');
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;

  function varint() {
    let value = 0n;
    for (let shift = 0n; offset < data.length && shift < 64n; shift += 7n) {
      const byte = data[offset++];
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 128) return value;
    }
    throw new Error('CLI 会话的 protobuf 整数无效。');
  }

  while (offset < data.length) {
    const tag = Number(varint());
    const field = Math.floor(tag / 8);
    const type = tag % 8;
    if (!field || field > 0x1fffffff) throw new Error('CLI 会话的 protobuf 字段编号无效。');
    if (type === 0) {
      fields.set(field, varint());
      continue;
    }
    const size = type === 2 ? Number(varint()) : ({ 1: 8, 5: 4 })[type];
    if (size === undefined || size > data.length - offset) {
      throw new Error('CLI 会话的 protobuf 字段长度或格式无效。');
    }
    if (type === 2) fields.set(field, data.subarray(offset, offset + size));
    offset += size;
  }
  return fields;
}

function fieldText(fields, field) {
  const value = fields.get(field);
  return Buffer.isBuffer(value) && value.length ? value.toString('utf8') : undefined;
}

function timestamp(bytes) {
  if (!bytes?.length) return undefined;
  const fields = readFields(bytes);
  const seconds = fields.get(1);
  const nanos = fields.get(2) ?? 0n;
  if (typeof seconds !== 'bigint' || typeof nanos !== 'bigint') {
    throw new Error('CLI 会话错误步骤的时间格式无效。');
  }
  return Number(BigInt.asIntN(64, seconds)) * 1000 + Math.floor(Number(nanos) / 1e6);
}

function stepMetadata(bytes) {
  const fields = readFields(bytes);
  // CortexStepMetadata timestamps: completed_at, finished_generating_at, created_at.
  const time = timestamp(fields.get(8)) ?? timestamp(fields.get(7)) ?? timestamp(fields.get(1));
  const model = readFields(fields.get(24)); // ModelInfo.
  const reference = readFields(fields.get(20)); // StepReference.
  return {
    time,
    model: fieldText(model, 8) ?? fieldText(model, 20),
    trajectoryId: fieldText(reference, 1),
  };
}

function errorDetails({ error_details, step_payload }) {
  // The native SQLite reader decodes step_payload as CortexTrajectoryStep directly.
  // An error-message step nests its details under error_message (24) → error (3).
  let bytes = error_details;
  if (!bytes?.length) {
    bytes = readFields(readFields(step_payload).get(24)).get(3);
  }
  if (!bytes?.length) return undefined;
  const fields = readFields(bytes); // CortexErrorDetails.
  if (fields.get(4) === 1n) return undefined; // is_benign
  const code = fields.get(7);
  return {
    errorId: fieldText(fields, 6),
    errorCode: typeof code === 'bigint' ? Number(code) : undefined,
    userErrorMessage: fieldText(fields, 1),
    shortError: fieldText(fields, 2) ?? fieldText(fields, 9),
    fullError: fieldText(fields, 3),
  };
}

function trajectoryParents(bytes) {
  const fields = readFields(bytes); // TrajectoryMetadata.
  return { parent: fieldText(fields, 5), root: fieldText(fields, 6) };
}

module.exports = { stepMetadata, errorDetails, trajectoryParents };
