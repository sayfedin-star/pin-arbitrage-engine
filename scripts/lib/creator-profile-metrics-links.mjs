/**
 * scripts/lib/creator-profile-metrics-links.mjs
 *
 * Atomic personal-churn cleanup (unlinking `folder_competitor_items`, deactivating
 * `workspace_creator_tracked_pins`, and pausing `workspace_watchlist`) and set-based
 * unified 5-surface x 4-col `folder_competitor_items` auto-linking for active creators (`< 80 LOC`, 0 SCCs).
 */

import { linkSpecificCreatorsToEligibleFoldersSql } from '../../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

/**
 * Personal churn (BUG-PERSONAL-CHURN-INTEGRITY fleet sink): flips existing creators to `personal`
 * (`deleted_at = NULL`, row kept as tombstone cache) and atomically unlinks campaign items,
 * deactivates `workspace_creator_tracked_pins`, and pauses `workspace_watchlist` creator rows.
 */
export async function markExistingCreatorsPersonalChurn(sql, competitorIds = []) {
  const ids = Array.from(new Set(
    (Array.isArray(competitorIds) ? competitorIds : []).map(toPositiveIntOrNull).filter((n) => n !== null)
  )).sort((a, b) => a - b);
  if (ids.length === 0) return { churned_count: 0, unlinked_count: 0 };
  const [row] = await sql`
    WITH locked AS (
      SELECT id FROM competitor_profiles
      WHERE id = ANY(${ids}::int[])
      ORDER BY username ASC
      FOR NO KEY UPDATE
    ), churned AS (
      UPDATE competitor_profiles cp
      SET profile_status = 'personal', deleted_at = NULL, last_synced_at = NOW(), updated_at = NOW()
      FROM locked l
      WHERE cp.id = l.id
      RETURNING cp.id, cp.username
    ), unlinked AS (
      DELETE FROM folder_competitor_items WHERE competitor_id = ANY(${ids}::int[]) RETURNING id
    ), deactivated_pins AS (
      UPDATE workspace_creator_tracked_pins
      SET is_active = FALSE, updated_at = NOW()
      WHERE competitor_id = ANY(${ids}::int[]) AND is_active = TRUE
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
      (SELECT COUNT(*) FROM unlinked)::int AS unlinked_count,
      (SELECT COUNT(*) FROM deactivated_pins)::int AS deactivated_pins_count,
      (SELECT COUNT(*) FROM paused_wl)::int AS paused_watchlist_count;`;
  return {
    churned_count: Number(row?.churned_count || 0),
    unlinked_count: Number(row?.unlinked_count || 0),
    ...(row?.deactivated_pins_count !== undefined ? { deactivated_pins_count: Number(row.deactivated_pins_count || 0) } : {}),
    ...(row?.paused_watchlist_count !== undefined ? { paused_watchlist_count: Number(row.paused_watchlist_count || 0) } : {})
  };
}

/**
 * Set-based forward index-driven auto-linker attaching active upserted creators
 * (`profile_status = 'active'`) to every eligible campaign folder where their pins appear across
 * all 5 promoted surfaces x all 4 pin creator attributions (`creator_username`, `origin_creator_username`,
 * `pinner_username`, `metadata->'domain_official_user'`), honoring relational dismissals with zero
 * `universal_master_pins` seq scans.
 */
export async function autoLinkSerpCreatorsToFoldersBatch(sql, activeRows = [], { workspaceId = null, folderId = null } = {}) {
  return await linkSpecificCreatorsToEligibleFoldersSql(sql, activeRows, { workspaceId, folderId });
}
