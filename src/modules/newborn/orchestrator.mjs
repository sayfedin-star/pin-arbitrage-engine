/**
 * src/modules/newborn/orchestrator.mjs
 *
 * Newborn Discovery, Snowball Expansion, Watchlist Polling, and Schedule-Driven Autonomous Cycle Orchestrators.
 * Migrated 100% onto `workspace_newborn_pins JOIN universal_master_pins` (zero rookie subsystem).
 */

import { Semaphore } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import {
  invalidateWorkspaceEdgeCache,
  isValidPinId,
  redactSecrets
} from '../../http/security-and-response.mjs';
import { activeNewbornCampaignFilterSql, isNewbornFolderPaused, shardModSql } from '../../lib/sql-guards.mjs';
import {
  assertFolderInWorkspace,
  buildRelatedPinsStatus,
  getWorkspaceSettings
} from '../workspaces/context.mjs';
import {
  stampAutomationRunTimestamp,
  resolveEffectiveNewbornSettings,
  resolveNewbornRawCookie
} from './settings.mjs';
import { runNewbornAutoCycle as executeNewbornAutoCycle } from './orchestrator-autocycle.mjs';
import { NewbornCookieRouter } from './cookie-router.mjs';
import { mergeCandidatePinRecords } from './surface-normalizers.mjs';
import {
  pretriageCandidatesWithPidgets,
  hydratePinZeroCookie
} from './surface-hydrators.mjs';
import {
  scoreNewbornCandidate,
  evaluatePinAutoRules,
  buildPeerAnnotationCounts,
  synthesizeNewbornCrossoverBlueprint
} from './intelligence.mjs';
import {
  upsertStagedCandidatesBatch,
  executeNewbornHarvestPipeline
} from './harvester.mjs';
import { promoteNewbornCandidates } from './promotions.mjs';

async function assertNewbornCrawlEnabledForFolder(sql, folderId, workspaceId) {
  const numericFolderId = folderId !== null && folderId !== undefined && Number(folderId) > 0 ? Number(folderId) : null;
  if (numericFolderId === null || !sql || typeof sql !== 'function') return numericFolderId;
  const folderRow = await assertFolderInWorkspace(sql, numericFolderId, workspaceId);
  if (isNewbornFolderPaused(folderRow)) {
    const isDisabled = folderRow?.newborn_crawl_enabled === false;
    const err = new Error(
      isDisabled
        ? `Newborn discovery crawling is disabled for campaign folder ${numericFolderId}.`
        : `Crawling is paused or fleet ingestion is blocked for campaign folder ${numericFolderId}.`
    );
    err.status = 409;
    err.code = isDisabled ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED';
    throw err;
  }
  return numericFolderId;
}

/**
 * Runs the Multi-Surface Newborn Discovery pipeline + autonomous pin rule evaluation.
 */
export async function runNewbornDiscovery(sql, options = {}) {
  const wid = Number.isInteger(Number(options.workspaceId)) && Number(options.workspaceId) > 0
    ? Number(options.workspaceId)
    : 1;
  await assertNewbornCrawlEnabledForFolder(sql, options.folderId ?? null, wid);

  const res = await executeNewbornHarvestPipeline(sql, {
    ...options,
    workspaceId: wid,
    runType: options.runType || 'discovery',
    onAutoPromotePins: async (pinIds, settings) => {
      return await promoteNewbornCandidates(sql, {
        pinIds,
        workspaceId: wid,
        destinations: settings.automation.pin_promotion_rules.destinations,
        source: 'auto_rule',
        env: options.env,
        ctx: options.ctx
      });
    }
  });

  await invalidateWorkspaceEdgeCache(wid, 'newborn');

  if (!res.related_pins_status) {
    const wsSettings = sql && typeof sql === 'function'
      ? await getWorkspaceSettings(sql, wid)
      : null;
    res.related_pins_status = buildRelatedPinsStatus(wsSettings?.pin_graph_rules);
  }
  return res;
}

