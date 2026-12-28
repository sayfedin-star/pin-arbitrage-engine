/**
 * src/modules/newborn/harvester-pipeline.mjs
 *
 * Multi-Surface Newborn Discovery Harvester Orchestrator (`< 240 LOC`).
 * Resolves settings, cookie routing, run lifecycle, 4-keyword chunked checkpointing
 * (`./harvester-chunk-executor.mjs`), and run telemetry finalization (`./harvester-finalize.mjs`).
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import { CANONICAL_NEWBORN_RUN_TYPES, VALID_NEWBORN_RUN_TYPES } from '../../lib/fleet-lane-budget.mjs';
import { WORKSPACE_OPERATIONAL_DEFAULTS } from '../workspaces/settings-helpers.mjs';
import { NewbornCookieRouter } from './cookie-router.mjs';
import { resolveEffectiveNewbornSettings, resolveNewbornRawCookie } from './settings.mjs';
import { getWorkspaceSettingsBundle, resolveVerifiedFolder } from '../workspaces/context.mjs';
import { loadWorkspaceCookiePool } from '../workspaces/cookie-pool.mjs';
import { createShardCookiePoolSession } from '../workspaces/auth-session-guard.mjs';
import { applyWorkspaceExtractionTargetsToSettings } from './harvester-db.mjs';
import {
  resolveChunkSize,
  resolveWorkerWallClockBudgetMs,
  executeHarvestChunks
} from './harvester-chunk-executor.mjs';
import { finalizeHarvestPipeline, recordHarvestPipelineFailure } from './harvester-finalize.mjs';
import { inMemoryRunProgressCache, setInMemoryRunProgress } from './run-queue-state.mjs';
import { invalidateNewbornRunCache } from './run-read-cache.mjs';

const DB_STAGE_CHECKPOINT_INTERVAL_MS = 30_000;
const REMOTE_FLEET_CHECKPOINT_INTERVAL_MS = 12_000;
const REMOTE_FLEET_CHECKPOINT_PCT_DELTA = 15;

/**
 * Executes the complete Multi-Surface Newborn Discovery + Chunked Hydration + Staging Pipeline.
 */
