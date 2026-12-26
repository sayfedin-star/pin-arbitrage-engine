/**
 * scripts/lib/creator-profile-metrics-manifest.mjs
 *
 * Stage-0 snapshot manifest store (`trends_cache`, `jsonbParam` OID 3802), deterministic
 * modulo shard slicing, and 35m soft wall-clock constant for `creator-profile-metrics` (`<= 100 NL`).
 */

import crypto from 'node:crypto';
import { jsonbParam, runInTx } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { isValidCreatorHandle, normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

const CREATOR_METRICS_MANIFEST_CACHE_KIND = 'creator_metrics_manifest';
const CREATOR_METRICS_MANIFEST_COUNTRY = 'GL';
export const CREATOR_METRICS_SOFT_WALL_CLOCK_MS = 35 * 60 * 1000;

function normalizeUsernameList(usernames = []) {
  if (!Array.isArray(usernames) || usernames.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const raw of usernames) {
    const clean = normalizePinterestUsername(raw);
    if (!clean || !isValidCreatorHandle(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function buildCreatorMetricsManifestKey({ mode = 'due_only', workspaceId = null, folderId = null } = {}) {
  const cleanMode = String(mode || 'due_only').trim().toLowerCase().replace(/[^a-z0-9_]/g, '') || 'due_only';
  const scopeTag = folderId ? `f${folderId}` : (workspaceId ? `w${workspaceId}` : 'all');
  const nonce = crypto.randomBytes(6).toString('hex');
  return `creator-metrics-manifest:${cleanMode}:${scopeTag}:${Date.now()}:${nonce}`.slice(0, 255);
}

export async function saveCreatorMetricsManifestSnapshot(sql, {
  key = '', usernames = [], mode = 'due_only', workspaceId = null, folderId = null, expectedShards = 1, ttlSeconds = 21600
} = {}) {
  const cleanKey = String(key || '').trim().slice(0, 255);
  const cleanUsers = normalizeUsernameList(usernames);
  if (typeof sql !== 'function' || !cleanKey || cleanUsers.length === 0) {
    return { saved: false, key: cleanKey, count: cleanUsers.length };
  }
  const safeTtl = Math.max(300, Math.min(86400, Math.trunc(Number(ttlSeconds) || 21600)));
  const safeExpectedShards = Math.max(1, Math.trunc(Number(expectedShards) || 1));
  const payload = {
    version: 1,
    mode: String(mode || 'due_only'),
    workspace_id: toPositiveIntOrNull(workspaceId),
    folder_id: toPositiveIntOrNull(folderId),
    expected_shards: safeExpectedShards,
    completed_shards: {},
    created_at: new Date().toISOString(),
    count: cleanUsers.length,
    usernames: cleanUsers
  };
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (
      ${CREATOR_METRICS_MANIFEST_CACHE_KIND}, ${CREATOR_METRICS_MANIFEST_COUNTRY}, ${cleanKey},
      ${jsonbParam(sql, payload)}, NOW() + make_interval(secs => ${safeTtl}::double precision), NOW()
    )
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = NOW();
  `;
  return { saved: true, key: cleanKey, count: cleanUsers.length };
}

export async function loadCreatorMetricsManifestSnapshot(sql, { key = '' } = {}) {
  const cleanKey = String(key || '').trim().slice(0, 255);
  if (typeof sql !== 'function' || !cleanKey) return null;
  try {
    const rows = await sql`
      SELECT payload FROM trends_cache
      WHERE cache_kind = ${CREATOR_METRICS_MANIFEST_CACHE_KIND}
        AND country = ${CREATOR_METRICS_MANIFEST_COUNTRY}
        AND filter_key = ${cleanKey}
        AND expires_at > NOW()
      LIMIT 1;
    `;
    const payload = Array.isArray(rows) ? rows[0]?.payload : null;
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.usernames)) return null;
    return normalizeUsernameList(payload.usernames);
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    throw err;
  }
}

export function sliceUsernamesForShard(usernames = [], workerIndex = 0, workerTotal = 1) {
  if (!Array.isArray(usernames) || usernames.length === 0) return [];
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  return safeTotal === 1 ? usernames.slice() : usernames.filter((_, idx) => (idx % safeTotal) === safeIndex);
}

/**
 * Records shard completion on the transient `creator_metrics_manifest` row and deletes it
 * atomically once all shards have finalized (direct DELETE for single-shard runs).
 */
export async function finalizeCreatorMetricsManifestShard(sql, { key = '', workerIndex = 0, workerTotal = 1 } = {}) {
  const cleanKey = String(key || '').trim().slice(0, 255);
  if (typeof sql !== 'function' || !cleanKey) return { deleted: false, doneCount: 0, expectedCount: 0 };
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIdx = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  if (safeTotal <= 1) {
    const del = await sql`
      DELETE FROM trends_cache
      WHERE cache_kind = ${CREATOR_METRICS_MANIFEST_CACHE_KIND}
        AND country = ${CREATOR_METRICS_MANIFEST_COUNTRY}
        AND filter_key = ${cleanKey}
      RETURNING filter_key;
    `;
    return { deleted: Array.isArray(del) && del.length > 0, doneCount: 1, expectedCount: 1 };
  }
  return await runInTx(sql, async (tx) => {
    const rows = await tx`
      UPDATE trends_cache
      SET payload = (CASE WHEN jsonb_typeof(payload) = 'object' THEN payload ELSE '{}'::jsonb END)
            || jsonb_build_object(
              'completed_shards',
              (CASE WHEN jsonb_typeof(payload->'completed_shards') = 'object' THEN payload->'completed_shards' ELSE '{}'::jsonb END)
                || jsonb_build_object(${String(safeIdx)}::text, TRUE)
            ),
          updated_at = NOW()
      WHERE cache_kind = ${CREATOR_METRICS_MANIFEST_CACHE_KIND}
        AND country = ${CREATOR_METRICS_MANIFEST_COUNTRY}
        AND filter_key = ${cleanKey}
      RETURNING
        (SELECT COUNT(*)::int FROM jsonb_object_keys(payload->'completed_shards')) AS done_count,
        CASE WHEN (payload->>'expected_shards') ~ '^[1-9][0-9]*$'
          THEN (payload->>'expected_shards')::int
          ELSE ${safeTotal}::int
        END AS expected_count;
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return { deleted: false, doneCount: 0, expectedCount: safeTotal };
    const doneCount = Math.max(0, Number(row.done_count) || 0);
    const expectedCount = Math.max(1, Number(row.expected_count) || safeTotal);
    let deleted = false;
    if (doneCount >= expectedCount) {
      const del = await tx`
        DELETE FROM trends_cache
        WHERE cache_kind = ${CREATOR_METRICS_MANIFEST_CACHE_KIND}
          AND country = ${CREATOR_METRICS_MANIFEST_COUNTRY}
          AND filter_key = ${cleanKey}
        RETURNING filter_key;
      `;
      deleted = Array.isArray(del) && del.length > 0;
    }
    return { deleted, doneCount, expectedCount };
  });
}
