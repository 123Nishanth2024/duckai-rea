'use strict';

const fs = require('node:fs');

const MIME_EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

function detectImageMime(input) {
  let buffer;
  if (typeof input === 'string') {
    const match = input.match(/^data:([^;]+);base64,/i);
    return match ? match[1] : null;
  }
  if (Buffer.isBuffer(input)) buffer = input;
  else if (ArrayBuffer.isView(input)) buffer = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  else if (input instanceof ArrayBuffer) buffer = Buffer.from(input);
  else return null;
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 6 && buffer.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

function imageExtension(mimeType) {
  return MIME_EXTENSIONS[mimeType] || 'jpg';
}

function toDataUrl(input, mimeType) {
  if (typeof input === 'string') {
    if (/^data:[^;]+;base64,/i.test(input)) return input;
    const mime = mimeType || 'image/jpeg';
    return `data:${mime};base64,${input.replace(/\s+/g, '')}`;
  }
  let buffer;
  if (Buffer.isBuffer(input)) buffer = input;
  else if (ArrayBuffer.isView(input)) buffer = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  else if (input instanceof ArrayBuffer) buffer = Buffer.from(input);
  else if (input && input.type === 'Buffer' && Array.isArray(input.data)) buffer = Buffer.from(input.data);
  else throw new TypeError('image input must be a Buffer, base64 string, data URL, or ArrayBuffer');
  const mime = mimeType || detectImageMime(buffer) || 'image/jpeg';
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function createImagePart(input, options = {}) {
  const source = input && input.type === 'image'
    ? input.image || input.dataUrl || input.data
    : input;
  if (!source) throw new TypeError('createImagePart requires image data');
  const file =
    typeof source === 'string' &&
    source.length <= 4096 &&
    !/^data:/i.test(source) &&
    fs.existsSync(source);
  const data = file ? fs.readFileSync(source) : source;
  const image = toDataUrl(data, options.mimeType || (input && input.mimeType) || (file ? detectImageMime(data) : null));
  const mimeType =
    options.mimeType ||
    (input && input.mimeType) ||
    (image.match(/^data:([^;]+);base64,/i) || [])[1] ||
    'image/jpeg';
  const part = { type: 'image', mimeType, image };
  if (input && input.moderationToken) part.moderationToken = input.moderationToken;
  return part;
}

function loadImagePart(filePath, options = {}) {
  const buffer = fs.readFileSync(filePath);
  return createImagePart(buffer, { mimeType: options.mimeType || detectImageMime(buffer) });
}

function isImagePart(part) {
  return !!part && typeof part === 'object' && part.type === 'image';
}

function messageHasImage(message) {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some(isImagePart);
}

function hasImages(messages) {
  return Array.isArray(messages) && messages.some(messageHasImage);
}

module.exports = {
  detectImageMime,
  imageExtension,
  toDataUrl,
  createImagePart,
  loadImagePart,
  isImagePart,
  messageHasImage,
  hasImages,
};
