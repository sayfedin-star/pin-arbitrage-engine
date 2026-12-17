/**
 * scripts/lib/newborn-fleet-worker.mjs
 *
 * Stage 1 Sharded Newborn Worker (`db_run` & `discovery`) and Stage 2 Fleet Run Consolidator
 * + Executive Telemetry Summary (`<= 380 LOC`).
 */

import { invalidateWorkspaceEdgeCache, redactSecrets } from '../../src/http/security-and-response.mjs';
import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { getWorkspaceSettingsBundle } from '../../src/modules/workspaces/context.mjs';
import { runNewbornDiscovery } from '../../src/modules/newborn/harvester.mjs';
import { stampAutomationRunTimestamp } from '../../src/modules/newborn/settings.mjs';
import { advanceNewbornCadenceAfterRun } from '../../src/modules/newborn/cadence-store.mjs';
import { getNewbornOverview } from '../../src/modules/newborn/queries.mjs';
import {
  planNewbornFleetShards,
  resolveShardAssignmentForWorker,
  extractSettingsOverridesFromSnapshot
} from '../../src/modules/newborn/fleet-work-units.mjs';
import { isPlainObject, toPositiveIntOrNull } from './fleet-matrix.mjs';
import {
  DEFAULT_FLEET_WORKER_TOTAL,
  appendStepSummary,
  renderMarkdownTable
} from './fleet-runner.mjs';
import {
  parsePositiveInt,
  parseOptionalWorkspaceId,
  resolveActiveWorkspaceIds,
  isNewbornCampaignBlocked
} from './newborn-fleet-dispatch.mjs';

function resolveRawWorkspaceInput(parsedArgs, env) {
  return parsedArgs?.workspaceId !== undefined
    ? parsedArgs.workspaceId
    : [env?.NEWBORN_WORKSPACE_ID, env?.WORKSPACE_ID].find((v) => v !== undefined && v !== null && String(v).trim() !== '');
}

async function runShardedOrDirectDiscovery(sql, {
  workspaceId,
  folderId = null,
  clusterId = null,
  existingRunId = null,
  runType = 'discovery',
  keywords = [],
  seedBoards = [],
  seedPinIds = [],
  baseSettingsOverrides = undefined,
  rootSeedQuery = null,
  shardMode = false,
  workerIndex = 0,
  workerTotal = 1,
  emptyReturnExtra = {},
  routerOptions,
  leaseOptions = {},
  signal,
  nowMs,
  env
}) {
  const settingsBundle = await getWorkspaceSettingsBundle(sql, workspaceId, {
    includeNewborn: true,
    includeCookieEnc: true,
    env
  });
  const wsSettings = settingsBundle?.wsSettings || null;
  const commonOpts = {
    workspaceId,
    folderId,
    rootSeedQuery,
    routerOptions,
    leaseMode: 'fleet',
    leaseOptions,
    wsSettings,
    resolvedCookie: settingsBundle?.resolvedCookie || null,
    preloadedRow: settingsBundle?.newbornSettings,
    signal,
    nowMs,
    env,
    ...(existingRunId ? { existingRunId } : {}),
    ...(clusterId != null ? { clusterId } : {})
  };

  if (shardMode) {
    const shardPlan = planNewbornFleetShards({
      runType,
      keywords,
      seedBoards,
      seedPinIds,
      ...(baseSettingsOverrides ? { settingsOverrides: baseSettingsOverrides } : {}),
      workspaceSettings: wsSettings,
      requestedShards: workerTotal,
      maxShards: DEFAULT_FLEET_WORKER_TOTAL
    });
    const assignment = resolveShardAssignmentForWorker(shardPlan, workerIndex, workerTotal);
    if (assignment.empty) {
      return {
        ok: true,
        skipped: true,
        reason: 'empty_shard_slice',
        ...emptyReturnExtra,
        shard_index: workerIndex,
        shard_total: workerTotal
      };
    }
    return await runNewbornDiscovery(sql, {
      ...commonOpts,
      runType: assignment.runType || runType,
      seedQueries: assignment.myQueries,
      seedBoards: assignment.myBoards,
      seedPinIds: assignment.myPinIds,
      surfaceQueries: assignment.surfaceQueries || null,
      shardMode: true,
      shardIndex: workerIndex,
      shardTotal: workerTotal,
      settingsOverrides: assignment.workerSettingsOverrides
    });
  }

  return await runNewbornDiscovery(sql, {
    ...commonOpts,
    seedQueries: keywords,
    seedPinIds,
    seedBoards
  });
}

