/**
 * Single Sub-5ms Workspace-Anchored Daily Velocity Contract
 * (`src/modules/workspaces/workspace-velocity-sql.mjs`)
 *
 * Layer-3 pure leaf inside `src/modules/workspaces/` (`< 300 LOC`, 0 SCCs).
 * Imports ONLY `../../lib/sql-guards.mjs` and `./settings-helpers.mjs`.
 *
 * Guarantees:
 * - Multi-surface earliest workspace admission UTC date (`(MIN(anchor_ts) AT TIME ZONE 'UTC')::date`)
 *   across all 6 active workspace surfaces:
 *     1. Active + Displaced `keyword_serp_positions` (excluding `keyword_ignored_pins`,
 *        scoped to active `workspace_keywords` or active `keyword_folder_items`)
 *     2. `workspace_newborn_pins` (`stage <> 'discarded'`)
 *     3. `campaign_tracked_pins` (`is_active = TRUE`)
 *     4. `workspace_watchlist` (`entity_type = 'pin'`)
 *     5. `workspace_creator_tracked_pins` (`is_active = TRUE`)
 *     6. Active `full_sweep` watchlist creator `competitor_board_pins`
 * - Day-1 Guard: latest metric date <= anchor_date OR < 2 post-anchor non-null metric rows -> NULL.
 * - Zero-Buffer Fast Path: when the pin's pre-anchor master baseline already satisfies the workspace
 *   anchor (`anchor_date <= (ump.first_discovered_at AT TIME ZONE 'UTC')::date` and `last_scraped_at`
 *   is strictly after `anchor_date`), reuses `ump.daily_save_velocity`/`ump.daily_repin_velocity`
 *   with `0` extra `pins_daily_metrics` buffer hits.
 * - `One-Time Filter` Lateral Escalation: ONLY when `needs_ws_escalation = TRUE`, runs inner
 *   `LEFT JOIN LATERAL (... WHERE needs_ws_escalation ... ORDER BY pdm.recorded_date DESC LIMIT 2)`
 *   strictly filtering `pdm.save_count IS NOT NULL` for saves and independently
 *   `pdm.repin_count IS NOT NULL` for repins, suppressing `0 -> >=100` delayed hydration spikes
 *   and `10,000,001` (`10M+`) ceiling transitions to `0`, and clamping anomalies at `25,000`/day.
 */

