'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');
const net = require('node:net');
const dns = require('node:dns').promises;
const express = require('express');
const { Agent, EnvHttpProxyAgent } = require('undici');
const { sleep } = require('./src/util');
const {
  DuckAIClient,
  detectImageMime,
  imageExtension,
  createImagePart,
  MODELS,
  FREE_MODELS,
  DEFAULT_MODEL,
  findModel,
} = require('./src');

function loadEnvFile(file) {
  if (!file || !fs.existsSync(file)) return false;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  }
  return true;
}

const envFile = process.env.PROXY_ENV_FILE || path.join(__dirname, '..', '.env');
if (loadEnvFile(envFile)) console.log(`loaded env file: ${envFile}`);

const PORT = Number(process.env.PORT || 8899);
const HOST = process.env.HOST || '127.0.0.1';
const OUTPUT_DIR = path.resolve(process.env.OUTPUT_DIR || path.join(__dirname, 'output'));
const DEFAULT_MODEL_NAME = process.env.DUCK_MODEL || DEFAULT_MODEL;
const CAPTCHA_SOLVER = process.env.CAPTCHA_SOLVER || 'http://127.0.0.1:9977/topk';
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || '';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function loadOrCreateApiKey() {
  const fromEnv = String(process.env.API_KEY || '').trim();
  if (fromEnv) return { key: fromEnv, source: 'env' };
  const file = path.resolve(process.env.API_KEY_FILE || path.join(__dirname, '..', 'data', 'api_key'));
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (saved) return { key: saved, source: file };
  } catch (error) {}
  const key = `sk-${crypto.randomBytes(24).toString('hex')}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${key}\n`, { mode: 0o600 });
    return { key, source: `${file} (generated)` };
  } catch (error) {
    throw new Error(`failed to persist API key; configure API_KEY or a writable API_KEY_FILE: ${error.message}`);
  }
}

