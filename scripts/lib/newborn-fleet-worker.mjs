/**
 * scripts/lib/newborn-fleet-worker.mjs
 *
 * Stage 1 Sharded Newborn Worker & Stage 2 Fleet Run Consolidator.
 * - Uses `workspace_newborn_pins` (JOIN `universal_master_pins`) and `activeNewbornCampaignFilterSql`.
 * - Zero transitional or retired table references.
 */

import { invalidateEdgeCache } from '../../src/http/security-and-response.mjs';
import { jsonbParam } from '../../src/db/client.mjs';
import { stampAutomationRunTimestamp } from '../../src/modules/newborn/settings.mjs';
import { getNewbornOverview } from '../../src/modules/newborn/queries.mjs';
import {
  runNewbornDiscovery,
  runNewbornSnowball,
  pollNewbornWatchlist,
  runNewbornAutoCycle
} from '../../src/modules/newborn/orchestrator.mjs';
import {
  planNewbornFleetShards,
  resolveShardAssignmentForWorker,
  extractSettingsOverridesFromSnapshot
} from '../../src/modules/newborn/fleet-work-units.mjs';
import {
  appendStepSummary,
  DEFAULT_FLEET_WORKER_TOTAL
} from './fleet-runner.mjs';
import {
  parsePositiveInt,
  parseOptionalWorkspaceId,
  resolveActiveWorkspaceIds,
  isNewbornCampaignBlocked
} from './newborn-fleet-dispatch.mjs';

/**
 * Stage 1: Executes a single sharded or coordinator Newborn fleet worker
 * (`db_run`, `discovery`, `watchlist_poll`, `snowball`, or `auto_cycle`).
 */
