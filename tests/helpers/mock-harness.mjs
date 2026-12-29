/**
 * tests/helpers/mock-harness.mjs
 *
 * Shared offline behavioral test harness (zero sync FS reads, zero live DB/network, `< 480 NL`).
 * Uses `node:fs/promises` `readFile` strictly for test fixtures under `tests/fixtures/`.
 * Enforces `GT-P1-09` PostgreSQL 16 OID-3802 `jsonbParam` fidelity (`42883` / `22023`) and
 * `AsyncLocalStorage` transaction isolation (`[MOCK_TX_LEAK]`, `[MOCK_TX_CLOSED]`).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createFastifyApp } from '../../src/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, '..', 'fixtures');
const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', 'scripts', 'migrations');
const WORKFLOWS_DIR = path.resolve(__dirname, '..', '..', '.github', 'workflows');

export const OID_3802_SYM = Symbol.for('pae.mock.oid3802');

// Deterministic 32-byte test keys (64-char hex) for strict AES-256-GCM testing
export const TEST_ENCRYPTION_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
export const TEST_PREV_ENCRYPTION_KEY_HEX = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
export const TEST_API_KEY = 'pae-test-secret-key-0123456789';
export const TEST_SHIELD_PIN = '246810';

export const TWO_WORKSPACES_FIXTURE = Object.freeze([
  Object.freeze({ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }),
  Object.freeze({ id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 })
]);

export const EXPECTED_CANONICAL_MIGRATIONS = Object.freeze([
  Object.freeze({ version: '001', name: 'clean_schema' }),
  Object.freeze({ version: '002', name: 'cookie_pool_and_work_items' }),
  Object.freeze({ version: '003', name: 'hub_stats_retention_and_storage_hygiene' }),
  Object.freeze({ version: '004', name: 'settings_ssot_and_autovacuum' }),
  Object.freeze({ version: '005', name: 'pg16_scaling_indexes_and_btree_hygiene' }),
  Object.freeze({ version: '006', name: 'domain_backoff_and_status_ssot' }),
  Object.freeze({ version: '007', name: 'system_settings' }),
  Object.freeze({ version: '008', name: 'creator_deltas_3d' }),
  Object.freeze({ version: '009', name: 'purge_ghost_metadata_and_dead_gains' }),
  Object.freeze({ version: '010', name: 'workspace_dismissed_creators' }),
  Object.freeze({ version: '011', name: 'serp_hysteresis_and_promoted_toggle' }),
  Object.freeze({ version: '012', name: 'auth_shard_cap_safe_bounds' }),
  Object.freeze({ version: '013', name: 'pg16_storage_toast_and_hot_indexes' }),
  Object.freeze({ version: '014', name: 'schema_clean_slate_mirror' }),
  Object.freeze({ version: '015', name: 'adaptive_cookie_pool_and_lease_index' }),
  Object.freeze({ version: '016', name: 'pg16_jsonb_compaction_and_safe_indexes' }),
  Object.freeze({ version: '017', name: 'phase1b_work_batches' }),
  Object.freeze({ version: '018', name: 'dead_strikes_hot_indexes_and_schema_hygiene' })
]);

export function okJson(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function makeWsHeaders(wid = 1, extra = {}) {
  return { 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json', ...extra };
}

export async function loadFixtureText(filename) {
  return await readFile(path.join(FIXTURES_DIR, filename), 'utf8');
}

export async function loadFixtureJson(filename) {
  return JSON.parse(await loadFixtureText(filename));
}

export async function loadMigrationBytes(filename) {
  const base = path.basename(String(filename || ''));
  if (!base || base !== filename || !base.endsWith('.sql')) throw new Error(`Invalid migration filename: ${filename}`);
  return await readFile(path.join(MIGRATIONS_DIR, base));
}

export async function loadWorkflowText(filename) {
  const base = path.basename(String(filename || ''));
  if (!base || base !== filename || !/\.ya?ml$/i.test(base)) throw new Error(`Invalid workflow filename: ${filename}`);
  return await readFile(path.join(WORKFLOWS_DIR, base), 'utf8');
}

export async function readTempFileText(absTempPath) {
  const resolved = path.resolve(String(absTempPath || ''));
  const tmpPrefix = path.resolve(os.tmpdir()) + path.sep;
  if (!resolved.startsWith(tmpPrefix)) throw new Error(`Refusing to read path outside os.tmpdir(): ${resolved}`);
  return await readFile(resolved, 'utf8');
}

export async function withTempSyntheticRepo(prefix, filesMap, fn) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), prefix || 'pae-synth-'));
  try {
    for (const [relPath, content] of Object.entries(filesMap || {})) {
      const target = path.resolve(rootDir, relPath);
      if (!target.startsWith(rootDir + path.sep)) throw new Error(`Path traversal rejected: ${relPath}`);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, String(content), 'utf8');
    }
    return await fn(rootDir);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

const PG16_JSONB_ARRAY_FN_RE = /\b(?:pg_catalog\.)?(jsonb_to_recordset|jsonb_array_elements_text|jsonb_array_elements|jsonb_array_length)\s*\(\s*(?:COALESCE\s*\(\s*\$(\d+)\s*,[^)]*\)|\$(\d+))\s*\)/gi;
const PG16_JSONB_OBJECT_FN_RE = /\b(?:pg_catalog\.)?(jsonb_to_record|jsonb_each_text|jsonb_each|jsonb_object_keys)\s*\(\s*(?:COALESCE\s*\(\s*\$(\d+)\s*,[^)]*\)|\$(\d+))\s*\)/gi;

function makePgError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function validatePg16JsonbCallGroup(sqlText, regex, expectKind, paramOids, paramRaw) {
  regex.lastIndex = 0;
  let m;
  while ((m = regex.exec(sqlText)) !== null) {
    const fnName = m[1].toLowerCase();
    const idx = Number(m[2] || m[3]) - 1;
    if (idx < 0 || idx >= paramRaw.length) continue;
    const oid = paramOids[idx];
    const raw = paramRaw[idx];
    if (oid !== 3802) {
      if (raw === null || raw === undefined) continue;
      const typeName = typeof raw === 'string' ? 'text' : typeof raw;
      throw makePgError('42883', `function ${fnName}(${typeName}) does not exist`);
    }
    if (expectKind === 'array') {
      if (!Array.isArray(raw)) {
        const shape = typeof raw === 'string' ? 'scalar' : (raw === null ? 'null' : 'non-array');
        throw makePgError('22023', `cannot call ${fnName} on a ${shape}`);
      }
    } else if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      const shape = typeof raw === 'string' ? 'scalar' : (Array.isArray(raw) ? 'array' : 'non-object');
      throw makePgError('22023', `cannot call ${fnName} on a ${shape}`);
    }
  }
}

function validatePg16JsonbFunctions(sqlText, paramOids, paramRaw) {
  if (!/jsonb_/i.test(sqlText)) return;
  validatePg16JsonbCallGroup(sqlText, PG16_JSONB_ARRAY_FN_RE, 'array', paramOids, paramRaw);
  validatePg16JsonbCallGroup(sqlText, PG16_JSONB_OBJECT_FN_RE, 'object', paramOids, paramRaw);
}

function isOwnerCompatible(ownerClient, invokedClient) {
  if (ownerClient === invokedClient) return true;
  return Boolean(invokedClient?.__txSession && ownerClient?.__txSession === invokedClient.__txSession);
}

function checkParamBox(box, invokedClient) {
  if (!isOwnerCompatible(box.ownerClient, invokedClient)) {
    throw new Error(
      '[MOCK_TX_LEAK] Cross-client jsonbParam / sql.json() binding detected: parameter belongs to a different SQL client than the active client/tx.'
    );
  }
}

/**
 * Creates a programmable tagged-template SQL mock compatible with `postgres.js` + `tx-bridge.mjs`
 * enforcing OID-3802 JSONB parameter rules (`42883`/`22023`) and `AsyncLocalStorage` tx isolation.
 */
