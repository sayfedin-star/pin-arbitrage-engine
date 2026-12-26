/**
 * src/modules/domains/dossier-blueprint-scope-sql.mjs
 *
 * Scoped pin-universe & column-projection SQL fragments for Domain Deep Dossier (`< 160 LOC`).
 * Extracted from `src/modules/domains/dossier-blueprint-queries.mjs`.
 */

import { TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../lib/live-pin-sql.mjs';
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import { creatorNotPersonalStatusSql, creatorNotRemoved404StatusSql } from '../workspaces/entity-status-sql.mjs';
import {
  buildWorkspaceGains7dLateralSql,
  buildWorkspaceGains7dSelectSql
} from '../workspaces/workspace-gains-lateral-sql.mjs';
import { sqlFrag, fragSqlAdapter } from '../../lib/sql-fragments.mjs';

const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump')]);
const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);

export function buildDomainWorkspaceGains7dLateralFrag({
  pinIdExpr = 'ump.pin_id',
  umpAlias = 'ump',
  anchorDateCol = 'resolved_anchor.anchor_date',
  isDeletedExpr = 'ws_vel.is_tombstoned',
  lateralAlias = 'ws_span'
} = {}) {
  return buildWorkspaceGains7dLateralSql(fragSqlAdapter, {
    pinIdExpr,
    umpAlias,
    anchorDateCol,
    isDeletedExpr,
    lateralAlias
  });
}

export function buildDossierUmpColumnsSql(
  activeSurfaceExpr,
  { anchorDateCol = 'resolved_anchor.anchor_date', lateralAlias = 'ws_span' } = {}
) {
  const gains7dSelectFrag = buildWorkspaceGains7dSelectSql(fragSqlAdapter, {
    umpAlias: 'ump',
    anchorDateCol,
    isDeletedExpr: 'ws_vel.is_tombstoned',
    lateralAlias,
    outputAlias: 'gains_7d'
  });
  return sqlFrag`
    ump.title,
    ump.description,
    ump.destination_url,
    ump.image_url,
    COALESCE(ump.creator_username, '') AS creator_username,
    ump.board_name,
    ump.save_count::bigint AS saves,
    ump.repin_count::bigint AS repins,
    ump.comment_count::int AS comments,
    ump.share_count::int AS shares,
    ump.reaction_count::int AS reactions,
    ump.url_global_saves::bigint AS url_global_saves,
    COALESCE(ump.is_hydrated, FALSE) AS is_hydrated,
    ${activeSurfaceExpr} AS is_active_surface,
    CASE WHEN ws_vel.daily_save_velocity IS NOT NULL THEN ws_vel.daily_save_velocity::numeric ELSE NULL::numeric END AS velocity,
    CASE WHEN ws_vel.daily_repin_velocity IS NOT NULL THEN ws_vel.daily_repin_velocity::numeric ELSE NULL::numeric END AS repin_velocity,
    CASE WHEN ws_vel.delta_saves_24h IS NOT NULL THEN ws_vel.delta_saves_24h::bigint ELSE NULL::bigint END AS delta_saves_24h,
    CASE WHEN ws_vel.delta_repins_24h IS NOT NULL THEN ws_vel.delta_repins_24h::bigint ELSE NULL::bigint END AS delta_repins_24h,
    ${gains7dSelectFrag},
    ump.dominant_color,
    COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
    ump.created_at_pinterest,
    ump.first_discovered_at,
    ump.creation_method,
    ump.is_video,
    ump.alt_text,
    COALESCE(ump.metadata->>'aspect_ratio', '2:3') AS aspect_ratio,
    ump.metadata->'domain_official_user' AS domain_official_user
  `;
}

export function buildDomainMatchWhereSql(cleanDomain, isOrganicVault) {
  if (isOrganicVault) {
    return sqlFrag`
      ${LIVE_UMP_FRAG}
      AND ump.deleted_at IS NULL
      AND ump.clean_domain IS NULL
      AND COALESCE(ump.is_linkless, FALSE) = TRUE
      AND COALESCE(ump.is_hydrated, FALSE) = TRUE
    `;
  }
  const target = cleanDomain ? String(cleanDomain).trim().toLowerCase().replace(/^www\./, '') : null;
  if (!target) {
    return sqlFrag`FALSE`;
  }
  return sqlFrag`
    ${LIVE_UMP_FRAG}
    AND ump.deleted_at IS NULL
    AND ump.clean_domain = ${target}
    AND ump.clean_domain IS NOT NULL
    AND ump.clean_domain <> ''
  `;
}