export async function runNewbornFleetWorker({
  sql,
  parsedArgs,
  env = process.env,
  routerOptions = {},
  signal = null,
  nowMs = Date.now()
}) {
  const {
    mode,
    profileId,
    runId,
    clusterId,
    folderId = null,
    seedQueries,
    seedPinIds,
    seedBoards,
    force,
    sliceInputs = false,
    workerIndex,
    workerTotal
  } = parsedArgs;
  const rawWidInput = parsedArgs?.workspaceId !== undefined
    ? parsedArgs.workspaceId
    : [env?.NEWBORN_WORKSPACE_ID, env?.WORKSPACE_ID].find((v) => v !== undefined && v !== null && String(v).trim() !== '');

  const effectiveRouterOpts = { env, ...routerOptions };

  if (mode === 'db_run') {
    if (!runId) {
      throw new Error('db_run mode requires a valid positive --run-id / NEWBORN_RUN_ID.');
    }
    if (!sql || typeof sql !== 'function') {
      throw new Error('db_run mode requires an active database connection.');
    }

    const [runRow] = await sql`
      SELECT
        id, run_type, COALESCE(workspace_id, 1)::int AS workspace_id, status, cancel_requested_at, selected_keywords, seed_queries,
        config_snapshot, cluster_id, folder_id, profile_id, shards_total
      FROM newborn_runs
      WHERE id = ${runId}
      LIMIT 1;
    `;

    if (!runRow) {
      return { ok: true, skipped: true, reason: 'run_not_found', run_id: runId };
    }
    if (runRow.cancel_requested_at || runRow.status === 'cancelled') {
      return { ok: true, skipped: true, reason: 'cancelled', run_id: runId };
    }
    const resolvedWorkspaceId = Number(runRow.workspace_id) || 1;
    if (runRow.folder_id && await isNewbornCampaignBlocked(sql, runRow.folder_id)) {
      return { ok: true, skipped: true, reason: 'folder_paused_or_blocked', run_id: runId, folder_id: Number(runRow.folder_id) };
    }

    const allKeywords = Array.isArray(runRow.selected_keywords) && runRow.selected_keywords.length > 0
      ? runRow.selected_keywords
      : (Array.isArray(runRow.seed_queries) ? runRow.seed_queries : []);
    const snapshot = runRow.config_snapshot && typeof runRow.config_snapshot === 'object'
      ? runRow.config_snapshot
      : {};
    const allBoards = Array.isArray(snapshot.seed_boards) ? snapshot.seed_boards : (seedBoards || []);
    const allPinIds = Array.isArray(snapshot.seed_pin_ids) ? snapshot.seed_pin_ids : (seedPinIds || []);
    const baseSettingsOverrides = extractSettingsOverridesFromSnapshot(snapshot);
    const effectiveTotal = Math.max(1, Number(workerTotal) || Number(runRow.shards_total) || 1);
    const effectiveIndex = Math.max(0, Math.min(effectiveTotal - 1, Number(workerIndex) || 0));

    const shardPlan = planNewbornFleetShards({
      runType: runRow.run_type || 'discovery',
      keywords: allKeywords,
      seedBoards: allBoards,
      seedPinIds: allPinIds,
      settingsOverrides: baseSettingsOverrides,
      requestedShards: effectiveTotal,
      maxShards: DEFAULT_FLEET_WORKER_TOTAL
    });
    const assignment = resolveShardAssignmentForWorker(shardPlan, effectiveIndex, effectiveTotal);

    if (assignment.empty) {
      return {
        ok: true,
        skipped: true,
        reason: 'empty_shard_slice',
        run_id: runId,
        shard_index: effectiveIndex,
        shard_total: effectiveTotal
      };
    }

    return await runNewbornDiscovery(sql, {
      runType: assignment.runType || runRow.run_type || 'discovery',
      snowballOnly: Boolean(assignment.snowballOnly || runRow.run_type === 'snowball'),
      seedQueries: assignment.myQueries,
      seedBoards: assignment.myBoards,
      seedPinIds: assignment.myPinIds,
      surfaceQueries: assignment.surfaceQueries || null,
      existingRunId: runId,
      shardMode: true,
      shardIndex: effectiveIndex,
      shardTotal: effectiveTotal,
      settingsOverrides: assignment.workerSettingsOverrides,
      profileId: runRow.profile_id ?? profileId ?? null,
      workspaceId: resolvedWorkspaceId,
      folderId: runRow.folder_id ?? null,
      clusterId: runRow.cluster_id ?? clusterId ?? null,
      routerOptions: effectiveRouterOpts,
      signal,
      nowMs,
      env
    });
  }

  if (folderId && await isNewbornCampaignBlocked(sql, folderId)) {
    return { ok: true, skipped: true, reason: 'folder_paused_or_blocked', folder_id: folderId };
  }

  const shouldSliceInputs = Boolean(sliceInputs && workerTotal > 1);
  const effectiveSeedQueries = shouldSliceInputs
    ? (seedQueries.length > 1
      ? seedQueries.filter((_, idx) => idx % workerTotal === workerIndex)
      : (workerIndex === 0 ? seedQueries : []))
    : seedQueries;
  const effectiveSeedBoards = shouldSliceInputs
    ? (seedBoards.length > 1
      ? seedBoards.filter((_, idx) => idx % workerTotal === workerIndex)
      : (workerIndex === 0 ? seedBoards : []))
    : seedBoards;
  const effectiveSeedPinIds = shouldSliceInputs
    ? (workerIndex === 0 ? seedPinIds : [])
    : seedPinIds;

  const runForWorkspace = async (wid) => {
    if (mode === 'watchlist_poll') {
      return await pollNewbornWatchlist(sql, {
        profileId,
        folderId,
        workspaceId: wid,
        workerIndex,
        workerTotal,
        routerOptions: effectiveRouterOpts,
        signal,
        nowMs,
        env
      });
    }
    if (mode === 'snowball') {
      return await runNewbornSnowball(sql, {
        seedPinIds,
        profileId,
        folderId,
        workspaceId: wid,
        routerOptions: effectiveRouterOpts,
        signal,
        nowMs,
        env
      });
    }
    if (mode === 'discovery') {
      return await runNewbornDiscovery(sql, {
        seedQueries: effectiveSeedQueries,
        seedPinIds: effectiveSeedPinIds,
        seedBoards: effectiveSeedBoards,
        profileId,
        folderId,
        workspaceId: wid,
        routerOptions: effectiveRouterOpts,
        signal,
        nowMs,
        env
      });
    }
    return await runNewbornAutoCycle(sql, {
      force,
      seedQueries: effectiveSeedQueries,
      seedBoards: effectiveSeedBoards,
      seedPinIds: effectiveSeedPinIds,
      profileId,
      folderId,
      workspaceId: wid,
      routerOptions: effectiveRouterOpts,
      signal,
      nowMs,
      env
    });
  };

  const targetWorkspaceIds = await resolveActiveWorkspaceIds(sql, parseOptionalWorkspaceId(rawWidInput));
  if (targetWorkspaceIds.length === 1) {
    return await runForWorkspace(targetWorkspaceIds[0]);
  }
  const results = [];
  for (const wid of targetWorkspaceIds) {
    if (signal?.aborted) break;
    results.push({ workspace_id: wid, result: await runForWorkspace(wid) });
  }
  return { ok: true, workspace_ids: targetWorkspaceIds, results };
}

