/**
 * scripts/lib/creator-velocity-profile-flush.mjs
 *
 * Phase 1A creator profile chunk sink (`flushCreatorProfilesChunk`) with CHECK write-boundary
 * guards (chk_cp_profile_status, chk_cp_404_deleted_sync, chk_cp_no_mirror_meta), monotonic
 * `GREATEST` counters / `last_pin_at`, and a HOT-safe row-wise no-op WHERE guard.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { PINTEREST_CLAMP_VALUE, PINTEREST_CEILING_VALUE } from '../../src/core/pinterest/pin-metrics.mjs';
import { toCanonicalFleetProfileFields } from './creator-profile-metrics-record.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

/**
 * Bulk-flushes a sorted chunk of creator profile updates with monotonic `GREATEST` counters.
 * Identical / older / NULL bursts inside the 15-minute debounce window are strict no-ops (ctid preserved).
 */
export async function flushCreatorProfilesChunk(targetSql, sortedChunk) {
  const byId = new Map();
  for (const r of (Array.isArray(sortedChunk) ? sortedChunk : [])) {
    const competitorId = toPositiveIntOrNull(r?.competitor_id);
    if (competitorId !== null) byId.set(competitorId, { ...r, competitor_id: competitorId, ...toCanonicalFleetProfileFields(r) });
  }
  const rows = [...byId.values()].sort((a, b) => a.competitor_id - b.competitor_id);
  if (rows.length === 0) return [];
  const [CL, CE] = [PINTEREST_CLAMP_VALUE, PINTEREST_CEILING_VALUE];
  const reachExpr = () => targetSql`CASE WHEN u.monthly_reach IN (${CL}, ${CE}) AND cp.monthly_reach > ${CE} THEN cp.monthly_reach WHEN u.monthly_reach IN (${CL}, ${CE}) THEN ${CE} WHEN u.monthly_reach > 0 THEN u.monthly_reach ELSE cp.monthly_reach END`;
  const viewsExpr = () => targetSql`CASE WHEN u.profile_views IN (${CL}, ${CE}) AND cp.profile_views > ${CE} THEN cp.profile_views WHEN u.profile_views IN (${CL}, ${CE}) THEN ${CE} WHEN u.profile_views > 0 THEN u.profile_views ELSE cp.profile_views END`;
  const dReach24 = () => targetSql`CASE WHEN u.monthly_reach IN (${CL}, ${CE}) THEN 0 ELSE u.delta_reach_24h END`;
  const dReach7 = () => targetSql`CASE WHEN u.monthly_reach IN (${CL}, ${CE}) THEN 0 ELSE u.reach_delta_7d END`;
  const dViews24 = () => targetSql`CASE WHEN u.profile_views IN (${CL}, ${CE}) THEN 0 ELSE u.delta_views_24h END`;
  const dViews7 = () => targetSql`CASE WHEN u.profile_views IN (${CL}, ${CE}) THEN 0 ELSE u.views_delta_7d END`;
  const deletedAtExpr = () => targetSql`CASE WHEN u.profile_status = 'removed_404' THEN COALESCE(cp.deleted_at, NOW()) ELSE NULL END`;
  const lastPinExpr = () => targetSql`GREATEST(cp.last_pin_at, NULLIF(u.last_pin_at, '')::timestamptz)`;
  const metaExpr = () => targetSql`((CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END) - 'profile_metrics_attempted_at') || (CASE WHEN jsonb_typeof(u.meta_update) = 'object' THEN u.meta_update ELSE '{}'::jsonb END)`;
  return targetSql`
    UPDATE competitor_profiles AS cp
    SET
      display_name = COALESCE(NULLIF(u.display_name, ''), cp.display_name),
      avatar_url = COALESCE(NULLIF(u.avatar_url, ''), cp.avatar_url),
      bio = COALESCE(NULLIF(u.bio, ''), cp.bio),
      website_url = COALESCE(NULLIF(u.website_url, ''), cp.website_url),
      monthly_reach = ${reachExpr()}, delta_reach_24h = ${dReach24()}, reach_delta_7d = ${dReach7()},
      profile_views = ${viewsExpr()}, delta_views_24h = ${dViews24()}, views_delta_7d = ${dViews7()},
      total_pins = GREATEST(cp.total_pins, COALESCE(u.total_pins, 0)), delta_pins_24h = u.delta_pins_24h, pins_delta_7d = u.pins_delta_7d,
      total_boards = GREATEST(cp.total_boards, COALESCE(u.total_boards, 0)), delta_boards_24h = u.delta_boards_24h, boards_delta_7d = u.boards_delta_7d,
      follower_count = CASE WHEN u.follower_count > 0 THEN u.follower_count ELSE cp.follower_count END,
      following_count = GREATEST(cp.following_count, COALESCE(u.following_count, 0)),
      profile_status = u.profile_status,
      deleted_at = ${deletedAtExpr()},
      last_pin_at = ${lastPinExpr()},
      metadata = ${metaExpr()},
      last_synced_at = NOW(), updated_at = NOW()
    FROM jsonb_to_recordset(${jsonbParam(targetSql, rows)}) AS u(
      competitor_id int, display_name text, avatar_url text, bio text, website_url text,
      monthly_reach bigint, delta_reach_24h bigint, reach_delta_7d bigint,
      profile_views bigint, delta_views_24h bigint, views_delta_7d bigint,
      total_pins int, delta_pins_24h int, pins_delta_7d int,
      total_boards int, delta_boards_24h int, boards_delta_7d int,
      follower_count int, following_count int, profile_status text, last_pin_at text, meta_update jsonb
    )
    WHERE cp.id = u.competitor_id
      AND (
        cp.last_synced_at IS NULL OR cp.last_synced_at <= NOW() - INTERVAL '15 minutes'
        OR (
          COALESCE(NULLIF(u.display_name, ''), cp.display_name), COALESCE(NULLIF(u.avatar_url, ''), cp.avatar_url),
          COALESCE(NULLIF(u.bio, ''), cp.bio), COALESCE(NULLIF(u.website_url, ''), cp.website_url),
          ${reachExpr()}, ${dReach24()}, ${dReach7()}, ${viewsExpr()}, ${dViews24()}, ${dViews7()},
          GREATEST(cp.total_pins, COALESCE(u.total_pins, 0)), u.delta_pins_24h, u.pins_delta_7d,
          GREATEST(cp.total_boards, COALESCE(u.total_boards, 0)), u.delta_boards_24h, u.boards_delta_7d,
          CASE WHEN u.follower_count > 0 THEN u.follower_count ELSE cp.follower_count END, GREATEST(cp.following_count, COALESCE(u.following_count, 0)),
          u.profile_status, ${deletedAtExpr()}, ${lastPinExpr()}, ${metaExpr()}
        ) IS DISTINCT FROM (
          cp.display_name, cp.avatar_url, cp.bio, cp.website_url,
          cp.monthly_reach, cp.delta_reach_24h, cp.reach_delta_7d, cp.profile_views, cp.delta_views_24h, cp.views_delta_7d,
          cp.total_pins, cp.delta_pins_24h, cp.pins_delta_7d, cp.total_boards, cp.delta_boards_24h, cp.boards_delta_7d,
          cp.follower_count, cp.following_count, cp.profile_status::text, cp.deleted_at, cp.last_pin_at, cp.metadata
        )
      )
    RETURNING cp.id;
  `;
}
