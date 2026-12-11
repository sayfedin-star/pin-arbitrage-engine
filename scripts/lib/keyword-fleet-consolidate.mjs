/**
 * scripts/lib/keyword-fleet-consolidate.mjs
 *
 * Stage 2 Fleet Velocity, Cache Purge (Visual Lens + Trends Cache),
 * Retention Pruning & Executive Report Consolidator.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { winsorize } from '../../src/modules/keywords/service.mjs';
import { validateIntakeBatchId } from '../../src/modules/keywords/intake-helpers.mjs';
import { appendStepSummary } from './fleet-runner.mjs';
import { redactFolder } from '../../src/lib/ci-redaction.mjs';
import { parseOptionalWorkspaceId } from './keyword-fleet-dispatch-queries.mjs';
import { refreshRollingWindowGainsBatch } from './keyword-fleet-gains.mjs';
import { runTelemetryRetentionPruner } from './retention-pruner.mjs';
import {
  formatFleetStatusBadge,
  buildFolderConsolidateReport
} from './keyword-fleet-reports.mjs';
import {
  consolidateSingleKeyword,
  consolidateGlobalBroadcast,
  pruneConsumedAndExpiredIntakeMetadata
} from './keyword-fleet-consolidate-helpers.mjs';

export { refreshRollingWindowGainsBatch };

async function consolidateFolderCluster(sql, folderIdInput, env, workspaceId = null) {
  console.log(`[*] Consolidating Folder Cluster ID: ${folderIdInput}...`);
  const [folder] = await sql`
    SELECT id, name, description, workspace_id::int AS workspace_id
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
      ON ksp.workspace_id = kfi.workspace_id
     AND ksp.keyword_id = kfi.keyword_id
     AND ksp.is_displaced = FALSE
     AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
     AND NOT EXISTS (
       SELECT 1 FROM keyword_ignored_pins kip
       WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
     )
    LEFT JOIN universal_master_pins ump
      ON ump.pin_id = ksp.pin_id
    WHERE kfi.folder_id = ${folder.id};
  `;

  const folderVelocities = [];
  for (const r of folderKwPinVels) {
    if (r.daily_save_velocity !== null && r.daily_save_velocity !== undefined) {
      const vel = Number(r.daily_save_velocity || 0);
      if (Number.isFinite(vel)) {
        folderVelocities.push(vel);
      }
    }
  }

  const clusterKeywords = await sql`
    SELECT
      tk.id, tk.keyword, tk.category, wk.last_crawled_at,
      COUNT(DISTINCT ksp.pin_id)::int as pin_count
    FROM keyword_folder_items kfi
    JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
    LEFT JOIN workspace_keywords wk
      ON wk.workspace_id = kfi.workspace_id AND wk.keyword_id = tk.id
    LEFT JOIN keyword_serp_positions ksp
      ON ksp.workspace_id = kfi.workspace_id
     AND ksp.keyword_id = tk.id
     AND ksp.is_displaced = FALSE
     AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
     AND NOT EXISTS (
       SELECT 1 FROM keyword_ignored_pins kip
       WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
     )
    WHERE kfi.folder_id = ${folder.id}
    GROUP BY tk.id, tk.keyword, tk.category, wk.last_crawled_at
    ORDER BY pin_count DESC, tk.keyword ASC;
  `;

  const [folderStats] = await sql`
    WITH folder_pin_rows AS (
      SELECT
        ksp.pin_id,
        CASE
          WHEN ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1) THEN 'active'
          WHEN ksp.is_displaced = TRUE THEN 'vault'
          ELSE 'other'
        END AS item_source
      FROM keyword_folder_items kfi
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = kfi.workspace_id
       AND ksp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${folder.id}
        AND ((ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) OR ksp.is_displaced = TRUE)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT ctp.pin_id, 'tracked' AS item_source
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${folder.id}
        AND ctp.workspace_id = ${folder.workspace_id}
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
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = kfi.workspace_id
       AND ksp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${folder.id}
        AND ksp.is_displaced = FALSE
        AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION
      SELECT ctp.pin_id
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${folder.id}
        AND ctp.workspace_id = ${folder.workspace_id}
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

/**
 * Stage 2: Fleet Velocity & Report Consolidation Engine
 */
export async function runKeywordFleetConsolidate({ sql, env = process.env }) {
  const mode = String(env.MODE || 'keyword_sweep').toLowerCase().trim();
  const targetKeyword = String(env.TARGET_KEYWORD || '').trim().toLowerCase();
  const folderIdInput = env.FOLDER_ID ? parseInt(env.FOLDER_ID, 10) : null;
  const parsedWid = parseOptionalWorkspaceId(env.WORKSPACE_ID);
  const batchCheck = validateIntakeBatchId(env.INTAKE_BATCH_ID || '', parsedWid);
  const intakeBatchId = batchCheck.ok ? batchCheck.batchId : '';
  const workspaceId = parsedWid ?? (batchCheck.ok ? batchCheck.batchWorkspaceId : null);
  const stepSummaryPath = env.GITHUB_STEP_SUMMARY || null;

  let outcome;
  if ((mode === 'folder_pin_partition' || folderIdInput) && folderIdInput) {
    outcome = await consolidateFolderCluster(sql, folderIdInput, env, workspaceId);
  } else if (mode === 'pin_partition' && targetKeyword) {
    outcome = await consolidateSingleKeyword(sql, targetKeyword, env, workspaceId);
  } else {
    outcome = await consolidateGlobalBroadcast(sql, env, workspaceId, targetKeyword, intakeBatchId);
  }

  if (outcome.skipped) return { mode, skipped: true };

  console.log('[*] Consolidating authentic rolling window gains (5d/7d/10d/15d)...');
  const updatedGainsCount = await refreshRollingWindowGainsBatch(sql);
  console.log(`  ✓ Rolling Window Gains Consolidated: ${updatedGainsCount} pins updated.`);

  const isWildcard = !intakeBatchId && (!targetKeyword || ['all', 'cron', '*'].includes(targetKeyword));
  const isGlobalSweep = mode === 'keyword_sweep' && !folderIdInput && !intakeBatchId && isWildcard && workspaceId === null;
  if (isGlobalSweep) {
    await runTelemetryRetentionPruner(sql);
  }
  if (intakeBatchId || isGlobalSweep) {
    try {
      const pruned = await pruneConsumedAndExpiredIntakeMetadata(sql, {
        intakeBatchId,
        workspaceId,
        isGlobalSweep
      });
      if (pruned.wk_pruned > 0 || pruned.tk_pruned > 0) {
        console.log(`  ✓ Pruned intake metadata: workspace_keywords=${pruned.wk_pruned}, tracked_keywords=${pruned.tk_pruned}`);
      }
    } catch (pruneErr) {
      if (isFatalPgSqlError(pruneErr)) throw pruneErr;
      console.warn('[!] Intake metadata prune non-fatal warning:', pruneErr?.message || String(pruneErr));
    }
  }

  try {
    await sql`
      ANALYZE
        universal_master_pins,
        pins_daily_metrics,
        keyword_serp_positions,
        keyword_serp_guest_unresolved,
        keyword_serp_promoted_pins,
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
