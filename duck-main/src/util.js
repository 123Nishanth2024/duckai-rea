'use strict';

const crypto = require('crypto');

function b64(input) {
  return Buffer.from(input).toString('base64');
}

function b64json(value) {
  return b64(JSON.stringify(value));
}

function sha256b64(value) {
  return crypto.createHash('sha256').update(String(value)).digest('base64');
}

function uuid() {
  return crypto.randomUUID();
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('aborted'));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function linkSignals(signals) {
  const list = signals.filter(Boolean);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const controller = new AbortController();
  for (const signal of list) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

function timeoutSignal(ms, signal) {
  if (!ms) return signal;
  const timeout = AbortSignal.timeout(ms);
  return linkSignals([signal, timeout]);
}

function deepFindKey(value, key, out = [], seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFindKey(item, key, out, seen);
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    if (k === key) out.push(v);
    deepFindKey(v, key, out, seen);
  }
  return out;
}

module.exports = {
  b64,
  b64json,
  sha256b64,
  uuid,
  sleep,
  linkSignals,
  timeoutSignal,
  deepFindKey,
};
