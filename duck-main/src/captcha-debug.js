'use strict';

const fs = require('fs/promises');
const path = require('path');

const DEFAULT_DIR = path.join(__dirname, '..', 'captcha-failures');

function failureDirName() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${stamp}-${suffix}`;
}

async function saveCaptchaFailure(captcha, selected, result, context = {}) {
  const root = process.env.CAPTCHA_DEBUG_DIR || DEFAULT_DIR;
  const directory = path.join(root, failureDirName());
  await fs.mkdir(directory, { recursive: true });
  const images = [];
  for (const tile of captcha.tiles) {
    const image = captcha._images && captcha._images.get(tile.url);
    if (!image) continue;
    const name = `${String(tile.index).padStart(2, '0')}-${tile.id}.jpg`;
    await fs.writeFile(path.join(directory, name), image.data);
    images.push({ index: tile.index, id: tile.id, file: name, url: tile.url, mimeType: image.mimeType });
  }
  const meta = {
    createdAt: new Date().toISOString(),
    proxy: context.proxy || null,
    question: captcha.question,
    challenge: captcha.challenge,
    tiles: captcha.tiles.map((tile) => ({ index: tile.index, id: tile.id, url: tile.url })),
    images,
    selected,
    result: {
      ok: result && result.ok,
      status: result && result.status,
      attemptsLeft: result && result.attemptsLeft,
      retryable: result && result.retryable,
      raw: result && result.raw,
    },
    error: context.error
      ? { message: context.error.message, code: context.error.code, stack: context.error.stack }
      : null,
  };
  await fs.writeFile(path.join(directory, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  return directory;
}

module.exports = { saveCaptchaFailure };
