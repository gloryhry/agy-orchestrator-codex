'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Readable } = require('node:stream');
const { modelOf } = require('../lab/cloud-inventory.cjs');
const { createJsonModelScanner, readGenerationBody } = require('../lab/generation-body.cjs');

function scanAll(input, chunkSize) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const scanner = createJsonModelScanner();
  if (!chunkSize) {
    scanner.push(buffer);
  } else {
    for (let offset = 0; offset < buffer.length; offset += chunkSize) {
      scanner.push(buffer.subarray(offset, offset + chunkSize));
    }
  }
  return scanner.finish();
}

function fakeRequest(chunks, { headers = {}, complete = true } = {}) {
  const stream = Readable.from(chunks);
  stream.headers = headers;
  Object.defineProperty(stream, 'complete', { get: () => complete });
  return stream;
}

test('createJsonModelScanner matches modelOf(JSON.parse) across JSON variants and chunk splits', () => {
  const cases = [
    '{"model":"gemini-a","request":{"contents":[]}}',
    '{"request":{"contents":[{"parts":[{"text":"hello \\"world\\" \\\\ \\u003c agy-ext-fake"}]}]},"model":"gemini-b"}',
    '{"request":{"model":"gemini-nested","contents":[1, -2.5e+3, 1E-4, true, false, null]}}',
    '{"model":null,"request":{"model":"agy-ext-fallback"}}',
    '{"model":123,"request":{"model":"agy-ext-suppressed"}}',
    '{"model":false,"request":{"model":"agy-ext-suppressed"}}',
    '{"model":{"nested":"x"},"request":{"model":"agy-ext-suppressed"}}',
    '{"model":"","request":{"model":"agy-ext-suppressed"}}',
    '{"model":"first","model":"second"}',
    '{"model":"first","model":null,"request":{"model":"from-request"}}',
    '{"request":{"model":"old"},"request":{"contents":[]}}',
    '{"request":{"model":"old"},"request":null}',
    '{"request":{"contents":[{"model":"ignored-at-depth-3"}]}}',
    String.raw`{"\u006dodel":"\u0061gy-ext-escaped"}`,
    String.raw`{"\u0072equest":{"\u006dodel":"\u0061gy-ext-req-escaped"}}`,
    String.raw`{"model":"emoji-\uD83D\uDE00","request":{}}`,
    '  \n\t { "project" : "p" , "request" : { "contents" : [ { "text" : "中文测试" } ] } , "model" : "gemini-c" } \r\n ',
    `{"${'k'.repeat(120)}":"long-key","model":"gemini-after-long-key"}`,
  ];

  for (const json of cases) {
    const expected = modelOf(JSON.parse(json));
    for (const chunkSize of [0, 1, 2, 7]) {
      const result = scanAll(json, chunkSize);
      assert.equal(result.valid, true, `expected valid for ${json} (chunkSize=${chunkSize})`);
      assert.equal(result.overflowed, false);
      assert.equal(result.model, expected, `model mismatch for ${json} (chunkSize=${chunkSize})`);
    }
  }
});

test('createJsonModelScanner rejects invalid JSON and bounds nesting depth', () => {
  const invalidCases = [
    '',
    '[]',
    '"just-a-string"',
    '{"model":"gemini-a"',
    '{"model":"gemini-a"} trailing',
    '{"model":nope}',
    '{"model":"bad\ncontrol"}',
    '{"request":{"contents":[{"text":"bad\x01byte"}]}}',
    '{"a":[}]}',
    '{"model":"\\q"}',
    '{"\\q":"x"}',
    '{"a":' + '['.repeat(8200) + ']'.repeat(8200) + '}',
  ];

  for (const input of invalidCases) {
    const result = scanAll(input, 3);
    assert.equal(result.valid, false, `expected invalid for ${input.slice(0, 40)}`);
    assert.equal(result.model, undefined);
  }
});

test('createJsonModelScanner reports topLevelModel eagerly and flags overflowing model strings', () => {
  const scanner = createJsonModelScanner();
  scanner.push(Buffer.from('{"model":"agy-ext-early","request":{"data":"'));
  assert.equal(scanner.topLevelModel(), 'agy-ext-early');
  scanner.push(Buffer.from('payload"}}'));
  assert.deepEqual(scanner.finish(), { model: 'agy-ext-early', valid: true, overflowed: false });

  const hugeModel = 'm'.repeat(5000);
  const overflow = scanAll(`{"model":"${hugeModel}","request":{}}`, 64);
  assert.equal(overflow.valid, true);
  assert.equal(overflow.overflowed, true);
  assert.equal(overflow.model, undefined);
});

