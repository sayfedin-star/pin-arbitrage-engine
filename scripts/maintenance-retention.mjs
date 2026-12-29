#!/usr/bin/env node

/**
 * scripts/maintenance-retention.mjs
 *
 * Stage 6 Standalone Overnight Maintenance & Retention CLI Runner:
 * - Executes `runTelemetryRetentionPruner` (global all-workspace 3-class sweep including Class A
 *   30-day SERP ephemerals & bounded `SKIP LOCKED` orphan-creator sweep, or optional single-workspace
 *   opt-in scoped sweep via `--workspace-id` / `WORKSPACE_ID`, 120s default budget)
 * - Runs `ANALYZE` across all 34 hot PG16 catalog, SERP, creator, dismissal, newborn, domain, graph, & cache tables
 * - Emits structured GitHub outputs (`workspace_scope`, `total_deleted`, `total_nullified`,
 *   `orphaned_creators`, `budget_exhausted`, `analyzed_tables`, `rollup_refreshed`) and Markdown Step Summary.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isFatalPgSqlError } from '../src/db/retry.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { clampInt, parseBoolFlag } from './lib/fleet-matrix.mjs';
import {
  runFleetLifecycle,
  parseCliFlags,
  parseOptionalWorkspaceId,
  writeGitHubOutput,
  appendStepSummary,
  renderMarkdownTable
} from './lib/fleet-runner.mjs';
import { runTelemetryRetentionPruner } from '../src/modules/system/retention-pruner.mjs';
import {
  RETENTION_LOCK_CLASS_ID,
  acquireRetentionLock
} from '../src/modules/system/retention-locks.mjs';
import { runDomainRollupRefresh } from './lib/domain-enrich-runners.mjs';
import {
  writeOvernightStageHeartbeat,
  clearOvernightStageHeartbeat
} from '../src/modules/overnight/overnight-state-store.mjs';

export const DEFAULT_MAINTENANCE_BUDGET_MS = 120_000;

export const HOT_ANALYZE_TABLE_GROUPS = Object.freeze([
  Object.freeze([
    'universal_master_pins', 'pins_daily_metrics', 'keyword_serp_positions',
    'keyword_serp_guest_unresolved', 'keyword_serp_promoted_pins', 'keyword_serp_daily_history',
    'keyword_popular_pins_history', 'tracked_keywords', 'workspace_keywords',
    'keyword_folders', 'keyword_folder_items', 'campaign_tracked_pins',
    'campaign_dismissed_pins', 'keyword_expansions', 'folder_summary_stats'
  ]),
  Object.freeze([
    'competitor_profiles', 'competitor_boards', 'competitor_board_pins',
    'competitor_history_snapshots', 'workspace_creator_tracked_pins', 'workspace_watchlist',
    'workspace_dismissed_creators', 'workspace_newborn_pins', 'newborn_runs',
    'newborn_run_candidates', 'newborn_run_work_items'
  ]),
  Object.freeze([
    'domain_facts', 'domain_intelligence_rollup', 'workspace_linkless_rollup',
    'cluster_seeds', 'candidate_graph_nodes', 'campaign_pin_graph_seeds',
    'pinterest_interest_taxonomy', 'trends_cache'
  ])
]);

export const HOT_ANALYZE_TABLES = Object.freeze(HOT_ANALYZE_TABLE_GROUPS.flat());

export function parseMaintenanceRetentionArgs(argv = process.argv.slice(2), env = process.env) {
  const { flags } = parseCliFlags(argv, { booleanFlags: ['dry-run', 'skip-analyze'] });
  const rawWorkspaceId = flags['workspace-id'] !== undefined
    ? flags['workspace-id']
    : (flags.workspace_id !== undefined ? flags.workspace_id : env?.WORKSPACE_ID);
  const workspaceId = parseOptionalWorkspaceId(rawWorkspaceId);
  return {
    workspaceId,
    timeBudgetMs: clampInt(
      flags['time-budget-ms'] ?? flags.time_budget_ms ?? env?.RETENTION_TIME_BUDGET_MS,
      DEFAULT_MAINTENANCE_BUDGET_MS, 1000, 300_000
    ),
    batchSize: clampInt(
      flags['batch-size'] ?? flags.batch_size ?? env?.RETENTION_BATCH_SIZE,
      5000, 100, 20_000
    ),
    dryRun: parseBoolFlag(flags['dry-run'] ?? flags.dry_run ?? env?.DRY_RUN, false),
    skipAnalyze: parseBoolFlag(flags['skip-analyze'] ?? flags.skip_analyze ?? env?.SKIP_ANALYZE, false),
    poolMax: clampInt(env?.PG_POOL_MAX, 4, 1, 4)
  };
}

async function analyzeHotTables(sql) {
  let analyzedCount = 0;
  const warnings = [];
  const statements = [
    () => sql`
      ANALYZE
        universal_master_pins, pins_daily_metrics, keyword_serp_positions,
        keyword_serp_guest_unresolved, keyword_serp_promoted_pins, keyword_serp_daily_history,
        keyword_popular_pins_history, tracked_keywords, workspace_keywords,
        keyword_folders, keyword_folder_items, campaign_tracked_pins,
        campaign_dismissed_pins, keyword_expansions, folder_summary_stats;
    `,
    () => sql`
      ANALYZE
        competitor_profiles, competitor_boards, competitor_board_pins,
        competitor_history_snapshots, workspace_creator_tracked_pins, workspace_watchlist,
        workspace_dismissed_creators, workspace_newborn_pins, newborn_runs,
        newborn_run_candidates, newborn_run_work_items;
    `,
    () => sql`
      ANALYZE
        domain_facts, domain_intelligence_rollup, workspace_linkless_rollup,
        cluster_seeds, candidate_graph_nodes, campaign_pin_graph_seeds,
        pinterest_interest_taxonomy, trends_cache;
    `
  ];
  for (let i = 0; i < statements.length; i++) {
    try {
      await statements[i]();
      analyzedCount += HOT_ANALYZE_TABLE_GROUPS[i].length;
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      const msg = redactSecrets(err?.message || String(err));
      warnings.push(`group_${i + 1}: ${msg}`);
      console.warn(`[maintenance-retention] ANALYZE group ${i + 1} non-fatal warning: ${msg}`);
    }
  }
  return { analyzedCount, warnings };
}

function buildSkippedLockPruneResult(cfg) {
  return {
    mode: cfg.workspaceId !== null ? 'workspace_sweep' : 'global_sweep',
    dry_run: cfg.dryRun,
    workspace_id: cfg.workspaceId,
    retention_days: null,
    enabled_workspace_count: 0,
    budget_exhausted: false,
    skipped_lock: true,
    orphan_creators_sweep: { scanned: 0, deleted: 0, candidates: 0, batches: 0, has_more: false },
    classes: {
      class_a: {
        trends_cache: 0,
        pinterest_interest_taxonomy: 0,
        workspace_keywords_intake_batches: 0,
        tracked_keywords_intake_meta: 0,
        keyword_serp_guest_unresolved: 0,
        keyword_serp_promoted_pins: 0,
        phase1b_work_batches: 0,
        orphaned_creators: 0
      },
      class_b: {
        keyword_serp_daily_history: 0,
        keyword_expansions: 0,
        keyword_serp_positions: 0,
        newborn_runs: 0
      },
      class_c: {
        pins_daily_metrics: 0,
        keyword_popular_pins_history: 0,
        competitor_history_snapshots: 0
      }
    },
    nullified: { workspace_newborn_pins_last_run_nullified: 0 },
    totals: { class_a: 0, class_b: 0, class_c: 0, total: 0, nullified: 0 }
  };
}

export async function runMaintenanceRetention({ sql, argv = [], env = process.env, runRollupRefreshFn = runDomainRollupRefresh } = {}) {
  const cfg = parseMaintenanceRetentionArgs(argv, env);
  const workspaceScope = cfg.workspaceId !== null ? `workspace:${cfg.workspaceId}` : 'all';
  const startedAt = Date.now();
  const isOvernightTrigger = String(env?.TRIGGER_SOURCE || '').trim().toLowerCase() === 'overnight';
  const overnightRunId = env?.GITHUB_RUN_ID || null;
  if (isOvernightTrigger) {
    await writeOvernightStageHeartbeat(sql, {
      stage: 'maintenance_retention', workflow: 'overnight-orchestrator.yml',
      workspaceScope: cfg.workspaceId !== null ? String(cfg.workspaceId) : 'all',
      githubRunId: overnightRunId
    });
  }
  let fatalHeartbeatClearErr = null;
  let resultPayload = null;
  try {
    console.log('================================================================');
    console.log('   🧹 STAGE 6: STANDALONE RETENTION PRUNER & PG16 ANALYZE');
    console.log('================================================================');
    console.log(`[Config] Scope: ${workspaceScope} | Budget: ${cfg.timeBudgetMs}ms | Batch: ${cfg.batchSize} | Dry-Run: ${cfg.dryRun} | Skip ANALYZE: ${cfg.skipAnalyze}`);

    let pruneResult;
    let skippedLock = false;
    const lock = await acquireRetentionLock(sql, { workspaceId: cfg.workspaceId });
    if (!lock.acquired) {
      skippedLock = true;
      console.warn(
        `[maintenance-retention] Skipping retention prune due to advisory lock contention ` +
        `(class=${RETENTION_LOCK_CLASS_ID}, scope=${workspaceScope}, reason=${lock.reason || 'advisory_lock'}, busy=${lock.busyWorkspaceId ?? 'unknown'}).`
      );
      pruneResult = buildSkippedLockPruneResult(cfg);
    } else {
      try {
        pruneResult = await runTelemetryRetentionPruner(sql, {
          workspaceId: cfg.workspaceId,
          requireOptIn: true,
          timeBudgetMs: cfg.timeBudgetMs,
          batchSize: cfg.batchSize,
          dryRun: cfg.dryRun
        });
      } finally {
        await lock.release();
      }
    }

    const stage5Result = String(env?.STAGE5_RESULT || '').trim().toLowerCase();
    const stage5Enabled = String(env?.STAGE5_ENABLED || '').trim().toLowerCase();
    const stage5RollupRan = String(env?.STAGE5_ROLLUP_RAN || '').trim().toLowerCase();
    const shouldRefreshRollup = !cfg.dryRun && (
      stage5Result === 'skipped'
      || stage5Enabled === 'false'
      || stage5RollupRan === 'false'
      || (stage5Result === 'failure' && stage5RollupRan !== 'true')
    );
    let rollupRefreshed = false;
    let rollupSkippedLock = false;
    if (shouldRefreshRollup) {
      const rollupRes = await runRollupRefreshFn(sql, { workspaceId: cfg.workspaceId });
      rollupRefreshed = Boolean(
        rollupRes?.success && (
          (rollupRes?.completed !== false && !rollupRes?.skipped)
          || Number(rollupRes?.workspaces_refreshed || 0) > 0
        )
      );
      rollupSkippedLock = Boolean(rollupRes?.skipped || rollupRes?.completed === false);
    }

    let analyzeResult = { analyzedCount: 0, warnings: [] };
    if (!cfg.skipAnalyze && !cfg.dryRun) {
      analyzeResult = await analyzeHotTables(sql);
      console.log(`  ✓ ANALYZE completed across ${analyzeResult.analyzedCount}/${HOT_ANALYZE_TABLES.length} hot PG16 tables.`);
    }

    const totalDeleted = Number(pruneResult?.totals?.total || 0);
    const totalNullified = Number(pruneResult?.totals?.nullified || 0);
    const classACounts = pruneResult?.classes?.class_a || {};
    const orphanSweep = pruneResult?.orphan_creators_sweep || {};
    const orphanedCreators = Number(classACounts.orphaned_creators || 0);
    const promotedPinsCount = Number(classACounts.keyword_serp_promoted_pins || 0);
    const guestUnresolvedCount = Number(classACounts.keyword_serp_guest_unresolved || 0);
    const phase1bWorkBatchesCount = Number(classACounts.phase1b_work_batches || 0);
    const budgetExhausted = Boolean(pruneResult?.budget_exhausted);
    const durationMs = Date.now() - startedAt;

    console.log(
      `  ✓ Retention (${cfg.dryRun ? 'dry-run' : 'apply'}): total=${totalDeleted} ` +
      `(classA=${Number(pruneResult?.totals?.class_a || 0)} [kspp=${promotedPinsCount}, ` +
      `ksgu=${guestUnresolvedCount}, phase1b_work_batches=${phase1bWorkBatchesCount}, ` +
      `orphans=${orphanedCreators}/${Number(orphanSweep.scanned || 0)} scanned], ` +
      `classB=${Number(pruneResult?.totals?.class_b || 0)}, classC=${Number(pruneResult?.totals?.class_c || 0)}, ` +
      `nullified=${totalNullified})`
    );

    const githubOutputPath = env?.GITHUB_OUTPUT || null;
    await writeGitHubOutput('workspace_scope', workspaceScope, githubOutputPath);
    await writeGitHubOutput('total_deleted', String(totalDeleted), githubOutputPath);
    await writeGitHubOutput('total_nullified', String(totalNullified), githubOutputPath);
    await writeGitHubOutput('orphaned_creators', String(orphanedCreators), githubOutputPath);
    await writeGitHubOutput('budget_exhausted', budgetExhausted ? 'true' : 'false', githubOutputPath);
    await writeGitHubOutput('analyzed_tables', String(analyzeResult.analyzedCount), githubOutputPath);
    await writeGitHubOutput('rollup_refreshed', rollupRefreshed ? 'true' : 'false', githubOutputPath);

    const stepSummaryPath = env?.GITHUB_STEP_SUMMARY || null;
    if (stepSummaryPath) {
      const scopeSummary = cfg.workspaceId !== null ? `Workspace #${cfg.workspaceId} (opt-in scoped)` : 'All Workspaces (global sweep)';
      const actionLabel = cfg.dryRun ? 'Dry-Run Eligible' : 'Deleted';
      const orphanSummary = `${orphanedCreators} (scanned=${Number(orphanSweep.scanned || 0)}, batches=${Number(orphanSweep.batches || 0)}${orphanSweep.has_more ? ', has_more=true' : ''})`;
      const rollupReason = stage5Enabled === 'false'
        ? 'Stage 5 disabled'
        : (stage5Result === 'skipped'
            ? 'Stage 5 skipped'
            : (stage5Result === 'failure' ? 'Stage 5 failed pre-rollup' : 'Stage 5 rollup skipped/lock'));
      const rollupSummary = rollupRefreshed
        ? `Refreshed (${rollupReason})`
        : (rollupSkippedLock ? 'Skipped (lock contention)' : 'Not needed');
      const md = '## Stage 6: Standalone Maintenance & Retention\n\n' + renderMarkdownTable(
        ['Metric', 'Value'],
        [
          ['Workspace Scope', scopeSummary],
          ['Mode', cfg.dryRun ? 'Dry-Run (0 writes)' : 'Live Apply'],
          [`Class A ${actionLabel} (Caches/Intake/Ephemeral/Orphans)`, String(pruneResult?.totals?.class_a || 0)],
          [`Class A Promoted Ads (30d/7d TTL ${actionLabel})`, String(promotedPinsCount)],
          [`Class A Displaced Guest Unresolved (30d TTL ${actionLabel})`, String(guestUnresolvedCount)],
          [`Class A Phase 1B Work Batches (24h TTL ${actionLabel})`, String(phase1bWorkBatchesCount)],
          [`Class A Orphaned Creators (${actionLabel})`, orphanSummary],
          [`Class B ${actionLabel} (Workspace History)`, String(pruneResult?.totals?.class_b || 0)],
          [`Class C ${actionLabel} (Shared History)`, String(pruneResult?.totals?.class_c || 0)],
          [`Total Rows ${actionLabel}`, `**${totalDeleted}**`],
          ['Newborn Last-Run References Nullified (UPDATE)', String(totalNullified)],
          ['Opt-In Workspaces', String(pruneResult?.enabled_workspace_count || 0)],
          ['Budget Exhausted', budgetExhausted ? 'Yes' : 'No'],
          ['Domain Rollup Fallback', rollupSummary],
          ['Hot Tables Analyzed', `${analyzeResult.analyzedCount}/${HOT_ANALYZE_TABLES.length}`],
          ['Duration', `${(durationMs / 1000).toFixed(1)}s`]
        ],
        ['left', 'right']
      ) + '\n';
      appendStepSummary(md, stepSummaryPath);
    }

    resultPayload = {
      workspace_id: cfg.workspaceId,
      workspace_scope: workspaceScope,
      dry_run: cfg.dryRun,
      skipped_lock: skippedLock,
      prune: pruneResult,
      rollup_refreshed: rollupRefreshed,
      analyzed_tables: analyzeResult.analyzedCount,
      analyze_warnings: analyzeResult.warnings,
      total_deleted: totalDeleted,
      total_nullified: totalNullified,
      orphaned_creators: orphanedCreators,
      budget_exhausted: budgetExhausted,
      duration_ms: durationMs
    };
  } finally {
    if (isOvernightTrigger) {
      try {
        await clearOvernightStageHeartbeat(sql, { onlyStage: 'maintenance_retention', githubRunId: overnightRunId });
      } catch (err) {
        if (isFatalPgSqlError(err)) fatalHeartbeatClearErr = err;
        else console.warn('[maintenance-retention] Stage 6 heartbeat clear warning:', redactSecrets(err?.message || String(err)));
      }
    }
  }
  if (fatalHeartbeatClearErr) throw fatalHeartbeatClearErr;
  return resultPayload;
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  const argv = process.argv.slice(2);
  let cfg;
  try {
    cfg = parseMaintenanceRetentionArgs(argv, process.env);
  } catch (err) {
    console.error('[-] Fatal Maintenance Retention Error:', redactSecrets(err?.message || String(err)));
    process.exit(1);
  }
  runFleetLifecycle(
    'maintenance-retention',
    async ({ sql }) => runMaintenanceRetention({ sql, argv, env: process.env }),
    {
      sqlOptions: { max: Math.max(2, cfg.poolMax), connection: { statement_timeout: 180_000 } },
      enableHttpKeepAlive: false,
      skipStartupJitter: true
    }
  ).catch((err) => {
    console.error('[-] Fatal Maintenance Retention Error:', redactSecrets(err?.message || String(err)));
    process.exit(1);
  });
}
