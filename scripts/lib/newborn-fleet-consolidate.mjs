/**
 * scripts/lib/newborn-fleet-consolidate.mjs
 *
 * Stage 2 Newborn Fleet Run Consolidator & Executive Telemetry Summary (`< 270 LOC`).
 * Extracted from `newborn-fleet-worker.mjs` so both modules stay comfortably `< 300 LOC`.
 */

import { invalidateWorkspaceEdgeCache } from '../../src/http/security-and-response.mjs';
import { jsonbParam } from '../../src/db/client.mjs';
import { stampAutomationRunTimestamp } from '../../src/modules/newborn/settings.mjs';
import { advanceNewbornCadenceAfterRun } from '../../src/modules/newborn/cadence-store.mjs';
import { getNewbornOverview } from '../../src/modules/newborn/queries.mjs';
import { appendStepSummary } from './fleet-runner.mjs';
import {
  parsePositiveInt,
  parseOptionalWorkspaceId,
  resolveActiveWorkspaceIds
} from './newborn-fleet-dispatch.mjs';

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
  let wid = requestedWid;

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
      const existingTelemetry = runRow.telemetry && typeof runRow.telemetry === 'object' ? runRow.telemetry : {};
      const shardsMap = existingTelemetry.shards && typeof existingTelemetry.shards === 'object'
        ? existingTelemetry.shards
        : {};
      const shardEntries = Object.values(shardsMap).filter((s) => s && typeof s === 'object');

      let totalScrolled = 0;
      let totalMatchedRepins = 0;
      let totalDbPreHydrated = 0;
      let totalHydrated = 0;
      let totalDismissedSkipped = 0;
      let totalAlreadyKnownSkipped = 0;
      let totalNetNewPins = 0;
      let anyRateLimited = false;
      const mergedSurfacesSet = new Set(
        (Array.isArray(runRow.surfaces_used) ? runRow.surfaces_used : [])
          .map((s) => String(s || '').trim())
          .filter(Boolean)
      );
      for (const s of shardEntries) {
        totalScrolled += Number(s.scrolled_pins || 0);
        totalMatchedRepins += Number(s.matched_repins || 0);
        totalDbPreHydrated += Number(s.db_pre_hydrated || 0);
        totalHydrated += Number(s.hydrated_pins || 0);
        totalDismissedSkipped += Number(s.dismissed_skipped || 0);
        totalAlreadyKnownSkipped += Number(s.already_known_skipped || 0);
        totalNetNewPins += Number(s.net_new_pins || 0);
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
          COUNT(*) FILTER (WHERE rc.qualified_in_run = TRUE AND COALESCE(wnp.stage, 'discovered') <> 'discarded')::int AS verified_winners,
          COUNT(*) FILTER (WHERE rc.qualified_in_run = TRUE AND COALESCE(wnp.stage, 'discovered') <> 'discarded' AND wnp.is_golden_pin = TRUE)::int AS golden_pins_count,
          COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(COALESCE(wnp.metadata->>'effective_creator_username', ump.origin_creator_username, ump.pinner_username, ump.creator_username, ''))), ''), rc.pin_id)) FILTER (WHERE rc.qualified_in_run = TRUE AND COALESCE(wnp.stage, 'discovered') <> 'discarded' AND wnp.is_rookie_outlier = TRUE)::int AS rookie_creators_count,
          COUNT(*) FILTER (WHERE wnp.first_run_id = ${runId} AND COALESCE(wnp.stage, 'discovered') <> 'discarded')::int AS db_net_new_pins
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
      const rookieCreatorsCount = authCounts?.rookie_creators_count !== null && authCounts?.rookie_creators_count !== undefined
        ? Number(authCounts.rookie_creators_count)
        : Number(runRow.rookie_creators_count || 0);
      const effectiveNetNewPins = authCounts?.db_net_new_pins !== null && authCounts?.db_net_new_pins !== undefined
        ? Number(authCounts.db_net_new_pins)
        : totalNetNewPins;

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
        rookie_creators_count: rookieCreatorsCount,
        net_new_pins_count: effectiveNetNewPins,
        funnel: {
          ...(existingTelemetry.funnel || {}),
          scrolled_pins: totalScrolled,
          dismissed_skipped: totalDismissedSkipped,
          already_known_skipped: totalAlreadyKnownSkipped,
          matched_repins: totalMatchedRepins,
          db_pre_hydrated: totalDbPreHydrated,
          hydrated_pins: totalHydrated,
          verified_winners: verifiedWinners,
          net_new_pins: effectiveNetNewPins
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
          rookie_creators_count = ${rookieCreatorsCount},
          surfaces_used = ${jsonbParam(sql, mergedSurfaces)},
          telemetry = ${jsonbParam(sql, mergedTelemetry)},
          completed_at = NOW()
        WHERE id = ${runId};
      `;

      const runTypeNorm = String(runRow.run_type || 'discovery').toLowerCase();
      if (finalStatus !== 'failed' && finalStatus !== 'cancelled' && (runTypeNorm === 'discovery' || runTypeNorm === 'scheduled_rehunt')) {
        const cadenceQueries = Array.isArray(runRow.selected_keywords) && runRow.selected_keywords.length > 0
          ? runRow.selected_keywords
          : (Array.isArray(runRow.seed_queries) ? runRow.seed_queries : []);
        await advanceNewbornCadenceAfterRun(sql, {
          workspaceId: wid,
          folderId: runRow.folder_id ?? null,
          seedQueries: cadenceQueries,
          netNewPinsCount: effectiveNetNewPins,
          nowMs
        }).catch((cadenceErr) => {
          console.warn('[newborn-fleet-consolidate] advanceNewbornCadenceAfterRun warning:', cadenceErr?.message || String(cadenceErr));
        });
      }

      await stampAutomationRunTimestamp(sql, 'discovery', new Date(nowMs).toISOString(), { workspaceId: wid }).catch((stampErr) => {
        console.warn('[newborn-fleet-consolidate] stampAutomationRunTimestamp warning:', stampErr?.message || String(stampErr));
      });
      await invalidateWorkspaceEdgeCache(wid, 'newborn');

      consolidatedRun = {
        run_id: runId,
        status: finalStatus,
        stop_reason: stopReason,
        shards_total: shardsTotal,
        shards_completed: shardsCompleted,
        shards_failed: shardsFailed,
        scrolled_pins: totalScrolled,
        db_pre_hydrated: totalDbPreHydrated,
        hydrated_pins: totalHydrated,
        verified_winners: verifiedWinners,
        golden_pins_count: goldenCount,
        rookie_creators_count: rookieCreatorsCount,
        net_new_pins: effectiveNetNewPins,
        surfaces_used: mergedSurfaces
      };
    }
  }

  const summaryWorkspaceIds = (wid !== null && (consolidatedRun || requestedWid !== null))
    ? [wid]
    : await resolveActiveWorkspaceIds(sql, null);
  const overviews = [];
  for (const wsId of summaryWorkspaceIds) {
    overviews.push({
      workspace_id: wsId,
      overview: await getNewbornOverview(sql, env, { workspaceId: wsId, includeHighlights: true })
    });
  }
  const overview = overviews[0]?.overview || { counts: {}, cookie_status: {}, crossover_highlights: [] };
  const c = overview.counts || {};

  const mdLines = ['## Newborn Breakout Hunter — Executive Telemetry Summary', ''];
  if (consolidatedRun) {
    mdLines.push(
      `### Consolidated Fleet Run #${consolidatedRun.run_id}`, '',
      `- **Final Status**: \`${consolidatedRun.status}\` (Shards: **${consolidatedRun.shards_completed}/${consolidatedRun.shards_total}** ok, **${consolidatedRun.shards_failed}** failed)`,
      `- **Funnel**: **${consolidatedRun.scrolled_pins}** scrolled -> **${consolidatedRun.verified_winners}** winners (**${consolidatedRun.golden_pins_count}** golden, **${consolidatedRun.net_new_pins || 0}** net-new)`, ''
    );
  }
  mdLines.push(
    '| Metric | Count / Status |', '| :--- | :---: |',
    `| **Staged Candidates** | **${c.total_candidates || 0}** (Daily Catch: **${c.daily_catch_count || 0}**) |`,
    `| **Golden Pins** | **${c.golden_pins_count || 0}** (Avg Score: \`${c.avg_golden_score || 0}\`) |`,
    `| **Linkless Vacuums** | **${c.linkless_vacuum_count || 0}** |`,
    `| **Watchlist / Promoted** | **${c.watchlist_count || 0}** / **${c.promoted_count || 0}** |`,
    `| **Daily Velocity Anchors** | **${c.active_daily_anchors_count || 0}** |`,
    `| **Cookie Zone** | \`${overview.cookie_status?.zone_routing_mode || 'guest_zero_cookie_fallback'}\` |`, ''
  );
  if (Array.isArray(overview.crossover_highlights) && overview.crossover_highlights.length > 0) {
    mdLines.push('### Top Semantic Crossover Clusters (Opaque IDs)', '', '| Cluster | Conviction | Pins | Golden | Linkless % | Avg Repin/d |', '| :--- | :---: | :---: | :---: | :---: | :---: |');
    overview.crossover_highlights.slice(0, 8).forEach((cl, idx) => {
      mdLines.push(`| \`${cl.id ? `Cluster #${cl.id}` : `Cluster #${idx + 1}`}\` | **${cl.conviction_score}** | ${cl.pin_count} | ${cl.golden_pin_count} | ${cl.linkless_share_pct}% | +${cl.avg_repin_per_day}/d |`);
    });
    mdLines.push('');
  }
  appendStepSummary(`${mdLines.join('\n')}\n`, stepSummaryPath);
  if (overviews.length > 1) {
    return { ...overview, workspace_ids: summaryWorkspaceIds, workspaces: overviews, ...(consolidatedRun ? { consolidated_run: consolidatedRun } : {}) };
  }
  return consolidatedRun ? { ...overview, consolidated_run: consolidatedRun } : overview;
}
