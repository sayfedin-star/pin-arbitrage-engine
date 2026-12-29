/**
 * src/modules/creators/competitors-profile-upsert-sql.mjs
 *
 * Layer 1 SQL upsert executors extracted from `competitors-profile-sync.mjs`.
 * Enforces the 3-case uncapped `> 10,000,001` retention state machine across both
 * `trackCompetitor` and `syncCompetitorProfile`:
 * - Case A (`10,000,000` / `10,000,001` clamp): preserves stored `> 10,000,001` & zeroes delta,
 *   else stores `10,000,001`.
 * - Case B (`0 < incoming < 10,000,000`): updates down immediately.
 * - Case C (`incoming > 10,000,001`): persists fresh uncapped figure & signed delta.
 */

import { PINTEREST_CLAMP_VALUE, PINTEREST_CEILING_VALUE } from '../../core/pinterest/pin-metrics.mjs';
import { jsonbParam } from '../../db/client.mjs';

function buildTrackedMetricUpsertExpr(sql, col, hasSyncedTelemetry) {
  return col === 'monthly_reach'
    ? sql`CASE
        WHEN NOT ${hasSyncedTelemetry} THEN competitor_profiles.monthly_reach
        WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_profiles.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.monthly_reach
        WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE}
        WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach
        ELSE competitor_profiles.monthly_reach
      END`
    : sql`CASE
        WHEN NOT ${hasSyncedTelemetry} THEN competitor_profiles.profile_views
        WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_profiles.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.profile_views
        WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE}
        WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views
        ELSE competitor_profiles.profile_views
      END`;
}

function buildSyncedMetricUpsertExpr(sql, col) {
  return col === 'monthly_reach'
    ? sql`CASE
        WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_profiles.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.monthly_reach
        WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE}
        WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach
        ELSE competitor_profiles.monthly_reach
      END`
    : sql`CASE
        WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_profiles.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.profile_views
        WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE}
        WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views
        ELSE competitor_profiles.profile_views
      END`;
}

function buildSyncedDeltaUpsertExpr(sql, metricCol, deltaCol) {
  if (metricCol === 'monthly_reach' && deltaCol === 'delta_reach_24h') {
    return sql`CASE WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE EXCLUDED.delta_reach_24h END`;
  }
  if (metricCol === 'monthly_reach' && deltaCol === 'delta_reach_3d') {
    return sql`CASE WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND EXCLUDED.delta_reach_3d IS NOT NULL THEN 0 ELSE EXCLUDED.delta_reach_3d END`;
  }
  if (metricCol === 'monthly_reach' && deltaCol === 'reach_delta_7d') {
    return sql`CASE WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE EXCLUDED.reach_delta_7d END`;
  }
  if (metricCol === 'profile_views' && deltaCol === 'delta_views_24h') {
    return sql`CASE WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE EXCLUDED.delta_views_24h END`;
  }
  if (metricCol === 'profile_views' && deltaCol === 'delta_views_3d') {
    return sql`CASE WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND EXCLUDED.delta_views_3d IS NOT NULL THEN 0 ELSE EXCLUDED.delta_views_3d END`;
  }
  return sql`CASE WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE EXCLUDED.views_delta_7d END`;
}

