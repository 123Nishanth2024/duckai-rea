'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { test } = require('node:test');
const { EnvHttpProxyAgent } = require('undici');
const { DuckAIClient } = require('../src');

async function listen(server, t) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('the default upstream is duck.ai with no proxy dispatcher', async () => {
  const client = new DuckAIClient({
    fetch: async (url, init) => {
      assert.equal(url, 'https://duck.ai/');
      assert.equal(init.dispatcher, undefined);
      return new Response('<html data-version-tag="direct" data-version-sha="test"></html>');
    },
  });
  assert.equal(await client.bootstrap(), 'direct-test');
  await client.close();
});

test('direct transport handles bootstrap, cookies, chat, and captcha requests', async (t) => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, cookie: req.headers.cookie, body: Buffer.concat(chunks).toString() });
    if (req.url === '/') {
      res.setHeader('Set-Cookie', 'session=direct; Path=/; HttpOnly');
      res.end('<html data-version-tag="test" data-version-sha="123"></html>');
    } else if (req.url === '/duckchat/v1/status') {
      res.setHeader('Content-Type', 'application/json');
      res.end('{}');
    } else if (req.url === '/duckchat/v1/chat') {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end('data: {"role":"assistant","message":"Hello"}\n\ndata: [DONE]\n\n');
    } else if (req.url.startsWith('/assets/anomaly/')) {
      res.setHeader('Content-Type', 'image/jpeg');
      res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    } else if (req.url.startsWith('/anomaly.js?')) {
      res.setHeader('Content-Type', 'application/json');
      res.end('{"e":false,"sc":false}');
    } else {
      res.writeHead(404).end();
    }
  });
  const baseUrl = await listen(server, t);
  const client = new DuckAIClient({
    baseUrl,
    fetch: (url, init) => {
      assert.equal(init.dispatcher, undefined);
      assert.ok(url.startsWith(baseUrl));
      return fetch(url, init);
    },
  });
  t.after(() => client.close());
  const result = await client.chat({ prompt: 'hello' });
  assert.equal(result.text, 'Hello');
  assert.equal(result.done, true);
  assert.equal(client.feVersion, 'test-123');
  assert.equal(client.proxyInfo, null);
  assert.deepEqual(requests.slice(0, 3).map((req) => req.url), [
    '/', '/duckchat/v1/status', '/duckchat/v1/chat',
  ]);
  assert.equal(JSON.parse(requests[2].body).messages[0].content[0].text, 'hello');
  const captcha = client.createCaptcha({ p: 'duck-other', q: 'test' });
  assert.equal((await captcha.fetchImage(0)).mimeType, 'image/jpeg');
  assert.equal((await captcha.solve([0])).ok, true);
  assert.equal(new URL(requests.at(-1).url, baseUrl).searchParams.get('acs'), 'duck');
  assert.ok(requests.slice(1).every((req) => req.cookie === 'session=direct'));
});

test('optional environment proxy tunnels requests and honors NO_PROXY', async (t) => {
  const origin = await listen(http.createServer((req, res) => res.end('origin')), t);
  let tunnels = 0;
  const sockets = new Set();
  const proxy = http.createServer();
  proxy.on('connect', (req, socket, head) => {
    tunnels += 1;
    const target = new URL(`http://${req.url}`);
    const upstream = net.connect(Number(target.port), target.hostname, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    sockets.add(socket);
    sockets.add(upstream);
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  });
  const proxyUrl = await listen(proxy, t);
  t.after(() => { for (const socket of sockets) socket.destroy(); });
  for (const noProxy of ['', '127.0.0.1']) {
    const before = tunnels;
    const dispatcher = new EnvHttpProxyAgent({ httpProxy: proxyUrl, httpsProxy: proxyUrl, noProxy });
    const client = new DuckAIClient({ baseUrl: origin, dispatcher });
    try {
      assert.equal(await (await client.request('/')).text(), 'origin');
      assert.equal(tunnels - before, noProxy ? 0 : 1);
      await client.close();
      // An injected dispatcher belongs to the caller and remains usable after client.close().
      assert.equal(await (await fetch(origin, { dispatcher })).text(), 'origin');
    } finally {
      await dispatcher.close();
    }
  }
});
