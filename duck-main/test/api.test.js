'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { test } = require('node:test');

test('canceled cooldown waits do not reserve future image starts', async () => {
  const source = await fs.readFile(path.join(__dirname, '../server.js'), 'utf8');
  let now = 100;
  const sleeps = [];
  const cooldown = vm.runInNewContext(`let lastImageAt = 0;
    ${source.slice(source.indexOf('async function imageCooldown('), source.indexOf('async function withImageRetry('))}
    imageCooldown;`, {
    IMAGE_COOLDOWN_MS: 80, Date: { now: () => now }, console: { log() {} },
    sleep: (delay, signal) => new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      sleeps.push({ delay, resolve: () => { signal.removeEventListener('abort', onAbort); resolve(); } });
    }),
  });
  await cooldown({}, 'initial start');
  for (let index = 0; index < 4; index += 1) {
    const controller = new AbortController();
    const waiting = cooldown({ requestSignal: controller.signal }, 'canceled start');
    controller.abort(new Error('canceled'));
    await assert.rejects(waiting, /canceled/);
  }
  const controller = new AbortController();
  const next = cooldown({ requestSignal: controller.signal }, 'next start');
  assert.equal(sleeps.at(-1).delay, 80);
  now = 180;
  sleeps.at(-1).resolve();
  await next;
});

