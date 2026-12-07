/**
 * src/modules/keywords/trends-cache.mjs
 *
 * Layer-3 Persistent PostgreSQL Cache backed by `public.trends_cache`
 * (`PK (cache_kind, country, filter_key)` with `expires_at` TTL).
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { normalizeCountryCode as normalizeCountry } from './expansion-mappers.mjs';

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
 */
export async function purgeExpiredTrendsCache(sql) {
  if (typeof sql !== 'function') return 0;
  const deleted = await sql`
    DELETE FROM trends_cache
    WHERE expires_at <= NOW()
    RETURNING cache_kind;
  `;
  return Array.isArray(deleted) ? deleted.length : 0;
}
