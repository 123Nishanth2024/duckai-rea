'use strict';

const { DuckAIClient, BASE_URL, DEFAULT_USER_AGENT } = require('./client');
const { Captcha, createCaptcha, parseDelimitedError, extractChallengeData } = require('./captcha');
const { DuckAIError, CaptchaRequiredError, CaptchaSolveError } = require('./errors');
const { CookieJar } = require('./cookies');
const { MODELS, FREE_MODELS, DEFAULT_MODEL, resolveModel, findModel } = require('./models');
const { solveChallenge, buildProof } = require('./pow');
const {
  detectImageMime,
  imageExtension,
  toDataUrl,
  createImagePart,
  loadImagePart,
} = require('./media');
const {
  createHttpCaptchaSolver,
  createBinaryCaptchaSolver,
  createTopkCaptchaSolver,
  isTopkEndpoint,
  defaultParseResponse,
  readDuckFlag,
} = require('./captcha-solver');

module.exports = {
  DuckAIClient,
  DuckAI: DuckAIClient,
  Captcha,
  createCaptcha,
  CookieJar,
  DuckAIError,
  CaptchaRequiredError,
  CaptchaSolveError,
  parseDelimitedError,
  extractChallengeData,
  solveChallenge,
  buildProof,
  detectImageMime,
  imageExtension,
  toDataUrl,
  createImagePart,
  loadImagePart,
  createHttpCaptchaSolver,
  createBinaryCaptchaSolver,
  createTopkCaptchaSolver,
  isTopkEndpoint,
  defaultParseResponse,
  readDuckFlag,
  MODELS,
  FREE_MODELS,
  DEFAULT_MODEL,
  resolveModel,
  findModel,
  BASE_URL,
  DEFAULT_USER_AGENT,
};