const API_KEY_INFO = loadOrCreateApiKey();
const API_KEY = API_KEY_INFO.key;
function envInteger(name, fallback, minimum = 0) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${name} must be an integer >= ${minimum}`);
  return value;
}
const MAX_QUEUE = envInteger('MAX_QUEUE', 20, 1);
const MAX_CONCURRENCY = envInteger('MAX_CONCURRENCY', 2, 1);
const REQUEST_TIMEOUT_MS = envInteger('REQUEST_TIMEOUT_MS', 180000, 1);
const INCLUDE_BASE64_DEFAULT = process.env.INCLUDE_BASE64 !== '0';
const IMAGE_COOLDOWN_MS = envInteger('IMAGE_COOLDOWN_MS', 20000);
const IMAGE_RETRIES = envInteger('IMAGE_RETRIES', 2);
const IMAGE_RETRY_DELAY_MS = envInteger('IMAGE_RETRY_DELAY_MS', 30000);

const useProxy = !!(process.env.http_proxy || process.env.HTTP_PROXY ||
  process.env.https_proxy || process.env.HTTPS_PROXY);
const dispatcher = useProxy ? new EnvHttpProxyAgent() : null;
const debug = process.env.DUCKAI_DEBUG === '1' || process.env.DUCKAI_DEBUG === 'true';
const client = new DuckAIClient({
  dispatcher,
  captchaSolver: CAPTCHA_SOLVER,
  timeout: REQUEST_TIMEOUT_MS,
  debug,
});

let pending = 0;
let active = 0;
const waiting = [];

function pumpQueue() {
  while (active < MAX_CONCURRENCY && waiting.length > 0) {
    const run = waiting.shift();
    run();
  }
}

function enqueue(task, label = 'task', signal) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (pending >= MAX_QUEUE) {
    console.log(`[queue] ${label} rejected: queue full (${pending}/${MAX_QUEUE})`);
    const error = new Error('server is busy, try again later');
    error.status = 429;
    error.code = 'ERR_QUEUE_FULL';
    return Promise.reject(error);
  }
  const started = Date.now();
  const queued = active >= MAX_CONCURRENCY || waiting.length > 0;
  if (queued) console.log(`[queue] ${label} waiting active=${active} waiting=${waiting.length}`);
  pending += 1;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const index = waiting.indexOf(run);
      if (index < 0) return;
      waiting.splice(index, 1);
      pending -= 1;
      console.log(`[queue] ${label} canceled while waiting`);
      reject(signal.reason);
    };
    const run = async () => {
      signal?.removeEventListener('abort', onAbort);
      active += 1;
      try {
        signal?.throwIfAborted();
        resolve(await task());
      } catch (error) {
        reject(error);
      } finally {
        active -= 1;
        pending -= 1;
        if (Date.now() - started > 1000) {
          console.log(`[queue] ${label} done in ${Date.now() - started}ms active=${active} waiting=${waiting.length}`);
        }
        pumpQueue();
      }
    };
    if (active < MAX_CONCURRENCY) run();
    else {
      waiting.push(run);
      signal?.addEventListener('abort', onAbort, { once: true });
    }
  });
}

let lastImageAt = 0;

function isAnomaly(error) {
  return !!error && (error.status === 418 || error.code === 'ERR_CAPTCHA_UNAVAILABLE');
}

async function imageCooldown(req, label) {
  while (true) {
    req.requestSignal?.throwIfAborted();
    const now = Date.now();
    const wait = lastImageAt + IMAGE_COOLDOWN_MS - now;
    if (wait <= 0) {
      lastImageAt = now;
      return;
    }
    console.log(`[${req.id}] ${label} cooldown ${wait}ms`);
    await sleep(wait, req.requestSignal);
  }
}

async function withImageRetry(req, label, task) {
  let attempt = 0;
  for (;;) {
    await imageCooldown(req, label);
    try {
      const result = await task();
      if (attempt > 0) console.log(`[${req.id}] ${label} retry succeeded (attempt ${attempt})`);
      return result;
    } catch (error) {
      if (req.requestSignal?.aborted || !isAnomaly(error) || attempt >= IMAGE_RETRIES) throw error;
      attempt += 1;
      console.log(
        `[${req.id}] ${label} anomaly (status=${error.status} code=${error.code}), retry ${attempt}/${IMAGE_RETRIES} in ${IMAGE_RETRY_DELAY_MS}ms`,
      );
      await sleep(IMAGE_RETRY_DELAY_MS, req.requestSignal);
    }
  }
}

function httpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function short(value, limit = 160) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text == null) return '';
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function route(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function chatOptions(body) {
  const source = body && !Buffer.isBuffer(body) ? body : {};
  const options = { model: source.model || DEFAULT_MODEL_NAME };
  for (const key of ['reasoningEffort', 'canUseTools', 'canUseWebSearch', 'canUseApproxLocation', 'metadata']) {
    if (source[key] !== undefined) options[key] = source[key];
  }
  if (source.webSearch !== undefined) options.canUseWebSearch = Boolean(source.webSearch);
  if (source.system_as_user !== undefined) options.systemAsUser = Boolean(source.system_as_user);
  if (process.env.SYSTEM_AS_USER === '1') options.systemAsUser = true;
  return options;
}

/* --------------------------- OpenAI tool-call parsing --------------------------- */

const OPENAI_TOOL_OPEN = '<__tool_call>';
const OPENAI_TOOL_CLOSE = '</__tool_call>';
const OPENAI_TOOL_TAGS = [
  [OPENAI_TOOL_OPEN.toLowerCase(), OPENAI_TOOL_CLOSE.toLowerCase()],
  ['<tool_call>', '</tool_call>'],
  ['<toolcall>', '</toolcall>'],
];
const OPENAI_TOOL_OPEN_TAGS = OPENAI_TOOL_TAGS.map(([open]) => open);
const OPENAI_TOOL_CLOSE_TAGS = OPENAI_TOOL_TAGS.map(([, close]) => close);

function longestSuffixPrefix(text, tags) {
  const lower = text.toLowerCase();
  let max = 0;
  for (const tag of tags) max = Math.max(max, tag.length - 1);
  const limit = Math.min(lower.length, max);
  for (let size = limit; size > 0; size -= 1) {
    const suffix = lower.slice(-size);
    if (tags.some((tag) => tag.startsWith(suffix))) return size;
  }
  return 0;
}

function parseToolPayload(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch (error) {}
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      return JSON.parse(fence[1].trim());
    } catch (error) {}
  }
  const start = trimmed.search(/[[{]/);
  if (start !== -1) {
    for (let end = trimmed.length; end > start; end -= 1) {
      try {
        return JSON.parse(trimmed.slice(start, end));
      } catch (error) {}
    }
  }
  return null;
}

function parseOpenAIToolCalls(text, toolNames) {
  const payload = parseToolPayload(text);
  if (payload == null) return [];
  const calls = [];
  const push = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    const fn = entry.function && typeof entry.function === 'object' ? entry.function : entry;
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!name || (toolNames.size > 0 && !toolNames.has(name))) return;
    let args = fn.arguments !== undefined ? fn.arguments : entry.arguments;
    if (args === undefined || args === null) args = {};
    if (typeof args === 'string') {
      const raw = args.trim();
      if (!raw) args = '{}';
      else {
        try {
          args = JSON.stringify(JSON.parse(raw));
        } catch (error) {
          return;
        }
      }
    } else {
      args = JSON.stringify(args);
    }
    calls.push({ name, arguments: args });
  };
  const walk = (value) => {
    if (!value) return;
    if (Array.isArray(value)) return value.forEach(walk);
    if (typeof value !== 'object') return;
    if (Array.isArray(value.tool_calls)) return value.tool_calls.forEach(walk);
    if (value.tool_call) return walk(value.tool_call);
    push(value);
  };
  walk(payload);
  return calls;
}

class OpenAIToolStream {
  constructor({ tools = [], onText, onToolCall } = {}) {
    this.toolNames = new Set(tools.map((tool) => tool.function && tool.function.name).filter(Boolean));
    this.onText = onText || (() => {});
    this.onToolCall = onToolCall || (() => {});
    this.pending = '';
    this.inside = false;
    this.body = '';
    this.openTag = '';
  }

  push(chunk) {
    if (!chunk) return;
    this.pending += String(chunk);
    this.drain(false);
  }

  end() {
    this.drain(true);
    if (this.inside) {
      this.onText(this.openTag + this.body + this.pending);
      this.pending = '';
      this.inside = false;
      this.body = '';
      this.openTag = '';
    } else if (this.pending) {
      this.onText(this.pending);
      this.pending = '';
    }
  }

  drain(final) {
    while (true) {
      const lower = this.pending.toLowerCase();
      if (this.inside) {
        let found = null;
        for (const close of OPENAI_TOOL_CLOSE_TAGS) {
          const index = lower.indexOf(close);
          if (index !== -1 && (!found || index < found.index)) found = { index, close };
        }
        if (found) {
          const closeRaw = this.pending.slice(found.index, found.index + found.close.length);
          this.body += this.pending.slice(0, found.index);
          this.pending = this.pending.slice(found.index + found.close.length);
          this.flushTool(this.openTag + this.body + closeRaw);
          continue;
        }
        if (final) {
          this.body += this.pending;
          this.pending = '';
        } else {
          const keep = longestSuffixPrefix(this.pending, OPENAI_TOOL_CLOSE_TAGS);
          if (keep < this.pending.length) {
            this.body += this.pending.slice(0, this.pending.length - keep);
            this.pending = this.pending.slice(this.pending.length - keep);
          }
        }
        return;
      }
      let found = null;
      for (const open of OPENAI_TOOL_OPEN_TAGS) {
        const index = lower.indexOf(open);
        if (index !== -1 && (!found || index < found.index)) found = { index, open };
      }
      if (found) {
        if (found.index > 0) this.onText(this.pending.slice(0, found.index));
        this.openTag = this.pending.slice(found.index, found.index + found.open.length);
        this.pending = this.pending.slice(found.index + found.open.length);
        this.inside = true;
        this.body = '';
        continue;
      }
      if (final) {
        if (this.pending) this.onText(this.pending);
        this.pending = '';
        return;
      }
      const keep = longestSuffixPrefix(this.pending, OPENAI_TOOL_OPEN_TAGS);
      if (keep < this.pending.length) {
        this.onText(this.pending.slice(0, this.pending.length - keep));
        this.pending = this.pending.slice(this.pending.length - keep);
      }
      return;
    }
  }

  flushTool(raw) {
    const calls = parseOpenAIToolCalls(this.body, this.toolNames);
    this.inside = false;
    this.body = '';
    this.openTag = '';
    if (calls.length) this.onToolCall(calls);
    else this.onText(raw);
  }
}

function normalizeOpenAITools(tools) {
  if (tools !== undefined && !Array.isArray(tools)) throw httpError(400, 'ERR_BAD_REQUEST', 'tools must be an array');
  if (!Array.isArray(tools)) return [];
  const result = [];
  for (const item of tools.slice(0, 32)) {
    if (!item || typeof item !== 'object') continue;
    const fn = item.function && typeof item.function === 'object' ? item.function : item;
    if (fn.strict === true) throw httpError(400, 'ERR_UNSUPPORTED_PARAMETER', 'strict tool schemas are not supported');
    if (typeof fn.name !== 'string' || !fn.name.trim()) continue;
    result.push({
      type: 'function',
      function: {
        name: fn.name.trim(),
        description: typeof fn.description === 'string' ? fn.description : '',
        parameters:
          fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
      },
    });
  }
  return result;
}

function openAIToolChoice(choice, tools) {
  if (!tools.length) {
    if (choice !== undefined && choice !== 'none' && choice !== 'auto') {
      throw httpError(400, 'ERR_BAD_REQUEST', 'tool_choice requires tools');
    }
    return { mode: 'none' };
  }
  if (choice === 'none') return { mode: 'none' };
  if (choice === 'required') return { mode: 'required' };
  if (choice && typeof choice === 'object') {
    const name = (choice.function && choice.function.name) || choice.name;
    if (typeof name === 'string' && tools.some((tool) => tool.function.name === name.trim())) {
      return { mode: 'specific', name: name.trim() };
    }
    throw httpError(400, 'ERR_BAD_REQUEST', 'tool_choice must name an available tool');
  }
  if (choice !== undefined && choice !== 'auto') throw httpError(400, 'ERR_BAD_REQUEST', 'invalid tool_choice');
  return { mode: 'auto' };
}

function assertToolChoice(calls, choice) {
  if (choice.mode !== 'required' && choice.mode !== 'specific') return;
  if (!calls.length || (choice.mode === 'specific' && calls.some((call) => call.name !== choice.name))) {
    throw httpError(502, 'ERR_TOOL_CHOICE', 'upstream response did not satisfy tool_choice');
  }
}

const TOOL_WORD_SYNONYMS = {
  find: ['search', 'lookup'],
  look: ['search', 'lookup'],
  lookup: ['search', 'find'],
  search: ['find', 'lookup'],
  get: ['fetch', 'retrieve'],
  fetch: ['get', 'retrieve'],
  retrieve: ['get', 'fetch'],
  weather: ['temperature', 'forecast'],
  temperature: ['weather', 'forecast'],
  forecast: ['weather', 'temperature'],
  create: ['make', 'add'],
  make: ['create', 'add'],
  delete: ['remove'],
  remove: ['delete'],
};

function toolMatchScore(tool, text) {
  const fn = tool.function || tool;
  const haystack = String(text || '').toLowerCase();
  if (!haystack) return 0;
  const words = new Set();
  const add = (value) => {
    const parts = String(value || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 3);
    for (const word of parts) {
      words.add(word);
      for (const synonym of TOOL_WORD_SYNONYMS[word] || []) words.add(synonym);
    }
  };
  add(fn.name);
  add(fn.description);
  const parameters = fn.parameters && fn.parameters.properties;
  if (parameters && typeof parameters === 'object') Object.keys(parameters).forEach(add);
  let score = 0;
  for (const word of words) {
    if (haystack.includes(word)) score += 1;
  }
  return score;
}

function pickOpenAIToolName(tools, choice, text) {
  if (!tools.length || choice.mode === 'none') return '';
  if (choice.mode === 'specific') {
    const match = tools.find((tool) => (tool.function || tool).name === choice.name);
    return match ? choice.name : '';
  }
  const scored = tools
    .map((tool) => ({ name: (tool.function || tool).name, score: toolMatchScore(tool, text) }))
    .sort((a, b) => b.score - a.score);
  if (scored[0] && scored[0].score > 0) return scored[0].name;
  if (choice.mode === 'required') return scored[0] ? scored[0].name : '';
  return '';
}

function openAIToolInstruction(tools, choice, hintName, afterToolResult) {
  if (!tools.length || choice.mode === 'none') return '';
  const signatures = tools.map((tool) => {
    const fn = tool.function;
    return JSON.stringify({ name: fn.name, description: fn.description, parameters: fn.parameters });
  });
  const lines = [
    'You are a tool-call formatter. Available tools:',
    ...signatures,
    'Call format (exactly one block):',
    `${OPENAI_TOOL_OPEN}{"name":"TOOL_NAME","arguments":{...}}${OPENAI_TOOL_CLOSE}`,
  ];
  if (choice.mode === 'specific') {
    lines.push(`You must call "${choice.name}". Do not call another tool or answer in plain text.`);
  } else if (choice.mode === 'required') {
    lines.push('You must call at least one available tool. Do not answer in plain text.');
  } else if (afterToolResult) {
    lines.push(
      'The last message is a tool result. Answer it in plain text. Only call another tool if a follow-up action is clearly required.',
    );
  }
  if (hintName && choice.mode === 'auto') lines.push(`If this is an action request, use "${hintName}".`);
  if (choice.mode === 'auto') lines.push('If no tool is needed, answer normally in plain text without any <__tool_call> tags.');
  return lines.join('\n');
}

function openAIContent(content) {
  const result = { text: '', images: [] };
  if (typeof content === 'string') {
    result.text = content;
    return result;
  }
  if (!Array.isArray(content)) return result;
  const texts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      texts.push(part);
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' || part.type === 'input_text') {
      if (typeof part.text === 'string') texts.push(part.text);
      continue;
    }
    if (part.type === 'image_url' || part.type === 'input_image') {
      const url =
        typeof part.image_url === 'string' ? part.image_url : part.image_url && part.image_url.url;
      if (url) result.images.push(url);
      continue;
    }
    if (part.type === 'image' && part.image) result.images.push(part.image);
  }
  result.text = texts.join('\n');
  return result;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

const PRIVATE_NETWORKS = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10],
  ['198.18.0.0', 15], ['192.0.0.0', 24], ['224.0.0.0', 3],
]) PRIVATE_NETWORKS.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 128], ['::1', 128], ['fe80::', 10], ['fc00::', 7], ['ff00::', 8],
]) PRIVATE_NETWORKS.addSubnet(address, prefix, 'ipv6');

function isPrivateIp(ip) {
  const family = net.isIP(ip);
  return !family || PRIVATE_NETWORKS.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

async function assertPublicImageHost(hostname, signal) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw httpError(400, 'ERR_BAD_IMAGE', 'image url host is required');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw httpError(400, 'ERR_BAD_IMAGE', 'image url host is not allowed');
    return [{ address: host, family: net.isIP(host) }];
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw httpError(400, 'ERR_BAD_IMAGE', 'image url host is not allowed');
  }
  let addresses;
  let onAbort;
  try {
    signal?.throwIfAborted();
    addresses = await Promise.race([
      dns.lookup(host, { all: true }),
      new Promise((resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } catch (error) {
    signal?.throwIfAborted();
    throw httpError(400, 'ERR_BAD_IMAGE', 'failed to resolve image url host');
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
  if (!addresses.length) throw httpError(400, 'ERR_BAD_IMAGE', 'failed to resolve image url host');
  for (const entry of addresses) {
    if (isPrivateIp(entry.address)) throw httpError(400, 'ERR_BAD_IMAGE', 'image url host is not allowed');
  }
  return addresses;
}

async function openAIImageInput(url, signal) {
  signal?.throwIfAborted();
  const value = String(url || '').trim();
  if (!value) throw httpError(400, 'ERR_BAD_IMAGE', 'empty image url');
  if (/^data:image\//i.test(value)) return value;
  if (/^https?:\/\//i.test(value)) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch (error) {
      throw httpError(400, 'ERR_BAD_IMAGE', 'invalid image url');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw httpError(400, 'ERR_BAD_IMAGE', 'unsupported image url scheme');
    }
    return enqueue(async () => {
      const addresses = await assertPublicImageHost(parsed.hostname, signal);
      signal?.throwIfAborted();
      // Reuse the validated addresses so a second DNS lookup cannot rebind to a private host.
      const imageAgent = new Agent({ connect: { lookup(host, options, callback) {
        const candidates = options.family ? addresses.filter((entry) => entry.family === options.family) : addresses;
        if (!candidates.length) return callback(new Error('no validated address for requested family'));
        if (options.all) callback(null, candidates);
        else callback(null, candidates[0].address, candidates[0].family);
      } } });
      let response;
      try {
        const timeout = AbortSignal.timeout(30000);
        response = await fetch(parsed.href, {
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          redirect: 'manual', dispatcher: imageAgent,
        });
        if (response.status >= 300 && response.status < 400) {
          throw httpError(400, 'ERR_BAD_IMAGE', 'image url redirects are not allowed');
        }
        if (!response.ok) throw httpError(400, 'ERR_BAD_IMAGE', `failed to fetch image: ${response.status}`);
        const limit = 20 * 1024 * 1024;
        if (Number(response.headers.get('content-length') || 0) > limit) {
          throw httpError(400, 'ERR_BAD_IMAGE', 'image too large');
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > limit) throw httpError(400, 'ERR_BAD_IMAGE', 'image too large');
          chunks.push(chunk);
        }
        const bytes = Buffer.concat(chunks, size);
        const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        const mime = /^image\//.test(type) ? type : detectImageMime(bytes);
        if (!mime) throw httpError(400, 'ERR_BAD_IMAGE', 'remote url did not return an image');
        return `data:${mime};base64,${bytes.toString('base64')}`;
      } finally {
        if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
        await imageAgent.destroy();
      }
    }, 'image download', signal);
  }
  return `data:image/jpeg;base64,${value.replace(/\s+/g, '')}`;
}

async function openAIChatParams(sourceMessages, tools, toolChoice, signal) {
  const systemTexts = [];
  const lastSource = sourceMessages[sourceMessages.length - 1];
  const lastRole = lastSource ? String(lastSource.role || 'user') : 'user';
  let lastUserText = '';
  for (let index = sourceMessages.length - 1; index >= 0; index -= 1) {
    const message = sourceMessages[index];
    if (message && String(message.role || '') === 'user') {
      lastUserText = openAIContent(message.content).text;
      break;
    }
  }
  const hintName =
    lastRole === 'tool' || lastRole === 'function' ? '' : pickOpenAIToolName(tools, toolChoice, lastUserText);
  const instruction = openAIToolInstruction(
    tools,
    toolChoice,
    hintName,
    lastRole === 'tool' || lastRole === 'function',
  );
  if (instruction) systemTexts.push(instruction);
  const messages = [];
  let imageCount = 0;
  for (const message of sourceMessages) {
    signal?.throwIfAborted();
    if (!message || typeof message !== 'object') continue;
    const role = String(message.role || 'user');
    const { text, images: imageUrls } = openAIContent(message.content);
    if (role === 'system' || role === 'developer') {
      if (text.trim()) systemTexts.push(text.trim());
      continue;
    }
    if (role === 'tool' || role === 'function') {
      const id = message.tool_call_id || message.name || '';
      messages.push({ role: 'user', content: `[tool result${id ? ` ${id}` : ''}]\n${text}` });
      continue;
    }
    if (role === 'assistant') {
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const blocks = calls
        .map((call) => {
          const fn = call && call.function ? call.function : call || {};
          let args = fn.arguments;
          if (typeof args === 'string') {
            try {
              args = JSON.parse(args);
            } catch (error) {}
          }
          return `${OPENAI_TOOL_OPEN}${JSON.stringify({ name: fn.name, arguments: args == null ? {} : args })}${OPENAI_TOOL_CLOSE}`;
        })
        .join('\n');
      messages.push({ role: 'assistant', content: [text, blocks].filter(Boolean).join('\n') });
      continue;
    }
    if (role === 'user') {
      const parts = [];
      if (text) parts.push({ type: 'text', text });
      for (const imageUrl of imageUrls) {
        parts.push({ type: 'image', image: await openAIImageInput(imageUrl, signal) });
        imageCount += 1;
      }
      messages.push({ role: 'user', content: parts.length ? parts : text });
      continue;
    }
    messages.push({ role: 'user', content: text });
  }
  if (hintName) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === 'user') {
        if (Array.isArray(messages[index].content)) {
          messages[index].content.push({ type: 'text', text: `If this is an action request, use the "${hintName}" tool.` });
        } else {
          messages[index].content = `${messages[index].content}\n\nIf this is an action request, use the "${hintName}" tool.`;
        }
        break;
      }
    }
  }
  if (systemTexts.length) {
    messages.unshift({ role: 'system', content: systemTexts.join('\n\n') });
  }
  if (!messages.length) messages.push({ role: 'user', content: '' });
  return { messages, imageCount, hintName, instructionLength: instruction.length };
}

function openAIModel(requested) {
  const name = typeof requested === 'string' ? requested.trim() : '';
  if (!name) return DEFAULT_MODEL_NAME;
  if (findModel(name)) return name;
  throw httpError(404, 'ERR_MODEL_NOT_FOUND', `model not found: ${name}`);
}

function openAIChatId() {
  return `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
}

