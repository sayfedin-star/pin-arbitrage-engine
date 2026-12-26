/**
 * src/modules/keywords/campaign-creators-surface-sql.mjs
 *
 * Layer-3 Acyclic Unified 5-Surface x 4-Column Campaign Creators Surface SQL Builders (`< 418 NL`, 0 SCCs).
 * Covers all 5 promoted campaign surfaces x all 4 pin creator attributions (`creator_username`,
 * `origin_creator_username`, `pinner_username`, `domain_official_username`), strictly excluding
 * raw `candidate_graph_nodes` and enforcing `workspace_dismissed_creators` anti-joins (`WS1 === WSN`).
 */

import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { assertSafeSqlColumn, assertSafeTableAlias, makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { buildCampaignFiveSurfacePinsSql } from '../workspaces/campaign-scope-sql.mjs';
import {
  buildFolderNotDismissedCreatorSql,
  buildTupleNotDismissedCreatorSql
} from '../workspaces/creator-dismissals-sql.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/settings-helpers.mjs';
import {
  creatorIsNonBusinessCachedSql,
  creatorIsPersonalProfileHandleSql
} from '../workspaces/entity-status-sql.mjs';
import { buildValidCreatorHandleWhereSql } from '../workspaces/creator-metrics-due-sql.mjs';

export function parseOptionalPositiveIntId(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
}

export function normalizePositiveIntIdArray(raw) {
  if (!Array.isArray(raw)) return null;
  return Array.from(new Set(raw.map(parseOptionalPositiveIntId).filter((n) => n !== null))).sort((a, b) => a - b);
}

/** Projects the 4 pin creator handle cols + `is_repin` once from `umpAlias` (0 TOAST/JSONB detoast). */
export function buildPinCreatorProjectedColsSql(sql, umpAlias = 'ump') {
  const u = assertSafeTableAlias(umpAlias);
  const raw = `${u}.creator_username, ${u}.origin_creator_username, ${u}.pinner_username, ${u}.is_repin, ${u}.domain_official_username`;
  return makeRawSqlFragment(sql, raw);
}

/**
 * Lightweight 4-col raw-handle-only UNNEST LATERAL (`(raw_username)`) for set/count consumers
 * (e.g. `discovered_creator_counts`) that do not need the 3 role booleans.
 */
export function buildPinCreatorRawHandlesLateralSql(sql, {
  umpAlias = 'ump',
  lateralAlias = 'h',
  projectedOfficialCol = null
} = {}) {
  const u = assertSafeTableAlias(umpAlias);
  const h = assertSafeTableAlias(lateralAlias);
  const officialCol = projectedOfficialCol ? assertSafeTableAlias(projectedOfficialCol) : 'domain_official_username';
  return makeRawSqlFragment(
    sql,
    `CROSS JOIN LATERAL UNNEST(ARRAY[${u}.creator_username, ${u}.origin_creator_username, ${u}.pinner_username, ${u}.${officialCol}]) AS ${h}(raw_username)`
  );
}

/**
 * Canonical 4-col role-aware pin-attribution LATERAL `(raw_username, is_origin_creator, is_saved_by_pinner, is_domain_owner)`.
 * Reads projected `domain_official_username` inline (0 `ump.metadata` TOAST detoast).
 */
export function buildPinCreatorHandlesLateralSql(sql, {
  umpAlias = 'ump',
  lateralAlias = 'h',
  projectedOfficialCol = null
} = {}) {
  const u = assertSafeTableAlias(umpAlias);
  const h = assertSafeTableAlias(lateralAlias);
  const officialCol = projectedOfficialCol ? assertSafeTableAlias(projectedOfficialCol) : 'domain_official_username';
  const originBlank = `NULLIF(BTRIM(COALESCE(${u}.origin_creator_username, '')), '') IS NULL`;
  const pinnerBlank = `NULLIF(BTRIM(COALESCE(${u}.pinner_username, '')), '') IS NULL`;
  const nonRepinFallbackOrigin = `(${originBlank} AND NOT COALESCE(${u}.is_repin, FALSE))`;
  const creatorNotOrigin = `LOWER(TRIM(BOTH FROM REPLACE(COALESCE(${u}.creator_username, ''), '@', ''))) <> LOWER(TRIM(BOTH FROM REPLACE(COALESCE(${u}.origin_creator_username, ''), '@', '')))`;
  const raw = `CROSS JOIN LATERAL (VALUES `
    + `(${u}.creator_username, ${nonRepinFallbackOrigin}, (${pinnerBlank} OR ${creatorNotOrigin}), FALSE), `
    + `(${u}.origin_creator_username, TRUE, FALSE, FALSE), `
    + `(${u}.pinner_username, ${nonRepinFallbackOrigin}, TRUE, FALSE), `
    + `(${u}.${officialCol}, FALSE, FALSE, TRUE)`
    + `) AS ${h}(raw_username, is_origin_creator, is_saved_by_pinner, is_domain_owner)`;
  return makeRawSqlFragment(sql, raw);
}

/** Provenance-preserving 5-surface `(workspace_id, folder_id, pin_id)` union preventing per-folder dismissal bleed. */
function buildWorkspaceActiveDiscoveryPinTuplesSql(sql, {
  workspaceId = null, folderId = null, includeWatchlistPins = true, activeKeywordsOnly = true, ignoredCteAlias = null
} = {}) {
  const wid = parseOptionalPositiveIntId(workspaceId);
  const fid = parseOptionalPositiveIntId(folderId);
  const ignRef = (ignoredCteAlias && wid !== null)
    ? makeRawSqlFragment(sql, assertSafeTableAlias(ignoredCteAlias))
    : null;
  const kfiActiveSql = activeKeywordsOnly ? sql`AND kfi.is_active = TRUE` : sql``;
  const fkNbActiveSql = activeKeywordsOnly ? sql`AND fk_nb.is_active = TRUE` : sql``;
  const wkActiveSql = activeKeywordsOnly ? sql`AND wk.is_active = TRUE` : sql``;
  const wwUnpausedSql = activeKeywordsOnly ? sql`AND COALESCE(ww.is_paused, FALSE) = FALSE` : sql``;

  const widCond = (col) => (wid !== null ? sql`AND ${makeRawSqlFragment(sql, col)} = ${wid}` : sql``);
  const fidCond = (col) => (fid !== null ? sql`AND ${makeRawSqlFragment(sql, col)} = ${fid}` : sql``);

  const notIgnoredSql = ignRef
    ? sql`NOT EXISTS (SELECT 1 FROM ${ignRef} kip WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`
    : (wid !== null
      ? sql`NOT EXISTS (SELECT 1 FROM ws_ignored_pins kip WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`
      : sql`NOT EXISTS (SELECT 1 FROM ws_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`);

  const notDism = (wsExpr, fidExpr, pinExpr) => {
    const pinRef = makeRawSqlFragment(sql, assertSafeSqlColumn(pinExpr));
    if (wid !== null && fid !== null) {
      return sql`NOT EXISTS (SELECT 1 FROM ws_dismissed_kw_pins cdp WHERE cdp.pin_id = ${pinRef})`;
    }
    const fidRef = makeRawSqlFragment(sql, assertSafeSqlColumn(fidExpr));
    if (wid !== null) {
      return sql`NOT EXISTS (SELECT 1 FROM ws_dismissed_kw_pins cdp WHERE cdp.folder_id = ${fidRef} AND cdp.pin_id = ${pinRef})`;
    }
    const wsRef = makeRawSqlFragment(sql, assertSafeSqlColumn(wsExpr));
    return sql`NOT EXISTS (SELECT 1 FROM ws_dismissed_kw_pins cdp WHERE cdp.workspace_id = ${wsRef} AND cdp.folder_id = ${fidRef} AND cdp.pin_id = ${pinRef})`;
  };

  const ignoredCteSql = ignRef
    ? sql``
    : (wid !== null
      ? sql`,
    ws_ignored_pins AS MATERIALIZED (
      SELECT kip.keyword_id, kip.pin_id
      FROM keyword_ignored_pins kip
      WHERE kip.workspace_id = ${wid}
    )`
      : sql`,
    ws_ignored_pins AS MATERIALIZED (
      SELECT kip.workspace_id, kip.keyword_id, kip.pin_id
      FROM keyword_ignored_pins kip
    )`);

  const dismissedCteBodySql = wid !== null
    ? sql`
      SELECT cdp.folder_id, cdp.pin_id
      FROM campaign_dismissed_pins cdp
      WHERE cdp.workspace_id = ${wid} ${fidCond('cdp.folder_id')}`
    : sql`
      SELECT cdp.workspace_id, cdp.folder_id, cdp.pin_id
      FROM campaign_dismissed_pins cdp
      WHERE TRUE ${fidCond('cdp.folder_id')}`;

  const unfolderedWkCteSql = fid === null
    ? sql`,
    _unfoldered_wk AS MATERIALIZED (
      SELECT wk.workspace_id, wk.keyword_id
      FROM workspace_keywords wk
      WHERE TRUE ${wkActiveSql} ${widCond('wk.workspace_id')}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_u
          WHERE kfi_u.workspace_id = wk.workspace_id AND kfi_u.keyword_id = wk.keyword_id
        )
    )`
    : sql``;

  const ctesSql = sql`
    _foldered_kw AS MATERIALIZED (
      SELECT kfi.workspace_id, kfi.folder_id, kfi.keyword_id, kfi.is_active, LOWER(tk.keyword) AS kw_lower
      FROM keyword_folder_items kfi
      JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
      WHERE TRUE ${widCond('kfi.workspace_id')} ${fidCond('kfi.folder_id')}
    ),
    ws_dismissed_kw_pins AS MATERIALIZED (
      ${dismissedCteBodySql}
    )${ignoredCteSql},
    _unfoldered_wnp AS MATERIALIZED (
      SELECT
        wnp.workspace_id,
        wnp.pin_id,
        wnp.source_keyword_id,
        CASE WHEN wnp.seed_query IS NOT NULL THEN LOWER(BTRIM(wnp.seed_query)) ELSE NULL END AS seed_kw,
        CASE WHEN wnp.metadata ? 'root_seed_query' THEN LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) ELSE NULL END AS root_kw,
        CASE WHEN wnp.crossover_blueprint ? 'primary_keyword' THEN LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) ELSE NULL END AS primary_kw
      FROM workspace_newborn_pins wnp
      WHERE wnp.stage <> 'discarded' AND wnp.folder_id IS NULL ${widCond('wnp.workspace_id')}
    )${unfolderedWkCteSql}`;

  const folderedSerpSql = sql`
    SELECT kfi.workspace_id, kfi.folder_id, ksp.pin_id
    FROM keyword_folder_items kfi
    JOIN keyword_serp_positions ksp
      ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id AND ksp.is_displaced = FALSE
    WHERE ${notIgnoredSql} ${kfiActiveSql} ${widCond('kfi.workspace_id')} ${fidCond('kfi.folder_id')} ${widCond('ksp.workspace_id')}
    UNION ALL
    SELECT kfi.workspace_id, kfi.folder_id, ksp.pin_id
    FROM keyword_folder_items kfi
    JOIN keyword_serp_positions ksp
      ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id AND ksp.is_displaced = TRUE
    WHERE ${notIgnoredSql} ${kfiActiveSql} ${widCond('kfi.workspace_id')} ${fidCond('kfi.folder_id')} ${widCond('ksp.workspace_id')}
      AND ${notDism('kfi.workspace_id', 'kfi.folder_id', 'ksp.pin_id')}`;

  const unfolderedSerpSql = fid === null
    ? sql`
        UNION ALL
        SELECT uwk.workspace_id, NULL::int AS folder_id, ksp.pin_id
        FROM _unfoldered_wk uwk
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = uwk.workspace_id AND ksp.keyword_id = uwk.keyword_id AND ksp.is_displaced = FALSE
        WHERE ${notIgnoredSql} ${widCond('ksp.workspace_id')}
        UNION ALL
        SELECT uwk.workspace_id, NULL::int AS folder_id, ksp.pin_id
        FROM _unfoldered_wk uwk
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = uwk.workspace_id AND ksp.keyword_id = uwk.keyword_id AND ksp.is_displaced = TRUE
        WHERE ${notIgnoredSql} ${widCond('ksp.workspace_id')}`
    : sql``;

  const trackedSql = sql`
    SELECT ctp.workspace_id, ctp.folder_id, ctp.pin_id
    FROM campaign_tracked_pins ctp
    WHERE ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn', 'related')
      ${widCond('ctp.workspace_id')} ${fidCond('ctp.folder_id')}
      AND ${notDism('ctp.workspace_id', 'ctp.folder_id', 'ctp.pin_id')}`;

  const directNewbornSql = sql`
    SELECT wnp.workspace_id, wnp.folder_id, wnp.pin_id
    FROM workspace_newborn_pins wnp
    WHERE wnp.stage <> 'discarded' AND wnp.folder_id IS NOT NULL
      ${widCond('wnp.workspace_id')} ${fidCond('wnp.folder_id')}
      AND ${notDism('wnp.workspace_id', 'wnp.folder_id', 'wnp.pin_id')}`;

  const matchedUnfolderedNewbornSql = sql`
    SELECT u.workspace_id, fk_nb.folder_id, u.pin_id
    FROM _unfoldered_wnp u
    JOIN _foldered_kw fk_nb
      ON fk_nb.workspace_id = u.workspace_id ${fkNbActiveSql} AND fk_nb.keyword_id = u.source_keyword_id
    WHERE ${notDism('u.workspace_id', 'fk_nb.folder_id', 'u.pin_id')}
    UNION ALL
    SELECT u.workspace_id, fk_nb.folder_id, u.pin_id
    FROM _unfoldered_wnp u
    CROSS JOIN LATERAL (
      SELECT DISTINCT q.kw FROM (VALUES (u.seed_kw), (u.root_kw), (u.primary_kw)) AS q(kw)
      WHERE q.kw IS NOT NULL
    ) wq
    JOIN _foldered_kw fk_nb
      ON fk_nb.workspace_id = u.workspace_id ${fkNbActiveSql} AND fk_nb.kw_lower = wq.kw
    WHERE ${notDism('u.workspace_id', 'fk_nb.folder_id', 'u.pin_id')}`;

  const unmatchedUnfolderedNewbornSql = fid === null
    ? sql`
        UNION ALL
        SELECT u.workspace_id, NULL::int AS folder_id, u.pin_id
        FROM _unfoldered_wnp u
        WHERE NOT EXISTS (
            SELECT 1 FROM _foldered_kw fk1
            WHERE fk1.workspace_id = u.workspace_id AND fk1.keyword_id = u.source_keyword_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM _foldered_kw fk2
            WHERE fk2.workspace_id = u.workspace_id AND fk2.kw_lower = u.seed_kw
          )
          AND NOT EXISTS (
            SELECT 1 FROM _foldered_kw fk3
            WHERE fk3.workspace_id = u.workspace_id AND fk3.kw_lower = u.root_kw
          )
          AND NOT EXISTS (
            SELECT 1 FROM _foldered_kw fk4
            WHERE fk4.workspace_id = u.workspace_id AND fk4.kw_lower = u.primary_kw
          )`
    : sql``;

  const watchlistSql = includeWatchlistPins
    ? sql`
        UNION ALL
        SELECT ww.workspace_id, ww.added_from_folder_id AS folder_id, ww.entity_key AS pin_id
        FROM workspace_watchlist ww
        WHERE ww.entity_type = 'pin' ${wwUnpausedSql} ${widCond('ww.workspace_id')} ${fidCond('ww.added_from_folder_id')}`
    : sql``;

  return {
    ctesSql,
    tuplesSql: sql`${folderedSerpSql} ${unfolderedSerpSql} UNION ALL ${trackedSql} UNION ALL ${directNewbornSql} UNION ALL ${matchedUnfolderedNewbornSql} ${unmatchedUnfolderedNewbornSql} ${watchlistSql}`
  };
}

/** Unified 5x4 discovery handle query (`SELECT DISTINCT username`) shared by Stage 4, Prong 1, and orphan reaper. */
export function buildActiveNonDismissedDiscoveryHandlesSql(sql, {
  workspaceId = null, folderId = null, includeWatchlistPins = true, activeKeywordsOnly = true,
  ignoredCteAlias = null, distinct = true
} = {}) {
  const { ctesSql, tuplesSql } = buildWorkspaceActiveDiscoveryPinTuplesSql(sql, {
    workspaceId, folderId, includeWatchlistPins, activeKeywordsOnly, ignoredCteAlias
  });
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const pinHandlesSql = buildPinCreatorHandlesLateralSql(sql, { umpAlias: 'ump', lateralAlias: 'h' });
  const notDismissedSql = buildTupleNotDismissedCreatorSql(sql, {
    workspaceIdExpr: 'dp.workspace_id', folderIdExpr: 'dp.folder_id', usernameExpr: 'h_norm.username', alias: 'wdc'
  });

  if (distinct === false) {
    return sql`
      WITH ${ctesSql}
      SELECT h_norm.username
      FROM (${tuplesSql}) dp
      JOIN universal_master_pins ump ON ump.pin_id = dp.pin_id
      ${pinHandlesSql}
      CROSS JOIN LATERAL (
        SELECT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(h.raw_username, ''), '@', ''))) AS username
      ) h_norm
      WHERE dp.pin_id IS NOT NULL
        AND ${livePinSql}
        AND h.raw_username IS NOT NULL AND BTRIM(h.raw_username) <> ''
        AND h_norm.username <> ''
        AND ${notDismissedSql}
    `;
  }

  return sql`
    WITH ${ctesSql}
    SELECT DISTINCT h_norm.username
    FROM (
      SELECT DISTINCT sp.workspace_id, sp.folder_id, sp.pin_id
      FROM (${tuplesSql}) sp
      WHERE sp.pin_id IS NOT NULL
    ) dp
    JOIN universal_master_pins ump ON ump.pin_id = dp.pin_id
    ${pinHandlesSql}
    CROSS JOIN LATERAL (
      SELECT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(h.raw_username, ''), '@', ''))) AS username
    ) h_norm
    WHERE ${livePinSql}
      AND h.raw_username IS NOT NULL AND BTRIM(h.raw_username) <> ''
      AND h_norm.username <> ''
      AND ${notDismissedSql}
  `;
}

/** Forward 5-surface x 4-col candidate handles for one folder (enforcing dismissals + personal exclusion). */
export function buildFolderFiveSurfaceCreatorHandlesSql(sql, {
  workspaceId,
  folderId,
  keywordId = null,
  excludedHandles = [],
  excludeExistingProfiles = false
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fid = parseOptionalPositiveIntId(folderId);
  const kid = parseOptionalPositiveIntId(keywordId);
  if (!fid) return sql`SELECT NULL::text AS username WHERE FALSE`;

  const cleanExcluded = Array.from(new Set(
    (Array.isArray(excludedHandles) ? excludedHandles : []).map((h) => normalizePinterestUsername(h)).filter(Boolean)
  )).sort();
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const pinHandlesSql = buildPinCreatorHandlesLateralSql(sql, { umpAlias: 'ump', lateralAlias: 'h' });
  const surfacePinsSql = buildCampaignFiveSurfacePinsSql(sql, { foldersCteAlias: 'target_folder', keywordIds: kid ? [kid] : null });
  const validHandleSql = buildValidCreatorHandleWhereSql(sql, 'ch.username');
  const nonBusinessSql = creatorIsNonBusinessCachedSql(sql, { handleExpr: 'ch.username' });
  const personalProfileSql = creatorIsPersonalProfileHandleSql(sql, { handleExpr: 'ch.username' });
  const notDismissedSql = buildFolderNotDismissedCreatorSql(sql, {
    workspaceId: wid, folderId: fid, usernameExpr: 'ch.username', alias: 'wdc'
  });
  const notExistingSql = excludeExistingProfiles
    ? sql`AND NOT EXISTS (SELECT 1 FROM competitor_profiles cp_ex WHERE cp_ex.username = ch.username)`
    : sql``;
  const excludedPredSql = cleanExcluded.length > 0
    ? sql`AND NOT (ch.username = ANY(${cleanExcluded}::text[]))`
    : sql``;

  return sql`
    WITH target_folder AS MATERIALIZED (
      SELECT ${fid}::int AS folder_id, ${wid}::int AS workspace_id
    ),
    distinct_surface_pins AS MATERIALIZED (
      SELECT DISTINCT sp.pin_id FROM (${surfacePinsSql}) sp
    ),
    candidate_handles AS (
      SELECT DISTINCT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(h.raw_username, ''), '@', ''))) AS username
      FROM distinct_surface_pins dsp
      JOIN universal_master_pins ump ON ump.pin_id = dsp.pin_id
      ${pinHandlesSql}
      WHERE ${livePinSql}
        AND h.raw_username IS NOT NULL AND BTRIM(h.raw_username) <> ''
    )
    SELECT ch.username
    FROM candidate_handles ch
    WHERE ch.username <> ''
      AND ${validHandleSql}
      AND ${notDismissedSql}
      ${excludedPredSql}
      ${notExistingSql}
      AND NOT COALESCE(${nonBusinessSql}, FALSE)
      AND NOT ${personalProfileSql}
  `;
}
