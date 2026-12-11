'use strict';

const { DuckAIError } = require('./errors');

const IMAGE_PATH = '/assets/anomaly/images/challenge/';

function safeJson(value) {
  if (typeof value !== 'string') return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function parseDelimitedError(message) {
  const parts = String(message || '').split('<>');
  return {
    rawType: parts[0] || undefined,
    status: parts[1] ? Number(parts[1]) : undefined,
    overrideCode: parts[2] || undefined,
    reason: parts[3] || undefined,
    challengeData: parts[4] ? safeJson(parts[4]) : undefined,
    suppressErrorImpression: parts[6] === '1',
    retriable: parts[7] === '1' ? true : parts[7] === '0' ? false : undefined,
    supportCode: parts[8] || undefined,
    serverMessage: parts.length > 9 ? parts.slice(9).join('<>') : undefined,
  };
}

function extractChallengeData(source) {
  if (!source || typeof source !== 'object') return undefined;
  const direct =
    source.cd || source.challengeData || source.challenge_data || source.challenge;
  if (direct && typeof direct === 'object' && Object.keys(direct).length > 0) return direct;
  if (typeof source.message === 'string') {
    const parsed = parseDelimitedError(source.message);
    if (parsed.challengeData) return parsed.challengeData;
  }
  if (source.error) {
    const nested = extractChallengeData(source.error);
    if (nested) return nested;
  }
  return undefined;
}

function parseUpstreamError(value) {
  if (typeof value === 'string') {
    const parsed = parseDelimitedError(value);
    return { ...parsed, type: parsed.rawType || 'ERR_STREAM', message: parsed.serverMessage || value };
  }
  if (!value || typeof value !== 'object') return { type: 'ERR_STREAM', message: String(value) };
  const nested = value.error ? parseUpstreamError(value.error) : {};
  const delimited = typeof value.message === 'string' && /^ERR_\w+<>/.test(value.message)
    ? parseUpstreamError(value.message)
    : {};
  return { ...value, ...nested, ...delimited };
}

class Captcha {
  constructor(client, challengeData, options = {}) {
    this.client = client;
    this.type = 'anomaly';
    this.question = options.question || 'Select all squares containing a duck:';
    this.challenge = challengeData || {};
    this.raw = this.challenge;
    this.signal = options.signal;
    this.attemptsLeft = Number(this.challenge.i ?? options.attemptsLeft ?? 0);
    this._images = new Map();
    const ids = typeof this.challenge.p === 'string' && this.challenge.p ? this.challenge.p.split('-') : [];
    this.tiles = ids.map((id, index) => ({
      index,
      id,
      url: `${client.baseUrl}${IMAGE_PATH}${id}.jpg`,
    }));
    this.imageUrls = this.tiles.map((tile) => tile.url);
  }

  get ids() {
    return this.tiles.map((tile) => tile.id);
  }

  imageUrl(indexOrId) {
    if (typeof indexOrId === 'number') {
      const tile = this.tiles[indexOrId];
      return tile ? tile.url : null;
    }
    const tile = this.tiles.find((item) => item.id === indexOrId);
    return tile ? tile.url : null;
  }

  async fetchImage(indexOrId, options = {}) {
    const signal = options.signal || this.signal;
    signal?.throwIfAborted();
    const url = this.imageUrl(indexOrId);
    if (!url) throw new DuckAIError(`unknown captcha tile: ${indexOrId}`, { code: 'ERR_CAPTCHA_TILE' });
    if (this._images.has(url)) return this._images.get(url);
    const response = await this.client.request(url, { method: 'GET', headers: { Accept: 'image/*' }, signal });
    if (!response.ok) {
      throw new DuckAIError(`failed to fetch captcha image (HTTP ${response.status})`, {
        code: 'ERR_CAPTCHA_IMAGE',
        status: response.status,
      });
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    signal?.throwIfAborted();
    const mimeType = response.headers.get('content-type') || 'image/jpeg';
    const image = { url, mimeType, data: bytes, dataUrl: `data:${mimeType};base64,${bytes.toString('base64')}` };
    this._images.set(url, image);
    return image;
  }

  async downloadImages(directory, options = {}) {
    const fs = require('fs');
    const path = require('path');
    await fs.promises.mkdir(directory, { recursive: true });
    const ext = options.extension || 'jpg';
    const results = [];
    for (const tile of this.tiles) {
      const image = await this.fetchImage(tile.index, options);
      const file = path.join(directory, `tile-${tile.index}.${ext}`);
      await fs.promises.writeFile(file, image.data);
      results.push({ index: tile.index, file, url: tile.url, mimeType: image.mimeType });
    }
    return results;
  }

  resolveSelection(selected) {
    const input = Array.isArray(selected)
      ? selected
      : selected && Array.isArray(selected.ids)
        ? selected.ids
        : selected && Array.isArray(selected.indices)
          ? selected.indices
          : [];
    const ids = [];
    for (const item of input) {
      let tile = null;
      if (typeof item === 'number') tile = this.tiles[item];
      else if (typeof item === 'string') {
        tile = this.tiles.find((entry) => entry.id === item);
        if (!tile && /^\d+$/.test(item)) tile = this.tiles[Number(item)];
      }
      if (tile && !ids.includes(tile.id)) ids.push(tile.id);
    }
    return ids;
  }

  async solve(selected, options = {}) {
    return this.client.completeCaptcha(this, selected, options);
  }
}

function createCaptcha(client, challengeData, options) {
  return new Captcha(client, challengeData, options);
}

module.exports = { Captcha, createCaptcha, parseDelimitedError, parseUpstreamError, extractChallengeData, IMAGE_PATH };
