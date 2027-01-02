/**
 * scripts/lib/creator-profile-metrics-manifest.mjs
 *
 * Stage-0 snapshot manifest store (delegated to `trends-cache-manifest-ssot.mjs`,
 * OID 3802 `jsonbParam`, bounded 2h TTL) and 35m soft wall-clock constant for
 * `creator-profile-metrics` (`<= 80 NL`, 0 SCCs).
 */

import { TRENDS_CACHE_KINDS } from '../../src/lib/trends-cache-kinds.mjs';
import { isValidCreatorHandle, normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import {
  TRANSIENT_MANIFEST_TTL_SECONDS,
  buildTrendsCacheManifestKey,
  saveTrendsCacheManifestSnapshot,
  loadTrendsCacheManifestSnapshot
} from './trends-cache-manifest-ssot.mjs';

export const CREATOR_METRICS_MANIFEST_CACHE_KIND = TRENDS_CACHE_KINDS.CREATOR_METRICS_MANIFEST;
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
  const scopeTag = folderId ? `f${folderId}` : (workspaceId ? `w${workspaceId}` : 'all');
  return buildTrendsCacheManifestKey({ prefix: 'creator-metrics-manifest', mode: mode || 'due_only', scopeTag });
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
  const payload = {
    version: 1,
    mode: String(mode || 'due_only'),
    workspace_id: toPositiveIntOrNull(workspaceId),
    folder_id: toPositiveIntOrNull(folderId),
    created_at: new Date().toISOString(),
    count: cleanUsers.length,
    usernames: cleanUsers
  };
  const saved = await saveTrendsCacheManifestSnapshot(sql, {
    cacheKind: CREATOR_METRICS_MANIFEST_CACHE_KIND,
    country: CREATOR_METRICS_MANIFEST_COUNTRY,
    key: cleanKey,
    payload,
    ttlSeconds
  });
  return { saved, key: cleanKey, count: cleanUsers.length };
}

export async function loadCreatorMetricsManifestSnapshot(sql, { key = '' } = {}) {
  const payload = await loadTrendsCacheManifestSnapshot(sql, {
    cacheKind: CREATOR_METRICS_MANIFEST_CACHE_KIND,
    country: CREATOR_METRICS_MANIFEST_COUNTRY,
    key
  });
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.usernames)) return null;
  return normalizeUsernameList(payload.usernames);
}
