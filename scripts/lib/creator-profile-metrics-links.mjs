/**
 * scripts/lib/creator-profile-metrics-links.mjs
 *
 * Unified 3-strike personal-churn cleanup (unlinking `folder_competitor_items`, deactivating
 * `workspace_creator_tracked_pins`, and pausing `workspace_watchlist` strictly on Strike 3+)
 * and end-of-run Stage-4 campaign creator auto-link finalize (`runCreatorMetricsFinalize`).
 */

import { runInRetryableTx } from '../../src/db/client.mjs';
import { partitionAndStampNonDestructiveStrikesTx } from '../../src/modules/creators/competitors-strike-gate-sql.mjs';
import {
  linkEligibleCampaignCreatorsToFoldersSql,
  linkSpecificCreatorsToEligibleFoldersSql
} from '../../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

/**
 * Personal churn (`SSOT-L11-B` unified 3-strike gate):
 * - Strikes 1 & 2 stamp unindexed `(dead_strike_count, dead_strike_last_date, last_synced_at, updated_at)`
 *   only (100% HOT, 0 `metadata` write, profile stays `'active'` with links intact).
 * - Strike 3+ flips existing creators to `personal` (`deleted_at = NULL`, row kept as tombstone cache)
 *   and atomically unlinks campaign items, deactivates `workspace_creator_tracked_pins`, and pauses
 *   `workspace_watchlist` creator rows inside a single `runInRetryableTx` (`FOR NO KEY UPDATE`).
 */
export async function markExistingCreatorsPersonalChurn(sql, competitorIds = [], { utcDateIso = null } = {}) {
  const emptyRes = {
    churned_count: 0,
    churned_ids: [],
    unlinked_count: 0,
    deactivated_pins_count: 0,
    paused_watchlist_count: 0,
    strike_recorded_count: 0,
    strike_recorded_ids: [],
    same_day_skipped_ids: []
  };
  if (typeof sql !== 'function') return emptyRes;
  const ids = Array.from(new Set(
    (Array.isArray(competitorIds) ? competitorIds : []).map(toPositiveIntOrNull).filter((n) => n !== null)
  )).sort((a, b) => a - b);
  if (ids.length === 0) return emptyRes;

  const targetDate = typeof utcDateIso === 'string' && /^\d{4}-\d{2}-\d{2}/.test(utcDateIso.trim())
    ? utcDateIso.trim().slice(0, 10)
    : null;

  return runInRetryableTx(sql, async (tx) => {
    const gate = await partitionAndStampNonDestructiveStrikesTx(tx, {
      competitorIds: ids,
      utcDateIso: targetDate
    });
    if (gate.strike3Ids.length === 0) {
      return {
        ...emptyRes,
        strike_recorded_count: gate.strikeRecordedIds.length,
        strike_recorded_ids: gate.strikeRecordedIds,
        same_day_skipped_ids: gate.sameDaySkippedIds
      };
    }

    const strike3Ids = gate.strike3Ids;
    const [row] = await tx`
      WITH churned AS (
        UPDATE competitor_profiles cp
        SET profile_status = 'personal',
            deleted_at = NULL,
            dead_strike_count = 3::smallint,
            dead_strike_last_date = GREATEST(
              cp.dead_strike_last_date,
              COALESCE(${targetDate}::date, (NOW() AT TIME ZONE 'UTC')::date)
            ),
            last_synced_at = NOW(),
            updated_at = NOW()
        WHERE cp.id = ANY(${strike3Ids}::int[])
        RETURNING cp.id, cp.username
      ), unlinked AS (
        DELETE FROM folder_competitor_items WHERE competitor_id = ANY(${strike3Ids}::int[]) RETURNING id
      ), deactivated_pins AS (
        UPDATE workspace_creator_tracked_pins
        SET is_active = FALSE, updated_at = NOW()
        WHERE competitor_id = ANY(${strike3Ids}::int[]) AND is_active = TRUE
        RETURNING workspace_id
      ), paused_wl AS (
        UPDATE workspace_watchlist ww
        SET is_paused = TRUE, updated_at = NOW()
        FROM churned ch
        WHERE ww.entity_type = 'creator' AND ww.entity_key = ch.username AND ww.is_paused = FALSE
        RETURNING ww.id
      )
      SELECT
        (SELECT COUNT(*) FROM churned)::int AS churned_count,
        COALESCE((SELECT ARRAY_AGG(id ORDER BY id ASC) FROM churned), ARRAY[]::int[]) AS churned_ids,
        (SELECT COUNT(*) FROM unlinked)::int AS unlinked_count,
        (SELECT COUNT(*) FROM deactivated_pins)::int AS deactivated_pins_count,
        (SELECT COUNT(*) FROM paused_wl)::int AS paused_watchlist_count;`;
    const churnedCount = Number(row?.churned_count || 0);
    const churnedIds = Array.isArray(row?.churned_ids)
      ? row.churned_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : (churnedCount > 0 ? strike3Ids : []);
    return {
      churned_count: churnedCount,
      churned_ids: churnedIds,
      unlinked_count: Number(row?.unlinked_count || 0),
      deactivated_pins_count: Number(row?.deactivated_pins_count || 0),
      paused_watchlist_count: Number(row?.paused_watchlist_count || 0),
      strike_recorded_count: gate.strikeRecordedIds.length,
      strike_recorded_ids: gate.strikeRecordedIds,
      same_day_skipped_ids: gate.sameDaySkippedIds
    };
  });
}

/**
 * End-of-run Stage-4 campaign creator auto-link finalize (`WS1 === WSN` scoped).
 * Delegates to `linkSpecificCreatorsToEligibleFoldersSql` when `Array.isArray(cfg.activeRows)`
 * is supplied, and otherwise runs the unified single-pass `linkEligibleCampaignCreatorsToFoldersSql`.
 */
export async function runCreatorMetricsFinalize(sql, cfg = {}) {
  const workspaceId = toPositiveIntOrNull(cfg?.workspaceId ?? cfg?.workspace_id);
  const folderId = toPositiveIntOrNull(cfg?.folderId ?? cfg?.folder_id);
  if (Array.isArray(cfg?.activeRows)) {
    const linked = await linkSpecificCreatorsToEligibleFoldersSql(sql, cfg.activeRows, { workspaceId, folderId });
    return { linked: Number(linked || 0), folder_ids: [] };
  }
  const res = await linkEligibleCampaignCreatorsToFoldersSql(sql, { workspaceId, folderId });
  console.log(
    `[CreatorProfileMetrics:Finalize] ws=${workspaceId ?? 'all'} folder=${folderId ?? 'all'} ` +
    `linked=${res.linked} folders=${res.folder_ids.length}`
  );
  return res;
}
