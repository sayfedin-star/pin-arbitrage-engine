/**
 * src/modules/creators/competitors-sync-persist.mjs
 *
 * Layer 1 helper extracted from `competitors-profile-sync.mjs`:
 * Persists daily `competitor_history_snapshots` aggregates and batch `initial_boards`
 * after a successful creator profile upsert.
 */

import { PINTEREST_CEILING_VALUE } from '../../core/pinterest/index.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';

/**
 * Persists the daily creator snapshot (with optional pin saves/repins rollups)
 * and any initial boards discovered during profile sync.
 */
export async function persistCompetitorSyncArtifacts(sql, {
  updated, isPulseOnly = false, forceRefresh = false, monthlyReach = 0, profileViews = 0,
  followers = 0, totalPins = 0, totalBoards = 0, deltas = {}, initialBoards = []
} = {}) {
  if (!updated) return;

  const pinAgg = {
    delta_reach_24h: deltas.deltaReach24h ?? 0, reach_delta_7d: deltas.reachDelta7d ?? 0,
    delta_views_24h: deltas.deltaViews24h ?? 0, views_delta_7d: deltas.viewsDelta7d ?? 0,
    delta_pins_24h: deltas.deltaPins24h ?? 0, pins_delta_7d: deltas.pinsDelta7d ?? 0,
    delta_boards_24h: deltas.deltaBoards24h ?? 0, boards_delta_7d: deltas.boardsDelta7d ?? 0
  };

  if (!isPulseOnly) {
    try {
      const [agg] = await sql`
        SELECT COALESCE(SUM(ump.save_count), 0)::bigint AS total_saves, COALESCE(SUM(ump.repin_count), 0)::bigint AS total_repins
        FROM competitor_board_pins cbp
        JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
        WHERE cbp.competitor_id = ${updated.id};
      `;
      if (agg) {
        pinAgg.total_saves = Number(agg.total_saves || 0);
        pinAgg.total_repins = Number(agg.total_repins || 0);
      }
    } catch (aggErr) {
      if (isFatalPgSqlError(aggErr)) throw aggErr;
      console.warn('[persistCompetitorSyncArtifacts] Catalog rollup query warning:', redactSecrets(aggErr?.message || String(aggErr)));
    }
  }

  const hasCatalogRollups = !isPulseOnly && (pinAgg.total_saves !== undefined || pinAgg.total_repins !== undefined);

  await sql`
    INSERT INTO competitor_history_snapshots (
      competitor_id, monthly_reach, profile_views, follower_count, total_pins, total_boards, recorded_date, metadata
    ) VALUES (
      ${updated.id},
      ${Number(updated.monthly_reach || monthlyReach || 0)},
      ${Number(updated.profile_views || profileViews || 0)},
      ${Number(updated.follower_count || followers || 0)},
      ${Number(updated.total_pins || totalPins || 0)},
      ${Number(updated.total_boards || totalBoards || 0)},
      (NOW() AT TIME ZONE 'UTC')::date,
      ${jsonbParam(sql, pinAgg)}
    )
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
      metadata = (CASE WHEN jsonb_typeof(competitor_history_snapshots.metadata) = 'object' THEN competitor_history_snapshots.metadata ELSE '{}'::jsonb END) || ${jsonbParam(sql, pinAgg)}
    WHERE
      (CASE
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
      OR (CASE WHEN EXCLUDED.total_boards > 0 THEN EXCLUDED.total_boards ELSE competitor_history_snapshots.total_boards END) IS DISTINCT FROM competitor_history_snapshots.total_boards
      OR (
        ${hasCatalogRollups}::boolean = TRUE
        AND (
          (competitor_history_snapshots.metadata->>'total_saves') IS DISTINCT FROM (EXCLUDED.metadata->>'total_saves')
          OR (competitor_history_snapshots.metadata->>'total_repins') IS DISTINCT FROM (EXCLUDED.metadata->>'total_repins')
        )
      );
  `;

  if (!isPulseOnly && Array.isArray(initialBoards) && initialBoards.length > 0) {
    try {
      const boardDedupMap = new Map();
      for (const b of initialBoards) {
        const boardId = String(b?.board_id || '').trim();
        if (!boardId) continue;
        const lpDate = b.last_pinned_at ? new Date(b.last_pinned_at) : null;
        const bcDate = (b.board_created_at || b.created_at) ? new Date(b.board_created_at || b.created_at) : null;
        boardDedupMap.set(boardId, {
          competitor_id: updated.id,
          board_id: boardId,
          name: String(b.name || ''),
          url: String(b.url || ''),
          pin_count: Number(b.pin_count || 0),
          follower_count: Number(b.follower_count || 0),
          section_count: Number(b.section_count ?? b.metadata?.section_count ?? 0) || 0,
          last_pinned_at: lpDate && Number.isFinite(lpDate.getTime()) ? lpDate.toISOString() : null,
          board_created_at: bcDate && Number.isFinite(bcDate.getTime()) ? bcDate.toISOString() : null
        });
      }
      const boardsPayload = Array.from(boardDedupMap.values()).sort((a, b) => a.board_id.localeCompare(b.board_id));

      if (boardsPayload.length > 0) {
        await sql`
          INSERT INTO competitor_boards (
            competitor_id, board_id, name, url, pin_count, follower_count,
            section_count, last_pinned_at, board_created_at, last_metadata_synced_at, updated_at
          )
          SELECT
            r.competitor_id, r.board_id, r.name, r.url, r.pin_count, r.follower_count,
            r.section_count, r.last_pinned_at::timestamptz, r.board_created_at::timestamptz, NOW(), NOW()
          FROM jsonb_to_recordset(${jsonbParam(sql, boardsPayload)}) AS r(
            competitor_id int, board_id text, name text, url text, pin_count int,
            follower_count int, section_count int, last_pinned_at text, board_created_at text
          )
          ON CONFLICT (competitor_id, board_id) DO UPDATE SET
            name = EXCLUDED.name,
            url = EXCLUDED.url,
            prev_pin_count = CASE
              WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
              THEN competitor_boards.pin_count
              ELSE COALESCE(competitor_boards.prev_pin_count, competitor_boards.pin_count)
            END,
            pin_count_delta = CASE
              WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
              THEN EXCLUDED.pin_count - COALESCE(competitor_boards.pin_count, 0)
              WHEN competitor_boards.prev_pin_count IS NOT NULL THEN EXCLUDED.pin_count - competitor_boards.prev_pin_count
              ELSE COALESCE(competitor_boards.pin_count_delta, 0) + (EXCLUDED.pin_count - COALESCE(competitor_boards.pin_count, 0))
            END,
            follower_count_delta = CASE
              WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
              THEN EXCLUDED.follower_count - COALESCE(competitor_boards.follower_count, 0)
              ELSE COALESCE(competitor_boards.follower_count_delta, 0) + (EXCLUDED.follower_count - COALESCE(competitor_boards.follower_count, 0))
            END,
            section_count_delta = CASE
              WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
              THEN EXCLUDED.section_count - COALESCE(competitor_boards.section_count, 0)
              ELSE COALESCE(competitor_boards.section_count_delta, 0) + (EXCLUDED.section_count - COALESCE(competitor_boards.section_count, 0))
            END,
            prev_last_pinned_at = CASE
              WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
              THEN competitor_boards.last_pinned_at
              ELSE competitor_boards.prev_last_pinned_at
            END,
            pin_count = EXCLUDED.pin_count,
            follower_count = EXCLUDED.follower_count,
            section_count = EXCLUDED.section_count,
            last_pinned_at = COALESCE(EXCLUDED.last_pinned_at, competitor_boards.last_pinned_at),
            board_created_at = COALESCE(EXCLUDED.board_created_at, competitor_boards.board_created_at),
            is_new_board = CASE
              WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
              THEN FALSE
              ELSE COALESCE(competitor_boards.is_new_board, FALSE)
            END,
            last_metadata_synced_at = NOW(),
            updated_at = NOW()
          WHERE ${Boolean(forceRefresh)} = TRUE
             OR competitor_boards.last_metadata_synced_at IS NULL
             OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
             OR competitor_boards.name IS DISTINCT FROM EXCLUDED.name
             OR competitor_boards.url IS DISTINCT FROM EXCLUDED.url
             OR competitor_boards.pin_count IS DISTINCT FROM EXCLUDED.pin_count
             OR competitor_boards.follower_count IS DISTINCT FROM EXCLUDED.follower_count
             OR competitor_boards.section_count IS DISTINCT FROM EXCLUDED.section_count
             OR COALESCE(EXCLUDED.last_pinned_at, competitor_boards.last_pinned_at) IS DISTINCT FROM competitor_boards.last_pinned_at
             OR COALESCE(EXCLUDED.board_created_at, competitor_boards.board_created_at) IS DISTINCT FROM competitor_boards.board_created_at;
        `;
      }
    } catch (boardErr) {
      if (isFatalPgSqlError(boardErr)) throw boardErr;
      console.warn('[syncCompetitorProfile] Batch initial_boards upsert warning:', redactSecrets(boardErr?.message || String(boardErr)));
    }
  }
}
