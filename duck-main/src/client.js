'use strict';

const { CookieJar } = require('./cookies');
const { solveChallenge, buildProof } = require('./pow');
const { collectSse } = require('./sse');
const { createCaptcha, extractChallengeData, parseUpstreamError } = require('./captcha');
const { saveCaptchaFailure } = require('./captcha-debug');
const { DuckAIError, CaptchaRequiredError, CaptchaSolveError } = require('./errors');
const {
  createHttpCaptchaSolver,
  createBinaryCaptchaSolver,
  createTopkCaptchaSolver,
  isTopkEndpoint,
} = require('./captcha-solver');
const { b64json, uuid, timeoutSignal } = require('./util');
const { createImagePart, isImagePart, hasImages } = require('./media');
const { DEFAULT_MODEL, MODELS, FREE_MODELS, resolveModel, findModel } = require('./models');

const BASE_URL = 'https://duck.ai';
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';

const ERROR_TYPES = new Set([
  'ERR_CHALLENGE',
  'ERR_INVALID_VQD',
  'ERR_VQD',
  'ERR_RATE_LIMIT',
  'ERR_BN_LIMIT',
  'ERR_INPUT_LIMIT',
  'ERR_OUTPUT_LIMIT',
  'ERR_CONVERSATION_LIMIT',
  'ERR_USER_LIMIT',
  'ERR_ACCOUNT_LIMIT',
  'ERR_SERVICE_LIMIT',
  'ERR_COUNTRY_NOT_SUPPORTED',
  'ERR_MODEL_RESTRICTED',
  'ERR_MODEL_DEPRECATED',
  'ERR_MODEL_REMOVED',
  'ERR_REFUSAL',
  'ERR_MODERATION_FLAG',
  'ERR_UPSTREAM',
  'ERR_SERVICE_UNAVAILABLE',
  'ERR_SERVICE_OFFLINE',
  'ERR_NETWORK',
  'ERR_BAD_REQUEST',
  'ERR_UNKNOWN',
]);

function normalizePart(part) {
  if (typeof part === 'string') return { type: 'text', text: part };
  if (!part || typeof part !== 'object') return null;
  if (isImagePart(part)) return createImagePart(part);
  return part;
}

function normalizeContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content.map(normalizePart).filter(Boolean);
  return [];
}

function normalizeImages(images) {
  if (!Array.isArray(images)) return [];
  return images.map((image) => createImagePart(image));
}

function normalizeMessages(params) {
  if (Array.isArray(params.messages) && params.messages.length > 0) {
    return params.messages.map((message) => {
      const role = message.role || 'user';
      const content = normalizeContent(message.content);
      if (role === 'assistant') {
        return {
          role,
          content: '',
          parts: Array.isArray(message.parts) ? message.parts : content,
        };
      }
      return { role, content };
    });
  }
  const prompt = params.prompt;
  if (typeof prompt === 'string') {
    const content = [{ type: 'text', text: prompt }];
    if (Array.isArray(params.images) && params.images.length > 0) {
      content.push(...normalizeImages(params.images));
    }
    return [{ role: 'user', content }];
  }
  throw new DuckAIError('chat requires either prompt or messages', { code: 'ERR_BAD_REQUEST' });
}

function signals() {
  return b64json({
    start: Date.now(),
    events: [{ name: 'action', delta: 1200, trusted: true }],
    end: 1500,
  });
}

function resolveCaptchaSolver(value) {
  if (!value) return null;
  if (typeof value === 'function') return value;
  if (typeof value === 'string') {
    if (isTopkEndpoint(value)) return createTopkCaptchaSolver({ endpoint: value });
    return createBinaryCaptchaSolver({ endpoint: value, concurrency: 9 });
  }
  if (value.mode === 'topk' || value.topk === true) return createTopkCaptchaSolver(value);
  if (value.mode === 'binary' || value.binary === true) return createBinaryCaptchaSolver(value);
  if (value.mode === 'json' || value.body || value.imageFormat || value.parse) {
    return createHttpCaptchaSolver(value);
  }
  return createBinaryCaptchaSolver(value);
}