function openAIToolCallId() {
  return `call_${crypto.randomBytes(12).toString('hex')}`;
}

function estimateTokens(text) {
  return Math.max(0, Math.ceil(String(text || '').length / 4));
}

function openAIUsage(promptText, completionText) {
  const promptTokens = estimateTokens(promptText);
  const completionTokens = estimateTokens(completionText);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

function openAIToolCalls(calls) {
  return calls.map((call) => ({
    id: call.id || openAIToolCallId(),
    type: 'function',
    function: { name: call.name, arguments: call.arguments },
  }));
}

/* -------------------------------- image helpers -------------------------------- */

function wantsBase64(req) {
  const body = req.body && !Buffer.isBuffer(req.body) ? req.body : {};
  if (body.includeBase64 !== undefined) return Boolean(body.includeBase64);
  if (req.query.base64 !== undefined) return req.query.base64 !== '0';
  if (req.method === 'GET') return false;
  return INCLUDE_BASE64_DEFAULT;
}

async function persistImages(images, prefix, includeBase64) {
  await fsp.mkdir(OUTPUT_DIR, { recursive: true });
  const saved = [];
  for (const image of images) {
    const bytes = Buffer.from(image.b64Image, 'base64');
    const mimeType = detectImageMime(bytes) || 'image/jpeg';
    const name = `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${imageExtension(mimeType)}`;
    await fsp.writeFile(path.join(OUTPUT_DIR, name), bytes);
    const item = { name, url: `/files/${name}`, mimeType, bytes: bytes.length };
    if (includeBase64) item.base64 = bytes.toString('base64');
    saved.push(item);
  }
  return saved;
}

function isBufferLike(value) {
  return Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer;
}

function asImageInput(item) {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return item;
  if (item.type === 'image' && item.image) return item.image;
  if (item.dataUrl) return item.dataUrl;
  if (item.base64) {
    const mimeType = item.mimeType || 'image/jpeg';
    const base64 = String(item.base64).replace(/^data:[^;]+;base64,/, '');
    return `data:${mimeType};base64,${base64}`;
  }
  if (isBufferLike(item.data)) return item.data;
  return item;
}

function imageInputs(req) {
  if (Buffer.isBuffer(req.body)) return [req.body];
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const items = [];
  if (body.image !== undefined) items.push(body.image);
  if (Array.isArray(body.images)) items.push(...body.images);
  return items.filter(Boolean).map(asImageInput);
}

// Only accept Buffer / data URL / public http(s) URL / raw base64.
// Never treat a plain string as a local file path.
async function normalizeReferenceInput(item, signal) {
  if (item == null) throw httpError(400, 'ERR_BAD_IMAGE', 'empty image');
  if (isBufferLike(item)) return item;
  const source = asImageInput(item);
  if (isBufferLike(source)) return source;
  if (typeof source !== 'string') throw httpError(400, 'ERR_BAD_IMAGE', 'unsupported image input');
  const value = source.trim();
  if (!value) throw httpError(400, 'ERR_BAD_IMAGE', 'empty image');
  if (/^data:image\//i.test(value)) return value;
  if (/^https?:\/\//i.test(value)) return openAIImageInput(value, signal);
  return `data:image/jpeg;base64,${value.replace(/\s+/g, '')}`;
}

const MAX_REFERENCE_IMAGES = 3;

function assertReferenceLimit(images) {
  if (images.length > MAX_REFERENCE_IMAGES) {
    throw httpError(400, 'ERR_TOO_MANY_IMAGES', `At most ${MAX_REFERENCE_IMAGES} reference images are supported`);
  }
}

function gcd(a, b) {
  a = Math.abs(Math.round(a));
  b = Math.abs(Math.round(b));
  while (b) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a || 1;
}

function sizeToRatio(size) {
  if (!size || typeof size !== 'string') return '';
  const match = size.trim().match(/^(\d+)\s*[xX*]\s*(\d+)$/);
  if (!match) return '';
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!(width > 0 && height > 0)) return '';
  const factor = gcd(width, height);
  return `${width / factor}:${height / factor}`;
}

function normalizeAspectRatio(value) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (!text || text === 'auto') return '';
  const match = text.match(/^(\d+(?:\.\d+)?)\s*[:x/*]\s*(\d+(?:\.\d+)?)$/);
  if (match) {
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (width > 0 && height > 0 && width / height >= 0.2 && width / height <= 5) {
      return `${width}:${height}`;
    }
    return '';
  }
  const ratio = Number(text);
  if (ratio >= 0.2 && ratio <= 5) return String(Math.round(ratio * 1000) / 1000);
  return '';
}

function withAspectRatio(prompt, ratio) {
  if (!ratio) return prompt;
  return `${prompt}\n\nOutput image aspect ratio: ${ratio}.`;
}

function upstreamPolicyReason(results) {
  const list = Array.isArray(results) ? results : [results];
  for (const item of list) {
    for (const event of (item && item.events) || []) {
      if (!event || typeof event !== 'object') continue;
      if (
        event.role === 'tool-invocation' &&
        event.state === 'result' &&
        typeof event.result === 'string' &&
        /content policy/i.test(event.result)
      ) {
        return event.result;
      }
      const data = event.data;
      if (data && (data.error === 'content_policy' || /content policy/i.test(String(data.message || '')))) {
        return String(data.message || 'content policy');
      }
    }
  }
  return '';
}

async function generateImages(req, prompt, options = {}) {
  const count = options.count === undefined ? 1 : options.count;
  if (!Number.isInteger(count) || count < 1 || count > 4) {
    throw httpError(400, 'ERR_BAD_REQUEST', 'n must be an integer between 1 and 4');
  }
  const model = options.model || DEFAULT_MODEL_NAME;
  const ratio = options.ratio || '';
  const finalPrompt = withAspectRatio(prompt, ratio);
  const normalized = await Promise.all((options.images || []).map((item) => normalizeReferenceInput(item, req.requestSignal)));
  const references = normalized.map((item) => createImagePart(item));
  const signal = req.requestSignal;
  console.log(`[${req.id}] image start model=${model} count=${count} ratio=${ratio || 'auto'} refs=${references.length} prompt=${short(prompt)}`);
  const results = await enqueue(async () => {
    const out = [];
    for (let index = 0; index < count; index += 1) {
      out.push(
        await withImageRetry(req, `${req.id} image#${index + 1}`, () =>
          client.generateImage(finalPrompt, {
            ...chatOptions({ model }),
            ...(references.length ? { images: references } : {}),
            ...(signal ? { signal } : {}),
          }),
        ),
      );
    }
    return out;
  }, `${req.id} image`, signal);
  const images = results.flatMap((result) => result.images || []);
  if (images.length === 0) {
    const policy = upstreamPolicyReason(results);
    if (policy) {
      console.log(`[${req.id}] image blocked by upstream policy reason=${short(policy, 180)}`);
      throw httpError(451, 'ERR_UPSTREAM_POLICY', 'Image generation was rejected by the upstream content policy; revise the prompt and try again');
    }
    throw httpError(502, 'ERR_NO_IMAGE', 'no image was generated');
  }
  console.log(`[${req.id}] image ok model=${model} results=${results.length} images=${images.length}`);
  return {
    images,
    text: results.map((result) => result.text || '').filter(Boolean).join('\n'),
    title: results.map((result) => result.title).find(Boolean) || null,
  };
}

function publicUrl(req, pathname) {
  if (PUBLIC_BASE_URL) return `${PUBLIC_BASE_URL.replace(/\/$/, '')}${pathname}`;
  const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
  const host = req.get('x-forwarded-host') || req.get('host') || `127.0.0.1:${PORT}`;
  return `${proto}://${host}${pathname}`;
}

/* ----------------------------------- express ----------------------------------- */

const app = express();
const requestControllers = new Set();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', CORS_ORIGIN);
  res.set('Access-Control-Allow-Headers', 'content-type, authorization, x-api-key, x-prompt');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
let requestSeq = 0;
app.use((req, res, next) => {
  requestSeq += 1;
  req.id = `${Date.now().toString(36)}-${requestSeq}`;
  const started = Date.now();
  const size = req.get('content-length') || '-';
  console.log(`[${req.id}] --> ${req.method} ${short(req.originalUrl, 220)} ip=${req.ip} size=${size}`);
  res.on('finish', () => {
    console.log(`[${req.id}] <-- ${res.statusCode} ${req.method} ${short(req.originalUrl, 160)} ${Date.now() - started}ms`);
  });
  next();
});
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

app.use((req, res, next) => {
  const header = req.get('authorization') || '';
  const key = req.get('x-api-key') || header.replace(/^Bearer\s+/i, '');
  if (key && safeEqual(key, API_KEY)) return next();
  return res.status(401).json({
    error: {
      message: 'invalid api key',
      type: 'authentication_error',
      param: null,
      code: 'ERR_UNAUTHORIZED',
    },
  });
});

app.use((req, res, next) => {
  const controller = new AbortController();
  requestControllers.add(controller);
  req.requestSignal = controller.signal;
  const timer = setTimeout(() => {
    const error = httpError(504, 'ERR_REQUEST_TIMEOUT', 'request timed out');
    controller.abort(error);
    if (!req.complete && !res.headersSent) {
      res.set('Connection', 'close');
      res.status(504).json({ error: { message: error.message, type: 'server_error', code: error.code } });
      res.once('finish', () => req.destroy());
    }
  }, REQUEST_TIMEOUT_MS);
  timer.unref();
  req.on('aborted', () => controller.abort(new Error('client disconnected')));
  res.on('close', () => {
    clearTimeout(timer);
    requestControllers.delete(controller);
    if (!res.writableEnded) controller.abort(new Error('client disconnected'));
  });
  res.on('finish', () => {
    clearTimeout(timer);
    requestControllers.delete(controller);
  });
  next();
});
app.use(express.json({ limit: '60mb' }));
app.use(express.raw({ type: ['image/*', 'application/octet-stream'], limit: '60mb' }));

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    uptime: process.uptime(),
    model: DEFAULT_MODEL_NAME,
    queue: { pending, active, waiting: waiting.length, max: MAX_QUEUE, concurrency: MAX_CONCURRENCY },
  });
});