/**
 * Stage 1: Executes a single sharded or coordinator Newborn fleet worker
 * (`db_run` or `discovery`).
 */
export async function runNewbornFleetWorker({
  sql,
  parsedArgs,
  env = process.env,
  routerOptions = {},
  leaseOptions = {},
  signal = null,
  nowMs = Date.now()
}) {
  const {
    mode, runId, clusterId, folderId = null,
    seedQueries, seedPinIds, seedBoards, sliceInputs = false,
    workerIndex, workerTotal
  } = parsedArgs;
  const rawWidInput = resolveRawWorkspaceInput(parsedArgs, env);
  const effectiveRouterOpts = { env, ...routerOptions };

  if (mode === 'db_run') {
    if (!runId) throw new Error('db_run mode requires a valid positive --run-id / NEWBORN_RUN_ID.');
    if (!sql || typeof sql !== 'function') throw new Error('db_run mode requires an active database connection.');

    const [runRow] = await sql`
      SELECT
        id, run_type, workspace_id, status, cancel_requested_at, selected_keywords, seed_queries,
        config_snapshot, cluster_id, folder_id, shards_total
      FROM newborn_runs
      WHERE id = ${runId}
      LIMIT 1;
    `;
    if (!runRow) return { ok: true, skipped: true, reason: 'run_not_found', run_id: runId };
    if (runRow.cancel_requested_at || runRow.status === 'cancelled') {
      return { ok: true, skipped: true, reason: 'cancelled', run_id: runId };
    }
    const resolvedWorkspaceId = toPositiveIntOrNull(runRow.workspace_id);
    if (resolvedWorkspaceId === null) {
      throw new RangeError(`db_run #${runId} has missing/invalid workspace_id; refusing to default to workspace 1.`);
    }
    if (runRow.folder_id && await isNewbornCampaignBlocked(sql, runRow.folder_id)) {
      return { ok: true, skipped: true, reason: 'folder_paused_or_blocked', run_id: runId, folder_id: Number(runRow.folder_id) };
    }

    const allKeywords = Array.isArray(runRow.selected_keywords) && runRow.selected_keywords.length > 0
      ? runRow.selected_keywords
      : (Array.isArray(runRow.seed_queries) ? runRow.seed_queries : []);
    let resolvedRootSeedQuery = allKeywords.length === 1
      ? String(allKeywords[0] || '').trim().toLowerCase() || null
      : null;
    if (!resolvedRootSeedQuery && runRow.cluster_id) {
      const cRows = await sql`
        SELECT seed_keyword FROM newborn_keyword_clusters
        WHERE id = ${Number(runRow.cluster_id)} AND workspace_id = ${resolvedWorkspaceId}
        LIMIT 1;
      `;
      const clusterSeed = String(cRows?.[0]?.seed_keyword || '').trim().toLowerCase();
      if (clusterSeed) resolvedRootSeedQuery = clusterSeed;
    }
    const snapshot = isPlainObject(runRow.config_snapshot) ? runRow.config_snapshot : {};
    const effectiveTotal = Math.max(1, Number(workerTotal) || Number(runRow.shards_total) || 1);
    const effectiveIndex = Math.max(0, Math.min(effectiveTotal - 1, Number(workerIndex) || 0));

    return await runShardedOrDirectDiscovery(sql, {
      workspaceId: resolvedWorkspaceId,
      folderId: runRow.folder_id ?? null,
      clusterId: runRow.cluster_id ?? clusterId ?? null,
      existingRunId: runId,
      runType: runRow.run_type || 'discovery',
      keywords: allKeywords,
      seedBoards: Array.isArray(snapshot.seed_boards) ? snapshot.seed_boards : (seedBoards || []),
      seedPinIds: Array.isArray(snapshot.seed_pin_ids) ? snapshot.seed_pin_ids : (seedPinIds || []),
      baseSettingsOverrides: extractSettingsOverridesFromSnapshot(snapshot),
      rootSeedQuery: resolvedRootSeedQuery,
      shardMode: true,
      workerIndex: effectiveIndex,
      workerTotal: effectiveTotal,
      emptyReturnExtra: { run_id: runId },
      routerOptions: effectiveRouterOpts,
      leaseOptions,
      signal,
      nowMs,
      env
    });
  }

  if (folderId && await isNewbornCampaignBlocked(sql, folderId)) {
    return { ok: true, skipped: true, reason: 'folder_paused_or_blocked', folder_id: folderId };
  }

  const shouldSliceInputs = Boolean(sliceInputs && workerTotal > 1);
  const singleSeedRoot = Array.isArray(seedQueries) && seedQueries.length === 1
    ? String(seedQueries[0] || '').trim().toLowerCase() || null
    : null;
  const runForWorkspace = (wid) => runShardedOrDirectDiscovery(sql, {
    workspaceId: wid,
    folderId,
    keywords: seedQueries,
    seedBoards,
    seedPinIds,
    rootSeedQuery: singleSeedRoot,
    shardMode: shouldSliceInputs,
    workerIndex,
    workerTotal,
    emptyReturnExtra: { workspace_id: wid },
    routerOptions: effectiveRouterOpts,
    leaseOptions,
    signal,
    nowMs,
    env
  });

  const targetWorkspaceIds = await resolveActiveWorkspaceIds(sql, parseOptionalWorkspaceId(rawWidInput));
  if (targetWorkspaceIds.length === 1) return await runForWorkspace(targetWorkspaceIds[0]);
  const results = [];
  for (const wid of targetWorkspaceIds) {
    if (signal?.aborted) break;
    results.push({ workspace_id: wid, result: await runForWorkspace(wid) });
  }
  return { ok: true, workspace_ids: targetWorkspaceIds, results };
}

