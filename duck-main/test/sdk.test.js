'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  DuckAIClient, CaptchaRequiredError,
  createHttpCaptchaSolver, createTopkCaptchaSolver, createBinaryCaptchaSolver,
} = require('../src');
const { collectSse } = require('../src/sse');

const event = (value) => `data: ${JSON.stringify(value)}\n\n`;
const answer = (text = 'ok') => event({ role: 'assistant', message: text }) + 'data: [DONE]\n\n';
const stream = (body) => new Response(body, { headers: { 'content-type': 'text/event-stream' } });
const challenge = 'ERR_CHALLENGE<>418<>anomaly<>reason<>{"p":"first-second","q":"ducks"}';

function client(options = {}) {
  const result = new DuckAIClient({ timeout: 0, ...options });
  result._saveCaptchaFailure = async () => null;
  return result;
}

test('SSE errors normalize raw, JSON-string, object and ordinary data encodings', async () => {
  const encodings = [
    `event: error\ndata: ${challenge}\n\n`,
    `event: error\n${event(challenge)}`,
    `event: error\n${event({ type: 'ERR_CHALLENGE', cd: { p: 'first-second' }, status: 418 })}`,
    event({ type: 'ERR_CHALLENGE', message: challenge }),
    event({ error: { type: 'ERR_CHALLENGE', challenge: { p: 'first-second' } } }),
    `data: ${challenge}\n\n`,
    event(challenge),
  ];
  for (const encoding of encodings) {
    const sdk = client();
    sdk._chatOnce = async () => stream(encoding);
    await assert.rejects(sdk.chat({ prompt: 'test', maxRetries: 0 }), (error) => {
      assert.ok(error instanceof CaptchaRequiredError);
      assert.deepEqual(error.captcha.ids, ['first', 'second']);
      return true;
    });
  }
  await assert.rejects(collectSse(stream(event({ type: 'ERR_RATE_LIMIT', message: 'limited' }))),
    (error) => error.event.type === 'ERR_RATE_LIMIT');
});

test('SSE requires DONE and preserves literal title markers in message JSON', async () => {
  await assert.rejects(collectSse(stream(event({ role: 'assistant', message: 'partial' }))),
    (error) => error.code === 'ERR_STREAM_EOF');
  const text = 'Literal [CHAT_TITLE:demo] requested';
  const result = await collectSse(stream('data: [CHAT_TITLE:actual title]\n\n' + answer(text)));
  assert.equal(result.text, text);
  assert.equal(result.title, 'actual title');
  assert.equal(result.done, true);
});

test('HTTP captcha errors share SSE normalization and preserve caller signal', async () => {
  const sdk = client();
  const controller = new AbortController();
  for (const payload of [challenge, JSON.stringify(challenge), JSON.stringify({ error: { message: challenge } })]) {
    await assert.rejects(sdk._responseError(new Response(payload, { status: 418 }), { signal: controller.signal }),
      (error) => error instanceof CaptchaRequiredError && error.status === 418
        && error.captcha.signal === controller.signal && error.captcha.ids[0] === 'first');
  }
});

test('DONE stops an open transport, ignores following events and cancels its reader', { timeout: 1000 }, async () => {
  let canceled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(answer('complete') + event({ type: 'ERR_UPSTREAM' })));
    },
    cancel() { canceled = true; },
  });
  assert.equal((await collectSse(new Response(body))).text, 'complete');
  assert.equal(canceled, true);
  assert.equal(body.locked, false);
});

test('SSE cancels unread bodies on parser errors and aborts blocked reads', { timeout: 1000 }, async () => {
  let canceled = 0;
  const failingBody = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('event: error\ndata: broken\n\n')); },
    cancel() { canceled += 1; },
  });
  await assert.rejects(collectSse(new Response(failingBody)));
  assert.equal(canceled, 1);
  const controller = new AbortController();
  const waitingBody = new ReadableStream({ cancel() { canceled += 1; } });
  const pending = collectSse(new Response(waitingBody), { signal: controller.signal });
  controller.abort(new Error('stop read'));
  await assert.rejects(pending, (error) => error === controller.signal.reason);
  assert.equal(canceled, 2);
  assert.equal(waitingBody.locked, false);
});

test('SSE handles split UTF-8, framing and DONE without a final newline', async () => {
  const bytes = new TextEncoder().encode(answer('hello \u00e9').trimEnd());
  const body = new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  assert.equal((await collectSse(new Response(body))).text, 'hello \u00e9');
});

