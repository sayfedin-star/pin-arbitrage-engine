/**
 * Layer-L3 Unified 5-Surface Workspace Discovery Pin Scope SQL SSOT
 * (`src/modules/workspaces/workspace-discovery-pins-sql.mjs`)
 *
 * Pure Layer-3 leaf (`<= 165 NL`, 0 SCCs) centralizing:
 *  1. `buildWorkspaceDiscoveryPinsSql` — unified 5-surface workspace pin scope with explicit
 *     policy flags across SERP (`keyword_serp_positions`), `campaign_tracked_pins`,
 *     `workspace_newborn_pins` (`stage <> 'discarded'`), `workspace_creator_tracked_pins`,
 *     and `workspace_watchlist` (`entity_type = 'pin'`).
 *  2. `buildScopedNewbornPinsUnionSql` — SARGable 2-branch `UNION ALL` replacing
 *     `workspace_newborn_pins CROSS JOIN scoped_folders` with direct `folder_id` JOIN
 *     (`idx_wnp_ws_folder_stage`) + `wnp.folder_id IS NULL` branch (`idx_wnp_ws_unfoldered`).
 */

import { assertSafeTableAlias, TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../lib/sql-guards.mjs';
import { buildSqlOrFrag } from '../../lib/sql-fragments.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';
import { creatorNotPersonalStatusSql, creatorNotRemoved404StatusSql } from './entity-status-sql.mjs';
import { buildNotDismissedInline } from './campaign-pin-provenance-sql.mjs';

/**
 * Emits a unified 5-surface workspace discovery pin-ID query with explicit policy flags.
 * Projects `(pin_id)` by default, or `(pin_id, anchor_ts)` when `includeAnchorTs = true`.
 */
export function buildWorkspaceDiscoveryPinsSql(
  sql,
  {
    wid,
    includeSerp = true,
    includeCampaignTracked = true,
    includeNewborn = true,
    includeCreatorTracked = true,
    includeWatchlistPins = true,
    activeKeywordsOnly = false,
    skipIgnoredPins = false,
    requireUnpausedWatchlist = false,
    allowSweptPausedWatchlist = false,
    requireDailyMetricsEnabled = false,
    requireActiveCreatorProfile = false,
    applyCreatorWatchlistGuard = false,
    includeAnchorTs = false,
    distinct = true
  } = {}
) {
  const cleanWid = parsePositiveWorkspaceId(wid) || DEFAULT_WORKSPACE_ID;

  return buildSqlOrFrag(sql, (t, raw) => {
    const branches = [];
    const tsCol = (expr) => (includeAnchorTs ? t`, ${raw(expr)} AS anchor_ts` : t``);

    if (includeSerp) {
      const wkActive = activeKeywordsOnly ? t` AND wk_dp.is_active = TRUE` : t``;
      const kfiActive = activeKeywordsOnly ? t` AND kfi_dp.is_active = TRUE` : t``;
      const notIgnored = skipIgnoredPins
        ? t``
        : t`
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip_dp
            WHERE kip_dp.workspace_id = ${cleanWid}
              AND kip_dp.keyword_id = ksp_dp.keyword_id
              AND kip_dp.pin_id = ksp_dp.pin_id
          )`;
      branches.push(t`
        SELECT ksp_dp.pin_id${tsCol('ksp_dp.first_seen_at')}
        FROM keyword_serp_positions ksp_dp
        WHERE ksp_dp.workspace_id = ${cleanWid}${notIgnored}
          AND (
            EXISTS (SELECT 1 FROM workspace_keywords wk_dp WHERE wk_dp.workspace_id = ${cleanWid} AND wk_dp.keyword_id = ksp_dp.keyword_id${wkActive})
            OR EXISTS (
              SELECT 1 FROM keyword_folder_items kfi_dp
              JOIN keyword_folders kf_dp ON kf_dp.id = kfi_dp.folder_id
              WHERE kfi_dp.keyword_id = ksp_dp.keyword_id
                AND kfi_dp.workspace_id = ${cleanWid}
                AND kf_dp.workspace_id = ${cleanWid}${kfiActive}
            )
          )
      `);
    }

    if (includeCampaignTracked) {
      branches.push(t`
        SELECT ctp_dp.pin_id${tsCol('ctp_dp.added_at')}
        FROM campaign_tracked_pins ctp_dp
        WHERE ctp_dp.workspace_id = ${cleanWid} AND ctp_dp.is_active = TRUE
      `);
    }

    if (includeNewborn) {
      branches.push(t`
        SELECT wnp_dp.pin_id${tsCol('wnp_dp.first_seen_at')}
        FROM workspace_newborn_pins wnp_dp
        WHERE wnp_dp.workspace_id = ${cleanWid} AND wnp_dp.stage <> 'discarded'
      `);
    }

    if (includeCreatorTracked) {
      const needCpJoin = requireActiveCreatorProfile || applyCreatorWatchlistGuard;
      const cpJoin = needCpJoin ? t`JOIN competitor_profiles cp_dp ON cp_dp.id = wctp_dp.competitor_id` : t``;
      const cpPred = requireActiveCreatorProfile
        ? t` AND ${creatorNotPersonalStatusSql(t, 'cp_dp')} AND ${creatorNotRemoved404StatusSql(t, 'cp_dp')} AND cp_dp.deleted_at IS NULL`
        : t``;
      const wlGuard = applyCreatorWatchlistGuard
        ? t` AND ${raw(TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp_dp', cpAlias: 'cp_dp' }))}`
        : t``;
      branches.push(t`
        SELECT wctp_dp.pin_id${tsCol('wctp_dp.enrolled_at')}
        FROM workspace_creator_tracked_pins wctp_dp
        ${cpJoin}
        WHERE wctp_dp.workspace_id = ${cleanWid} AND wctp_dp.is_active = TRUE${cpPred}${wlGuard}
      `);
    }

    if (includeWatchlistPins) {
      const wsJoin = requireDailyMetricsEnabled
        ? t`LEFT JOIN workspace_settings ws_dp ON ws_dp.workspace_id = ww_dp.workspace_id`
        : t``;
      const pausedPred = requireUnpausedWatchlist
        ? (allowSweptPausedWatchlist
          ? t` AND (ww_dp.is_paused = FALSE OR ww_dp.last_swept_at IS NOT NULL)`
          : t` AND ww_dp.is_paused = FALSE`)
        : t``;
      const dmPred = requireDailyMetricsEnabled
        ? t` AND COALESCE(ws_dp.watchlist_daily_metrics_enabled, TRUE) = TRUE`
        : t``;
      branches.push(t`
        SELECT ww_dp.entity_key AS pin_id${tsCol('ww_dp.created_at')}
        FROM workspace_watchlist ww_dp
        ${wsJoin}
        WHERE ww_dp.workspace_id = ${cleanWid}
          AND ww_dp.entity_type = 'pin'${pausedPred}${dmPred}
      `);
    }

    if (branches.length === 0) {
      return includeAnchorTs
        ? t`SELECT NULL::varchar(64) AS pin_id, NULL::timestamptz AS anchor_ts WHERE FALSE`
        : t`SELECT NULL::varchar(64) AS pin_id WHERE FALSE`;
    }
    const op = distinct ? raw('UNION') : raw('UNION ALL');
    return branches.reduce((acc, part) => (acc ? t`${acc} ${op} ${part}` : part), null);
  });
}

/**
 * SARGable 2-branch `UNION ALL` matching `workspace_newborn_pins` (`stage <> 'discarded'`)
 * to a single folder (`fid`) or multi-folder CTE (`scopedFoldersCte`) WITHOUT `CROSS JOIN`:
 * - Branch 1: direct `wnp.folder_id` JOIN (`idx_wnp_ws_folder_stage`)
 * - Branch 2: `wnp.folder_id IS NULL` matched via `keyword_folder_items` (`idx_wnp_ws_unfoldered`)
 *
 * Emits `(folder_id, pin_id, first_seen_at, source_keyword_id, seed_query, metadata, crossover_blueprint)`.
 */
export function buildScopedNewbornPinsUnionSql(
  sql,
  {
    wid,
    fid = null,
    scopedFoldersCte = null,
    skipDismissed = false,
    includeRunProvenance = true,
    includeBlueprintMatch = true
  } = {}
) {
  const cleanWid = parsePositiveWorkspaceId(wid) || DEFAULT_WORKSPACE_ID;
  const useScopedCte = Boolean(scopedFoldersCte);
  const sfCte = useScopedCte ? assertSafeTableAlias(scopedFoldersCte) : null;
  const cleanFid = fid !== null && fid !== undefined ? Number(fid) : null;

  return buildSqlOrFrag(sql, (t, raw) => {
    const notDismissed = (folderRef, pinRef) => (skipDismissed
      ? t``
      : t` AND ${buildNotDismissedInline(t, cleanWid, folderRef, pinRef)}`);

    const runProvSql = includeRunProvenance
      ? t` OR EXISTS (
          SELECT 1
          FROM newborn_run_candidates nrc_cs
          JOIN newborn_runs nr_cs ON nr_cs.id = nrc_cs.run_id AND nr_cs.workspace_id = nrc_cs.workspace_id
          LEFT JOIN newborn_keyword_clusters nkc_cs ON nkc_cs.id = nr_cs.cluster_id AND nkc_cs.workspace_id = nr_cs.workspace_id
          WHERE nrc_cs.workspace_id = ${cleanWid}
            AND nrc_cs.pin_id = wnp.pin_id
            AND (
              LOWER(BTRIM(COALESCE(nrc_cs.seed_query, ''))) = LOWER(tk_nb.keyword)
              OR LOWER(BTRIM(COALESCE(nkc_cs.seed_keyword, ''))) = LOWER(tk_nb.keyword)
              OR EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(nrc_cs.matched_queries) = 'array' THEN nrc_cs.matched_queries ELSE '[]'::jsonb END) AS mq(val)
                WHERE LOWER(BTRIM(mq.val)) = LOWER(tk_nb.keyword)
              )
              OR (
                (wnp.source_keyword_id IS NULL OR wnp.source_keyword_id = kfi_nb.keyword_id)
                AND (
                  NOT (wnp.metadata ? 'root_seed_query')
                  OR COALESCE(BTRIM(wnp.metadata->>'root_seed_query'), '') = ''
                  OR LOWER(BTRIM(wnp.metadata->>'root_seed_query')) = LOWER(tk_nb.keyword)
                )
                AND (
                  EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(nr_cs.seed_queries) = 'array' THEN nr_cs.seed_queries ELSE '[]'::jsonb END) AS sq(val) WHERE LOWER(BTRIM(sq.val)) = LOWER(tk_nb.keyword))
                  OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(nr_cs.selected_keywords) = 'array' THEN nr_cs.selected_keywords ELSE '[]'::jsonb END) AS sk(val) WHERE LOWER(BTRIM(sk.val)) = LOWER(tk_nb.keyword))
                )
              )
            )
        )`
      : t``;

    const blueprintPred = includeBlueprintMatch
      ? t` OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = LOWER(tk_nb.keyword))`
      : t``;

    const matchPred = t`(
      (wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = kfi_nb.keyword_id)
      OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(tk_nb.keyword))
      OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(tk_nb.keyword))${blueprintPred}${runProvSql}
    )`;

    if (useScopedCte) {
      return t`
        SELECT sf.id AS folder_id, wnp.pin_id, wnp.first_seen_at, wnp.source_keyword_id,
               wnp.seed_query, wnp.metadata, wnp.crossover_blueprint
        FROM workspace_newborn_pins wnp
        JOIN ${raw(sfCte)} sf ON sf.id = wnp.folder_id
        WHERE wnp.workspace_id = ${cleanWid}
          AND wnp.folder_id IS NOT NULL
          AND wnp.stage <> 'discarded'${notDismissed(raw('sf.id'), raw('wnp.pin_id'))}
        UNION ALL
        SELECT unf.folder_id, wnp_out.pin_id, wnp_out.first_seen_at, wnp_out.source_keyword_id,
               wnp_out.seed_query, wnp_out.metadata, wnp_out.crossover_blueprint
        FROM (
          SELECT DISTINCT kfi_nb.folder_id, wnp.pin_id
          FROM workspace_newborn_pins wnp
          JOIN keyword_folder_items kfi_nb ON kfi_nb.workspace_id = ${cleanWid}
          JOIN ${raw(sfCte)} sf_nb ON sf_nb.id = kfi_nb.folder_id
          JOIN tracked_keywords tk_nb ON tk_nb.id = kfi_nb.keyword_id
          WHERE wnp.workspace_id = ${cleanWid}
            AND wnp.folder_id IS NULL
            AND wnp.stage <> 'discarded'
            AND ${matchPred}${notDismissed(raw('kfi_nb.folder_id'), raw('wnp.pin_id'))}
        ) unf
        JOIN workspace_newborn_pins wnp_out
          ON wnp_out.workspace_id = ${cleanWid}
         AND wnp_out.pin_id = unf.pin_id
      `;
    }

    return t`
      SELECT ${cleanFid}::int AS folder_id, wnp.pin_id, wnp.first_seen_at, wnp.source_keyword_id,
             wnp.seed_query, wnp.metadata, wnp.crossover_blueprint
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${cleanWid}
        AND wnp.folder_id = ${cleanFid}
        AND wnp.stage <> 'discarded'${notDismissed(t`${cleanFid}::int`, raw('wnp.pin_id'))}
      UNION ALL
      SELECT ${cleanFid}::int AS folder_id, wnp.pin_id, wnp.first_seen_at, wnp.source_keyword_id,
             wnp.seed_query, wnp.metadata, wnp.crossover_blueprint
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${cleanWid}
        AND wnp.folder_id IS NULL
        AND wnp.stage <> 'discarded'
        AND EXISTS (
          SELECT 1
          FROM keyword_folder_items kfi_nb
          JOIN tracked_keywords tk_nb ON tk_nb.id = kfi_nb.keyword_id
          WHERE kfi_nb.folder_id = ${cleanFid}
            AND kfi_nb.workspace_id = ${cleanWid}
            AND ${matchPred}
        )${notDismissed(t`${cleanFid}::int`, raw('wnp.pin_id'))}
    `;
  });
}