export function buildWsDomainDrivenPinScopeCteSql(wid, cleanDomain) {
  const target = String(cleanDomain || '').trim().toLowerCase().replace(/^www\./, '');
  const notPersonalFrag = creatorNotPersonalStatusSql(fragSqlAdapter, 'cp');
  const notRemovedFrag = creatorNotRemoved404StatusSql(fragSqlAdapter, 'cp');
  return sqlFrag`
    ws_pin_scope AS MATERIALIZED (
      SELECT
        ump.pin_id,
        TRUE AS is_active_surface
      FROM universal_master_pins ump
      WHERE ump.clean_domain = ${target}
        AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
        AND ${LIVE_UMP_FRAG}
        AND ump.deleted_at IS NULL
        AND (
          EXISTS (
            SELECT 1 FROM campaign_tracked_pins ctp
            WHERE ctp.pin_id = ump.pin_id AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
          )
          OR EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id
          )
          OR EXISTS (
            SELECT 1 FROM workspace_newborn_pins wnp
            WHERE wnp.workspace_id = ${wid} AND wnp.pin_id = ump.pin_id AND wnp.stage <> 'discarded'
          )
          OR EXISTS (
            SELECT 1 FROM workspace_creator_tracked_pins wctp
            JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
            WHERE wctp.pin_id = ump.pin_id AND wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
              AND ${notPersonalFrag}
              AND ${notRemovedFrag}
              AND cp.deleted_at IS NULL
              AND ${WCTP_WATCHLIST_GUARD_FRAG}
          )
          OR EXISTS (
            SELECT 1 FROM keyword_serp_positions ksp_ws
            WHERE ksp_ws.pin_id = ump.pin_id AND ksp_ws.workspace_id = ${wid}
              AND (
                EXISTS (SELECT 1 FROM workspace_keywords wk_ws WHERE wk_ws.workspace_id = ${wid} AND wk_ws.keyword_id = ksp_ws.keyword_id)
                OR EXISTS (
                  SELECT 1 FROM keyword_folder_items kfi_ws
                  WHERE kfi_ws.keyword_id = ksp_ws.keyword_id AND kfi_ws.workspace_id = ${wid}
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM keyword_ignored_pins kip_ws
                WHERE kip_ws.workspace_id = ${wid} AND kip_ws.keyword_id = ksp_ws.keyword_id AND kip_ws.pin_id = ksp_ws.pin_id
              )
          )
        )
    )
  `;
}

export function buildWsPinScopeCteSql(wid) {
  return sqlFrag`
    ws_pin_scope AS MATERIALIZED (
      SELECT
        combined.pin_id,
        BOOL_OR(combined.is_active_surface) AS is_active_surface,
        MIN(combined.entry_ts) AS ws_anchor_ts,
        (MIN(combined.entry_ts) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM (
        SELECT ctp.pin_id, TRUE AS is_active_surface, ctp.added_at AS entry_ts
        FROM campaign_tracked_pins ctp
        WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
        UNION ALL
        SELECT ww.entity_key AS pin_id, TRUE AS is_active_surface, ww.created_at AS entry_ts
        FROM workspace_watchlist ww
        WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin'
        UNION ALL
        SELECT wnp.pin_id, TRUE AS is_active_surface, wnp.first_seen_at AS entry_ts
        FROM workspace_newborn_pins wnp
        WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
        UNION ALL
        SELECT wctp.pin_id, TRUE AS is_active_surface, wctp.enrolled_at AS entry_ts
        FROM workspace_creator_tracked_pins wctp
        JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
        WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
          AND ${creatorNotPersonalStatusSql(fragSqlAdapter, 'cp')}
          AND ${creatorNotRemoved404StatusSql(fragSqlAdapter, 'cp')}
          AND cp.deleted_at IS NULL
          AND ${WCTP_WATCHLIST_GUARD_FRAG}
        UNION ALL
        SELECT ksp_ws.pin_id, TRUE AS is_active_surface, ksp_ws.first_seen_at AS entry_ts
        FROM keyword_serp_positions ksp_ws
        WHERE ksp_ws.workspace_id = ${wid}
          AND (
            EXISTS (SELECT 1 FROM workspace_keywords wk_ws WHERE wk_ws.workspace_id = ${wid} AND wk_ws.keyword_id = ksp_ws.keyword_id)
            OR EXISTS (
              SELECT 1 FROM keyword_folder_items kfi_ws
              WHERE kfi_ws.keyword_id = ksp_ws.keyword_id AND kfi_ws.workspace_id = ${wid}
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip_ws
            WHERE kip_ws.workspace_id = ${wid} AND kip_ws.keyword_id = ksp_ws.keyword_id AND kip_ws.pin_id = ksp_ws.pin_id
          )
      ) combined
      GROUP BY combined.pin_id
    )
  `;
}

export function buildFolderPinScopeCteSql(fId, wid) {
  const k1Union = buildCampaignPinMembershipUnionSql(fragSqlAdapter, {
    fid: fId,
    wid,
    surface: 'all',
    includeRelated: true,
    includeTrackedSearch: true
  });
  return sqlFrag`
    folder_pin_scope AS MATERIALIZED (
      SELECT
        m.pin_id,
        TRUE AS is_active_surface,
        MIN(m.anchor_ts) AS ws_anchor_ts,
        (MIN(m.anchor_ts) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM (${k1Union}) m
      WHERE m.surface_name IN ('newborn', 'related', 'tracked')
      GROUP BY m.pin_id
    )
  `;
}
