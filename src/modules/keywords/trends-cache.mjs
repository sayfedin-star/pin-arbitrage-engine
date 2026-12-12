/**
 * src/modules/keywords/trends-cache.mjs
 *
 * Layer-3 Persistent PostgreSQL Cache backed by `public.trends_cache`
 * (`PK (cache_kind, country, filter_key)` with `expires_at` TTL).
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import {
  registerWorkspaceCache,
  invalidateWorkspaceCaches
} from '../../lib/cache-registry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { normalizeCountryCode as normalizeCountry } from './expansion-mappers.mjs';

export const INTEREST_TAXONOMY_CACHE_KIND = 'interest_taxonomy';
const DAY_MS = 86_400_000;
const trendsDbMemoryCache = registerWorkspaceCache(
  'trendsDbMemoryCache',
  new TtlSingleflightCache({ maxEntries: 400, defaultTtlMs: 5 * 60 * 1000 }),
  { scope: 'trends', workspaceScoped: false }
);
const sqlClientIds = new WeakMap();
let nextSqlId = 0;

function getTrendsSqlKey(sql, kind, cc, fk) {
  let id = sqlClientIds.get(sql);
  if (!id) {
    id = ++nextSqlId;
    sqlClientIds.set(sql, id);
  }
  return `${id}:${kind}:${cc}:${fk}`;
}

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
  const memKey = getTrendsSqlKey(sql, kind, cc, fk);

  const loadFromDb = async () => {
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
  };

  const entry = await trendsDbMemoryCache.getOrFetch(memKey, loadFromDb, {
    shouldCache: (val) => Boolean(val && val.hit)
  });
  if (entry?.hit && entry.expires_at) {
    const expMs = Date.parse(entry.expires_at);
    if (Number.isFinite(expMs) && expMs <= Date.now()) {
      trendsDbMemoryCache.delete(memKey);
      return await trendsDbMemoryCache.getOrFetch(memKey, loadFromDb, {
        forceRefresh: true,
        shouldCache: (val) => Boolean(val && val.hit)
      });
    }
  }
  return entry || { hit: false, payload: null, updated_at: null, expires_at: null };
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
        payload = CASE
          WHEN trends_cache.payload IS DISTINCT FROM EXCLUDED.payload THEN EXCLUDED.payload
          ELSE trends_cache.payload
        END,
        expires_at = EXCLUDED.expires_at,
        updated_at = NOW()
      WHERE trends_cache.payload IS DISTINCT FROM EXCLUDED.payload
        OR trends_cache.expires_at <= NOW() + MAKE_INTERVAL(secs => ${Math.floor(safeTtl * 0.5)}::double precision)
        OR trends_cache.updated_at IS NULL
        OR trends_cache.updated_at <= NOW() - INTERVAL '15 minutes';
    `;
    trendsDbMemoryCache.delete(getTrendsSqlKey(sql, kind, cc, fk));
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
  trendsDbMemoryCache.clear();
  return Array.isArray(deleted) ? deleted.length : 0;
}

function deterministicJitterFactor(seed) {
  const str = String(seed || '');
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return 0.90 + ((h % 2001) / 10000);
}

/**
 * Evicts workspace-scoped process-local taxonomy/trends caches after a taxonomy harvest
 * or direct VPS sync completes (zero cross-workspace collateral eviction when `workspaceId` is set).
 */
export function invalidateTaxonomyCache(workspaceId = null, { folderId = null, keywordId = null } = {}) {
  return invalidateWorkspaceCaches(workspaceId, {
    folderId,
    keywordId,
    scopes: ['taxonomy', 'folders', 'keywords', 'trends']
  });
}

/**
 * Evaluates `'interest_taxonomy'` freshness objectively via `updated_at`
 * WITHOUT short-TTL `expires_at > NOW()` filtering.
 * - `refreshDays === 0` (Manual) is permanently fresh unless forced.
 * - When `mapped === false` and `unmappedRefreshDays > 0`, applies `unmappedRefreshDays` (e.g. 30d vs 60d mapped).
 * - When `jitterSlug` is set, applies deterministic `±10%` hash jitter `[0.90, 1.10]`.
 */
