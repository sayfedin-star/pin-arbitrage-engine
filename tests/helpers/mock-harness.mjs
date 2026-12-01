/**
 * tests/helpers/mock-harness.mjs
 *
 * Shared offline behavioral test harness (zero sync FS reads, zero live DB/network).
 * Uses `node:fs/promises` `readFile` strictly for test fixtures under `tests/fixtures/`.
 */

import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createFastifyApp } from '../../src/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES_DIR = path.resolve(__dirname, '..', 'fixtures');
const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', 'scripts', 'migrations');

// Deterministic 32-byte test keys (64-char hex) for strict AES-256-GCM testing
export const TEST_ENCRYPTION_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
export const TEST_PREV_ENCRYPTION_KEY_HEX = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
export const TEST_API_KEY = 'pae-test-secret-key-0123456789';

/**
 * Loads a fixture file asynchronously from `tests/fixtures/`.
 */
export async function loadFixtureText(filename) {
  return await readFile(path.join(FIXTURES_DIR, filename), 'utf8');
}

export async function loadFixtureJson(filename) {
  return JSON.parse(await loadFixtureText(filename));
}

/**
 * Loads raw bytes of a SQL migration file strictly under `scripts/migrations/*.sql`
 * (for LF-only byte & pre-flight validation tests without allowing arbitrary source reads).
 */
export async function loadMigrationBytes(filename) {
  const base = path.basename(String(filename || ''));
  if (!base || base !== filename || !base.endsWith('.sql')) {
    throw new Error(`Invalid migration filename: ${filename}`);
  }
  return await readFile(path.join(MIGRATIONS_DIR, base));
}

/**
 * Reads a temporary test output file strictly confined inside `os.tmpdir()`.
 */
export async function readTempFileText(absTempPath) {
  const resolved = path.resolve(String(absTempPath || ''));
  const tmpPrefix = path.resolve(os.tmpdir()) + path.sep;
  if (!resolved.startsWith(tmpPrefix)) {
    throw new Error(`Refusing to read path outside os.tmpdir(): ${resolved}`);
  }
  return await readFile(resolved, 'utf8');
}

/**
 * Creates a temporary synthetic directory tree inside `os.tmpdir()` for testing
 * static/AST validators without allowing arbitrary filesystem access in test files.
 */