app.get('/v1/models', (req, res) => {
  const data = MODELS.map((model) => ({
    id: model.id,
    object: 'model',
    created: 0,
    owned_by: model.provider || 'duck.ai',
  }));
  res.json({ object: 'list', data });
});

app.get('/models', (req, res) => {
  res.json({
    ok: true,
    default: DEFAULT_MODEL_NAME,
    free: FREE_MODELS,
    models: MODELS.map((model) => ({
      id: model.id,
      name: model.name,
      provider: model.provider,
      imageGeneration: model.imageGeneration,
      webSearch: model.webSearch,
      reasoningEfforts: model.reasoningEfforts,
    })),
  });
});

app.post(
  '/v1/chat/completions',
  route(async (req, res) => {
    const body = req.body && !Buffer.isBuffer(req.body) ? req.body : {};
    for (const key of ['max_tokens', 'max_completion_tokens', 'stop']) {
      if (body[key] !== undefined) throw httpError(400, 'ERR_UNSUPPORTED_PARAMETER', `${key} is not supported`);
    }
    if (body.response_format !== undefined && body.response_format?.type !== 'text') {
      throw httpError(400, 'ERR_UNSUPPORTED_PARAMETER', 'only the text response_format is supported');
    }
    const sourceMessages = Array.isArray(body.messages) ? body.messages : [];
    if (sourceMessages.length === 0) {
      throw httpError(400, 'ERR_BAD_REQUEST', 'messages is required');
    }
    const tools = normalizeOpenAITools(body.tools);
    const toolChoice = openAIToolChoice(body.tool_choice, tools);
    const useTools = tools.length > 0 && toolChoice.mode !== 'none';
    const model = openAIModel(body.model);
    const { messages, hintName, instructionLength } = await openAIChatParams(sourceMessages, tools, toolChoice, req.requestSignal);
    const options = chatOptions({ ...body, model });
    const effort = body.reasoning_effort || body.reasoningEffort;
    if (effort) options.reasoningEffort = effort;
    if (useTools) {
      options.canUseTools = false;
      if (body.web_search === undefined) options.canUseWebSearch = false;
    } else if (body.web_search !== undefined) {
      options.canUseWebSearch = Boolean(body.web_search);
    }
    const params = { ...options, messages, signal: req.requestSignal };
    const id = openAIChatId();
    const created = Math.floor(Date.now() / 1000);
    const promptText = messages.map((message) => contentText(message.content)).join('\n');
    const stream = body.stream === true;

    if (stream) {
      console.log(
        `[${req.id}] chat start model=${model} tools=${tools.length} hint=${hintName || '-'} instruction=${instructionLength} stream=1`,
      );
      let heartbeat;
      const chunk = (delta, finishReason = null) => ({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      });
      const write = (payload) => {
        if (res.writableEnded || res.destroyed) return;
        if (!res.headersSent) {
          res.status(200).set({
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
          });
          res.write(`data: ${JSON.stringify(chunk({ role: 'assistant', content: '' }))}\n\n`);
          heartbeat = setInterval(() => {
            if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
          }, 15000);
          heartbeat.unref();
        }
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };
      let text = '';
      const toolCalls = [];
      const requireTool = toolChoice.mode === 'required' || toolChoice.mode === 'specific';
      let reasoning = '';
      const parser = useTools
        ? new OpenAIToolStream({
            tools,
            onText(value) {
              if (!value) return;
              text += value;
              if (!requireTool) write(chunk({ content: value }));
            },
            onToolCall(calls) {
              toolCalls.push(...calls);
            },
          })
        : null;
      try {
        const result = await enqueue(
          () =>
            client.chat({
              ...params,
              onText(delta) {
                if (parser) parser.push(delta);
                else if (delta) {
                  text += delta;
                  write(chunk({ content: delta }));
                }
              },
              onReasoning(delta) {
                if (requireTool) reasoning += delta || '';
                else if (delta) write(chunk({ reasoning_content: delta }));
              },
            }),
          `${req.id} chat`,
          req.requestSignal,
        );
        if (parser) parser.end();
        assertToolChoice(toolCalls, toolChoice);
        if (requireTool) {
          if (reasoning) write(chunk({ reasoning_content: reasoning }));
          if (text) write(chunk({ content: text }));
        }
        if (!text && toolCalls.length === 0 && result.text) {
          text = result.text;
          write(chunk({ content: text }));
        }
        if (toolCalls.length > 0) {
          for (let index = 0; index < toolCalls.length; index += 1) {
            const call = toolCalls[index];
            write(
              chunk({
                tool_calls: [
                  {
                    index,
                    id: call.id || openAIToolCallId(),
                    type: 'function',
                    function: { name: call.name, arguments: call.arguments },
                  },
                ],
              }),
            );
          }
          write(chunk({}, 'tool_calls'));
        } else {
          write(chunk({}, 'stop'));
        }
        if (body.stream_options && body.stream_options.include_usage) {
          write({
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [],
            usage: openAIUsage(promptText, text),
          });
        }
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      } catch (error) {
        if (!res.headersSent) throw error;
        const status = error && error.status ? error.status : 500;
        write({
          error: {
            message: (error && error.message) || String(error),
            type: status === 429 ? 'rate_limit_error' : 'server_error',
            code: (error && error.code) || 'ERR_SERVER',
          },
        });
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      } finally {
        clearInterval(heartbeat);
      }
      return;
    }

    const result = await enqueue(() => client.chat(params), `${req.id} chat`, req.requestSignal);
    let text = '';
    const toolCalls = [];
    if (useTools) {
      const parser = new OpenAIToolStream({
        tools,
        onText(value) {
          text += value;
        },
        onToolCall(calls) {
          toolCalls.push(...calls);
        },
      });
      parser.push(result.text || '');
      parser.end();
    } else {
      text = result.text || '';
    }
    assertToolChoice(toolCalls, toolChoice);
    if (toolCalls.length > 0) {
      res.json({
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: text || null, tool_calls: openAIToolCalls(toolCalls),
              ...(result.reasoning ? { reasoning_content: result.reasoning } : {}) },
            finish_reason: 'tool_calls',
          },
        ],
        usage: openAIUsage(promptText, result.text || text),
      });
      return;
    }
    res.json({
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: text,
        ...(result.reasoning ? { reasoning_content: result.reasoning } : {}) }, finish_reason: 'stop' }],
      usage: openAIUsage(promptText, text),
    });
  }),
);

