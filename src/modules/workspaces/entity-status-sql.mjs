/**
 * src/modules/workspaces/entity-status-sql.mjs
 *
 * Kernel 2 — Entity Lifecycle & Creator Attribution SQL Builders (`Layer 3`, `< 420 LOC`).
 * Resolves `{ has_creator_studio, is_campaign_tracked, is_watchlisted, account_kind, profile_status }`
 * across `Saved By`, `Origin Creator`, and `Official Domain Owner` using
 * `competitor_profiles.profile_status` (`'active' | 'personal' | 'removed_404'`).
 */

import { assertSafeSqlColumn, assertSafeTableAlias, makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';
import { buildSqlOrFrag } from './seed-ownership-sql.mjs';

function cleanHandleSqlExpr(colExpr) {
  return `NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(${colExpr}, ''), '@', ''))), '')`;
}

function resolveEffectiveProfileStatusExpr(cp, isPersonalHintSql = 'FALSE') {
  return `CASE
    WHEN ${cp}.profile_status = 'removed_404'
      OR (jsonb_typeof(${cp}.metadata) = 'object' AND COALESCE(${cp}.metadata->>'profile_status', '') IN ('removed_404', 'not_found', 'gone'))
      THEN 'removed_404'
    WHEN ${cp}.profile_status = 'personal'
      OR (jsonb_typeof(${cp}.metadata) = 'object' AND (
        COALESCE(${cp}.metadata->>'account_classification', '') = 'personal'
        OR COALESCE(${cp}.metadata->>'classification', '') = 'personal'
        OR COALESCE(${cp}.metadata->>'is_personal_account', 'false') = 'true'
      ))
      OR (${isPersonalHintSql})
      THEN 'personal'
    ELSE COALESCE(NULLIF(${cp}.profile_status, ''), 'active')
  END`;
}

/**
 * Contract 10 — Kernel 2 Unified SARGable Personal Creator Gate.
 * Evaluates TRUE iff `competitor_profiles.profile_status = 'personal'` (when `cpAlias`
 * is provided) OR an index-only `trends_cache` (`creator_non_business` / `'GL'`)
 * negative hint exists for `'creator:' || cleanHandle`.
 */
export function creatorIsPersonalSql(sql, { cpAlias = 'cp', handleExpr = null } = {}) {
  const cp = cpAlias ? assertSafeTableAlias(cpAlias) : null;
  const hExpr = handleExpr ? assertSafeSqlColumn(handleExpr) : null;
  if (!cp && !hExpr) {
    throw new TypeError('creatorIsPersonalSql requires cpAlias or handleExpr');
  }
  const rawHandleExpr = hExpr
    ? (cp ? `COALESCE(${cleanHandleSqlExpr(hExpr)}, ${cleanHandleSqlExpr(`${cp}.username`)})` : cleanHandleSqlExpr(hExpr))
    : cleanHandleSqlExpr(`${cp}.username`);

  return buildSqlOrFrag(sql, (t, raw) => {
    const cleanHandleRef = raw(`(${rawHandleExpr})`);
    const cacheExists = t`EXISTS (
      SELECT 1 FROM trends_cache tc_np
      WHERE tc_np.cache_kind = 'creator_non_business'
        AND tc_np.country = 'GL'
        AND tc_np.filter_key = 'creator:' || ${cleanHandleRef}
        AND tc_np.updated_at > NOW() - INTERVAL '36500 days'
    )`;
    if (cp) {
      return t`(${raw(`${cp}.profile_status`)} = 'personal' OR ${cacheExists})`;
    }
    return cacheExists;
  });
}

/**
 * Excludes `competitor_profiles` marked `'personal'` while preserving both `'active'`
 * and `'removed_404'` business creators.
 */
export function creatorNotPersonalStatusSql(sql, cpAlias = 'cp') {
  const a = assertSafeTableAlias(cpAlias);
  return makeRawSqlFragment(
    sql,
    `(COALESCE(${a}.profile_status, 'active') <> 'personal' AND NOT (jsonb_typeof(${a}.metadata) = 'object' AND COALESCE(${a}.metadata->>'is_personal_account', 'false') = 'true'))`
  );
}

/**
 * Excludes `'removed_404'` creator tombstones using `competitor_profiles.profile_status`
 * (and `metadata.profile_status` parity).
 */
export function creatorNotRemoved404StatusSql(sql, cpAlias = 'cp') {
  const a = assertSafeTableAlias(cpAlias);
  return makeRawSqlFragment(
    sql,
    `(COALESCE(${a}.profile_status, 'active') <> 'removed_404' AND COALESCE(${a}.metadata->>'profile_status', '') NOT IN ('removed_404', 'not_found', 'gone'))`
  );
}

/**
 * Resolves canonical creator attribution flags JSONB object:
 * `{ has_creator_studio, is_campaign_tracked, is_watchlisted, account_kind, profile_status }`
 * across `Saved By`, `Origin Creator`, and `Official Domain Owner` using
 * `competitor_profiles.profile_status` (`'active' | 'personal' | 'removed_404'`).
 *
 * Works both with a joined `competitor_profiles` alias (`cpAlias = 'cp'`) and
 * standalone handle expression (`cpAlias = null, usernameExpr = 'ump.pinner_username'`).
 */
export function creatorAttributionFlagsSql(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  cpAlias = 'cp',
  usernameExpr = null,
  isPersonalHintExpr = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fid = folderId !== null && folderId !== undefined ? Number(folderId) : null;
  const hasFolderScope = Number.isInteger(fid) && fid > 0;
  const cp = cpAlias ? assertSafeTableAlias(cpAlias) : null;
  const uExpr = usernameExpr ? assertSafeSqlColumn(usernameExpr) : null;
  if (!cp && !uExpr) {
    throw new TypeError('creatorAttributionFlagsSql requires cpAlias or usernameExpr');
  }
  const personalHintRaw = isPersonalHintExpr ? assertSafeSqlColumn(isPersonalHintExpr) : 'FALSE';

  return buildSqlOrFrag(sql, (t, raw) => {
    const handleExprRaw = uExpr
      ? (cp
        ? `COALESCE(${cleanHandleSqlExpr(uExpr)}, ${cleanHandleSqlExpr(`${cp}.username`)})`
        : cleanHandleSqlExpr(uExpr))
      : cleanHandleSqlExpr(`${cp}.username`);

    const folderTrackPred = (compIdRaw) => (hasFolderScope
      ? t`EXISTS (
          SELECT 1 FROM folder_competitor_items fci_af
          WHERE fci_af.workspace_id = ${wid}
            AND fci_af.folder_id = ${fid}
            AND fci_af.competitor_id = ${raw(compIdRaw)}
            AND fci_af.is_active = TRUE
        )`
      : t`EXISTS (
          SELECT 1 FROM folder_competitor_items fci_af
          WHERE fci_af.workspace_id = ${wid}
            AND fci_af.competitor_id = ${raw(compIdRaw)}
            AND fci_af.is_active = TRUE
        )`);

    const watchlistPred = (hRaw) => t`EXISTS (
      SELECT 1 FROM workspace_watchlist ww_af
      WHERE ww_af.workspace_id = ${wid}
        AND ww_af.entity_type = 'creator'
        AND LOWER(ww_af.entity_key) = ${raw(hRaw)}
    )`;

    if (cp) {
      const profStatusRaw = resolveEffectiveProfileStatusExpr(cp, personalHintRaw);
      const isCampaignPred = folderTrackPred(`${cp}.id`);
      const isWatchPred = watchlistPred(handleExprRaw);
      const isTrackedAnywherePred = t`(
        EXISTS (SELECT 1 FROM folder_competitor_items fci_st WHERE fci_st.workspace_id = ${wid} AND fci_st.competitor_id = ${raw(`${cp}.id`)} AND fci_st.is_active = TRUE)
        OR ${isWatchPred}
      )`;
      return t`(
        SELECT jsonb_build_object(
          'has_creator_studio', (${raw(`${cp}.id`)} IS NOT NULL AND st.profile_status <> 'personal' AND ${isTrackedAnywherePred}),
          'is_campaign_tracked', (${raw(`${cp}.id`)} IS NOT NULL AND st.profile_status <> 'personal' AND ${isCampaignPred}),
          'is_watchlisted', (st.profile_status <> 'personal' AND ${isWatchPred}),
          'account_kind', CASE WHEN st.profile_status = 'personal' THEN 'personal' ELSE 'business' END,
          'profile_status', st.profile_status
        )
        FROM (SELECT (${raw(profStatusRaw)})::text AS profile_status) st
      )`;
    }

    const cpLookupStatusRaw = resolveEffectiveProfileStatusExpr('cp_lu', personalHintRaw);
    const isCampaignLookup = folderTrackPred('cp_lu.id');
    const isWatchLookup = watchlistPred('h.clean_handle');
    const isTrackedAnywhereLookup = t`(
      EXISTS (SELECT 1 FROM folder_competitor_items fci_st WHERE fci_st.workspace_id = ${wid} AND fci_st.competitor_id = cp_lu.id AND fci_st.is_active = TRUE)
      OR ${isWatchLookup}
    )`;

    return t`(
      SELECT jsonb_build_object(
        'has_creator_studio', (cp_lu.id IS NOT NULL AND st.profile_status <> 'personal' AND ${isTrackedAnywhereLookup}),
        'is_campaign_tracked', (cp_lu.id IS NOT NULL AND st.profile_status <> 'personal' AND ${isCampaignLookup}),
        'is_watchlisted', (h.clean_handle IS NOT NULL AND st.profile_status <> 'personal' AND ${isWatchLookup}),
        'account_kind', CASE WHEN st.profile_status = 'personal' THEN 'personal' ELSE 'business' END,
        'profile_status', st.profile_status
      )
      FROM (SELECT (${raw(handleExprRaw)}) AS clean_handle) h
      LEFT JOIN competitor_profiles cp_lu ON h.clean_handle IS NOT NULL AND LOWER(cp_lu.username) = h.clean_handle
      CROSS JOIN LATERAL (
        SELECT (CASE
          WHEN cp_lu.id IS NOT NULL THEN (${raw(cpLookupStatusRaw)})
          WHEN (${raw(personalHintRaw)}) THEN 'personal'
          ELSE 'active'
        END)::text AS profile_status
      ) st
    )`;
  });
}
