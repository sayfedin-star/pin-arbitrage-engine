/**
 * src/modules/keywords/folders-creators-sql.mjs
 *
 * K1 5-surface x 4-column & K2 Creator Status SQL Builders (`< 160 LOC`, 0 SCCs).
 * Extracted from `folders-creators-discovery.mjs` for 1:1 K1/K2 parity and canonical
 * `is_origin_creator`, `is_saved_by_pinner`, and `is_domain_owner` attribution flags.
 */

import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { buildValidCreatorHandleWhereSql } from '../workspaces/creator-metrics-due-sql.mjs';
import { buildPinCreatorHandlesLateralSql } from '../workspaces/campaign-creators-surface-sql.mjs';

const VALID_CREATOR_SURFACES = new Set(['all', 'active_serp', 'displaced_vault', 'newborn', 'related', 'tracked']);
const VALID_CREATOR_FILTERS = new Set(['all', 'surges', 'watchlisted']);

export function normalizeCreatorSurfaceFilter(rawSurface) {
  const s = String(rawSurface || 'all').trim().toLowerCase();
  return VALID_CREATOR_SURFACES.has(s) ? s : 'all';
}

export function normalizeCreatorRoleFilter(rawRole) {
  const r = String(rawRole || 'all').trim().toLowerCase();
  if (r === 'origin' || r === 'saved_by') return r;
  return 'all';
}

export function normalizeCreatorFilter(rawFilter) {
  const f = String(rawFilter || 'all').trim().toLowerCase();
  return VALID_CREATOR_FILTERS.has(f) ? f : 'all';
}

export function buildFolderPinVelocityAndAggCtesSql(sql, fid, wid, {
  filterValidHandles = false,
  surface = 'all',
  includeVelocity = true
} = {}) {
  const effSurface = normalizeCreatorSurfaceFilter(surface);
  const membershipUnionSql = buildCampaignPinMembershipUnionSql(sql, {
    fid,
    wid,
    surface: effSurface,
    includeRelated: true
  });
  const pinHandlesSql = buildPinCreatorHandlesLateralSql(sql, { umpAlias: 'ump', lateralAlias: 'h' });
  const validHandleExprSql = buildValidCreatorHandleWhereSql(sql, 'ch.clean_username');
  const handleFilterSql = filterValidHandles
    ? sql`ch.clean_username <> '' AND ${validHandleExprSql}`
    : sql`ch.clean_username <> ''`;
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');

  const velocityCtesSql = includeVelocity
    ? (() => {
        const discAnchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
          wid, pinIdsCteName: 'folder_pin_ids', pinIdColumn: 'pin_id', anchorCteName: 'ws_pin_anchors'
        });
        const discVelLatSql = buildWorkspaceDailyVelocityLateralSql(sql, {
          pinIdExpr: 'ump_v.pin_id', umpAlias: 'ump_v', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel', mode: 'saves_only'
        });
        const liveUmpVelSql = liveMasterPinPredicateSql(sql, 'ump_v');
        return sql`
          folder_pin_ids AS (
            SELECT DISTINCT pin_id FROM all_folder_pins
          ),
          ${discAnchorsCteSql},
          folder_pin_velocities AS (
            SELECT fpi.pin_id, ws_vel.daily_save_velocity
            FROM folder_pin_ids fpi
            JOIN universal_master_pins ump_v ON ump_v.pin_id = fpi.pin_id AND ${liveUmpVelSql}
            LEFT JOIN ws_pin_anchors pa ON pa.pin_id = fpi.pin_id
            ${discVelLatSql}
          ),`;
      })()
    : sql``;

  const maxVelExprSql = includeVelocity
    ? sql`MAX(COALESCE(fpv.daily_save_velocity, 0))::numeric AS max_velocity`
    : sql`0::numeric AS max_velocity`;
  const velJoinSql = includeVelocity
    ? sql`LEFT JOIN folder_pin_velocities fpv ON fpv.pin_id = afp.pin_id`
    : sql``;

  return sql`all_folder_pins AS MATERIALIZED (
      WITH membership_union AS MATERIALIZED (${membershipUnionSql})
      SELECT
        ${fid}::int AS folder_id,
        mu.kw_id AS keyword_id,
        mu.pin_id,
        ch.clean_username,
        (${validHandleExprSql}) AS is_valid_handle,
        h.is_origin_creator,
        h.is_saved_by_pinner,
        h.is_domain_owner,
        ump.save_count,
        COALESCE(mu.active_rank_position, mu.active_guest_rank_position, mu.displaced_rank) AS current_rank,
        (mu.surface_name = 'displaced_vault') AS is_displaced
      FROM membership_union mu
      JOIN universal_master_pins ump ON ump.pin_id = mu.pin_id
      ${pinHandlesSql}
      CROSS JOIN LATERAL (
        SELECT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(h.raw_username, ''), '@', ''))) AS clean_username
      ) ch
      WHERE ${liveUmpSql}
        AND h.raw_username IS NOT NULL AND BTRIM(h.raw_username) <> ''
        AND ${handleFilterSql}
    ),
    ${velocityCtesSql}
    aggregated_creators AS MATERIALIZED (
      SELECT afp.clean_username,
        BOOL_OR(afp.is_valid_handle) AS is_valid_handle,
        COUNT(DISTINCT afp.pin_id)::int AS pin_count,
        COUNT(DISTINCT afp.pin_id)::int AS campaign_pins_count,
        COUNT(DISTINCT afp.pin_id) FILTER (WHERE NOT afp.is_displaced)::int AS active_pin_count,
        COUNT(DISTINCT afp.pin_id) FILTER (WHERE afp.is_displaced)::int AS vault_pin_count,
        BOOL_OR(afp.is_origin_creator) AS is_origin_creator,
        BOOL_OR(afp.is_saved_by_pinner) AS is_saved_by_pinner,
        BOOL_OR(afp.is_domain_owner) AS is_domain_owner,
        MAX(afp.save_count)::bigint AS top_pin_saves,
        ${maxVelExprSql},
        MIN(afp.current_rank)::int AS min_rank,
        BOOL_OR(NOT afp.is_displaced) AS has_active_pins,
        BOOL_OR(afp.is_displaced) AS has_vault_pins
      FROM all_folder_pins afp
      ${velJoinSql}
      GROUP BY afp.clean_username
    )
  `;
}