app.post(
  '/v1/images/generations',
  route(async (req, res) => {
    const body = req.body && !Buffer.isBuffer(req.body) ? req.body : {};
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) throw httpError(400, 'ERR_BAD_REQUEST', 'prompt is required');
    const references = imageInputs(req);
    assertReferenceLimit(references);
    const model = openAIModel(body.model);
    if (body.response_format !== undefined && !['url', 'b64_json'].includes(body.response_format)) {
      throw httpError(400, 'ERR_BAD_REQUEST', 'response_format must be url or b64_json');
    }
    const responseFormat = body.response_format === 'b64_json' ? 'b64_json' : 'url';
    const ratio = normalizeAspectRatio(body.aspect_ratio || body.aspectRatio || body.ratio) || sizeToRatio(body.size);
    const result = await generateImages(req, prompt, {
      model,
      count: body.n,
      ratio,
      images: references,
    });
    const includeBase64 = responseFormat === 'b64_json' || wantsBase64(req);
    const saved = await persistImages(result.images, 'gen', includeBase64);
    const data = saved.map((item) =>
      responseFormat === 'b64_json'
        ? { b64_json: item.base64 || '' }
        : { url: publicUrl(req, item.url) },
    );
    res.json({
      created: Math.floor(Date.now() / 1000),
      data,
      ...(result.text ? { revised_prompt: result.text } : {}),
    });
  }),
);

