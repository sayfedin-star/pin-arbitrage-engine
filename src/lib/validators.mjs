/**
 * Pure Leaf Validators & Safe Input Parsers (src/lib/validators.mjs)
 *
 * Layer-0 module (`node:net` + pure L0 `../domain/keyword-slug.mjs` only).
 * Shared across auth-gate, HTTP security utilities, SSR pages, and Fastify bootstrap.
 */

import net from 'node:net';
import { safeDecodeUriParam } from '../domain/keyword-slug.mjs';

const DEFAULT_TRUSTED_PROXY_CIDRS = Object.freeze(['127.0.0.1/32', '::1/128']);
const URI_SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:/i;
const VALID_HOST_HEADER_RE = /^(?:[a-zA-Z0-9._-]+|\[[0-9a-fA-F:]+\])(?::(\d{1,5}))?$/;
const STRICT_POS_INT_RE = /^[1-9]\d{0,14}$/;
const LEADING_ZERO_POS_INT_RE = /^\d+$/;
const VALID_CREATOR_FILTERS = new Set(['all', 'surges', 'watchlisted']);
const VALID_CREATOR_SURFACES = new Set(['all', 'active_serp', 'displaced_vault', 'newborn', 'related', 'tracked']);

/** Checks whether a string contains ASCII control characters (0x00-0x1F or 0x7F). */
function hasControlChars(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Rejects malformed HTTP request targets containing fragments (`#`), control chars,
 * non-origin-form paths, raw backslashes, invalid percent-encoding (`%ZZ`, `%E0%A4%A`),
 * or percent-encoded slash/backslash/NUL (`%2F`, `%5C`, `%00`) in the path segment
 * before `?` (preserving valid `%2F` in query params).
 */
export function hasMalformedRequestTarget(rawUrlValue) {
  const s = String(rawUrlValue || '');
  if (!s || s.includes('#') || hasControlChars(s)) return true;
  const qIdx = s.indexOf('?');
  const pathPart = qIdx === -1 ? s : s.slice(0, qIdx);
  const queryPart = qIdx === -1 ? '' : s.slice(qIdx + 1);
  return (
    !pathPart.startsWith('/') ||
    pathPart.includes('\\') ||
    /%(?:2f|5c|00)/i.test(pathPart) ||
    !safeDecodeUriParam(pathPart).ok ||
    (queryPart.includes('%') && !safeDecodeUriParam(queryPart).ok)
  );
}

/** Validates and sanitizes an HTTP `Host` header value to prevent URL authority/path confusion. */
export function sanitizeRequestHost(rawHost, fallbackPort = 3000) {
  if (rawHost === undefined || rawHost === null) {
    return { valid: true, host: `127.0.0.1:${Number(fallbackPort) || 3000}`, provided: false };
  }
  if (Array.isArray(rawHost) || typeof rawHost !== 'string') {
    return { valid: false, host: null, provided: true };
  }
  const trimmed = rawHost.trim();
  if (!trimmed || trimmed.length > 255 || hasControlChars(trimmed)) {
    return { valid: false, host: null, provided: true };
  }
  const match = VALID_HOST_HEADER_RE.exec(trimmed);
  if (!match) {
    return { valid: false, host: null, provided: true };
  }
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { valid: false, host: null, provided: true };
    }
  }
  return { valid: true, host: trimmed, provided: true };
}

/** Returns true if `rawIp` is an exact loopback address (`127.0.0.1`, `::1`, or `::ffff:127.0.0.1`). */
export function isLoopbackIp(rawIp) {
  if (typeof rawIp !== 'string') return false;
  const normalized = rawIp.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1'
  );
}

/** Validates that a Pin ID is a strictly numeric Snowflake ID (10 to 30 digits). */
export function isValidPinId(pinId) {
  if (!pinId || typeof pinId !== 'string') return false;
  const clean = pinId.trim();
  return /^\d{10,30}$/.test(clean);
}

/** Strict RFC-4122 (v1-v5) UUID regex and helpers. */
export const RFC4122_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidUuid(val) {
  return typeof val === 'string' && RFC4122_UUID_RE.test(val.trim());
}

export function assertValidUuid(val, label = 'uuid') {
  if (typeof val !== 'string') throw new TypeError(`${label} must be a valid RFC-4122 UUID string.`);
  const trimmed = val.trim();
  if (!RFC4122_UUID_RE.test(trimmed)) throw new TypeError(`${label} must be a valid RFC-4122 UUID string.`);
  return trimmed;
}

