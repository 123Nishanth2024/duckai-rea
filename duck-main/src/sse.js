'use strict';

const { parseUpstreamError } = require('./captcha');

function createSseParser(onEvent) {
  let buffer = '';
  let eventName = 'message';
  let data = [];

  const flush = () => {
    if (data.length === 0) return;
    const payload = data.join('\n');
    const name = eventName;
    eventName = 'message';
    data = [];
    onEvent(name, payload);
  };

  const line = (raw) => {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (text === '') return flush();
    if (text.startsWith(':')) return;
    const colon = text.indexOf(':');
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') data.push(value);
  };

  return {
    push(chunk) {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const raw = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        line(raw);
        index = buffer.indexOf('\n');
      }
    },
    end() {
      if (buffer !== '') {
        line(buffer);
        buffer = '';
      }
      flush();
    },
  };
}

async function* iterateBody(body, signal) {
  signal?.throwIfAborted();
  if (!body) return;
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let completed = false;
    const onAbort = () => { reader.cancel(signal.reason).catch(() => {}); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      while (true) {
        signal?.throwIfAborted();
        const { value, done } = await reader.read();
        signal?.throwIfAborted();
        if (done) {
          completed = true;
          break;
        }
        yield decoder.decode(value, { stream: true });
      }
      const tail = decoder.decode();
      if (tail) yield tail;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (!completed) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    return;
  }
  const decoder = new TextDecoder();
  for await (const chunk of body) {
    signal?.throwIfAborted();
    yield typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
  }
  const tail = decoder.decode();
  if (tail) yield tail;
}

async function collectSse(response, handlers = {}) {
  const result = {
    text: '',
    reasoning: '',
    title: null,
    model: null,
    id: null,
    events: [],
    images: [],
    sources: [],
    toolCalls: [],
    done: false,
  };

  const handle = (eventName, payload) => {
    if (result.done) return;
    if (payload === '[DONE]') {
      result.done = true;
      return;
    }
    if (payload === '[PING]' || payload.startsWith('[PING]')) return;
    const title = payload.match(/^\[CHAT_TITLE:([^\r\n]*)\]$/);
    if (title) {
      result.title = title[1];
      return;
    }
    let event;
    try {
      event = JSON.parse(payload);
    } catch {
      if (eventName !== 'error' && !/^ERR_\w+(?:<>|$)/.test(payload)) {
        if (handlers.onRaw) handlers.onRaw(payload, eventName);
        return;
      }
      event = payload;
    }
    const upstreamError = parseUpstreamError(event);
    if (eventName === 'error' || /^ERR_/.test(upstreamError.type || '') || (event && typeof event === 'object' && event.error)) {
      const error = new Error(upstreamError.message || JSON.stringify(event));
      error.event = upstreamError;
      error.payload = payload;
      throw error;
    }
    if (!event || typeof event !== 'object') {
      if (handlers.onRaw) handlers.onRaw(payload, eventName);
      return;
    }
    result.events.push(event);
    if (handlers.onEvent) handlers.onEvent(event);
    if (event.id && !result.id) result.id = event.id;
    if (event.model) result.model = event.model;
    if (event.role === 'assistant' && typeof event.message === 'string') {
      result.text += event.message;
      if (handlers.onText) handlers.onText(event.message, event);
    } else if (event.role === 'reasoning' && typeof event.message === 'string') {
      result.reasoning += event.message;
      if (handlers.onReasoning) handlers.onReasoning(event.message, event);
    }
    if (event.role === 'source' && event.data) result.sources.push(event.data);
    if (event.role === 'tool-invocation' && event.data) result.toolCalls.push(event.data);
    const b64Images = [];
    const walk = (value) => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) return value.forEach(walk);
      for (const [k, v] of Object.entries(value)) {
        if ((k === 'b64Image' || k === 'b64_image') && typeof v === 'string') b64Images.push(v);
        else walk(v);
      }
    };
    if (event.role === 'generated-image' || event.role === 'ui-component' || event.role === 'partial-image') {
      walk(event);
    }
    for (const b64Image of b64Images) result.images.push({ event, b64Image });
  };

  const parser = createSseParser(handle);
  for await (const chunk of iterateBody(response.body, handlers.signal)) {
    parser.push(chunk);
    if (handlers.onChunk) handlers.onChunk(chunk);
    if (result.done) break;
  }
  parser.end();
  if (!result.done) {
    const error = new Error('upstream SSE stream ended before [DONE]');
    error.code = 'ERR_STREAM_EOF';
    throw error;
  }
  return result;
}

module.exports = { createSseParser, collectSse, iterateBody };
