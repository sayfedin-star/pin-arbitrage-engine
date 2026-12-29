/**
 * Domain Pure Normalizers & Qualification Predicates (`src/domain/normalizers.mjs`)
 *
 * Layer-0 pure leaf (zero internal imports) housing cross-domain normalizers:
 * - Single-pass HTML entity decoder (`decodeHtmlEntities`, `decodeDoubleEncodedAmpEntities`)
 * - 64-bit Pinterest Story Pin timestamp decoder (`STORY_PIN_EPOCH_MS`, `decodeStoryPinCreatedAt`)
 * - Strict UTC timestamp normalizer (`normalizeUtcTimestampIso`)
 * - Canonical Pinterest creation method normalizer (`normalizeCanonicalCreationMethod`)
 * - Pinterest username & reserved path normalization (`normalizePinterestUsername`, `RESERVED_PINTEREST_PATHS`)
 * - Dead zero/one creator predicate (`isDeadZeroOrOneCreator`)
 * - 3-tier Pin Qualification Rules SSOT (`qualifyPin`, `isPinQualified` via `./pin-qualification-rules.mjs`)
 */

import { DEFAULT_QUALIFICATION_RULES, resolveQualificationRules } from './pin-qualification-rules.mjs';
import { isValidUtcCalendar, parseTzOffsetMinutes } from './pg-payload-guards.mjs';

const ISO_COUNTRY_CODE_RE = /^[A-Z]{2}$/;

/**
 * Returns true strictly for plain object records (`{}` or `Object.create(null)`),
 * excluding `null`, arrays, and built-in/class instances (`Date`, `Map`, `Set`, etc.).
 */
export function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Normalizes a 2-letter ISO-3166 alpha-2 country code (uppercase), falling back to a
 * validated `fallback` (default `'US'`).
 */
export function normalizeCountryCode(raw, fallback = 'US') {
  const cc = toSafePrimitiveString(raw).trim().toUpperCase();
  if (ISO_COUNTRY_CODE_RE.test(cc)) return cc;
  const fb = toSafePrimitiveString(fallback).trim().toUpperCase();
  return ISO_COUNTRY_CODE_RE.test(fb) ? fb : 'US';
}

const HTML_NAMED_ENTITIES = Object.freeze(Object.assign(Object.create(null), {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201D',
  ldquo: '\u201C',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122'
}));

/**
 * Safe primitive-to-string coercion that never throws TypeError on hostile objects
 * (`{ toString: 1, valueOf: 1 }`, throwing `Symbol.toPrimitive`) and never emits `"[object Object]"`.
 */
export function toSafePrimitiveString(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return '';
}

const DOUBLE_AMP_ENTITY_RE = /&(?:amp;){2,}(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/gi;

/**
 * Single-pass, safe HTML entity decoder (never double-decodes `&amp;lt;`).
 * Supports decimal/hex numeric entities with strict Unicode scalar bounds and common named entities.
 * When `options.collapseDoubleAmp === true`, collapses repeated ampersand-only encodings
 * (`&amp;amp;`, `&amp;amp;amp;`) to `&amp;` before single-pass decode while strictly refusing to
 * unwrap dangerous entity lookaheads (`lt;`, `gt;`, `quot;`, `apos;`, numeric entities).
 */
export function decodeHtmlEntities(value, options) {
  const str = toSafePrimitiveString(value);
  if (!str || !str.includes('&')) return str;
  const collapseDoubleAmp = Boolean(options && typeof options === 'object' && options.collapseDoubleAmp === true);
  const source = collapseDoubleAmp ? str.replace(DOUBLE_AMP_ENTITY_RE, '&amp;') : str;
  return source.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, (match, dec, hex, named) => {
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10);
      if (Number.isInteger(cp) && cp > 0 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF)) {
        return String.fromCodePoint(cp);
      }
      return match;
    }
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      if (Number.isInteger(cp) && cp > 0 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF)) {
        return String.fromCodePoint(cp);
      }
      return match;
    }
    if (named !== undefined) {
      const mapped = HTML_NAMED_ENTITIES[named.toLowerCase()];
      if (mapped !== undefined) return mapped;
    }
    return match;
  });
}

/**
 * Convenience helper for URL/query-string and Pidgets/RSS entity decoding where double/triple-encoded
 * ampersand separators (`&amp;amp;`, `&amp;amp;amp;`) must collapse cleanly to `&` while remaining
 * strictly immune to `&amp;lt;` / `&amp;gt;` / `&amp;quot;` / `&amp;#...;` multi-decode XSS.
 */
export function decodeDoubleEncodedAmpEntities(value) {
  return decodeHtmlEntities(value, { collapseDoubleAmp: true });
}

