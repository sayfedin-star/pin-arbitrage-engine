/**
 * src/modules/keywords/campaign-creators-surface-sql.mjs
 *
 * Layer-3 Acyclic Unified 5-Surface x 4-Column Campaign Creators Surface SQL Builders (`< 418 NL`, 0 SCCs).
 * Covers all 5 promoted campaign surfaces x all 4 pin creator attributions (`creator_username`,
 * `origin_creator_username`, `pinner_username`, `metadata->'domain_official_user'`), strictly excluding
 * raw `candidate_graph_nodes` and enforcing `workspace_dismissed_creators` anti-joins (`WS1 === WSN`).
 */

import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { assertSafeTableAlias, makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import {
  buildFolderNotDismissedCreatorSql,
  buildTupleNotDismissedCreatorSql
} from '../workspaces/creator-dismissals-sql.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/settings-helpers.mjs';
import {
  creatorIsNonBusinessCachedSql,
  creatorIsPersonalProfileHandleSql
} from '../workspaces/entity-status-sql.mjs';
import { buildValidCreatorHandleWhereSql } from '../fanout/creator-metrics-due-sql.mjs';

export function parseOptionalPositiveIntId(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
}

export function normalizePositiveIntIdArray(raw) {
  if (!Array.isArray(raw)) return null;
  return Array.from(new Set(raw.map(parseOptionalPositiveIntId).filter((n) => n !== null))).sort((a, b) => a - b);
}

/** Projects the 4 pin creator handle cols + `is_repin` once from `umpAlias` for reuse in pre-projected CTEs. */
export function buildPinCreatorProjectedColsSql(sql, umpAlias = 'ump') {
  const u = assertSafeTableAlias(umpAlias);
  const raw = `${u}.creator_username, ${u}.origin_creator_username, ${u}.pinner_username, ${u}.is_repin, `
    + `CASE WHEN jsonb_typeof(${u}.metadata->'domain_official_user') = 'object' `
    + `THEN ${u}.metadata->'domain_official_user'->>'username' ELSE NULL END AS domain_official_username`;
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
  const officialCol = projectedOfficialCol ? assertSafeTableAlias(projectedOfficialCol) : null;
  const domainOwnerExpr = officialCol
    ? `${u}.${officialCol}`
    : `CASE WHEN jsonb_typeof(${u}.metadata->'domain_official_user') = 'object' THEN ${u}.metadata->'domain_official_user'->>'username' ELSE NULL END`;
  return makeRawSqlFragment(
    sql,
    `CROSS JOIN LATERAL UNNEST(ARRAY[${u}.creator_username, ${u}.origin_creator_username, ${u}.pinner_username, ${domainOwnerExpr}]) AS ${h}(raw_username)`
  );
}

/**
 * Canonical 4-col role-aware pin-attribution LATERAL `(raw_username, is_origin_creator, is_saved_by_pinner, is_domain_owner)`.
 * Pass `projectedOfficialCol` when reading from a CTE projected via `buildPinCreatorProjectedColsSql`.
 */
export function buildPinCreatorHandlesLateralSql(sql, {
  umpAlias = 'ump',
  lateralAlias = 'h',
  projectedOfficialCol = null
} = {}) {
  const u = assertSafeTableAlias(umpAlias);
  const h = assertSafeTableAlias(lateralAlias);
  const officialCol = projectedOfficialCol ? assertSafeTableAlias(projectedOfficialCol) : null;
  const originBlank = `NULLIF(BTRIM(COALESCE(${u}.origin_creator_username, '')), '') IS NULL`;
  const pinnerBlank = `NULLIF(BTRIM(COALESCE(${u}.pinner_username, '')), '') IS NULL`;
  const nonRepinFallbackOrigin = `(${originBlank} AND NOT COALESCE(${u}.is_repin, FALSE))`;
  const creatorNotOrigin = `LOWER(TRIM(BOTH FROM REPLACE(COALESCE(${u}.creator_username, ''), '@', ''))) <> LOWER(TRIM(BOTH FROM REPLACE(COALESCE(${u}.origin_creator_username, ''), '@', '')))`;
  const domainOwnerExpr = officialCol
    ? `${u}.${officialCol}`
    : `CASE WHEN jsonb_typeof(${u}.metadata->'domain_official_user') = 'object' THEN ${u}.metadata->'domain_official_user'->>'username' ELSE NULL END`;
  const raw = `CROSS JOIN LATERAL (VALUES `
    + `(${u}.creator_username, ${nonRepinFallbackOrigin}, (${pinnerBlank} OR ${creatorNotOrigin}), FALSE), `
    + `(${u}.origin_creator_username, TRUE, FALSE, FALSE), `
    + `(${u}.pinner_username, ${nonRepinFallbackOrigin}, TRUE, FALSE), `
    + `(${domainOwnerExpr}, FALSE, FALSE, TRUE)`
    + `) AS ${h}(raw_username, is_origin_creator, is_saved_by_pinner, is_domain_owner)`;
  return makeRawSqlFragment(sql, raw);
}

function buildNewbornKeywordMatchSql(sql, kfiAlias, tkAlias) {
  const kfi = makeRawSqlFragment(sql, assertSafeTableAlias(kfiAlias));
  const tk = makeRawSqlFragment(sql, assertSafeTableAlias(tkAlias));
  return sql`(
    (wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = ${kfi}.keyword_id)
    OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(${tk}.keyword))
    OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(${tk}.keyword))
    OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = LOWER(${tk}.keyword))
  )`;
}

function notDismissedCampaignPinSql(sql, wsExpr, fidExpr, pinExpr) {
  const ws = makeRawSqlFragment(sql, wsExpr);
  const fid = makeRawSqlFragment(sql, fidExpr);
  const pin = makeRawSqlFragment(sql, pinExpr);
  return sql`NOT EXISTS (SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp.workspace_id = ${ws} AND cdp.folder_id = ${fid} AND cdp.pin_id = ${pin})`;
}

/** Forward index-driven 5-surface `(folder_id, workspace_id, pin_id)` UNION ALL (0 `candidate_graph_nodes`). */
export function buildCampaignFiveSurfacePinsSql(sql, { foldersCteAlias = 'eligible_folders', keywordIds = null } = {}) {
  const ef = assertSafeTableAlias(foldersCteAlias);
  const efRef = makeRawSqlFragment(sql, ef);
  const cleanKwIds = normalizePositiveIntIdArray(keywordIds);
  const hasKwNarrow = Boolean(cleanKwIds && cleanKwIds.length > 0);
  const kwFilterSql = hasKwNarrow ? sql`AND kfi.keyword_id = ANY(${cleanKwIds}::int[])` : sql``;
  const nbKwFilterSql = hasKwNarrow ? sql`AND kfi_nb.keyword_id = ANY(${cleanKwIds}::int[])` : sql``;
  const nbMatchSql = buildNewbornKeywordMatchSql(sql, 'kfi_nb', 'tk_nb');
  const notIgnoredKspSql = sql`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;
  const notDismKspSql = notDismissedCampaignPinSql(sql, `${ef}.workspace_id`, `${ef}.folder_id`, 'ksp.pin_id');
  const notDismWnpSql = notDismissedCampaignPinSql(sql, `${ef}.workspace_id`, `${ef}.folder_id`, 'wnp.pin_id');
  const notDismCtpSql = notDismissedCampaignPinSql(sql, `${ef}.workspace_id`, `${ef}.folder_id`, 'ctp.pin_id');
  const directNbKwFilterSql = hasKwNarrow
    ? sql`AND (
        wnp.source_keyword_id = ANY(${cleanKwIds}::int[])
        OR (
          wnp.source_keyword_id IS NULL
          AND EXISTS (
            SELECT 1 FROM keyword_folder_items kfi_nb3
            JOIN tracked_keywords tk_nb3 ON tk_nb3.id = kfi_nb3.keyword_id
            WHERE kfi_nb3.folder_id = ${efRef}.folder_id AND kfi_nb3.workspace_id = ${efRef}.workspace_id
              AND kfi_nb3.is_active = TRUE AND kfi_nb3.keyword_id = ANY(${cleanKwIds}::int[])
              AND (
                (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(tk_nb3.keyword))
                OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(tk_nb3.keyword))
                OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = LOWER(tk_nb3.keyword))
              )
          )
        )
      )`
    : sql``;
  const ctpKwFilterSql = hasKwNarrow
    ? sql`AND (
        EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_ctp
          JOIN tracked_keywords tk_ctp ON tk_ctp.id = kfi_ctp.keyword_id
          WHERE kfi_ctp.folder_id = ${efRef}.folder_id AND kfi_ctp.workspace_id = ${efRef}.workspace_id
            AND kfi_ctp.is_active = TRUE AND kfi_ctp.keyword_id = ANY(${cleanKwIds}::int[])
            AND (
              (ctp.seed_query IS NOT NULL AND LOWER(BTRIM(ctp.seed_query)) = LOWER(tk_ctp.keyword))
              OR (NULLIF(BTRIM(ctp.source_ref), '') IS NOT NULL AND LOWER(BTRIM(ctp.source_ref)) = LOWER(tk_ctp.keyword))
            )
        )
        OR EXISTS (
          SELECT 1 FROM keyword_serp_positions ksp_ctp
          WHERE ksp_ctp.workspace_id = ${efRef}.workspace_id AND ksp_ctp.keyword_id = ANY(${cleanKwIds}::int[])
            AND (ksp_ctp.pin_id = ctp.pin_id OR (NULLIF(BTRIM(ctp.source_ref), '') IS NOT NULL AND ksp_ctp.pin_id = ctp.source_ref))
        )
      )`
    : sql``;

  return sql`
    SELECT ${efRef}.folder_id, ${efRef}.workspace_id, ksp.pin_id
    FROM ${efRef}
    JOIN keyword_folder_items kfi
      ON kfi.folder_id = ${efRef}.folder_id AND kfi.workspace_id = ${efRef}.workspace_id AND kfi.is_active = TRUE
    JOIN keyword_serp_positions ksp
      ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
     AND ksp.is_displaced IS FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
    WHERE ${notIgnoredKspSql} ${kwFilterSql}
    UNION ALL
    SELECT ${efRef}.folder_id, ${efRef}.workspace_id, ksp.pin_id
    FROM ${efRef}
    JOIN keyword_folder_items kfi
      ON kfi.folder_id = ${efRef}.folder_id AND kfi.workspace_id = ${efRef}.workspace_id AND kfi.is_active = TRUE
    JOIN keyword_serp_positions ksp
      ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id AND ksp.is_displaced = TRUE
    WHERE ${notIgnoredKspSql} AND ${notDismKspSql} ${kwFilterSql}
    UNION ALL
    SELECT ${efRef}.folder_id, ${efRef}.workspace_id, wnp.pin_id
    FROM ${efRef}
    JOIN workspace_newborn_pins wnp
      ON wnp.workspace_id = ${efRef}.workspace_id AND wnp.folder_id = ${efRef}.folder_id AND wnp.stage <> 'discarded'
    WHERE ${notDismWnpSql} ${directNbKwFilterSql}
    UNION ALL
    SELECT ${efRef}.folder_id, ${efRef}.workspace_id, wnp.pin_id
    FROM ${efRef}
    JOIN workspace_newborn_pins wnp
      ON wnp.workspace_id = ${efRef}.workspace_id AND wnp.folder_id IS NULL AND wnp.stage <> 'discarded'
    WHERE EXISTS (
        SELECT 1 FROM keyword_folder_items kfi_nb
        JOIN tracked_keywords tk_nb ON tk_nb.id = kfi_nb.keyword_id
        WHERE kfi_nb.folder_id = ${efRef}.folder_id AND kfi_nb.workspace_id = ${efRef}.workspace_id AND kfi_nb.is_active = TRUE
          ${nbKwFilterSql} AND ${nbMatchSql}
      ) AND ${notDismWnpSql}
    UNION ALL
    SELECT ${efRef}.folder_id, ${efRef}.workspace_id, ctp.pin_id
    FROM ${efRef}
    JOIN campaign_tracked_pins ctp
      ON ctp.workspace_id = ${efRef}.workspace_id AND ctp.folder_id = ${efRef}.folder_id
     AND ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn', 'related')
    WHERE ${notDismCtpSql} ${ctpKwFilterSql}
  `;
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
  const kfiNbActiveSql = activeKeywordsOnly ? sql`AND kfi_nb.is_active = TRUE` : sql``;
  const wkActiveSql = activeKeywordsOnly ? sql`AND wk.is_active = TRUE` : sql``;
  const wwUnpausedSql = activeKeywordsOnly ? sql`AND COALESCE(ww.is_paused, FALSE) = FALSE` : sql``;
  const notIgnoredSql = ignRef
    ? sql`NOT EXISTS (SELECT 1 FROM ${ignRef} kip WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`
    : sql`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;

  const widCond = (col) => (wid !== null ? sql`AND ${makeRawSqlFragment(sql, col)} = ${wid}` : sql``);
  const fidCond = (col) => (fid !== null ? sql`AND ${makeRawSqlFragment(sql, col)} = ${fid}` : sql``);
  const nbMatchSql = buildNewbornKeywordMatchSql(sql, 'kfi_nb', 'tk_nb');
  const nbUnmatchedSql = buildNewbornKeywordMatchSql(sql, 'kfi_nb2', 'tk_nb2');

  const folderedSerpSql = sql`
    SELECT kfi.workspace_id, kfi.folder_id, ksp.pin_id
    FROM keyword_folder_items kfi
    JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
    JOIN keyword_serp_positions ksp ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
    WHERE ${notIgnoredSql} ${kfiActiveSql} ${widCond('kfi.workspace_id')} ${fidCond('kfi.folder_id')}
      AND (
        (ksp.is_displaced IS FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1))
        OR (ksp.is_displaced = TRUE AND ${notDismissedCampaignPinSql(sql, 'kfi.workspace_id', 'kfi.folder_id', 'ksp.pin_id')})
      )`;

  const unfolderedSerpSql = fid === null
    ? sql`
        UNION ALL
        SELECT wk.workspace_id, NULL::int AS folder_id, ksp.pin_id
        FROM workspace_keywords wk
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = wk.workspace_id AND ksp.keyword_id = wk.keyword_id
        WHERE ${notIgnoredSql} ${wkActiveSql} ${widCond('wk.workspace_id')}
          AND ((ksp.is_displaced IS FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) OR ksp.is_displaced = TRUE)
          AND NOT EXISTS (
            SELECT 1 FROM keyword_folder_items kfi_u
            JOIN keyword_folders kf_u ON kf_u.id = kfi_u.folder_id AND kf_u.workspace_id = kfi_u.workspace_id
            WHERE kfi_u.workspace_id = wk.workspace_id AND kfi_u.keyword_id = wk.keyword_id
          )`
    : sql``;

  const trackedSql = sql`
    SELECT ctp.workspace_id, ctp.folder_id, ctp.pin_id
    FROM campaign_tracked_pins ctp
    WHERE ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn', 'related')
      ${widCond('ctp.workspace_id')} ${fidCond('ctp.folder_id')}
      AND ${notDismissedCampaignPinSql(sql, 'ctp.workspace_id', 'ctp.folder_id', 'ctp.pin_id')}`;

  const directNewbornSql = sql`
    SELECT wnp.workspace_id, wnp.folder_id, wnp.pin_id
    FROM workspace_newborn_pins wnp
    WHERE wnp.stage <> 'discarded' AND wnp.folder_id IS NOT NULL
      ${widCond('wnp.workspace_id')} ${fidCond('wnp.folder_id')}
      AND ${notDismissedCampaignPinSql(sql, 'wnp.workspace_id', 'wnp.folder_id', 'wnp.pin_id')}`;

  const matchedUnfolderedNewbornSql = sql`
    SELECT wnp.workspace_id, kfi_nb.folder_id, wnp.pin_id
    FROM workspace_newborn_pins wnp
    JOIN keyword_folder_items kfi_nb
      ON kfi_nb.workspace_id = wnp.workspace_id ${kfiNbActiveSql} ${fidCond('kfi_nb.folder_id')}
    JOIN keyword_folders kf_nb ON kf_nb.id = kfi_nb.folder_id AND kf_nb.workspace_id = kfi_nb.workspace_id
    JOIN tracked_keywords tk_nb ON tk_nb.id = kfi_nb.keyword_id
    WHERE wnp.stage <> 'discarded' AND wnp.folder_id IS NULL ${widCond('wnp.workspace_id')}
      AND ${nbMatchSql}
      AND ${notDismissedCampaignPinSql(sql, 'wnp.workspace_id', 'kfi_nb.folder_id', 'wnp.pin_id')}`;

  const unmatchedUnfolderedNewbornSql = fid === null
    ? sql`
        UNION ALL
        SELECT wnp.workspace_id, NULL::int AS folder_id, wnp.pin_id
        FROM workspace_newborn_pins wnp
        WHERE wnp.stage <> 'discarded' AND wnp.folder_id IS NULL ${widCond('wnp.workspace_id')}
          AND NOT EXISTS (
            SELECT 1 FROM keyword_folder_items kfi_nb2
            JOIN keyword_folders kf_nb2 ON kf_nb2.id = kfi_nb2.folder_id AND kf_nb2.workspace_id = kfi_nb2.workspace_id
            JOIN tracked_keywords tk_nb2 ON tk_nb2.id = kfi_nb2.keyword_id
            WHERE kfi_nb2.workspace_id = wnp.workspace_id AND ${nbUnmatchedSql}
          )`
    : sql``;

  const watchlistSql = includeWatchlistPins
    ? sql`
        UNION ALL
        SELECT ww.workspace_id, ww.added_from_folder_id AS folder_id, ww.entity_key AS pin_id
        FROM workspace_watchlist ww
        WHERE ww.entity_type = 'pin' ${wwUnpausedSql} ${widCond('ww.workspace_id')} ${fidCond('ww.added_from_folder_id')}`
    : sql``;

  return sql`${folderedSerpSql} ${unfolderedSerpSql} UNION ALL ${trackedSql} UNION ALL ${directNewbornSql} UNION ALL ${matchedUnfolderedNewbornSql} ${unmatchedUnfolderedNewbornSql} ${watchlistSql}`;
}