/**
 * Runs targeted Multi-Hop `RelatedModulesResource/get` Snowball expansion on explicit pin IDs
 * or the top staged Golden Pins in `workspace_newborn_pins JOIN universal_master_pins`.
 */
export async function runNewbornSnowball(sql, options = {}) {
  const wid = Number.isInteger(Number(options.workspaceId)) && Number(options.workspaceId) > 0
    ? Number(options.workspaceId)
    : 1;
  let seedPinIds = Array.isArray(options.seedPinIds)
    ? options.seedPinIds.map((id) => String(id || '').trim()).filter(isValidPinId)
    : [];

  if (seedPinIds.length === 0 && sql && typeof sql === 'function') {
    const { settings } = await resolveEffectiveNewbornSettings(sql, {
      overrides: options.settingsOverrides,
      workspaceId: wid
    });
    const cap = settings.discovery.snowball.seed_cap || 10;
    const rows = await sql`
      SELECT wnp.pin_id
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE wnp.workspace_id = ${wid}
        AND wnp.stage IN ('discovered', 'watchlist')
        AND wnp.is_golden_pin = TRUE
      ORDER BY ump.repin_count DESC NULLS LAST, wnp.golden_score DESC, wnp.first_seen_at DESC
      LIMIT ${cap};
    `;
    seedPinIds = (rows || []).map((r) => String(r.pin_id));
  }

  return await runNewbornDiscovery(sql, {
    ...options,
    workspaceId: wid,
    seedPinIds,
    snowballOnly: true,
    runType: 'snowball'
  });
}

/**
 * Polls staged `watchlist` pins via strict zero-cookie hydrators (`Semaphore(6)`),
 * persists refreshed metrics through `upsertStagedCandidatesBatch`, advances
 * `consecutive_qualifying_days`, and auto-promotes winners meeting `promote_thresholds`.
 */