/**
 * Pinterest 64-bit Story Pin ID epoch (`2023-01-23T00:00:00.000Z`, milliseconds).
 */
const STORY_PIN_EPOCH_MS = 1674432000000n;
const STORY_PIN_MAX_EPOCH_MS = BigInt(Date.UTC(2100, 0, 1));
const STORY_PIN_ID_RE = /^\d{10,30}$/;

/**
 * Decodes the UTC ISO-8601 creation timestamp embedded in a 64-bit Pinterest Story Pin ID:
 * `ms = (BigInt(storyId) >> 25n) + STORY_PIN_EPOCH_MS`.
 * Returns `null` on invalid, malformed, out-of-range, or hostile inputs.
 */
export function decodeStoryPinCreatedAt(rawStoryId) {
  if (typeof rawStoryId === 'boolean') return null;
  const trimmed = toSafePrimitiveString(rawStoryId).trim();
  if (!STORY_PIN_ID_RE.test(trimmed)) return null;
  try {
    const msBig = (BigInt(trimmed) >> 25n) + STORY_PIN_EPOCH_MS;
    if (msBig < STORY_PIN_EPOCH_MS || msBig > STORY_PIN_MAX_EPOCH_MS) return null;
    const ms = Number(msBig);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  } catch (_) {
    return null;
  }
}

const MIN_UTC_TIMESTAMP_MS = Date.UTC(2008, 0, 1);
const DEFAULT_MAX_FUTURE_MS = 86_400_000;
const PURE_NUMERIC_TS_RE = /^[+-]?\d+(?:\.\d+)?$/;
const UNIX_EPOCH_10_RE = /^\d{10}$/;
const UNIX_EPOCH_13_RE = /^\d{13}$/;
const ISO_8601_TS_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|z|[+-]\d{2}:?\d{2}|[+-]\d{2})?)?$/;
const RFC_2822_TS_RE = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+)?(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?(?:\s+(GMT|UTC|UT|EST|EDT|CST|CDT|MST|MDT|PST|PDT|[+-]\d{4}))?$/i;
const RFC_MONTH_MAP = Object.freeze(Object.assign(Object.create(null), {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
}));

/**
 * Strictly normalizes ISO-8601, RFC-2822, `Date`, and 10-digit (sec) / 13-digit (ms) Unix epochs
 * into a canonical UTC ISO-8601 string, rejecting malformed, `< 2008-01-01`, or future (`> nowMs + maxFutureMs`) values.
 */
export function normalizeUtcTimestampIso(raw, { nowMs = Date.now(), maxFutureMs = DEFAULT_MAX_FUTURE_MS } = {}) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;

  let ms = NaN;
  if (raw instanceof Date) {
    ms = raw.getTime();
  } else if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    if (raw >= 1e9 && raw < 1e10) ms = Math.trunc(raw * 1000);
    else if (raw >= 1e12 && raw < 1e13) ms = Math.trunc(raw);
    else return null;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (PURE_NUMERIC_TS_RE.test(trimmed)) {
      if (UNIX_EPOCH_10_RE.test(trimmed)) ms = Number(trimmed) * 1000;
      else if (UNIX_EPOCH_13_RE.test(trimmed)) ms = Number(trimmed);
      else return null;
    } else {
      const iso = ISO_8601_TS_RE.exec(trimmed);
      if (iso) {
        const [y, mo, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
        const [h, mi, s] = [iso[4] ? Number(iso[4]) : 0, iso[5] ? Number(iso[5]) : 0, iso[6] ? Number(iso[6]) : 0];
        const frac = iso[7] ? Number(iso[7].slice(0, 3).padEnd(3, '0')) : 0;
        const off = parseTzOffsetMinutes(iso[8]);
        if (off === null || !isValidUtcCalendar(y, mo, d, h, mi, s)) return null;
        ms = Date.UTC(y, mo - 1, d, h, mi, s, frac) - off * 60_000;
      } else {
        const rfc = RFC_2822_TS_RE.exec(trimmed);
        if (!rfc) return null;
        const [d, moIdx, y] = [Number(rfc[1]), RFC_MONTH_MAP[rfc[2].toLowerCase()], Number(rfc[3])];
        const [h, mi, s] = [Number(rfc[4]), Number(rfc[5]), rfc[6] ? Number(rfc[6]) : 0];
        const off = parseTzOffsetMinutes(rfc[7]);
        if (off === null || !isValidUtcCalendar(y, moIdx + 1, d, h, mi, s)) return null;
        ms = Date.UTC(y, moIdx, d, h, mi, s, 0) - off * 60_000;
      }
    }
  } else {
    return null;
  }

  const effNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const effMaxFuture = Number.isFinite(maxFutureMs) && maxFutureMs >= 0 ? maxFutureMs : DEFAULT_MAX_FUTURE_MS;
  if (!Number.isFinite(ms) || ms < MIN_UTC_TIMESTAMP_MS || ms > effNow + effMaxFuture) return null;
  return new Date(ms).toISOString();
}

