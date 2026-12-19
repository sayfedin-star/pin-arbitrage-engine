/**
 * scripts/lib/creator-fleet-consolidate-queries.mjs
 *
 * Extracted CSV target parser and Stage 2 consolidate SQL queries for
 * `scripts/lib/creator-fleet-helpers.mjs` (`<= 418 NL`, 0 SCCs).
 */

import { PINTEREST_CEILING_VALUE } from '../../src/core/pinterest/pin-metrics.mjs';
import { normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { creatorNotPersonalStatusSql } from '../../src/modules/workspaces/entity-status-sql.mjs';

export function parseTargetAccountsCsv(rawTargetAccount = '') {
  const seen = new Set();
  const handles = [];
  for (const raw of (Array.isArray(rawTargetAccount) ? rawTargetAccount : String(rawTargetAccount || '').split(','))) {
    const clean = normalizePinterestUsername(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    handles.push(clean);
  }
  return handles;
}

export async function queryConsolidateCreatorMatrix(sql, targetAccount = '') {
  const targetAccounts = parseTargetAccountsCsv(targetAccount);
  const hasTargets = targetAccounts.length > 0;
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const notPersonalSql = creatorNotPersonalStatusSql(sql, 'cp');
  const umpTargetFilterSql = hasTargets
    ? sql`AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${targetAccounts}::text[])`
    : sql``;
  const cpTargetWhereSql = hasTargets ? sql`WHERE cp.username = ANY(${targetAccounts}::text[])` : sql``;
  const cpTargetAndSql = hasTargets ? sql`AND cp.username = ANY(${targetAccounts}::text[])` : sql``;
  return sql`
    WITH winners_agg AS (
      SELECT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS account_username, COUNT(*)::int AS qualified_winners
      FROM universal_master_pins ump
      WHERE ${liveUmpSql} AND ump.is_hydrated = TRUE
        AND (COALESCE(ump.save_count, 0) >= 500 OR COALESCE(ump.daily_save_velocity, 0) >= 5)
        ${umpTargetFilterSql}
      GROUP BY 1
    ),
    catalog_agg AS (
      SELECT cp.id AS competitor_id, COUNT(cbp.pin_id)::int AS catalog_pins
      FROM competitor_profiles cp
      LEFT JOIN competitor_board_pins cbp ON cbp.competitor_id = cp.id
      ${cpTargetWhereSql}
      GROUP BY cp.id
    )
    SELECT
      cp.id, cp.username, cp.display_name,
      CASE
        WHEN EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          WHERE ww.entity_type = 'creator' AND ww.entity_key = cp.username
            AND ww.sweep_mode = 'full_sweep' AND ww.is_paused = FALSE
        ) OR EXISTS (
          SELECT 1 FROM folder_competitor_items fci
          WHERE fci.competitor_id = cp.id AND fci.is_active = TRUE
            AND LOWER(COALESCE(fci.tracking_mode, '')) = 'full_sweep'
        ) THEN 'full_sweep'
        ELSE 'metrics_only'
      END AS tracking_mode,
      COALESCE(cp.profile_views, 0)::bigint AS impressions,
      COALESCE(cp.views_delta_7d, 0)::bigint AS views_delta_7d,
      COALESCE(cp.monthly_reach, 0)::bigint AS total_audience,
      COALESCE(cp.reach_delta_7d, 0)::bigint AS reach_delta_7d,
      COALESCE(cp.total_pins, 0)::int AS total_pins,
      COALESCE(cp.total_boards, 0)::int AS total_boards,
      COALESCE(cp.follower_count, 0)::int AS follower_count,
      cp.last_synced_at,
      COALESCE(wa.qualified_winners, 0) AS qualified_winners,
      COALESCE(ca.catalog_pins, 0) AS catalog_pins
    FROM competitor_profiles cp
    LEFT JOIN winners_agg wa ON wa.account_username = cp.username
    LEFT JOIN catalog_agg ca ON ca.competitor_id = cp.id
    WHERE ${notPersonalSql}
      ${cpTargetAndSql}
    ORDER BY cp.monthly_reach DESC NULLS LAST, cp.id ASC;
  `;
}

export async function queryConsolidateTopRisingPins(sql, targetAccount = '') {
  const targetAccounts = parseTargetAccountsCsv(targetAccount);
  const hasTargets = targetAccounts.length > 0;
  const umpTargetFilterSql = hasTargets
    ? sql`AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${targetAccounts}::text[])`
    : sql``;
  return sql`
    SELECT
      ump.pin_id,
      ump.creator_username AS account_username,
      ump.title,
      ump.domain,
      ump.destination_url AS link,
      ump.save_count AS saves,
      ump.repin_count AS repins,
      ump.daily_save_velocity AS velocity,
      ump.updated_at AS last_updated_at
    FROM universal_master_pins ump
    WHERE ${liveMasterPinPredicateSql(sql, 'ump')}
      ${umpTargetFilterSql}
      AND ump.daily_save_velocity > 0
      AND COALESCE(ump.save_count, 0) < ${PINTEREST_CEILING_VALUE}
      AND ump.updated_at >= NOW() - INTERVAL '48 hours'
    ORDER BY ump.daily_save_velocity DESC NULLS LAST
    LIMIT 10;
  `;
}