function summarizeRunConsolidationStatus(runRow, { shardsTotal, shardsCompleted, shardsFailed, anyRateLimited, totalScrolled, verifiedWinners, goldenCount }) {
  if (runRow.cancel_requested_at || runRow.status === 'cancelled') {
    return {
      finalStatus: 'cancelled',
      stopReason: 'operator_cancelled',
      finalDetail: `Fleet run cancelled (${shardsCompleted}/${shardsTotal} shards completed, ${verifiedWinners} winners saved).`
    };
  }
  if (shardsCompleted === 0) {
    return {
      finalStatus: 'failed',
      stopReason: shardsFailed > 0 ? 'all_shards_failed' : 'zero_shards_completed',
      finalDetail: shardsFailed > 0
        ? `Fleet run failed across ${shardsFailed}/${shardsTotal} shards.`
        : `Fleet run failed (0/${shardsTotal} shards completed).`
    };
  }
  if (anyRateLimited) {
    return {
      finalStatus: 'partial_rate_limited',
      stopReason: 'pinterest_rate_limit_circuit_open',
      finalDetail: `Fleet finished with rate-limit salvage (${shardsCompleted}/${shardsTotal} shards, ${totalScrolled} scrolled -> ${verifiedWinners} winners).`
    };
  }
  if (shardsFailed > 0 || shardsCompleted < shardsTotal) {
    return {
      finalStatus: 'partial',
      stopReason: shardsFailed > 0 ? 'partial_shard_failures' : 'incomplete_shards',
      finalDetail: `Fleet finished partially (${shardsCompleted}/${shardsTotal} shards completed, ${shardsFailed} failed, ${verifiedWinners} winners).`
    };
  }
  return {
    finalStatus: 'completed',
    stopReason: null,
    finalDetail: `Fleet completed (${shardsCompleted}/${shardsTotal} shards, ${totalScrolled} scrolled -> ${verifiedWinners} winners, ${goldenCount} golden).`
  };
}

