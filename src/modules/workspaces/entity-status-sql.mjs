/**
 * src/modules/workspaces/entity-status-sql.mjs
 *
 * Kernel 2 — Entity Lifecycle & Creator Attribution SQL Builders (`Layer 3`, `<= 270 NL`).
 * Resolves `{ has_creator_studio, is_campaign_tracked, is_watchlisted, account_kind, profile_status }`
 * across `Saved By`, `Origin Creator`, and `Official Domain Owner` using `competitor_profiles.profile_status`.
 */

import { assertSafeSqlColumn, assertSafeTableAlias, makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { CREATOR_NON_BUSINESS_CACHE_KIND } from './creator-metrics-due-sql.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';
import { buildSqlOrFrag } from '../../lib/sql-fragments.mjs';

const CREATOR_NON_BUSINESS_KIND_SQL = `'${String(CREATOR_NON_BUSINESS_CACHE_KIND).replace(/[^a-z0-9_]/gi, '')}'`;

function cleanHandleSqlExpr(colExpr) {
  return `NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(${colExpr}, ''), '@', ''))), '')`;
}

function trendsCachePersonalExistsSqlExpr(cleanHandleExpr) {
  return `EXISTS (
    SELECT 1 FROM trends_cache tc_np
    WHERE tc_np.cache_kind = ${CREATOR_NON_BUSINESS_KIND_SQL}
      AND tc_np.country = 'GL'
      AND tc_np.filter_key = (${cleanHandleExpr})
      AND tc_np.expires_at > NOW()
      AND jsonb_typeof(tc_np.payload) = 'object'
      AND (tc_np.payload->>'classification' = 'personal' OR (CASE
        WHEN jsonb_typeof(tc_np.payload->'is_personal_account') = 'boolean' THEN (tc_np.payload->>'is_personal_account')::boolean
        ELSE LOWER(COALESCE(tc_np.payload->>'is_personal_account', '')) = 'true'
      END) IS TRUE)
  )`;
}

function resolveEffectiveProfileStatusExpr(cp, isPersonalHintSql = 'FALSE', cleanHandleExpr = null) {
  const cachePersonalPred = cleanHandleExpr ? trendsCachePersonalExistsSqlExpr(cleanHandleExpr) : 'FALSE';
  return `CASE
    WHEN ${cp}.profile_status = 'removed_404' OR ${cp}.deleted_at IS NOT NULL THEN 'removed_404'
    WHEN (${cp}.profile_status = 'personal') IS TRUE OR (${isPersonalHintSql}) IS TRUE OR (${cachePersonalPred}) THEN 'personal'
    ELSE COALESCE(NULLIF(${cp}.profile_status, ''), 'active')
  END`;
}

/**
 * Contract 10 — Kernel 2 Unified SARGable Personal Creator Gate (`competitor_profiles.profile_status = 'personal'`
 * OR live `'GL'` `creator_non_business` `trends_cache` entry classified as `'personal'`).
 */
export function creatorIsPersonalSql(sql, { cpAlias = 'cp', handleExpr = null } = {}) {
  const cp = cpAlias ? assertSafeTableAlias(cpAlias) : null;
  const hExpr = handleExpr ? assertSafeSqlColumn(handleExpr) : null;
  if (!cp && !hExpr) throw new TypeError('creatorIsPersonalSql requires cpAlias or handleExpr');
  const rawHandleExpr = hExpr
    ? (cp ? `COALESCE(${cleanHandleSqlExpr(hExpr)}, ${cleanHandleSqlExpr(`${cp}.username`)})` : cleanHandleSqlExpr(hExpr))
    : cleanHandleSqlExpr(`${cp}.username`);

  return buildSqlOrFrag(sql, (t, raw) => {
    const cacheExists = raw(trendsCachePersonalExistsSqlExpr(rawHandleExpr));
    return cp ? t`((${raw(`${cp}.profile_status`)} = 'personal') IS TRUE OR ${cacheExists})` : t`${cacheExists}`;
  });
}

/**
 * O(1) index-backed (`competitor_profiles_username_key`) personal-tombstone check over a
 * normalized lowercase handle expression, independent of `workspaceOwnsCreatorSql` and 30d `trends_cache` expiry.
 */
export function creatorIsPersonalProfileHandleSql(sql, { handleExpr = null, alias = 'cp_pers' } = {}) {
  const hExpr = handleExpr ? assertSafeSqlColumn(handleExpr) : null;
  if (!hExpr) throw new TypeError('creatorIsPersonalProfileHandleSql requires handleExpr');
  const a = assertSafeTableAlias(alias);
  return makeRawSqlFragment(
    sql,
    `EXISTS (SELECT 1 FROM competitor_profiles ${a} WHERE ${a}.username = ${hExpr} AND ${a}.profile_status = 'personal')`
  );
}

/**
 * Unified SARGable Non-Business Cache Gate (`personal | dead_shell | not_found`) over live `'GL'` `trends_cache`.
 */
export function creatorIsNonBusinessCachedSql(sql, { handleExpr = null } = {}) {
  const hExpr = handleExpr ? assertSafeSqlColumn(handleExpr) : null;
  if (!hExpr) throw new TypeError('creatorIsNonBusinessCachedSql requires handleExpr');
  const rawHandleExpr = cleanHandleSqlExpr(hExpr);
  return buildSqlOrFrag(sql, (t, raw) => t`EXISTS (
    SELECT 1 FROM trends_cache tc_nb
    WHERE tc_nb.cache_kind = ${raw(CREATOR_NON_BUSINESS_KIND_SQL)}
      AND tc_nb.country = 'GL'
      AND tc_nb.filter_key = (${raw(rawHandleExpr)})
      AND tc_nb.expires_at > NOW()
  )`);
}

/** Excludes `competitor_profiles` marked `'personal'` while preserving `'active'` and `'removed_404'`. */
export function creatorNotPersonalStatusSql(sql, cpAlias = 'cp') {
  const a = assertSafeTableAlias(cpAlias);
  return makeRawSqlFragment(sql, `(COALESCE(${a}.profile_status, 'active') <> 'personal')`);
}

/** Excludes `'removed_404'` creator tombstones via `profile_status` and `deleted_at`. */
export function creatorNotRemoved404StatusSql(sql, cpAlias = 'cp') {
  const a = assertSafeTableAlias(cpAlias);
  return makeRawSqlFragment(
    sql,
    `(COALESCE(${a}.profile_status, 'active') <> 'removed_404' AND ${a}.deleted_at IS NULL)`
  );
}

/**
 * Resolves canonical creator attribution flags JSONB object (`{ has_creator_studio, is_campaign_tracked,
 * is_watchlisted, account_kind, profile_status }`) from either a joined `cpAlias` or standalone `usernameExpr`.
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
  if (!cp && !uExpr) throw new TypeError('creatorAttributionFlagsSql requires cpAlias or usernameExpr');
  const personalHintRaw = isPersonalHintExpr ? assertSafeSqlColumn(isPersonalHintExpr) : 'FALSE';

  return buildSqlOrFrag(sql, (t, raw) => {
    const handleExprRaw = uExpr
      ? (cp ? `COALESCE(${cleanHandleSqlExpr(uExpr)}, ${cleanHandleSqlExpr(`${cp}.username`)})` : cleanHandleSqlExpr(uExpr))
      : cleanHandleSqlExpr(`${cp}.username`);

    const folderTrackPred = (compIdRaw) => t`EXISTS (
      SELECT 1 FROM folder_competitor_items fci_af
      WHERE fci_af.workspace_id = ${wid}
        ${hasFolderScope ? t`AND fci_af.folder_id = ${fid}` : t``}
        AND fci_af.competitor_id = ${raw(compIdRaw)}
        AND fci_af.is_active = TRUE
    )`;

    const watchlistPred = (hRaw) => t`EXISTS (
      SELECT 1 FROM workspace_watchlist ww_af
      WHERE ww_af.workspace_id = ${wid} AND ww_af.entity_type = 'creator' AND ww_af.entity_key = ${raw(hRaw)}
    )`;

    const trackedAnywherePred = (compIdRaw, isWatchPred) => t`(
      EXISTS (
        SELECT 1 FROM folder_competitor_items fci_st
        WHERE fci_st.workspace_id = ${wid} AND fci_st.competitor_id = ${raw(compIdRaw)} AND fci_st.is_active = TRUE
      ) OR ${isWatchPred}
    )`;

    if (cp) {
      const profStatusRaw = resolveEffectiveProfileStatusExpr(cp, personalHintRaw, handleExprRaw);
      const isCampaignPred = folderTrackPred(`${cp}.id`);
      const isWatchPred = watchlistPred(handleExprRaw);
      const isTrackedAnywherePred = trackedAnywherePred(`${cp}.id`, isWatchPred);
      return t`(
        SELECT jsonb_build_object(
          'has_creator_studio', (${raw(`${cp}.id`)} IS NOT NULL AND ${raw(`${cp}.deleted_at`)} IS NULL AND st.profile_status = 'active' AND ${isTrackedAnywherePred}),
          'is_campaign_tracked', (${raw(`${cp}.id`)} IS NOT NULL AND st.profile_status <> 'personal' AND ${isCampaignPred}),
          'is_watchlisted', (st.profile_status <> 'personal' AND ${isWatchPred}),
          'account_kind', CASE WHEN st.profile_status = 'personal' THEN 'personal' ELSE 'business' END,
          'profile_status', st.profile_status
        )
        FROM (SELECT (${raw(profStatusRaw)})::text AS profile_status OFFSET 0) st
      )`;
    }

    const cpLookupStatusRaw = resolveEffectiveProfileStatusExpr('cp_lu', personalHintRaw, 'h.clean_handle');
    const cacheOnlyPersonalRaw = trendsCachePersonalExistsSqlExpr('h.clean_handle');
    const isCampaignLookup = folderTrackPred('cp_lu.id');
    const isWatchLookup = watchlistPred('h.clean_handle');
    const isTrackedAnywhereLookup = trackedAnywherePred('cp_lu.id', isWatchLookup);

    return t`(
      SELECT jsonb_build_object(
        'has_creator_studio', (cp_lu.id IS NOT NULL AND cp_lu.deleted_at IS NULL AND st.profile_status = 'active' AND ${isTrackedAnywhereLookup}),
        'is_campaign_tracked', (cp_lu.id IS NOT NULL AND st.profile_status <> 'personal' AND ${isCampaignLookup}),
        'is_watchlisted', (h.clean_handle IS NOT NULL AND st.profile_status <> 'personal' AND ${isWatchLookup}),
        'account_kind', CASE WHEN st.profile_status = 'personal' THEN 'personal' ELSE 'business' END,
        'profile_status', st.profile_status
      )
      FROM (SELECT (${raw(handleExprRaw)}) AS clean_handle) h
      LEFT JOIN competitor_profiles cp_lu ON h.clean_handle IS NOT NULL AND cp_lu.username = h.clean_handle
      CROSS JOIN LATERAL (
        SELECT (CASE
          WHEN cp_lu.id IS NOT NULL THEN (${raw(cpLookupStatusRaw)})
          WHEN (${raw(personalHintRaw)}) IS TRUE OR (${raw(cacheOnlyPersonalRaw)}) THEN 'personal'
          ELSE 'active'
        END)::text AS profile_status
        OFFSET 0
      ) st
    )`;
  });
}

/**
 * Set-based Kernel 2 Creator Attribution Batch SQL Builder (`0` correlated SubPlans/InitPlans,
 * `0` Seq Scans). Computes `(clean_handle, has_creator_studio, creator_is_personal,
 * creator_is_removed_404, creator_profile_status)` over `handlesCte` using a single
 * `LEFT JOIN competitor_profiles`, single `LEFT JOIN trends_cache` (`trends_cache_pkey`),
 * and grouped index-backed joins on `folder_competitor_items` (`idx_fci_ws_comp`) &
 * `workspace_watchlist` unique `(workspace_id, entity_type, entity_key)`.
 */
export function buildCreatorAttributionBatchSql(sql, {
  handlesCte,
  handleCol = 'clean_handle',
  workspaceId = DEFAULT_WORKSPACE_ID
} = {}) {
  const cteName = assertSafeTableAlias(handlesCte);
  const colName = assertSafeTableAlias(handleCol);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  return buildSqlOrFrag(sql, (t, raw) => t`
    SELECT _cab.*
    FROM (
      WITH _cab_base AS MATERIALIZED (
        SELECT
          h.clean_handle,
          cp.id AS competitor_id,
          cp.deleted_at,
          CASE
            WHEN cp.id IS NOT NULL AND (cp.profile_status = 'removed_404' OR cp.deleted_at IS NOT NULL) THEN 'removed_404'
            WHEN (cp.profile_status = 'personal') IS TRUE OR (
              tc_np.filter_key IS NOT NULL
              AND jsonb_typeof(tc_np.payload) = 'object'
              AND (
                tc_np.payload->>'classification' = 'personal'
                OR (CASE
                  WHEN jsonb_typeof(tc_np.payload->'is_personal_account') = 'boolean' THEN (tc_np.payload->>'is_personal_account')::boolean
                  ELSE LOWER(COALESCE(tc_np.payload->>'is_personal_account', '')) = 'true'
                END) IS TRUE
              )
            ) THEN 'personal'
            ELSE COALESCE(NULLIF(cp.profile_status, ''), 'active')
          END::text AS creator_profile_status
        FROM (
          SELECT DISTINCT src.${raw(colName)} AS clean_handle
          FROM ${raw(cteName)} src
          WHERE src.${raw(colName)} IS NOT NULL
        ) h
        LEFT JOIN competitor_profiles cp ON cp.username = h.clean_handle
        LEFT JOIN trends_cache tc_np
          ON tc_np.cache_kind = ${raw(CREATOR_NON_BUSINESS_KIND_SQL)}
         AND tc_np.country = 'GL'
         AND tc_np.filter_key = h.clean_handle
         AND tc_np.expires_at > NOW()
      ),
      _cab_fci AS (
        SELECT fci.competitor_id
        FROM _cab_base b
        JOIN folder_competitor_items fci
          ON fci.workspace_id = ${wid}
         AND fci.competitor_id = b.competitor_id
         AND fci.is_active = TRUE
        WHERE b.competitor_id IS NOT NULL
          AND b.deleted_at IS NULL
          AND b.creator_profile_status = 'active'
        GROUP BY fci.competitor_id
      ),
      _cab_ww AS (
        SELECT ww.entity_key AS clean_handle
        FROM _cab_base b
        JOIN workspace_watchlist ww
          ON ww.workspace_id = ${wid}
         AND ww.entity_type = 'creator'
         AND ww.entity_key = b.clean_handle
        WHERE b.competitor_id IS NOT NULL
          AND b.deleted_at IS NULL
          AND b.creator_profile_status = 'active'
        GROUP BY ww.entity_key
      )
      SELECT
        b.clean_handle,
        (
          b.competitor_id IS NOT NULL
          AND b.deleted_at IS NULL
          AND b.creator_profile_status = 'active'
          AND (fci_agg.competitor_id IS NOT NULL OR ww_agg.clean_handle IS NOT NULL)
        ) AS has_creator_studio,
        (b.creator_profile_status = 'personal') AS creator_is_personal,
        (b.creator_profile_status = 'removed_404') AS creator_is_removed_404,
        b.creator_profile_status
      FROM _cab_base b
      LEFT JOIN _cab_fci fci_agg ON fci_agg.competitor_id = b.competitor_id
      LEFT JOIN _cab_ww ww_agg ON ww_agg.clean_handle = b.clean_handle
    ) _cab
  `);
}
