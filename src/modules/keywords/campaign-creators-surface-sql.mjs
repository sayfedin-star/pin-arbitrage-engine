/**
 * src/modules/keywords/campaign-creators-surface-sql.mjs
 *
 * Layer-3 Acyclic Unified 5-Surface x 3-Column Campaign Creators Surface SQL Builders (`<= 418 NL`, 0 SCCs).
 * - Covers ALL 5 promoted campaign surfaces (`active_serp`, `displaced_vault`, `newborn`,
 *   `tracked`, promoted `related` via `campaign_tracked_pins`) x ALL 3 pin creator columns
 *   (`creator_username`, `origin_creator_username`, `pinner_username`).
 * - Strictly EXCLUDES raw unpromoted `candidate_graph_nodes` and NEVER auto-links
 *   `domain_official_user` into `folder_competitor_items`.
 * - Guarantees forward index-driven plans (surface pin IDs -> PK lookup into
 *   `universal_master_pins` -> normalized handle -> `competitor_profiles.username` index)
 *   with ZERO sequential scans on `universal_master_pins` and full `WS1 === WSN` symmetry.
 */

import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { assertSafeTableAlias, makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/settings-helpers.mjs';
import { creatorIsNonBusinessCachedSql } from '../workspaces/entity-status-sql.mjs';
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

/**
 * Emits a `CROSS JOIN LATERAL (VALUES ...)` extracting all 3 canonical pin creator columns
 * (`creator_username`, `origin_creator_username`, `pinner_username`) from an already-PK-joined
 * `universal_master_pins` alias. Optional `includeDomainOfficialUser: true` is reserved strictly
 * for Stage 4 profile telemetry hydration (never for `folder_competitor_items` auto-linking).
 */
export function buildPinCreatorHandlesLateralSql(sql, {
  umpAlias = 'ump',
  lateralAlias = 'h',
  includeDomainOfficialUser = false
} = {}) {
  const u = assertSafeTableAlias(umpAlias);
  const h = assertSafeTableAlias(lateralAlias);
  const raw = includeDomainOfficialUser
    ? `CROSS JOIN LATERAL (VALUES (${u}.creator_username), (${u}.origin_creator_username), (${u}.pinner_username), (CASE WHEN jsonb_typeof(${u}.metadata->'domain_official_user') = 'object' THEN ${u}.metadata->'domain_official_user'->>'username' ELSE NULL END)) AS ${h}(raw_username)`
    : `CROSS JOIN LATERAL (VALUES (${u}.creator_username), (${u}.origin_creator_username), (${u}.pinner_username)) AS ${h}(raw_username)`;
  return makeRawSqlFragment(sql, raw);
}

/**
 * Emits a forward index-driven 5-surface `(folder_id, workspace_id, pin_id)` UNION ALL over a
 * folder CTE (`foldersCteAlias`, projecting `folder_id, workspace_id`) across all 5 promoted
 * campaign surfaces (`active_serp`, `displaced_vault`, `newborn` direct+unfoldered, `tracked`,
 * and promoted `related` in `campaign_tracked_pins`) with zero `candidate_graph_nodes` scans.
 */
export function buildCampaignFiveSurfacePinsSql(sql, {
  foldersCteAlias = 'eligible_folders',
  keywordIds = null
} = {}) {
  const ef = assertSafeTableAlias(foldersCteAlias);
  const efRef = makeRawSqlFragment(sql, ef);
  const cleanKwIds = normalizePositiveIntIdArray(keywordIds);
  const hasKwNarrow = Boolean(cleanKwIds && cleanKwIds.length > 0);
  const kwFilterSql = hasKwNarrow ? sql`AND kfi.keyword_id = ANY(${cleanKwIds}::int[])` : sql``;
  const nbKwFilterSql = hasKwNarrow ? sql`AND kfi_nb.keyword_id = ANY(${cleanKwIds}::int[])` : sql``;
  const directNbKwFilterSql = hasKwNarrow
    ? sql`AND (
        wnp.source_keyword_id = ANY(${cleanKwIds}::int[])
        OR (
          wnp.source_keyword_id IS NULL
          AND EXISTS (
            SELECT 1
            FROM keyword_folder_items kfi_nb3
            JOIN tracked_keywords tk_nb3 ON tk_nb3.id = kfi_nb3.keyword_id
            WHERE kfi_nb3.folder_id = ${efRef}.folder_id
              AND kfi_nb3.workspace_id = ${efRef}.workspace_id
              AND kfi_nb3.is_active = TRUE
              AND kfi_nb3.keyword_id = ANY(${cleanKwIds}::int[])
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
          SELECT 1
          FROM keyword_folder_items kfi_ctp
          JOIN tracked_keywords tk_ctp ON tk_ctp.id = kfi_ctp.keyword_id
          WHERE kfi_ctp.folder_id = ${efRef}.folder_id
            AND kfi_ctp.workspace_id = ${efRef}.workspace_id
            AND kfi_ctp.is_active = TRUE
            AND kfi_ctp.keyword_id = ANY(${cleanKwIds}::int[])
            AND (
              (ctp.seed_query IS NOT NULL AND LOWER(BTRIM(ctp.seed_query)) = LOWER(tk_ctp.keyword))
              OR (NULLIF(BTRIM(ctp.source_ref), '') IS NOT NULL AND LOWER(BTRIM(ctp.source_ref)) = LOWER(tk_ctp.keyword))
            )
        )
        OR EXISTS (
          SELECT 1
          FROM keyword_serp_positions ksp_ctp
          WHERE ksp_ctp.workspace_id = ${efRef}.workspace_id
            AND ksp_ctp.keyword_id = ANY(${cleanKwIds}::int[])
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
    WHERE NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
      ) ${kwFilterSql}
    UNION ALL
    SELECT ${efRef}.folder_id, ${efRef}.workspace_id, ksp.pin_id
    FROM ${efRef}
    JOIN keyword_folder_items kfi
      ON kfi.folder_id = ${efRef}.folder_id AND kfi.workspace_id = ${efRef}.workspace_id AND kfi.is_active = TRUE
    JOIN keyword_serp_positions ksp
      ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id AND ksp.is_displaced = TRUE
    WHERE NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM campaign_dismissed_pins cdp
        WHERE cdp.workspace_id = ${efRef}.workspace_id AND cdp.folder_id = ${efRef}.folder_id AND cdp.pin_id = ksp.pin_id
      ) ${kwFilterSql}
    UNION ALL
    SELECT ${efRef}.folder_id, ${efRef}.workspace_id, wnp.pin_id
    FROM ${efRef}
    JOIN workspace_newborn_pins wnp
      ON wnp.workspace_id = ${efRef}.workspace_id AND wnp.folder_id = ${efRef}.folder_id AND wnp.stage <> 'discarded'
    WHERE NOT EXISTS (
      SELECT 1 FROM campaign_dismissed_pins cdp
      WHERE cdp.workspace_id = ${efRef}.workspace_id AND cdp.folder_id = ${efRef}.folder_id AND cdp.pin_id = wnp.pin_id
    ) ${directNbKwFilterSql}
    UNION ALL
    SELECT ${efRef}.folder_id, ${efRef}.workspace_id, wnp.pin_id
    FROM ${efRef}
    JOIN workspace_newborn_pins wnp
      ON wnp.workspace_id = ${efRef}.workspace_id AND wnp.folder_id IS NULL AND wnp.stage <> 'discarded'
    WHERE EXISTS (
        SELECT 1
        FROM keyword_folder_items kfi_nb
        JOIN tracked_keywords tk_nb ON tk_nb.id = kfi_nb.keyword_id
        WHERE kfi_nb.folder_id = ${efRef}.folder_id AND kfi_nb.workspace_id = ${efRef}.workspace_id AND kfi_nb.is_active = TRUE
          ${nbKwFilterSql}
          AND (
            (wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = kfi_nb.keyword_id)
            OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(tk_nb.keyword))
            OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(tk_nb.keyword))
            OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = LOWER(tk_nb.keyword))
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM campaign_dismissed_pins cdp
        WHERE cdp.workspace_id = ${efRef}.workspace_id AND cdp.folder_id = ${efRef}.folder_id AND cdp.pin_id = wnp.pin_id
      )
    UNION ALL
    SELECT ${efRef}.folder_id, ${efRef}.workspace_id, ctp.pin_id
    FROM ${efRef}
    JOIN campaign_tracked_pins ctp
      ON ctp.workspace_id = ${efRef}.workspace_id AND ctp.folder_id = ${efRef}.folder_id
     AND ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn', 'related')
    WHERE NOT EXISTS (
      SELECT 1 FROM campaign_dismissed_pins cdp
      WHERE cdp.workspace_id = ${efRef}.workspace_id AND cdp.folder_id = ${efRef}.folder_id AND cdp.pin_id = ctp.pin_id
    ) ${ctpKwFilterSql}
  `;
}

/**
 * Forward index-driven 5-surface workspace/folder/global discovery pin-ID union (`SELECT pin_id`)
 * shared 1:1 across Stage 4 handle discovery (`creator-profile-metrics-queries.mjs`), Prong 1
 * due-probing (`fanout-due-probes.mjs`), and symmetric orphan retention (`entity-lifecycle.mjs`).
 * Strictly excludes `candidate_graph_nodes` and guarantees zero `universal_master_pins` scans.
 */
export function buildWorkspaceActiveDiscoveryPinIdsSql(sql, {
  workspaceId = null,
  folderId = null,
  includeWatchlistPins = true,
  activeKeywordsOnly = true,
  ignoredCteAlias = null
} = {}) {
  const wid = parseOptionalPositiveIntId(workspaceId);
  const fid = parseOptionalPositiveIntId(folderId);
  const ignRef = ignoredCteAlias ? makeRawSqlFragment(sql, assertSafeTableAlias(ignoredCteAlias)) : null;
  const kfiActiveSql = activeKeywordsOnly ? sql`AND kfi.is_active = TRUE` : sql``;
  const wkActiveSql = activeKeywordsOnly ? sql`AND wk.is_active = TRUE` : sql``;
  const wwUnpausedSql = activeKeywordsOnly ? sql`AND COALESCE(ww.is_paused, FALSE) = FALSE` : sql``;
  const notIgnoredSql = ignRef
    ? sql`NOT EXISTS (SELECT 1 FROM ${ignRef} kip WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`
    : sql`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;

  const widCond = (col) => (wid !== null ? sql`AND ${makeRawSqlFragment(sql, col)} = ${wid}` : sql``);
  const fidCond = (col) => (fid !== null ? sql`AND ${makeRawSqlFragment(sql, col)} = ${fid}` : sql``);

  const serpSql = fid !== null
    ? sql`
        SELECT ksp.pin_id
        FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
        WHERE kfi.folder_id = ${fid} ${kfiActiveSql} ${widCond('kfi.workspace_id')}
          AND ${notIgnoredSql}
          AND (
            (ksp.is_displaced IS FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1))
            OR (ksp.is_displaced = TRUE AND NOT EXISTS (
              SELECT 1 FROM campaign_dismissed_pins cdp
              WHERE cdp.workspace_id = kfi.workspace_id AND cdp.folder_id = ${fid} AND cdp.pin_id = ksp.pin_id
            ))
          )`
    : sql`
        SELECT ksp.pin_id
        FROM keyword_serp_positions ksp
        WHERE ${notIgnoredSql} ${widCond('ksp.workspace_id')}
          AND (
            EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id ${wkActiveSql})
            OR EXISTS (
              SELECT 1 FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
              WHERE kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id ${kfiActiveSql}
            )
          )`;

  const trackedSql = fid !== null
    ? sql`
        SELECT ctp.pin_id FROM campaign_tracked_pins ctp
        WHERE ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn', 'related')
          AND ctp.folder_id = ${fid} ${widCond('ctp.workspace_id')}
          AND NOT EXISTS (
            SELECT 1 FROM campaign_dismissed_pins cdp
            WHERE cdp.workspace_id = ctp.workspace_id AND cdp.folder_id = ${fid} AND cdp.pin_id = ctp.pin_id
          )`
    : sql`
        SELECT ctp.pin_id FROM campaign_tracked_pins ctp
        WHERE ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn', 'related') ${widCond('ctp.workspace_id')}`;

  const newbornSql = fid !== null
    ? sql`
        SELECT wnp.pin_id FROM workspace_newborn_pins wnp
        WHERE wnp.stage <> 'discarded' AND wnp.folder_id = ${fid} ${widCond('wnp.workspace_id')}
          AND NOT EXISTS (
            SELECT 1 FROM campaign_dismissed_pins cdp
            WHERE cdp.workspace_id = wnp.workspace_id AND cdp.folder_id = ${fid} AND cdp.pin_id = wnp.pin_id
          )
        UNION ALL
        SELECT wnp.pin_id FROM workspace_newborn_pins wnp
        WHERE wnp.stage <> 'discarded' AND wnp.folder_id IS NULL ${widCond('wnp.workspace_id')}
          AND EXISTS (
            SELECT 1 FROM keyword_folder_items kfi_nb JOIN tracked_keywords tk_nb ON tk_nb.id = kfi_nb.keyword_id
            WHERE kfi_nb.folder_id = ${fid} AND kfi_nb.workspace_id = wnp.workspace_id ${activeKeywordsOnly ? sql`AND kfi_nb.is_active = TRUE` : sql``}
              AND (
                (wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = kfi_nb.keyword_id)
                OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(tk_nb.keyword))
                OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(tk_nb.keyword))
                OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = LOWER(tk_nb.keyword))
              )
          )
          AND NOT EXISTS (
            SELECT 1 FROM campaign_dismissed_pins cdp
            WHERE cdp.workspace_id = wnp.workspace_id AND cdp.folder_id = ${fid} AND cdp.pin_id = wnp.pin_id
          )`
    : sql`
        SELECT wnp.pin_id FROM workspace_newborn_pins wnp
        WHERE wnp.stage <> 'discarded' ${widCond('wnp.workspace_id')}`;

  const watchlistSql = includeWatchlistPins
    ? sql`
        UNION ALL
        SELECT ww.entity_key AS pin_id FROM workspace_watchlist ww
        WHERE ww.entity_type = 'pin' ${wwUnpausedSql} ${widCond('ww.workspace_id')} ${fidCond('ww.added_from_folder_id')}`
    : sql``;

  return sql`${serpSql} UNION ALL ${trackedSql} UNION ALL ${newbornSql} ${watchlistSql}`;
}

/**
 * Forward index-driven 5-surface x 3-col candidate handle query for a single campaign folder
 * (with optional `keywordId` filter). Ready for Wave 2 to wire directly into
 * `autoDiscoverFolderCreatorsForKeyword` in `folders-creators-discovery.mjs`.
 */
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
  const pinHandlesSql = buildPinCreatorHandlesLateralSql(sql, { umpAlias: 'ump', lateralAlias: 'h', includeDomainOfficialUser: false });
  const surfacePinsSql = buildCampaignFiveSurfacePinsSql(sql, { foldersCteAlias: 'target_folder', keywordIds: kid ? [kid] : null });
  const validHandleSql = buildValidCreatorHandleWhereSql(sql, 'ch.username');
  const nonBusinessSql = creatorIsNonBusinessCachedSql(sql, { handleExpr: 'ch.username' });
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
      ${excludedPredSql}
      ${notExistingSql}
      AND NOT COALESCE(${nonBusinessSql}, FALSE)
  `;
}
