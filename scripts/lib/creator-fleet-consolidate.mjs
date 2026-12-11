/**
 * scripts/lib/creator-fleet-consolidate.mjs
 *
 * Stage 2 Creator Fleet Telemetry, Snapshot Healing & Executive Report Consolidator
 * extracted from `scripts/creator-fleet.mjs` (re-exported by `creator-fleet.mjs`).
 */

import { pruneDeadZeroOneCreators } from '../../src/modules/creators/competitors-crud.mjs';
import { appendStepSummary, parseOptionalWorkspaceId } from './fleet-runner.mjs';
import {
  healCreatorCeilings,
  parseTargetAccountsCsv,
  queryDispatchTelemetryCounts,
  queryConsolidateCreatorMatrix,
  queryConsolidateTopRisingPins
} from './creator-fleet-helpers.mjs';
import { buildConsolidateStepSummaryMarkdown } from './creator-fleet-reports.mjs';

export function isSweepAllCreatorTarget(rawTargetAccount) {
  const clean = String(rawTargetAccount || '').trim().toLowerCase();
  return !clean || clean === 'all' || clean === 'cron' || clean === '*';
}

/**
 * Stage 2: Creator Fleet Telemetry & Executive Report Consolidation Engine
 */
export async function runCreatorFleetConsolidate({
  sql,
  env = process.env,
  pruneDeadZeroOneCreatorsFn = pruneDeadZeroOneCreators
}) {
  const mode = String(env.MODE || 'creator_sweep').toLowerCase().trim();
  const rawTargetAccount = String(env.TARGET_ACCOUNT || '').trim();
  const isSweepAll = isSweepAllCreatorTarget(rawTargetAccount);
  const targetAccount = isSweepAll ? '' : parseTargetAccountsCsv(rawTargetAccount);
  const workspaceId = parseOptionalWorkspaceId(env.WORKSPACE_ID);
  const stage1Result = String(env.STAGE1_RESULT || 'success').toLowerCase().trim();
  const fleetStatus = (stage1Result !== 'success' && stage1Result !== '')
    ? `🟡 **Partial Run (Stage 1 status: ${stage1Result})**`
    : '🟢 **Completed Successfully**';
  const stepSummaryPath = env.GITHUB_STEP_SUMMARY || null;

  console.log('================================================================');
  console.log('   📊 STAGE 2: CREATOR FLEET CONSOLIDATOR & EXECUTIVE REPORT');
  console.log('================================================================');

  await healCreatorCeilings(sql, { includeSnapshots: true });

  let pruneRes = { deleted_count: 0, deleted_ids: [], deleted_usernames: [], deleted_watchlist_count: 0 };
  try {
    pruneRes = await pruneDeadZeroOneCreatorsFn(sql, {});
    if (pruneRes?.deleted_count > 0) {
      console.log(
        `[*] Permanently purged ${pruneRes.deleted_count} dead (0/0 or 1/1) creator account(s) ` +
        `(watchlist cleaned: ${pruneRes.deleted_watchlist_count || 0}).`
      );
    }
  } catch (pruneErr) {
    console.warn('[!] Dead creator auto-prune warning:', pruneErr?.message || pruneErr);
  }

  const [activeProfiles, counts, topRisingPins] = await Promise.all([
    queryConsolidateCreatorMatrix(sql, targetAccount),
    queryDispatchTelemetryCounts(sql, { workspaceId }),
    queryConsolidateTopRisingPins(sql, targetAccount)
  ]);

  const totals = {
    totalActiveCreators: activeProfiles.length,
    totalCombinedAudience: activeProfiles.reduce((acc, p) => acc + Number(p.total_audience || 0), 0),
    totalCombinedImpressions: activeProfiles.reduce((acc, p) => acc + Number(p.impressions || 0), 0),
    totalCatalogPins: activeProfiles.reduce((acc, p) => acc + Number(p.catalog_pins || 0), 0),
    totalQualifiedWinners: activeProfiles.reduce((acc, p) => acc + Number(p.qualified_winners || 0), 0),
    activeTrackedPinsCount: counts.activeTrackedPinsCount
  };

  const mdReport = buildConsolidateStepSummaryMarkdown({
    mode,
    fleetStatus,
    activeProfiles,
    topRisingPins,
    totals
  });

  if (appendStepSummary(mdReport, stepSummaryPath)) {
    console.log('[+] Successfully wrote Creator Consolidation Markdown to $GITHUB_STEP_SUMMARY');
  }

  try {
    await sql`ANALYZE competitor_profiles, competitor_boards, competitor_board_pins, competitor_history_snapshots, workspace_creator_tracked_pins, universal_master_pins;`
      .catch((err) => console.warn('    [!] ANALYZE Creator Hub tables warning:', err.message));
  } catch (vErr) {
    console.warn('[!] ANALYZE warning (non-fatal):', vErr.message);
  }

  console.log('\n================================================================');
  console.log('✅ CREATOR FLEET CONSOLIDATION COMPLETE');
  console.log('================================================================');
  return {
    mode,
    totalActiveCreators: totals.totalActiveCreators,
    totalCatalogPins: totals.totalCatalogPins,
    totalQualifiedWinners: totals.totalQualifiedWinners,
    activeTrackedPinsCount: totals.activeTrackedPinsCount,
    prunedCount: Number(pruneRes?.deleted_count || 0)
  };
}