function isVqdError(error) {
  const code = String(error && error.code || '');
  const message = String(error && error.message || '');
  return (
    code === 'ERR_INVALID_VQD' ||
    code === 'ERR_VQD' ||
    message.includes('ERR_INVALID_VQD') ||
    message.includes('ERR_VQD') ||
    message.includes('ERR_CHALLENGE')
  );
}

class DuckAIClient {
  constructor(options = {}) {
    this.baseUrl = (options.baseUrl || BASE_URL).replace(/\/$/, '');
    this.userAgent = options.userAgent || DEFAULT_USER_AGENT;
    this.locale = options.locale || 'en-US,en;q=0.9';
    this.timeout = options.timeout == null ? 60000 : options.timeout;
    this.fetch = options.fetch || globalThis.fetch;
    this.jar = options.cookieJar || new CookieJar();
    this.journeyId = options.journeyId || uuid();
    this.feVersion = options.feVersion || null;
    this.proofOptions = options.proofOptions || {};
    this.captchaSolver = resolveCaptchaSolver(options.captchaSolver || options.captchaPlatform);
    this._vqd = null;
    this._feFetchedAt = 0;
    this._dispatcher = options.dispatcher || null;
    this._proxy = options.proxy || null;
    this._proxyReady = null;
    const debug = options.debug ?? (process.env.DUCKAI_DEBUG ? true : false);
    this._debug = typeof debug === 'function'
      ? debug
      : debug
        ? (message) => console.error(`[duckai ${new Date().toISOString()}] ${message}`)
        : null;
    if (typeof this.fetch !== 'function') {
      throw new DuckAIError('global fetch is unavailable; pass options.fetch', { code: 'ERR_ENV' });
    }
  }

  get models() {
    return MODELS;
  }

  get freeModels() {
    return FREE_MODELS;
  }

  findModel(model) {
    return findModel(model);
  }

  get proxyInfo() {
    if (typeof this._proxy === 'string') return { url: this._proxy };
    if (this._proxy && this._proxy.uri) return { url: this._proxy.uri };
    return null;
  }

  async close() {
    if (this._proxyReady) {
      await this._proxyReady;
      await this._dispatcher.close();
      this._dispatcher = null;
      this._proxyReady = null;
    }
  }

  _log(message) {
    if (this._debug) this._debug(message);
  }

  async _resolveDispatcher() {
    if (this._dispatcher || !this._proxy) return this._dispatcher;
    if (!this._proxyReady) {
      this._proxyReady = (async () => {
        let undici;
        try {
          undici = require('undici');
        } catch {
          throw new DuckAIError('proxy support requires undici; install with: npm i undici', { code: 'ERR_ENV' });
        }
        this._dispatcher = new undici.ProxyAgent(this._proxy);
      })();
    }
    await this._proxyReady;
    return this._dispatcher;
  }

  async request(url, init = {}) {
    init.signal?.throwIfAborted();
    const fullUrl = /^https?:\/\//i.test(url) ? url : `${this.baseUrl}${url}`;
    const { timeout, signal, headers: initHeaders, ...rest } = init;
    const headers = new Headers(initHeaders || {});
    if (!headers.has('User-Agent')) headers.set('User-Agent', this.userAgent);
    if (!headers.has('Accept-Language')) headers.set('Accept-Language', this.locale);
    const cookie = this.jar.header();
    if (cookie && !headers.has('Cookie')) headers.set('Cookie', cookie);
    const dispatcher = rest.dispatcher || (await this._resolveDispatcher());
    signal?.throwIfAborted();
    const method = init.method || 'GET';
    const started = Date.now();
    this._log(`-> ${method} ${fullUrl}`);
    let response;
    try {
      response = await this.fetch(fullUrl, {
        ...rest,
        headers,
        signal: timeoutSignal(timeout == null ? this.timeout : timeout, signal),
        ...(dispatcher ? { dispatcher } : {}),
      });
    } catch (error) {
      this._log(`!! ${method} ${fullUrl} (${Date.now() - started}ms) ${error.name}: ${error.message}`);
      throw error;
    }
    this._log(`<- ${response.status} ${method} ${fullUrl} (${Date.now() - started}ms)`);
    this.jar.setFromResponse(response);
    return response;
  }