test('VQD retries remain available before externally observable output', async () => {
  const sdk = client();
  let attempts = 0;
  let refreshes = 0;
  sdk.bootstrap = async () => { refreshes += 1; return 'test'; };
  sdk._chatOnce = async () => stream(++attempts === 1
    ? event({ role: 'assistant', message: 'discarded internal text' }) + event({ type: 'ERR_INVALID_VQD' })
    : answer('complete'));
  assert.equal((await sdk.chat({ prompt: 'test' })).text, 'complete');
  assert.equal(attempts, 2);
  assert.equal(refreshes, 1);
});

for (const callback of ['onText', 'onReasoning', 'onEvent', 'onChunk', 'onRaw']) {
  test(`VQD retries stop after ${callback} observes output`, async () => {
    const sdk = client();
    let attempts = 0;
    let observed = 0;
    const prefix = callback === 'onRaw' ? 'data: unstructured\n\n'
      : event({ role: callback === 'onReasoning' ? 'reasoning' : 'assistant', message: 'prefix' });
    sdk._chatOnce = async () => {
      attempts += 1;
      return stream(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(prefix));
          controller.enqueue(new TextEncoder().encode(event({ type: 'ERR_INVALID_VQD' })));
          controller.close();
        },
      }));
    };
    await assert.rejects(sdk.chat({ prompt: 'test', [callback]: () => { observed += 1; } }),
      (error) => error.code === 'ERR_INVALID_VQD' && error.outputEmitted === true);
    assert.equal(attempts, 1);
    assert.ok(observed > 0);
  });
}

test('captcha recovery stops after observable text', async () => {
  let solverCalls = 0;
  const sdk = client({ captchaSolver: async () => { solverCalls += 1; return [0]; } });
  sdk._chatOnce = async () => stream(event({ role: 'assistant', message: 'prefix' }) + event(challenge));
  await assert.rejects(sdk.chat({ prompt: 'test', onText() {} }),
    (error) => error instanceof CaptchaRequiredError && error.outputEmitted);
  assert.equal(solverCalls, 0);
});

test('captcha replacement consumes solve budget and final successful solve resumes chat', async () => {
  const sdk = client();
  const controller = new AbortController();
  const submissions = [];
  sdk.bootstrap = async () => 'test';
  sdk.request = async (url, options) => {
    assert.equal(options.signal, controller.signal);
    submissions.push(new URL(url, sdk.baseUrl).searchParams.get('p'));
    return new Response(submissions.length === 1
      ? '{"sc":true,"p":"replacement-other","i":1}'
      : '{"e":false,"sc":false}');
  };
  let chats = 0;
  sdk._chatOnce = async () => {
    if (++chats === 1) throw new CaptchaRequiredError(sdk.createCaptcha({ p: 'first-second', q: 'ducks' }));
    return stream(answer('after final solve'));
  };
  const seen = [];
  const result = await sdk.chat({
    prompt: 'test', signal: controller.signal, maxCaptchaRounds: 2,
    onCaptcha: async function(captcha) {
      assert.equal(arguments.length, 1);
      assert.equal(captcha.signal, controller.signal);
      seen.push(captcha.ids[0]);
      return [0];
    },
  });
  assert.equal(result.text, 'after final solve');
  assert.deepEqual(seen, ['first', 'replacement']);
  assert.deepEqual(submissions, ['first-second', 'replacement-other']);
  assert.equal(chats, 2);
});

test('captcha replacement loops stop at the configured solve budget', async () => {
  const sdk = client();
  let solves = 0;
  const captcha = sdk.createCaptcha({ p: 'first-second' });
  captcha.solve = async () => ({ ok: false, retryable: true, challenge: captcha, raw: { sc: true } });
  sdk._chatOnce = async () => { throw new CaptchaRequiredError(captcha); };
  await assert.rejects(sdk.chat({ prompt: 'test', maxCaptchaRounds: 2, onCaptcha: async () => { solves += 1; return [0]; } }),
    (error) => error.code === 'ERR_CAPTCHA_UNSOLVED');
  assert.equal(solves, 2);
});

test('a final successful solve permits exactly one new chat before another challenge exhausts the budget', async () => {
  const sdk = client();
  let chats = 0;
  let solves = 0;
  const captcha = sdk.createCaptcha({ p: 'first' });
  captcha.solve = async () => ({ ok: true });
  sdk._chatOnce = async () => { chats += 1; throw new CaptchaRequiredError(captcha); };
  await assert.rejects(sdk.chat({ prompt: 'test', maxCaptchaRounds: 1, onCaptcha: async () => { solves += 1; return [0]; } }),
    (error) => error.code === 'ERR_CAPTCHA_UNSOLVED');
  assert.equal(chats, 2);
  assert.equal(solves, 1);
});

