'use strict';

const { b64json, sha256b64 } = require('./util');

const DEFAULT_STACK =
  'Error\n' +
  'at l (https://duck.ai/dist/duckai-dist/entry.duckai.js:2:2129171)\n' +
  'at async https://duck.ai/dist/duckai-dist/entry.duckai.js:2:1859809';

function loadJsdom() {
  try {
    return require('jsdom');
  } catch (error) {
    throw new Error('jsdom is required to solve the duck.ai proof-of-work challenge. Install it with: npm i jsdom');
  }
}

async function solveChallenge(challengeJs, options = {}) {
  const { JSDOM } = loadJsdom();
  const userAgent = options.userAgent;
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: options.origin || 'https://duck.ai/',
    userAgent,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const window = dom.window;
  try {
    Object.defineProperty(window.navigator, 'userAgent', { get: () => userAgent, configurable: true });
    Object.defineProperty(window.navigator, 'appVersion', {
      get: () => String(userAgent).replace('Mozilla/', ''),
      configurable: true,
    });
    Object.defineProperty(window.navigator, 'webdriver', { get: () => false, configurable: true });
  } catch {}

  const proto = window.Element.prototype;
  const metrics = [
    ['offsetWidth', 17],
    ['offsetHeight', 35],
    ['scrollHeight', 19],
    ['clientWidth', 17],
    ['clientHeight', 35],
  ];
  for (const [prop, value] of metrics) {
    Object.defineProperty(proto, prop, { get: () => value, configurable: true });
  }
  proto.getBoundingClientRect = () => ({
    width: 17,
    height: 35,
    top: 0,
    left: 0,
    right: 17,
    bottom: 35,
    x: 0,
    y: 0,
  });

  try {
    const solved = await window.eval(challengeJs);
    if (!solved || !Array.isArray(solved.client_hashes)) {
      throw new Error('unexpected challenge result');
    }
    return solved;
  } finally {
    window.close();
  }
}

function buildProof(solved, options = {}) {
  const proof = {
    ...solved,
    client_hashes: solved.client_hashes.map(sha256b64),
    meta: {
      ...(solved.meta || {}),
      origin: options.origin || 'https://duck.ai',
      stack: options.stack || DEFAULT_STACK,
      duration: String(options.duration || 58),
    },
  };
  if (proof.signals == null) proof.signals = {};
  return b64json(proof);
}

module.exports = { solveChallenge, buildProof, DEFAULT_STACK };