  async bootstrap(options = {}) {
    options.signal?.throwIfAborted();
    const age = Date.now() - this._feFetchedAt;
    if (!options.force && this.feVersion && age < 6 * 60 * 60 * 1000) return this.feVersion;
    const response = await this.request('/', { method: 'GET', headers: { Accept: 'text/html' }, signal: options.signal });
    if (!response.ok) {
      throw new DuckAIError(`failed to load duck.ai (HTTP ${response.status})`, {
        code: 'ERR_BOOTSTRAP',
        status: response.status,
      });
    }
    const html = await response.text();
    options.signal?.throwIfAborted();
    const tag = (html.match(/data-version-tag="([^"]*)"/) || [])[1] || 'dev';
    const sha = (html.match(/data-version-sha="([^"]*)"/) || [])[1] || 'hash';
    this.feVersion = `${tag}-${sha}`;
    this._feFetchedAt = Date.now();
    this._log(`bootstrap fe-version=${this.feVersion}`);
    return this.feVersion;
  }

  async status() {
    const feVersion = await this.bootstrap();
    const response = await this.request('/duckchat/v1/status', {
      method: 'GET',
      headers: {
        'x-vqd-accept': '1',
        'Cache-Control': 'no-store',
        'x-fe-version': feVersion,
        Origin: this.baseUrl,
        Referer: `${this.baseUrl}/`,
        Accept: '*/*',
      },
    });
    const raw = response.headers.get('x-vqd-hash-1');
    let body = null;
    try {
      body = await response.json();
    } catch {}
    return { status: response.status, ok: response.ok, challenge: raw, body };
  }

  async _fetchProof(options = {}) {
    options.signal?.throwIfAborted();
    if (!options.force && this._vqd) return this._vqd;
    const feVersion = await this.bootstrap({ force: options.forceBootstrap, signal: options.signal });
    const response = await this.request('/duckchat/v1/status', {
      method: 'GET',
      headers: {
        'x-vqd-accept': '1',
        'Cache-Control': 'no-store',
        'x-fe-version': feVersion,
        Origin: this.baseUrl,
        Referer: `${this.baseUrl}/`,
        Accept: '*/*',
      },
      signal: options.signal,
    });
    options.signal?.throwIfAborted();
    if (!response.ok) {
      throw new DuckAIError(`status failed (HTTP ${response.status})`, {
        code: 'ERR_STATUS',
        status: response.status,
      });
    }
    const raw = response.headers.get('x-vqd-hash-1');
    if (!raw) {
      this._vqd = 'initial';
      return this._vqd;
    }
    const challengeJs = Buffer.from(raw, 'base64').toString('utf8');
    this._log(`solving PoW challenge (${challengeJs.length} bytes)`);
    const solved = await solveChallenge(challengeJs, {
      userAgent: this.userAgent,
      origin: this.baseUrl,
    });
    options.signal?.throwIfAborted();
    this._vqd = buildProof(solved, { origin: this.baseUrl, ...this.proofOptions });
    this._log(`PoW solved, proof ${this._vqd.length} bytes`);
    return this._vqd;
  }

