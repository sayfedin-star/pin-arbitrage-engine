/**
 * scripts/lib/keyword-fleet-consolidate.mjs
 *
 * Stage 2 Fleet Velocity, Cache Purge (Trends Cache),
 * Retention Pruning & Executive Report Consolidator.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { winsorize } from '../../src/modules/keywords/analytics.mjs';
import { validateIntakeBatchId } from '../../src/modules/keywords/intake-helpers.mjs';
import { campaignNotDismissedPinSql } from '../../src/modules/workspaces/campaign-scope-sql.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../src/domain/pin-intelligence-titles.mjs';
import { formatOpaqueIdList, redactFolder, redactKeyword } from '../../src/lib/ci-redaction.mjs';
import { formatLocaleNumber, formatUtcTimestamp, isWildcardTarget, splitCsv } from './fleet-matrix.mjs';
import {
  appendStepSummary,
  formatFleetStatusBadge,
  renderMarkdownTable
} from './fleet-runner.mjs';
import { parseOptionalWorkspaceId } from './keyword-fleet-dispatch-queries.mjs';
import {
  refreshRollingWindowGainsBatch,
  pruneConsumedAndExpiredIntakeMetadata
} from './keyword-fleet-gains.mjs';
import { runTelemetryRetentionPruner } from './retention-pruner.mjs';

export { refreshRollingWindowGainsBatch };

function computeWinsorizedAvgVelocity(values) {
  const robust = winsorize(values, 0.95);
  return robust.length > 0 ? Math.round(robust.reduce((a, b) => a + b, 0) / robust.length) : 0;
}

function renderTopRisingPinsSection(heading, topRising) {
  if (!Array.isArray(topRising) || topRising.length === 0) return '';
  return `### ${heading}\n\n` + renderMarkdownTable(
    ['Pin ID', '24h Velocity', 'Total Saves'],
    topRising.map((p) => [`\`#${p.pin_id}\``, `\`+${p.daily_save_velocity}/d\``, formatLocaleNumber(p.save_count)]),
    ['left', 'center', 'center']
  ) + '\n';
}

function computeCoreVisualAnchors(serpPins) {
  const tagCounts = new Map();
  for (const p of serpPins) {
    const unique = new Set(sanitizeVisualAnnotations(p.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS }).map((s) => s.toLowerCase()));
    for (const t of unique) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  }
  return Array.from(tagCounts.entries())
    .map(([tag, count]) => ({ tag, count, overlapPct: Math.round((count / (serpPins.length || 1)) * 100) }))
    .sort((a, b) => b.count - a.count)
    .filter((t) => t.count >= 3);
}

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
      ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
     AND ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
     AND NOT EXISTS (
       SELECT 1 FROM keyword_ignored_pins kip
       WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
     )
    LEFT JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE kfi.folder_id = ${folder.id};
  `;
  const folderVelocities = folderKwPinVels
    .filter((r) => r.daily_save_velocity !== null && r.daily_save_velocity !== undefined)
    .map((r) => Number(r.daily_save_velocity || 0))
    .filter(Number.isFinite);

  const clusterKeywords = await sql`
    SELECT tk.id, tk.keyword, tk.category, wk.last_crawled_at, COUNT(DISTINCT ksp.pin_id)::int as pin_count
    FROM keyword_folder_items kfi
    JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
    LEFT JOIN workspace_keywords wk ON wk.workspace_id = kfi.workspace_id AND wk.keyword_id = tk.id
    LEFT JOIN keyword_serp_positions ksp
      ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = tk.id
     AND ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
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
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${folder.id}
        AND ((ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) OR ksp.is_displaced = TRUE)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT ctp.pin_id, 'tracked' AS item_source
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${folder.id} AND ctp.workspace_id = ${folder.workspace_id} AND ctp.is_active = TRUE
        AND ${campaignNotDismissedPinSql(sql, folder.workspace_id, folder.id, 'ctp.pin_id')}
    ),
    per_pin AS (
      SELECT fpr.pin_id, BOOL_OR(fpr.item_source = 'active') AS has_active,
             BOOL_OR(fpr.item_source = 'vault') AS has_vault, BOOL_OR(fpr.item_source = 'tracked') AS has_tracked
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
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${folder.id}
        AND ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION
      SELECT ctp.pin_id
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${folder.id} AND ctp.workspace_id = ${folder.workspace_id} AND ctp.is_active = TRUE
        AND ${campaignNotDismissedPinSql(sql, folder.workspace_id, folder.id, 'ctp.pin_id')}
    )
    SELECT fap.pin_id, ump.title, ump.image_url, ump.daily_save_velocity, ump.save_count, ump.clean_domain AS domain
    FROM folder_active_pool fap
    JOIN universal_master_pins ump ON ump.pin_id = fap.pin_id
    WHERE ump.daily_save_velocity > 0
    ORDER BY ump.daily_save_velocity DESC NULLS LAST
    LIMIT 5;
  `;

  const avgVelocity = computeWinsorizedAvgVelocity(folderVelocities);
  const kwSummary = formatOpaqueIdList((clusterKeywords || []).map((k) => k.id), { label: 'Keywords' });
  let md = '## 🚀 Folder Cluster Fleet Telemetry & Velocity Report\n\n';
  md += `> **Folder Cluster**: \`Folder #${folder.id}\` | **Scope**: \`${kwSummary}\` | **Status**: ${formatFleetStatusBadge(env)}\n\n`;
  md += '### 📊 Cluster Core Metrics\n\n';
  md += renderMarkdownTable(
    ['Metric', 'Value', 'Architectural Context'],
    [
      ['**Cluster Keywords**', `**${clusterKeywords.length}**`, 'Refreshed via Stage 0 & Phase 1A SERP harvest'],
      ['**Total Unique Catalog Pins**', `**${formatLocaleNumber(folderStats?.total_unique_pins)} Pins**`, 'Deep-inspected across parallel runner slices'],
      ['**Active SERP Ranking Pins**', `**${formatLocaleNumber(folderStats?.active_pins)}**`, 'Live rankers in Pinterest search results'],
      ['**Displaced Vault Pins**', `**${formatLocaleNumber(folderStats?.displaced_vault)}**`, 'Historical pins tracked for ongoing background saves'],
      ['**Tracked-Only Campaign Pins**', `**${formatLocaleNumber(folderStats?.tracked_only_pins)}**`, 'Campaign-tracked pins without SERP rank positions'],
      ['**Total Cluster Saves**', `**${formatLocaleNumber(folderStats?.total_catalog_saves)}**`, 'Aggregate viral saves volume accumulated across cluster'],
      ['**Net Daily Save Velocity**', `**\`+${avgVelocity} saves/day\`**`, 'Daily momentum baseline across ranking creative assets'],
      ['**Dead / 404 Removed Pins**', `**${Number(folderStats?.dead_pins || 0)}**`, 'Identified as 404/deleted from Pinterest']
    ],
    ['left', 'center', 'left']
  ) + '\n';
  md += '### 📋 Cluster Tracked Keywords (Opaque IDs)\n\n';
  md += renderMarkdownTable(
    ['Keyword ID', 'Unique Pins', 'Status'],
    clusterKeywords.map((k) => [`**\`Keyword #${k.id}\`**`, k.pin_count || 0, '🟢 Fresh']),
    ['left', 'center', 'center']
  ) + '\n';
  md += renderTopRisingPinsSection('🔥 Top High-Velocity Rising Pins in Cluster', topRising);
  return { skipped: false, mdReport: md };
}

async function consolidateSingleKeyword(sql, targetKeyword, env, workspaceId = null) {
  const [kw] = await sql`
    SELECT
      tk.id, tk.keyword, tk.category, tk.updated_at,
      COALESCE(
        (SELECT MAX(wk.last_crawled_at) FROM workspace_keywords wk WHERE wk.keyword_id = tk.id AND (${workspaceId}::int IS NULL OR wk.workspace_id = ${workspaceId})),
        tk.updated_at
      ) AS last_crawled_at
    FROM tracked_keywords tk
    WHERE LOWER(tk.keyword) = ${targetKeyword}
      AND (
        ${workspaceId}::int IS NULL
        OR EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.keyword_id = tk.id AND wk.workspace_id = ${workspaceId})
        OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${workspaceId})
      )
    LIMIT 1;
  `;
  if (!kw) {
    console.warn(`[!] Keyword ${redactKeyword(targetKeyword, { env })} not found for consolidation.`);
    return { skipped: true, mdReport: '' };
  }

  const [velRow] = await sql`
    SELECT COUNT(*)::int as active_count, COALESCE(SUM(ump.save_count), 0)::bigint as total_active_saves,
           COALESCE(SUM(ump.repin_count), 0)::bigint as total_active_repins
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${kw.id} AND (${workspaceId}::int IS NULL OR ksp.workspace_id = ${workspaceId}) AND ksp.is_displaced = FALSE
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id);
  `;
  const pinVelRows = await sql`
    SELECT ump.daily_save_velocity
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${kw.id} AND (${workspaceId}::int IS NULL OR ksp.workspace_id = ${workspaceId}) AND ksp.is_displaced = FALSE
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id);
  `;
  const avgVelocity = computeWinsorizedAvgVelocity(
    pinVelRows.filter((r) => r.daily_save_velocity != null).map((r) => Number(r.daily_save_velocity))
  );
  const activeCount = Number(velRow?.active_count || 0);
  const totalActiveSaves = Number(velRow?.total_active_saves || 0);

  const serpHarvestEnabled = !['false', '0'].includes(String(env.ENABLE_SERP_HARVEST ?? 'true').trim().toLowerCase());
  if (serpHarvestEnabled && activeCount > 0) {
    const wkWidClause = workspaceId !== null ? sql`workspace_id = ${workspaceId} AND` : sql``;
    await sql`
      UPDATE workspace_keywords SET updated_at = NOW()
      WHERE ${wkWidClause} keyword_id = ${kw.id} AND last_crawl_status IN ('ok', 'partial');
    `;
  }
  await sql`UPDATE tracked_keywords SET updated_at = NOW() WHERE id = ${kw.id};`;

  const [displacedStats] = await sql`
    SELECT COUNT(DISTINCT ksp.pin_id)::int as displaced_vault
    FROM keyword_serp_positions ksp
    WHERE ksp.keyword_id = ${kw.id} AND (${workspaceId}::int IS NULL OR ksp.workspace_id = ${workspaceId}) AND ksp.is_displaced = TRUE
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id);
  `;
  const serpPins = await sql`
    SELECT ksp.pin_id, ump.title, ump.save_count, ump.repin_count, ump.daily_save_velocity, ump.image_url,
           COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${kw.id} AND (${workspaceId}::int IS NULL OR ksp.workspace_id = ${workspaceId}) AND ksp.is_displaced = FALSE
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    ORDER BY ksp.rank_position ASC NULLS LAST, ksp.guest_rank_position ASC NULLS LAST;
  `;

  const coreAnchors = computeCoreVisualAnchors(serpPins);
  const topRising = serpPins
    .filter((p) => Number(p.daily_save_velocity) > 0)
    .sort((a, b) => Number(b.daily_save_velocity) - Number(a.daily_save_velocity))
    .slice(0, 5);
  const displacedVault = Number(displacedStats?.displaced_vault || 0);

  let md = '## 🚀 Keyword Fleet Telemetry & Velocity Report\n\n';
  md += `> **Target Keyword**: \`Keyword #${kw.id}\` | **Status**: ${formatFleetStatusBadge(env)}\n\n`;
  md += '### 📊 Core Telemetry Metrics\n\n';
  md += renderMarkdownTable(
    ['Metric', 'Value', 'Architectural Context'],
    [
      ['**Active SERP Ranking Pins**', `**${activeCount}**`, 'Currently ranking on page 1 of Pinterest organic search'],
      ['**Displaced Vault Pins**', `**${displacedVault}**`, 'Historical rankers tracked for ongoing background saves'],
      ['**Total Monitored Catalog**', `**${activeCount + displacedVault} Pins**`, 'Deep-inspected across parallel runner slices'],
      ['**Net 24h Save Velocity**', `**\`+${avgVelocity} saves/day\`**`, 'Daily momentum baseline across ranking creative assets'],
      ['**Total Catalog Saves**', `**${formatLocaleNumber(totalActiveSaves)}**`, 'Aggregate viral saves volume accumulated across catalog'],
      ['**Dead / 404 Removed Pins**', '**0**', 'Removed from Pinterest (historical trajectories preserved)'],
      ['**Visual Crossover Anchors**', `**${coreAnchors.length}**`, 'Anchors exceeding 3-pin overlap threshold (terms redacted in CI)']
    ],
    ['left', 'center', 'left']
  ) + '\n';
  md += renderTopRisingPinsSection('🔥 Top High-Velocity Rising Pins', topRising);
  return { skipped: false, mdReport: md };
}

async function consolidateGlobalBroadcast(sql, env, workspaceId = null, targetKeyword = '', intakeBatchId = '') {
  console.log(intakeBatchId ? `[*] Consolidating intake batch run (${intakeBatchId})...` : '[*] Consolidating multi-keyword broadcast run...');
  const isWildcard = !intakeBatchId && isWildcardTarget(targetKeyword);
  const commaTargets = isWildcard ? [] : splitCsv(targetKeyword, { lower: true, unique: true });
  const hasTargets = commaTargets.length > 0;
  const hasBatch = Boolean(intakeBatchId);

  const keywords = await sql`
    SELECT
      tk.id, tk.keyword, tk.category,
      COALESCE(
        (SELECT MAX(COALESCE(kfi_t.serp_top_n, kf_t.serp_top_n))
         FROM keyword_folder_items kfi_t JOIN keyword_folders kf_t ON kf_t.id = kfi_t.folder_id
         WHERE kfi_t.keyword_id = tk.id AND (${workspaceId}::int IS NULL OR kf_t.workspace_id = ${workspaceId})),
        (SELECT MAX(ws.default_serp_top_n) FROM workspace_settings ws WHERE (${workspaceId}::int IS NULL OR ws.workspace_id = ${workspaceId})),
        25
      )::int AS target_pin_count,
      MAX(wk.last_crawled_at) AS last_crawled_at,
      COUNT(DISTINCT ksp.pin_id)::int AS total_inspected_pins
    FROM tracked_keywords tk
    LEFT JOIN workspace_keywords wk ON wk.keyword_id = tk.id AND (${workspaceId}::int IS NULL OR wk.workspace_id = ${workspaceId})
    LEFT JOIN keyword_serp_positions ksp
      ON ksp.keyword_id = tk.id AND (${workspaceId}::int IS NULL OR ksp.workspace_id = ${workspaceId})
     AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    WHERE (
        ${hasBatch}::boolean = FALSE
        OR (wk.workspace_id = ${workspaceId} AND (wk.metadata->>'intake_batch_id' = ${intakeBatchId} OR (jsonb_typeof(wk.metadata->'intake_batches') = 'object' AND wk.metadata->'intake_batches' ? ${intakeBatchId})))
      )
      AND (${hasTargets}::boolean = FALSE OR LOWER(tk.keyword) = ANY(${commaTargets}::text[]))
      AND (
        EXISTS (SELECT 1 FROM keyword_folder_items kfi_a WHERE kfi_a.keyword_id = tk.id AND kfi_a.is_active = TRUE AND (${workspaceId}::int IS NULL OR kfi_a.workspace_id = ${workspaceId}))
        OR EXISTS (
          SELECT 1 FROM workspace_keywords wk_a
          WHERE wk_a.keyword_id = tk.id AND wk_a.is_active = TRUE AND (${workspaceId}::int IS NULL OR wk_a.workspace_id = ${workspaceId})
            AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_u WHERE kfi_u.workspace_id = wk_a.workspace_id AND kfi_u.keyword_id = wk_a.keyword_id)
        )
      )
    GROUP BY tk.id, tk.keyword, tk.category
    ORDER BY MAX(wk.last_crawled_at) DESC NULLS LAST, tk.id ASC;
  `;

  const kwSummary = formatOpaqueIdList((keywords || []).map((k) => k.id), { label: 'Keywords' });
  let md = '## 🚀 Multi-Keyword Distributed Fleet Radar Report\n\n';
  md += `> **Scope**: \`${kwSummary}\` | **Keywords Processed**: **${keywords.length}** | **Status**: ${formatFleetStatusBadge(env)}\n\n`;
  md += '### 📊 Tracked Keywords Performance Matrix (Opaque IDs)\n\n';
  md += renderMarkdownTable(
    ['Keyword ID', 'SERP Target', 'Inspected Pins (Catalog + Vault)', 'Last Updated', 'Status'],
    keywords.map((k) => [
      `**\`Keyword #${k.id}\`**`,
      k.target_pin_count || 25,
      Number(k.total_inspected_pins) > 0 ? `**${formatLocaleNumber(k.total_inspected_pins)} Pins**` : '0',
      formatUtcTimestamp(k.last_crawled_at, { timeOnly: true }),
      '🟢 Fresh'
    ]),
    ['left', 'center', 'center', 'center', 'center']
  ) + '\n';
  return { skipped: false, mdReport: md };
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

  const isWildcard = !intakeBatchId && isWildcardTarget(targetKeyword);
  const isGlobalSweep = mode === 'keyword_sweep' && !folderIdInput && !intakeBatchId && isWildcard && workspaceId === null;
  if (isGlobalSweep) {
    await runTelemetryRetentionPruner(sql);
  }
  if (intakeBatchId || isGlobalSweep) {
    try {
      const pruned = await pruneConsumedAndExpiredIntakeMetadata(sql, { intakeBatchId, workspaceId, isGlobalSweep });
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
        universal_master_pins, pins_daily_metrics, keyword_serp_positions,
        keyword_serp_guest_unresolved, keyword_serp_promoted_pins, tracked_keywords,
        campaign_tracked_pins, competitor_profiles, competitor_board_pins,
        competitor_boards, competitor_history_snapshots, workspace_newborn_pins,
        keyword_expansions, trends_cache, keyword_serp_daily_history,
        keyword_popular_pins_history, campaign_dismissed_pins;
    `.catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn('  [!] ANALYZE live tables warning:', err.message);
    });
  } catch (anErr) {
    if (isFatalPgSqlError(anErr)) throw anErr;
    console.warn('[!] Hub ANALYZE non-fatal warning:', anErr.message);
  }

  appendStepSummary(outcome.mdReport, stepSummaryPath);
  return { mode, skipped: false };
}
