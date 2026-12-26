/**
 * scripts/lib/creator-profile-metrics-manifest.mjs
 *
 * Stage-0 snapshot manifest store (`trends_cache`, `jsonbParam` OID 3802, bounded 2h TTL)
 * and 35m soft wall-clock constant for `creator-profile-metrics` (`<= 90 NL`, 0 SCCs).
 */

import crypto from 'node:crypto';
import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { isValidCreatorHandle, normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import { TRANSIENT_MANIFEST_TTL_SECONDS } from './trends-cache-manifest-ssot.mjs';

export const CREATOR_METRICS_MANIFEST_CACHE_KIND = 'creator_metrics_manifest';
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
  key = '', usernames = [], mode = 'due_only', workspaceId = null, folderId = null,
  ttlSeconds = TRANSIENT_MANIFEST_TTL_SECONDS
} = {}) {
  const cleanKey = String(key || '').trim().slice(0, 255);
  const cleanUsers = normalizeUsernameList(usernames);
  if (typeof sql !== 'function' || !cleanKey || cleanUsers.length === 0) {
    return { saved: false, key: cleanKey, count: cleanUsers.length };
  }
  const safeTtl = Math.max(300, Math.min(86400, Math.trunc(Number(ttlSeconds) || TRANSIENT_MANIFEST_TTL_SECONDS)));
  const payload = {
    version: 1,
    mode: String(mode || 'due_only'),
    workspace_id: toPositiveIntOrNull(workspaceId),
    folder_id: toPositiveIntOrNull(folderId),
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