const GENERATED_FILE_RE = /^gen-\d+-[0-9a-f]{8}\.(?:jpg|jpeg|png|webp|gif)$/i;

app.get('/files/:name', (req, res) => {
  const name = req.params.name;
  if (!GENERATED_FILE_RE.test(name) || name !== path.basename(name)) {
    return res.status(404).json({ error: { message: 'file not found', type: 'invalid_request_error', code: 'ERR_NOT_FOUND' } });
  }
  res.sendFile(name, { root: OUTPUT_DIR, dotfiles: 'deny' }, (error) => {
    if (error && !res.headersSent) {
      res.status(404).json({ error: { message: 'file not found', type: 'invalid_request_error', code: 'ERR_NOT_FOUND' } });
    }
  });
});

app.use((req, res) => {
  res.status(404).json({
    error: { message: `not found: ${req.method} ${req.path}`, type: 'invalid_request_error', code: 'ERR_NOT_FOUND' },
  });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error && error.status && error.status >= 400 && error.status <= 599 ? error.status : 500;
  console.error(`[${req.id}] ERROR code=${error && error.code} status=${status} message=${short(error && error.message, 220)}`);
  res.status(status).json({
    error: {
      message: (error && error.message) || String(error),
      type:
        status === 401
          ? 'authentication_error'
          : status === 400 || status === 404 || status === 422
            ? 'invalid_request_error'
            : status === 429
              ? 'rate_limit_error'
              : 'server_error',
      param: null,
      code: (error && error.code) || 'ERR_SERVER',
    },
  });
});

const server = app.listen(PORT, HOST, () => {
  console.log(`duckai-api listening on http://${HOST}:${PORT}`);
  console.log(`output dir: ${OUTPUT_DIR}`);
  console.log(`default model: ${DEFAULT_MODEL_NAME}`);
  console.log(`[auth] API key source: ${API_KEY_INFO.source}`);
  if (!LOOPBACK_HOSTS.has(HOST)) {
    console.log('[security] listening on a non-loopback address; every request requires the API key. Put it behind TLS/reverse proxy for public use.');
  }
  console.log(`upstream connection: ${useProxy ? 'environment HTTP(S) proxy (honors NO_PROXY)' : 'direct'}`);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);
  const timer = setTimeout(() => process.exit(1), 2000);
  timer.unref();
  server.close();
  for (const controller of requestControllers) {
    controller.abort(httpError(503, 'ERR_SHUTDOWN', 'server is shutting down'));
  }
  server.closeAllConnections();
  await client.close();
  if (dispatcher) await dispatcher.close();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (error) => console.error('unhandled rejection:', error));