test('zero captcha budget still permits a normal chat and never invokes a solver', async () => {
  const sdk = client({ captchaSolver: async () => assert.fail('solver must not run') });
  sdk._chatOnce = async () => stream(answer());
  assert.equal((await sdk.chat({ prompt: 'test', maxCaptchaRounds: 0 })).text, 'ok');
  sdk._chatOnce = async () => { throw new CaptchaRequiredError(sdk.createCaptcha({ p: 'first' })); };
  await assert.rejects(sdk.chat({ prompt: 'test', maxCaptchaRounds: 0 }), (error) => error.code === 'ERR_CAPTCHA_UNSOLVED');
  for (const invalid of [-1, 1.5, Infinity, NaN]) {
    await assert.rejects(sdk.chat({ prompt: 'test', maxCaptchaRounds: invalid }), (error) => error.code === 'ERR_BAD_REQUEST');
  }
});

test('pre-aborted chat starts no bootstrap or transport work', async () => {
  const controller = new AbortController();
  controller.abort(new Error('already canceled'));
  const sdk = client({ fetch: async () => assert.fail('fetch must not run') });
  await assert.rejects(sdk.chat({ prompt: 'test', signal: controller.signal }), (error) => error === controller.signal.reason);
});

test('caller cancellation reaches bootstrap, proof, captcha images and submission fetches', async () => {
  for (const phase of ['bootstrap', 'proof', 'image', 'submission']) {
    const controller = new AbortController();
    const sdk = client({ fetch: async (_url, options) => {
      assert.equal(options.signal.aborted, false);
      controller.abort(new Error(`cancel ${phase}`));
      assert.equal(options.signal.aborted, true);
      throw options.signal.reason;
    } });
    if (phase !== 'bootstrap') {
      sdk.feVersion = 'test';
      sdk._feFetchedAt = Date.now();
    }
    const captcha = sdk.createCaptcha({ p: 'first-second' }, { signal: controller.signal });
    const pending = phase === 'bootstrap' ? sdk.bootstrap({ signal: controller.signal })
      : phase === 'proof' ? sdk._fetchProof({ signal: controller.signal })
        : phase === 'image' ? captcha.fetchImage(0) : captcha.solve([0]);
    await assert.rejects(pending, (error) => error === controller.signal.reason);
  }
});

test('canceling a custom captcha callback prevents submission and another chat', async () => {
  const sdk = client();
  const controller = new AbortController();
  let chats = 0;
  const captcha = sdk.createCaptcha({ p: 'first' });
  captcha.solve = async () => assert.fail('submission must not run');
  sdk._chatOnce = async () => { chats += 1; throw new CaptchaRequiredError(captcha); };
  await assert.rejects(sdk.chat({
    prompt: 'test', signal: controller.signal,
    onCaptcha: async () => { controller.abort(new Error('cancel callback')); return [0]; },
  }), (error) => error === controller.signal.reason);
  assert.equal(chats, 1);
});

for (const [name, factory] of [['json', createHttpCaptchaSolver], ['topk', createTopkCaptchaSolver], ['binary', createBinaryCaptchaSolver]]) {
  test(`${name} solver propagates cancellation without retries or wrapping the abort reason`, async () => {
    const controller = new AbortController();
    let requests = 0;
    const captcha = {
      signal: controller.signal, tiles: [{ index: 0 }],
      fetchImage: async (_index, options) => {
        assert.equal(options.signal, controller.signal);
        return { data: Buffer.from('image'), dataUrl: 'data:image/jpeg;base64,aW1hZ2U=', mimeType: 'image/jpeg' };
      },
    };
    const solve = factory({ endpoint: 'http://solver.test/', timeout: 1000, retries: 4,
      fetch: async (_url, options) => {
        requests += 1;
        controller.abort(new Error('cancel local solver'));
        assert.equal(options.signal.aborted, true);
        throw options.signal.reason;
      },
    });
    await assert.rejects(solve(captcha), (error) => error === controller.signal.reason);
    assert.equal(requests, 1);
    await assert.rejects(solve(captcha), (error) => error === controller.signal.reason);
    assert.equal(requests, 1);
  });
}
