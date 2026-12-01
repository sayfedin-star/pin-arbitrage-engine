/**
 * Shared Utilities for Cloudflare Workers & Node.js Engine
 */

import { normalizeCleanDomain as canonicalNormalizeCleanDomain } from './domain/pin-intelligence.mjs';

export function normalizeCleanDomain(rawInput, options = {}) {
  return canonicalNormalizeCleanDomain(rawInput, {
    strictFqdn: true,
    excludeInternal: true,
    ...options
  });
}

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
 * Sanitizes any cookie string to guarantee unauthenticated guest state (_auth=0).
 * Strips logged-in user tokens (_auth=1) which cause Pinterest to return zeros.
 *
 * @param {string|null|undefined} rawCookie
 * @returns {string}
 */
export function sanitizeGuestCookie(rawCookie) {
  // [INVARIANT: STRICT-GUEST-SCRAPING]
  // Never allow _auth=1 or any logged-in auth flag. Strip all _auth pairs and enforce _auth=0.
  return normalizePinterestCookie(rawCookie, {
    authFlag: 0,
    authPosition: 'prefix',
    trailingSemicolon: false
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

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sanitizeJsonbString(str) {
  return str
    .replace(/\u0000/g, '')
    .replace(/\\u0000/g, '')
    .replace(LONE_SURROGATE_RE, '');
}

/**
 * Deep Null-Byte & Serialization Sanitizer
 * - Recursively strips PostgreSQL-incompatible null bytes (\u0000) and lone UTF-16 surrogates from objects, keys, arrays, and strings.
 * - Safely converts BigInt to Number (or string if exceeding MAX_SAFE_INTEGER) preventing JSON.stringify TypeError.
 * - Safely converts Date instances to ISO 8601 strings.
 * - Guards against true circular/cyclic references (ancestor stack) without false-positiving shared DAG references.
 */
export function sanitizeForJsonb(input, seen = new WeakSet()) {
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
    seen.add(input);
    try {
      if (Array.isArray(input)) {
        return input.map(item => sanitizeForJsonb(item, seen));
      }

      if (input instanceof Set) {
        return Array.from(input).map(item => sanitizeForJsonb(item, seen));
      }

      if (input instanceof Map) {
        const cleaned = {};
        for (const [key, value] of input.entries()) {
          const sanitizedKey = typeof key === 'string' ? sanitizeJsonbString(key) : sanitizeJsonbString(String(key));
          cleaned[sanitizedKey] = sanitizeForJsonb(value, seen);
        }
        return cleaned;
      }

      const cleaned = {};
      for (const [key, value] of Object.entries(input)) {
        const sanitizedKey = typeof key === 'string' ? sanitizeJsonbString(key) : key;
        cleaned[sanitizedKey] = sanitizeForJsonb(value, seen);
      }
      return cleaned;
    } finally {
      seen.delete(input);
    }
  }
  return input;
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
 * Culinary Color Name Mapper
 */
export function getCulinaryColorName(hex) {
  if (!hex || typeof hex !== 'string') return 'Culinary Accent';
  const cleanHex = hex.replace('#', '').toLowerCase();
  if (cleanHex.length < 6) return 'Culinary Accent';

  const r = parseInt(cleanHex.substring(0, 2), 16);
  const g = parseInt(cleanHex.substring(2, 4), 16);
  const b = parseInt(cleanHex.substring(4, 6), 16);

  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const delta = max - min;
  const l = (max + min) / 2;
  let h = 0;

  if (delta !== 0) {
    if (max === r / 255) h = ((g / 255 - b / 255) / delta) % 6;
    else if (max === g / 255) h = (b / 255 - r / 255) / delta + 2;
    else h = (r / 255 - g / 255) / delta + 4;
    h = Math.round(h * 60);
    if (h < 0) h += 360;
  }

  // Refined Culinary & Dessert/Bakery Boundaries
  if (l >= 0.82) return 'Whipped Vanilla / Glaze Cream';
  if (l <= 0.18) return 'Charred Espresso / Dark Truffle';
  if (h >= 345 || h <= 10) return 'Cranberry Glaze / Red Reduction';
  if (h > 10 && h <= 30 && l < 0.38) return 'Toasted Cinnamon / Dutch Cocoa';
  if (h > 10 && h <= 32 && l >= 0.38 && l < 0.55) return 'Roasted Pumpkin / Warm Amber';
  if (h > 32 && h <= 55 && l >= 0.40) return 'Golden Brioche / Honey Glaze';
  if (h > 10 && h <= 45 && l < 0.45) return 'Caramelized Pecan / Spice Crumble';
  if (h > 55 && h <= 165) return 'Fresh Herb / Sage Infusion';
  if (h > 165 && h <= 260) return 'Nordic Sea Salt / Steel Cookware';
  
  return 'Artisan Blend / Culinary Accent';
}

// [INVARIANT: STRICT-TIME-FORMATTING-SSOT]
/**
 * Format entity age from numeric days
 * >= 365d: display in years only (e.g. '11.2y', '2.1y' - strictly NO parenthetical days, NO 'ago' suffix)
 * < 365d: display in days only (e.g. '145d', '12d')
 * @param {number|string|null} days - Age in days
 * @returns {string} Formatted age (e.g. '11.2y' or '145d')
 */
export function formatEntityAgeFromDays(days) {
  if (days == null || days === '') return '—';
  const numDays = Number(days);
  if (!isFinite(numDays) || numDays < 0) return '—';
  if (Math.round(numDays) >= 365) {
    const years = (numDays / 365).toFixed(1);
    return `${years}y`;
  }
  return `${Math.round(numDays)}d`;
}

/**
 * Human-readable age formatter (delegates to canonical formatEntityAgeFromDays)
 */
export function formatAge(days) {
  return formatEntityAgeFromDays(days);
}

