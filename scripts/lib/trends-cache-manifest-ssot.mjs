/**
 * scripts/lib/trends-cache-manifest-ssot.mjs
 *
 * Shared SSOT for transient Stage-0 `trends_cache` manifests (`harvest_manifest`,
 * `creator_metrics_manifest`, `domain_enrich_manifest`):
 * - Bounded 2h TTL constant (`TRANSIENT_MANIFEST_TTL_SECONDS = 7200`) for multi-shard
 *   runs so Stage 6 `deleteExpiredTrendsCacheBatch` reaps expired manifests with zero
 *   concurrent TOAST-rewriting `UPDATE trends_cache` lock storms.
 * - Deterministic `(workerIndex, workerTotal)` modulo shard slicer (`sliceItemsForShard`).
 * - Direct single-row manifest delete (`deleteTrendsCacheManifestSnapshot`) and fatal-safe
 *   single-shard finalizer (`finalizeSingleShardManifestSafe`, strictly skipped on abort
 *   or `workerTotal > 1`).
 * Pure built-in + L0/L1 closure (0 third-party imports, 0 SCCs, `<= 90 NL`).
 */

import { clampPgVarchar } from '../../src/domain/pg-payload-guards.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { redactCredentialSecrets, redactText } from '../../src/lib/ci-redaction.mjs';

export const TRANSIENT_MANIFEST_TTL_SECONDS = 7200;

const normalizeCountry = (raw, fallback = 'GL') => {
  const cc = String(raw || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(cc) ? cc : fallback;
};

/**
 * Deterministically slices manifest items onto a `(workerIndex, workerTotal)` modulo partition.
 */
export function sliceItemsForShard(items = [], workerIndex = 0, workerTotal = 1) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  return safeTotal === 1 ? items.slice() : items.filter((_, idx) => (idx % safeTotal) === safeIndex);
}

/**
 * Directly deletes a transient Stage-0 manifest snapshot row from `public.trends_cache`.
 */
export async function deleteTrendsCacheManifestSnapshot(sql, { cacheKind = '', country = 'GL', key = '' } = {}) {
  const cleanKind = clampPgVarchar(cacheKind, 32, { trim: true }).toLowerCase();
  const cleanKey = clampPgVarchar(key, 255, { trim: true });
  if (typeof sql !== 'function' || !cleanKind || !cleanKey) return 0;
  const cc = normalizeCountry(country, 'GL');
  const deleted = await sql`
    DELETE FROM trends_cache
    WHERE cache_kind = ${cleanKind}
      AND country = ${cc}
      AND filter_key = ${cleanKey}
    RETURNING filter_key;
  `;
  return Array.isArray(deleted) ? deleted.length : 0;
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
