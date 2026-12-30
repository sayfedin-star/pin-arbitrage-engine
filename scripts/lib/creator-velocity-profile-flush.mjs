/**
 * scripts/lib/creator-velocity-profile-flush.mjs
 *
 * Phase 1A creator profile chunk sink (`flushCreatorProfilesChunk`) with CHECK write-boundary
 * guards (chk_cp_profile_status, chk_cp_404_deleted_sync, chk_cp_no_mirror_meta), monotonic
 * `GREATEST` counters / `last_pin_at`, and a HOT-safe row-wise no-op WHERE guard.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { creatorPositiveTelemetrySql } from '../../src/lib/sql-guards.mjs';
import {
  buildCreatorCeilingExprSql,
  buildCreatorCeilingDeltaExprSql
} from '../../src/modules/creators/competitors-snapshot-upsert-sql.mjs';
import { toCanonicalFleetProfileFields } from '../../src/modules/creators/creator-profile-metric-builder.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

/**
 * Bulk-flushes a sorted chunk of creator profile updates with monotonic `GREATEST` counters.
 * Identical / older / NULL bursts inside the 15-minute debounce window are strict no-ops (ctid preserved).
 */
export async function flushCreatorProfilesChunk(targetSql, sortedChunk) {
  const byId = new Map();
  for (const r of (Array.isArray(sortedChunk) ? sortedChunk : [])) {
    const competitorId = toPositiveIntOrNull(r?.competitor_id);
    if (competitorId !== null) {
      byId.set(competitorId, {
        ...r,
        competitor_id: competitorId,
        delta_reach_3d: (r?.delta_reach_3d !== null && r?.delta_reach_3d !== undefined && r?.delta_reach_3d !== '' && Number.isFinite(Number(r.delta_reach_3d))) ? Math.trunc(Number(r.delta_reach_3d)) : null,
        delta_views_3d: (r?.delta_views_3d !== null && r?.delta_views_3d !== undefined && r?.delta_views_3d !== '' && Number.isFinite(Number(r.delta_views_3d))) ? Math.trunc(Number(r.delta_views_3d)) : null,
        ...toCanonicalFleetProfileFields(r)
      });
    }
  }
  const rows = [...byId.values()].sort((a, b) => a.competitor_id - b.competitor_id);
  if (rows.length === 0) return [];
  const reachExpr = () => buildCreatorCeilingExprSql(targetSql, { incomingCol: 'u.monthly_reach', existingCol: 'cp.monthly_reach' });
  const viewsExpr = () => buildCreatorCeilingExprSql(targetSql, { incomingCol: 'u.profile_views', existingCol: 'cp.profile_views' });
  const dReach24 = () => buildCreatorCeilingDeltaExprSql(targetSql, { incomingMetricCol: 'u.monthly_reach', incomingDeltaCol: 'u.delta_reach_24h' });
  const dReach3 = () => buildCreatorCeilingDeltaExprSql(targetSql, { incomingMetricCol: 'u.monthly_reach', incomingDeltaCol: 'u.delta_reach_3d' });
  const dReach7 = () => buildCreatorCeilingDeltaExprSql(targetSql, { incomingMetricCol: 'u.monthly_reach', incomingDeltaCol: 'u.reach_delta_7d' });
  const dViews24 = () => buildCreatorCeilingDeltaExprSql(targetSql, { incomingMetricCol: 'u.profile_views', incomingDeltaCol: 'u.delta_views_24h' });
  const dViews3 = () => buildCreatorCeilingDeltaExprSql(targetSql, { incomingMetricCol: 'u.profile_views', incomingDeltaCol: 'u.delta_views_3d' });
  const dViews7 = () => buildCreatorCeilingDeltaExprSql(targetSql, { incomingMetricCol: 'u.profile_views', incomingDeltaCol: 'u.views_delta_7d' });
  const deletedAtExpr = () => targetSql`CASE WHEN u.profile_status = 'removed_404' THEN COALESCE(cp.deleted_at, NOW()) ELSE NULL END`;
  const lastPinExpr = () => targetSql`GREATEST(cp.last_pin_at, NULLIF(u.last_pin_at, '')::timestamptz)`;
  const metaExpr = () => targetSql`((CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END) - 'profile_metrics_attempted_at') || (CASE WHEN jsonb_typeof(u.meta_update) = 'object' THEN u.meta_update ELSE '{}'::jsonb END)`;
  const pinsExpr = () => targetSql`GREATEST(cp.total_pins, COALESCE(u.total_pins, 0))`;
  const boardsExpr = () => targetSql`GREATEST(cp.total_boards, COALESCE(u.total_boards, 0))`;
  const followingExpr = () => targetSql`GREATEST(cp.following_count, COALESCE(u.following_count, 0))`;
  const positiveTelemetrySql = () => creatorPositiveTelemetrySql(targetSql, 'u', { coalesce: true });
  return targetSql`
    WITH incoming AS (
      SELECT *
      FROM jsonb_to_recordset(${jsonbParam(targetSql, rows)}) AS u(
        competitor_id int, display_name text, avatar_url text, bio text, website_url text,
        monthly_reach bigint, delta_reach_24h bigint, delta_reach_3d bigint, reach_delta_7d bigint,
        profile_views bigint, delta_views_24h bigint, delta_views_3d bigint, views_delta_7d bigint,
        total_pins int, delta_pins_24h int, pins_delta_7d int,
        total_boards int, delta_boards_24h int, boards_delta_7d int,
        follower_count int, following_count int, profile_status text, last_pin_at text, meta_update jsonb
      )
    ),
    locked AS (
      SELECT cp.id
      FROM competitor_profiles cp
      JOIN incoming i ON i.competitor_id = cp.id
      ORDER BY cp.username ASC
      FOR NO KEY UPDATE
    )
    UPDATE competitor_profiles AS cp
    SET
      display_name = COALESCE(NULLIF(u.display_name, ''), cp.display_name),
      avatar_url = COALESCE(NULLIF(u.avatar_url, ''), cp.avatar_url),
      bio = COALESCE(NULLIF(u.bio, ''), cp.bio),
      website_url = COALESCE(NULLIF(u.website_url, ''), cp.website_url),
      monthly_reach = ${reachExpr()}, delta_reach_24h = ${dReach24()}, delta_reach_3d = ${dReach3()}, reach_delta_7d = ${dReach7()},
      profile_views = ${viewsExpr()}, delta_views_24h = ${dViews24()}, delta_views_3d = ${dViews3()}, views_delta_7d = ${dViews7()},
      total_pins = ${pinsExpr()}, delta_pins_24h = u.delta_pins_24h, pins_delta_7d = u.pins_delta_7d,
      total_boards = ${boardsExpr()}, delta_boards_24h = u.delta_boards_24h, boards_delta_7d = u.boards_delta_7d,
      follower_count = CASE WHEN u.follower_count > 0 THEN u.follower_count ELSE cp.follower_count END,
      following_count = ${followingExpr()},
      profile_status = u.profile_status,
      deleted_at = ${deletedAtExpr()},
      dead_strike_count = CASE WHEN ${positiveTelemetrySql()} THEN 0 ELSE cp.dead_strike_count END,
      dead_strike_last_date = CASE WHEN ${positiveTelemetrySql()} THEN NULL ELSE cp.dead_strike_last_date END,
      last_pin_at = ${lastPinExpr()},
      metadata = ${metaExpr()},
      last_synced_at = NOW(), updated_at = NOW()
    FROM locked l
    JOIN incoming u ON u.competitor_id = l.id
    WHERE cp.id = l.id
      AND (
        cp.last_synced_at IS NULL OR cp.last_synced_at <= NOW() - INTERVAL '15 minutes'
        OR (${positiveTelemetrySql()} AND (cp.dead_strike_count > 0 OR cp.dead_strike_last_date IS NOT NULL))
        OR (
          COALESCE(NULLIF(u.display_name, ''), cp.display_name), COALESCE(NULLIF(u.avatar_url, ''), cp.avatar_url),
          COALESCE(NULLIF(u.bio, ''), cp.bio), COALESCE(NULLIF(u.website_url, ''), cp.website_url),
          ${reachExpr()}, ${dReach24()}, ${dReach3()}, ${dReach7()}, ${viewsExpr()}, ${dViews24()}, ${dViews3()}, ${dViews7()},
          ${pinsExpr()}, u.delta_pins_24h, u.pins_delta_7d,
          ${boardsExpr()}, u.delta_boards_24h, u.boards_delta_7d,
          CASE WHEN u.follower_count > 0 THEN u.follower_count ELSE cp.follower_count END, ${followingExpr()},
          u.profile_status, ${deletedAtExpr()}, ${lastPinExpr()}, ${metaExpr()}
        ) IS DISTINCT FROM (
          cp.display_name, cp.avatar_url, cp.bio, cp.website_url,
          cp.monthly_reach, cp.delta_reach_24h, cp.delta_reach_3d, cp.reach_delta_7d, cp.profile_views, cp.delta_views_24h, cp.delta_views_3d, cp.views_delta_7d,
          cp.total_pins, cp.delta_pins_24h, cp.pins_delta_7d, cp.total_boards, cp.delta_boards_24h, cp.boards_delta_7d,
          cp.follower_count, cp.following_count, cp.profile_status::text, cp.deleted_at, cp.last_pin_at, cp.metadata
        )
      )
    RETURNING cp.id;
  `;
}