export async function upsertTrackedCompetitorProfileSql(sql, {
  cleanUsername,
  insertDisplayName,
  explicitDisplayName,
  boundReach,
  boundViews,
  hasSyncedTelemetry,
  lastPinAt = null,
  insertMetaPayload,
  metaPatch,
  forceTrackRefresh
}) {
  const reachExpr = () => buildTrackedMetricUpsertExpr(sql, 'monthly_reach', hasSyncedTelemetry);
  const viewsExpr = () => buildTrackedMetricUpsertExpr(sql, 'profile_views', hasSyncedTelemetry);
  const deltaReach24hExpr = () => sql`CASE WHEN ${hasSyncedTelemetry} AND EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE competitor_profiles.delta_reach_24h END`;
  const deltaReach3dExpr = () => sql`CASE WHEN ${hasSyncedTelemetry} AND EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_profiles.delta_reach_3d IS NOT NULL THEN 0 ELSE competitor_profiles.delta_reach_3d END`;
  const deltaViews24hExpr = () => sql`CASE WHEN ${hasSyncedTelemetry} AND EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE competitor_profiles.delta_views_24h END`;
  const deltaViews3dExpr = () => sql`CASE WHEN ${hasSyncedTelemetry} AND EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_profiles.delta_views_3d IS NOT NULL THEN 0 ELSE competitor_profiles.delta_views_3d END`;
  const metaExpr = () => sql`((CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) - 'profile_pulse_only') || ${jsonbParam(sql, metaPatch)}`;
  const hasPositiveTelemetrySql = () => sql`(${hasSyncedTelemetry} = TRUE AND (EXCLUDED.monthly_reach > 0 OR EXCLUDED.profile_views > 0) AND NOT (EXCLUDED.monthly_reach = 1 AND EXCLUDED.profile_views = 1))`;

  const [row] = await sql`
    WITH upserted AS (
      INSERT INTO competitor_profiles (
        username, display_name,
        monthly_reach, profile_views, last_synced_at, last_pin_at, metadata, profile_status, deleted_at, updated_at
      ) VALUES (
        ${cleanUsername}, ${insertDisplayName},
        ${boundReach}, ${boundViews}, CASE WHEN ${hasSyncedTelemetry} THEN NOW() ELSE NULL END, ${lastPinAt}::timestamptz,
        ${jsonbParam(sql, insertMetaPayload)}, 'active', NULL, NOW()
      )
      ON CONFLICT (username) DO UPDATE SET
        display_name = COALESCE(NULLIF(${explicitDisplayName}, ''), competitor_profiles.display_name),
        monthly_reach = ${reachExpr()},
        delta_reach_24h = ${deltaReach24hExpr()},
        delta_reach_3d = ${deltaReach3dExpr()},
        profile_views = ${viewsExpr()},
        delta_views_24h = ${deltaViews24hExpr()},
        delta_views_3d = ${deltaViews3dExpr()},
        profile_status = CASE
          WHEN ${hasSyncedTelemetry} AND competitor_profiles.profile_status = 'removed_404' THEN 'active'
          WHEN competitor_profiles.profile_status = 'personal' AND ${hasSyncedTelemetry} THEN 'active'
          ELSE COALESCE(NULLIF(competitor_profiles.profile_status, ''), 'active')
        END,
        deleted_at = CASE
          WHEN ${hasSyncedTelemetry} AND competitor_profiles.profile_status IN ('removed_404', 'personal') THEN NULL
          ELSE competitor_profiles.deleted_at
        END,
        dead_strike_count = CASE
          WHEN ${hasPositiveTelemetrySql()} THEN 0
          ELSE competitor_profiles.dead_strike_count
        END,
        dead_strike_last_date = CASE
          WHEN ${hasPositiveTelemetrySql()} THEN NULL
          ELSE competitor_profiles.dead_strike_last_date
        END,
        last_synced_at = COALESCE(EXCLUDED.last_synced_at, competitor_profiles.last_synced_at),
        last_pin_at = GREATEST(competitor_profiles.last_pin_at, EXCLUDED.last_pin_at),
        metadata = ${metaExpr()},
        updated_at = NOW()
      WHERE ${forceTrackRefresh} = TRUE
        OR COALESCE(NULLIF(${explicitDisplayName}, ''), competitor_profiles.display_name) IS DISTINCT FROM competitor_profiles.display_name
        OR (${reachExpr()}) IS DISTINCT FROM competitor_profiles.monthly_reach
        OR (${deltaReach24hExpr()}) IS DISTINCT FROM competitor_profiles.delta_reach_24h
        OR (${deltaReach3dExpr()}) IS DISTINCT FROM competitor_profiles.delta_reach_3d
        OR (${viewsExpr()}) IS DISTINCT FROM competitor_profiles.profile_views
        OR (${deltaViews24hExpr()}) IS DISTINCT FROM competitor_profiles.delta_views_24h
        OR (${deltaViews3dExpr()}) IS DISTINCT FROM competitor_profiles.delta_views_3d
        OR GREATEST(competitor_profiles.last_pin_at, EXCLUDED.last_pin_at) IS DISTINCT FROM competitor_profiles.last_pin_at
        OR (${metaExpr()}) IS DISTINCT FROM competitor_profiles.metadata
        OR (${hasSyncedTelemetry} = TRUE AND competitor_profiles.profile_status IN ('removed_404', 'personal'))
        OR (${hasPositiveTelemetrySql()} AND (competitor_profiles.dead_strike_count > 0 OR competitor_profiles.dead_strike_last_date IS NOT NULL))
        OR (
          ${hasSyncedTelemetry} = TRUE
          AND (
            competitor_profiles.last_synced_at IS NULL
            OR competitor_profiles.last_synced_at <= NOW() - INTERVAL '15 minutes'
          )
        )
      RETURNING *
    )
    SELECT * FROM upserted
    UNION ALL
    SELECT cp.*
    FROM competitor_profiles cp
    WHERE cp.username = ${String(cleanUsername || '').replace(/^@+/, '').trim().toLowerCase()}
      AND NOT EXISTS (SELECT 1 FROM upserted);
  `;
  return row || null;
}