import { assertSafeSqlColumn, assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import { parsePositiveWorkspaceId } from './settings-helpers.mjs';

const DAILY_VELOCITY_CAP = 25000;
const PINTEREST_CEILING_VALUE = 10000001;

function rawSql(sql, text) {
  if (sql && typeof sql.unsafe === 'function') {
    return sql.unsafe(text);
  }
  return {
    __sqlFrag: true,
    strings: [text],
    raw: [text],
    args: [],
    toString: () => text
  };
}

/**
 * Emits a named CTE (`<anchorCteName>`) returning `(pin_id, anchor_ts, anchor_date)` for all
 * `pin_id`s in `pinIdsCteName` across all 6 active workspace surfaces (plus optional crawled
 * `campaign_pin_graph_seeds` when `includeCrawledGraphSeeds = true`).
 */
export function buildWorkspacePinAdmissionAnchorsCteSql(
  sql,
  {
    wid,
    pinIdsCteName = 'target_pins',
    pinIdColumn = 'pin_id',
    anchorCteName = 'ws_pin_anchors',
    includeCrawledGraphSeeds = false
  } = {}
) {
  const safeWid = parsePositiveWorkspaceId(wid);
  const safePinCte = assertSafeTableAlias(pinIdsCteName);
  const safePinCol = assertSafeTableAlias(pinIdColumn);
  const safeAnchorCte = assertSafeTableAlias(anchorCteName);
  const pinCteRef = rawSql(sql, safePinCte);
  const pinColRef = rawSql(sql, safePinCol);
  const anchorCteRef = rawSql(sql, safeAnchorCte);

  if (safeWid === null) {
    return sql`
      ${anchorCteRef} AS (
        SELECT DISTINCT ${pinColRef} AS pin_id, NULL::timestamptz AS anchor_ts, NULL::date AS anchor_date
        FROM ${pinCteRef}
      )
    `;
  }

  const crawledSeedBranchSql = includeCrawledGraphSeeds
    ? sql`
        UNION ALL
        SELECT
          cpgs_va.seed_pin_id AS pin_id,
          GREATEST(cpgs_va.created_at, COALESCE(cpgs_va.last_crawled_at, cpgs_va.created_at)) AS anchor_ts
        FROM campaign_pin_graph_seeds cpgs_va
        WHERE cpgs_va.workspace_id = ${safeWid}
          AND cpgs_va.status = 'crawled'
          AND cpgs_va.seed_pin_id IN (SELECT ${pinColRef} FROM ${pinCteRef})
      `
    : rawSql(sql, '');

  return sql`
    ${anchorCteRef} AS (
      SELECT
        a.pin_id,
        MIN(a.anchor_ts) AS anchor_ts,
        (MIN(a.anchor_ts) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM (
        SELECT ksp_va.pin_id, ksp_va.first_seen_at AS anchor_ts
        FROM keyword_serp_positions ksp_va
        WHERE ksp_va.workspace_id = ${safeWid}
          AND ksp_va.pin_id IN (SELECT ${pinColRef} FROM ${pinCteRef})
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip_va
            WHERE kip_va.workspace_id = ${safeWid}
              AND kip_va.keyword_id = ksp_va.keyword_id
              AND kip_va.pin_id = ksp_va.pin_id
          )
          AND (
            EXISTS (
              SELECT 1 FROM workspace_keywords wk_va
              WHERE wk_va.workspace_id = ${safeWid}
                AND wk_va.keyword_id = ksp_va.keyword_id
                AND wk_va.is_active = TRUE
            )
            OR EXISTS (
              SELECT 1 FROM keyword_folder_items kfi_va
              JOIN keyword_folders kf_va ON kf_va.id = kfi_va.folder_id
              WHERE kfi_va.keyword_id = ksp_va.keyword_id
                AND kfi_va.workspace_id = ${safeWid}
                AND kfi_va.is_active = TRUE
                AND kf_va.workspace_id = ${safeWid}
            )
          )
        UNION ALL
        SELECT wnp_va.pin_id, wnp_va.first_seen_at AS anchor_ts
        FROM workspace_newborn_pins wnp_va
        WHERE wnp_va.workspace_id = ${safeWid}
          AND wnp_va.stage <> 'discarded'
          AND wnp_va.pin_id IN (SELECT ${pinColRef} FROM ${pinCteRef})
        UNION ALL
        SELECT ct_va.pin_id, ct_va.added_at AS anchor_ts
        FROM campaign_tracked_pins ct_va
        WHERE ct_va.workspace_id = ${safeWid}
          AND ct_va.is_active = TRUE
          AND ct_va.pin_id IN (SELECT ${pinColRef} FROM ${pinCteRef})
        UNION ALL
        SELECT tp_ww.pin_id, ww_va.created_at AS anchor_ts
        FROM (SELECT DISTINCT ${pinColRef} AS pin_id FROM ${pinCteRef}) tp_ww
        JOIN workspace_watchlist ww_va
          ON ww_va.workspace_id = ${safeWid}
         AND ww_va.entity_type = 'pin'
         AND LOWER(ww_va.entity_key) = LOWER(tp_ww.pin_id)
        UNION ALL
        SELECT wctp_va.pin_id, wctp_va.enrolled_at AS anchor_ts
        FROM workspace_creator_tracked_pins wctp_va
        WHERE wctp_va.workspace_id = ${safeWid}
          AND wctp_va.is_active = TRUE
          AND wctp_va.pin_id IN (SELECT ${pinColRef} FROM ${pinCteRef})
        UNION ALL
        SELECT
          cbp_va.pin_id,
          GREATEST(ww_cva.created_at, COALESCE(cbp_va.discovered_at, ww_cva.created_at)) AS anchor_ts
        FROM competitor_board_pins cbp_va
        JOIN competitor_profiles cp_va ON cp_va.id = cbp_va.competitor_id
        JOIN workspace_watchlist ww_cva
          ON ww_cva.workspace_id = ${safeWid}
         AND ww_cva.entity_type = 'creator'
         AND ww_cva.sweep_mode = 'full_sweep'
         AND ww_cva.is_paused = FALSE
         AND LOWER(ww_cva.entity_key) = LOWER(cp_va.username)
        WHERE cbp_va.pin_id IN (SELECT ${pinColRef} FROM ${pinCteRef})
        ${crawledSeedBranchSql}
      ) a
      GROUP BY a.pin_id
    )
  `;
}

/**
 * Emits a `LEFT JOIN LATERAL (...) <lateralAlias> ON TRUE` fragment computing workspace-anchored
 * `daily_save_velocity`, `daily_repin_velocity`, `delta_saves_24h`, `delta_repins_24h`,
 * `has_multi_day_saves`, `has_multi_day_repins`, `is_day1_blocked`, and `needs_ws_escalation`.
 *
 * Uses Zero-Buffer Fast Path when `anchor_date <= (ump.first_discovered_at AT TIME ZONE 'UTC')::date`
 * and `One-Time Filter` inside inner `LIMIT 2` LATERAL subqueries when `needs_ws_escalation = TRUE`.
 */
export function buildWorkspaceDailyVelocityLateralSql(
  sql,
  {
    pinIdExpr = 'ump.pin_id',
    umpAlias = 'ump',
    anchorDateCol = 'pa.anchor_date',
    lateralAlias = 'ws_vel'
  } = {}
) {
  const pinCol = assertSafeSqlColumn(pinIdExpr);
  const ump = assertSafeTableAlias(umpAlias);
  const anchorCol = assertSafeSqlColumn(anchorDateCol);
  const lat = assertSafeTableAlias(lateralAlias);
  const cap = DAILY_VELOCITY_CAP;
  const ceil = PINTEREST_CEILING_VALUE;

  const saveVelExpr = `CASE
        WHEN ws_gate.is_day1_blocked THEN NULL::double precision
        WHEN NOT ws_gate.needs_ws_escalation THEN
          CASE
            WHEN ws_gate.master_save_vel IS NULL THEN NULL::double precision
            WHEN ws_gate.ump_save_count = ${ceil} THEN 0::double precision
            ELSE LEAST(${cap}::double precision, GREATEST(0::double precision, ws_gate.master_save_vel))
          END
        WHEN COALESCE(ws_save_lat.row_cnt, 0) < 2
          OR ws_save_lat.cur_date IS NULL
          OR ws_save_lat.cur_date <= ws_gate.anchor_date
          THEN NULL::double precision
        WHEN ws_save_lat.cur_saves = ${ceil}
          OR (ws_save_lat.prev_saves = ${ceil} AND ws_save_lat.cur_saves > ${ceil})
          THEN 0::double precision
        WHEN ws_save_lat.prev_saves IS NULL
          OR ws_save_lat.prev_saves < 0
          OR (ws_save_lat.prev_saves = 0 AND COALESCE(ws_save_lat.prev_is_hydrated, FALSE) = FALSE)
          OR (ws_save_lat.prev_saves = 0 AND ws_save_lat.cur_saves >= 100)
          OR (ws_save_lat.prev_saves = 0 AND ws_save_lat.cur_saves > 0 AND NOT (
            (ws_save_lat.cur_date - ws_save_lat.prev_date) >= 1
            AND COALESCE(ws_save_lat.cur_repins, 0) < 25
            AND (ws_save_lat.cur_saves < 25 OR (
              ws_gate.created_at_pinterest IS NOT NULL
              AND EXTRACT(EPOCH FROM (NOW() - ws_gate.created_at_pinterest)) >= 0
              AND EXTRACT(EPOCH FROM (NOW() - ws_gate.created_at_pinterest)) / 86400.0 <= 14
              AND ws_save_lat.cur_saves < 50
            ))
          ))
          OR (COALESCE(ws_save_lat.prev_repins, 0) > 0 AND ws_save_lat.prev_saves = ws_save_lat.prev_repins
              AND ws_save_lat.cur_saves > COALESCE(NULLIF(ws_save_lat.cur_repins, 0), ws_save_lat.prev_repins) * 1.35)
          OR (COALESCE(ws_save_lat.prev_repins, 0) = 0 AND COALESCE(ws_save_lat.cur_repins, 0) >= 25
              AND ws_save_lat.cur_saves >= ws_save_lat.prev_saves * 2.5)
          OR (ws_save_lat.prev_saves > 0 AND ws_save_lat.cur_saves >= ws_save_lat.prev_saves * 4
              AND (ws_save_lat.cur_saves - ws_save_lat.prev_saves) >= 2500)
          OR (ws_save_lat.prev_saves < 500 AND (ws_save_lat.cur_saves - ws_save_lat.prev_saves) > 2000
              AND (ws_save_lat.cur_saves::numeric / GREATEST(1, ws_save_lat.prev_saves)) > 20)
          THEN 0::double precision
        ELSE LEAST(
          ${cap}::double precision,
          ROUND(
            GREATEST(0, ws_save_lat.cur_saves - ws_save_lat.prev_saves)::numeric
            / GREATEST(1, (ws_save_lat.cur_date - ws_save_lat.prev_date)),
            2
          )::double precision
        )
      END`;

  const repinVelExpr = `CASE
        WHEN ws_gate.is_day1_blocked THEN NULL::double precision
        WHEN NOT ws_gate.needs_ws_escalation THEN
          CASE
            WHEN ws_gate.master_repin_vel IS NULL THEN NULL::double precision
            WHEN ws_gate.ump_repin_count = ${ceil} THEN 0::double precision
            ELSE LEAST(${cap}::double precision, GREATEST(0::double precision, ws_gate.master_repin_vel))
          END
        WHEN COALESCE(ws_repin_lat.row_cnt, 0) < 2
          OR ws_repin_lat.cur_date IS NULL
          OR ws_repin_lat.cur_date <= ws_gate.anchor_date
          THEN NULL::double precision
        WHEN ws_repin_lat.cur_repins = ${ceil}
          OR (ws_repin_lat.prev_repins = ${ceil} AND ws_repin_lat.cur_repins > ${ceil})
          THEN 0::double precision
        WHEN ws_repin_lat.prev_repins IS NULL
          OR ws_repin_lat.prev_repins < 0
          OR (ws_repin_lat.prev_repins = 0 AND COALESCE(ws_repin_lat.prev_is_hydrated, FALSE) = FALSE)
          OR (ws_repin_lat.prev_repins = 0 AND ws_repin_lat.cur_repins >= 25)
          OR (ws_repin_lat.prev_repins > 0 AND ws_repin_lat.prev_repins < 100 AND ws_repin_lat.cur_repins >= 500
              AND (ws_repin_lat.cur_saves IS NULL OR ws_repin_lat.prev_saves IS NULL
                OR GREATEST(0, ws_repin_lat.cur_saves - ws_repin_lat.prev_saves) < (ws_repin_lat.cur_repins - ws_repin_lat.prev_repins) * 0.25))
          OR (ws_repin_lat.prev_repins > 0 AND ws_repin_lat.cur_repins >= ws_repin_lat.prev_repins * 4
              AND (ws_repin_lat.cur_repins - ws_repin_lat.prev_repins) >= 200
              AND (ws_repin_lat.cur_saves IS NULL OR ws_repin_lat.prev_saves IS NULL
                OR GREATEST(0, ws_repin_lat.cur_saves - ws_repin_lat.prev_saves) < (ws_repin_lat.cur_repins - ws_repin_lat.prev_repins) * 0.15))
          THEN 0::double precision
        ELSE LEAST(
          ${cap}::double precision,
          ROUND(
            GREATEST(0, ws_repin_lat.cur_repins - ws_repin_lat.prev_repins)::numeric
            / GREATEST(1, (ws_repin_lat.cur_date - ws_repin_lat.prev_date)),
            2
          )::double precision
        )
      END`;

  const fragment = `LEFT JOIN LATERAL (
    SELECT
      ws_eval.anchor_date,
      ws_eval.is_day1_blocked,
      ws_eval.needs_ws_escalation,
      ws_eval.has_multi_day_saves,
      ws_eval.has_multi_day_repins,
      ws_eval.daily_save_velocity,
      ws_eval.daily_repin_velocity,
      CASE WHEN ws_eval.daily_save_velocity IS NOT NULL THEN LEAST(${cap}::bigint, ROUND(ws_eval.daily_save_velocity::numeric)::bigint) ELSE NULL::bigint END AS delta_saves_24h,
      CASE WHEN ws_eval.daily_repin_velocity IS NOT NULL THEN LEAST(${cap}::bigint, ROUND(ws_eval.daily_repin_velocity::numeric)::bigint) ELSE NULL::bigint END AS delta_repins_24h
    FROM (
      SELECT
        ws_gate.anchor_date,
        ws_gate.is_day1_blocked,
        ws_gate.needs_ws_escalation,
        CASE
          WHEN ws_gate.is_day1_blocked THEN FALSE
          WHEN NOT ws_gate.needs_ws_escalation THEN (ws_gate.master_save_vel IS NOT NULL)
          ELSE (COALESCE(ws_save_lat.row_cnt, 0) >= 2 AND ws_save_lat.cur_date > ws_gate.anchor_date)
        END AS has_multi_day_saves,
        CASE
          WHEN ws_gate.is_day1_blocked THEN FALSE
          WHEN NOT ws_gate.needs_ws_escalation THEN (ws_gate.master_repin_vel IS NOT NULL)
          ELSE (COALESCE(ws_repin_lat.row_cnt, 0) >= 2 AND ws_repin_lat.cur_date > ws_gate.anchor_date)
        END AS has_multi_day_repins,
        (${saveVelExpr}) AS daily_save_velocity,
        (${repinVelExpr}) AS daily_repin_velocity
      FROM (
        SELECT
          (${anchorCol})::date AS anchor_date,
          ${pinCol} AS pin_id,
          ${ump}.save_count AS ump_save_count,
          ${ump}.repin_count AS ump_repin_count,
          ${ump}.daily_save_velocity AS master_save_vel,
          ${ump}.daily_repin_velocity AS master_repin_vel,
          ${ump}.created_at_pinterest AS created_at_pinterest,
          (
            (${anchorCol})::date IS NULL
            OR (${ump}.last_scraped_at IS NOT NULL AND (${ump}.last_scraped_at AT TIME ZONE 'UTC')::date <= (${anchorCol})::date)
            OR (${ump}.last_scraped_at IS NULL AND ${ump}.daily_save_velocity IS NULL AND ${ump}.daily_repin_velocity IS NULL)
          ) AS is_day1_blocked,
          (
            (${anchorCol})::date IS NOT NULL
            AND NOT (${ump}.last_scraped_at IS NOT NULL AND (${ump}.last_scraped_at AT TIME ZONE 'UTC')::date <= (${anchorCol})::date)
            AND NOT (${ump}.last_scraped_at IS NULL AND ${ump}.daily_save_velocity IS NULL AND ${ump}.daily_repin_velocity IS NULL)
            AND (
              ${ump}.first_discovered_at IS NULL
              OR ${ump}.last_scraped_at IS NULL
              OR (${anchorCol})::date > (${ump}.first_discovered_at AT TIME ZONE 'UTC')::date
            )
          ) AS needs_ws_escalation
      ) ws_gate
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*)::int AS row_cnt,
          (ARRAY_AGG(t_s.recorded_date ORDER BY t_s.recorded_date DESC))[1] AS cur_date,
          (ARRAY_AGG(t_s.recorded_date ORDER BY t_s.recorded_date DESC))[2] AS prev_date,
          (ARRAY_AGG(t_s.save_count ORDER BY t_s.recorded_date DESC))[1] AS cur_saves,
          (ARRAY_AGG(t_s.save_count ORDER BY t_s.recorded_date DESC))[2] AS prev_saves,
          (ARRAY_AGG(t_s.repin_count ORDER BY t_s.recorded_date DESC))[1] AS cur_repins,
          (ARRAY_AGG(t_s.repin_count ORDER BY t_s.recorded_date DESC))[2] AS prev_repins,
          (ARRAY_AGG(t_s.is_hydrated ORDER BY t_s.recorded_date DESC))[2] AS prev_is_hydrated
        FROM (
          SELECT pdm.recorded_date, pdm.save_count, pdm.repin_count, pdm.is_hydrated
          FROM pins_daily_metrics pdm
          WHERE ws_gate.needs_ws_escalation
            AND pdm.pin_id = ws_gate.pin_id
            AND pdm.recorded_date >= ws_gate.anchor_date
            AND pdm.save_count IS NOT NULL
          ORDER BY pdm.recorded_date DESC
          LIMIT 2
        ) t_s
      ) ws_save_lat ON TRUE
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*)::int AS row_cnt,
          (ARRAY_AGG(t_r.recorded_date ORDER BY t_r.recorded_date DESC))[1] AS cur_date,
          (ARRAY_AGG(t_r.recorded_date ORDER BY t_r.recorded_date DESC))[2] AS prev_date,
          (ARRAY_AGG(t_r.repin_count ORDER BY t_r.recorded_date DESC))[1] AS cur_repins,
          (ARRAY_AGG(t_r.repin_count ORDER BY t_r.recorded_date DESC))[2] AS prev_repins,
          (ARRAY_AGG(t_r.save_count ORDER BY t_r.recorded_date DESC))[1] AS cur_saves,
          (ARRAY_AGG(t_r.save_count ORDER BY t_r.recorded_date DESC))[2] AS prev_saves,
          (ARRAY_AGG(t_r.is_hydrated ORDER BY t_r.recorded_date DESC))[2] AS prev_is_hydrated
        FROM (
          SELECT pdm.recorded_date, pdm.repin_count, pdm.save_count, pdm.is_hydrated
          FROM pins_daily_metrics pdm
          WHERE ws_gate.needs_ws_escalation
            AND pdm.pin_id = ws_gate.pin_id
            AND pdm.recorded_date >= ws_gate.anchor_date
            AND pdm.repin_count IS NOT NULL
          ORDER BY pdm.recorded_date DESC
          LIMIT 2
        ) t_r
      ) ws_repin_lat ON TRUE
    ) ws_eval
  ) ${lat} ON TRUE`;

  return rawSql(sql, fragment);
}
