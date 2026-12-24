/**
 * src/modules/creators/competitors-sync-persist.mjs
 *
 * Layer 1 helper extracted from `competitors-profile-sync.mjs`:
 * Persists daily `competitor_history_snapshots` aggregates and batch `initial_boards`
 * after a successful creator profile upsert.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { upsertCompetitorBoardsBatchTx } from './boards-upsert-sql.mjs';
import { upsertCompetitorHistorySnapshotsBatchSql } from './competitors-snapshot-upsert-sql.mjs';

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
    delta_reach_24h: deltas.deltaReach24h ?? 0, delta_reach_3d: deltas.deltaReach3d ?? null, reach_delta_7d: deltas.reachDelta7d ?? 0,
    delta_views_24h: deltas.deltaViews24h ?? 0, delta_views_3d: deltas.deltaViews3d ?? null, views_delta_7d: deltas.viewsDelta7d ?? 0,
    delta_pins_24h: deltas.deltaPins24h ?? 0, pins_delta_7d: deltas.pinsDelta7d ?? 0,
    delta_boards_24h: deltas.deltaBoards24h ?? 0, boards_delta_7d: deltas.boardsDelta7d ?? 0
  };

  if (!isPulseOnly) {
    try {
      const [agg] = await sql`
        SELECT COALESCE(SUM(ump.save_count), 0)::bigint AS total_saves, COALESCE(SUM(ump.repin_count), 0)::bigint AS total_repins
        FROM competitor_board_pins cbp
        JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
        WHERE cbp.competitor_id = ${updated.id}
          AND ${liveMasterPinPredicateSql(sql, 'ump')};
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

  await upsertCompetitorHistorySnapshotsBatchSql(sql, [{
    competitor_id: Number(updated.id),
    monthly_reach: Number(updated.monthly_reach || monthlyReach || 0),
    profile_views: Number(updated.profile_views || profileViews || 0),
    follower_count: Number(updated.follower_count || followers || 0),
    total_pins: Number(updated.total_pins || totalPins || 0),
    total_boards: Number(updated.total_boards || totalBoards || 0),
    snap_meta: pinAgg
  }], { hasCatalogRollups });

  if (!isPulseOnly && Array.isArray(initialBoards) && initialBoards.length > 0) {
    try {
      const boardsPayload = [];
      for (const b of initialBoards) {
        const boardId = String(b?.board_id || '').trim();
        if (!boardId) continue;
        const lpDate = b.last_pinned_at ? new Date(b.last_pinned_at) : null;
        const bcDate = (b.board_created_at || b.created_at) ? new Date(b.board_created_at || b.created_at) : null;
        boardsPayload.push({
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
      if (boardsPayload.length > 0) {
        await upsertCompetitorBoardsBatchTx(sql, updated.id, boardsPayload, {
          forceRefresh,
          includeMetadata: false,
          includeIsNewBoard: false
        });
      }
    } catch (boardErr) {
      if (isFatalPgSqlError(boardErr)) throw boardErr;
      console.warn('[syncCompetitorProfile] Batch initial_boards upsert warning:', redactSecrets(boardErr?.message || String(boardErr)));
    }
  }
}
