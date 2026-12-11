'use strict';

class DuckAIError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'DuckAIError';
    this.code = options.code || 'ERR_UNKNOWN';
    this.status = options.status;
    this.retriable = options.retriable;
    this.attemptsLeft = options.attemptsLeft;
    this.body = options.body;
    this.raw = options.raw;
  }
}

class CaptchaRequiredError extends DuckAIError {
  constructor(captcha, options = {}) {
    super('Captcha required', { code: 'ERR_CAPTCHA_REQUIRED', ...options });
    this.name = 'CaptchaRequiredError';
    this.captcha = captcha;
  }
}

class CaptchaSolveError extends DuckAIError {
  constructor(message, options = {}) {
    super(message, { code: 'ERR_CAPTCHA_SOLVE', ...options });
    this.name = 'CaptchaSolveError';
    this.captcha = options.captcha;
  }
}

module.exports = { DuckAIError, CaptchaRequiredError, CaptchaSolveError };