export async function upsertSyncedCompetitorProfileSql(sql, {
  cleanUsername,
  displayName,
  avatarUrl,
  decodedBio,
  decodedWebsite,
  monthlyReach,
  deltaReach24h,
  deltaReach3d = null,
  reachDelta7d,
  profileViews,
  deltaViews24h,
  deltaViews3d = null,
  viewsDelta7d,
  totalPins,
  deltaPins24h,
  pinsDelta7d,
  totalBoards,
  deltaBoards24h,
  boardsDelta7d,
  followers,
  following,
  lastPinAt = null,
  metaUpdate,
  forceRefresh
}) {
  const reachExpr = () => buildSyncedMetricUpsertExpr(sql, 'monthly_reach');
  const viewsExpr = () => buildSyncedMetricUpsertExpr(sql, 'profile_views');
  const dReach24Expr = () => buildSyncedDeltaUpsertExpr(sql, 'monthly_reach', 'delta_reach_24h');
  const dReach3Expr = () => buildSyncedDeltaUpsertExpr(sql, 'monthly_reach', 'delta_reach_3d');
  const dReach7Expr = () => buildSyncedDeltaUpsertExpr(sql, 'monthly_reach', 'reach_delta_7d');
  const dViews24Expr = () => buildSyncedDeltaUpsertExpr(sql, 'profile_views', 'delta_views_24h');
  const dViews3Expr = () => buildSyncedDeltaUpsertExpr(sql, 'profile_views', 'delta_views_3d');
  const dViews7Expr = () => buildSyncedDeltaUpsertExpr(sql, 'profile_views', 'views_delta_7d');
  const metaExpr = () => sql`((CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) - 'profile_pulse_only') || ${jsonbParam(sql, metaUpdate)}`;
  const hasPositiveTelemetrySql = () => sql`((EXCLUDED.monthly_reach > 0 OR EXCLUDED.profile_views > 0) AND NOT (EXCLUDED.monthly_reach = 1 AND EXCLUDED.profile_views = 1))`;

  const [updated] = await sql`
    WITH upserted AS (
      INSERT INTO competitor_profiles (
        username, display_name, avatar_url, bio, website_url,
        monthly_reach, delta_reach_24h, delta_reach_3d, reach_delta_7d,
        profile_views, delta_views_24h, delta_views_3d, views_delta_7d,
        total_pins, delta_pins_24h, pins_delta_7d,
        total_boards, delta_boards_24h, boards_delta_7d,
        follower_count, following_count, last_pin_at,
        metadata, profile_status, deleted_at, last_synced_at, created_at, updated_at
      ) VALUES (
        ${cleanUsername}, ${displayName}, ${avatarUrl}, ${decodedBio}, ${decodedWebsite},
        ${monthlyReach}, ${deltaReach24h}, ${deltaReach3d}, ${reachDelta7d},
        ${profileViews}, ${deltaViews24h}, ${deltaViews3d}, ${viewsDelta7d},
        ${totalPins}, ${deltaPins24h}, ${pinsDelta7d},
        ${totalBoards}, ${deltaBoards24h}, ${boardsDelta7d},
        ${followers}, ${following}, ${lastPinAt}::timestamptz,
        ${jsonbParam(sql, metaUpdate)}, 'active', NULL, NOW(), NOW(), NOW()
      )
      ON CONFLICT (username) DO UPDATE SET
        display_name = EXCLUDED.display_name,
        avatar_url = COALESCE(EXCLUDED.avatar_url, competitor_profiles.avatar_url),
        bio = COALESCE(EXCLUDED.bio, competitor_profiles.bio),
        website_url = COALESCE(EXCLUDED.website_url, competitor_profiles.website_url),
        monthly_reach = ${reachExpr()},
        delta_reach_24h = ${dReach24Expr()},
        delta_reach_3d = ${dReach3Expr()},
        reach_delta_7d = ${dReach7Expr()},
        profile_views = ${viewsExpr()},
        delta_views_24h = ${dViews24Expr()},
        delta_views_3d = ${dViews3Expr()},
        views_delta_7d = ${dViews7Expr()},
        total_pins = CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_profiles.total_pins END,
        delta_pins_24h = EXCLUDED.delta_pins_24h,
        pins_delta_7d = EXCLUDED.pins_delta_7d,
        total_boards = CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_profiles.total_boards END,
        delta_boards_24h = EXCLUDED.delta_boards_24h,
        boards_delta_7d = EXCLUDED.boards_delta_7d,
        follower_count = CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_profiles.follower_count END,
        following_count = CASE WHEN EXCLUDED.following_count > 0 THEN EXCLUDED.following_count ELSE competitor_profiles.following_count END,
        last_pin_at = GREATEST(competitor_profiles.last_pin_at, EXCLUDED.last_pin_at),
        profile_status = 'active',
        deleted_at = NULL,
        dead_strike_count = CASE WHEN ${hasPositiveTelemetrySql()} THEN 0 ELSE competitor_profiles.dead_strike_count END,
        dead_strike_last_date = CASE WHEN ${hasPositiveTelemetrySql()} THEN NULL ELSE competitor_profiles.dead_strike_last_date END,
        metadata = ${metaExpr()},
        last_synced_at = NOW(),
        updated_at = NOW()
      WHERE ${forceRefresh} = TRUE
        OR competitor_profiles.last_synced_at IS NULL
        OR competitor_profiles.last_synced_at <= NOW() - INTERVAL '15 minutes'
        OR EXCLUDED.display_name IS DISTINCT FROM competitor_profiles.display_name
        OR COALESCE(EXCLUDED.avatar_url, competitor_profiles.avatar_url) IS DISTINCT FROM competitor_profiles.avatar_url
        OR COALESCE(EXCLUDED.bio, competitor_profiles.bio) IS DISTINCT FROM competitor_profiles.bio
        OR COALESCE(EXCLUDED.website_url, competitor_profiles.website_url) IS DISTINCT FROM competitor_profiles.website_url
        OR (${reachExpr()}) IS DISTINCT FROM competitor_profiles.monthly_reach
        OR (${dReach24Expr()}) IS DISTINCT FROM competitor_profiles.delta_reach_24h
        OR (${dReach3Expr()}) IS DISTINCT FROM competitor_profiles.delta_reach_3d
        OR (${dReach7Expr()}) IS DISTINCT FROM competitor_profiles.reach_delta_7d
        OR (${viewsExpr()}) IS DISTINCT FROM competitor_profiles.profile_views
        OR (${dViews24Expr()}) IS DISTINCT FROM competitor_profiles.delta_views_24h
        OR (${dViews3Expr()}) IS DISTINCT FROM competitor_profiles.delta_views_3d
        OR (${dViews7Expr()}) IS DISTINCT FROM competitor_profiles.views_delta_7d
        OR (CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_profiles.total_pins END) IS DISTINCT FROM competitor_profiles.total_pins
        OR EXCLUDED.delta_pins_24h IS DISTINCT FROM competitor_profiles.delta_pins_24h
        OR EXCLUDED.pins_delta_7d IS DISTINCT FROM competitor_profiles.pins_delta_7d
        OR (CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_profiles.total_boards END) IS DISTINCT FROM competitor_profiles.total_boards
        OR EXCLUDED.delta_boards_24h IS DISTINCT FROM competitor_profiles.delta_boards_24h
        OR EXCLUDED.boards_delta_7d IS DISTINCT FROM competitor_profiles.boards_delta_7d
        OR (CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_profiles.follower_count END) IS DISTINCT FROM competitor_profiles.follower_count
        OR (CASE WHEN EXCLUDED.following_count > 0 THEN EXCLUDED.following_count ELSE competitor_profiles.following_count END) IS DISTINCT FROM competitor_profiles.following_count
        OR GREATEST(competitor_profiles.last_pin_at, EXCLUDED.last_pin_at) IS DISTINCT FROM competitor_profiles.last_pin_at
        OR competitor_profiles.profile_status IS DISTINCT FROM 'active'
        OR competitor_profiles.deleted_at IS NOT NULL
        OR (${hasPositiveTelemetrySql()} AND (competitor_profiles.dead_strike_count > 0 OR competitor_profiles.dead_strike_last_date IS NOT NULL))
        OR (${metaExpr()}) IS DISTINCT FROM competitor_profiles.metadata
      RETURNING
        id, username, display_name, avatar_url, bio, website_url,
        monthly_reach, reach_delta_7d, delta_reach_3d, delta_reach_24h,
        profile_views, views_delta_7d, delta_views_3d, delta_views_24h,
        follower_count, following_count, last_pin_at,
        total_pins, pins_delta_7d, delta_pins_24h,
        total_boards, boards_delta_7d, delta_boards_24h,
        profile_status, deleted_at,
        metadata,
        last_synced_at, created_at, updated_at
    )
    SELECT * FROM upserted
    UNION ALL
    SELECT
      cp.id, cp.username, cp.display_name, cp.avatar_url, cp.bio, cp.website_url,
      cp.monthly_reach, cp.reach_delta_7d, cp.delta_reach_3d, cp.delta_reach_24h,
      cp.profile_views, cp.views_delta_7d, cp.delta_views_3d, cp.delta_views_24h,
      cp.follower_count, cp.following_count, cp.last_pin_at,
      cp.total_pins, cp.pins_delta_7d, cp.delta_pins_24h,
      cp.total_boards, cp.boards_delta_7d, cp.delta_boards_24h,
      cp.profile_status, cp.deleted_at,
      cp.metadata,
      cp.last_synced_at, cp.created_at, cp.updated_at
    FROM competitor_profiles cp
    WHERE cp.username = ${String(cleanUsername || '').replace(/^@+/, '').trim().toLowerCase()}
      AND NOT EXISTS (SELECT 1 FROM upserted);
  `;
  return updated || null;
}
