/**
 * Single-Pass Uncapped Breakout Radar SQL Engine (`src/modules/pulse/pulse-single-pass-sql.mjs`)
 *
 * Computes all 3 pure rising-pin lenses (Breakout Pins, Fresh Rockets <= 30d, Vault Surges)
 * and exact uncapped KPI counters in ONE workspace-scoped PostgreSQL query (`SET LOCAL jit = off`):
 * - Strictly live non-tombstoned non-repin pure campaign/keyword pins
 * - 100% isolation from Personal Watchlist, Promoted Ads, and Competitor Creator Catalogs
 * - Collapsed single-pass scans: zero `vel_eligible` materialization, zero `serp_raw` KPI rescan,
 *   zero `live_universe` 3d re-join, single window-ranked winning-pin selection, and save-only
 *   workspace velocity (deferring repin deltas strictly to gaining pins and 24h velocity strictly
 *   to gaining pins in 3d mode) for < 10-15ms cold PG16 execution.
 */

import { runInTx } from '../../db/client.mjs';
import { parseJsonArray } from '../../utils.mjs';
import { ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL } from '../../lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../lib/live-pin-sql.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../domains/domain-constants.mjs';
import { sqlFrag, execComposedSql } from '../domains/rollup-workspace-scope.mjs';
import { parseStrictPulseWindow } from './pulse-queries-kpis.mjs';
import {
  RECENT_3D_PDM_CTE_FRAG,
  buildDay1BlockedExpr,
  buildPulseSaveVelocityLateralFrag,
  buildPulseRepinDeltaLateralFrag,
  sanitizeWinningPinRow,
  mapSinglePassKpis
} from './pulse-single-pass-helpers.mjs';

const ACTIVE_KF_FRAG = sqlFrag([ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL('kf')]);
const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump', { hasVelocityColumn: true })]);
const SAVE_VEL_24H_FRAG = buildPulseSaveVelocityLateralFrag('lu', 'pa.anchor_date');
const SAVE_VEL_3D_GAIN_FRAG = buildPulseSaveVelocityLateralFrag('su', 'su.anchor_date', {
  saveVelCol: 'ump_daily_save_velocity',
  deltaSavesCol: 'ump_delta_saves_24h'
});
const REPIN_DELTA_GAIN_FRAG = buildPulseRepinDeltaLateralFrag('su', 'su.anchor_date', {
  saveVelCol: 'ump_daily_save_velocity',
  deltaSavesCol: 'ump_delta_saves_24h'
});
const DAY1_INLINE_3D_FRAG = sqlFrag([buildDay1BlockedExpr('lu', 'pa.anchor_date')]);

/**
 * Builds the accelerated single-pass Breakout Radar SQL query for `24h` or `3d`.
 */
