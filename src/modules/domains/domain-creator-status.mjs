/**
 * src/modules/domains/domain-creator-status.mjs
 *
 * Layer-3 workspace creator enrollment & 30-day Personal Account batch status loader (`< 160 LOC`).
 * Powers zero-404 creator routing across all 6 Domain Intelligence surfaces:
 * 1. Leaderboard verified official owner
 * 2. Leaderboard sample creators
 * 3. Dossier header verified official owner
 * 4. Dossier Associated Creators tab
 * 5. Dossier expanded By-Article / By-Board pin rows
 * 6. Dossier By-Pin & By-Keyword expanded slot rows
 */

import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';

const CREATOR_NON_BUSINESS_CACHE_KIND = 'creator_non_business';
const CREATOR_NON_BUSINESS_COUNTRY = 'GL';

function parseMetaObjSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed[0] !== '{') return null;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  return null;
}

function isPersonalNonBusinessPayload(rawPayload) {
  const obj = parseMetaObjSafe(rawPayload);
  if (!obj) return false;
  if (obj.is_personal_account === true) return true;
  const cls = String(obj.classification || '').trim().toLowerCase();
  return cls === 'personal' || cls === 'non_business';
}

/**
 * Deduplicates and normalizes candidate creator handles, excluding empty & `preview_*` system aliases.
 */
function normalizeCreatorStatusHandles(usernames = []) {
  const seen = new Set();
  const out = [];
  for (const raw of (Array.isArray(usernames) ? usernames : [])) {
    const clean = normalizePinterestUsername(raw);
    if (!clean || clean.startsWith('preview_') || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Single batched indexed SQL lookup returning `Map<handle, { is_tracked_in_workspace: boolean, is_personal_account: boolean }>`
 * for all candidate handles in `workspaceId`.
 *
 * - `is_personal_account === true`: active 30-day `trends_cache(creator_non_business)` personal stamp
 *   (or explicit `competitor_profiles.metadata.is_personal_account === true`).
 * - `is_tracked_in_workspace === true`: active business `competitor_profiles` row enrolled in `workspaceId`
 *   via active `folder_competitor_items` or `workspace_watchlist(entity_type='creator')`, NOT `removed_404`,
 *   NOT dead `0/0` or `1/1` shell, and NOT classified personal — guaranteeing `/creators/@handle` returns HTTP 200.
 */
export async function loadWorkspaceCreatorStatuses(sql, workspaceId, usernames = [], { guardQueryTimeout = null } = {}) {
  const statusMap = new Map();
  const wid = parseStrictPositiveInt(workspaceId);
  const handles = normalizeCreatorStatusHandles(usernames);
  if (typeof sql !== 'function' || !wid || handles.length === 0) {
    return statusMap;
  }

  for (const h of handles) {
    statusMap.set(h, { is_tracked_in_workspace: false, is_personal_account: false });
  }

  let rows = [];
  try {
    rows = await sql`
      WITH target_handles AS (
        SELECT UNNEST(${handles}::text[]) AS handle
      )
      SELECT
        th.handle,
        tc.payload AS non_business_payload,
        cp.id AS competitor_id,
        cp.activity_status,
        cp.last_synced_at,
        cp.monthly_reach,
        cp.profile_views,
        cp.metadata AS profile_metadata,
        (
          cp.id IS NOT NULL
          AND COALESCE(cp.activity_status, '') <> 'removed_404'
          AND (
            cp.last_synced_at IS NULL
            OR (
              (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
              AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
            )
          )
          AND (
            EXISTS (
              SELECT 1
              FROM folder_competitor_items fci
              JOIN keyword_folders kf ON kf.id = fci.folder_id
              WHERE fci.competitor_id = cp.id
                AND fci.workspace_id = ${wid}
                AND kf.workspace_id = ${wid}
                AND fci.is_active = TRUE
            )
            OR EXISTS (
              SELECT 1
              FROM workspace_watchlist ww
              WHERE ww.workspace_id = ${wid}
                AND ww.entity_type = 'creator'
                AND LOWER(ww.entity_key) = th.handle
            )
          )
        ) AS is_enrolled_active_business
      FROM target_handles th
      LEFT JOIN competitor_profiles cp ON LOWER(cp.username) = th.handle
      LEFT JOIN trends_cache tc
        ON tc.cache_kind = ${CREATOR_NON_BUSINESS_CACHE_KIND}
       AND tc.country = ${CREATOR_NON_BUSINESS_COUNTRY}
       AND tc.filter_key = th.handle
       AND tc.expires_at > NOW();
    `;
  } catch (err) {
    if (typeof guardQueryTimeout === 'function') {
      guardQueryTimeout(err, 'workspace_creator_statuses');
      return new Map();
    }
    throw err;
  }

  for (const r of (Array.isArray(rows) ? rows : [])) {
    const handle = normalizePinterestUsername(r?.handle);
    if (!handle || !statusMap.has(handle)) continue;
    const meta = parseMetaObjSafe(r.profile_metadata);
    const isPersonal = Boolean(
      r.is_personal_account === true ||
      isPersonalNonBusinessPayload(r.non_business_payload) ||
      meta?.is_personal_account === true
    );
    const isTracked = Boolean(!isPersonal && (r.is_enrolled_active_business === true || r.is_tracked_in_workspace === true));
    statusMap.set(handle, {
      is_tracked_in_workspace: isTracked,
      is_personal_account: isPersonal
    });
  }

  return statusMap;
}

/**
 * Resolves nullable `{ is_tracked_in_workspace, is_personal_account }` flags for one creator handle.
 * Returns `{ is_tracked_in_workspace: null, is_personal_account: null }` when handle is blank
 * or when `statusMap` was not queried (honest nullable fallback).
 */
export function resolveCreatorStatusFlags(rawUsername, statusMap = null, {
  explicitTracked = undefined,
  explicitPersonal = undefined
} = {}) {
  const clean = normalizePinterestUsername(rawUsername);
  if (!clean || clean.startsWith('preview_')) {
    return { is_tracked_in_workspace: null, is_personal_account: null };
  }
  const hasExplicitTracked = typeof explicitTracked === 'boolean';
  const hasExplicitPersonal = typeof explicitPersonal === 'boolean';
  if (statusMap instanceof Map && statusMap.has(clean)) {
    const entry = statusMap.get(clean);
    const isPersonal = hasExplicitPersonal ? explicitPersonal : Boolean(entry.is_personal_account);
    const isTracked = isPersonal
      ? false
      : (hasExplicitTracked ? explicitTracked : Boolean(entry.is_tracked_in_workspace));
    return {
      is_tracked_in_workspace: isTracked,
      is_personal_account: isPersonal
    };
  }
  return {
    is_tracked_in_workspace: hasExplicitTracked ? (explicitPersonal === true ? false : explicitTracked) : null,
    is_personal_account: hasExplicitPersonal ? explicitPersonal : null
  };
}
