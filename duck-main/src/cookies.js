'use strict';

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  setFromResponse(response) {
    const list =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [];
    for (const raw of list) this.setRaw(raw);
    return this;
  }

  setRaw(raw) {
    const parts = String(raw).split(';');
    const pair = parts[0];
    const eq = pair.indexOf('=');
    if (eq <= 0) return;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const attrs = parts.slice(1).map((p) => p.trim().toLowerCase());
    const expired =
      attrs.some((a) => a === 'max-age=0') ||
      attrs.some((a) => {
        if (!a.startsWith('expires=')) return false;
        const date = Date.parse(a.slice('expires='.length));
        return Number.isFinite(date) && date <= Date.now();
      });
    if (expired) this.cookies.delete(name);
    else this.cookies.set(name, value);
  }

  header() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  clear() {
    this.cookies.clear();
  }
}

module.exports = { CookieJar };