/** Unified 5x4 discovery handle query (`SELECT DISTINCT username`) shared by Stage 4, Prong 1, and orphan reaper. */
export function buildActiveNonDismissedDiscoveryHandlesSql(sql, {
  workspaceId = null, folderId = null, includeWatchlistPins = true, activeKeywordsOnly = true,
  ignoredCteAlias = null, distinct = true
} = {}) {
  const pinTuplesSql = buildWorkspaceActiveDiscoveryPinTuplesSql(sql, {
    workspaceId, folderId, includeWatchlistPins, activeKeywordsOnly, ignoredCteAlias
  });
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const pinHandlesSql = buildPinCreatorHandlesLateralSql(sql, { umpAlias: 'ump', lateralAlias: 'h' });
  const notDismissedSql = buildTupleNotDismissedCreatorSql(sql, {
    workspaceIdExpr: 'dp.workspace_id', folderIdExpr: 'dp.folder_id', usernameExpr: 'h_norm.username', alias: 'wdc'
  });

  if (distinct === false) {
    return sql`
      SELECT h_norm.username
      FROM (${pinTuplesSql}) dp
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
    SELECT DISTINCT h_norm.username
    FROM (
      SELECT DISTINCT sp.workspace_id, sp.folder_id, sp.pin_id
      FROM (${pinTuplesSql}) sp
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