export async function pollNewbornWatchlist(sql, options = {}) {
  const {
    folderId = null, workspaceId = null, existingRunId = null,
    settingsOverrides = null, rawCookieOverride = null, routerOptions = {},
    workerIndex = 0, workerTotal = 1, nowMs = Date.now(), autoPromote = null,
    signal = null, onProgress = null, env = null, ctx = null
  } = options;

  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const { settings } = await resolveEffectiveNewbornSettings(sql, { overrides: settingsOverrides, workspaceId: wid });

  const resolvedCookie = rawCookieOverride !== null && rawCookieOverride !== undefined
    ? { rawCookie: String(rawCookieOverride).trim(), source: 'override' }
    : await resolveNewbornRawCookie(sql, env || routerOptions.env || {}, { workspaceId: wid });

  const router = new NewbornCookieRouter({ rawCookie: resolvedCookie.rawCookie, sql, workspaceId: wid, cookieSource: resolvedCookie.source || '', ...routerOptions });
  const wTotal = Math.max(1, Number(workerTotal) || 1);
  const wIdx = Math.max(0, Math.min(wTotal - 1, Number(workerIndex) || 0));
  const numericFolderId = await assertNewbornCrawlEnabledForFolder(sql, folderId, wid);
  let runRowId = existingRunId !== null && existingRunId !== undefined && Number(existingRunId) > 0 ? Number(existingRunId) : null;

  if (runRowId === null) {
    const [rRow] = await sql`
      INSERT INTO newborn_runs (
        run_type, status, progress_stage, progress_detail, progress_pct,
        folder_id, workspace_id, cookie_mode, started_at
      )
      VALUES (
        'watchlist_poll', 'running', 'hydrating_pins', 'Polling watchlist pins on Pinterest...', 15,
        ${numericFolderId}, ${wid}, 'zero_cookie', NOW()
      )
      RETURNING id;
    `;
    runRowId = rRow?.id ? Number(rRow.id) : null;
  }

  const updateRunProgress = async (stage, detail, pct, extra = {}) => {
    const clampedPct = Math.max(0, Math.min(100, Math.round(pct)));
    if (typeof onProgress === 'function') {
      try {
        onProgress({ stage, detail, pct: clampedPct, ...extra });
      } catch (_) {}
    }
    if (runRowId === null) return;
    await sql`
      UPDATE newborn_runs
      SET progress_stage = ${stage}, progress_detail = ${detail}, progress_pct = ${clampedPct}
      WHERE id = ${runRowId};
    `.catch((progErr) => {
      console.warn(`[newborn/orchestrator] progress update warning for run #${runRowId}:`, redactSecrets(progErr?.message || String(progErr)));
    });
  };

  try {
    await updateRunProgress('hydrating_pins', 'Loading watchlisted pins...', 15);

    const watchlistPins = await sql`
      SELECT
        wnp.workspace_id, wnp.pin_id, wnp.stage, wnp.qualified, wnp.folder_id, wnp.source_keyword_id,
        wnp.first_surface, wnp.discovered_surfaces, wnp.seed_query,
        wnp.snowball_parent_pin_id, wnp.snowball_hop, wnp.discovery_board_name, wnp.discovery_board_url,
        wnp.golden_score, wnp.is_golden_pin, wnp.is_rookie_outlier, wnp.outlier_ratio,
        wnp.consecutive_qualifying_days, wnp.last_qualified_date, wnp.crossover_blueprint,
        wnp.promoted_destinations, wnp.watchlist_added_at, wnp.promoted_at,
        wnp.first_seen_at, wnp.last_seen_at, wnp.metadata,
        ump.title, ump.description, ump.image_url, ump.destination_url, ump.domain,
        ump.pinner_username, ump.origin_creator_username,
        ump.board_id, ump.board_name, ump.board_url,
        ump.created_at_pinterest, ump.save_count, ump.repin_count, ump.comment_count, ump.share_count,
        ump.reaction_count, ump.visual_annotations, ump.is_linkless, ump.is_repin,
        ump.upload_provenance, ump.creation_method AS raw_creation_method,
        ump.root_pin_id, ump.root_age_verified, ump.is_hydrated,
        ump.metadata AS ump_metadata
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      LEFT JOIN keyword_folders kf
        ON kf.id = wnp.folder_id
       AND kf.workspace_id = wnp.workspace_id
      WHERE wnp.workspace_id = ${wid}
        AND wnp.stage = 'watchlist'
        AND (${numericFolderId}::int IS NULL OR wnp.folder_id = ${numericFolderId})
        AND (wnp.folder_id IS NULL OR ${activeNewbornCampaignFilterSql(sql, 'kf')})
        AND ${shardModSql(sql, 'wnp.pin_id', wIdx, wTotal)}
      ORDER BY wnp.pin_id ASC;
    `;

    const pinIds = (watchlistPins || []).map((p) => String(p.pin_id));
    const resolveRootPin = Boolean(settings.qualification?.resolve_root_pin === true);
    const DEEP_DNA_COOLDOWN_MS = 14 * 86_400_000;
    const hasFreshDeepDnaCheck = (meta) => {
      const rawTs = meta && typeof meta === 'object' ? meta.deep_dna_checked_at : null;
      if (!rawTs) return false;
      const ts = Date.parse(String(rawTs));
      return Number.isFinite(ts) && ts > 0 && (nowMs - ts) >= 0 && (nowMs - ts) < DEEP_DNA_COOLDOWN_MS;
    };

    const pidgetsMap = pinIds.length > 0 && !signal?.aborted
      ? await pretriageCandidatesWithPidgets(pinIds, router, { signal })
      : new Map();

    await updateRunProgress('hydrating_pins', `Refreshing ${pinIds.length} watchlisted pin${pinIds.length === 1 ? '' : 's'} on Pinterest...`, 40);

    const pinSem = new Semaphore(6);
    const rootPinCache = new Map();
    const refreshedCandidates = await Promise.all(
      (watchlistPins || []).map((row) => pinSem.run(async () => {
        if (signal?.aborted) return null;
        const pid = String(row.pin_id);
        const rowMeta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
        const umpMeta = row.ump_metadata && typeof row.ump_metadata === 'object' ? row.ump_metadata : {};
        let merged = {
          ...row,
          created_at_pinterest: row.created_at_pinterest ? new Date(row.created_at_pinterest).toISOString() : null,
          effective_creator_username: rowMeta.effective_creator_username || row.origin_creator_username || row.pinner_username || null,
          effective_creator_followers: rowMeta.effective_creator_followers ?? rowMeta.pinner_followers ?? null,
          pinner_followers: rowMeta.pinner_followers ?? null,
          pinner_pin_count: rowMeta.pinner_pin_count ?? rowMeta.creator_pin_count ?? null
        };
        delete merged.ump_metadata;

        const pInfo = pidgetsMap.get(pid);
        const pidgetsRefreshedCounts = Boolean(
          pInfo && (pInfo.has_explicit_saves || pInfo.has_explicit_repins || pInfo.save_count !== null || pInfo.repin_count !== null)
        );
        if (pInfo) merged = mergeCandidatePinRecords(merged, pInfo);

        const hasCreatedAt = Boolean(merged.created_at_pinterest);
        const isRootVerified = resolveRootPin
          ? Boolean(merged.root_age_verified === true || rowMeta.root_age_verified === true)
          : true;
        const mergedAnns = Array.isArray(merged.visual_annotations) ? merged.visual_annotations : [];
        const hasAnnsOrFreshCooldown = mergedAnns.length > 0 || hasFreshDeepDnaCheck(umpMeta) || hasFreshDeepDnaCheck(rowMeta);

        if (pidgetsRefreshedCounts && hasCreatedAt && isRootVerified && hasAnnsOrFreshCooldown) {
          merged.is_hydrated = true;
          merged.root_age_verified = true;
          const deepTs = umpMeta.deep_dna_checked_at || rowMeta.deep_dna_checked_at || null;
          if (deepTs) {
            merged.deep_dna_checked_at = deepTs;
            merged.metadata = { ...(merged.metadata && typeof merged.metadata === 'object' ? merged.metadata : {}), deep_dna_checked_at: deepTs };
          }
        } else {
          const hyd = await hydratePinZeroCookie(pid, router, { rootPinCache, nowMs, resolveRootPin, signal });
          if (hyd.ok && hyd.pin) {
            const deepCheckedIso = new Date(nowMs).toISOString();
            merged = mergeCandidatePinRecords(merged, {
              ...hyd.pin,
              deep_dna_checked_at: deepCheckedIso,
              metadata: { ...(hyd.pin.metadata && typeof hyd.pin.metadata === 'object' ? hyd.pin.metadata : {}), deep_dna_checked_at: deepCheckedIso }
            });
          }
        }

        const scored = scoreNewbornCandidate(merged, settings, { nowMs });
        scored.stage = 'watchlist';
        return scored;
      }))
    );
    const validRefreshedCandidates = refreshedCandidates.filter(Boolean);

    const watchlistPeerAnnCounts = buildPeerAnnotationCounts(validRefreshedCandidates);
    for (const scored of validRefreshedCandidates) {
      scored.crossover_blueprint = synthesizeNewbornCrossoverBlueprint(scored, watchlistPeerAnnCounts);
    }

    let persistedPins = [];
    if (validRefreshedCandidates.length > 0) {
      const upRes = await upsertStagedCandidatesBatch(sql, validRefreshedCandidates, {
        runId: runRowId,
        folderId: numericFolderId,
        workspaceId: wid,
        nowMs,
        isWatchlistPoll: true
      });
      persistedPins = upRes.rows;
    }

    const shouldAutoPromote = autoPromote !== null
      ? Boolean(autoPromote)
      : Boolean(settings.automation.auto_track_enabled);

    let promotedPinsResult = { promoted_count: 0, pin_ids: [] };
    if (shouldAutoPromote) {
      const winningPinIds = persistedPins
        .filter((c) => evaluatePinAutoRules(c, settings).meets_promotion)
        .map((c) => c.pin_id);

      if (winningPinIds.length > 0) {
        promotedPinsResult = await promoteNewbornCandidates(sql, {
          pinIds: winningPinIds,
          workspaceId: wid,
          destinations: settings.automation.pin_promotion_rules.destinations,
          source: 'watchlist_auto_rule',
          env,
          ctx
        });
      }
    }

    await stampAutomationRunTimestamp(sql, 'watchlist_poll', new Date(nowMs).toISOString(), { workspaceId: wid }).catch((tsErr) => {
      console.warn(`[newborn/orchestrator] watchlist_poll timestamp stamp warning:`, redactSecrets(tsErr?.message || String(tsErr)));
    });

    const totalAutoPromoted = Number(promotedPinsResult.promoted_count || 0);
    const completedDetail = `Polled ${persistedPins.length} watchlisted pin${persistedPins.length === 1 ? '' : 's'} (${totalAutoPromoted} auto-promoted).`;
    if (typeof onProgress === 'function') {
      try {
        onProgress({
          status: 'completed',
          stage: 'completed',
          detail: completedDetail,
          pct: 100,
          cookie_mode: 'zero_cookie',
          counters: {
            candidates_discovered: persistedPins.length,
            candidates_qualified: persistedPins.filter((c) => c.qualified !== false).length,
            golden_pins_count: persistedPins.filter((c) => c.is_golden_pin).length
          }
        });
      } catch (_) {}
    }
    if (runRowId !== null) {
      await sql`
        UPDATE newborn_runs
        SET
          status = 'completed',
          progress_stage = 'completed',
          progress_detail = ${completedDetail},
          progress_pct = 100,
          error_message = NULL,
          candidates_discovered = ${persistedPins.length},
          candidates_qualified = ${persistedPins.filter((c) => c.qualified !== false).length},
          golden_pins_count = ${persistedPins.filter((c) => c.is_golden_pin).length},
          auto_promoted_count = ${totalAutoPromoted},
          telemetry = ${jsonbParam(sql, {
            router: router.getRedactedTelemetry(),
            promoted_pin_ids: promotedPinsResult.pin_ids || []
          })},
          completed_at = NOW()
        WHERE id = ${runRowId};
      `;
    }

    await invalidateWorkspaceEdgeCache(wid, 'newborn');

    return {
      ok: true,
      run_id: runRowId,
      polled_pins_count: persistedPins.length,
      auto_promoted_pins: promotedPinsResult.pin_ids || [],
      candidates: persistedPins
    };
  } catch (err) {
    const isCancelled = Boolean(signal?.aborted) || err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
    const safeErrMsg = redactSecrets(err?.message || 'Watchlist poll failed').slice(0, 1000);
    if (runRowId !== null) {
      await sql`
        UPDATE newborn_runs
        SET
          status = ${isCancelled ? 'cancelled' : 'failed'},
          progress_stage = ${isCancelled ? 'cancelled' : 'failed'},
          progress_detail = ${isCancelled ? 'Watchlist poll cancelled by operator.' : safeErrMsg},
          error_message = ${isCancelled ? null : safeErrMsg},
          completed_at = NOW()
        WHERE id = ${runRowId};
      `.catch((failUpdErr) => {
        console.warn(`[newborn/orchestrator] failed-status update warning for run #${runRowId}:`, redactSecrets(failUpdErr?.message || String(failUpdErr)));
      });
    }
    throw err;
  }
}

/**
 * Evaluates the dynamic automation schedule (`evaluateAutomationSchedule`) and executes
 * due watchlist polling and/or multi-surface discovery.
 */
export async function runNewbornAutoCycle(sql, options = {}) {
  return await executeNewbornAutoCycle(sql, options, {
    pollWatchlist: pollNewbornWatchlist,
    runDiscovery: runNewbornDiscovery
  });
}