export async function executeNewbornHarvestPipeline(sql, options = {}) {
  const {
    seedQueries = [], seedPinIds = [], seedBoards = [], folderId = null,
    clusterId = null, workspaceId = null, existingRunId = null, settingsOverrides = null,
    sourceKeywordId = null, rootSeedQuery = null,
    rawCookieOverride = null, routerOptions = {}, leaseMode = 'fleet', leaseOptions = {}, runType: rawRunType = 'discovery',
    nowMs = Date.now(), signal = null, shardMode = false,
    shardIndex = 0, shardTotal = 1, onProgress = null, onAutoPromotePins = null,
    wsSettings: preloadedWsSettings = null, resolvedCookie: preloadedResolvedCookie = null,
    preloadedRow = undefined, verifiedFolder = null,
    stage0Pivots = null, keywordPayloads = null, workItemsManaged = false, deferKeywordCompletion = false
  } = options;

  const effectiveEnv = options.env || routerOptions.env || {};
  const runType = VALID_NEWBORN_RUN_TYPES.has(String(rawRunType || '').trim()) ? String(rawRunType).trim() : CANONICAL_NEWBORN_RUN_TYPES[0];
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const isShardMode = Boolean(shardMode);
  const isRemoteFleetRun = !isShardMode && options.leaseMode === 'fleet';
  const isLocalNonShard = !isShardMode && !isRemoteFleetRun;
  const numericShardIndex = Math.max(0, Number(shardIndex) || 0);
  const rawShardTotal = options.shardTotal !== undefined
    ? shardTotal
    : (effectiveEnv?.SHARD_TOTAL ?? effectiveEnv?.WORKER_TOTAL ?? 1);
  const numericShardTotal = Math.max(1, Math.trunc(Number(rawShardTotal) || 1));
  const rawFleetPacing = options.fleetPacing !== undefined ? options.fleetPacing : routerOptions?.fleetPacing;
  const resolvedFleetPacing = rawFleetPacing !== undefined
    ? (rawFleetPacing && typeof rawFleetPacing === 'object' && rawFleetPacing.activeShards === undefined && numericShardTotal > 1
        ? { ...rawFleetPacing, activeShards: numericShardTotal }
        : rawFleetPacing)
    : ((isShardMode || numericShardTotal > 1)
        ? { enabled: true, activeShards: numericShardTotal, safeRpsPerCookie: 2.0 }
        : null);
  const numericFolderId = folderId != null && Number(folderId) > 0 ? Number(folderId) : null;
  const numericClusterId = clusterId != null && Number(clusterId) > 0 ? Number(clusterId) : null;
  const numericSourceKeywordId = sourceKeywordId != null && Number.isInteger(Number(sourceKeywordId)) && Number(sourceKeywordId) > 0 ? Number(sourceKeywordId) : null;

  const hasCookieOverride = rawCookieOverride !== null && rawCookieOverride !== undefined;
  const needCookieEnc = !hasCookieOverride && !preloadedResolvedCookie;
  const needBundle = Boolean(
    sql && typeof sql === 'function' &&
    (!preloadedWsSettings || needCookieEnc || preloadedRow === undefined)
  );
  let bundle = null;
  if (needBundle) {
    bundle = await getWorkspaceSettingsBundle(sql, wid, {
      includeNewborn: preloadedRow === undefined,
      includeCookieEnc: needCookieEnc,
      env: effectiveEnv
    }).catch((err) => {
      console.error('[newborn/harvester] getWorkspaceSettings DB error:', redactSecrets(err?.message || String(err)));
      throw err;
    });
  }

  const effectivePreloadedRow = preloadedRow !== undefined ? preloadedRow : bundle?.newbornSettings;
  const { settings } = await resolveEffectiveNewbornSettings(sql, {
    overrides: settingsOverrides,
    workspaceId: wid,
    preloadedRow: effectivePreloadedRow
  });

  const wsSettings = preloadedWsSettings || bundle?.wsSettings || null;
  let folderPinGraphRules = {};
  if (sql && typeof sql === 'function') {
    if (wsSettings && wsSettings.updated_at) {
      applyWorkspaceExtractionTargetsToSettings(settings, wsSettings, settingsOverrides, {
        hasCustomProfile: false
      });
    }
    if (numericFolderId !== null) {
      let folderRow = null;
      if (
        verifiedFolder &&
        typeof verifiedFolder === 'object' &&
        Number(verifiedFolder.id) === numericFolderId &&
        Number(verifiedFolder.workspace_id) === wid
      ) {
        folderRow = await resolveVerifiedFolder(sql, numericFolderId, wid, verifiedFolder);
      } else {
        const fRows = await sql`SELECT pin_graph_rules, newborn_crawl_enabled, metadata FROM keyword_folders WHERE id = ${numericFolderId} AND workspace_id = ${wid} LIMIT 1;`;
        folderRow = fRows?.[0] || null;
      }
      if (folderRow && isNewbornFolderPaused(folderRow)) {
        const isDisabled = folderRow.newborn_crawl_enabled === false;
        const err = new Error(
          isDisabled
            ? `Newborn discovery crawling is disabled for campaign folder ${numericFolderId}.`
            : `Crawling is paused or fleet ingestion is blocked for campaign folder ${numericFolderId}.`
        );
        err.status = 409;
        err.code = isDisabled ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED';
        throw err;
      }
      if (folderRow?.pin_graph_rules && typeof folderRow.pin_graph_rules === 'object') {
        folderPinGraphRules = folderRow.pin_graph_rules;
      }
    }
  }

  const resolveRootPin = Boolean(settings.qualification?.resolve_root_pin === true);
  const effectiveGuestOnly = typeof settingsOverrides?.discovery?.guest_only_discovery === 'boolean'
    ? settingsOverrides.discovery.guest_only_discovery
    : (typeof wsSettings?.guest_only_discovery === 'boolean'
        ? wsSettings.guest_only_discovery
        : Boolean(settings.discovery?.guest_only_discovery === true));
  const resolvedCookie = effectiveGuestOnly
    ? { cookieId: null, rawCookie: '', source: 'guest_only_mode' }
    : (hasCookieOverride
      ? { cookieId: null, rawCookie: String(rawCookieOverride).trim(), source: 'override' }
      : await resolveNewbornRawCookie(sql, effectiveEnv, {
          workspaceId: wid,
          resolvedCookie: preloadedResolvedCookie || bundle?.resolvedCookie || null
        }));

  let poolSession = routerOptions?.poolSession || null;
  if (!poolSession && !effectiveGuestOnly && !hasCookieOverride && typeof sql === 'function') {
    const loadedPool = await loadWorkspaceCookiePool(sql, wid, { env: effectiveEnv, enabledOnly: true }).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      return null;
    });
    if (loadedPool && Array.isArray(loadedPool.cookies) && loadedPool.cookies.length > 0) {
      poolSession = createShardCookiePoolSession({
        sql,
        workspaceId: wid,
        cookies: loadedPool.cookies,
        shardIndex: numericShardIndex,
        authLane: routerOptions?.authLane || 'newborn_hunt',
        ...(resolvedFleetPacing ? { fleetPacing: resolvedFleetPacing } : {}),
        ...(routerOptions?.guardTtlMs !== undefined ? { guardTtlMs: routerOptions.guardTtlMs } : {}),
        ...(typeof routerOptions?.sleepImpl === 'function' ? { sleepImpl: routerOptions.sleepImpl } : {}),
        ...(typeof routerOptions?.nowFn === 'function' ? { nowFn: routerOptions.nowFn } : {}),
        ...(typeof routerOptions?.randomFn === 'function' ? { randomFn: routerOptions.randomFn } : {})
      });
    }
  }

  const router = new NewbornCookieRouter({
    ...routerOptions,
    env: routerOptions?.env ?? effectiveEnv,
    poolSession,
    shardIndex: numericShardIndex,
    shardTotal: numericShardTotal,
    ...(resolvedFleetPacing !== undefined ? { fleetPacing: resolvedFleetPacing } : {}),
    cookieId: effectiveGuestOnly ? null : (resolvedCookie.cookieId ?? null),
    rawCookie: effectiveGuestOnly ? '' : resolvedCookie.rawCookie,
    sql,
    workspaceId: wid,
    cookieSource: effectiveGuestOnly ? 'guest_only_mode' : (resolvedCookie.source || '')
  });

  const cleanSeeds = Array.from(new Set((Array.isArray(seedQueries) ? seedQueries : [seedQueries]).map((q) => String(q || '').trim().toLowerCase()).filter(Boolean)));
  const cleanSeedBoards = Array.isArray(seedBoards) ? seedBoards.filter((sb) => sb && (sb.board_id || sb.clean_path || sb.url)) : [];
  const cleanSeedPinIds = Array.from(new Set((Array.isArray(seedPinIds) ? seedPinIds : [seedPinIds]).map((id) => String(id || '').trim()).filter(Boolean)));
  const hasExplicitSeeds = cleanSeeds.length > 0 || cleanSeedBoards.length > 0 || cleanSeedPinIds.length > 0;

  let resolvedRootSeedQuery = typeof rootSeedQuery === 'string' && rootSeedQuery.trim()
    ? rootSeedQuery.trim().toLowerCase()
    : (cleanSeeds.length === 1 ? cleanSeeds[0] : null);
  if (!resolvedRootSeedQuery && numericClusterId !== null && sql && typeof sql === 'function') {
    const clusterSeedRows = await sql`
      SELECT seed_keyword FROM newborn_keyword_clusters
      WHERE id = ${numericClusterId} AND workspace_id = ${wid}
      LIMIT 1;
    `.catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn('[newborn/harvester] cluster root seed lookup warning:', redactSecrets(err?.message || String(err)));
      return [];
    });
    const clusterSeed = String(clusterSeedRows?.[0]?.seed_keyword || '').trim().toLowerCase();
    if (clusterSeed) resolvedRootSeedQuery = clusterSeed;
  }

  let runRowId = existingRunId != null && Number(existingRunId) > 0 ? Number(existingRunId) : null;
  if (sql && typeof sql === 'function' && runRowId === null && !isShardMode) {
    try {
      const [insertedRun] = await sql`
        INSERT INTO newborn_runs (
          run_type, status, progress_stage, progress_detail, progress_pct,
          folder_id, cluster_id, workspace_id, seed_queries, cookie_mode, started_at
        )
        VALUES (
          ${runType}, 'running', 'harvesting', '1. Harvesting search & fresh boards...', 10,
          ${numericFolderId}, ${numericClusterId}, ${wid},
          ${jsonbParam(sql, cleanSeeds)}, ${router.effectiveMode}, NOW()
        )
        RETURNING id;
      `;
      runRowId = insertedRun?.id ? Number(insertedRun.id) : null;
      if (runRowId !== null) invalidateNewbornRunCache(runRowId, wid);
    } catch (err) {
      console.error('[newborn/harvester] Failed to insert newborn_runs row:', redactSecrets(err?.message || String(err)));
      throw err;
    }
  }

  const funnel = {
    scrolled_pins: 0, dismissed_skipped: 0, already_known_skipped: 0, matched_repins: 0,
    db_pre_hydrated: 0, hydrated_pins: 0, board_repins_unwrapped: 0, verified_winners: 0,
    boards_scanned: 0, pages_scrolled: 0
  };
  const state = {
    runIdeaPage: null, stopReason: null, salvageTriggered: false, cancelledTriggered: Boolean(signal?.aborted),
    budgetExceeded: false, partialTimeout: false, hydrationRateLimitedGlobal: false,
    dbPreHydratedCount: 0, dismissedSkippedCount: 0, alreadyKnownSkippedCount: 0
  };
  const ownsInMemoryProgress = isLocalNonShard && runRowId !== null && !inMemoryRunProgressCache.has(runRowId);
  const wallClockNow = typeof options.wallClockNow === 'function' ? options.wallClockNow : Date.now;
  let lastDbProgressWriteMs = isRemoteFleetRun ? 0 : wallClockNow();
  let lastDbProgressStage = existingRunId !== null ? 'queued' : 'harvesting';
  let lastDbProgressPct = existingRunId !== null ? 5 : 10;

  const reportProgress = async (stage, detail, pct, counters = null) => {
    const clampedPct = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    if (counters && typeof counters === 'object') {
      if (counters.scrolled_pins !== undefined) funnel.scrolled_pins = Number(counters.scrolled_pins) || 0;
      if (counters.matched_repins !== undefined) funnel.matched_repins = Number(counters.matched_repins) || 0;
      if (counters.hydrated_pins !== undefined) funnel.hydrated_pins = Number(counters.hydrated_pins) || 0;
      if (counters.verified_winners !== undefined) funnel.verified_winners = Number(counters.verified_winners) || 0;
    }
    if (isLocalNonShard && runRowId !== null && (ownsInMemoryProgress || typeof onProgress !== 'function')) {
      setInMemoryRunProgress(runRowId, {
        id: runRowId,
        workspace_id: wid,
        run_type: runType,
        execution_mode: 'direct',
        status: 'running',
        progress_stage: stage,
        progress_detail: detail,
        progress_pct: clampedPct,
        cookie_mode: router.effectiveMode,
        ...(counters?.candidates_discovered !== undefined ? { candidates_discovered: counters.candidates_discovered } : {}),
        ...(counters?.candidates_qualified !== undefined ? { candidates_qualified: counters.candidates_qualified } : {}),
        ...(counters?.golden_pins_count !== undefined ? { golden_pins_count: counters.golden_pins_count } : {}),
        telemetry: { funnel: { ...funnel }, ...(state.runIdeaPage ? { idea_page: state.runIdeaPage } : {}) }
      });
    }
    if (typeof onProgress === 'function') {
      try {
        onProgress({ stage, detail, pct: clampedPct, counters, funnel: { ...funnel }, idea_page: state.runIdeaPage, cookie_mode: router.effectiveMode });
      } catch (_) {}
    }
    if (sql && typeof sql === 'function' && runRowId !== null && !isShardMode) {
      const nowTick = wallClockNow();
      const isTerminal = stage === 'completed' || stage === 'partial' || stage === 'partial_rate_limited' || stage === 'cancelled' || stage === 'failed';
      if (isTerminal) return;
      const stageChanged = stage !== lastDbProgressStage;
      if (isRemoteFleetRun) {
        const pctDelta = Math.abs(clampedPct - lastDbProgressPct);
        const intervalElapsed = lastDbProgressWriteMs === 0 || (nowTick - lastDbProgressWriteMs) >= REMOTE_FLEET_CHECKPOINT_INTERVAL_MS;
        if (!intervalElapsed || (!stageChanged && pctDelta < REMOTE_FLEET_CHECKPOINT_PCT_DELTA)) return;
      } else {
        const isPreFinalize = stage === 'persisting';
        if (isPreFinalize || !stageChanged || (nowTick - lastDbProgressWriteMs) < DB_STAGE_CHECKPOINT_INTERVAL_MS) return;
      }
      lastDbProgressWriteMs = nowTick || 1;
      lastDbProgressStage = stage;
      lastDbProgressPct = clampedPct;
      const liveTelemetryPatch = { funnel: { ...funnel }, ...(state.runIdeaPage ? { idea_page: state.runIdeaPage } : {}) };
      const progressGuardSql = isRemoteFleetRun
        ? sql`AND (progress_stage IS DISTINCT FROM ${stage} OR progress_pct IS DISTINCT FROM ${clampedPct})`
        : sql`AND progress_stage IS DISTINCT FROM ${stage}`;
      await sql`
        UPDATE newborn_runs
        SET
          status = CASE WHEN status = 'queued' AND cancel_requested_at IS NULL THEN 'running' ELSE status END,
          started_at = CASE WHEN status = 'queued' AND cancel_requested_at IS NULL THEN NOW() ELSE started_at END,
          progress_stage = ${stage}, progress_detail = ${detail}, progress_pct = ${clampedPct}, cookie_mode = ${router.effectiveMode},
          candidates_discovered = COALESCE(${counters?.candidates_discovered ?? funnel.scrolled_pins}::int, candidates_discovered),
          candidates_qualified = COALESCE(${counters?.candidates_qualified ?? null}::int, candidates_qualified),
          golden_pins_count = COALESCE(${counters?.golden_pins_count ?? null}::int, golden_pins_count),
          telemetry = COALESCE(telemetry, '{}'::jsonb) || ${jsonbParam(sql, liveTelemetryPatch)}
        WHERE id = ${runRowId}
          AND status IN ('queued', 'running')
          ${progressGuardSql};
      `.catch((err) => {
        console.error('[newborn/harvester] reportProgress DB update error:', redactSecrets(err?.message || String(err)));
        throw err;
      });
      invalidateNewbornRunCache(runRowId, wid);
    }
  };

  const surfacesCfg = settings.discovery.surfaces;
  const surfacesExecuted = [];
  const discoveredCapsules = new Set();
  const discoveredTrends = [];
  const freshBoardsDiscovered = [];
  const surfaceDiagnostics = {};
  const emptyAnnotationRetryEnabled = WORKSPACE_OPERATIONAL_DEFAULTS.empty_annotation_retry_enabled;
  const emptyAnnotationRetryDays = WORKSPACE_OPERATIONAL_DEFAULTS.empty_annotation_retry_days;
  const hasExplicitIntent = hasExplicitSeeds || Boolean(surfacesCfg.home_feed?.enabled);
  const chunkSize = resolveChunkSize(options, effectiveEnv);
  const maxWallClockMs = resolveWorkerWallClockBudgetMs(options, effectiveEnv);
  const explicitDeadlineMs = Number(options.deadlineMs);
  const deadlineMs = (Number.isFinite(explicitDeadlineMs) && explicitDeadlineMs > 0)
    ? explicitDeadlineMs
    : (maxWallClockMs !== null ? (wallClockNow() + maxWallClockMs) : null);
  const maxAge = Number(settings.qualification?.max_age_days ?? 30);
  const minRepinsGate = Math.max(0, Number(settings.qualification?.min_repin_count ?? 0));
  const minSavesGate = Math.max(0, Number(settings.qualification?.min_save_count ?? WORKSPACE_OPERATIONAL_DEFAULTS.min_save_count));

  try {
    await reportProgress('harvesting', '1. Scrolling enabled Pinterest extraction paths…', 8);

    const { persistedCandidates, persistedSummary } = await executeHarvestChunks({
      sql, router, settings, wsSettings, settingsOverrides, options, wid, runRowId,
      numericFolderId, numericClusterId, numericSourceKeywordId, resolvedRootSeedQuery, runType,
      leaseMode, leaseOptions, cleanSeeds, cleanSeedBoards, hasExplicitIntent, resolveRootPin,
      isShardMode, numericShardIndex, nowMs, signal, emptyAnnotationRetryEnabled, emptyAnnotationRetryDays,
      chunkSize, deadlineMs, wallClockNow, stage0Pivots, keywordPayloads, workItemsManaged, deferKeywordCompletion,
      funnel, state, surfacesExecuted, surfaceDiagnostics, discoveredCapsules, discoveredTrends,
      freshBoardsDiscovered, reportProgress, onAutoPromotePins
    });

    await reportProgress(
      'persisting',
      `3. Saved ${persistedSummary.qualifiedCount} verified Golden Pin winner${persistedSummary.qualifiedCount === 1 ? '' : 's'}…`,
      94,
      {
        scrolled_pins: funnel.scrolled_pins, matched_repins: funnel.matched_repins, verified_winners: persistedSummary.qualifiedCount,
        candidates_discovered: funnel.scrolled_pins, candidates_qualified: persistedSummary.qualifiedCount,
        golden_pins_count: persistedSummary.goldenPinsCount
      }
    );

    return await finalizeHarvestPipeline({
      sql, router, settings, wsSettings, folderPinGraphRules, wid, runRowId,
      numericFolderId, numericClusterId, sourceKeywordId: numericSourceKeywordId, rootSeedQuery: resolvedRootSeedQuery, runType, nowMs,
      signal, isShardMode, numericShardIndex, numericShardTotal, cleanSeeds, resolveRootPin,
      maxAge, minRepinsGate, minSavesGate, funnel, state, surfacesExecuted, surfaceDiagnostics,
      discoveredTrends, freshBoardsDiscovered, verifiedQualified: persistedCandidates,
      discardedInMemoryCount: persistedSummary.discardedInMemoryCount,
      alreadyPersisted: true, persistedSummary, onProgress, onAutoPromotePins
    });
  } catch (err) {
    await recordHarvestPipelineFailure(err, { sql, wid, runRowId, isShardMode, numericShardIndex, numericShardTotal, signal, surfacesExecuted, router, funnel });
    throw err;
  } finally {
    if ((ownsInMemoryProgress || (isLocalNonShard && typeof onProgress !== 'function')) && runRowId !== null) {
      inMemoryRunProgressCache.delete(runRowId);
    }
    await router.flushTelemetry().catch((flushErr) => {
      if (isFatalPgSqlError(flushErr)) throw flushErr;
    });
  }
}