/**
 * Normalizes Pinterest creation methods to canonical slugs, decoupling
 * hydration state (`is_hydrated`) from creation provenance.
 */
export function normalizeCanonicalCreationMethod(raw, { isHydrated = false } = {}) {
  const trimmed = toSafePrimitiveString(raw).trim();
  const lower = trimmed.toLowerCase();
  if (!lower || lower === 'unhydrated_stub') {
    return isHydrated ? 'pinterest_platform' : null;
  }
  if (lower === 'pinterest_platform') {
    return 'pinterest_platform';
  }
  return trimmed;
}

export const RESERVED_PINTEREST_PATHS = new Set([
  'pin', 'pins', 'search', 'ideas', 'today', 'settings', 'about',
  'business', 'blog', 'help', 'password', 'login', 'signup',
  'explore', 'categories', 'news', 'shop', 'topics', 'notifications',
  'messages', 'edit', 'following', 'followers', 'analytics',
  'board-idea', 'board-ideas', 'domains', 'folders', 'folder',
  'campaign-folders', 'discovery', 'board', 'boards', 'feed',
  'newborn'
]);

export const INVALID_CREATOR_HANDLE_PREFIXES = Object.freeze(['preview_', '__system_']);

// Exact 1:1 parity with migration 004 chk_cp_valid_creator_handle / chk_ww_valid_creator_handle.
const SQL_BLOCKED_CREATOR_HANDLES = Object.freeze([
  'pin', 'pins', 'ideas', 'idea', 'search', 'today', 'explore', 'business', 'settings',
  'login', 'signup', 'logout', 'about', 'help', 'topics', 'categories', 'blog', 'shop',
  'shopping', 'watch', 'videos', 'create', 'convert', 'source', 'redirect', 'offsite',
  'ads', 'creators', 'newsroom', 'policy', 'legal', 'insights', 'trends', 'developers',
  'press', 'careers', 'invite', 'oauth', 'resource', 'v3', 'api', 'static', 'assets',
  'images', 'cdn', 'www', 'preview', 'user', 'users', 'pinner', 'pinners', 'account',
  'accounts', 'profile', 'profiles', 'discover', 'home', 'saved', 'created',
  'pinterest', 'anonymous', 'community_curator', 'uploaded', 'unknown', 'null', 'undefined'
]);

export const RESERVED_PINTEREST_HANDLES = new Set([
  ...SQL_BLOCKED_CREATOR_HANDLES,
  ...RESERVED_PINTEREST_PATHS
]);

const CREATOR_HANDLE_RE = /^[a-z0-9][a-z0-9._-]{1,49}$/;

/**
 * Strict creator handle validator matching migration 004 CHECK constraints and reserved paths.
 */
