/**
 * Single-Pass Uncapped Breakout Radar SQL Engine (`src/modules/pulse/pulse-single-pass-sql.mjs`)
 *
 * Computes all 3 pure rising-pin lenses (Breakout Pins, Fresh Rockets <= 30d, Vault Surges)
 * and exact uncapped KPI counters in ONE workspace-scoped PostgreSQL query (`SET LOCAL jit = off`):
 * - Covers all 5 K1 non-dismissed surfaces (`active_serp`, `displaced_vault`, `newborn`, `related`, `tracked`)
 * - 100% isolation from Personal Watchlist, Promoted Ads, and Competitor Creator Catalogs
 * - Top-N sort + LIMIT on narrow candidates BEFORE LEFT JOINing SERP keyword arrays & <= 9 annotations
 *   (`0 kB` sort spill, `0` correlated SubPlans in `winning_creator_attr`, set-based PG16 execution)
 */

import { parseJsonArray } from '../../utils.mjs';
import { ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL } from '../../lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../lib/live-pin-sql.mjs';
import { sqlFrag, execComposedSql } from '../../lib/sql-fragments.mjs';
import {
  parseStrictPulseWindow,
  sanitizeWinningPinRow,
  mapSinglePassKpis
} from './pulse-single-pass-helpers.mjs';
import {
  buildPulseGainingPinsCtesSql,
  buildPulseWinningCtesSql,
  buildPulseKpiCtesSql
} from './pulse-radar-window-sql.mjs';

const ACTIVE_KF_FRAG = sqlFrag([ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL('kf')]);
const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump')]);

/**
 * Builds the accelerated single-pass Breakout Radar SQL query for `24h` or `3d`.
 */