/**
 * Computes workspace-anchored `max_velocity` strictly for paged creators' pins
 * so `LIMIT/OFFSET` executes BEFORE `ws_pin_anchors` + `ws_vel` `LATERAL` scans.
 */
export function buildPagedCreatorVelocitiesCteSql(sql, wid) {
  const pageAnchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid, pinIdsCteName: 'page_creator_pin_ids', pinIdColumn: 'pin_id', anchorCteName: 'ws_pin_anchors'
  });
  const pageVelLatSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ump_v.pin_id', umpAlias: 'ump_v', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel', mode: 'saves_only'
  });
  const liveUmpVelSql = liveMasterPinPredicateSql(sql, 'ump_v');
  return sql`page_creator_pin_ids AS MATERIALIZED (
      SELECT DISTINCT afp.pin_id
      FROM all_folder_pins afp
      WHERE afp.clean_username IN (SELECT username FROM page_creators)
    ),
    ${pageAnchorsCteSql},
    page_pin_velocities AS (
      SELECT fpi.pin_id, ws_vel.daily_save_velocity
      FROM page_creator_pin_ids fpi
      JOIN universal_master_pins ump_v ON ump_v.pin_id = fpi.pin_id AND ${liveUmpVelSql}
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = fpi.pin_id
      ${pageVelLatSql}
    ),
    page_creator_velocities AS (
      SELECT afp.clean_username, MAX(COALESCE(ppv.daily_save_velocity, 0))::numeric AS max_velocity
      FROM all_folder_pins afp
      JOIN page_pin_velocities ppv ON ppv.pin_id = afp.pin_id
      WHERE afp.clean_username IN (SELECT username FROM page_creators)
      GROUP BY afp.clean_username
    )`;
}
