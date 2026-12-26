/**
 * Pulse Breakout Radar Window, Top-N Ranking, Enrichment & KPI CTE Builders
 * (`src/modules/pulse/pulse-radar-window-sql.mjs`, `< 260 LOC`)
 *
 * Extracted from `src/modules/pulse/pulse-single-pass-sql.mjs` so each module
 * stays well under `< 420 LOC` with zero DAG cycles.
 */

import { eligibleExternalDomainSql } from '../../domain/pin-intelligence-domain.mjs';
import { buildCampaignNotDismissedPinSql } from '../workspaces/campaign-dismissals-sql.mjs';
import { creatorAttributionFlagsSql } from '../workspaces/entity-status-sql.mjs';
import { sqlFrag, fragSqlAdapter } from '../../lib/sql-fragments.mjs';
import {
  buildPulse3dGainsLateralFrag,
  buildPulseSaveVelocityLateralFrag,
  buildPulseRepinDeltaLateralFrag
} from './pulse-single-pass-helpers.mjs';

const GAINS_3D_LATERAL_FRAG = buildPulse3dGainsLateralFrag();
const SAVE_VEL_24H_FRAG = buildPulseSaveVelocityLateralFrag('lu', 'lu.anchor_date');
const REPIN_DELTA_GAIN_FRAG = buildPulseRepinDeltaLateralFrag('g', 'g.anchor_date');

export function buildPulseGainingPinsCtesSql({ is3d }) {
  if (is3d) {
    return sqlFrag`,
    gaining_pins AS MATERIALIZED (
      SELECT
        lu.pin_id, lu.has_active_serp, lu.has_campaign_tracked, lu.has_displaced_serp,
        lu.is_vault_only, lu.discovery_surface,
        (lu.created_at_pinterest IS NOT NULL AND lu.created_at_pinterest >= NOW() - INTERVAL '30 days') AS is_fresh_30d,
        (lu.created_at_pinterest IS NOT NULL AND lu.created_at_pinterest >= NOW() - INTERVAL '14 days') AS is_fresh_14d,
        lu.save_count, lu.repin_count, lu.is_hydrated, lu.is_linkless,
        lu.clean_domain, lu.domain, lu.creator_username, lu.created_at_pinterest,
        FALSE AS is_day1_blocked,
        p3.gains_3d,
        p3.gains_3d::double precision AS ws_win_gain,
        p3.daily_save_velocity, p3.delta_saves_24h, p3.delta_repins_24h
      FROM (
        SELECT lu.*, dt.d_today
        FROM live_universe lu
        CROSS JOIN (SELECT (NOW() AT TIME ZONE 'UTC')::date AS d_today) dt
        WHERE (CASE WHEN (
          lu.is_hydrated = TRUE
          AND COALESCE(lu.save_count, 0) < 10000001
          AND lu.anchor_date IS NOT NULL
          AND lu.anchor_date < dt.d_today
          AND NOT (lu.last_scraped_at IS NOT NULL AND (lu.last_scraped_at AT TIME ZONE 'UTC')::date <= lu.anchor_date)
          AND NOT (lu.first_discovered_at IS NOT NULL AND lu.last_scraped_at IS NOT NULL AND (lu.last_scraped_at AT TIME ZONE 'UTC')::date <= (lu.first_discovered_at AT TIME ZONE 'UTC')::date)
          AND (lu.last_scraped_at IS NULL OR (lu.last_scraped_at AT TIME ZONE 'UTC')::date >= (dt.d_today - 3))
        ) THEN TRUE ELSE FALSE END)
        OFFSET 0
      ) lu
      CROSS JOIN LATERAL (SELECT lu.d_today) dt
      ${GAINS_3D_LATERAL_FRAG}
      WHERE p3.gains_3d > 0
    )`;
  }
  return sqlFrag`,
    gaining_pins AS MATERIALIZED (
      SELECT
        g.pin_id, g.has_active_serp, g.has_campaign_tracked, g.has_displaced_serp,
        g.is_vault_only, g.discovery_surface,
        (g.created_at_pinterest IS NOT NULL AND g.created_at_pinterest >= NOW() - INTERVAL '30 days') AS is_fresh_30d,
        (g.created_at_pinterest IS NOT NULL AND g.created_at_pinterest >= NOW() - INTERVAL '14 days') AS is_fresh_14d,
        g.save_count, g.repin_count, g.is_hydrated, g.is_linkless,
        g.clean_domain, g.domain, g.creator_username, g.created_at_pinterest,
        g.is_day1_blocked, NULL::bigint AS gains_3d, g.ws_win_gain,
        g.ws_daily_save_velocity AS daily_save_velocity, g.ws_delta_saves_24h AS delta_saves_24h, ws_repin.delta_repins_24h
      FROM (
        SELECT
          lu.pin_id, lu.has_active_serp, lu.has_campaign_tracked, lu.has_displaced_serp,
          lu.is_vault_only, lu.discovery_surface,
          lu.save_count, lu.repin_count, lu.is_hydrated, lu.is_linkless, lu.clean_domain, lu.domain,
          lu.creator_username, lu.created_at_pinterest,
          lu.first_discovered_at,
          lu.last_scraped_at, lu.anchor_date, lu.daily_save_velocity, lu.daily_repin_velocity,
          lu.delta_saves_24h, lu.delta_repins_24h,
          ws_vel.is_day1_blocked, ws_vel.daily_save_velocity AS ws_daily_save_velocity,
          ws_vel.delta_saves_24h AS ws_delta_saves_24h, ws_vel.daily_save_velocity AS ws_win_gain
        FROM live_universe lu
        ${SAVE_VEL_24H_FRAG}
        WHERE lu.is_hydrated = TRUE
          AND lu.anchor_date IS NOT NULL
          AND NOT (lu.last_scraped_at IS NOT NULL AND (lu.last_scraped_at AT TIME ZONE 'UTC')::date <= lu.anchor_date)
          AND (
            lu.daily_save_velocity > 0
            OR lu.first_discovered_at IS NULL
            OR lu.last_scraped_at IS NULL
            OR lu.anchor_date > (lu.first_discovered_at AT TIME ZONE 'UTC')::date
            OR (lu.daily_save_velocity IS NULL AND lu.daily_repin_velocity IS NULL AND lu.delta_saves_24h IS NULL AND lu.delta_repins_24h IS NULL)
          )
      ) g
      ${REPIN_DELTA_GAIN_FRAG}
      WHERE g.ws_win_gain > 0
    )`;
}

