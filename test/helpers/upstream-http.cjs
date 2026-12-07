'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const https = require('node:https');
const { Readable } = require('node:stream');
const { getProxyResolver, setProxyResolver } = require('../../lab/proxy-transport.cjs');

function directForTest(t) {
  const previous = getProxyResolver();
  setProxyResolver(() => ({ type: 'direct' }));
  t.after(() => setProxyResolver(previous));
}

function interceptUpstream(mock, request) {
  const requestLocally = http.request;
  mock.method(http, 'request', (url, options, callback) => {
    assert.ok(url instanceof URL && url.protocol === 'http:' && url.hostname === '127.0.0.1',
      'only the local HTTP fixture can use the network');
    return requestLocally(url, options, callback);
  });
  return mock.method(https, 'request', (url, options, callback) => {
    assert.ok(url instanceof URL, 'expected direct HTTPS request');
    return request(url, options, callback);
  });
}

function mockUpstream(t, reply) {
  directForTest(t);
  return interceptUpstream(t.mock, (url, options, callback) => {
    const request = new EventEmitter();
    request.end = body => {
      Promise.resolve().then(() => reply(url.href, { ...options, body: body?.toString() }))
        .then(response => {
          const incoming = response.body ? Readable.fromWeb(response.body) : Readable.from([]);
          incoming.statusCode = response.status;
          incoming.statusMessage = response.statusText;
          incoming.rawHeaders = [...response.headers].flat();
          callback(incoming);
        }).catch(error => request.emit('error', error));
    };
    return request;
  });
}

function redirectUpstream(mock, toLoopback) {
  interceptUpstream(mock, (url, options, callback) =>
    http.request(toLoopback(url), { ...options, agent: false }, callback));
}

module.exports = { mockUpstream, redirectUpstream, directForTest };
