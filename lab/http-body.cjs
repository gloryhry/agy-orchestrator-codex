'use strict';

const MAX_BODY = 64 * 1024 * 1024;

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('Request body exceeds the proxy limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

module.exports = { readBody, MAX_BODY };
