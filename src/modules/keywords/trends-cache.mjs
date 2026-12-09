/**
 * src/modules/keywords/trends-cache.mjs
 *
 * Layer-3 Persistent PostgreSQL Cache backed by `public.trends_cache`
 * (`PK (cache_kind, country, filter_key)` with `expires_at` TTL).
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { normalizeCountryCode as normalizeCountry } from './expansion-mappers.mjs';

export const INTEREST_TAXONOMY_CACHE_KIND = 'interest_taxonomy';
const DAY_MS = 86_400_000;

/**
 * Returns true for PostgreSQL data-exception (22xxx), integrity-constraint (23xxx),
 * or syntax/schema (42xxx) errors that must never be swallowed by cache/telemetry helpers.
 */
export const isPgProgrammingError = isFatalPgSqlError;

function normalizeKind(cacheKind) {
  return String(cacheKind || 'top_trends').trim().toLowerCase().slice(0, 32) || 'top_trends';
}

function normalizeFilterKey(filterKey) {
  return String(filterKey || '').trim().slice(0, 255);
}

/**
 * Reads a non-expired payload from `public.trends_cache`.
 */
export async function getTrendsCacheEntry(sql, { cacheKind, country = 'US', filterKey = '' } = {}) {
  if (typeof sql !== 'function') {
    return { hit: false, payload: null, updated_at: null, expires_at: null };
  }
  const kind = normalizeKind(cacheKind);
  const cc = normalizeCountry(country);
  const fk = normalizeFilterKey(filterKey);

  try {
    const rows = await sql`
      SELECT payload, updated_at, expires_at
      FROM trends_cache
      WHERE cache_kind = ${kind}
        AND country = ${cc}
        AND filter_key = ${fk}
        AND expires_at > NOW()
      LIMIT 1;
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || !row.payload || typeof row.payload !== 'object') {
      return { hit: false, payload: null, updated_at: null, expires_at: null };
    }
    return {
      hit: true,
      payload: row.payload,
      updated_at: row.updated_at || null,
      expires_at: row.expires_at || null
    };
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[trends-cache] read failed (${kind}/${cc}):`, redactSecrets(err?.message || String(err)));
    return { hit: false, payload: null, updated_at: null, expires_at: null };
  }
}

/**
 * Writes/updates a payload in `public.trends_cache` with a bounded TTL (`60s..7d`, default `6h`).
 */