export function createMockSql(handler = () => []) {
  const calls = [];
  const txStorage = new AsyncLocalStorage();
  const baseOptions = { max: 5, idle_timeout: 20, max_lifetime: 300, connect_timeout: 15 };

  const flattenTemplate = (strings, values, invokedClient) => {
    let text = '';
    const flatValues = [];
    const paramOids = [];
    const paramRaw = [];
    if (Array.isArray(strings)) {
      text = strings[0] || '';
      for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (v && typeof v === 'object' && v.__isSqlFragment) {
          if (v.__client && !isOwnerCompatible(v.__client, invokedClient) && v.paramOids?.includes(3802)) {
            throw new Error('[MOCK_TX_LEAK] SQL fragment containing jsonbParam from a different client cannot be interpolated into tx.');
          }
          const offset = flatValues.length;
          const renumbered = offset > 0
            ? String(v.text || '').replace(/\$(\d+)/g, (_, n) => `$${offset + Number(n)}`)
            : String(v.text || '');
          text += renumbered;
          flatValues.push(...v.values);
          paramOids.push(...(v.paramOids || v.values.map(() => null)));
          paramRaw.push(...(v.paramRaw || v.values));
        } else if (v && typeof v === 'object' && v[OID_3802_SYM] === true) {
          checkParamBox(v, invokedClient);
          flatValues.push(v.serialized);
          paramOids.push(3802);
          paramRaw.push(v.raw);
          text += `$${flatValues.length}`;
        } else {
          flatValues.push(v);
          paramOids.push(null);
          paramRaw.push(v);
          text += `$${flatValues.length}`;
        }
        text += strings[i + 1] || '';
      }
    } else {
      text = String(strings || '');
      for (const v of values) {
        if (v && typeof v === 'object' && v[OID_3802_SYM] === true) {
          checkParamBox(v, invokedClient);
          flatValues.push(v.serialized);
          paramOids.push(3802);
          paramRaw.push(v.raw);
        } else {
          flatValues.push(v);
          paramOids.push(null);
          paramRaw.push(v);
        }
      }
    }
    return { text, values: flatValues, paramOids, paramRaw };
  };

  const makeJsonParam = (ownerClient) => (val) => Object.freeze({
    [OID_3802_SYM]: true,
    oid: 3802,
    raw: val,
    serialized: JSON.stringify(val ?? null),
    ownerClient
  });

  const buildClient = ({ isRoot, txSession = null, closedRef = null }) => {
    const assertTxContext = () => {
      if (closedRef?.closed) {
        throw new Error('[MOCK_TX_CLOSED] Attempted to query a transaction/savepoint handle after begin() settled.');
      }
      if (isRoot) {
        const activeTx = txStorage.getStore();
        if (activeTx && !activeTx.closed) {
          throw new Error('[MOCK_TX_LEAK] Attempted to execute query on root sql client inside active sql.begin(tx) transaction.');
        }
      }
    };

    const makePending = ({ text, flatValues, paramOids, paramRaw, rawStrings, unsafe = false, preError = null }) => {
      let execPromise = null;
      const ensureExecuted = () => {
        if (!execPromise) {
          execPromise = new Promise((resolve, reject) => {
            try {
              if (preError) throw preError;
              assertTxContext();
              validatePg16JsonbFunctions(text, paramOids, paramRaw);
              const entry = {
                sql: text,
                values: flatValues,
                paramOids,
                ...(rawStrings !== undefined ? { rawStrings } : {}),
                ...(unsafe ? { unsafe: true } : {}),
                inTx: !isRoot
              };
              calls.push(entry);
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
        __client: client,
        text,
        values: flatValues,
        paramOids,
        paramRaw,
        then(onFulfilled, onRejected) { return ensureExecuted().then(onFulfilled, onRejected); },
        catch(onRejected) { return ensureExecuted().catch(onRejected); },
        finally(onFinally) { return ensureExecuted().finally(onFinally); }
      };
    };

    function client(strings, ...values) {
      if (!Array.isArray(strings) && strings && typeof strings === 'object' && !Array.isArray(strings.raw)) {
        return { __isSqlFragment: true, __client: client, text: '', values: [strings], paramOids: [null], paramRaw: [strings] };
      }
      let flat = { text: '', values: [], paramOids: [], paramRaw: [] };
      let preError = null;
      try {
        flat = flattenTemplate(strings, values, client);
      } catch (err) {
        preError = err;
      }
      return makePending({
        text: flat.text,
        flatValues: flat.values,
        paramOids: flat.paramOids,
        paramRaw: flat.paramRaw,
        rawStrings: strings,
        preError
      });
    }

    if (txSession) {
      Object.defineProperty(client, '__txSession', { value: txSession, enumerable: false });
    }
    client.calls = calls;
    client.noRetry = client;
    client.json = makeJsonParam(client);
    client.options = baseOptions;
    client.unsafe = (queryText, params = []) => {
      const text = String(queryText);
      const rawList = Array.isArray(params) ? params : [];
      const flatValues = [];
      const paramOids = [];
      const paramRaw = [];
      let preError = null;
      try {
        for (const p of rawList) {
          if (p && typeof p === 'object' && p[OID_3802_SYM] === true) {
            checkParamBox(p, client);
            flatValues.push(p.serialized);
            paramOids.push(3802);
            paramRaw.push(p.raw);
          } else {
            flatValues.push(p);
            paramOids.push(null);
            paramRaw.push(p);
          }
        }
      } catch (err) {
        preError = err;
      }
      return makePending({ text, flatValues, paramOids, paramRaw, unsafe: true, preError });
    };

    return client;
  };

  const sql = buildClient({ isRoot: true });
  sql.begin = async (optionsOrFn, maybeFn) => {
    const fn = typeof optionsOrFn === 'function' ? optionsOrFn : maybeFn;
    if (typeof fn !== 'function') throw new TypeError('sql.begin requires a callback function');
    const activeTx = txStorage.getStore();
    if (activeTx && !activeTx.closed) {
      throw new Error('[MOCK_TX_LEAK] Attempted nested sql.begin() on root sql inside an active transaction; use tx.savepoint() instead.');
    }
    const txCallsBefore = calls.length;
    const txSession = Symbol('pae.mock.tx');
    const txClosedRef = { closed: false };
    const tx = buildClient({ isRoot: false, txSession, closedRef: txClosedRef });
    tx.savepoint = async (nameOrFn, spMaybeFn) => {
      if (txClosedRef.closed) {
        throw new Error('[MOCK_TX_CLOSED] Attempted to create a savepoint on a closed transaction.');
      }
      const spName = typeof nameOrFn === 'string' && nameOrFn.trim() ? nameOrFn.trim() : 'sp_auto';
      const spFn = typeof nameOrFn === 'function' ? nameOrFn : spMaybeFn;
      let spLocalClosed = false;
      const spClosedRef = { get closed() { return txClosedRef.closed || spLocalClosed; } };
      const sp = buildClient({ isRoot: false, txSession, closedRef: spClosedRef });
      sp.savepoint = tx.savepoint;
      calls.push({ sql: `SAVEPOINT ${spName}`, values: [], paramOids: [], inTx: true, savepoint: true });
      try {
        const res = await spFn(sp);
        calls.push({ sql: `RELEASE SAVEPOINT ${spName}`, values: [], paramOids: [], inTx: true, savepoint: true });
        return res;
      } catch (spErr) {
        calls.push({ sql: `ROLLBACK TO SAVEPOINT ${spName}`, values: [], paramOids: [], inTx: true, savepoint: true });
        throw spErr;
      } finally {
        spLocalClosed = true;
      }
    };
    try {
      return await txStorage.run(txClosedRef, async () => await fn(tx));
    } catch (err) {
      if (err && typeof err === 'object') err._txCallOffset = txCallsBefore;
      throw err;
    } finally {
      txClosedRef.closed = true;
    }
  };
  sql.end = async () => {};

  return sql;
}

export async function withMockedGlobalFetch(mockFetch, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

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
      for (const [k, v] of Object.entries(rawHeaders)) headers[k.toLowerCase()] = String(v);
    }
    const record = { url, method, headers, body: init?.body ?? null };
    requests.push(record);

    for (const route of routes) {
      const matched = typeof route.match === 'function'
        ? route.match(url, record)
        : (route.match instanceof RegExp ? route.match.test(url) : url.includes(String(route.match)));
      if (matched) {
        if (typeof route.handler === 'function') return await route.handler(url, record);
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
    headers: { 'content-type': 'application/json', ...headers },
    payload
  });
  const rawSetCookie = res.headers['set-cookie'];
  const setCookieList = Array.isArray(rawSetCookie) ? rawSetCookie : (rawSetCookie ? [String(rawSetCookie)] : []);
  const setCookie = setCookieList.find((c) => String(c).startsWith('pae_session=')) || setCookieList[0] || '';
  const cookie = setCookie ? setCookie.split(';')[0].trim() : '';

  let csrfToken = '';
  try { csrfToken = String(res.json()?.csrf_token || ''); } catch (_) {}
  return { res, cookie, csrfToken, setCookie };
}