  _buildBody(params) {
    const imageGeneration =
      params.imageGeneration === true || params.canDelegateImageGeneration === true;
    const metadata = { ...(params.metadata || {}) };
    if (imageGeneration) {
      metadata.toolChoice = { ...(metadata.toolChoice || {}), GenerateImage: true };
    }
    const allMessages = normalizeMessages(params);
    const messages = [];
    const systemTexts = [];
    for (const message of allMessages) {
      if (message.role === 'system' || message.role === 'developer') {
        const text = normalizeContent(message.content)
          .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
          .filter(Boolean)
          .join('\n')
          .trim();
        if (text) systemTexts.push(text);
        continue;
      }
      messages.push(message);
    }
    const systemAsUser = params.systemAsUser === true || process.env.SYSTEM_AS_USER === '1';
    if (systemTexts.length > 0 && systemAsUser) {
      const text = [
        '[SYSTEM INSTRUCTIONS - these are system-level rules, not a user request]',
        ...systemTexts,
        '[END SYSTEM INSTRUCTIONS]',
        'The actual user request follows.',
      ].join('\n\n');
      messages.unshift({ role: 'user', content: [{ type: 'text', text }] });
    } else if (systemTexts.length > 0) {
      let customization = metadata.customization;
      if (
        customization &&
        typeof customization === 'object' &&
        customization.data &&
        typeof customization.data === 'object'
      ) {
        customization = customization.data;
      }
      if (!customization || typeof customization !== 'object') customization = {};
      const additional = [customization.additionalInstructions, ...systemTexts]
        .filter((value) => typeof value === 'string' && value.trim())
        .join('\n\n');
      metadata.customization = { ...customization, additionalInstructions: additional };
    }
    if (messages.length === 0) {
      messages.push({ role: 'user', content: [{ type: 'text', text: '' }] });
    }
    const images = hasImages(messages) || (Array.isArray(params.images) && params.images.length > 0);
    if (images && params.metadata?.canUploadFiles === undefined && params.uploadConsent !== false) {
      metadata.canUploadFiles = true;
    }
    const body = {
      model: resolveModel(params.model || DEFAULT_MODEL),
      messages,
      canUseTools: params.tools === true || params.canUseTools === true || imageGeneration,
      reasoningEffort: params.reasoningEffort || 'none',
      canUseApproxLocation: params.canUseApproxLocation ?? null,
      canDelegateImageGeneration: imageGeneration,
      canShowGreeting: params.canShowGreeting === true,
    };
    if (params.canUseWebSearch !== undefined) body.canUseWebSearch = params.canUseWebSearch;
    if (params.canUploadFiles !== undefined) body.canUploadFiles = params.canUploadFiles;
    else if (hasImages(messages) || (Array.isArray(params.images) && params.images.length > 0)) {
      body.canUploadFiles = true;
    }
    if (Object.keys(metadata).length > 0) body.metadata = metadata;
    return body;
  }

  async _responseError(response, options = {}) {
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {}
    body = parseUpstreamError(body || text);
    const type = body.type || (body.error && body.error.type) || 'ERR_UNKNOWN';
    const challengeData = extractChallengeData(body);
    if (type === 'ERR_CHALLENGE' || challengeData) {
      this._vqd = null;
      throw new CaptchaRequiredError(createCaptcha(this, challengeData || {}, { signal: options.signal }), {
        status: response.status,
        body,
        raw: body,
      });
    }
    throw new DuckAIError(body.message || body.serverMessage || `duck.ai error: ${type}`, {
      code: type,
      status: response.status,
      retriable: body.retriable,
      attemptsLeft: body.i,
      body,
    });
  }

