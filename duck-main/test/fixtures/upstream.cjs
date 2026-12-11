'use strict';

const http = require('node:http');
const dns = require('node:dns').promises;
const undici = require('undici');
const { DuckAIClient } = require('../../src');

const lookup = dns.lookup;
dns.lookup = async function (host, ...args) {
  if (!host.endsWith('.fixture.invalid')) return lookup.call(this, host, ...args);
  console.log(`FIXTURE_DNS ${host}`);
  if (host === 'slow.fixture.invalid') {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    throw new Error('Delayed DNS failure');
  }
  return [{ address: '93.184.216.34', family: 4 }];
};
const Agent = undici.Agent;
undici.Agent = class extends Agent {
  constructor(options) {
    super(options);
    if (options.connect?.lookup) {
      options.connect.lookup('image.fixture.invalid', { all: true }, (error, addresses) => {
        if (error) throw error;
        console.log(`FIXTURE_PINNED ${JSON.stringify(addresses)}`);
      });
    }
  }
};
const originalFetch = globalThis.fetch;
globalThis.fetch = async function (url, init) {
  if (!new URL(url).hostname.endsWith('.fixture.invalid')) return originalFetch(url, init);
  if (String(url).includes('oversized')) {
    let chunks = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        chunks += 1;
        if (chunks > 100) controller.close();
        else controller.enqueue(new Uint8Array(1024 * 1024));
      },
      cancel() { console.log(`FIXTURE_DOWNLOAD_CANCELED ${chunks}`); },
    }, { highWaterMark: 0 }), { headers: { 'Content-Type': 'image/png' } });
  }
  return new Response(Buffer.from('iVBORw0KGgo=', 'base64'), { headers: { 'Content-Type': 'image/png' } });
};

const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  this.once('listening', () => console.log(`TEST_PORT=${this.address().port}`));
  return listen.apply(this, args);
};

DuckAIClient.prototype.chat = async function (params) {
  const request = JSON.stringify(params.messages);
  params.signal?.throwIfAborted();
  if (request.includes('wait-for-abort')) {
    const label = request.match(/wait-for-abort[-\w]*/)[0];
    console.log(`FIXTURE_WAIT ${label}`);
    await new Promise((resolve, reject) => {
      params.signal.addEventListener('abort', () => {
        console.log(`FIXTURE_ABORT ${label}`);
        reject(params.signal.reason);
      }, { once: true });
    });
  }
  if (request.includes('queued-probe')) console.log('FIXTURE_QUEUED_EXECUTED');
  if (request.includes('upstream-error')) {
    throw Object.assign(new Error('Test upstream limit'), { status: 429, code: 'ERR_RATE_LIMIT' });
  }
  const text = request.includes('schema-probe') ? params.messages[0].content : request.includes('call-weather')
    ? '<__tool_call>{"name":"weather","arguments":{"city":"London"}}</__tool_call>'
    : 'Hello from the upstream fixture.';
  params.onReasoning?.('Test reasoning.');
  for (let index = 0; index < text.length; index += 4) params.onText?.(text.slice(index, index + 4));
  return { text, reasoning: 'Test reasoning.', images: [], events: [], done: true };
};

DuckAIClient.prototype.generateImage = async function () {
  console.log(`FIXTURE_IMAGE_START ${Date.now()}`);
  return {
    text: 'A generated test image.',
    images: [{ b64Image: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ZkAAAAASUVORK5CYII=' }],
    events: [],
  };
};