export function buildSinglePassBreakoutRadarSql({ wid = 1, folderIdNum = null, windowParam = '24h' } = {}) {
  const safeWid = Number.isInteger(Number(wid)) && Number(wid) > 0 ? Number(wid) : 1;
  const safeFid = (folderIdNum !== null && folderIdNum !== undefined && Number.isInteger(Number(folderIdNum)) && Number(folderIdNum) > 0)
    ? Number(folderIdNum)
    : null;
  const { window: win, days: windowDays } = parseStrictPulseWindow(windowParam);
  const is3d = win === '3d';

  const standaloneKwUnionSql = safeFid === null ? sqlFrag`
      UNION
      SELECT wk.keyword_id
      FROM workspace_keywords wk
      WHERE wk.workspace_id = ${safeWid} AND wk.is_active = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_any
          JOIN keyword_folders kf_any ON kf_any.id = kfi_any.folder_id AND kf_any.workspace_id = kfi_any.workspace_id
          WHERE kfi_any.workspace_id = ${safeWid} AND kfi_any.keyword_id = wk.keyword_id
        )` : sqlFrag``;

  const paCteSql = safeFid === null ? sqlFrag`
    pa AS MATERIALIZED (
      SELECT
        lu.pin_id, lu.save_count, lu.created_at_pinterest, lu.last_scraped_at,
        LEAST(lu.local_anchor_ts, wnp.first_seen_at) AS anchor_ts,
        (LEAST(lu.local_anchor_ts, wnp.first_seen_at) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM live_universe lu
      LEFT JOIN workspace_newborn_pins wnp
        ON wnp.workspace_id = ${safeWid} AND wnp.pin_id = lu.pin_id AND COALESCE(wnp.stage, '') <> 'discarded'
      WHERE NOT (
        lu.first_discovered_at IS NOT NULL AND lu.last_scraped_at IS NOT NULL
        AND (lu.last_scraped_at AT TIME ZONE 'UTC')::date <= (lu.first_discovered_at AT TIME ZONE 'UTC')::date
      )
    )` : sqlFrag`
    pa AS MATERIALIZED (
      SELECT
        lu.pin_id, lu.save_count, lu.created_at_pinterest, lu.last_scraped_at,
        LEAST(lu.local_anchor_ts, wnp.first_seen_at, ksp_a.min_ts, ctp_a.min_ts) AS anchor_ts,
        (LEAST(lu.local_anchor_ts, wnp.first_seen_at, ksp_a.min_ts, ctp_a.min_ts) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM live_universe lu
      LEFT JOIN workspace_newborn_pins wnp
        ON wnp.workspace_id = ${safeWid} AND wnp.pin_id = lu.pin_id AND COALESCE(wnp.stage, '') <> 'discarded'
      LEFT JOIN LATERAL (
        SELECT MIN(ksp_ws.first_seen_at) AS min_ts
        FROM keyword_serp_positions ksp_ws
        WHERE ksp_ws.workspace_id = ${safeWid} AND ksp_ws.pin_id = lu.pin_id
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_ws WHERE kip_ws.workspace_id = ${safeWid} AND kip_ws.keyword_id = ksp_ws.keyword_id AND kip_ws.pin_id = ksp_ws.pin_id)
      ) ksp_a ON TRUE
      LEFT JOIN LATERAL (
        SELECT MIN(ctp_ws.added_at) AS min_ts
        FROM campaign_tracked_pins ctp_ws
        WHERE ctp_ws.workspace_id = ${safeWid} AND ctp_ws.pin_id = lu.pin_id AND ctp_ws.is_active = TRUE
      ) ctp_a ON TRUE
      WHERE NOT (
        lu.first_discovered_at IS NOT NULL AND lu.last_scraped_at IS NOT NULL
        AND (lu.last_scraped_at AT TIME ZONE 'UTC')::date <= (lu.first_discovered_at AT TIME ZONE 'UTC')::date
      )
    )`;

  const scoredVelSelectSql = is3d ? sqlFrag`
        NULL::double precision AS daily_save_velocity, NULL::bigint AS delta_saves_24h,
        (${DAY1_INLINE_3D_FRAG}) AS is_day1_blocked,
        CASE WHEN (${DAY1_INLINE_3D_FRAG}) THEN NULL::bigint ELSE ws_3d.gains_3d END AS gains_3d,
        CASE WHEN (${DAY1_INLINE_3D_FRAG}) THEN NULL::double precision ELSE ws_3d.gains_3d::double precision END AS ws_win_gain`
    : sqlFrag`
        ws_vel.daily_save_velocity, ws_vel.delta_saves_24h, ws_vel.is_day1_blocked,
        NULL::bigint AS gains_3d, ws_vel.daily_save_velocity AS ws_win_gain`;

  const scoredVelJoinSql = is3d
    ? sqlFrag`LEFT JOIN pa_recent_pdm_3d ws_3d ON ws_3d.pin_id = lu.pin_id`
    : SAVE_VEL_24H_FRAG;

  const gainingVelColsSql = is3d
    ? sqlFrag`ws_vel.daily_save_velocity, ws_vel.delta_saves_24h, ws_repin.delta_repins_24h`
    : sqlFrag`su.daily_save_velocity, su.delta_saves_24h, ws_repin.delta_repins_24h`;

  const gainingVelJoinSql = is3d
    ? sqlFrag`${SAVE_VEL_3D_GAIN_FRAG}
      ${REPIN_DELTA_GAIN_FRAG}`
    : REPIN_DELTA_GAIN_FRAG;

  const query = sqlFrag`
    WITH active_campaigns AS MATERIALIZED (
      SELECT kf.id, kf.name, kf.color
      FROM keyword_folders kf
      WHERE kf.workspace_id = ${safeWid} AND ${ACTIVE_KF_FRAG}
        AND (${safeFid}::int IS NULL OR kf.id = ${safeFid}::int)
    ),
    active_campaign_kw_items AS MATERIALIZED (
      SELECT kfi.keyword_id, kfi.folder_id, ac.name AS folder_name, ac.color AS folder_color
      FROM keyword_folder_items kfi
      JOIN active_campaigns ac ON ac.id = kfi.folder_id
      WHERE kfi.workspace_id = ${safeWid} AND kfi.is_active = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM workspace_keywords wk_off
          WHERE wk_off.workspace_id = ${safeWid} AND wk_off.keyword_id = kfi.keyword_id AND wk_off.is_active = FALSE
        )
    ),
    active_keywords AS MATERIALIZED (
      SELECT DISTINCT keyword_id FROM active_campaign_kw_items${standaloneKwUnionSql}
    ),
    kw_folders AS (
      SELECT acki.keyword_id,
        jsonb_agg(jsonb_build_object('folder_id', acki.folder_id, 'folder_name', acki.folder_name, 'folder_color', acki.folder_color) ORDER BY acki.folder_name ASC) AS folders
      FROM active_campaign_kw_items acki
      GROUP BY acki.keyword_id
    ),
    serp_raw AS MATERIALIZED (
      SELECT
        ksp.keyword_id, ksp.pin_id, ksp.is_displaced,
        CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.rank_position, 0) ELSE NULL END AS rank_position,
        CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.prev_rank_position, 0) ELSE NULL END AS prev_rank_position,
        CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.guest_rank_position, 0) ELSE NULL END AS guest_rank_position,
        CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.prev_guest_rank_position, 0) ELSE NULL END AS prev_guest_rank_position,
        LEAST(NULLIF(ksp.last_known_rank, 0), NULLIF(ksp.last_known_guest_rank, 0)) AS last_known_rank,
        ksp.first_seen_at, ksp.crawled_at
      FROM active_keywords ak
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${safeWid} AND ksp.keyword_id = ak.keyword_id
      WHERE ((ksp.is_displaced = FALSE AND ((ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1) OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1))) OR ksp.is_displaced = TRUE)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${safeWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
    ),
    tracked_raw AS MATERIALIZED (
      SELECT
        ctp.pin_id,
        jsonb_agg(DISTINCT jsonb_build_object('folder_id', ac.id, 'folder_name', ac.name, 'folder_color', ac.color)) AS folders,
        ARRAY_AGG(DISTINCT ctp.source_type) FILTER (WHERE NULLIF(BTRIM(ctp.source_type), '') IS NOT NULL) AS tracked_sources,
        MAX(NULLIF(BTRIM(ctp.seed_query), '')) AS seed_query,
        MIN(ctp.added_at) AS first_added_at, MAX(ctp.added_at) AS last_added_at
      FROM campaign_tracked_pins ctp
      JOIN active_campaigns ac ON ac.id = ctp.folder_id
      WHERE ctp.workspace_id = ${safeWid} AND ctp.is_active = TRUE
      GROUP BY ctp.pin_id
    ),
    base_serp_and_tracked AS MATERIALIZED (
      SELECT
        pin_id, BOOL_OR(is_active_serp) AS has_active_serp, BOOL_OR(is_tracked) AS has_campaign_tracked,
        BOOL_OR(is_displaced_serp) AS has_displaced_serp,
        COUNT(*) FILTER (WHERE is_active_serp)::bigint AS active_serp_slots,
        MIN(entry_ts) AS local_anchor_ts, MAX(crawled_at) AS latest_crawled_at
      FROM (
        SELECT sr.pin_id, (sr.is_displaced = FALSE) AS is_active_serp, FALSE AS is_tracked, (sr.is_displaced = TRUE) AS is_displaced_serp, sr.first_seen_at AS entry_ts, sr.crawled_at
        FROM serp_raw sr
        UNION ALL
        SELECT tr.pin_id, FALSE AS is_active_serp, TRUE AS is_tracked, FALSE AS is_displaced_serp, tr.first_added_at AS entry_ts, tr.last_added_at AS crawled_at
        FROM tracked_raw tr
      ) u
      GROUP BY pin_id
    ),
    live_universe AS MATERIALIZED (
      SELECT
        b.pin_id, b.has_active_serp, b.has_campaign_tracked, b.has_displaced_serp, b.active_serp_slots,
        (b.has_displaced_serp AND NOT b.has_active_serp) AS is_vault_only,
        b.local_anchor_ts, b.latest_crawled_at,
        ump.save_count, ump.repin_count, ump.is_hydrated, ump.is_linkless, ump.clean_domain, ump.domain,
        ump.destination_url, ump.creator_username, ump.created_at_pinterest, ump.first_discovered_at,
        ump.last_scraped_at, ump.updated_at, ump.daily_save_velocity, ump.daily_repin_velocity,
        ump.delta_saves_24h, ump.delta_repins_24h
      FROM base_serp_and_tracked b
      JOIN universal_master_pins ump ON ump.pin_id = b.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ${LIVE_UMP_FRAG}
    ),
    ${paCteSql}${is3d ? RECENT_3D_PDM_CTE_FRAG : sqlFrag``},
    scored_universe AS MATERIALIZED (
      SELECT
        lu.pin_id, lu.has_active_serp, lu.has_campaign_tracked, lu.has_displaced_serp, lu.active_serp_slots,
        lu.is_vault_only, lu.local_anchor_ts, lu.save_count, lu.repin_count, lu.is_hydrated, lu.is_linkless,
        lu.clean_domain, lu.domain, lu.destination_url, lu.creator_username, lu.created_at_pinterest,
        lu.first_discovered_at, lu.last_scraped_at, lu.updated_at,
        lu.daily_save_velocity AS ump_daily_save_velocity, lu.daily_repin_velocity,
        lu.delta_saves_24h AS ump_delta_saves_24h, lu.delta_repins_24h,
        pa.anchor_date,
        ${scoredVelSelectSql},
        (lu.is_hydrated = TRUE AND lu.created_at_pinterest IS NOT NULL AND lu.created_at_pinterest >= NOW() - INTERVAL '30 days') AS is_fresh_30d,
        (lu.is_hydrated = TRUE AND lu.created_at_pinterest IS NOT NULL AND lu.created_at_pinterest >= NOW() - INTERVAL '14 days') AS is_fresh_14d,
        CASE
          WHEN lu.clean_domain IS NOT NULL AND lu.clean_domain <> '' THEN LOWER(BTRIM(lu.clean_domain))
          WHEN lu.clean_domain IS NULL AND COALESCE(lu.is_linkless, FALSE) = TRUE AND COALESCE(lu.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS resolved_domain
      FROM live_universe lu
      LEFT JOIN pa ON pa.pin_id = lu.pin_id
      ${scoredVelJoinSql}
    ),
    gaining_pins AS MATERIALIZED (
      SELECT
        su.pin_id, su.has_active_serp, su.has_campaign_tracked, su.has_displaced_serp, su.is_vault_only,
        su.is_fresh_30d, su.is_fresh_14d, su.save_count, su.repin_count, su.is_hydrated, su.is_linkless,
        su.clean_domain, su.domain, su.destination_url, su.creator_username, su.created_at_pinterest,
        su.is_day1_blocked, su.gains_3d, su.ws_win_gain,
        ${gainingVelColsSql}
      FROM scored_universe su
      ${gainingVelJoinSql}
      WHERE su.is_hydrated = TRUE AND su.ws_win_gain > 0
    ),
    winning_pins_base AS MATERIALIZED (
      SELECT *
      FROM (
        SELECT
          gp.*,
          ROW_NUMBER() OVER w_gain AS _rn_all,
          SUM(CASE WHEN gp.is_fresh_30d THEN 1 ELSE 0 END) OVER w_gain AS _rn_fresh,
          SUM(CASE WHEN gp.is_vault_only THEN 1 ELSE 0 END) OVER w_gain AS _rn_vault
        FROM gaining_pins gp
        WINDOW w_gain AS (ORDER BY gp.ws_win_gain DESC NULLS LAST, gp.save_count DESC NULLS LAST, gp.pin_id ASC)
      ) ranked_gp
      WHERE ranked_gp._rn_all <= 350
         OR (ranked_gp.is_fresh_30d AND ranked_gp._rn_fresh <= 150)
         OR (ranked_gp.is_vault_only AND ranked_gp._rn_vault <= 200)
    ),
    winning_serp_agg AS (
      SELECT
        sr.pin_id,
        jsonb_agg(
          jsonb_build_object(
            'keyword_id', sr.keyword_id, 'keyword_text', tk.keyword, 'keyword_slug', tk.canonical_keyword,
            'keyword_category', COALESCE(NULLIF(tk.category, ''), 'General'),
            'rank_position', sr.rank_position, 'prev_rank_position', sr.prev_rank_position,
            'guest_rank_position', sr.guest_rank_position, 'prev_guest_rank_position', sr.prev_guest_rank_position,
            'last_known_rank', sr.last_known_rank, 'is_displaced', sr.is_displaced,
            'folders', COALESCE(kwf.folders, '[]'::jsonb)
          )
          ORDER BY sr.is_displaced ASC, sr.rank_position ASC NULLS LAST, sr.guest_rank_position ASC NULLS LAST, sr.last_known_rank ASC NULLS LAST, sr.keyword_id ASC
        ) AS serp_keywords
      FROM serp_raw sr
      JOIN winning_pins_base wi ON wi.pin_id = sr.pin_id
      JOIN tracked_keywords tk ON tk.id = sr.keyword_id
      LEFT JOIN kw_folders kwf ON kwf.keyword_id = sr.keyword_id
      GROUP BY sr.pin_id
    ),
    winning_tracked_kw AS (
      SELECT
        tr.pin_id, tr.folders AS tracked_folders, tr.tracked_sources,
        tk_m.id::int AS matched_keyword_id, tk_m.keyword AS matched_keyword_text,
        tk_m.canonical_keyword AS matched_keyword_slug, COALESCE(NULLIF(tk_m.category, ''), 'General') AS matched_keyword_category
      FROM tracked_raw tr
      JOIN winning_pins_base wi ON wi.pin_id = tr.pin_id
      LEFT JOIN LATERAL (
        SELECT tk.id, tk.keyword, tk.canonical_keyword, tk.category
        FROM active_keywords ak
        JOIN tracked_keywords tk ON tk.id = ak.keyword_id
        WHERE tr.seed_query IS NOT NULL AND LOWER(BTRIM(tk.keyword)) = LOWER(BTRIM(tr.seed_query))
        ORDER BY tk.id ASC LIMIT 1
      ) tk_m ON TRUE
    ),
    winning_enriched AS (
      SELECT
        wpb.pin_id, wpb.has_active_serp, wpb.has_campaign_tracked, wpb.has_displaced_serp, wpb.is_vault_only,
        wpb.is_fresh_30d, wpb.is_fresh_14d, wpb.save_count, wpb.repin_count, wpb.is_hydrated, wpb.is_linkless,
        wpb.clean_domain, wpb.domain, wpb.destination_url, wpb.creator_username, wpb.created_at_pinterest,
        wpb.daily_save_velocity, wpb.delta_saves_24h, wpb.delta_repins_24h,
        wpb.is_day1_blocked, wpb.gains_3d, wpb.ws_win_gain,
        COALESCE(NULLIF(ump.title, ''), '') AS title, COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
        COALESCE(NULLIF(ump.board_name, ''), '') AS board_name, COALESCE(ump.url_global_saves, 0) AS url_global_saves,
        CASE WHEN ump.dominant_color NOT IN ('', '#888888', '#1e1e24', '#000000', '#18181b') THEN ump.dominant_color ELSE NULL END AS dominant_color,
        COALESCE(NULLIF(ump.visual_annotations, '[]'::jsonb), '[]'::jsonb) AS visual_annotations,
        COALESCE(NULLIF(ump.creation_method, ''), NULLIF(ump.metadata->>'creation_method', ''), 'pinterest_platform') AS creation_method,
        COALESCE(wsa.serp_keywords, '[]'::jsonb) AS serp_keywords,
        COALESCE(wtk.tracked_folders, '[]'::jsonb) AS tracked_folders,
        COALESCE(wtk.tracked_sources, ARRAY[]::text[]) AS tracked_sources,
        wtk.matched_keyword_id, COALESCE(wtk.matched_keyword_text, '') AS matched_keyword_text,
        COALESCE(wtk.matched_keyword_slug, '') AS matched_keyword_slug, COALESCE(wtk.matched_keyword_category, '') AS matched_keyword_category
      FROM winning_pins_base wpb
      JOIN universal_master_pins ump ON ump.pin_id = wpb.pin_id
      LEFT JOIN winning_serp_agg wsa ON wsa.pin_id = wpb.pin_id
      LEFT JOIN winning_tracked_kw wtk ON wtk.pin_id = wpb.pin_id
    ),
    kpis_cov AS (
      SELECT
        COUNT(*) FILTER (WHERE su.has_active_serp OR su.has_campaign_tracked)::bigint AS total_active_serp_pins,
        COALESCE(SUM(su.active_serp_slots), 0)::bigint AS total_active_serp_slots,
        COUNT(*) FILTER (
          WHERE (su.has_active_serp OR su.has_campaign_tracked) AND su.is_hydrated = TRUE
            AND (su.last_scraped_at >= NOW() - (${windowDays}::int * INTERVAL '1 day') OR su.updated_at >= NOW() - (${windowDays}::int * INTERVAL '1 day') OR su.local_anchor_ts >= NOW() - (${windowDays}::int * INTERVAL '1 day'))
        )::bigint AS active_pins_24h,
        COUNT(DISTINCT su.resolved_domain) FILTER (
          WHERE su.resolved_domain IS NOT NULL AND (su.resolved_domain = 'uploaded by user' OR NOT (POSITION('pin' IN su.resolved_domain) > 0 AND su.resolved_domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}))
        )::bigint AS active_domains_24h
      FROM scored_universe su
    ),
    kpis_gain AS (
      SELECT
        COUNT(*)::bigint AS pins_gaining_in_window,
        COALESCE(ROUND(SUM(gp.ws_win_gain)::numeric, 2), 0)::double precision AS total_window_saves_gain,
        COALESCE(ROUND(SUM(gp.daily_save_velocity) FILTER (WHERE gp.daily_save_velocity > 0)::numeric, 2), 0)::double precision AS total_24h_saves_velocity,
        COALESCE(SUM(GREATEST(0::bigint, COALESCE(gp.delta_repins_24h, 0::bigint))), 0)::bigint AS total_24h_repins_delta,
        COUNT(*) FILTER (WHERE gp.is_fresh_30d = TRUE)::bigint AS fresh_rocket_pins_30d_count,
        COUNT(*) FILTER (WHERE gp.is_fresh_14d = TRUE)::bigint AS fresh_rocket_pins_14d_count,
        COUNT(*) FILTER (WHERE gp.is_vault_only = TRUE)::bigint AS vault_surge_pins_count,
        COUNT(*) FILTER (WHERE gp.clean_domain IS NULL AND COALESCE(gp.is_linkless, FALSE) = TRUE)::bigint AS domainless_viral_pins_count,
        COUNT(DISTINCT NULLIF(LOWER(LTRIM(BTRIM(gp.creator_username), '@')), ''))::bigint AS active_creators_24h,
        COALESCE(ROUND(AVG(gp.ws_win_gain)::numeric, 2), 0)::double precision AS avg_velocity_24h,
        COALESCE(ROUND(MAX(gp.ws_win_gain)::numeric, 2), 0)::double precision AS max_velocity_24h,
        COALESCE(ROUND(SUM(gp.ws_win_gain))::bigint, 0)::bigint AS total_delta_saves_24h
      FROM gaining_pins gp
    )
    SELECT
      kc.total_active_serp_pins, kc.total_active_serp_slots, kc.active_pins_24h,
      kg.pins_gaining_in_window, kg.total_window_saves_gain, kg.total_24h_saves_velocity,
      kg.total_24h_repins_delta, kg.fresh_rocket_pins_30d_count, kg.fresh_rocket_pins_14d_count,
      kg.vault_surge_pins_count, kg.domainless_viral_pins_count, kc.active_domains_24h,
      kg.active_creators_24h, kg.avg_velocity_24h, kg.max_velocity_24h, kg.total_delta_saves_24h,
      COALESCE(
        (SELECT jsonb_agg(row_to_json(we.*) ORDER BY we.ws_win_gain DESC NULLS LAST, we.save_count DESC NULLS LAST, we.pin_id ASC) FROM winning_enriched we),
        '[]'::jsonb
      ) AS winning_pins
    FROM kpis_cov kc
    CROSS JOIN kpis_gain kg;
  `;
  return { query, window: win, windowDays };
}

/**
 * Executes the single-pass Breakout Radar query inside a transaction with `SET LOCAL jit = off`.
 */
export async function querySinglePassBreakoutRadar(sql, { wid = 1, folderIdNum = null, windowParam = '24h' } = {}) {
  const { query, window: win, windowDays } = buildSinglePassBreakoutRadarSql({ wid, folderIdNum, windowParam });
  const rows = await runInTx(sql, async (tx) => {
    await tx`SET LOCAL jit = off`;
    return await execComposedSql(tx, query.strings, ...query.values);
  });

  if (!Array.isArray(rows) || rows.length === 0) return { kpis: null, winningPins: [] };
  const first = rows[0];
  if (first && (first.winning_pins !== undefined || first.total_active_serp_pins !== undefined || first.active_domains_24h !== undefined)) {
    return {
      kpis: mapSinglePassKpis(first, win, windowDays),
      winningPins: parseJsonArray(first.winning_pins).map(sanitizeWinningPinRow)
    };
  }
  return {
    kpis: null,
    winningPins: rows.filter((r) => r && r.pin_id !== undefined).map(sanitizeWinningPinRow)
  };
}