/** Clamps a numeric pagination limit into [1, max] with a safe fallback. */
export function clampLimit(val, fallback = 50, max = 1000) {
  const n = parseInt(val, 10);
  if (isNaN(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

/**
 * Normalized Path Resolver (normalizes backslashes before & after percent-decoding,
 * resolves traversal %2e%2e / .., removes duplicate/trailing slashes).
 */
export function normalizePath(rawPathname) {
  if (!rawPathname) return '/';
  let decoded = String(rawPathname).replace(/\\/g, '/');
  const dec = safeDecodeUriParam(decoded);
  if (dec.ok) {
    decoded = dec.value;
  } else {
    try {
      decoded = decodeURI(decoded);
    } catch (_) {}
  }

  const parts = decoded.replace(/\\/g, '/').split('/');
  const stack = [];
  for (const p of parts) {
    if (p === '' || p === '.') continue;
    if (p === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(p);
    }
  }
  return '/' + stack.join('/');
}

/**
 * Normalizes a raw HTTP request URL path for Fastify `rewriteUrl` while preserving
 * percent-encoding (`%25`, `%20`, `%3F`, `%23`, `%2F`) and leaving malformed/backslash/NUL
 * paths untouched so the `onRequest` gate rejects them with `400 BAD_REQUEST`.
 */
export function normalizeRawUrlPathForRouter(rawPath) {
  if (!rawPath) return '/';
  const str = String(rawPath);
  if (
    !str.startsWith('/') ||
    str.includes('#') ||
    str.includes('\\') ||
    /%(?:2f|5c|00)/i.test(str) ||
    !safeDecodeUriParam(str).ok ||
    hasControlChars(str)
  ) {
    return str;
  }

  const parts = str.split('/');
  const stack = [];
  for (const seg of parts) {
    if (seg === '') continue;
    const dotCheck = seg.replace(/%2e/gi, '.');
    if (dotCheck === '.') continue;
    if (dotCheck === '..') {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return '/' + stack.join('/');
}

/**
 * Sanitizes a post-login `next` redirect path to a strictly same-origin relative path.
 * Rejects non-strings, empty strings, control characters, missing leading `/`,
 * protocol-relative `//`, backslash `/\`, URI schemes (`http:`, `https:`, `javascript:`, etc.),
 * and `/login` self-loops.
 */
export function sanitizeNextRedirectPath(rawNext, fallback = '/') {
  if (typeof rawNext !== 'string') return fallback;
  if (hasControlChars(rawNext)) return fallback;

  const trimmed = rawNext.trim();
  if (!trimmed) return fallback;
  if (URI_SCHEME_PREFIX_RE.test(trimmed)) return fallback;
  if (!trimmed.startsWith('/')) return fallback;
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\') || trimmed.includes('\\')) {
    return fallback;
  }
  if (trimmed.includes('%') && !safeDecodeUriParam(trimmed).ok) {
    return fallback;
  }

  try {
    const parsed = new URL(trimmed, 'http://pae.local');
    if (parsed.origin !== 'http://pae.local') return fallback;
    const normPath = normalizePath(parsed.pathname).toLowerCase();
    if (normPath === '/login' || normPath.startsWith('/login/')) {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch (_) {
    return fallback;
  }
}

function parseSingleTrustedCidr(rawEntry) {
  const clean = String(rawEntry || '').trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  if (lower === 'true' || lower === 'false' || lower === '*' || lower === 'all' || lower === 'any') {
    return null;
  }

  const slashIdx = clean.indexOf('/');
  if (slashIdx === -1) {
    const family = net.isIP(clean);
    if (family === 4) return `${clean}/32`;
    if (family === 6) return `${clean}/128`;
    return null;
  }

  const parts = clean.split('/');
  if (parts.length !== 2) return null;
  const [ipPart, prefixPart] = parts;
  const family = net.isIP(ipPart);
  if (family !== 4 && family !== 6) return null;
  if (!/^\d{1,3}$/.test(prefixPart)) return null;

  const prefix = Number(prefixPart);
  const maxPrefix = family === 4 ? 32 : 128;
  // Reject /0 (0.0.0.0/0 or ::/0) as equivalent to unrestricted trust
  if (!Number.isInteger(prefix) || prefix < 1 || prefix > maxPrefix) {
    return null;
  }
  return `${ipPart}/${prefix}`;
}

/**
 * Parses `TRUSTED_PROXY_CIDRS` into a strict list of validated IP/CIDR strings for Fastify `trustProxy`.
 * Defaults strictly to loopback (`['127.0.0.1/32', '::1/128']`) and NEVER returns unrestricted `true`.
 */
export function parseTrustedProxyOption(rawCidrs) {
  if (rawCidrs === undefined || rawCidrs === null || rawCidrs === '') {
    return [...DEFAULT_TRUSTED_PROXY_CIDRS];
  }
  if (typeof rawCidrs !== 'string' && !Array.isArray(rawCidrs)) {
    return [...DEFAULT_TRUSTED_PROXY_CIDRS];
  }

  const tokens = Array.isArray(rawCidrs)
    ? rawCidrs.flatMap((v) => String(v || '').split(','))
    : rawCidrs.split(',');

  const validated = [];
  const seen = new Set();
  for (const token of tokens) {
    const parsed = parseSingleTrustedCidr(token);
    if (parsed && !seen.has(parsed)) {
      seen.add(parsed);
      validated.push(parsed);
    }
  }

  return validated.length > 0 ? validated : [...DEFAULT_TRUSTED_PROXY_CIDRS];
}

/**
 * Strictly parses a finite number from a JS number or non-empty trimmed string
 * (rejecting booleans, BigInts, objects, arrays, and whitespace-only strings).
 */
export function parseStrictFiniteNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Coerces a numeric DB/JSON value (`number | bigint | non-empty trimmed string`)
 * to a finite number or `null`, strictly rejecting booleans, objects, arrays, and whitespace.
 */
export function toNullableNumber(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'bigint') {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Coerces a numeric value to a truncated integer (`Math.trunc`) or `null`. */
export function toNullableInt(val) {
  const n = toNullableNumber(val);
  return n === null ? null : Math.trunc(n);
}

/** Coerces a numeric value to a non-negative finite number (`Math.max(0, n)`) or `null`. */
export function toNullableNonNegNum(val) {
  const n = toNullableNumber(val);
  return n === null ? null : Math.max(0, n);
}

/**
 * Strictly parses a positive safe integer (`1..9007199254740991`), rejecting `0`,
 * negatives, floats, booleans, empty strings, and non-numeric strings.
 */
export function parseStrictPositiveInt(raw, { allowLeadingZeros = false } = {}) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const re = allowLeadingZeros ? LEADING_ZERO_POS_INT_RE : STRICT_POS_INT_RE;
    if (!re.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

/** Clamps a SERP Top-N quota into `[5, 50]` with configurable fallback or null passthrough. */
export function clampSerpTopN(value, fallback = 25, { allowNull = false } = {}) {
  if (value === null || value === undefined || value === '') {
    return allowNull ? null : fallback;
  }
  const parsed = toNullableNumber(value);
  if (parsed === null || parsed <= 0) {
    return allowNull ? null : fallback;
  }
  return Math.max(5, Math.min(50, Math.round(parsed)));
}

/** Clamps an integer parsed via `parseInt(..., 10)` into `[min, max]` with fallback. */
export function clampInt(val, fallback, min = null, max = null) {
  const parsed = parseInt(String(val ?? '').trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  let out = parsed;
  if (min !== null && out < min) out = min;
  if (max !== null && out > max) out = max;
  return out;
}

/** Coerces a value to a positive safe integer or `null`. */
export function toPositiveIntOrNull(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Coerces a positive SERP rank (`>= 1`) to a rounded positive integer (optionally capped at `max`), or `null`. */
export function parsePositiveRank(val, { max = null } = {}) {
  const n = toNullableNumber(val);
  if (n === null || n <= 0) return null;
  const rounded = Math.round(n);
  if (rounded <= 0) return null;
  if (max !== null) return Math.min(rounded, max);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

export function normalizeCreatorFilter(rawFilter) {
  const f = String(rawFilter || 'all').trim().toLowerCase();
  return VALID_CREATOR_FILTERS.has(f) ? f : 'all';
}

export function normalizeCreatorSurfaceFilter(rawSurface) {
  const s = String(rawSurface || 'all').trim().toLowerCase();
  return VALID_CREATOR_SURFACES.has(s) ? s : 'all';
}

export function normalizeCreatorRoleFilter(rawRole) {
  const r = String(rawRole || 'all').trim().toLowerCase();
  return (r === 'origin' || r === 'saved_by') ? r : 'all';
}

/** Deduplicates and numerically sorts valid positive safe integers from an array. */
export function normalizePositiveIntList(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  return Array.from(new Set(ids.map((id) => parseStrictPositiveInt(id)).filter((n) => n !== null))).sort((a, b) => a - b);
}

/** Deduplicates valid positive safe integers from an array while preserving original order. */
export function dedupePositiveIdListPreserveOrder(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const out = [], seen = new Set();
  for (const id of ids) { const n = parseStrictPositiveInt(id); if (n !== null && !seen.has(n)) { seen.add(n); out.push(n); } }
  return out;
}

/** Returns true when `signal` is aborted or `err` represents an AbortError (`AbortError` / `ABORT_ERR`). */
export function isAbortError(err, signal = null) {
  return Boolean(signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
}