export async function withTempSyntheticRepo(prefix, filesMap, fn) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), prefix || 'pae-synth-'));
  try {
    for (const [relPath, content] of Object.entries(filesMap || {})) {
      const target = path.resolve(rootDir, relPath);
      if (!target.startsWith(rootDir + path.sep)) {
        throw new Error(`Path traversal rejected: ${relPath}`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, String(content), 'utf8');
    }
    return await fn(rootDir);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

/**
 * Creates a programmable tagged-template SQL mock compatible with `postgres.js`
 * (`sql\`...\``, `sql.begin`, `sql.unsafe`, `sql.end`, `sql.noRetry`, `sql.options`).
 */
export function createMockSql(handler = () => []) {
  const calls = [];

  const flattenTemplate = (strings, values) => {
    let text = '';
    const flatValues = [];
    if (Array.isArray(strings)) {
      text = strings[0] || '';
      for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (v && typeof v === 'object' && v.__isSqlFragment) {
          text += v.text;
          flatValues.push(...v.values);
        } else {
          flatValues.push(v);
          text += `$${flatValues.length}`;
        }
        text += strings[i + 1] || '';
      }
    } else {
      text = String(strings || '');
      flatValues.push(...values);
    }
    return { text, values: flatValues };
  };

  function sql(strings, ...values) {
    // Support nested sql(fragment) helper calls used by sql-guards / dynamic builders
    if (!Array.isArray(strings) && strings && typeof strings === 'object' && !Array.isArray(strings.raw)) {
      return { __isSqlFragment: true, text: '', values: [strings] };
    }
    const { text, values: flatValues } = flattenTemplate(strings, values);
    const entry = { sql: text, values: flatValues, rawStrings: strings };
    calls.push(entry);
    const out = handler(text, flatValues, calls);
    const promise = Promise.resolve(out === undefined ? [] : out);
    // Attach fragment metadata for composable sql`...` sub-expressions (e.g. sql-guards.mjs)
    promise.__isSqlFragment = true;
    promise.text = text;
    promise.values = flatValues;
    return promise;
  }

  sql.calls = calls;
  sql.noRetry = sql;
  sql.json = (v) => JSON.stringify(v);
  sql.options = { max: 5, idle_timeout: 20, max_lifetime: 300, connect_timeout: 15 };
  sql.unsafe = async (queryText, params = []) => {
    const entry = { sql: String(queryText), values: params, unsafe: true };
    calls.push(entry);
    const out = handler(String(queryText), params, calls);
    return out === undefined ? [] : out;
  };
  sql.begin = async (fn) => {
    const txCallsBefore = calls.length;
    try {
      return await fn(sql);
    } catch (err) {
      err._txCallOffset = txCallsBefore;
      throw err;
    }
  };
  sql.end = async () => {};

  return sql;
}

/**
 * Temporarily mocks `globalThis.fetch` for the duration of `fn`, always restoring cleanly.
 */
export async function withMockedGlobalFetch(mockFetch, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

/**
 * Creates a deterministic Response-returning fetch router recording every outbound call.
 */
export function createMockFetchRouter(routes = []) {
  const requests = [];
  const fn = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url || input);
    const method = String(init?.method || input?.method || 'GET').toUpperCase();
    const headers = {};
    const rawHeaders = init?.headers || input?.headers || {};
    if (rawHeaders instanceof Headers) {
      rawHeaders.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    } else if (rawHeaders && typeof rawHeaders === 'object') {
      for (const [k, v] of Object.entries(rawHeaders)) {
        headers[k.toLowerCase()] = String(v);
      }
    }
    const record = { url, method, headers, body: init?.body ?? null };
    requests.push(record);

    for (const route of routes) {
      const matched = typeof route.match === 'function'
        ? route.match(url, record)
        : (route.match instanceof RegExp ? route.match.test(url) : url.includes(String(route.match)));
      if (matched) {
        if (typeof route.handler === 'function') {
          return await route.handler(url, record);
        }
        const status = route.status ?? 200;
        const respHeaders = {
          'content-type': route.contentType || (route.json !== undefined ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8'),
          ...(route.headers || {})
        };
        const body = route.json !== undefined ? JSON.stringify(route.json) : String(route.text ?? '');
        return new Response(body, { status, headers: respHeaders });
      }
    }
    return new Response(JSON.stringify({ error: 'UNMATCHED_MOCK_FETCH', url }), {
      status: 404,
      headers: { 'content-type': 'application/json' }
    });
  };
  fn.requests = requests;
  return fn;
}

/**
 * Creates a minimal browser-like sandbox and executes pure client JS in `node:vm`.
 */
export function runBrowserScriptInVm(jsCode, {
  filename = 'client-script.js',
  pathname = '/radar',
  search = '',
  pageData = {},
  extraGlobals = {}
} = {}) {
  const storageMap = new Map();
  const listeners = new Map();
  const elementsById = new Map();

  const makeMockElement = (tag = 'div', id = '') => ({
    tagName: tag.toUpperCase(),
    id,
    className: '',
    innerHTML: '',
    textContent: '',
    style: {},
    dataset: {},
    attributes: {},
    classList: {
      _set: new Set(),
      add(...cls) { cls.forEach((c) => this._set.add(c)); },
      remove(...cls) { cls.forEach((c) => this._set.delete(c)); },
      toggle(c, force) {
        if (force === true) { this._set.add(c); return true; }
        if (force === false) { this._set.delete(c); return false; }
        if (this._set.has(c)) { this._set.delete(c); return false; }
        this._set.add(c); return true;
      },
      contains(c) { return this._set.has(c); }
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k] ?? null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k); },
    removeAttribute(k) { delete this.attributes[k]; },
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    click() {},
    scrollIntoView() {},
    appendChild(child) { return child; },
    remove() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; }
  });

  const documentElement = makeMockElement('html');
  const body = makeMockElement('body');
  const document = {
    readyState: 'complete',
    documentElement,
    body,
    head: makeMockElement('head'),
    cookie: '',
    activeElement: null,
    getElementById(id) { return elementsById.get(id) || null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement(tag) { return makeMockElement(tag); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener() {},
    dispatchEvent() { return true; }
  };

  const localStorage = {
    getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
    setItem(k, v) { storageMap.set(String(k), String(v)); },
    removeItem(k) { storageMap.delete(String(k)); },
    clear() { storageMap.clear(); }
  };

  const location = {
    href: `https://app.hymum.com${pathname}${search}`,
    origin: 'https://app.hymum.com',
    pathname,
    search,
    hash: '',
    reload() {},
    assign(next) { this.href = String(next); }
  };

  const history = {
    replaceState(_state, _title, url) { if (url) location.pathname = String(url); },
    pushState(_state, _title, url) { if (url) location.pathname = String(url); }
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    URLSearchParams,
    AbortController,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail ?? null;
      }
    },
    Event: class Event {
      constructor(type) { this.type = type; }
    },
    fetch: async () => new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }),
    document,
    localStorage,
    sessionStorage: localStorage,
    location,
    history,
    navigator: { clipboard: { writeText: async () => {} }, userAgent: 'PAE-VM-Test/1.0' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (cb) => { cb(0); return 1; },
    cancelAnimationFrame() {},
    lucide: { createIcons() {} },
    __PAE_PAGE_DATA__: pageData,
    ...extraGlobals
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = (type, fn) => {
    if (!listeners.has(`window:${type}`)) listeners.set(`window:${type}`, []);
    listeners.get(`window:${type}`).push(fn);
  };
  sandbox.removeEventListener = () => {};
  sandbox.dispatchEvent = () => true;

  const context = vm.createContext(sandbox);
  vm.runInContext(jsCode, context, { filename, timeout: 3000 });
  return { context, sandbox, storageMap, listeners, elementsById };
}

/**
 * Boots an isolated Fastify app in test mode with injectable mock SQL + env overrides.
 */
export function makeTestApp({ sql = createMockSql(), env = {} } = {}) {
  return createFastifyApp({
    NODE_ENV: 'test',
    ENVIRONMENT: 'test',
    DATABASE_URL: '',
    SQL_CLIENT: sql,
    API_SECRET_KEY: TEST_API_KEY,
    COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
    ...env
  });
}