/**
 * Stage 2: Consolidates DB-backed Fleet runs (final status & authoritative counts)
 * + Executive Telemetry Summary backed by `workspace_newborn_pins`.
 */
export async function runNewbornFleetConsolidate({ sql, parsedArgs = null, env = process.env, nowMs = Date.now() }) {
  const stepSummaryPath = env?.GITHUB_STEP_SUMMARY || null;
  const runId = parsedArgs?.runId ?? parsePositiveInt(env?.NEWBORN_RUN_ID ?? env?.RUN_ID);
  const requestedWid = parseOptionalWorkspaceId(resolveRawWorkspaceInput(parsedArgs, env));
  let wid = requestedWid;
  let consolidatedRun = null;

  if (runId && sql && typeof sql === 'function') {
    const [runRow] = await sql`
      SELECT
        id, workspace_id, folder_id, run_type, status, cancel_requested_at, shards_total, shards_completed, shards_failed,
        seed_queries, selected_keywords, surfaces_used, telemetry, candidates_discovered, candidates_qualified, golden_pins_count, rookie_creators_count
      FROM newborn_runs
      WHERE id = ${runId}
      LIMIT 1;
    `;
    if (runRow) {
      wid = parsePositiveInt(runRow.workspace_id) || wid;
      if (wid === null) {
        throw new RangeError(`newborn_runs #${runId} has missing/invalid workspace_id; refusing to default to workspace 1.`);
      }
      const existingTelemetry = isPlainObject(runRow.telemetry) ? runRow.telemetry : {};
      const shardsMap = isPlainObject(existingTelemetry.shards) ? existingTelemetry.shards : {};
      const shardEntries = Object.values(shardsMap).filter(isPlainObject);

      const totals = { scrolled_pins: 0, matched_repins: 0, db_pre_hydrated: 0, hydrated_pins: 0, dismissed_skipped: 0, already_known_skipped: 0, net_new_pins: 0 };
      let anyRateLimited = false;
      const mergedSurfacesSet = new Set((Array.isArray(runRow.surfaces_used) ? runRow.surfaces_used : []).map((s) => String(s || '').trim()).filter(Boolean));
      for (const s of shardEntries) {
        for (const k of Object.keys(totals)) totals[k] += Number(s[k] || 0);
        if (s.status === 'partial_rate_limited') anyRateLimited = true;
        for (const surf of (Array.isArray(s.surfaces_used) ? s.surfaces_used : [])) {
          const cleanSurf = String(surf || '').trim();
          if (cleanSurf) mergedSurfacesSet.add(cleanSurf);
        }
      }
      const mergedSurfaces = Array.from(mergedSurfacesSet);
      if (shardEntries.length === 0) totals.scrolled_pins = Number(runRow.candidates_discovered || 0);

      const [authCounts] = await sql`
        SELECT
          COUNT(*) FILTER (WHERE rc.qualified_in_run = TRUE AND COALESCE(wnp.stage, 'discovered') <> 'discarded')::int AS verified_winners,
          COUNT(*) FILTER (WHERE rc.qualified_in_run = TRUE AND COALESCE(wnp.stage, 'discovered') <> 'discarded' AND wnp.is_golden_pin = TRUE)::int AS golden_pins_count,
          COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(COALESCE(wnp.metadata->>'effective_creator_username', ump.origin_creator_username, ump.pinner_username, ump.creator_username, ''))), ''), rc.pin_id)) FILTER (WHERE rc.qualified_in_run = TRUE AND COALESCE(wnp.stage, 'discovered') <> 'discarded' AND wnp.is_rookie_outlier = TRUE)::int AS rookie_creators_count,
          COUNT(*) FILTER (WHERE wnp.first_run_id = ${runId} AND COALESCE(wnp.stage, 'discovered') <> 'discarded')::int AS db_net_new_pins
        FROM newborn_run_candidates rc
        LEFT JOIN workspace_newborn_pins wnp ON wnp.workspace_id = rc.workspace_id AND wnp.pin_id = rc.pin_id
        LEFT JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
        WHERE rc.run_id = ${runId} AND rc.workspace_id = ${wid};
      `;
      const verifiedWinners = Number(authCounts?.verified_winners ?? runRow.candidates_qualified ?? 0);
      const goldenCount = Number(authCounts?.golden_pins_count ?? runRow.golden_pins_count ?? 0);
      const rookieCreatorsCount = Number(authCounts?.rookie_creators_count ?? runRow.rookie_creators_count ?? 0);
      const effectiveNetNewPins = Number(authCounts?.db_net_new_pins ?? totals.net_new_pins);
      const shardsTotal = Math.max(1, Number(runRow.shards_total) || shardEntries.length || 1);
      const shardsCompleted = Number(runRow.shards_completed || 0);
      const shardsFailed = Number(runRow.shards_failed || 0);

      const { finalStatus, stopReason, finalDetail } = summarizeRunConsolidationStatus(runRow, {
        shardsTotal, shardsCompleted, shardsFailed, anyRateLimited,
        totalScrolled: totals.scrolled_pins, verifiedWinners, goldenCount
      });
      const mergedTelemetry = {
        ...existingTelemetry,
        stop_reason: stopReason,
        rookie_creators_count: rookieCreatorsCount,
        net_new_pins_count: effectiveNetNewPins,
        funnel: { ...(existingTelemetry.funnel || {}), ...totals, verified_winners: verifiedWinners, net_new_pins: effectiveNetNewPins },
        consolidated_at: new Date(nowMs).toISOString()
      };

      await sql`
        UPDATE newborn_runs
        SET status = ${finalStatus}, progress_stage = ${finalStatus}, progress_detail = ${finalDetail}, progress_pct = 100,
            candidates_discovered = ${totals.scrolled_pins}, candidates_qualified = ${verifiedWinners},
            golden_pins_count = ${goldenCount}, rookie_creators_count = ${rookieCreatorsCount},
            surfaces_used = ${jsonbParam(sql, mergedSurfaces)}, telemetry = ${jsonbParam(sql, mergedTelemetry)}, completed_at = NOW()
        WHERE id = ${runId};
      `;

      const runTypeNorm = String(runRow.run_type || 'discovery').toLowerCase();
      if (finalStatus !== 'failed' && finalStatus !== 'cancelled' && (runTypeNorm === 'discovery' || runTypeNorm === 'scheduled_rehunt')) {
        const cadenceQueries = Array.isArray(runRow.selected_keywords) && runRow.selected_keywords.length > 0
          ? runRow.selected_keywords
          : (Array.isArray(runRow.seed_queries) ? runRow.seed_queries : []);
        await advanceNewbornCadenceAfterRun(sql, {
          workspaceId: wid, folderId: runRow.folder_id ?? null, seedQueries: cadenceQueries, netNewPinsCount: effectiveNetNewPins, nowMs
        }).catch((cadenceErr) => {
          if (isFatalPgSqlError(cadenceErr)) throw cadenceErr;
          console.warn('[newborn-fleet-consolidate] advanceNewbornCadenceAfterRun warning:', redactSecrets(cadenceErr?.message || String(cadenceErr)));
        });
      }
      await stampAutomationRunTimestamp(sql, 'discovery', new Date(nowMs).toISOString(), { workspaceId: wid })
        .catch((stampErr) => {
          if (isFatalPgSqlError(stampErr)) throw stampErr;
          console.warn('[newborn-fleet-consolidate] stampAutomationRunTimestamp warning:', redactSecrets(stampErr?.message || String(stampErr)));
        });
      await invalidateWorkspaceEdgeCache(wid, 'newborn');

      consolidatedRun = {
        run_id: runId, status: finalStatus, stop_reason: stopReason,
        shards_total: shardsTotal, shards_completed: shardsCompleted, shards_failed: shardsFailed,
        scrolled_pins: totals.scrolled_pins, db_pre_hydrated: totals.db_pre_hydrated, hydrated_pins: totals.hydrated_pins,
        verified_winners: verifiedWinners, golden_pins_count: goldenCount, rookie_creators_count: rookieCreatorsCount,
        net_new_pins: effectiveNetNewPins, surfaces_used: mergedSurfaces
      };
    }
  }

  const summaryWorkspaceIds = (wid !== null && (consolidatedRun || requestedWid !== null))
    ? [wid]
    : await resolveActiveWorkspaceIds(sql, null);
  const overviews = [];
  for (const wsId of summaryWorkspaceIds) {
    overviews.push({ workspace_id: wsId, overview: await getNewbornOverview(sql, env, { workspaceId: wsId, includeHighlights: true }) });
  }
  const overview = overviews[0]?.overview || { counts: {}, cookie_status: {}, crossover_highlights: [] };
  const c = overview.counts || {};

  let md = '## Newborn Breakout Hunter — Executive Telemetry Summary\n\n';
  if (consolidatedRun) {
    md += `### Consolidated Fleet Run #${consolidatedRun.run_id}\n\n`
      + `- **Final Status**: \`${consolidatedRun.status}\` (Shards: **${consolidatedRun.shards_completed}/${consolidatedRun.shards_total}** ok, **${consolidatedRun.shards_failed}** failed)\n`
      + `- **Funnel**: **${consolidatedRun.scrolled_pins}** scrolled -> **${consolidatedRun.verified_winners}** winners (**${consolidatedRun.golden_pins_count}** golden, **${consolidatedRun.net_new_pins || 0}** net-new)\n\n`;
  }
  md += renderMarkdownTable(
    ['Metric', 'Count / Status'],
    [
      ['**Staged Candidates**', `**${c.total_candidates || 0}** (Daily Catch: **${c.daily_catch_count || 0}**)`],
      ['**Golden Pins**', `**${c.golden_pins_count || 0}** (Avg Score: \`${c.avg_golden_score || 0}\`)`],
      ['**Linkless Vacuums**', `**${c.linkless_vacuum_count || 0}**`],
      ['**Watchlist / Promoted**', `**${c.watchlist_count || 0}** / **${c.promoted_count || 0}**`],
      ['**Daily Velocity Anchors**', `**${c.active_daily_anchors_count || 0}**`],
      ['**Cookie Zone**', `\`${overview.cookie_status?.zone_routing_mode || 'guest_zero_cookie_fallback'}\``]
    ],
    ['left', 'center']
  ) + '\n';
  if (Array.isArray(overview.crossover_highlights) && overview.crossover_highlights.length > 0) {
    md += '### Top Semantic Crossover Clusters (Opaque IDs)\n\n' + renderMarkdownTable(
      ['Cluster', 'Conviction', 'Pins', 'Golden', 'Linkless %', 'Avg Repin/d'],
      overview.crossover_highlights.slice(0, 8).map((cl, idx) => [
        `\`${cl.id ? `Cluster #${cl.id}` : `Cluster #${idx + 1}`}\``,
        `**${cl.conviction_score}**`, cl.pin_count, cl.golden_pin_count, `${cl.linkless_share_pct}%`, `+${cl.avg_repin_per_day}/d`
      ]),
      ['left', 'center', 'center', 'center', 'center', 'center']
    ) + '\n';
  }
  appendStepSummary(md, stepSummaryPath);
  if (overviews.length > 1) {
    return { ...overview, workspace_ids: summaryWorkspaceIds, workspaces: overviews, ...(consolidatedRun ? { consolidated_run: consolidatedRun } : {}) };
  }
  return consolidatedRun ? { ...overview, consolidated_run: consolidatedRun } : overview;
}
