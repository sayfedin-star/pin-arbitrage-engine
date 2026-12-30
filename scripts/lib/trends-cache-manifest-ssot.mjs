/**
 * scripts/lib/trends-cache-manifest-ssot.mjs
 *
 * Shared SSOT for transient Stage-0 `trends_cache` manifests (`harvest_manifest`,
 * `harvest_manifest_sig`, `creator_metrics_manifest`, `domain_enrich_manifest`):
 * - Bounded 2h TTL constant (`TRANSIENT_MANIFEST_TTL_SECONDS = 7200`) for multi-shard
 *   runs so Stage 6 `deleteExpiredTrendsCacheBatch` reaps expired manifests with zero
 *   concurrent TOAST-rewriting `UPDATE trends_cache` lock storms.
 * - Shared deterministic key builder, OID 3802 `jsonbParam` save/load helpers,
 *   multi-key delete (`deleteTrendsCacheManifestSnapshot` supporting `extraKeys`),
 *   and fatal-safe single-shard finalizer (`finalizeSingleShardManifestSafe`).
 * Pure built-in + L0/L1 closure (0 third-party imports, 0 SCCs, `<= 160 NL`).
 */

import crypto from 'node:crypto';
import { clampPgVarchar } from '../../src/domain/pg-payload-guards.mjs';
import { normalizeCountryCode as normalizeCountry } from '../../src/domain/normalizers.mjs';
import { jsonbParam } from '../../src/utils.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { redactCredentialSecrets, redactText } from '../../src/lib/ci-redaction.mjs';

export const TRANSIENT_MANIFEST_TTL_SECONDS = 7200;

/**
 * Builds a unique deterministic `trends_cache.filter_key` for a Stage-0 manifest snapshot.
 */
export function buildTrendsCacheManifestKey({
  prefix = 'manifest',
  mode = 'default',
  scopeTag = 'all',
  country = null
} = {}) {
  const cleanPrefix = String(prefix || 'manifest').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'manifest';
  const cleanMode = String(mode || 'default').trim().toLowerCase().replace(/[^a-z0-9_]/g, '') || 'default';
  const cleanScope = String(scopeTag || 'all').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'all';
  const nonce = crypto.randomBytes(6).toString('hex');
  const parts = [cleanPrefix, cleanMode, cleanScope];
  if (country !== null && country !== undefined && String(country).trim() !== '') {
    parts.push(normalizeCountry(country));
  }
  parts.push(String(Date.now()), nonce);
  return parts.join(':').slice(0, 255);
}

/**
 * Persists a Stage-0 manifest snapshot or per-shard signal row in `public.trends_cache`
 * using typed OID 3802 `jsonbParam` (from `src/utils.mjs`, 0 third-party imports).
 */
export async function saveTrendsCacheManifestSnapshot(sql, {
  cacheKind = '',
  country = 'GL',
  key = '',
  payload = null,
  ttlSeconds = TRANSIENT_MANIFEST_TTL_SECONDS
} = {}) {
  const cleanKind = clampPgVarchar(cacheKind, 32, { trim: true }).toLowerCase();
  const cleanKey = clampPgVarchar(key, 255, { trim: true });
  if (typeof sql !== 'function' || !cleanKind || !cleanKey || !payload || typeof payload !== 'object') {
    return false;
  }
  const cc = normalizeCountry(country, 'GL');
  const safeTtl = Math.max(300, Math.min(86400, Math.trunc(Number(ttlSeconds) || TRANSIENT_MANIFEST_TTL_SECONDS)));
  const jsonVal = jsonbParam(sql, payload);
  try {
    await sql`
      INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES (${cleanKind}, ${cc}, ${cleanKey}, ${jsonVal}, NOW() + make_interval(secs => ${safeTtl}::double precision), NOW())
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = NOW();
    `;
    return true;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    throw err;
  }
}

/**
 * Loads a live (`expires_at > NOW()`) Stage-0 manifest snapshot payload from `public.trends_cache`.
 */