export function isInterestTaxonomyFresh(
  updatedAt,
  refreshDays = 7,
  { nowMs = Date.now(), mapped = true, unmappedRefreshDays = null, jitterSlug = '' } = {}
) {
  if (updatedAt === null || updatedAt === undefined || updatedAt === '') return false;
  const updatedMs = updatedAt instanceof Date ? updatedAt.getTime() : new Date(updatedAt).getTime();
  if (!Number.isFinite(updatedMs)) return false;

  const parsedDays = (refreshDays !== null && refreshDays !== undefined && refreshDays !== '' && typeof refreshDays !== 'boolean')
    ? Number(refreshDays)
    : 7;
  if (Number.isFinite(parsedDays) && parsedDays === 0) return true;
  let effectiveDays = (Number.isFinite(parsedDays) && parsedDays > 0) ? parsedDays : 7;

  if (mapped === false && unmappedRefreshDays !== null && unmappedRefreshDays !== undefined && unmappedRefreshDays !== '' && typeof unmappedRefreshDays !== 'boolean') {
    const parsedUnmapped = Number(unmappedRefreshDays);
    if (Number.isFinite(parsedUnmapped) && parsedUnmapped > 0) {
      effectiveDays = parsedUnmapped;
    }
  }

  const jitterFactor = jitterSlug ? deterministicJitterFactor(jitterSlug) : 1;
  return (nowMs - updatedMs) < (effectiveDays * DAY_MS * jitterFactor);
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
 * Lean batch-read of permanent `'interest_taxonomy'` entries projecting ONLY scalar
 * and breadcrumb JSONB fields (never pulling heavy `related_interests` / `ideas_pivots`).
 * Same signature and return shape (`Map<slug, entry>`) as `getInterestTaxonomyCacheEntries`.
 */
export async function getLeanInterestTaxonomyCacheEntries(sql, slugs = [], { country = 'US' } = {}) {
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
      SELECT tc.filter_key,
             CASE WHEN tc.payload IS NULL THEN NULL ELSE jsonb_build_object(
               'mapped', tc.payload->'mapped',
               'interest_id', COALESCE(tc.payload->'interest_id', tc.payload->'id'),
               'id', tc.payload->'id',
               'name', COALESCE(tc.payload->'name', tc.payload->'key'),
               'key', tc.payload->'key',
               'url_name', tc.payload->'url_name',
               'search_volume', tc.payload->'search_volume',
               'internal_search_count', tc.payload->'internal_search_count',
               'has_explicit_volume', tc.payload->'has_explicit_volume',
               'canonical_url', tc.payload->'canonical_url',
               'seo_breadcrumbs', tc.payload->'seo_breadcrumbs',
               'seo_breadcrumb_links', tc.payload->'seo_breadcrumb_links'
             ) END AS payload,
             tc.updated_at, tc.expires_at
      FROM trends_cache tc
      WHERE tc.cache_kind = 'interest_taxonomy'
        AND tc.country = ${cc}
        AND tc.filter_key = ANY(${cleanSlugs}::text[]);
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
    console.warn(`[trends-cache] lean taxonomy batch read failed (${cc}):`, redactSecrets(err?.message || String(err)));
    return results;
  }
}

/**
 * Upserts a permanent `'interest_taxonomy'` dictionary entry into `trends_cache`
 * with far-future `expires_at = NOW() + INTERVAL '100 years'` and PG16 HOT-update
 * preservation on conflict (keeps indexed `expires_at` byte-identical when > 50y out).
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
      VALUES ('interest_taxonomy', ${cc}, ${fk}, ${jsonbParam(sql, safePayload)}, NOW() + INTERVAL '100 years', NOW())
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = CASE
          WHEN (trends_cache.payload - 'fetched_at' - 'checked_at') IS DISTINCT FROM (EXCLUDED.payload - 'fetched_at' - 'checked_at')
            THEN EXCLUDED.payload
          ELSE trends_cache.payload
        END,
        expires_at = CASE WHEN trends_cache.expires_at > NOW() + INTERVAL '50 years' THEN trends_cache.expires_at ELSE EXCLUDED.expires_at END,
        updated_at = NOW()
      WHERE (trends_cache.payload - 'fetched_at' - 'checked_at') IS DISTINCT FROM (EXCLUDED.payload - 'fetched_at' - 'checked_at')
        OR trends_cache.updated_at IS NULL
        OR trends_cache.updated_at <= NOW() - INTERVAL '15 minutes'
        OR trends_cache.expires_at <= NOW() + INTERVAL '50 years';
    `;
    return true;
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[trends-cache] taxonomy write failed (${cc}):`, redactSecrets(err?.message || String(err)));
    return false;
  }
}

/**
 * Batch-upserts permanent `'interest_taxonomy'` entries via `jsonb_to_recordset`,
 * deduplicated and sorted by `slug ASC` with PG16 HOT-update preservation on `expires_at`.
 */
export async function setInterestTaxonomyCacheBatch(sql, entries = [], { country = 'US' } = {}) {
  if (typeof sql !== 'function' || !Array.isArray(entries) || entries.length === 0) return 0;
  const cc = normalizeCountry(country || 'US');
  const deduped = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const fk = slugifyInterestTerm(entry.slug ?? entry.filter_key ?? entry.term ?? '').slice(0, 255);
    if (!fk) continue;
    const rawPayload = entry.payload;
    deduped.set(fk, (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) ? rawPayload : { mapped: false });
  }
  if (deduped.size === 0) return 0;
  const rows = Array.from(deduped.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([filter_key, payload]) => ({ filter_key, payload }));
  try {
    await sql`
      INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      SELECT 'interest_taxonomy', ${cc}, r.filter_key, r.payload, NOW() + INTERVAL '100 years', NOW()
      FROM jsonb_to_recordset(${jsonbParam(sql, rows)}) AS r(filter_key text, payload jsonb)
      WHERE r.filter_key IS NOT NULL AND r.filter_key <> ''
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = CASE
          WHEN (trends_cache.payload - 'fetched_at' - 'checked_at') IS DISTINCT FROM (EXCLUDED.payload - 'fetched_at' - 'checked_at')
            THEN EXCLUDED.payload
          ELSE trends_cache.payload
        END,
        expires_at = CASE WHEN trends_cache.expires_at > NOW() + INTERVAL '50 years' THEN trends_cache.expires_at ELSE EXCLUDED.expires_at END,
        updated_at = NOW()
      WHERE (trends_cache.payload - 'fetched_at' - 'checked_at') IS DISTINCT FROM (EXCLUDED.payload - 'fetched_at' - 'checked_at')
        OR trends_cache.updated_at IS NULL
        OR trends_cache.updated_at <= NOW() - INTERVAL '15 minutes'
        OR trends_cache.expires_at <= NOW() + INTERVAL '50 years';
    `;
    return rows.length;
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn(`[trends-cache] taxonomy batch write failed (${cc}):`, redactSecrets(err?.message || String(err)));
    return 0;
  }
}
