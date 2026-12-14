/**
 * tests/helpers/mock-harness.mjs
 *
 * Shared offline behavioral test harness (zero sync FS reads, zero live DB/network).
 * Uses `node:fs/promises` `readFile` strictly for test fixtures under `tests/fixtures/`.
 */

import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createFastifyApp } from '../../src/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, '..', 'fixtures');
const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', 'scripts', 'migrations');

// Deterministic 32-byte test keys (64-char hex) for strict AES-256-GCM testing
export const TEST_ENCRYPTION_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
export const TEST_PREV_ENCRYPTION_KEY_HEX = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
export const TEST_API_KEY = 'pae-test-secret-key-0123456789';
export const TEST_SHIELD_PIN = '246810';

export const TWO_WORKSPACES_FIXTURE = Object.freeze([
  Object.freeze({ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }),
  Object.freeze({ id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 })
]);

export function okJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

export function makeWsHeaders(wid = 1, extra = {}) {
  return {
    'x-api-key': TEST_API_KEY,
    'x-workspace-id': String(wid),
    'content-type': 'application/json',
    ...extra
  };
}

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
          const offset = flatValues.length;
          const renumbered = offset > 0
            ? String(v.text || '').replace(/\$(\d+)/g, (_, n) => `$${offset + Number(n)}`)
            : String(v.text || '');
          text += renumbered;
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
    let execPromise = null;
    const ensureExecuted = () => {
      if (!execPromise) {
        const entry = { sql: text, values: flatValues, rawStrings: strings };
        calls.push(entry);
        execPromise = new Promise((resolve, reject) => {
          try {
            const out = handler(text, flatValues, calls);
            resolve(out === undefined ? [] : out);
          } catch (err) {
            reject(err);
          }
        });
      }
      return execPromise;
    };
    return {
      __isSqlFragment: true,
      text,
      values: flatValues,
      then(onFulfilled, onRejected) {
        return ensureExecuted().then(onFulfilled, onRejected);
      },
      catch(onRejected) {
        return ensureExecuted().catch(onRejected);
      },
      finally(onFinally) {
        return ensureExecuted().finally(onFinally);
      }
    };
  }

  sql.calls = calls;
  sql.noRetry = sql;
  sql.json = (v) => JSON.stringify(v);
  sql.options = { max: 5, idle_timeout: 20, max_lifetime: 300, connect_timeout: 15 };
  sql.unsafe = (queryText, params = []) => {
    const text = String(queryText);
    const flatValues = Array.isArray(params) ? [...params] : [];
    let execPromise = null;
    const ensureExecuted = () => {
      if (!execPromise) {
        const entry = { sql: text, values: flatValues, unsafe: true };
        calls.push(entry);
        execPromise = new Promise((resolve, reject) => {
          try {
            const out = handler(text, flatValues, calls);
            resolve(out === undefined ? [] : out);
          } catch (err) {
            reject(err);
          }
        });
      }
      return execPromise;
    };
    return {
      __isSqlFragment: true,
      text,
      values: flatValues,
      then(onFulfilled, onRejected) {
        return ensureExecuted().then(onFulfilled, onRejected);
      },
      catch(onRejected) {
        return ensureExecuted().catch(onRejected);
      },
      finally(onFinally) {
        return ensureExecuted().finally(onFinally);
      }
    };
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
 * Boots an isolated Fastify app in test mode with injectable mock SQL + env overrides.
 */
export function makeTestApp({ sql = createMockSql(), env = {} } = {}) {
  return createFastifyApp({
    NODE_ENV: 'test',
    ENVIRONMENT: 'test',
    DATABASE_URL: '',
    SQL_CLIENT: sql,
    API_SECRET_KEY: TEST_API_KEY,
    SHIELD_PIN: TEST_SHIELD_PIN,
    COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
    ...env
  });
}

/**
 * Authenticates a browser session via POST /api/auth/login and returns cookie + CSRF token.
 */
export async function loginTestSession(app, {
  pin = TEST_SHIELD_PIN,
  next,
  remoteAddress = '127.0.0.1',
  headers = {}
} = {}) {
  const payload = next !== undefined ? { pin, next } : { pin };
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    remoteAddress,
    headers: {
      'content-type': 'application/json',
      ...headers
    },
    payload
  });

  const rawSetCookie = res.headers['set-cookie'];
  const setCookieList = Array.isArray(rawSetCookie)
    ? rawSetCookie
    : (rawSetCookie ? [String(rawSetCookie)] : []);
  const setCookie = setCookieList.find((c) => String(c).startsWith('pae_session=')) || setCookieList[0] || '';
  const cookie = setCookie ? setCookie.split(';')[0].trim() : '';

  let csrfToken = '';
  try {
    const body = res.json();
    csrfToken = String(body?.csrf_token || '');
  } catch (_) {}

  return { res, cookie, csrfToken, setCookie };
}