test('HTTP API handles chat, streams, tools, images, and invalid requests', { timeout: 20000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'duckai-rea-api-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const child = spawn(process.execPath, [
    '--require', path.join(__dirname, 'fixtures/upstream.cjs'), path.join(__dirname, '../server.js'),
  ], {
    env: {
      ...process.env,
      HOST: '127.0.0.1', PORT: '0', API_KEY: 'api-test-key',
      PROXY_ENV_FILE: path.join(directory, 'no-env'), OUTPUT_DIR: directory,
      HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '',
      IMAGE_COOLDOWN_MS: '60', IMAGE_RETRY_DELAY_MS: '0',
      MAX_CONCURRENCY: '2', MAX_QUEUE: '3', REQUEST_TIMEOUT_MS: '800',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
  });
  let logs = '';
  const logEvents = new EventEmitter();
  child.stderr.on('data', (chunk) => { logs += chunk; logEvents.emit('change'); });
  const baseUrl = await new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      logs += chunk;
      logEvents.emit('change');
      const ready = logs.match(/TEST_PORT=(\d+)/);
      if (ready) resolve(`http://127.0.0.1:${ready[1]}`);
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(`API exited before readiness: ${logs}`)));
  });
  const headers = { Authorization: 'Bearer api-test-key', 'Content-Type': 'application/json' };
  const post = (route, body) => fetch(baseUrl + route, { method: 'POST', headers, body: JSON.stringify(body) });
  const chat = (body) => post('/v1/chat/completions', { messages: [{ role: 'user', content: 'hello' }], ...body });
  const waitForLog = async (pattern) => {
    while (!pattern.test(logs)) await once(logEvents, 'change');
  };

  await t.test('authentication, health, models, and request errors', async () => {
    assert.equal((await fetch(baseUrl + '/health')).status, 401);
    assert.equal((await fetch(baseUrl + '/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
    })).status, 401);
    assert.equal((await fetch(baseUrl + '/health', { headers })).status, 200);
    const models = await (await fetch(baseUrl + '/v1/models', { headers })).json();
    assert.equal(models.object, 'list');
    assert.ok(models.data.length > 0);
    assert.equal((await post('/v1/chat/completions', {})).status, 400);
    assert.equal((await post('/v1/images/generations', {})).status, 400);
    assert.equal((await fetch(baseUrl + '/missing', { headers })).status, 404);
    assert.equal((await fetch(baseUrl + '/v1/chat/completions', { method: 'POST', headers, body: '{' })).status, 400);
    const limited = await chat({ messages: [{ role: 'user', content: 'upstream-error' }] });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).error.code, 'ERR_RATE_LIMIT');
    const streamLimited = await chat({ stream: true, messages: [{ role: 'user', content: 'upstream-error' }] });
    assert.equal(streamLimited.status, 429);
    assert.match(streamLimited.headers.get('content-type'), /application\/json/);
    assert.doesNotMatch(logs, /api-test-key/);
  });

  await t.test('chat completion and streamed reasoning, text, and usage', async () => {
    const response = await chat({});
    assert.equal(response.status, 200);
    const completion = await response.json();
    assert.equal(completion.object, 'chat.completion');
    assert.equal(completion.choices[0].message.content, 'Hello from the upstream fixture.');
    assert.equal(completion.choices[0].message.reasoning_content, 'Test reasoning.');
    assert.equal(completion.choices[0].finish_reason, 'stop');
    const stream = await chat({ stream: true, stream_options: { include_usage: true } });
    assert.match(stream.headers.get('content-type'), /text\/event-stream/);
    const payloads = (await stream.text()).split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6));
    assert.equal(payloads.pop(), '[DONE]');
    const events = payloads.map(JSON.parse);
    assert.equal(events.flatMap((event) => event.choices).map((choice) => choice.delta.content || '').join(''), completion.choices[0].message.content);
    assert.ok(events.some((event) => event.choices.some((choice) => choice.delta.reasoning_content)));
    assert.ok(events.at(-1).usage.total_tokens > 0);
  });

  await t.test('invalid models, unsupported constraints, and image counts fail explicitly', async () => {
    assert.equal((await chat({ model: 'nonexistent-model' })).status, 404);
    for (const body of [{ max_tokens: 1 }, { max_completion_tokens: 1 }, { stop: ['END'] }, { response_format: { type: 'json_object' } }]) {
      const response = await chat(body);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, 'ERR_UNSUPPORTED_PARAMETER');
    }
    for (const n of [0, -1, 1.5, 5, 'two', null]) {
      const response = await post('/v1/images/generations', { prompt: 'test', n });
      assert.equal(response.status, 400, `invalid n=${JSON.stringify(n)}`);
    }
    assert.equal((await post('/v1/images/generations', { prompt: 'test', response_format: 'invalid' })).status, 400);
  });

  await t.test('tool calls survive split tags in streaming and non-streaming requests', async () => {
    const body = {
      messages: [{ role: 'user', content: 'call-weather' }],
      tools: [{ type: 'function', function: { name: 'weather', parameters: { type: 'object' } } }],
      tool_choice: 'required',
    };
    const result = await (await chat(body)).json();
    assert.equal(result.choices[0].finish_reason, 'tool_calls');
    assert.equal(result.choices[0].message.tool_calls[0].function.name, 'weather');
    assert.deepEqual(JSON.parse(result.choices[0].message.tool_calls[0].function.arguments), { city: 'London' });
    const text = await (await chat({ ...body, stream: true })).text();
    assert.match(text, /"finish_reason":"tool_calls"/);
    assert.match(text, /"name":"weather"/);
    assert.doesNotMatch(text, /<__tool_call>/);
    for (const stream of [false, true]) {
      const missing = await chat({ ...body, messages: [{ role: 'user', content: 'hello' }], stream });
      assert.equal(missing.status, 502);
      const wrong = await chat({ ...body, tools: [...body.tools, { type: 'function', function: { name: 'other' } }],
        tool_choice: { type: 'function', function: { name: 'other' } }, stream });
      assert.equal(wrong.status, 502);
    }
    assert.equal((await chat({ ...body, tool_choice: { type: 'function', function: { name: 'missing' } } })).status, 400);
    assert.equal((await chat({ tools: [{ type: 'function', function: { name: 'strict', strict: true } }] })).status, 400);
    const schema = { type: 'object', properties: { unit: { type: 'string', enum: ['celsius', 'fahrenheit'] } }, required: ['unit'] };
    const probe = await (await chat({ messages: [{ role: 'user', content: 'schema-probe' }],
      tools: [{ type: 'function', function: { name: 'weather', description: 'A detailed weather description', parameters: schema } }],
    })).json();
    assert.match(probe.choices[0].message.content, /A detailed weather description/);
    assert.ok(probe.choices[0].message.content.includes(JSON.stringify(schema)));
  });

  await t.test('concurrent image generation observes the configured start cooldown', async () => {
    const offset = logs.length;
    const responses = await Promise.all([1, 2].map(() => post('/v1/images/generations', { prompt: 'cooldown' })));
    assert.ok(responses.every((response) => response.status === 200));
    const starts = [...logs.slice(offset).matchAll(/FIXTURE_IMAGE_START (\d+)/g)].map((match) => Number(match[1]));
    assert.equal(starts.length, 2);
    assert.ok(starts[1] - starts[0] >= 40, `image starts only ${starts[1] - starts[0]}ms apart`);
  });

  await t.test('generated images return base64 or authenticated downloadable files', async () => {
    const encoded = await (await post('/v1/images/generations', { prompt: 'test', response_format: 'b64_json', n: 2 })).json();
    assert.equal(encoded.data.length, 2);
    assert.ok(Buffer.from(encoded.data[0].b64_json, 'base64').length > 0);
    const response = await post('/v1/images/generations', { prompt: 'test', response_format: 'url' });
    assert.equal(response.status, 200);
    const image = (await response.json()).data[0];
    assert.equal((await fetch(image.url)).status, 401);
    const file = await fetch(image.url, { headers });
    assert.equal(file.status, 200);
    assert.match(file.headers.get('content-type'), /image\/png/);
    assert.ok((await file.arrayBuffer()).byteLength > 0);
    assert.equal((await fetch(baseUrl + '/files/package.json', { headers })).status, 404);
  });

  await t.test('reference limits and local network image URLs are rejected', async () => {
    assert.equal((await post('/v1/images/generations', { prompt: 'test', images: ['a', 'b', 'c', 'd'] })).status, 400);
    for (const url of ['http://127.0.0.1/image.png', 'http://[::1]/image.png', 'http://localhost/image.png',
      'http://[::ffff:127.0.0.1]/image.png', 'http://[::ffff:10.0.0.1]/image.png', 'http://[fe90::1]/image.png']) {
      const response = await chat({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, 'ERR_BAD_IMAGE');
    }
  });

  await t.test('remote image downloads pin DNS and stop reading oversized chunked bodies', async () => {
    const message = (host) => [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `http://${host}/test.png` } }] }];
    const valid = await chat({ messages: message('image.fixture.invalid') });
    assert.equal(valid.status, 200);
    assert.match(logs, /FIXTURE_PINNED \[\{"address":"93\.184\.216\.34","family":4\}\]/);
    const tooLarge = await chat({ messages: message('oversized.fixture.invalid') });
    assert.equal(tooLarge.status, 400);
    assert.equal((await tooLarge.json()).error.code, 'ERR_BAD_IMAGE');
    const canceled = logs.match(/FIXTURE_DOWNLOAD_CANCELED (\d+)/);
    assert.ok(canceled);
    assert.ok(Number(canceled[1]) <= 22, `read ${canceled[1]} MiB before canceling`);
  });

  await t.test('queue admission, disconnects, and deadlines cancel work', async () => {
    const active = [new AbortController(), new AbortController()];
    const run = (label, controller) => fetch(baseUrl + '/v1/chat/completions', {
      method: 'POST', headers, body: JSON.stringify({ messages: [{ role: 'user', content: label }] }),
      signal: controller.signal,
    }).catch((error) => error);
    const first = run('wait-for-abort-one', active[0]);
    const second = run('wait-for-abort-two', active[1]);
    await waitForLog(/FIXTURE_WAIT wait-for-abort-one/);
    await waitForLog(/FIXTURE_WAIT wait-for-abort-two/);
    const queuedController = new AbortController();
    const queued = run('queued-probe', queuedController);
    await waitForLog(/waiting active=2 waiting=0/);
    const full = await chat({ stream: true });
    assert.equal(full.status, 429);
    assert.equal((await full.json()).error.code, 'ERR_QUEUE_FULL');
    queuedController.abort();
    await queued;
    await waitForLog(/canceled while waiting/);
    active.forEach((controller) => controller.abort());
    await Promise.all([first, second]);
    await waitForLog(/FIXTURE_ABORT wait-for-abort-one/);
    await waitForLog(/FIXTURE_ABORT wait-for-abort-two/);
    assert.doesNotMatch(logs, /FIXTURE_QUEUED_EXECUTED/);
    const timeout = await chat({ messages: [{ role: 'user', content: 'wait-for-abort-deadline' }] });
    assert.equal(timeout.status, 504);
    assert.equal((await timeout.json()).error.code, 'ERR_REQUEST_TIMEOUT');
    const health = await (await fetch(baseUrl + '/health', { headers })).json();
    assert.equal(health.queue.pending, 0);
    assert.equal(health.queue.active, 0);
  });

  await t.test('deadline releases queue slots during unresolved DNS', async () => {
    const started = Date.now();
    const response = await chat({ messages: [{ role: 'user', content: [
      { type: 'image_url', image_url: { url: 'http://slow.fixture.invalid/image.png' } },
    ] }] });
    assert.equal(response.status, 504);
    assert.equal((await response.json()).error.code, 'ERR_REQUEST_TIMEOUT');
    assert.ok(Date.now() - started < 1600);
    const health = await (await fetch(baseUrl + '/health', { headers })).json();
    assert.equal(health.queue.pending, 0);
    assert.equal(health.queue.active, 0);
  });

  await t.test('deadline closes unfinished authenticated request bodies', async () => {
    for (const contentType of ['application/json', 'image/png']) {
      const started = Date.now();
      const response = await new Promise((resolve, reject) => {
        const request = http.request(baseUrl + '/v1/chat/completions', {
          method: 'POST', headers: { ...headers, 'Content-Type': contentType },
        }, (res) => {
          let body = '';
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
        });
        request.on('error', reject);
        request.setTimeout(2000, () => request.destroy(new Error('upload deadline was not enforced')));
        request.write('{');
      });
      assert.equal(response.status, 504);
      assert.equal(response.body.error.code, 'ERR_REQUEST_TIMEOUT');
      assert.ok(Date.now() - started < 1600);
    }
  });

  await t.test('shutdown aborts active upstream work and exits cleanly', async () => {
    const request = chat({ messages: [{ role: 'user', content: 'wait-for-abort-shutdown' }] }).catch((error) => error);
    await waitForLog(/FIXTURE_WAIT wait-for-abort-shutdown/);
    child.kill('SIGTERM');
    const [code, signal] = await exited;
    await request;
    assert.equal(code, 0);
    assert.equal(signal, null);
    assert.match(logs, /FIXTURE_ABORT wait-for-abort-shutdown/);
  });
});
