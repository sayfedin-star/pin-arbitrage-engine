/**
 * scripts/lib/keyword-fleet-consolidate.mjs
 *
 * Stage 2 Fleet Velocity, Cache Purge (Visual Lens + Trends Cache),
 * Retention Pruning & Executive Report Consolidator.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { winsorize } from '../../src/modules/keywords/service.mjs';
import { sanitizeVisualAnnotations } from '../../src/domain/pin-intelligence.mjs';
import { purgeExpiredVisualCache } from '../../src/modules/keywords/visual-lens-cache.mjs';
import { purgeExpiredTrendsCache } from '../../src/modules/keywords/trends-cache.mjs';
import { appendStepSummary } from './fleet-runner.mjs';
import { redactFolder, redactKeyword } from './ci-redaction.mjs';
import { parseOptionalWorkspaceId } from './keyword-fleet-dispatch-queries.mjs';
import { refreshRollingWindowGainsBatch } from './keyword-fleet-gains.mjs';
import {
  formatFleetStatusBadge,
  buildFolderConsolidateReport,
  buildSingleKeywordConsolidateReport,
  buildGlobalBroadcastConsolidateReport
} from './keyword-fleet-reports.mjs';

export { refreshRollingWindowGainsBatch };

async function consolidateFolderCluster(sql, folderIdInput, env, workspaceId = null) {
  console.log(`[*] Consolidating Folder Cluster ID: ${folderIdInput}...`);
  const [folder] = await sql`
    SELECT id, name, description, COALESCE(workspace_id, 1)::int AS workspace_id
    FROM keyword_folders WHERE id = ${folderIdInput} LIMIT 1;
  `;

  if (!folder) {
    console.warn(`[!] Folder ID ${folderIdInput} not found in database.`);
    return { skipped: true, mdReport: '' };
  }
  if (workspaceId !== null && Number(folder.workspace_id) !== workspaceId) {
    console.warn(`[!] Folder ID ${folderIdInput} belongs to workspace ${folder.workspace_id}; skipping for workspace ${workspaceId}.`);
    return { skipped: true, mdReport: '' };
  }

  console.log(`  [+] Folder Confirmed: ${redactFolder(folder.name, { id: folder.id, env })}`);

  const folderKwPinVels = await sql`
    SELECT kfi.keyword_id, ump.daily_save_velocity
    FROM keyword_folder_items kfi
    LEFT JOIN keyword_serp_positions ksp
      ON ksp.keyword_id = kfi.keyword_id
     AND ksp.is_displaced = FALSE
     AND ksp.rank_position IS NOT NULL
     AND ksp.rank_position >= 1
     AND NOT EXISTS (
       SELECT 1 FROM keyword_ignored_pins kip
       WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
     )
    LEFT JOIN universal_master_pins ump
      ON ump.pin_id = ksp.pin_id
    WHERE kfi.folder_id = ${folder.id};
  `;

  const folderVelsByKw = new Map();
  const folderVelocities = [];
  for (const r of folderKwPinVels) {
    const kid = Number(r.keyword_id);
    if (!folderVelsByKw.has(kid)) folderVelsByKw.set(kid, []);
    if (r.daily_save_velocity !== null && r.daily_save_velocity !== undefined) {
      const vel = Number(r.daily_save_velocity || 0);
      if (Number.isFinite(vel)) {
        folderVelsByKw.get(kid).push(vel);
        folderVelocities.push(vel);
      }
    }
  }

  const folderVelUpdates = [];
  for (const [kid, vels] of folderVelsByKw.entries()) {
    const wVels = winsorize(vels, 0.95);
    const kwAvgVel = wVels.length > 0 ? Math.round(wVels.reduce((a, b) => a + b, 0) / wVels.length) : 0;
    folderVelUpdates.push({ id: kid, avg_daily_velocity: kwAvgVel });
  }
  folderVelUpdates.sort((a, b) => a.id - b.id);
  if (folderVelUpdates.length > 0) {
    await sql`
      UPDATE tracked_keywords tk
      SET avg_daily_velocity = u.avg_daily_velocity,
          updated_at = NOW()
      FROM (
        SELECT id, avg_daily_velocity
        FROM jsonb_to_recordset(${jsonbParam(sql, folderVelUpdates)}) AS x(id int, avg_daily_velocity numeric)
        ORDER BY id ASC
      ) AS u
      WHERE tk.id = u.id;
    `;
  }

  const clusterKeywords = await sql`
    SELECT
      tk.id, tk.keyword, tk.category, tk.avg_daily_velocity, tk.last_crawled_at,
      COUNT(DISTINCT ksp.pin_id)::int as pin_count
    FROM keyword_folder_items kfi
    JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
    LEFT JOIN keyword_serp_positions ksp
      ON ksp.keyword_id = tk.id
     AND ksp.is_displaced = FALSE
     AND ksp.rank_position IS NOT NULL
     AND ksp.rank_position >= 1
     AND NOT EXISTS (
       SELECT 1 FROM keyword_ignored_pins kip
       WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
     )
    WHERE kfi.folder_id = ${folder.id}
    GROUP BY tk.id, tk.keyword, tk.category, tk.avg_daily_velocity, tk.last_crawled_at
    ORDER BY tk.avg_daily_velocity DESC NULLS LAST;
  `;

  const [folderStats] = await sql`
    WITH folder_pin_rows AS (
      SELECT
        ksp.pin_id,
        CASE
          WHEN ksp.is_displaced = FALSE AND ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1 THEN 'active'
          WHEN ksp.is_displaced = TRUE THEN 'vault'
          ELSE 'other'
        END AS item_source
      FROM keyword_folder_items kfi
      JOIN keyword_serp_positions ksp ON ksp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${folder.id}
        AND ((ksp.is_displaced = FALSE AND ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1) OR ksp.is_displaced = TRUE)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT ctp.pin_id, 'tracked' AS item_source
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${folder.id}
        AND ctp.is_active = TRUE
    ),
    per_pin AS (
      SELECT
        fpr.pin_id,
        BOOL_OR(fpr.item_source = 'active') AS has_active,
        BOOL_OR(fpr.item_source = 'vault') AS has_vault,
        BOOL_OR(fpr.item_source = 'tracked') AS has_tracked
      FROM folder_pin_rows fpr
      GROUP BY fpr.pin_id
    )
    SELECT
      COUNT(*)::int AS total_unique_pins,
      COUNT(*) FILTER (WHERE pp.has_active)::int AS active_pins,
      COUNT(*) FILTER (WHERE NOT pp.has_active AND pp.has_vault)::int AS displaced_vault,
      COUNT(*) FILTER (WHERE NOT pp.has_active AND NOT pp.has_vault AND pp.has_tracked)::int AS tracked_only_pins,
      0::int AS dead_pins,
      COALESCE(SUM(COALESCE(ump.save_count, 0)) FILTER (WHERE pp.has_active OR pp.has_tracked), 0)::bigint AS total_catalog_saves
    FROM per_pin pp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = pp.pin_id;
  `;

  await sql`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${folder.id};`;

  const topRising = await sql`
    WITH folder_active_pool AS (
      SELECT ksp.pin_id
      FROM keyword_folder_items kfi
      JOIN keyword_serp_positions ksp ON ksp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${folder.id}
        AND ksp.is_displaced = FALSE
        AND ksp.rank_position IS NOT NULL
        AND ksp.rank_position >= 1
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION
      SELECT ctp.pin_id
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${folder.id}
        AND ctp.is_active = TRUE
    )
    SELECT fap.pin_id, ump.title, ump.image_url, ump.daily_save_velocity, ump.save_count, ump.clean_domain AS domain
    FROM folder_active_pool fap
    JOIN universal_master_pins ump ON ump.pin_id = fap.pin_id
    WHERE ump.daily_save_velocity > 0
    ORDER BY ump.daily_save_velocity DESC NULLS LAST
    LIMIT 5;
  `;

  const robustFolderVels = winsorize(folderVelocities, 0.95);
  const avgVelocity = robustFolderVels.length > 0
    ? Math.round(robustFolderVels.reduce((a, b) => a + b, 0) / robustFolderVels.length)
    : 0;

  return {
    skipped: false,
    mdReport: buildFolderConsolidateReport({
      folder,
      fleetStatus: formatFleetStatusBadge(env),
      clusterKeywords,
      totalUniquePins: Number(folderStats?.total_unique_pins || 0),
      activePins: Number(folderStats?.active_pins || 0),
      displacedVault: Number(folderStats?.displaced_vault || 0),
      trackedOnlyPins: Number(folderStats?.tracked_only_pins || 0),
      totalCatalogSaves: Number(folderStats?.total_catalog_saves || 0),
      avgVelocity,
      deadPins: Number(folderStats?.dead_pins || 0),
      topRising
    })
  };
}

async function consolidateSingleKeyword(sql, targetKeyword, env, workspaceId = null) {
  const [kw] = await sql`
    SELECT tk.id, tk.keyword, tk.category, tk.target_pin_count, tk.crawl_pages_limit, tk.inspection_mode, tk.avg_daily_velocity, tk.is_active, tk.last_crawled_at, tk.updated_at
    FROM tracked_keywords tk
    WHERE LOWER(tk.keyword) = ${targetKeyword}
      AND (
        ${workspaceId}::int IS NULL
        OR (${workspaceId}::int = 1 AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = tk.id))
        OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND COALESCE(kf.workspace_id, 1) = ${workspaceId})
      )
    LIMIT 1;
  `;
  if (!kw) {
    console.warn(`[!] Keyword ${redactKeyword(targetKeyword, { env })} not found for consolidation.`);
    return { skipped: true, mdReport: '' };
  }

  const [velRow] = await sql`
    SELECT
      COUNT(*)::int as active_count,
      COALESCE(SUM(ump.save_count), 0)::bigint as total_active_saves,
      COALESCE(SUM(ump.repin_count), 0)::bigint as total_active_repins
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${kw.id} AND ksp.is_displaced = FALSE
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id AND (${workspaceId}::int IS NULL OR kip.workspace_id = ${workspaceId}));
  `;
  const pinVelRows = await sql`
    SELECT ump.daily_save_velocity
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${kw.id} AND ksp.is_displaced = FALSE
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id AND (${workspaceId}::int IS NULL OR kip.workspace_id = ${workspaceId}));
  `;
  const winsorizedVels = winsorize(
    pinVelRows.filter((r) => r.daily_save_velocity != null).map((r) => Number(r.daily_save_velocity)),
    0.95
  );
  const avgVelocity = winsorizedVels.length > 0
    ? Math.round(winsorizedVels.reduce((a, b) => a + b, 0) / winsorizedVels.length)
    : 0;
  const activeCount = Number(velRow?.active_count || 0);
  const totalActiveSaves = Number(velRow?.total_active_saves || 0);

  await sql`
    UPDATE tracked_keywords
    SET avg_daily_velocity = ${avgVelocity}, last_crawled_at = NOW(), updated_at = NOW()
    WHERE id = ${kw.id};
  `;

  const [displacedStats] = await sql`
    SELECT COUNT(DISTINCT ksp.pin_id)::int as displaced_vault
    FROM keyword_serp_positions ksp
    WHERE ksp.keyword_id = ${kw.id} AND ksp.is_displaced = TRUE
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id AND (${workspaceId}::int IS NULL OR kip.workspace_id = ${workspaceId}));
  `.catch(() => [{ displaced_vault: 0 }]);

  const serpPins = await sql`
    SELECT ksp.pin_id, ump.title, ump.save_count, ump.repin_count, ump.daily_save_velocity, ump.image_url, COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${kw.id} AND ksp.is_displaced = FALSE
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id AND (${workspaceId}::int IS NULL OR kip.workspace_id = ${workspaceId}))
    ORDER BY ksp.rank_position ASC NULLS LAST;
  `;

  const tagCounts = new Map();
  for (const p of serpPins) {
    const unique = new Set(sanitizeVisualAnnotations(p.visual_annotations, { maxItems: 15 }).map((s) => s.toLowerCase()));
    for (const t of unique) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  }
  const coreAnchors = Array.from(tagCounts.entries())
    .map(([tag, count]) => ({ tag, count, overlapPct: Math.round((count / (serpPins.length || 1)) * 100) }))
    .sort((a, b) => b.count - a.count)
    .filter((t) => t.count >= 3);

  const topRising = serpPins
    .filter((p) => Number(p.daily_save_velocity) > 0)
    .sort((a, b) => Number(b.daily_save_velocity) - Number(a.daily_save_velocity))
    .slice(0, 5);
  const displacedVault = Number(displacedStats?.displaced_vault || 0);

  return {
    skipped: false,
    mdReport: buildSingleKeywordConsolidateReport({
      kw,
      fleetStatus: formatFleetStatusBadge(env),
      activeCount,
      displacedVault,
      totalCatalog: activeCount + displacedVault,
      avgVelocity,
      totalCatalogSaves: totalActiveSaves,
      deadPins: 0,
      coreAnchors,
      topRising
    })
  };
}

async function consolidateGlobalBroadcast(sql, env, workspaceId = null, targetKeyword = '') {
  console.log('[*] Consolidating multi-keyword broadcast run...');
  const isWildcard = !targetKeyword || ['all', 'cron', '*'].includes(targetKeyword);
  const commaTargets = isWildcard ? [] : Array.from(new Set(targetKeyword.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)));
  const hasTargets = commaTargets.length > 0;

  const allActivePinVels = await sql`
    SELECT tk.id AS keyword_id, ump.daily_save_velocity
    FROM tracked_keywords tk
    LEFT JOIN keyword_serp_positions ksp
      ON ksp.keyword_id = tk.id
     AND ksp.is_displaced = FALSE
     AND ksp.rank_position IS NOT NULL
     AND ksp.rank_position >= 1
     AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id AND (${workspaceId}::int IS NULL OR kip.workspace_id = ${workspaceId}))
    LEFT JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE tk.is_active = TRUE
      AND (${hasTargets}::boolean = FALSE OR LOWER(tk.keyword) = ANY(${commaTargets}::text[]))
      AND (
        ${workspaceId}::int IS NULL
        OR (${workspaceId}::int = 1 AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = tk.id))
        OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND COALESCE(kf.workspace_id, 1) = ${workspaceId})
      );
  `;
  const velsByKw = new Map();
  for (const r of allActivePinVels) {
    const kid = Number(r.keyword_id);
    if (!velsByKw.has(kid)) velsByKw.set(kid, []);
    if (r.daily_save_velocity !== null && r.daily_save_velocity !== undefined) {
      const vel = Number(r.daily_save_velocity || 0);
      if (Number.isFinite(vel)) velsByKw.get(kid).push(vel);
    }
  }
  const kwVelUpdates = [];
  for (const [kid, vels] of velsByKw.entries()) {
    const wVels = winsorize(vels, 0.95);
    const kwAvgVel = wVels.length > 0 ? Math.round(wVels.reduce((a, b) => a + b, 0) / wVels.length) : 0;
    kwVelUpdates.push({ id: kid, avg_daily_velocity: kwAvgVel });
  }
  kwVelUpdates.sort((a, b) => a.id - b.id);
  if (kwVelUpdates.length > 0) {
    await sql`
      UPDATE tracked_keywords tk
      SET avg_daily_velocity = u.avg_daily_velocity, updated_at = NOW()
      FROM (
        SELECT id, avg_daily_velocity
        FROM jsonb_to_recordset(${jsonbParam(sql, kwVelUpdates)}) AS x(id int, avg_daily_velocity numeric)
        ORDER BY id ASC
      ) AS u
      WHERE tk.id = u.id;
    `;
  }

  const keywords = await sql`
    SELECT
      tk.id, tk.keyword, tk.category, tk.target_pin_count, tk.avg_daily_velocity, tk.last_crawled_at,
      COUNT(DISTINCT ksp.pin_id)::int as total_inspected_pins
    FROM tracked_keywords tk
    LEFT JOIN keyword_serp_positions ksp
      ON ksp.keyword_id = tk.id
     AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id AND (${workspaceId}::int IS NULL OR kip.workspace_id = ${workspaceId}))
    WHERE tk.is_active = TRUE
      AND (${hasTargets}::boolean = FALSE OR LOWER(tk.keyword) = ANY(${commaTargets}::text[]))
      AND (
        ${workspaceId}::int IS NULL
        OR (${workspaceId}::int = 1 AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = tk.id))
        OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND COALESCE(kf.workspace_id, 1) = ${workspaceId})
      )
    GROUP BY tk.id, tk.keyword, tk.category, tk.target_pin_count, tk.avg_daily_velocity, tk.last_crawled_at
    ORDER BY tk.last_crawled_at DESC NULLS LAST;
  `;
  return {
    skipped: false,
    mdReport: buildGlobalBroadcastConsolidateReport({ keywords, fleetStatus: formatFleetStatusBadge(env) })
  };
}

/**
 * Stage 2: Fleet Velocity & Report Consolidation Engine
 */