export function buildPulseWinningCtesSql({
  safeWid,
  safeFid,
  reuseHoistedIgnoredPins = false,
  reuseHoistedDismissedPins = false
}) {
  const k2CreatorAttrFrag = creatorAttributionFlagsSql(fragSqlAdapter, {
    workspaceId: safeWid,
    folderId: safeFid,
    cpAlias: null,
    usernameExpr: 'wch.clean_handle'
  });
  const ctpNotDismissedFrag = reuseHoistedDismissedPins
    ? (safeFid !== null
      ? sqlFrag`NOT EXISTS (SELECT 1 FROM ws_dismissed_pins wdp WHERE wdp.pin_id = ctp.pin_id)`
      : sqlFrag`NOT EXISTS (SELECT 1 FROM ws_dismissed_pins wdp WHERE wdp.folder_id = ctp.folder_id AND wdp.pin_id = ctp.pin_id)`)
    : buildCampaignNotDismissedPinSql(fragSqlAdapter, {
      workspaceId: safeWid,
      folderIdExpr: 'ctp.folder_id',
      pinIdExpr: 'ctp.pin_id'
    });
  const ignoredPinsCteFrag = reuseHoistedIgnoredPins
    ? sqlFrag``
    : sqlFrag`,
    ws_ignored_pins AS MATERIALIZED (
      SELECT kip.keyword_id, kip.pin_id
      FROM keyword_ignored_pins kip
      WHERE kip.workspace_id = ${safeWid}
    )`;

  return sqlFrag`
    winning_pins_base AS MATERIALIZED (
      SELECT
        w.*,
        ROW_NUMBER() OVER (ORDER BY w.ws_win_gain DESC NULLS LAST, w.save_count DESC NULLS LAST, w.pin_id ASC) AS _sort_ord
      FROM (
        (SELECT gp.* FROM gaining_pins gp ORDER BY gp.ws_win_gain DESC NULLS LAST, gp.save_count DESC NULLS LAST, gp.pin_id ASC LIMIT 350)
        UNION
        (SELECT gp.* FROM gaining_pins gp WHERE gp.is_fresh_30d = TRUE ORDER BY gp.ws_win_gain DESC NULLS LAST, gp.save_count DESC NULLS LAST, gp.pin_id ASC LIMIT 150)
        UNION
        (SELECT gp.* FROM gaining_pins gp WHERE gp.is_vault_only = TRUE ORDER BY gp.ws_win_gain DESC NULLS LAST, gp.save_count DESC NULLS LAST, gp.pin_id ASC LIMIT 200)
      ) w
    ),
    kw_folders AS MATERIALIZED (
      SELECT acki.keyword_id,
        jsonb_agg(jsonb_build_object('folder_id', acki.folder_id, 'folder_name', acki.folder_name, 'folder_color', acki.folder_color) ORDER BY acki.folder_name ASC) AS folders
      FROM active_campaign_kw_items acki
      GROUP BY acki.keyword_id
    ),
    active_kw_meta AS MATERIALIZED (
      SELECT tk.id AS keyword_id, tk.keyword, tk.canonical_keyword, tk.category
      FROM active_keywords ak
      JOIN tracked_keywords tk ON tk.id = ak.keyword_id
    )${ignoredPinsCteFrag},
    winning_serp_agg AS MATERIALIZED (
      SELECT
        ksp.pin_id,
        jsonb_agg(
          jsonb_build_object(
            'keyword_id', ksp.keyword_id, 'keyword_text', akm.keyword, 'keyword_slug', akm.canonical_keyword,
            'keyword_category', COALESCE(NULLIF(akm.category, ''), 'General'),
            'rank_position', CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.rank_position, 0) ELSE NULL END,
            'prev_rank_position', CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.prev_rank_position, 0) ELSE NULL END,
            'guest_rank_position', CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.guest_rank_position, 0) ELSE NULL END,
            'prev_guest_rank_position', CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.prev_guest_rank_position, 0) ELSE NULL END,
            'last_known_rank', NULLIF(ksp.last_known_rank, 0),
            'last_known_guest_rank', NULLIF(ksp.last_known_guest_rank, 0),
            'auth_last_seen_at', ksp.auth_last_seen_at, 'guest_last_seen_at', ksp.guest_last_seen_at,
            'is_displaced', ksp.is_displaced,
            'folders', COALESCE(kwf.folders, '[]'::jsonb)
          )
          ORDER BY ksp.is_displaced ASC, NULLIF(ksp.rank_position, 0) ASC NULLS LAST, NULLIF(ksp.guest_rank_position, 0) ASC NULLS LAST, NULLIF(ksp.last_known_rank, 0) ASC NULLS LAST, NULLIF(ksp.last_known_guest_rank, 0) ASC NULLS LAST, ksp.keyword_id ASC
        ) AS serp_keywords
      FROM winning_pins_base wpb
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${safeWid} AND ksp.pin_id = wpb.pin_id
      JOIN active_kw_meta akm ON akm.keyword_id = ksp.keyword_id
      LEFT JOIN kw_folders kwf ON kwf.keyword_id = ksp.keyword_id
      LEFT JOIN ws_ignored_pins wip ON wip.keyword_id = ksp.keyword_id AND wip.pin_id = ksp.pin_id
      WHERE ksp.is_displaced IN (FALSE, TRUE)
        AND wip.pin_id IS NULL
      GROUP BY ksp.pin_id
    ),
    winning_creator_attr AS MATERIALIZED (
      SELECT
        wch.clean_handle,
        ${k2CreatorAttrFrag} AS attr_json
      FROM (
        SELECT DISTINCT NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(wpb.creator_username, ''), '@', ''))), '') AS clean_handle
        FROM winning_pins_base wpb
      ) wch
      WHERE wch.clean_handle IS NOT NULL
    ),
    winning_enriched AS (
      SELECT
        wpb._sort_ord,
        wpb.pin_id, wpb.has_active_serp, wpb.has_campaign_tracked, wpb.has_displaced_serp,
        wpb.is_vault_only, wpb.discovery_surface,
        wpb.is_fresh_30d, wpb.is_fresh_14d, wpb.save_count, wpb.repin_count, wpb.is_hydrated, wpb.is_linkless,
        wpb.clean_domain, wpb.domain, ump.destination_url, wpb.creator_username, wpb.created_at_pinterest,
        wpb.daily_save_velocity, wpb.delta_saves_24h, wpb.delta_repins_24h,
        wpb.is_day1_blocked, wpb.gains_3d, wpb.ws_win_gain,
        COALESCE(NULLIF(ump.title, ''), '') AS title, COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
        COALESCE(NULLIF(ump.board_name, ''), '') AS board_name, COALESCE(ump.url_global_saves, 0) AS url_global_saves,
        CASE WHEN ump.dominant_color NOT IN ('', '#888888', '#1e1e24', '#000000', '#18181b') THEN ump.dominant_color ELSE NULL END AS dominant_color,
        CASE
          WHEN jsonb_typeof(ump.visual_annotations) <> 'array' THEN '[]'::jsonb
          WHEN jsonb_array_length(ump.visual_annotations) > 9 THEN
            COALESCE((
              SELECT jsonb_agg(va.elem ORDER BY va.ord)
              FROM jsonb_array_elements(ump.visual_annotations) WITH ORDINALITY AS va(elem, ord)
              WHERE va.ord <= 9
            ), '[]'::jsonb)
          ELSE ump.visual_annotations
        END AS visual_annotations,
        COALESCE(NULLIF(ump.creation_method, ''), 'pinterest_platform') AS creation_method,
        COALESCE((wca.attr_json->>'has_creator_studio')::boolean, FALSE) AS has_creator_studio,
        wca.attr_json->>'profile_status' AS profile_status,
        EXISTS (
          SELECT 1 FROM workspace_watchlist ww_p
          WHERE ww_p.workspace_id = ${safeWid} AND ww_p.entity_type = 'pin' AND ww_p.entity_key = wpb.pin_id
        ) AS is_watchlisted,
        COALESCE(wsa.serp_keywords, '[]'::jsonb) AS serp_keywords,
        COALESCE(wtk.tracked_folders, '[]'::jsonb) AS tracked_folders,
        COALESCE(wtk.tracked_sources, ARRAY[]::text[]) AS tracked_sources,
        wtk.matched_keyword_id, COALESCE(wtk.matched_keyword_text, '') AS matched_keyword_text,
        COALESCE(wtk.matched_keyword_slug, '') AS matched_keyword_slug, COALESCE(wtk.matched_keyword_category, '') AS matched_keyword_category
      FROM winning_pins_base wpb
      LEFT JOIN winning_serp_agg wsa ON wsa.pin_id = wpb.pin_id
      LEFT JOIN winning_creator_attr wca
        ON wca.clean_handle = NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(wpb.creator_username, ''), '@', ''))), '')
      JOIN universal_master_pins ump ON ump.pin_id = wpb.pin_id
      LEFT JOIN LATERAL (
        SELECT
          tr.folders AS tracked_folders, tr.tracked_sources,
          tk_m.id::int AS matched_keyword_id, tk_m.keyword AS matched_keyword_text,
          tk_m.canonical_keyword AS matched_keyword_slug, COALESCE(NULLIF(tk_m.category, ''), 'General') AS matched_keyword_category
        FROM (
          SELECT
            jsonb_agg(DISTINCT jsonb_build_object('folder_id', ac.id, 'folder_name', ac.name, 'folder_color', ac.color)) AS folders,
            ARRAY_AGG(DISTINCT ctp.source_type) FILTER (WHERE NULLIF(BTRIM(ctp.source_type), '') IS NOT NULL) AS tracked_sources,
            MAX(NULLIF(BTRIM(ctp.seed_query), '')) AS seed_query
          FROM campaign_tracked_pins ctp
          JOIN active_campaigns ac ON ac.id = ctp.folder_id
          WHERE wpb.has_campaign_tracked = TRUE
            AND ctp.workspace_id = ${safeWid} AND ctp.pin_id = wpb.pin_id AND ctp.is_active = TRUE
            AND ${ctpNotDismissedFrag}
        ) tr
        LEFT JOIN LATERAL (
          SELECT tk.id, tk.keyword, tk.canonical_keyword, tk.category
          FROM active_keywords ak
          JOIN tracked_keywords tk ON tk.id = ak.keyword_id
          WHERE tr.seed_query IS NOT NULL AND LOWER(BTRIM(tk.keyword)) = LOWER(BTRIM(tr.seed_query))
          ORDER BY tk.id ASC LIMIT 1
        ) tk_m ON TRUE
        WHERE tr.folders IS NOT NULL OR tr.tracked_sources IS NOT NULL OR tr.seed_query IS NOT NULL
      ) wtk ON TRUE
    )`;
}

