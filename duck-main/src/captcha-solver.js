'use strict';

const { CaptchaSolveError } = require('./errors');
const { linkSignals, timeoutSignal } = require('./util');

function toIndices(value, length) {
  if (!Array.isArray(value)) return null;
  if (value.every((item) => typeof item === 'boolean')) {
    return value.map((item, index) => (item ? index : null)).filter((item) => item !== null);
  }
  return value
    .map((item) => (typeof item === 'string' && /^\d+$/.test(item) ? Number(item) : item))
    .filter((item) => typeof item === 'number' && Number.isInteger(item) && item >= 0 && (!length || item < length));
}

function defaultParseResponse(data, captcha) {
  const length = captcha.tiles.length;
  if (Array.isArray(data)) return toIndices(data, length);
  if (!data || typeof data !== 'object') return null;
  for (const key of ['indices', 'selection', 'selected', 'answer', 'answerIndices']) {
    const parsed = toIndices(data[key], length);
    if (parsed) return parsed;
  }
  if (Array.isArray(data.answers)) {
    const parsed = toIndices(data.answers, length);
    if (parsed) return parsed;
  }
  if (Array.isArray(data.tiles)) {
    const picked = [];
    for (const tile of data.tiles) {
      const flag = tile.selected ?? tile.duck ?? tile.isDuck ?? tile.answer ?? tile.value;
      if (flag) picked.push(tile.index ?? tile.id);
    }
    return toIndices(picked, length);
  }
  for (const key of ['result', 'data']) {
    const nested = defaultParseResponse(data[key], captcha);
    if (nested) return nested;
  }
  return null;
}

async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function createHttpCaptchaSolver(options = {}) {
  const endpoint = options.endpoint || options.url;
  if (!endpoint) throw new CaptchaSolveError('captcha solver endpoint is required', { code: 'ERR_CAPTCHA_PLATFORM' });
  const method = options.method || 'POST';
  const headers = { 'content-type': 'application/json', ...(options.headers || {}) };
  const timeout = options.timeout == null ? 120000 : options.timeout;
  const concurrency = options.concurrency || 3;
  const imageFormat = options.imageFormat || 'dataUrl';
  const fetchImpl = options.fetch || globalThis.fetch;
  const include = options.include || {};

  const buildImage = async (captcha, tile, signal) => {
    signal?.throwIfAborted();
    const image = await captcha.fetchImage(tile.index, { signal });
    const entry = { index: tile.index };
    if (include.id) entry.id = tile.id;
    if (include.url) entry.url = tile.url;
    if (imageFormat === 'dataUrl') entry.image = image.dataUrl;
    else if (imageFormat === 'base64') entry.base64 = image.data.toString('base64');
    else if (imageFormat === 'url') entry.image = tile.url;
    entry.mimeType = image.mimeType;
    return entry;
  };

  return async function solveCaptcha(captcha) {
    const signal = linkSignals([options.signal, captcha.signal]);
    signal?.throwIfAborted();
    const tiles = await mapLimit(captcha.tiles, concurrency, (tile) => buildImage(captcha, tile, signal));
    signal?.throwIfAborted();
    const payload = options.body
      ? options.body(captcha, tiles)
      : {
          type: 'duckai-anomaly',
          question: captcha.question,
          grid: { columns: 3, rows: Math.ceil(captcha.tiles.length / 3), count: captcha.tiles.length },
          tiles,
        };
    const init = {
      method,
      headers: { ...headers, ...(options.headersBuilder ? options.headersBuilder(captcha) : {}) },
      signal: timeoutSignal(timeout, signal),
    };
    if (method !== 'GET') init.body = JSON.stringify(payload);
    let response;
    try {
      response = await fetchImpl(endpoint, init);
    } catch (error) {
      signal?.throwIfAborted();
      throw new CaptchaSolveError(`captcha platform request failed: ${error.message}`, {
        code: 'ERR_CAPTCHA_PLATFORM',
        captcha,
      });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      signal?.throwIfAborted();
      throw new CaptchaSolveError(`captcha platform returned HTTP ${response.status}`, {
        code: 'ERR_CAPTCHA_PLATFORM',
        status: response.status,
        body: text,
        captcha,
      });
    }
    const data = await response.json().catch(() => null);
    signal?.throwIfAborted();
    const selected = options.parse ? options.parse(data, captcha) : defaultParseResponse(data, captcha);
    if (!Array.isArray(selected)) {
      throw new CaptchaSolveError('captcha platform returned no selection', {
        code: 'ERR_CAPTCHA_PLATFORM',
        body: data,
        captcha,
      });
    }
    return selected;
  };
}

function readDuckFlag(data, field) {
  if (typeof data === 'boolean') return data;
  if (typeof data === 'string') return data === 'true' || data === '1';
  if (!data || typeof data !== 'object') return null;
  const value = data[field] ?? data.isDuck ?? data.duck ?? data.result;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1' || value === 1) return true;
  if (value === 'false' || value === '0' || value === 0) return false;
  return null;
}