function buildSinglePassBreakoutRadarSql({ wid = 1, folderIdNum = null, windowParam = '24h' } = {}) {
  const safeWid = Number.isInteger(Number(wid)) && Number(wid) > 0 ? Number(wid) : 1;
  const safeFid = (folderIdNum !== null && folderIdNum !== undefined && Number.isInteger(Number(folderIdNum)) && Number(folderIdNum) > 0)
    ? Number(folderIdNum)
    : null;
  const { window: win, days: windowDays } = parseStrictPulseWindow(windowParam);
  const is3d = win === '3d';

  const standaloneKwCteSql = safeFid === null ? sqlFrag`,
    standalone_keywords AS MATERIALIZED (
      SELECT wk.keyword_id
      FROM workspace_keywords wk
      WHERE wk.workspace_id = ${safeWid} AND wk.is_active = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_any
          WHERE kfi_any.workspace_id = ${safeWid} AND kfi_any.keyword_id = wk.keyword_id
        )
    )` : sqlFrag``;

  const activeKeywordsBodySql = safeFid === null
    ? sqlFrag`SELECT DISTINCT keyword_id FROM active_campaign_kw_items UNION SELECT keyword_id FROM standalone_keywords`
    : sqlFrag`SELECT DISTINCT keyword_id FROM active_campaign_kw_items`;

  const dismissedPinsCteSql = safeFid !== null
    ? sqlFrag`
      SELECT cdp.folder_id, cdp.pin_id
      FROM campaign_dismissed_pins cdp
      WHERE cdp.workspace_id = ${safeWid} AND cdp.folder_id = ${safeFid}`
    : sqlFrag`
      SELECT cdp.folder_id, cdp.pin_id
      FROM campaign_dismissed_pins cdp
      WHERE cdp.workspace_id = ${safeWid}`;

  const displacedDismissGuardSql = safeFid !== null
    ? sqlFrag`NOT EXISTS (
        SELECT 1 FROM ws_dismissed_pins wdp
        WHERE wdp.pin_id = ksp.pin_id
      )`
    : sqlFrag`NOT EXISTS (
        SELECT 1
        FROM ws_dismissed_pins wdp
        JOIN active_campaign_kw_items ack_d ON ack_d.folder_id = wdp.folder_id
        WHERE wdp.pin_id = ksp.pin_id AND ack_d.keyword_id = ksp.keyword_id
      )`;

  const newbornUnionSql = safeFid !== null
    ? sqlFrag`
      SELECT
        wnp.pin_id,
        'newborn'::text AS surface_name,
        wnp.first_seen_at AS anchor_ts
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${safeWid}
        AND COALESCE(wnp.stage, '') <> 'discarded'
        AND wnp.folder_id = ${safeFid}
        AND NOT EXISTS (SELECT 1 FROM ws_dismissed_pins wdp WHERE wdp.pin_id = wnp.pin_id)
      UNION ALL
      SELECT
        wnp.pin_id,
        'newborn'::text AS surface_name,
        wnp.first_seen_at AS anchor_ts
      FROM workspace_newborn_pins wnp
      JOIN active_campaign_kw_items ack_n ON ack_n.keyword_id = wnp.source_keyword_id
      WHERE wnp.workspace_id = ${safeWid}
        AND COALESCE(wnp.stage, '') <> 'discarded'
        AND wnp.folder_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM ws_dismissed_pins wdp WHERE wdp.pin_id = wnp.pin_id)
      UNION ALL
      SELECT
        wnp.pin_id,
        'newborn'::text AS surface_name,
        wnp.first_seen_at AS anchor_ts
      FROM workspace_newborn_pins wnp
      JOIN (
        SELECT LOWER(tk_n.keyword) AS kw_lower
        FROM active_campaign_kw_items ack_n
        JOIN tracked_keywords tk_n ON tk_n.id = ack_n.keyword_id
      ) ak_n ON ak_n.kw_lower = LOWER(BTRIM(wnp.seed_query))
      WHERE wnp.workspace_id = ${safeWid}
        AND COALESCE(wnp.stage, '') <> 'discarded'
        AND wnp.folder_id IS NULL
        AND wnp.seed_query IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM ws_dismissed_pins wdp WHERE wdp.pin_id = wnp.pin_id)`
    : sqlFrag`
      SELECT
        wnp.pin_id,
        'newborn'::text AS surface_name,
        wnp.first_seen_at AS anchor_ts
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${safeWid}
        AND COALESCE(wnp.stage, '') <> 'discarded'
        AND wnp.folder_id IS NULL
      UNION ALL
      SELECT
        wnp.pin_id,
        'newborn'::text AS surface_name,
        wnp.first_seen_at AS anchor_ts
      FROM workspace_newborn_pins wnp
      JOIN active_campaigns ac_n ON ac_n.id = wnp.folder_id
      WHERE wnp.workspace_id = ${safeWid}
        AND COALESCE(wnp.stage, '') <> 'discarded'
        AND wnp.folder_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM ws_dismissed_pins wdp
          WHERE wdp.folder_id = wnp.folder_id AND wdp.pin_id = wnp.pin_id
        )`;

  const ctpNotDismissedSql = safeFid !== null
    ? sqlFrag`NOT EXISTS (SELECT 1 FROM ws_dismissed_pins wdp WHERE wdp.pin_id = ctp.pin_id)`
    : sqlFrag`NOT EXISTS (SELECT 1 FROM ws_dismissed_pins wdp WHERE wdp.folder_id = ctp.folder_id AND wdp.pin_id = ctp.pin_id)`;

  const relNotDismissedSql = safeFid !== null
    ? sqlFrag`NOT EXISTS (SELECT 1 FROM ws_dismissed_pins wdp WHERE wdp.pin_id = cgn.candidate_pin_id)`
    : sqlFrag`NOT EXISTS (SELECT 1 FROM ws_dismissed_pins wdp WHERE wdp.folder_id = cpgs.folder_id AND wdp.pin_id = cgn.candidate_pin_id)`;

  const k1SingleScanUnionSql = sqlFrag`
      SELECT
        ksp.pin_id,
        'active_serp'::text AS surface_name,
        ksp.first_seen_at AS anchor_ts
      FROM active_keywords ak
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = ${safeWid} AND ksp.keyword_id = ak.keyword_id AND ksp.is_displaced = FALSE
      WHERE NOT EXISTS (
        SELECT 1 FROM ws_ignored_pins wip
        WHERE wip.keyword_id = ksp.keyword_id AND wip.pin_id = ksp.pin_id
      )
      UNION ALL
      SELECT
        ksp.pin_id,
        'displaced_vault'::text AS surface_name,
        ksp.first_seen_at AS anchor_ts
      FROM active_keywords ak
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = ${safeWid} AND ksp.keyword_id = ak.keyword_id AND ksp.is_displaced = TRUE
      WHERE NOT EXISTS (
        SELECT 1 FROM ws_ignored_pins wip
        WHERE wip.keyword_id = ksp.keyword_id AND wip.pin_id = ksp.pin_id
      )
        AND ${displacedDismissGuardSql}
      UNION ALL
      ${newbornUnionSql}
      UNION ALL
      SELECT
        ctp.pin_id,
        CASE WHEN ctp.source_type IN ('newborn', 'related') THEN ctp.source_type ELSE 'tracked' END AS surface_name,
        ctp.added_at AS anchor_ts
      FROM campaign_tracked_pins ctp
      JOIN active_campaigns ac_t ON ac_t.id = ctp.folder_id
      WHERE ctp.workspace_id = ${safeWid}
        AND ctp.is_active = TRUE
        AND ${ctpNotDismissedSql}
      UNION ALL
      SELECT
        cgn.candidate_pin_id AS pin_id,
        'related'::text AS surface_name,
        GREATEST(cpgs.created_at, COALESCE(cpgs.last_crawled_at, cpgs.created_at), COALESCE(cgn.extracted_at, cpgs.created_at)) AS anchor_ts
      FROM campaign_pin_graph_seeds cpgs
      JOIN active_campaigns ac_r ON ac_r.id = cpgs.folder_id
      JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cpgs.seed_pin_id
      WHERE cpgs.workspace_id = ${safeWid}
        AND (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_c WHERE cs_c.pin_id = cpgs.seed_pin_id AND cs_c.last_crawled_at IS NOT NULL))
        AND ${relNotDismissedSql}`;

  const notUmpDay1Sql = sqlFrag`NOT (
          ump.first_discovered_at IS NOT NULL AND ump.last_scraped_at IS NOT NULL
          AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date <= (ump.first_discovered_at AT TIME ZONE 'UTC')::date
        )`;

  const anchorExprSql = safeFid === null
    ? sqlFrag`CASE WHEN NOT (${notUmpDay1Sql}) THEN NULL::date ELSE (LEAST(b.local_anchor_ts, wnp.first_seen_at) AT TIME ZONE 'UTC')::date END AS anchor_date`
    : sqlFrag`CASE WHEN NOT (${notUmpDay1Sql}) THEN NULL::date ELSE (LEAST(b.local_anchor_ts, wnp.first_seen_at, ksp_a.min_ts, ctp_a.min_ts) AT TIME ZONE 'UTC')::date END AS anchor_date`;

  const anchorExtraJoinsSql = safeFid === null ? sqlFrag`` : sqlFrag`
      LEFT JOIN LATERAL (
        SELECT MIN(ksp_ws.first_seen_at) AS min_ts
        FROM keyword_serp_positions ksp_ws
        WHERE (${notUmpDay1Sql}) AND ksp_ws.workspace_id = ${safeWid} AND ksp_ws.pin_id = b.pin_id
          AND NOT EXISTS (SELECT 1 FROM ws_ignored_pins wip_ws WHERE wip_ws.keyword_id = ksp_ws.keyword_id AND wip_ws.pin_id = ksp_ws.pin_id)
      ) ksp_a ON TRUE
      LEFT JOIN LATERAL (
        SELECT MIN(ctp_ws.added_at) AS min_ts
        FROM campaign_tracked_pins ctp_ws
        WHERE (${notUmpDay1Sql}) AND ctp_ws.workspace_id = ${safeWid} AND ctp_ws.pin_id = b.pin_id AND ctp_ws.is_active = TRUE
      ) ctp_a ON TRUE`;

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
    )${standaloneKwCteSql},
    active_keywords AS MATERIALIZED (
      ${activeKeywordsBodySql}
    ),
    ws_ignored_pins AS MATERIALIZED (
      SELECT kip.keyword_id, kip.pin_id
      FROM keyword_ignored_pins kip
      WHERE kip.workspace_id = ${safeWid}
    ),
    ws_dismissed_pins AS MATERIALIZED (
      ${dismissedPinsCteSql}
    ),
    base_serp_and_tracked AS MATERIALIZED (
      SELECT
        m.pin_id,
        BOOL_OR(m.surface_name = 'active_serp') AS has_active_serp,
        BOOL_OR(m.surface_name IN ('tracked', 'newborn', 'related')) AS has_campaign_tracked,
        BOOL_OR(m.surface_name = 'displaced_vault') AS has_displaced_serp,
        COUNT(*) FILTER (WHERE m.surface_name = 'active_serp')::bigint AS active_serp_slots,
        MIN(m.anchor_ts) AS local_anchor_ts,
        CASE
          WHEN BOOL_OR(m.surface_name = 'newborn') THEN 'newborn'
          WHEN BOOL_OR(m.surface_name = 'related') THEN 'related'
          WHEN BOOL_OR(m.surface_name = 'displaced_vault') AND NOT BOOL_OR(m.surface_name = 'active_serp') THEN 'vault'
          ELSE NULL
        END AS discovery_surface
      FROM (
        ${k1SingleScanUnionSql}
      ) m
      GROUP BY m.pin_id
    ),
    live_universe AS MATERIALIZED (
      SELECT
        b.pin_id, b.has_active_serp, b.has_campaign_tracked, b.has_displaced_serp, b.active_serp_slots,
        (b.has_displaced_serp AND NOT b.has_active_serp) AS is_vault_only,
        b.discovery_surface,
        b.local_anchor_ts, ump.updated_at AS latest_crawled_at,
        ump.save_count, ump.repin_count, ump.is_hydrated, ump.is_linkless, ump.clean_domain, ump.domain,
        ump.creator_username, ump.created_at_pinterest, ump.first_discovered_at,
        ump.last_scraped_at, ump.updated_at, ump.daily_save_velocity, ump.daily_repin_velocity,
        ump.delta_saves_24h, ump.delta_repins_24h,
        ${anchorExprSql},
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN ump.clean_domain
          ELSE NULL::text
        END AS resolved_domain
      FROM base_serp_and_tracked b
      JOIN universal_master_pins ump ON ump.pin_id = b.pin_id
      LEFT JOIN workspace_newborn_pins wnp
        ON wnp.workspace_id = ${safeWid} AND wnp.pin_id = b.pin_id AND COALESCE(wnp.stage, '') <> 'discarded'
       AND (${notUmpDay1Sql})${anchorExtraJoinsSql}
      WHERE ${LIVE_UMP_FRAG}
    )${buildPulseGainingPinsCtesSql({ is3d })},
    ${buildPulseWinningCtesSql({ safeWid, safeFid, reuseHoistedIgnoredPins: true, reuseHoistedDismissedPins: true })},
    ${buildPulseKpiCtesSql({ windowDays })}
    SELECT
      kc.total_active_serp_pins, kc.total_active_serp_slots, kc.active_pins_24h,
      kg.pins_gaining_in_window, kg.total_window_saves_gain, kg.total_24h_saves_velocity,
      kg.total_24h_repins_delta, kg.fresh_rocket_pins_30d_count, kg.fresh_rocket_pins_14d_count,
      kg.vault_surge_pins_count, kg.domainless_viral_pins_count, kc.active_domains_24h,
      kg.active_creators_24h, kg.avg_velocity_24h, kg.max_velocity_24h, kg.total_delta_saves_24h,
      COALESCE(
        (SELECT json_agg(we.* ORDER BY we._sort_ord ASC) FROM winning_enriched we),
        '[]'::json
      ) AS winning_pins
    FROM kpis_cov kc
    CROSS JOIN kpis_gain kg;
  `;
  return { query, window: win, windowDays };
}

export function buildSinglePassBreakoutRadarSqlForTest(opts = {}) {
  return buildSinglePassBreakoutRadarSql(opts);
}

/**
 * Executes the single-pass Breakout Radar query directly on the pool (session default `jit = off`).
 */
export async function querySinglePassBreakoutRadar(sql, { wid = 1, folderIdNum = null, windowParam = '24h' } = {}) {
  const { query, window: win, windowDays } = buildSinglePassBreakoutRadarSql({ wid, folderIdNum, windowParam });
  const rows = await execComposedSql(sql, query.strings, ...query.values);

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
