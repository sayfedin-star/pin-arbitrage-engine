/**
 * Pure Layer-0 Canonical Keyword Slug, URL Builder & Safe URI Percent-Decoder
 * (`src/domain/keyword-slug.mjs`)
 *
 * Layer-0 leaf importing ONLY `./normalizers.mjs` (`< 160 LOC`, 0 cycles).
 * Shared across validators, Fastify routing/error guards, SSR pages, and autocomplete.
 */

import { decodeHtmlEntities, toSafePrimitiveString } from './normalizers.mjs';

const MAX_KEYWORD_SLUG_LEN = 255;
const COMBINING_MARKS_RE = /[\u0300-\u036f]+/g;
const NON_ALNUM_RUN_RE = /[^a-z0-9]+/g;
const PG_CANONICAL_NON_ALNUM_RE = /[^a-zA-Z0-9]+/g;
const PG_ASCII_TRIM_RE = /^ +| +$/g;
const EDGE_HYPHENS_RE = /^-+|-+$/g;

// Canonical reserved route segments protecting studio/API/action subpaths from route swallowing.
export const RESERVED_KEYWORD_ROUTE_SEGMENTS = new Set([
  'discovery', 'discovery-hub', 'folders', 'folder', 'campaign-folders', 'export', 'sync',
  'batch', 'api', 'add', 'manage', 'import', 'domains', 'domain', 'keywords', 'keyword',
  'accounts', 'creators', 'creator', 'pinarchive', 'fleet', 'pin', 'pins', 'board', 'boards',
  'feed', 'search', 'topics', 'all-pins', 'winning-pins', 'links', 'overview',
  'dashboard', 'related-pins', 'related_pins', 'seeds', 'intersections', 'archive', 'explorer',
  'settings', 'admin', 'health', 'favicon.ico', 'robots.txt', 'assets', 'static', 'vendor',
  'pulse', '24h', 'newborn', 'radar', 'discover', 'campaigns', 'watchlist', 'login', 'logout',
  'new', 'edit', 'create', 'update', 'delete', 'taxonomy', 'intake', 'trends', 'typeahead',
  'visual-search', 'expansions', 'related-interests', 'compare', 'serp'
]);

/**
 * Safely decodes a percent-encoded URI component without ever throwing `URIError`.
 * Returns `{ ok: boolean, value: string }`.
 */
export function safeDecodeUriParam(raw) {
  if (raw === null || raw === undefined) {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean' && typeof raw !== 'bigint') {
    return { ok: false, value: '' };
  }
  const str = String(raw);
  if (!str || !str.includes('%')) {
    return { ok: true, value: str };
  }
  try {
    return { ok: true, value: decodeURIComponent(str) };
  } catch (_) {
    return { ok: false, value: str };
  }
}

/**
 * Returns `true` when `segment` collides with a reserved route word (`api`, `assets`,
 * `new`, `edit`, `export`, `taxonomy`, `search`, `import`, etc.).
 */
export function isReservedKeywordRouteSegment(segment) {
  const dec = safeDecodeUriParam(segment);
  const norm = (dec.ok ? dec.value : toSafePrimitiveString(segment)).trim().toLowerCase();
  if (!norm) return true;
  return RESERVED_KEYWORD_ROUTE_SEGMENTS.has(norm);
}

/**
 * Normalizes a raw keyword phrase or slug into its canonical lowercase hyphenated URL slug
 * in parity with PostgreSQL `pae_sync_canonical_keyword()`.
 */
export function toCanonicalKeywordSlug(raw) {
  let candidate = '';
  if (raw && typeof raw === 'object') {
    candidate = toSafePrimitiveString(raw.canonical_keyword ?? raw.slug ?? raw.keyword ?? '');
  } else {
    candidate = toSafePrimitiveString(raw);
  }
  if (!candidate) return '';
  const dec = safeDecodeUriParam(candidate);
  const decoded = decodeHtmlEntities(dec.ok ? dec.value : candidate).trim();
  if (!decoded) return '';
  return decoded
    .normalize('NFKD')
    .replace(COMBINING_MARKS_RE, '')
    .toLowerCase()
    .replace(NON_ALNUM_RUN_RE, '-')
    .replace(EDGE_HYPHENS_RE, '')
    .slice(0, MAX_KEYWORD_SLUG_LEN)
    .replace(EDGE_HYPHENS_RE, '');
}

/**
 * Computes the exact `LEFT(base_slug, 255)` value used by PostgreSQL trigger
 * `pae_sync_canonical_keyword()` (`001_clean_schema.sql`) to acquire
 * `pg_advisory_xact_lock(hashtext('kw_canon:' || LEFT(base_slug, 255)))`.
 * Matches PG16 1:1 (ASCII space trim, `[^a-zA-Z0-9]+ -> '-'`, edge-hyphen strip,
 * lowercase, `'kw'` empty fallback, `LEFT(..., 255)` without post-slice hyphen re-trim).
 */
export function toCanonicalKeywordLockSlug(rawKeyword) {
  const raw = toSafePrimitiveString(rawKeyword).replace(PG_ASCII_TRIM_RE, '');
  const baseSlug = raw
    .replace(PG_CANONICAL_NON_ALNUM_RE, '-')
    .replace(EDGE_HYPHENS_RE, '')
    .toLowerCase();
  return (baseSlug || 'kw').slice(0, MAX_KEYWORD_SLUG_LEN);
}

function serializeQueryParams(queryParams) {
  if (!queryParams) return '';
  const params = new URLSearchParams();
  if (queryParams instanceof URLSearchParams || (typeof queryParams.entries === 'function' && typeof queryParams.get === 'function')) {
    for (const [k, v] of queryParams.entries()) {
      const key = toSafePrimitiveString(k).trim();
      const val = toSafePrimitiveString(v).trim();
      if (key && val) params.append(key, val);
    }
  } else if (typeof queryParams === 'object') {
    for (const [k, v] of Object.entries(queryParams)) {
      if (v === undefined || v === null) continue;
      const key = toSafePrimitiveString(k).trim();
      if (!key) continue;
      if (Array.isArray(v)) {
        for (const item of v) {
          const itemStr = toSafePrimitiveString(item).trim();
          if (itemStr) params.append(key, itemStr);
        }
      } else {
        const val = toSafePrimitiveString(v).trim();
        if (val) params.set(key, val);
      }
    }
  }
  return params.toString();
}

/**
 * Builds the canonical `/keywords/<slug>` relative URL, preserving optional `queryParams`.
 * Falls back safely to `/keywords?q=<term>` when the normalized slug collides with a
 * reserved route segment, or `/keywords` when empty.
 */
export function buildCanonicalKeywordUrl(slugOrTerm, queryParams = null) {
  const slug = toCanonicalKeywordSlug(slugOrTerm);
  const qs = serializeQueryParams(queryParams);
  if (!slug) {
    return qs ? `/keywords?${qs}` : '/keywords';
  }
  if (isReservedKeywordRouteSegment(slug)) {
    const fallbackParams = new URLSearchParams(qs);
    fallbackParams.set('q', slug);
    return `/keywords?${fallbackParams.toString()}`;
  }
  const basePath = `/keywords/${encodeURIComponent(slug)}`;
  return qs ? `${basePath}?${qs}` : basePath;
}