export async function setTrendsCacheEntry(sql, {
  cacheKind,
  country = 'US',
  filterKey = '',
  payload = {},
  ttlSeconds = 21600
} = {}) {
  if (typeof sql !== 'function') return false;
  const kind = normalizeKind(cacheKind);
  const cc = normalizeCountry(country);
  const fk = normalizeFilterKey(filterKey);
  const safeTtl = Math.max(60, Math.min(7 * 86400, Math.trunc(Number(ttlSeconds) || 21600)));
  const safePayload = (payload && typeof payload === 'object' && !Array.isArray(payload))
    ? payload
    : { data: payload ?? null };

  try {
    await sql`
      INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES (
        ${kind},
        ${cc},
        ${fk},
        ${jsonbParam(sql, safePayload)},
        NOW() + make_interval(secs => ${safeTtl}::double precision),
        NOW()
      )
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = EXCLUDED.payload,
        expires_at = EXCLUDED.expires_at,
        updated_at = NOW();
    `;
    return true;
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[trends-cache] write failed (${kind}/${cc}):`, redactSecrets(err?.message || String(err)));
    return false;
  }
}

/**
 * Deletes expired rows from `public.trends_cache` (called during nightly fleet consolidate).
 * Explicitly exempts permanent `'interest_taxonomy'` dictionary rows forever.
 */
export async function purgeExpiredTrendsCache(sql) {
  if (typeof sql !== 'function') return 0;
  const deleted = await sql`
    DELETE FROM trends_cache
    WHERE expires_at <= NOW()
      AND cache_kind <> 'interest_taxonomy'
    RETURNING cache_kind;
  `;
  return Array.isArray(deleted) ? deleted.length : 0;
}

/**
 * Evaluates `'interest_taxonomy'` freshness objectively via `updated_at`
 * WITHOUT short-TTL `expires_at > NOW()` filtering.
 * `refreshDays === 0` (Manual) is permanently fresh unless forced.
 */
export function isInterestTaxonomyFresh(updatedAt, refreshDays = 7, { nowMs = Date.now() } = {}) {
  if (updatedAt === null || updatedAt === undefined || updatedAt === '') return false;
  const updatedMs = updatedAt instanceof Date ? updatedAt.getTime() : new Date(updatedAt).getTime();
  if (!Number.isFinite(updatedMs)) return false;

  const parsedDays = (refreshDays !== null && refreshDays !== undefined && refreshDays !== '' && typeof refreshDays !== 'boolean')
    ? Number(refreshDays)
    : 7;
  if (Number.isFinite(parsedDays) && parsedDays === 0) return true;
  const effectiveDays = (Number.isFinite(parsedDays) && parsedDays > 0) ? parsedDays : 7;
  return (nowMs - updatedMs) < (effectiveDays * DAY_MS);
}

/**
 * Reads a single permanent `'interest_taxonomy'` dictionary entry from `trends_cache`
 * (no `expires_at > NOW()` filter — freshness is evaluated via `isInterestTaxonomyFresh`).
 */
export async function getInterestTaxonomyCacheEntry(sql, slug, { country = 'US' } = {}) {
  const fk = slugifyInterestTerm(slug).slice(0, 255);
  if (typeof sql !== 'function' || !fk) {
    return { hit: false, slug: fk, payload: null, updated_at: null, expires_at: null };
  }
  const cc = normalizeCountry(country || 'US');

  try {
    const rows = await sql`
      SELECT filter_key, payload, updated_at, expires_at
      FROM trends_cache
      WHERE cache_kind = 'interest_taxonomy'
        AND country = ${cc}
        AND filter_key = ${fk}
      LIMIT 1;
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || !row.payload || typeof row.payload !== 'object') {
      return { hit: false, slug: fk, payload: null, updated_at: null, expires_at: null };
    }
    return {
      hit: true,
      slug: row.filter_key || fk,
      payload: row.payload,
      updated_at: row.updated_at || null,
      expires_at: row.expires_at || null
    };
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[trends-cache] taxonomy read failed (${cc}):`, redactSecrets(err?.message || String(err)));
    return { hit: false, slug: fk, payload: null, updated_at: null, expires_at: null };
  }
}

/**
 * Batch-reads permanent `'interest_taxonomy'` dictionary entries from `trends_cache`
 * (no `expires_at > NOW()` filter). Returns a `Map<slug, entry>`.
 */
export async function getInterestTaxonomyCacheEntries(sql, slugs = [], { country = 'US' } = {}) {
  const results = new Map();
  if (typeof sql !== 'function' || !Array.isArray(slugs) || slugs.length === 0) {
    return results;
  }
  const cleanSlugs = Array.from(new Set(
    slugs.map((s) => slugifyInterestTerm(s).slice(0, 255)).filter(Boolean)
  ));
  if (cleanSlugs.length === 0) return results;
  const cc = normalizeCountry(country || 'US');

  try {
    const rows = await sql`
      SELECT filter_key, payload, updated_at, expires_at
      FROM trends_cache
      WHERE cache_kind = 'interest_taxonomy'
        AND country = ${cc}
        AND filter_key = ANY(${cleanSlugs}::text[]);
    `;
    for (const row of (Array.isArray(rows) ? rows : [])) {
      const fk = String(row?.filter_key || '').trim();
      if (!fk || !row?.payload || typeof row.payload !== 'object') continue;
      results.set(fk, {
        hit: true,
        slug: fk,
        payload: row.payload,
        updated_at: row.updated_at || null,
        expires_at: row.expires_at || null
      });
    }
    return results;
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[trends-cache] taxonomy batch read failed (${cc}):`, redactSecrets(err?.message || String(err)));
    return results;
  }
}

/**
 * Upserts a permanent `'interest_taxonomy'` dictionary entry into `trends_cache`
 * with far-future `expires_at = NOW() + INTERVAL '100 years'`.
 */
export async function setInterestTaxonomyCacheEntry(sql, slug, payload = {}, { country = 'US' } = {}) {
  const fk = slugifyInterestTerm(slug).slice(0, 255);
  if (typeof sql !== 'function' || !fk) return false;
  const cc = normalizeCountry(country || 'US');
  const safePayload = (payload && typeof payload === 'object' && !Array.isArray(payload))
    ? payload
    : { mapped: false };

  try {
    await sql`
      INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES (
        'interest_taxonomy',
        ${cc},
        ${fk},
        ${jsonbParam(sql, safePayload)},
        NOW() + INTERVAL '100 years',
        NOW()
      )
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = EXCLUDED.payload,
        expires_at = EXCLUDED.expires_at,
        updated_at = NOW();
    `;
    return true;
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[trends-cache] taxonomy write failed (${cc}):`, redactSecrets(err?.message || String(err)));
    return false;
  }
}
