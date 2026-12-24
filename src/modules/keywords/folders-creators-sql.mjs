/**
 * src/modules/keywords/folders-creators-sql.mjs
 *
 * K1 5-surface & K2 Creator Status SQL Builders + Folder Dismissed-Creator Helper (`< 160 LOC`, 0 SCCs).
 * Extracted from `folders-creators-discovery.mjs` for 1:1 K1/K2 parity, Origin vs Saved By role flags,
 * and `keyword_folders.metadata.dismissed_creators` management.
 */

import {
  normalizePinterestUsername,
  RESERVED_PINTEREST_HANDLES,
  SQL_BLOCKED_CREATOR_HANDLES
} from '../../domain/normalizers.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import { creatorIsNonBusinessCachedSql } from '../workspaces/entity-status-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { normalizeFolderMetadata } from './folders-crossover-helpers.mjs';

export const BLOCKED_CREATOR_HANDLES = Object.freeze(
  Array.from(new Set([...SQL_BLOCKED_CREATOR_HANDLES, ...RESERVED_PINTEREST_HANDLES]))
);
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

export function getFolderDismissedCreatorHandles(folderOrMeta) {
  const rawMeta = (folderOrMeta && typeof folderOrMeta === 'object' && 'metadata' in folderOrMeta)
    ? folderOrMeta.metadata
    : folderOrMeta;
  const meta = normalizeFolderMetadata(rawMeta);
  const rawList = Array.isArray(meta.dismissed_creators) ? meta.dismissed_creators : [];
  const out = new Set();
  for (const item of rawList) {
    const h = normalizePinterestUsername(item);
    if (h) out.add(h);
  }
  return out;
}

export async function addFolderDismissedCreatorHandle(sql, folderId, username, { workspaceId = DEFAULT_WORKSPACE_ID } = {}) {
  const fid = parseStrictPositiveInt(folderId);
  const cleanUser = normalizePinterestUsername(username);
  if (!fid || !cleanUser) return [];
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const rows = await sql`SELECT metadata FROM keyword_folders WHERE id = ${fid} AND workspace_id = ${wid} LIMIT 1;`;
  const existing = Array.from(getFolderDismissedCreatorHandles(rows?.[0]));
  if (existing.includes(cleanUser)) return existing;
  const next = [...existing, cleanUser];
  await sql`
    UPDATE keyword_folders
    SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{dismissed_creators}', ${jsonbParam(sql, next)}, TRUE),
        updated_at = NOW()
    WHERE id = ${fid} AND workspace_id = ${wid};
  `;
  return next;
}

export async function removeFolderDismissedCreatorHandle(sql, folderId, username, { workspaceId = DEFAULT_WORKSPACE_ID } = {}) {
  const fid = parseStrictPositiveInt(folderId);
  const cleanUser = normalizePinterestUsername(username);
  if (!fid || !cleanUser) return [];
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const rows = await sql`SELECT metadata FROM keyword_folders WHERE id = ${fid} AND workspace_id = ${wid} LIMIT 1;`;
  const existing = Array.from(getFolderDismissedCreatorHandles(rows?.[0]));
  if (!existing.includes(cleanUser)) return existing;
  const next = existing.filter((h) => h !== cleanUser);
  await sql`
    UPDATE keyword_folders
    SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{dismissed_creators}', ${jsonbParam(sql, next)}, TRUE),
        updated_at = NOW()
    WHERE id = ${fid} AND workspace_id = ${wid};
  `;
  return next;
}

function validUmpCreatorHandlePredSql(sql, colExpr = 'ump.creator_username', excludedHandles = BLOCKED_CREATOR_HANDLES) {
  const normHandleSql = colExpr === 'cr_role.clean_username'
    ? sql`cr_role.clean_username`
    : sql`LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))`;
  return sql`${normHandleSql} IS NOT NULL AND ${normHandleSql} <> ''
    AND ${normHandleSql} !~ '^(preview_|__system_)'
    AND ${normHandleSql} ~ '^[a-z0-9][a-z0-9._-]{1,49}$'
    AND NOT (${normHandleSql} = ANY(${excludedHandles}::text[]))`;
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
  const validHandleExprSql = validUmpCreatorHandlePredSql(sql, 'cr_role.clean_username');
  const handleFilterSql = filterValidHandles
    ? validHandleExprSql
    : sql`cr_role.clean_username IS NOT NULL AND cr_role.clean_username <> ''`;
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');

  const velocityCtesSql = includeVelocity
    ? (() => {
        const discAnchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
          wid, pinIdsCteName: 'folder_pin_ids', pinIdColumn: 'pin_id', anchorCteName: 'ws_pin_anchors'
        });
        const discVelLatSql = buildWorkspaceDailyVelocityLateralSql(sql, {
          pinIdExpr: 'ump_v.pin_id', umpAlias: 'ump_v', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel'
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
        cr_role.clean_username,
        (${validHandleExprSql}) AS is_valid_handle,
        cr_role.is_orig AS is_origin_creator,
        cr_role.is_saved AS is_saved_by_pinner,
        ump.save_count,
        COALESCE(mu.active_rank_position, mu.active_guest_rank_position, mu.displaced_rank) AS current_rank,
        (mu.surface_name = 'displaced_vault') AS is_displaced
      FROM membership_union mu
      JOIN universal_master_pins ump ON ump.pin_id = mu.pin_id
      CROSS JOIN LATERAL (
        SELECT
          NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(NULLIF(BTRIM(ump.pinner_username), ''), NULLIF(BTRIM(ump.creator_username), ''), ''), '@', ''))), '') AS saved_h,
          NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.origin_creator_username, ''), '@', ''))), '') AS origin_h
      ) ch
      CROSS JOIN LATERAL (
        SELECT
          role_row.clean_username,
          BOOL_OR(role_row.is_orig) AS is_orig,
          BOOL_OR(role_row.is_saved) AS is_saved
        FROM (
          SELECT ch.saved_h AS clean_username,
                 (ch.origin_h = ch.saved_h OR (ch.origin_h IS NULL AND NOT COALESCE(ump.is_repin, FALSE))) AS is_orig,
                 TRUE AS is_saved
          WHERE ch.saved_h IS NOT NULL
          UNION ALL
          SELECT ch.origin_h AS clean_username,
                 TRUE AS is_orig,
                 (ch.origin_h = ch.saved_h) AS is_saved
          WHERE ch.origin_h IS NOT NULL AND ch.origin_h <> COALESCE(ch.saved_h, '')
        ) role_row
        GROUP BY role_row.clean_username
      ) cr_role
      WHERE ${liveUmpSql}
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
    pinIdExpr: 'ump_v.pin_id', umpAlias: 'ump_v', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel'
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

export function buildActiveSerpCreatorHandlesSql(sql, folderWid, kid, excludedHandles, { excludeExistingProfiles = false } = {}) {
  const notExistingSql = excludeExistingProfiles
    ? sql`AND NOT EXISTS (SELECT 1 FROM competitor_profiles cp_ex WHERE cp_ex.username = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))))`
    : sql``;
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const nonBusinessCachedSql = creatorIsNonBusinessCachedSql(sql, { handleExpr: 'ump.creator_username' });
  return sql`
    SELECT DISTINCT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS username
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.workspace_id = ${folderWid} AND ksp.keyword_id = ${kid} AND ksp.is_displaced IS FALSE
      AND ${liveUmpSql}
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${folderWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
      AND ${validUmpCreatorHandlePredSql(sql, 'ump.creator_username', excludedHandles)}
      ${notExistingSql}
      AND NOT COALESCE(${nonBusinessCachedSql}, FALSE)
  `;
}