test('readGenerationBody keeps small requests in RAM, spools large Google requests, and caps external requests', async context => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gen-body-test-'));
  context.after(() => fs.rmSync(spoolDir, { recursive: true, force: true }));
  const external = { matches: model => model?.startsWith('agy-ext-') };

  const smallBody = Buffer.from('{"model":"gemini-small","request":{}}');
  const small = await readGenerationBody(fakeRequest([smallBody]), {
    external, externalLimit: 512, memoryLimit: 128, spoolDir,
  });
  assert.equal(small.kind, 'memory');
  assert.deepEqual(small.body, smallBody);
  assert.equal(small.model, 'gemini-small');
  assert.deepEqual(fs.readdirSync(spoolDir), []);

  const largeGoogle = Buffer.from(`{"request":{"data":"${'g'.repeat(1024)}"},"model":"gemini-large"}`);
  const spooled = await readGenerationBody(
    fakeRequest([largeGoogle.subarray(0, 300), largeGoogle.subarray(300)], {
      headers: { 'content-length': String(largeGoogle.length) },
    }),
    { external, externalLimit: 512, memoryLimit: 128, spoolDir },
  );
  assert.equal(spooled.kind, 'file');
  assert.equal(spooled.size, largeGoogle.length);
  assert.equal(spooled.model, 'gemini-large');
  assert.deepEqual(await spooled.readBuffer(), largeGoogle);
  const streamed = [];
  for await (const chunk of spooled.createReadStream()) streamed.push(chunk);
  assert.deepEqual(Buffer.concat(streamed), largeGoogle);
  await spooled.close();
  await spooled.close(); // Idempotent.
  assert.deepEqual(fs.readdirSync(spoolDir), []);

  // Oversized external model appearing before request rejects immediately without waiting for more chunks.
  const earlyRequest = new PassThrough();
  earlyRequest.headers = { 'content-length': '2048' };
  earlyRequest.complete = false;
  const earlyPromise = readGenerationBody(earlyRequest, {
    external, externalLimit: 512, memoryLimit: 128, spoolDir,
  });
  earlyRequest.write(Buffer.from('{"model":"agy-ext-big","request":"'));
  await assert.rejects(earlyPromise, { code: 'BODY_TOO_LARGE' });
  earlyRequest.destroy();
  assert.deepEqual(fs.readdirSync(spoolDir), []);

  // Oversized external model appearing after request rejects at EOF and cleans up its spool.
  const lateExternal = Buffer.from(`{"request":{"data":"${'e'.repeat(1024)}"},"model":"agy-ext-late"}`);
  await assert.rejects(
    readGenerationBody(fakeRequest([lateExternal]), { external, externalLimit: 512, memoryLimit: 128, spoolDir }),
    { code: 'BODY_TOO_LARGE' },
  );
  assert.deepEqual(fs.readdirSync(spoolDir), []);

  // Truncated upload throws REQUEST_ABORTED and cleans up its spool.
  await assert.rejects(
    readGenerationBody(
      fakeRequest([Buffer.from(`{"request":"${'t'.repeat(256)}`)], { complete: false }),
      { external, externalLimit: 512, memoryLimit: 128, spoolDir },
    ),
    { code: 'REQUEST_ABORTED' },
  );
  assert.deepEqual(fs.readdirSync(spoolDir), []);
});

test('the operating system removes an open spool when the process is killed', { timeout: 5000 }, async context => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gen-body-crash-'));
  const child = spawn(process.execPath, ['-e', `
    const { Readable } = require('node:stream');
    const { readGenerationBody } = require(process.argv[1]);
    const request = Readable.from([Buffer.from(JSON.stringify({ model: 'gemini', text: 'fixture'.repeat(100) }))]);
    request.headers = {};
    request.complete = true;
    readGenerationBody(request, { memoryLimit: 128, spoolDir: process.argv[2] }).then(payload => {
      process.on('message', () => payload.close());
      process.send(payload.kind);
    }).catch(error => {
      console.error(error);
      process.exitCode = 1;
      process.disconnect();
    });
  `, require.resolve('../lab/generation-body.cjs'), spoolDir], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  context.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    fs.rmSync(spoolDir, { recursive: true, force: true });
  });
  const kind = await Promise.race([
    once(child, 'message').then(([message]) => message),
    exited.then(() => 'exited early'),
  ]);
  assert.equal(kind, 'file');
  child.kill('SIGKILL');
  await exited;
  assert.deepEqual(fs.readdirSync(spoolDir), []);
});