export function buildPulseKpiCtesSql({ windowDays }) {
  const domEligibleFrag = eligibleExternalDomainSql(fragSqlAdapter, 'd.dom');
  return sqlFrag`
    kpis_domains AS (
      SELECT COUNT(*)::bigint AS active_domains_24h
      FROM (
        SELECT DISTINCT lu.resolved_domain AS dom
        FROM live_universe lu
        WHERE lu.resolved_domain IS NOT NULL
        OFFSET 0
      ) d
      WHERE ${domEligibleFrag}
    ),
    kpis_cov AS (
      SELECT
        COUNT(*) FILTER (WHERE lu.has_active_serp OR lu.has_campaign_tracked)::bigint AS total_active_serp_pins,
        COALESCE(SUM(lu.active_serp_slots), 0)::bigint AS total_active_serp_slots,
        COUNT(*) FILTER (
          WHERE (lu.has_active_serp OR lu.has_campaign_tracked) AND lu.is_hydrated = TRUE
            AND GREATEST(lu.last_scraped_at, lu.local_anchor_ts) >= wc.win_cutoff
        )::bigint AS active_pins_24h,
        (SELECT active_domains_24h FROM kpis_domains) AS active_domains_24h
      FROM live_universe lu
      CROSS JOIN (SELECT NOW() - (${windowDays}::int * INTERVAL '1 day') AS win_cutoff) wc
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
    )`;
}