function isTopkEndpoint(value) {
  if (typeof value !== 'string') return false;
  try {
    return /\/topk\/?$/.test(new URL(value).pathname);
  } catch {
    return /\/topk\/?$/.test(value);
  }
}

function createTopkCaptchaSolver(options = {}) {
  const endpoint = options.endpoint || options.url || 'http://127.0.0.1:9977/topk';
  const fetchImpl = options.fetch || globalThis.fetch;
  const timeout = options.timeout == null ? 120000 : options.timeout;
  const retries = options.retries == null ? 1 : options.retries;
  const k = options.k == null ? 3 : options.k;
  const headers = { 'content-type': 'application/json', ...(options.headers || {}) };
  const imageFormat = options.imageFormat || 'dataUrl';

  return async function solveCaptcha(captcha) {
    const signal = linkSignals([options.signal, captcha.signal]);
    signal?.throwIfAborted();
    const images = await Promise.all(captcha.tiles.map(async (tile) => {
      const image = await captcha.fetchImage(tile.index, { signal });
      if (imageFormat === 'base64') return image.data.toString('base64');
      return image.dataUrl;
    }));
    const payload = options.body
      ? options.body(captcha, images)
      : { images, k, count: captcha.tiles.length };
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      signal?.throwIfAborted();
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: timeoutSignal(timeout, signal),
        });
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          signal?.throwIfAborted();
          lastError = new CaptchaSolveError(`captcha platform returned HTTP ${response.status}`, {
            code: 'ERR_CAPTCHA_PLATFORM',
            status: response.status,
            body: text,
            captcha,
          });
          continue;
        }
        const data = await response.json().catch(() => null);
        signal?.throwIfAborted();
        const selected = options.parse ? options.parse(data, captcha) : defaultParseResponse(data, captcha);
        if (!Array.isArray(selected)) {
          lastError = new CaptchaSolveError('captcha platform returned no selection', {
            code: 'ERR_CAPTCHA_PLATFORM',
            body: data,
            captcha,
          });
          continue;
        }
        return selected;
      } catch (error) {
        signal?.throwIfAborted();
        lastError = new CaptchaSolveError(`captcha platform request failed: ${error.message}`, {
          code: 'ERR_CAPTCHA_PLATFORM',
          captcha,
        });
      }
    }
    throw lastError;
  };
}

function createBinaryCaptchaSolver(options = {}) {
  const endpoint = options.endpoint || options.url;
  if (!endpoint) throw new CaptchaSolveError('captcha solver endpoint is required', { code: 'ERR_CAPTCHA_PLATFORM' });
  const fetchImpl = options.fetch || globalThis.fetch;
  const timeout = options.timeout == null ? 120000 : options.timeout;
  const concurrency = options.concurrency || 1;
  const retries = options.retries == null ? 1 : options.retries;
  const field = options.field || 'isDuck';
  const baseHeaders = options.headers || {};

  const classify = async (captcha, tile, signal) => {
    signal?.throwIfAborted();
    const image = await captcha.fetchImage(tile.index, { signal });
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      signal?.throwIfAborted();
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': image.mimeType || 'image/jpeg', ...baseHeaders },
          body: image.data,
          signal: timeoutSignal(timeout, signal),
        });
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          signal?.throwIfAborted();
          lastError = new CaptchaSolveError(`captcha platform returned HTTP ${response.status}`, {
            code: 'ERR_CAPTCHA_PLATFORM',
            status: response.status,
            body: text,
            captcha,
          });
          continue;
        }
        const data = await response.json().catch(() => null);
        signal?.throwIfAborted();
        const flag = options.parse ? options.parse(data, tile, captcha) : readDuckFlag(data, field);
        if (flag == null) {
          lastError = new CaptchaSolveError('captcha platform returned an unreadable answer', {
            code: 'ERR_CAPTCHA_PLATFORM',
            body: data,
            captcha,
          });
          continue;
        }
        if (options.onResult) options.onResult({ index: tile.index, isDuck: flag, tile, raw: data });
        return { index: tile.index, isDuck: !!flag };
      } catch (error) {
        signal?.throwIfAborted();
        lastError = new CaptchaSolveError(`captcha platform request failed: ${error.message}`, {
          code: 'ERR_CAPTCHA_PLATFORM',
          captcha,
        });
      }
    }
    throw lastError;
  };

  return async function solveCaptcha(captcha) {
    const signal = linkSignals([options.signal, captcha.signal]);
    signal?.throwIfAborted();
    const results = await mapLimit(captcha.tiles, concurrency, (tile) => classify(captcha, tile, signal));
    return results.filter((item) => item.isDuck).map((item) => item.index);
  };
}

module.exports = {
  createHttpCaptchaSolver,
  createBinaryCaptchaSolver,
  createTopkCaptchaSolver,
  isTopkEndpoint,
  defaultParseResponse,
  toIndices,
  readDuckFlag,
};