export async function loadTrendsCacheManifestSnapshot(sql, {
  cacheKind = '',
  country = 'GL',
  key = ''
} = {}) {
  const cleanKind = clampPgVarchar(cacheKind, 32, { trim: true }).toLowerCase();
  const cleanKey = clampPgVarchar(key, 255, { trim: true });
  if (typeof sql !== 'function' || !cleanKind || !cleanKey) return null;
  const cc = normalizeCountry(country, 'GL');
  try {
    const rows = await sql`
      SELECT payload FROM trends_cache
      WHERE cache_kind = ${cleanKind}
        AND country = ${cc}
        AND filter_key = ${cleanKey}
        AND expires_at > NOW()
      LIMIT 1;
    `;
    const payload = Array.isArray(rows) ? rows[0]?.payload : null;
    return payload && typeof payload === 'object' ? payload : null;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    throw err;
  }
}

/**
 * Directly deletes a transient Stage-0 manifest snapshot row (and optional `extraKeys`
 * under `extraCacheKind || cacheKind`) from `public.trends_cache`.
 */
export async function deleteTrendsCacheManifestSnapshot(sql, {
  cacheKind = '',
  country = 'GL',
  key = '',
  extraKeys = null,
  extraCacheKind = null
} = {}) {
  const cleanKind = clampPgVarchar(cacheKind, 32, { trim: true }).toLowerCase();
  const cleanKey = clampPgVarchar(key, 255, { trim: true });
  if (typeof sql !== 'function' || !cleanKind || !cleanKey) return 0;
  const cc = normalizeCountry(country, 'GL');
  const cleanExtraKeys = Array.isArray(extraKeys)
    ? Array.from(new Set(extraKeys.map((k) => clampPgVarchar(k, 255, { trim: true })).filter(Boolean)))
    : [];
  const cleanExtraKind = extraCacheKind
    ? clampPgVarchar(extraCacheKind, 32, { trim: true }).toLowerCase()
    : cleanKind;

  const deletedBase = await sql`
    DELETE FROM trends_cache
    WHERE cache_kind = ${cleanKind}
      AND country = ${cc}
      AND filter_key = ${cleanKey}
    RETURNING filter_key;
  `;
  const baseCount = Array.isArray(deletedBase) ? deletedBase.length : 0;

  const effectiveExtraKeys = cleanExtraKind === cleanKind
    ? cleanExtraKeys.filter((k) => k !== cleanKey)
    : cleanExtraKeys;
  if (effectiveExtraKeys.length === 0) return baseCount;

  const extraKeySet = new Set(effectiveExtraKeys);
  const deletedExtra = await sql`
    DELETE FROM trends_cache
    WHERE cache_kind = ${cleanExtraKind}
      AND country = ${cc}
      AND filter_key = ANY(${effectiveExtraKeys}::text[])
    RETURNING filter_key;
  `;
  const extraCount = Array.isArray(deletedExtra)
    ? deletedExtra.filter((r) => typeof r?.filter_key !== 'string' || extraKeySet.has(r.filter_key)).length
    : 0;
  return baseCount + extraCount;
}

/**
 * Deletes a transient manifest directly ONLY on single-shard runs (`workerTotal <= 1`)
 * when `!signal?.aborted`. Multi-shard runs (`workerTotal > 1`) perform 0 DB writes and
 * rely cleanly on bounded `ttlSeconds: 7200` + Stage 6 `deleteExpiredTrendsCacheBatch`.
 */
export async function finalizeSingleShardManifestSafe(sql, {
  cacheKind = '', country = 'GL', key = '', workerTotal = 1,
  usedManifest = true, signal = null, logTag = 'Manifest', logger = console
} = {}) {
  const cleanKey = clampPgVarchar(key, 255, { trim: true });
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  if (!usedManifest || !cleanKey || typeof sql !== 'function') {
    return { deleted: false, skippedReason: 'no_manifest' };
  }
  if (signal?.aborted) {
    return { deleted: false, skippedReason: 'aborted' };
  }
  if (safeTotal > 1) {
    return { deleted: false, skippedReason: 'multi_shard_ttl' };
  }
  try {
    const count = await deleteTrendsCacheManifestSnapshot(sql, { cacheKind, country, key: cleanKey });
    return { deleted: count > 0, skippedReason: null };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    logger?.warn?.(`[${logTag}] Manifest delete warning:`, redactCredentialSecrets(redactText(err?.message || String(err))));
    return { deleted: false, skippedReason: 'transient_error' };
  }
}