/**
 * Stage 2: Consolidates DB-backed Fleet runs (final status & authoritative counts)
 * + Executive Telemetry Summary backed by `workspace_newborn_pins`.
 */
export async function runNewbornFleetConsolidate({ sql, parsedArgs = null, env = process.env, nowMs = Date.now() }) {
  const stepSummaryPath = env?.GITHUB_STEP_SUMMARY || null;
  const runId = parsedArgs?.runId ?? parsePositiveInt(env?.NEWBORN_RUN_ID ?? env?.RUN_ID);
  let consolidatedRun = null;

  const rawWidInput = parsedArgs?.workspaceId !== undefined
    ? parsedArgs.workspaceId
    : [env?.NEWBORN_WORKSPACE_ID, env?.WORKSPACE_ID].find((v) => v !== undefined && v !== null && String(v).trim() !== '');
  const requestedWid = parseOptionalWorkspaceId(rawWidInput);
  let wid = requestedWid || 1;

  if (runId && sql && typeof sql === 'function') {
    const [runRow] = await sql`
      SELECT
        id, workspace_id, status, cancel_requested_at, shards_total, shards_completed, shards_failed,
        surfaces_used, telemetry, candidates_discovered, candidates_qualified, golden_pins_count
      FROM newborn_runs
      WHERE id = ${runId}
      LIMIT 1;
    `;

    if (runRow) {
      wid = parsePositiveInt(runRow.workspace_id) || wid;
      const existingTelemetry = runRow.telemetry && typeof runRow.telemetry === 'object' ? runRow.telemetry : {};
      const shardsMap = existingTelemetry.shards && typeof existingTelemetry.shards === 'object'
        ? existingTelemetry.shards
        : {};
      const shardEntries = Object.values(shardsMap).filter((s) => s && typeof s === 'object');

      let totalScrolled = 0;
      let totalMatchedRepins = 0;
      let totalHydrated = 0;
      let anyRateLimited = false;
      const mergedSurfacesSet = new Set(
        (Array.isArray(runRow.surfaces_used) ? runRow.surfaces_used : [])
          .map((s) => String(s || '').trim())
          .filter(Boolean)
      );
      for (const s of shardEntries) {
        totalScrolled += Number(s.scrolled_pins || 0);
        totalMatchedRepins += Number(s.matched_repins || 0);
        totalHydrated += Number(s.hydrated_pins || 0);
        if (s.status === 'partial_rate_limited') anyRateLimited = true;
        if (Array.isArray(s.surfaces_used)) {
          for (const surf of s.surfaces_used) {
            const cleanSurf = String(surf || '').trim();
            if (cleanSurf) mergedSurfacesSet.add(cleanSurf);
          }
        }
      }
      const mergedSurfaces = Array.from(mergedSurfacesSet);
      if (shardEntries.length === 0) {
        totalScrolled = Number(runRow.candidates_discovered || 0);
      }

      const [authCounts] = await sql`
        SELECT
          COUNT(*) FILTER (WHERE rc.qualified_in_run = TRUE)::int AS verified_winners,
          COUNT(*) FILTER (WHERE rc.qualified_in_run = TRUE AND wnp.is_golden_pin = TRUE)::int AS golden_pins_count
        FROM newborn_run_candidates rc
        LEFT JOIN workspace_newborn_pins wnp
          ON wnp.workspace_id = rc.workspace_id
         AND wnp.pin_id = rc.pin_id
        LEFT JOIN universal_master_pins ump
          ON ump.pin_id = wnp.pin_id
        WHERE rc.run_id = ${runId}
          AND rc.workspace_id = ${wid};
      `;

      const verifiedWinners = authCounts?.verified_winners !== null && authCounts?.verified_winners !== undefined
        ? Number(authCounts.verified_winners)
        : Number(runRow.candidates_qualified || 0);
      const goldenCount = authCounts?.golden_pins_count !== null && authCounts?.golden_pins_count !== undefined
        ? Number(authCounts.golden_pins_count)
        : Number(runRow.golden_pins_count || 0);

      const shardsTotal = Math.max(1, Number(runRow.shards_total) || shardEntries.length || 1);
      const shardsCompleted = Number(runRow.shards_completed || 0);
      const shardsFailed = Number(runRow.shards_failed || 0);

      let finalStatus = 'completed';
      let stopReason = null;
      if (runRow.cancel_requested_at || runRow.status === 'cancelled') {
        finalStatus = 'cancelled';
        stopReason = 'operator_cancelled';
      } else if (shardsCompleted === 0) {
        finalStatus = 'failed';
        stopReason = shardsFailed > 0 ? 'all_shards_failed' : 'zero_shards_completed';
      } else if (anyRateLimited) {
        finalStatus = 'partial_rate_limited';
        stopReason = 'pinterest_rate_limit_circuit_open';
      } else if (shardsFailed > 0 || shardsCompleted < shardsTotal) {
        finalStatus = 'partial';
        stopReason = shardsFailed > 0 ? 'partial_shard_failures' : 'incomplete_shards';
      }

      const finalDetail = finalStatus === 'cancelled'
        ? `Fleet run cancelled (${shardsCompleted}/${shardsTotal} shards completed, ${verifiedWinners} winners saved).`
        : (finalStatus === 'failed'
          ? (shardsFailed > 0
            ? `Fleet run failed across ${shardsFailed}/${shardsTotal} shards.`
            : `Fleet run failed (0/${shardsTotal} shards completed).`)
          : (finalStatus === 'partial_rate_limited'
            ? `Fleet finished with rate-limit salvage (${shardsCompleted}/${shardsTotal} shards, ${totalScrolled} scrolled -> ${verifiedWinners} winners).`
            : (finalStatus === 'partial'
              ? `Fleet finished partially (${shardsCompleted}/${shardsTotal} shards completed, ${shardsFailed} failed, ${verifiedWinners} winners).`
              : `Fleet completed (${shardsCompleted}/${shardsTotal} shards, ${totalScrolled} scrolled -> ${verifiedWinners} winners, ${goldenCount} golden).`)));

      const mergedTelemetry = {
        ...existingTelemetry,
        stop_reason: stopReason,
        funnel: {
          ...(existingTelemetry.funnel || {}),
          scrolled_pins: totalScrolled,
          matched_repins: totalMatchedRepins,
          hydrated_pins: totalHydrated,
          verified_winners: verifiedWinners
        },
        consolidated_at: new Date(nowMs).toISOString()
      };

      await sql`
        UPDATE newborn_runs
        SET
          status = ${finalStatus},
          progress_stage = ${finalStatus},
          progress_detail = ${finalDetail},
          progress_pct = 100,
          candidates_discovered = ${totalScrolled},
          candidates_qualified = ${verifiedWinners},
          golden_pins_count = ${goldenCount},
          surfaces_used = ${jsonbParam(sql, mergedSurfaces)},
          telemetry = ${jsonbParam(sql, mergedTelemetry)},
          completed_at = NOW()
        WHERE id = ${runId};
      `;

      await stampAutomationRunTimestamp(sql, 'discovery', new Date(nowMs).toISOString(), { workspaceId: wid }).catch(() => {});
      await invalidateEdgeCache('newborn').catch(() => {});

      consolidatedRun = {
        run_id: runId,
        status: finalStatus,
        stop_reason: stopReason,
        shards_total: shardsTotal,
        shards_completed: shardsCompleted,
        shards_failed: shardsFailed,
        scrolled_pins: totalScrolled,
        verified_winners: verifiedWinners,
        golden_pins_count: goldenCount,
        surfaces_used: mergedSurfaces
      };
    }
  }

  const summaryWorkspaceIds = (consolidatedRun || requestedWid !== null)
    ? [wid]
    : await resolveActiveWorkspaceIds(sql, null);
  const overviews = [];
  for (const wsId of summaryWorkspaceIds) {
    overviews.push({
      workspace_id: wsId,
      overview: await getNewbornOverview(sql, env, { workspaceId: wsId, includeHighlights: true })
    });
  }
  const overview = overviews[0].overview;
  const c = overview.counts || {};

  let md = '## Newborn Breakout Hunter — Executive Telemetry Summary\n\n';
  if (consolidatedRun) {
    md += `### Consolidated Fleet Run #${consolidatedRun.run_id}\n\n`;
    md += `- **Final Status**: \`${consolidatedRun.status}\` (Shards: **${consolidatedRun.shards_completed}/${consolidatedRun.shards_total}** ok, **${consolidatedRun.shards_failed}** failed)\n`;
    md += `- **Funnel**: **${consolidatedRun.scrolled_pins}** scrolled -> **${consolidatedRun.verified_winners}** verified winners (**${consolidatedRun.golden_pins_count}** golden)\n\n`;
  }
  md += '| Metric | Count / Status |\n';
  md += '| :--- | :---: |\n';
  md += `| **Staged Candidates (Total)** | **${c.total_candidates || 0}** |\n`;
  md += `| **Golden Pins Qualified** | **${c.golden_pins_count || 0}** (Avg Score: \`${c.avg_golden_score || 0}\`) |\n`;
  md += `| **Linkless Arbitrage Vacuums** | **${c.linkless_vacuum_count || 0}** |\n`;
  md += `| **Active Watchlist Queue** | **${c.watchlist_count || 0}** |\n`;
  md += `| **Promoted to SSOT** | **${c.promoted_count || 0}** |\n`;
  md += `| **01:00 UTC Daily Velocity Anchors** | **${c.active_daily_anchors_count || 0}** |\n`;
  md += `| **Cookie Routing Zone** | \`${overview.cookie_status?.zone_routing_mode || 'guest_zero_cookie_fallback'}\` |\n\n`;

  if (Array.isArray(overview.crossover_highlights) && overview.crossover_highlights.length > 0) {
    md += '### Top Semantic Crossover Clusters (Opaque IDs)\n\n';
    md += '| Cluster | Conviction | Pins | Golden Pins | Linkless % | Avg Repin/d |\n';
    md += '| :--- | :---: | :---: | :---: | :---: | :---: |\n';
    overview.crossover_highlights.slice(0, 8).forEach((cl, idx) => {
      const clusterLabel = cl.id ? `Cluster #${cl.id}` : `Cluster #${idx + 1}`;
      md += `| \`${clusterLabel}\` | **${cl.conviction_score}** | ${cl.pin_count} | ${cl.golden_pin_count} | ${cl.linkless_share_pct}% | +${cl.avg_repin_per_day}/d |\n`;
    });
    md += '\n';
  }

  appendStepSummary(md, stepSummaryPath);
  if (overviews.length > 1) {
    return {
      ...overview,
      workspace_ids: summaryWorkspaceIds,
      workspaces: overviews,
      ...(consolidatedRun ? { consolidated_run: consolidatedRun } : {})
    };
  }
  return consolidatedRun ? { ...overview, consolidated_run: consolidatedRun } : overview;
}
