/**
 * Shared Utilities for Cloudflare Workers & Node.js Engine
 */

import { stripPgNulAndLoneSurrogates, toSafePgIsoTimestamp } from './domain/pg-payload-guards.mjs';

/**
 * Unified Pinterest Cookie Normalizer (SSOT)
 *
 * Normalizes bare session tokens (`TWc9...`, `Mg==...`) or semicolon-separated cookie
 * headers while deterministically enforcing `_auth=0` (guest) or `_auth=1` (Zone A).
 *
 * @param {string|null|undefined} rawCookie
 * @param {object} [options]
 * @param {0|1} [options.authFlag=0]
 * @param {'prefix'|'suffix'} [options.authPosition]
 * @param {boolean} [options.trailingSemicolon=false]
 * @param {boolean} [options.allowBareAuthFlag]
 * @returns {string}
 */
export function normalizePinterestCookie(rawCookie, options = {}) {
  if (!rawCookie || typeof rawCookie !== 'string') return '';
  if (/[\r\n\0]/.test(rawCookie)) return '';
  let cookie = rawCookie.trim();
  if (
    (cookie.startsWith('"') && cookie.endsWith('"')) ||
    (cookie.startsWith("'") && cookie.endsWith("'"))
  ) {
    cookie = cookie.slice(1, -1).trim();
  }
  if (!cookie) return '';

  const authFlag = Number(options.authFlag) === 1 ? 1 : 0;
  const authPosition = options.authPosition || (authFlag === 1 ? 'suffix' : 'prefix');
  const trailingSemicolon = Boolean(options.trailingSemicolon);
  const allowBareAuthFlag = options.allowBareAuthFlag !== undefined
    ? Boolean(options.allowBareAuthFlag)
    : authFlag === 0;
  const authPair = `_auth=${authFlag}`;
  const suffix = trailingSemicolon ? ';' : '';

  const isBase64PaddingToken = !cookie.includes(';') && /^[A-Za-z0-9+/_-]{8,}=+$/.test(cookie);
  const isBareToken =
    !cookie.includes('=') ||
    isBase64PaddingToken ||
    cookie.startsWith('TWc9') ||
    cookie.startsWith('Mg==') ||
    (!cookie.includes(';') && !/^[a-zA-Z0-9_-]+\s*=/.test(cookie));

  if (isBareToken) {
    const cleanToken = cookie.replace(/"/g, '').trim();
    if (!cleanToken) return '';
    const sessPair = `_pinterest_sess="${cleanToken}"`;
    return authPosition === 'prefix'
      ? `${authPair}; ${sessPair}${suffix}`
      : `${sessPair}; ${authPair}${suffix}`;
  }

  const parts = cookie
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^_auth\s*=/i.test(part))
    .map((part) => part.replace(/^_pinterest_sess=([^;\s"]+)$/, '_pinterest_sess="$1"'));

  if (parts.length === 0) {
    return allowBareAuthFlag ? `${authPair}${suffix}` : '';
  }

  const joined = parts.join('; ');
  return authPosition === 'prefix'
    ? `${authPair}; ${joined}${suffix}`
    : `${joined}; ${authPair}${suffix}`;
}

export function formatPinterestCookie(rawCookie) {
  // [INVARIANT: GUEST-SCRAPING-ONLY] Never send _auth=1 to avoid zeroing aggregate counters
  return normalizePinterestCookie(rawCookie, {
    authFlag: 0,
    authPosition: 'suffix',
    trailingSemicolon: true
  });
}

/**
 * Concurrency Limiter Semaphore
 */
export class Semaphore {
  constructor(max) {
    this.max = Math.max(1, Math.floor(Number(max) || 1));
    this.count = 0;
    this.queue = [];
  }
  async acquire() {
    if (this.count < this.max) {
      this.count++;
      return;
    }
    await new Promise(resolve => this.queue.push(resolve));
  }
  release() {
    this.count--;
    if (this.queue.length > 0) {
      this.count++;
      const next = this.queue.shift();
      next();
    }
  }
  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

const HAS_OWN = Object.prototype.hasOwnProperty;
const MAX_JSONB_DEPTH = 32;
const MAX_JSONB_NODES = 100_000;

function sanitizeJsonbString(str) {
  return stripPgNulAndLoneSurrogates(str);
}

/**
 * Deep Null-Byte & Serialization Sanitizer
 * - Recursively strips PostgreSQL-incompatible null bytes (\u0000) and lone UTF-16 surrogates from objects, keys, arrays, and strings.
 * - Safely converts BigInt to Number (or string if exceeding MAX_SAFE_INTEGER) preventing JSON.stringify TypeError.
 * - Safely converts Date instances to ISO 8601 strings.
 * - Guards against true circular/cyclic references (ancestor stack) without false-positiving shared DAG references.
 * - Caps recursion depth at MAX_JSONB_DEPTH (32) and total visited nodes/entries at MAX_JSONB_NODES (100,000)
 *   so deeply nested payloads and exponential shared-reference DAGs never overflow the stack or blow up JSON.stringify.
 */
export function sanitizeForJsonb(input, seen = new Set(), depth = 0, state = { count: 0 }) {
  if (state.count >= MAX_JSONB_NODES) {
    return '[MaxNodes]';
  }
  state.count += 1;

  if (input === null || input === undefined) {
    return input;
  }
  if (typeof input === 'string') {
    return sanitizeJsonbString(input);
  }
  if (typeof input === 'bigint') {
    return (input <= BigInt(Number.MAX_SAFE_INTEGER) && input >= BigInt(Number.MIN_SAFE_INTEGER))
      ? Number(input)
      : input.toString();
  }
  if (typeof input === 'number' || typeof input === 'boolean') {
    return input;
  }
  if (input instanceof Date) {
    return isNaN(input.getTime()) ? null : input.toISOString();
  }
  if (typeof input === 'object') {
    if (seen.has(input)) {
      return '[Circular]';
    }
    if (depth >= MAX_JSONB_DEPTH) {
      return '[MaxDepth]';
    }
    seen.add(input);
    try {
      const nextDepth = depth + 1;
      if (Array.isArray(input)) {
        const out = [];
        for (let i = 0; i < input.length; i++) {
          if (state.count >= MAX_JSONB_NODES) {
            out.push('[MaxNodes]');
            break;
          }
          out.push(sanitizeForJsonb(input[i], seen, nextDepth, state));
        }
        return out;
      }

      if (input instanceof Set) {
        const out = [];
        for (const item of input) {
          if (state.count >= MAX_JSONB_NODES) {
            out.push('[MaxNodes]');
            break;
          }
          out.push(sanitizeForJsonb(item, seen, nextDepth, state));
        }
        return out;
      }

      if (input instanceof Map) {
        const cleaned = {};
        for (const [key, value] of input.entries()) {
          const sanitizedKey = typeof key === 'string' ? sanitizeJsonbString(key) : sanitizeJsonbString(String(key));
          if (sanitizedKey === '__proto__' || sanitizedKey === 'constructor' || sanitizedKey === 'prototype') continue;
          if (state.count >= MAX_JSONB_NODES) {
            cleaned[sanitizedKey] = '[MaxNodes]';
            break;
          }
          cleaned[sanitizedKey] = sanitizeForJsonb(value, seen, nextDepth, state);
        }
        return cleaned;
      }

      const cleaned = {};
      for (const key in input) {
        if (!HAS_OWN.call(input, key)) continue;
        const sanitizedKey = sanitizeJsonbString(key);
        if (sanitizedKey === '__proto__' || sanitizedKey === 'constructor' || sanitizedKey === 'prototype') continue;
        if (state.count >= MAX_JSONB_NODES) {
          cleaned[sanitizedKey] = '[MaxNodes]';
          break;
        }
        cleaned[sanitizedKey] = sanitizeForJsonb(input[key], seen, nextDepth, state);
      }
      return cleaned;
    } finally {
      seen.delete(input);
    }
  }
  return input;
}

/**
 * Sanitizes a JS value (stripping null bytes & lone surrogates, handling BigInt/Date/cycles)
 * and binds it as a typed JSONB parameter (`OID 3802`) via `sql.json(clean)` when available,
 * or falls back to `JSON.stringify(clean)` for minimal mocks without `.json()`.
 */
export function jsonbParam(sql, value) {
  if (value === null || value === undefined) return null;
  const clean = sanitizeForJsonb(value);
  if (sql && typeof sql.json === 'function') {
    return sql.json(clean);
  }
  return JSON.stringify(clean);
}

/**
 * Splits an array into chunks of the specified size.
 */
export function chunkArray(items, size = 100) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const step = Math.max(1, Math.floor(Number(size) || 100));
  const chunks = [];
  for (let i = 0; i < items.length; i += step) {
    chunks.push(items.slice(i, i + step));
  }
  return chunks;
}

/**
 * Escapes SQL LIKE / ILIKE wildcard characters (%, _, \) to prevent full table scans
 * and ensure literal string matching when constructing dynamic pattern queries.
 */
export function escapeSqlWildcards(input) {
  if (!input || typeof input !== 'string') return '';
  return input.replace(/[\\%_]/g, '\\$&');
}

/**
 * Safely parses a JSONB array or JSON-encoded array string into an array (empty array fallback).
 */
export function parseJsonArray(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

/**
 * Safely parses a plain JSONB object or JSON-encoded object string, rejecting Arrays and Dates.
 */
export function parseJsonObject(val, { fallback = null, unwrapDoubleEncoded = false } = {}) {
  if (!val) return fallback;
  if (typeof val === 'object') {
    return (!Array.isArray(val) && !(val instanceof Date)) ? val : fallback;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed || trimmed === '""' || trimmed === "''") return fallback;
    try {
      let parsed = JSON.parse(trimmed);
      if (unwrapDoubleEncoded && typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed); } catch (_) {}
      }
      return (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !(parsed instanceof Date))
        ? parsed
        : fallback;
    } catch (_) {
      return fallback;
    }
  }
  return fallback;
}

/**
 * Abortable timer promise checking `signal?.aborted` fail-closed before `duration === 0`.
 */
export function sleepAbortable(ms, signal = null, abortMessage = 'The operation was aborted.') {
  const duration = Math.max(0, Number(ms) || 0);
  if (signal?.aborted) {
    return Promise.reject(signal.reason || new DOMException(abortMessage, 'AbortError'));
  }
  if (duration === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer !== null) clearTimeout(timer);
      reject(signal.reason || new DOMException(abortMessage, 'AbortError'));
    };
    timer = setTimeout(() => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, duration);
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Parses a Date, numeric epoch ms, or date/ISO string into epoch milliseconds (or `NaN`).
 */
export function toTimestampMs(val) {
  if (val === null || val === undefined || val === '') return NaN;
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'number') return Number.isFinite(val) ? val : NaN;
  return Date.parse(String(val));
}

/**
 * Coerces a Date, epoch ms/sec, or valid date string into a PG16-safe 4-digit-year
 * ISO-8601 UTC string within `[1970, 2100]`, or `null` when invalid or out of range.
 */
export function toIsoOrNull(val) {
  return toSafePgIsoTimestamp(val);
}

/**
 * Null-safe finite decimal rounding helper returning `fallback` for non-finite inputs.
 */
export function roundTo(val, decimals = 2, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Number(n.toFixed(decimals));
}

/**
 * Deterministically slices manifest items onto a `(workerIndex, workerTotal)` modulo partition.
 */
export function sliceItemsForShard(items = [], workerIndex = 0, workerTotal = 1) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  return safeTotal === 1 ? items.slice() : items.filter((_, idx) => (idx % safeTotal) === safeIndex);
}