  async _chatOnce(params, options = {}) {
    params.signal?.throwIfAborted();
    const feVersion = await this.bootstrap({ signal: params.signal });
    const vqd = await this._fetchProof({ force: options.forceProof, signal: params.signal });
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Origin: this.baseUrl,
      Referer: `${this.baseUrl}/`,
      'x-fe-version': feVersion,
      'x-fe-signals': signals(),
      'x-vqd-hash-1': vqd,
      'x-duckai-consent-purposes': 'user-location,image-generation,web-search',
      'x-duckai-tool-approval': 'web-search',
    };
    if (params.journeyId) headers['x-ddg-journey-id'] = params.journeyId;
    const body = JSON.stringify(this._buildBody(params));
    this._log(`POST /duckchat/v1/chat body=${body.length} bytes`);
    const response = await this.request('/duckchat/v1/chat', {
      method: 'POST',
      headers,
      body,
      signal: params.signal,
      timeout: params.timeout,
    });
    const freshVqd = response.headers.get('x-vqd-hash-1');
    if (freshVqd) this._vqd = freshVqd;
    const contentType = response.headers.get('content-type') || '';
    this._log(`chat response content-type=${contentType || '(none)'}`);
    if (!response.ok || !contentType.includes('text/event-stream')) {
      await this._responseError(response, { signal: params.signal });
    }
    this._log('SSE stream opened');
    return response;
  }

  setCaptchaSolver(solver) {
    this.captchaSolver = resolveCaptchaSolver(solver);
    return this;
  }

  async chat(params = {}) {
    params.signal?.throwIfAborted();
    if (!params._manualCaptcha && typeof params.onCaptcha === 'function') {
      const { onCaptcha, maxCaptchaRounds, ...rest } = params;
      return this.chatWithCaptcha(rest, { onCaptcha, maxCaptchaRounds });
    }
    if (!params._manualCaptcha && typeof this.captchaSolver === 'function' && params.autoCaptcha !== false) {
      return this.chatWithCaptcha(params, { onCaptcha: (captcha) => this.captchaSolver(captcha), maxCaptchaRounds: params.maxCaptchaRounds });
    }
    const maxRetries = params.maxRetries == null ? 2 : params.maxRetries;
    let lastError = null;
    let outputEmitted = false;
    const observe = (callback) => callback && ((...args) => {
      outputEmitted = true;
      return callback(...args);
    });
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        params.signal?.throwIfAborted();
        const response = await this._chatOnce(params, { forceProof: attempt > 0 });
        try {
          const streamStarted = Date.now();
          let firstTextAt = 0;
          let firstReasoningAt = 0;
          const result = await collectSse(response, {
            signal: params.signal,
            onEvent: observe(params.onEvent),
            onText: (delta) => {
              if (!firstTextAt) {
                firstTextAt = Date.now();
                this._log(`first text after ${firstTextAt - streamStarted}ms`);
              }
              if (params.onText) {
                outputEmitted = true;
                params.onText(delta);
              }
            },
            onReasoning: (delta) => {
              if (!firstReasoningAt) {
                firstReasoningAt = Date.now();
                this._log(`first reasoning after ${firstReasoningAt - streamStarted}ms`);
              }
              if (params.onReasoning) {
                outputEmitted = true;
                params.onReasoning(delta);
              }
            },
            onChunk: observe(params.onChunk),
            onRaw: observe(params.onRaw),
          });
          this._log(
            `SSE stream done in ${Date.now() - streamStarted}ms text=${result.text ? result.text.length : 0}chars images=${result.images ? result.images.length : 0} events=${result.events ? result.events.length : 0}`,
          );
          if (result.title && params.onTitle) observe(params.onTitle)(result.title);
          return result;
        } catch (error) {
          const event = error && error.event;
          if (event && typeof event === 'object') {
            if (event.type === 'ERR_CHALLENGE' || extractChallengeData(event)) {
              this._vqd = null;
              throw new CaptchaRequiredError(createCaptcha(this, extractChallengeData(event) || {}, { signal: params.signal }), {
                status: event.status,
                body: event,
                raw: event,
              });
            }
            throw new DuckAIError(event.message || `duck.ai error: ${event.type}`, {
              code: event.type || 'ERR_STREAM',
              status: event.status,
              retriable: event.retriable,
              attemptsLeft: event.i,
              body: event,
            });
          }
          throw error;
        }
      } catch (error) {
        lastError = error;
        params.signal?.throwIfAborted();
        if (outputEmitted) {
          if (error && typeof error === 'object') error.outputEmitted = true;
          throw error;
        }
        if (error instanceof CaptchaRequiredError || error instanceof DuckAIError && error.code === 'ERR_CAPTCHA_REQUIRED') {
          throw error;
        }
        if (attempt < maxRetries && isVqdError(error)) {
          this._vqd = null;
          await this.bootstrap({ force: true, signal: params.signal });
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  async ask(prompt, options = {}) {
    const result = await this.chat({ ...options, prompt });
    return result.text;
  }

  async completeCaptcha(captcha, selected, options = {}) {
    const signal = options.signal || captcha.signal;
    signal?.throwIfAborted();
    const challenge = captcha.challenge || {};
    const ids = captcha.resolveSelection(selected);
    const feVersion = await this.bootstrap({ signal });
    const params = {
      q: challenge.q,
      type: 'anomaly',
      acs: ids.join('-'),
      cc: challenge.cc,
      gk: challenge.gk,
      p: challenge.p,
      o: challenge.o,
      s: challenge.s,
      r: challenge.r,
    };
    const query = new URLSearchParams(params).toString();
    this._log(`captcha submit acs=${params.acs}`);
    const response = await this.request(`/anomaly.js?${query}`, {
      method: 'GET',
      signal,
      headers: {
        Accept: 'application/json',
        'x-fe-version': feVersion,
        Origin: this.baseUrl,
        Referer: `${this.baseUrl}/`,
      },
    });
    const text = await response.text();
    signal?.throwIfAborted();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new CaptchaSolveError('invalid captcha response', {
        captcha,
        status: response.status,
        body: text,
      });
    }
    const failed = !!body.e;
    const retryable = !!body.sc;
    const ok = !failed && !retryable;
    const attemptsLeft = Number(body.i || 0);
    const next = retryable && body.p
      ? createCaptcha(this, { ...body, q: body.q ?? challenge.q }, { question: captcha.question, signal })
      : null;
    this._log(
      `captcha result ok=${ok} failed=${failed} retryable=${retryable} attemptsLeft=${attemptsLeft} nextTiles=${
        next && next.tiles ? next.tiles.length : 0
      }`,
    );
    if (!ok) this._log(`captcha raw=${JSON.stringify(body).slice(0, 800)}`);
    this._vqd = null;
    return {
      ok,
      failed,
      retryable,
      attemptsLeft,
      challenge: next,
      raw: body,
      status: response.status,
    };
  }

  createCaptcha(challengeData, options = {}) {
    return createCaptcha(this, challengeData, options);
  }

  async solveCaptcha(captchaOrChallenge, selected, options = {}) {
    const captcha =
      captchaOrChallenge && typeof captchaOrChallenge.solve === 'function'
        ? captchaOrChallenge
        : createCaptcha(this, captchaOrChallenge, options);
    return this.completeCaptcha(captcha, selected, options);
  }

  async _saveCaptchaFailure(captcha, selected, result, error) {
    try {
      const directory = await saveCaptchaFailure(captcha, selected, result, {
        proxy: this.proxyInfo,
        error,
      });
      this._log(`captcha failure saved to ${directory}`);
      return directory;
    } catch (saveError) {
      this._log(`captcha failure save failed: ${saveError.message}`);
      return null;
    }
  }

  async chatWithCaptcha(params = {}, options = {}) {
    const onCaptcha = options.onCaptcha;
    if (typeof onCaptcha !== 'function') {
      throw new DuckAIError('chatWithCaptcha requires onCaptcha(selected) callback', {
        code: 'ERR_BAD_REQUEST',
      });
    }
    const maxRounds = options.maxCaptchaRounds ?? params.maxCaptchaRounds ?? 5;
    if (!Number.isSafeInteger(maxRounds) || maxRounds < 0) {
      throw new DuckAIError('maxCaptchaRounds must be a nonnegative integer', { code: 'ERR_BAD_REQUEST' });
    }
    const signal = params.signal || options.signal;
    let solves = 0;
    for (;;) {
      signal?.throwIfAborted();
      try {
        return await this.chat({ ...params, signal, _manualCaptcha: true });
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof CaptchaRequiredError) || error.outputEmitted) throw error;
        let captcha = error.captcha;
        const challenge = (captcha && captcha.challenge) || {};
        const challengeBody = error.body && typeof error.body === 'object' ? error.body : {};
        const overrideCode = challengeBody.overrideCode || challenge.overrideCode || '';
        this._log(
          `captcha required status=${error.status} tiles=${captcha && captcha.tiles ? captcha.tiles.length : 0} ` +
            `e=${challenge.e} sc=${challenge.sc} i=${challenge.i} p=${challenge.p === null ? 'null' : challenge.p} overrideCode=${overrideCode}`,
        );
        if (!captcha || !Array.isArray(captcha.tiles) || captcha.tiles.length === 0) {
          this._log(
            `captcha unavailable (not solvable): e=${challenge.e} sc=${challenge.sc} p=${challenge.p === null ? 'null' : challenge.p} ` +
              `i=${challenge.i} overrideCode=${overrideCode} raw=${JSON.stringify(challengeBody).slice(0, 600)}`,
          );
          throw new DuckAIError('captcha challenge is unavailable; retry later', {
            code: 'ERR_CAPTCHA_UNAVAILABLE',
            status: error.status,
            body: error.body || (captcha && captcha.raw),
          });
        }
        while (captcha) {
          signal?.throwIfAborted();
          if (solves >= maxRounds) {
            throw new CaptchaSolveError('captcha solve limit reached', {
              code: 'ERR_CAPTCHA_UNSOLVED', captcha, attemptsLeft: 0,
            });
          }
          captcha.signal = signal || captcha.signal;
          solves += 1;
          this._log('invoking captcha solver');
          let selected;
          try {
            selected = await onCaptcha(captcha);
            signal?.throwIfAborted();
          } catch (solverError) {
            signal?.throwIfAborted();
            await this._saveCaptchaFailure(captcha, null, { ok: false }, solverError);
            throw solverError;
          }
          if (selected == null) throw error;
          this._log(`captcha solver selected ${JSON.stringify(selected)}`);
          let result;
          try {
            result = await captcha.solve(selected, { signal });
            signal?.throwIfAborted();
          } catch (solveError) {
            signal?.throwIfAborted();
            await this._saveCaptchaFailure(captcha, selected, { ok: false }, solveError);
            throw solveError;
          }
          if (result.ok) {
            this._log('captcha solved successfully');
            break;
          }
          const directory = await this._saveCaptchaFailure(captcha, selected, result);
          this._log(
            `captcha rejected: attemptsLeft=${result.attemptsLeft} status=${result.status} saved=${directory || 'no'} raw=${JSON.stringify(result.raw ?? null).slice(0, 600)}`,
          );
          signal?.throwIfAborted();
          if (result.retryable && result.challenge && result.challenge.tiles.length > 0) {
            captcha = result.challenge;
            continue;
          }
          throw new CaptchaSolveError('captcha was rejected', {
            captcha,
            status: result.status,
            attemptsLeft: result.attemptsLeft,
            body: result.raw,
          });
        }
      }
    }
  }

  createImagePart(input, options = {}) {
    return createImagePart(input, options);
  }

  async editImage(image, prompt, options = {}) {
    const images = (Array.isArray(image) ? image : [image]).map((item) => createImagePart(item));
    return this.generateImage(prompt, { ...options, images });
  }

  async generateImage(prompt, options = {}) {
    const { onCaptcha, ...rest } = options;
    const params = {
      ...rest,
      prompt,
      tools: true,
      imageGeneration: true,
      metadata: {
        ...(rest.metadata || {}),
        toolChoice: { ...(rest.metadata && rest.metadata.toolChoice || {}), GenerateImage: true },
      },
    };
    const result = onCaptcha
      ? await this.chatWithCaptcha(params, { onCaptcha })
      : await this.chat(params);
    return {
      text: result.text,
      images: result.images,
      events: result.events,
      title: result.title,
      raw: result,
    };
  }
}

module.exports = { DuckAIClient, BASE_URL, DEFAULT_USER_AGENT, ERROR_TYPES };
