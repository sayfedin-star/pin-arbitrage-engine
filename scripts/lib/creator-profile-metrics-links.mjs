/**
 * scripts/lib/creator-profile-metrics-links.mjs
 *
 * Atomic personal-churn cleanup (unlinking `folder_competitor_items`, deactivating
 * `workspace_creator_tracked_pins`, and pausing `workspace_watchlist`) and set-based
 * `folder_competitor_items` auto-linking for active SERP creators (`< 120 LOC`, 0 SCCs).
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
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
    WITH churned AS (
      UPDATE competitor_profiles
      SET profile_status = 'personal', deleted_at = NULL, last_synced_at = NOW(), updated_at = NOW()
      WHERE id = ANY(${ids}::int[])
      RETURNING id, username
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
 * Set-based auto-linker attaching active upserted creators (`profile_status = 'active'`)
 * to every eligible campaign folder where their SERP pins (author or `domain_official_user`)
 * rank organically, honoring folder/workspace `auto_track_serp_creators` & dismissal guards.
 */
export async function autoLinkSerpCreatorsToFoldersBatch(sql, activeRows = []) {
  const cleanRows = [];
  const seen = new Set();
  for (const r of (Array.isArray(activeRows) ? activeRows : [])) {
    const cid = toPositiveIntOrNull(r?.competitor_id ?? r?.id);
    const username = normalizePinterestUsername(r?.username);
    if (!cid || !username || seen.has(cid)) continue;
    seen.add(cid);
    cleanRows.push({ competitor_id: cid, username });
  }
  if (cleanRows.length === 0) return 0;
  cleanRows.sort((a, b) => a.competitor_id - b.competitor_id);
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');

  const linked = await sql`
    WITH incoming AS MATERIALIZED (
      SELECT u.competitor_id, u.username
      FROM jsonb_to_recordset(${jsonbParam(sql, cleanRows)}) AS u(competitor_id int, username text)
    ),
    matched_pins AS (
      SELECT inc.competitor_id, inc.username, ump.pin_id
      FROM incoming inc
      JOIN universal_master_pins ump
        ON LOWER(TRIM(BOTH FROM REPLACE((COALESCE(ump.creator_username, ''::character varying))::text, '@'::text, ''::text))) = inc.username
       AND ${livePinSql}
      UNION ALL
      SELECT inc.competitor_id, inc.username, ump.pin_id
      FROM incoming inc
      JOIN universal_master_pins ump
        ON ump.metadata ? 'domain_official_user'
       AND jsonb_typeof(ump.metadata->'domain_official_user') = 'object'
       AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.metadata->'domain_official_user'->>'username', ''), '@', ''))) = inc.username
       AND ${livePinSql}
    ),
    serp_matches AS (
      SELECT DISTINCT
        kfi.folder_id,
        kf.workspace_id,
        kf.name AS folder_name,
        mp.competitor_id
      FROM matched_pins mp
      JOIN keyword_serp_positions ksp
        ON ksp.pin_id = mp.pin_id
       AND ksp.is_displaced IS FALSE
       AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
      JOIN keyword_folder_items kfi
        ON kfi.workspace_id = ksp.workspace_id
       AND kfi.keyword_id = ksp.keyword_id
       AND kfi.is_active = TRUE
      JOIN keyword_folders kf
        ON kf.id = kfi.folder_id
       AND kf.workspace_id = kfi.workspace_id
      LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id
            AND kip.keyword_id = ksp.keyword_id
            AND kip.pin_id = ksp.pin_id
        )
        AND COALESCE(kf.auto_track_serp_creators, ws.auto_track_serp_creators, TRUE) = TRUE
        AND COALESCE(kf.metadata->>'auto_discover_creators', 'true') <> 'false'
        AND COALESCE(kf.metadata->>'pause_competitors', 'false') <> 'true'
        AND COALESCE(kf.metadata->>'block_fleet', 'false') <> 'true'
        AND COALESCE(kf.metadata->>'block_gha_fleet', 'false') <> 'true'
        AND LOWER(COALESCE(kf.metadata->>'status', 'active')) NOT IN ('paused', 'archived')
        AND NOT COALESCE(
          jsonb_typeof(kf.metadata->'dismissed_creators') = 'array'
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(kf.metadata->'dismissed_creators') AS fd(handle)
            WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(fd.handle, ''), '@', ''))) = mp.username
          ),
          FALSE
        )
        AND NOT COALESCE(
          jsonb_typeof(ws.extraction_targets->'dismissed_creator_handles') = 'array'
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(ws.extraction_targets->'dismissed_creator_handles') AS wd(handle)
            WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(wd.handle, ''), '@', ''))) = mp.username
          ),
          FALSE
        )
    )
    INSERT INTO folder_competitor_items (
      folder_id, workspace_id, competitor_id, tracking_mode, custom_label, is_active, source, added_at
    )
    SELECT
      sm.folder_id,
      sm.workspace_id,
      sm.competitor_id,
      'metrics_only',
      'SERP Auto • ' || COALESCE(NULLIF(BTRIM(sm.folder_name), ''), 'Folder ' || sm.folder_id::text),
      TRUE,
      'serp_auto',
      NOW()
    FROM serp_matches sm
    ORDER BY sm.folder_id ASC, sm.competitor_id ASC
    ON CONFLICT (folder_id, competitor_id) DO NOTHING
    RETURNING id;
  `;
  return Array.isArray(linked) ? linked.length : 0;
}
