/**
 * scripts/lib/creator-profile-metrics-persist.mjs
 *
 * Extracted Prong 1 Zero-Cookie Creator Profile Metrics Persistence (`< 220 LOC`):
 * - Loop-safe 15-minute debounce on `competitor_profiles` (`last_synced_at`) vs 20h due / 60m cooldown
 * - CTE `RETURNING id` fallback so suppressed no-op profile rows always return `competitor_id`
 *   for `competitor_history_snapshots`
 * - Exact `IS DISTINCT FROM` change detection on `competitor_history_snapshots`
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { PINTEREST_CEILING_VALUE } from '../../src/core/pinterest/index.mjs';
import { deleteCreatorProfileNegCacheBatch } from '../../src/modules/fanout/creator-metrics-due-sql.mjs';

export async function upsertCreatorProfileMetricsBatch(sql, records = [], { forceRefresh = false } = {}) {
  if (!Array.isArray(records) || records.length === 0) return 0;
  const sorted = [...records].sort((a, b) => String(a.username).localeCompare(String(b.username)));
  const force = Boolean(forceRefresh);

  const upsertedRows = await sql`
    WITH incoming AS (
      SELECT *
      FROM jsonb_to_recordset(${jsonbParam(sql, sorted)}) AS u(
        username text, display_name text, avatar_url text, bio text, website_url text,
        monthly_reach bigint, delta_reach_24h bigint, reach_delta_7d bigint,
        profile_views bigint, delta_views_24h bigint, views_delta_7d bigint,
        total_pins int, delta_pins_24h int, pins_delta_7d int,
        total_boards int, delta_boards_24h int, boards_delta_7d int,
        follower_count int, following_count int, activity_status text,
        meta_update jsonb
      )
    ),
    upserted AS (
      INSERT INTO competitor_profiles (
        username, display_name, avatar_url, bio, website_url,
        monthly_reach, delta_reach_24h, reach_delta_7d,
        profile_views, delta_views_24h, views_delta_7d,
        total_pins, delta_pins_24h, pins_delta_7d,
        total_boards, delta_boards_24h, boards_delta_7d,
        follower_count, following_count, activity_status,
        last_synced_at, metadata, created_at, updated_at
      )
      SELECT
        u.username, u.display_name, u.avatar_url, u.bio, u.website_url,
        u.monthly_reach, u.delta_reach_24h, u.reach_delta_7d,
        u.profile_views, u.delta_views_24h, u.views_delta_7d,
        u.total_pins, u.delta_pins_24h, u.pins_delta_7d,
        u.total_boards, u.delta_boards_24h, u.boards_delta_7d,
        u.follower_count, u.following_count, u.activity_status,
        NOW(), COALESCE(u.meta_update, '{}'::jsonb), NOW(), NOW()
      FROM incoming u
      ORDER BY LOWER(u.username) ASC
      ON CONFLICT (username) DO UPDATE SET
        display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), competitor_profiles.display_name),
        avatar_url = COALESCE(NULLIF(EXCLUDED.avatar_url, ''), competitor_profiles.avatar_url),
        bio = COALESCE(NULLIF(EXCLUDED.bio, ''), competitor_profiles.bio),
        website_url = COALESCE(NULLIF(EXCLUDED.website_url, ''), competitor_profiles.website_url),
        monthly_reach = CASE
          WHEN EXCLUDED.monthly_reach = ${PINTEREST_CEILING_VALUE} AND competitor_profiles.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.monthly_reach
          WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach
          ELSE competitor_profiles.monthly_reach
        END,
        delta_reach_24h = EXCLUDED.delta_reach_24h,
        reach_delta_7d = EXCLUDED.reach_delta_7d,
        profile_views = CASE
          WHEN EXCLUDED.profile_views = ${PINTEREST_CEILING_VALUE} AND competitor_profiles.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.profile_views
          WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views
          ELSE competitor_profiles.profile_views
        END,
        delta_views_24h = EXCLUDED.delta_views_24h,
        views_delta_7d = EXCLUDED.views_delta_7d,
        total_pins = CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_profiles.total_pins END,
        delta_pins_24h = EXCLUDED.delta_pins_24h,
        pins_delta_7d = EXCLUDED.pins_delta_7d,
        total_boards = CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_profiles.total_boards END,
        delta_boards_24h = EXCLUDED.delta_boards_24h,
        boards_delta_7d = EXCLUDED.boards_delta_7d,
        follower_count = CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_profiles.follower_count END,
        following_count = CASE WHEN EXCLUDED.following_count > 0 THEN EXCLUDED.following_count ELSE competitor_profiles.following_count END,
        activity_status = COALESCE(NULLIF(EXCLUDED.activity_status, ''), competitor_profiles.activity_status),
        metadata = ((CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) - 'profile_status' - 'profile_metrics_attempted_at')
          || (CASE WHEN jsonb_typeof(EXCLUDED.metadata) = 'object' THEN EXCLUDED.metadata ELSE '{}'::jsonb END),
        last_synced_at = NOW(),
        updated_at = NOW()
      WHERE ${force} = TRUE
        OR competitor_profiles.last_synced_at IS NULL
        OR competitor_profiles.last_synced_at <= NOW() - INTERVAL '15 minutes'
        OR COALESCE(NULLIF(EXCLUDED.display_name, ''), competitor_profiles.display_name) IS DISTINCT FROM competitor_profiles.display_name
        OR COALESCE(NULLIF(EXCLUDED.avatar_url, ''), competitor_profiles.avatar_url) IS DISTINCT FROM competitor_profiles.avatar_url
        OR COALESCE(NULLIF(EXCLUDED.bio, ''), competitor_profiles.bio) IS DISTINCT FROM competitor_profiles.bio
        OR COALESCE(NULLIF(EXCLUDED.website_url, ''), competitor_profiles.website_url) IS DISTINCT FROM competitor_profiles.website_url
        OR (CASE
          WHEN EXCLUDED.monthly_reach = ${PINTEREST_CEILING_VALUE} AND competitor_profiles.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.monthly_reach
          WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach
          ELSE competitor_profiles.monthly_reach
        END) IS DISTINCT FROM competitor_profiles.monthly_reach
        OR EXCLUDED.delta_reach_24h IS DISTINCT FROM competitor_profiles.delta_reach_24h
        OR EXCLUDED.reach_delta_7d IS DISTINCT FROM competitor_profiles.reach_delta_7d
        OR (CASE
          WHEN EXCLUDED.profile_views = ${PINTEREST_CEILING_VALUE} AND competitor_profiles.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_profiles.profile_views
          WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views
          ELSE competitor_profiles.profile_views
        END) IS DISTINCT FROM competitor_profiles.profile_views
        OR EXCLUDED.delta_views_24h IS DISTINCT FROM competitor_profiles.delta_views_24h
        OR EXCLUDED.views_delta_7d IS DISTINCT FROM competitor_profiles.views_delta_7d
        OR (CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_profiles.total_pins END) IS DISTINCT FROM competitor_profiles.total_pins
        OR EXCLUDED.delta_pins_24h IS DISTINCT FROM competitor_profiles.delta_pins_24h
        OR EXCLUDED.pins_delta_7d IS DISTINCT FROM competitor_profiles.pins_delta_7d
        OR (CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_profiles.total_boards END) IS DISTINCT FROM competitor_profiles.total_boards
        OR EXCLUDED.delta_boards_24h IS DISTINCT FROM competitor_profiles.delta_boards_24h
        OR EXCLUDED.boards_delta_7d IS DISTINCT FROM competitor_profiles.boards_delta_7d
        OR (CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_profiles.follower_count END) IS DISTINCT FROM competitor_profiles.follower_count
        OR (CASE WHEN EXCLUDED.following_count > 0 THEN EXCLUDED.following_count ELSE competitor_profiles.following_count END) IS DISTINCT FROM competitor_profiles.following_count
        OR COALESCE(NULLIF(EXCLUDED.activity_status, ''), competitor_profiles.activity_status) IS DISTINCT FROM competitor_profiles.activity_status
        OR (((CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) - 'profile_status' - 'profile_metrics_attempted_at')
          || (CASE WHEN jsonb_typeof(EXCLUDED.metadata) = 'object' THEN EXCLUDED.metadata ELSE '{}'::jsonb END)) IS DISTINCT FROM competitor_profiles.metadata
      RETURNING id, username, monthly_reach, profile_views, follower_count, total_pins, total_boards
    )
    SELECT id, username, monthly_reach, profile_views, follower_count, total_pins, total_boards
    FROM upserted
    UNION ALL
    SELECT cp.id, cp.username, cp.monthly_reach, cp.profile_views, cp.follower_count, cp.total_pins, cp.total_boards
    FROM incoming inc
    JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(inc.username)
    WHERE NOT EXISTS (
      SELECT 1 FROM upserted up WHERE LOWER(up.username) = LOWER(inc.username)
    );
  `;

  const metaByUser = new Map(sorted.map((r) => [String(r.username || '').toLowerCase(), r.snap_meta || {}]));
  const snapRows = (Array.isArray(upsertedRows) ? upsertedRows : [])
    .map((row) => ({
      competitor_id: Number(row.id),
      monthly_reach: Number(row.monthly_reach || 0),
      profile_views: Number(row.profile_views || 0),
      follower_count: Number(row.follower_count || 0),
      total_pins: Number(row.total_pins || 0),
      total_boards: Number(row.total_boards || 0),
      snap_meta: metaByUser.get(String(row.username || '').toLowerCase()) || {}
    }))
    .filter((s) => Number.isInteger(s.competitor_id) && s.competitor_id > 0)
    .sort((a, b) => a.competitor_id - b.competitor_id);

  if (snapRows.length > 0) {
    await sql`
      INSERT INTO competitor_history_snapshots (
        competitor_id, monthly_reach, profile_views, follower_count,
        total_pins, total_boards, recorded_date, metadata
      )
      SELECT
        u.competitor_id, u.monthly_reach, u.profile_views, u.follower_count,
        u.total_pins, u.total_boards, (NOW() AT TIME ZONE 'UTC')::date, COALESCE(u.snap_meta, '{}'::jsonb)
      FROM jsonb_to_recordset(${jsonbParam(sql, snapRows)}) AS u(
        competitor_id int, monthly_reach bigint, profile_views bigint,
        follower_count int, total_pins int, total_boards int, snap_meta jsonb
      )
      ORDER BY u.competitor_id ASC
      ON CONFLICT (competitor_id, recorded_date) DO UPDATE SET
        monthly_reach = CASE
          WHEN EXCLUDED.monthly_reach = ${PINTEREST_CEILING_VALUE} AND competitor_history_snapshots.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_history_snapshots.monthly_reach
          WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach
          ELSE competitor_history_snapshots.monthly_reach
        END,
        profile_views = CASE
          WHEN EXCLUDED.profile_views = ${PINTEREST_CEILING_VALUE} AND competitor_history_snapshots.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_history_snapshots.profile_views
          WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views
          ELSE competitor_history_snapshots.profile_views
        END,
        follower_count = CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_history_snapshots.follower_count END,
        total_pins = CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_history_snapshots.total_pins END,
        total_boards = CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_history_snapshots.total_boards END,
        metadata = (CASE WHEN jsonb_typeof(competitor_history_snapshots.metadata) = 'object' THEN competitor_history_snapshots.metadata ELSE '{}'::jsonb END)
          || (CASE WHEN jsonb_typeof(EXCLUDED.metadata) = 'object' THEN EXCLUDED.metadata ELSE '{}'::jsonb END)
      WHERE (CASE
          WHEN EXCLUDED.monthly_reach = ${PINTEREST_CEILING_VALUE} AND competitor_history_snapshots.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_history_snapshots.monthly_reach
          WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach
          ELSE competitor_history_snapshots.monthly_reach
        END) IS DISTINCT FROM competitor_history_snapshots.monthly_reach
        OR (CASE
          WHEN EXCLUDED.profile_views = ${PINTEREST_CEILING_VALUE} AND competitor_history_snapshots.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_history_snapshots.profile_views
          WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views
          ELSE competitor_history_snapshots.profile_views
        END) IS DISTINCT FROM competitor_history_snapshots.profile_views
        OR (CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_history_snapshots.follower_count END) IS DISTINCT FROM competitor_history_snapshots.follower_count
        OR (CASE WHEN EXCLUDED.total_pins > 0 THEN EXCLUDED.total_pins ELSE competitor_history_snapshots.total_pins END) IS DISTINCT FROM competitor_history_snapshots.total_pins
        OR (CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_history_snapshots.total_boards END) IS DISTINCT FROM competitor_history_snapshots.total_boards;
    `;
  }

  await deleteCreatorProfileNegCacheBatch(sql, sorted.map((r) => r.username));

  return snapRows.length;
}