export function isValidCreatorHandle(raw) {
  const trimmed = toSafePrimitiveString(raw).trim();
  if (!trimmed) return false;
  const stripped = trimmed.replace(/^@+/, '');
  if (!stripped || /[\s/?#@]/.test(stripped)) return false;
  const lower = stripped.toLowerCase();
  for (const prefix of INVALID_CREATOR_HANDLE_PREFIXES) {
    if (lower.startsWith(prefix)) return false;
  }
  return CREATOR_HANDLE_RE.test(lower) && !RESERVED_PINTEREST_HANDLES.has(lower);
}

/**
 * Normalize Pinterest handle or full URL to clean lowercase username.
 */
export function normalizePinterestUsername(input) {
  let str = toSafePrimitiveString(input).trim();
  if (!str) return '';
  try {
    if (str.startsWith('http://') || str.startsWith('https://')) {
      const url = new URL(str);
      if (/(?:^|\.)pinterest\.[a-z.]+$/i.test(url.hostname)) {
        const parts = url.pathname.split('/').filter(Boolean);
        if (parts.length > 0) {
          const candidate = parts[0].replace(/^@+/, '').trim().toLowerCase();
          return isValidCreatorHandle(candidate) ? candidate : '';
        }
      }
      return '';
    }
  } catch (_) {}

  str = str.replace(/^(?:https?:\/\/)?(?:[a-z0-9_-]+\.)?pinterest\.[a-z.]+\/+/i, '');
  const candidate = str.split('?')[0].split('#')[0].split('/')[0].replace(/^@+/, '').trim().toLowerCase();
  return isValidCreatorHandle(candidate) ? candidate : '';
}

/**
 * Normalizes a raw creator reach/views telemetry value into a finite non-negative number,
 * clamping negative, non-finite (`NaN`/`Infinity`), nullish, and boolean inputs to `0`.
 */
export function toNonNegativeTelemetryMetric(value) {
  if (typeof value === 'boolean') return 0;
  const num = Number(value ?? 0);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

/**
 * Pure canonical predicate identifying permanently dead creator accounts
 * whose Pinterest telemetry resolves to (Total Audience = 0, Impressions = 0)
 * OR (Total Audience = 1, Impressions = 1).
 *
 * Zero exemptions (`account_type` / `own` / `my_account` / `system` are retired).
 * Strictly preserves:
 *  - Explicitly unsynced profiles (`is_synced === false`)
 *  - Asymmetric profiles with real impressions or audience (e.g. 1/424208, 1/47, 1/0)
 */
export function isDeadZeroOrOneCreator({
  monthly_reach = 0,
  profile_views = 0,
  is_synced = true
} = {}) {
  if (is_synced === false) return false;

  const reach = toNonNegativeTelemetryMetric(monthly_reach);
  const views = toNonNegativeTelemetryMetric(profile_views);

  return (reach === 0 && views === 0) || (reach === 1 && views === 1);
}

/**
 * Pure qualification filter function implementing the 3-Tier OR criteria.
 */
export function qualifyPin(pin, rules = DEFAULT_QUALIFICATION_RULES) {
  if (!rules || rules.master_ingest_enabled === false) {
    return { qualified: false, matchedTier: null };
  }

  const resolved = resolveQualificationRules(rules, {
    deriveTiersFromSaves: true,
    defaultArticlesOnly: false
  });

  if ((resolved.articles_only === true || resolved.exclude_product_pins === true) && Boolean(pin.is_product)) {
    return { qualified: false, matchedTier: null };
  }

  const saves = Number(pin.saves ?? pin.save_count ?? 0);
  const repins = Number(pin.repins ?? pin.repin_count ?? 0);
  let ageDays = (pin.age_days !== undefined && pin.age_days !== null) ? Number(pin.age_days) : NaN;
  if (isNaN(ageDays)) {
    const rawDate = pin.created_at_pinterest || pin.created_at;
    if (rawDate) {
      const ms = Date.now() - new Date(rawDate).getTime();
      if (Number.isFinite(ms) && ms >= 0) {
        ageDays = Math.max(0.1, ms / (1000 * 60 * 60 * 24));
      }
    }
  }

  const minSaves = resolved.tier1_min_saves;
  if (saves >= minSaves) {
    return { qualified: true, matchedTier: 'tier1' };
  }

  const minVelocity = resolved.tier2_min_velocity;
  const maxVelocityAge = resolved.tier2_max_age_days;
  const minRepins = resolved.tier2_min_repins;
  const explicitVel = pin.velocity != null && pin.velocity !== '' && Number.isFinite(Number(pin.velocity))
    ? Number(pin.velocity)
    : (pin.daily_save_velocity != null && pin.daily_save_velocity !== '' && Number.isFinite(Number(pin.daily_save_velocity))
      ? Number(pin.daily_save_velocity)
      : null);
  const pinVelocity = explicitVel !== null
    ? explicitVel
    : (!isNaN(ageDays) && ageDays > 0 ? (saves / ageDays) : 0);
  const allowVelocityFallback = Boolean(minSaves <= 100 && minVelocity <= 3.5);
  const matchesVelocity = pinVelocity >= minVelocity || (allowVelocityFallback && saves >= 50 && pinVelocity >= 2.0);
  if (
    repins >= minRepins ||
    (!isNaN(ageDays) && ageDays > 0 && ageDays <= maxVelocityAge && matchesVelocity)
  ) {
    return { qualified: true, matchedTier: 'tier2' };
  }

  const maxFreshDays = resolved.tier3_max_age_days;
  const freshMinSaves = resolved.tier3_min_saves;
  if (!isNaN(ageDays) && ageDays !== null && ageDays >= 0 && ageDays <= maxFreshDays && saves >= freshMinSaves) {
    return { qualified: true, matchedTier: 'tier3' };
  }

  return { qualified: false, matchedTier: null };
}

export {
  LINKLESS_DOMAIN_SENTINEL,
  isOrganicLinklessDomain,
  deriveIsLinkless,
  extractImageSignature
} from './normalizers-linkless.mjs';

export function isPinQualified(pin, rules) {
  const res = qualifyPin(pin, rules);
  return typeof res === 'boolean' ? res : Boolean(res?.qualified);
}