export async function runKeywordFleetConsolidate({ sql, env = process.env }) {
  const mode = String(env.MODE || 'keyword_sweep').toLowerCase().trim();
  const targetKeyword = String(env.TARGET_KEYWORD || '').trim().toLowerCase();
  const folderIdInput = env.FOLDER_ID ? parseInt(env.FOLDER_ID, 10) : null;
  const workspaceId = parseOptionalWorkspaceId(env.WORKSPACE_ID);
  const stepSummaryPath = env.GITHUB_STEP_SUMMARY || null;

  let outcome;
  if ((mode === 'folder_pin_partition' || folderIdInput) && folderIdInput) {
    outcome = await consolidateFolderCluster(sql, folderIdInput, env, workspaceId);
  } else if (mode === 'pin_partition' && targetKeyword) {
    outcome = await consolidateSingleKeyword(sql, targetKeyword, env, workspaceId);
  } else {
    outcome = await consolidateGlobalBroadcast(sql, env, workspaceId, targetKeyword);
  }

  if (outcome.skipped) return { mode, skipped: true };

  console.log('[*] Consolidating authentic rolling window gains (5d/7d/10d/15d)...');
  const updatedGainsCount = await refreshRollingWindowGainsBatch(sql);
  console.log(`  ✓ Rolling Window Gains Consolidated: ${updatedGainsCount} pins updated.`);

  try {
    const purgedVisual = await purgeExpiredVisualCache(sql, 1000);
    if (purgedVisual > 0) console.log(`  ✓ Purged ${purgedVisual} expired visual search cache entries.`);
  } catch (visErr) {
    console.warn('[!] Visual cache purge warning:', visErr.message);
  }

  try {
    const purgedTrends = await purgeExpiredTrendsCache(sql);
    if (purgedTrends > 0) console.log(`  ✓ Purged ${purgedTrends} expired trends cache entries.`);
  } catch (trErr) {
    console.warn('[!] Trends cache purge warning:', trErr.message);
  }

  try {
    const prunedSnapshots = await sql`
      DELETE FROM competitor_history_snapshots
      WHERE recorded_date < (CURRENT_DATE - INTERVAL '90 days')::date
      RETURNING id;
    `;
    if (Array.isArray(prunedSnapshots) && prunedSnapshots.length > 0) {
      console.log(`  ✓ Pruned ${prunedSnapshots.length} competitor_history_snapshots older than 90 days.`);
    }
  } catch (retErr) {
    console.warn('[!] competitor_history_snapshots retention warning:', retErr.message);
  }

  try {
    await sql`
      ANALYZE
        universal_master_pins,
        pins_daily_metrics,
        keyword_serp_positions,
        tracked_keywords,
        campaign_tracked_pins,
        competitor_profiles,
        competitor_board_pins,
        competitor_boards,
        competitor_history_snapshots,
        workspace_newborn_pins,
        keyword_expansions,
        trends_cache,
        pin_visual_search_cache;
    `.catch((err) => console.warn('  [!] ANALYZE live tables warning:', err.message));
  } catch (anErr) {
    console.warn('[!] Hub ANALYZE non-fatal warning:', anErr.message);
  }

  appendStepSummary(outcome.mdReport, stepSummaryPath);
  return { mode, skipped: false };
}
