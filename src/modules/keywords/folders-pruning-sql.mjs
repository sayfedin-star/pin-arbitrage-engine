/**
 * src/modules/keywords/folders-pruning-sql.mjs
 *
 * K1 3-Non-Active-Surface Smart Bulk Pin Pruning SQL Core (`< 115 LOC`, 0 SCCs).
 * Covers ONLY `displaced_vault`, `newborn`, and `related` (NEVER Active SERP),
 * requires `ws_vel.daily_save_velocity IS NOT NULL`, `min_days_tracked`,
 * `max_daily_save_velocity`, and `min_pin_age_days >= 30`.
 */

import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import {
  buildCampaignPinMembershipUnionSql,
  campaignNotDismissedPinSql
} from '../workspaces/campaign-scope-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';

export async function queryPruneFolderPinCandidates(sql, {
  fid,
  wid,
  validKids = [],
  scope = 'displaced',
  minDaysTracked = 3,
  maxDailySaveVelocity = 0,
  minPinAgeDays = 30
}) {
  const membershipUnionSql = buildCampaignPinMembershipUnionSql(sql, {
    fid,
    wid,
    surface: 'all',
    includeRelated: true
  });
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'candidate_pin_ids',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const velocityLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ump_v.pin_id',
    umpAlias: 'ump_v',
    anchorDateCol: 'pa.anchor_date',
    lateralAlias: 'ws_vel'
  });

  return await sql`
    WITH membership_union AS MATERIALIZED (
      ${membershipUnionSql}
    ),
    pin_surface_flags AS (
      SELECT
        mu.pin_id,
        BOOL_OR(mu.surface_name = 'active_serp') AS in_active_serp,
        BOOL_OR(mu.surface_name = 'displaced_vault') FILTER (WHERE ${validKids.length === 0} OR mu.kw_id = ANY(${validKids}::int[])) AS in_displaced,
        BOOL_OR(mu.surface_name = 'newborn') FILTER (WHERE ${validKids.length === 0} OR mu.kw_id = ANY(${validKids}::int[])) AS in_newborn,
        BOOL_OR(mu.surface_name = 'related') FILTER (WHERE ${validKids.length === 0} OR mu.kw_id = ANY(${validKids}::int[])) AS in_related,
        MIN(mu.kw_id) FILTER (WHERE mu.kw_id IS NOT NULL AND (${validKids.length === 0} OR mu.kw_id = ANY(${validKids}::int[]))) AS primary_kw_id,
        ARRAY_REMOVE(ARRAY_AGG(DISTINCT mu.kw_id) FILTER (WHERE mu.kw_id IS NOT NULL AND (${validKids.length === 0} OR mu.kw_id = ANY(${validKids}::int[]))), NULL) AS kw_ids,
        MIN(mu.anchor_ts) AS first_seen_at
      FROM membership_union mu
      WHERE mu.pin_id IS NOT NULL
      GROUP BY mu.pin_id
    ),
    eligible_surface_pins AS (
      SELECT
        psf.pin_id,
        psf.primary_kw_id AS keyword_id,
        psf.kw_ids,
        COALESCE(psf.in_displaced, FALSE) AS in_displaced,
        COALESCE(psf.in_newborn, FALSE) AS in_newborn,
        COALESCE(psf.in_related, FALSE) AS in_related,
        psf.first_seen_at,
        ump.title, ump.image_url, ump.clean_domain AS domain,
        ump.save_count, ump.repin_count, ump.created_at_pinterest
      FROM pin_surface_flags psf
      JOIN universal_master_pins ump ON ump.pin_id = psf.pin_id
      WHERE psf.in_active_serp = FALSE
        AND ${liveMasterPinPredicateSql(sql, 'ump')}
        AND ${campaignNotDismissedPinSql(sql, wid, fid, 'psf.pin_id')}
        AND (
          (${scope} = 'displaced' AND COALESCE(psf.in_displaced, FALSE) = TRUE) OR
          (${scope} = 'newborn' AND COALESCE(psf.in_newborn, FALSE) = TRUE) OR
          (${scope} = 'related' AND COALESCE(psf.in_related, FALSE) = TRUE) OR
          (${scope} = 'all_non_active' AND (COALESCE(psf.in_displaced, FALSE) OR COALESCE(psf.in_newborn, FALSE) OR COALESCE(psf.in_related, FALSE)))
        )
        AND (ump.created_at_pinterest IS NOT NULL AND ump.created_at_pinterest <= NOW() - (${minPinAgeDays} || ' days')::interval)
    ),
    candidate_pin_ids AS (
      SELECT DISTINCT pin_id FROM eligible_surface_pins
    ),
    ${anchorsCteSql}
    SELECT
      esp.keyword_id, esp.kw_ids, esp.pin_id, esp.title, esp.image_url, esp.domain,
      esp.save_count, esp.repin_count, ws_vel.daily_save_velocity,
      (CURRENT_DATE - pa.anchor_date)::int AS days_tracked,
      esp.in_displaced AS is_displaced, esp.in_newborn, esp.in_related,
      esp.created_at_pinterest, tk.keyword, esp.first_seen_at AS folder_added_at
    FROM eligible_surface_pins esp
    JOIN universal_master_pins ump_v ON ump_v.pin_id = esp.pin_id
    LEFT JOIN tracked_keywords tk ON tk.id = esp.keyword_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = esp.pin_id
    ${velocityLateralSql}
    WHERE ws_vel.daily_save_velocity IS NOT NULL
      AND ws_vel.daily_save_velocity <= ${maxDailySaveVelocity}
      AND pa.anchor_date IS NOT NULL
      AND pa.anchor_date <= (CURRENT_DATE - ${minDaysTracked}::int);
  `;
}

export async function deleteUntrackedPrunedCampaignPinsTx(tx, { fid, wid, uniquePinIds }) {
  const untrackedRows = await tx`
    DELETE FROM campaign_tracked_pins ctp
    WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid}
      AND ctp.pin_id = ANY(${uniquePinIds}::text[])
      AND NOT EXISTS (
        SELECT 1 FROM keyword_folder_items kfi
        JOIN keyword_serp_positions ksp
          ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
        WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND ksp.pin_id = ctp.pin_id
          AND ksp.is_displaced = FALSE
          AND ((ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1)
            OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1))
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
      )
    RETURNING ctp.pin_id;
  `;
  return Array.isArray(untrackedRows) ? untrackedRows.length : 0;
}
