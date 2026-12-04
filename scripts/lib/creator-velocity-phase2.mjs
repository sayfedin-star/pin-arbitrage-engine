/**
 * scripts/lib/creator-velocity-phase2.mjs
 *
 * Phase 2: 20-Worker `workspace_creator_tracked_pins` Pidgets Hydration
 *          (sharded via `shardModSql(sql, 'wctp.pin_id', workerIndex, workerTotal)`
 *          matching `idx_wctp_active_mod20`, skipping paused watchlisted creators)
 * Mode B:  Single-Account 20-Worker Swarm execution (zero-cookie).
 */

import fs from 'node:fs';
import { syncCompetitorProfile } from '../../src/modules/creators/competitors-crud.mjs';
import {
  syncCompetitorBoards,
  syncCompetitorBoardPins
} from '../../src/modules/creators/boards-service.mjs';
import { syncCompetitorPins } from '../../src/modules/creators/creator-ingest.mjs';
import {
  fetchPinsBatchFromPidgets,
  randomJitterMs,
  sleep
} from '../../src/core/pinterest/index.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { withDbRetry } from '../../src/db/client.mjs';
import { shardModSql } from '../../src/lib/sql-guards.mjs';
import {
  PHASE2_PIDGETS_DEDUP_MINUTES,
  loadWatchlistCreatorContext,
  resolveCreatorSyncBounds,
  updateCreatorPhase1Metadata,
  syncPinsToMasterCatalog
} from './creator-velocity-context.mjs';
import {
  resolveCreatorForceRefresh,
  buildCreatorPhase2FreshnessClause
} from './creator-velocity-velocity.mjs';
import {
  prehydrateCreatorCatalogWithPidgets,
  processCreatorCatalogPin
} from './creator-velocity-pin-refresh.mjs';
import { matchesTargetBoard } from './creator-fleet-helpers.mjs';
import { isCiRedactionEnabled, redactCreator, redactText } from './ci-redaction.mjs';

/**
 * Fetches active tracked creator pins from `workspace_creator_tracked_pins`
 * sharded deterministically across 20 workers via `shardModSql` (`idx_wctp_active_mod20`),
 * skipping paused watchlisted creators for each tracked row's `workspace_id`.
 */
export async function fetchTrackedCreatorPinsForWorker(
  targetSql,
  {
    workerIndex = 0,
    workerTotal = 20,
    workspaceId = null,
    folderId = null,
    limit = 250,
    forceRefresh = false,
    pidgetsDedupMinutes = PHASE2_PIDGETS_DEDUP_MINUTES,
    deepFreshnessHours = 18
  } = {}
) {
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const cleanFid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const maxLimit = Math.max(1, Math.min(2000, Number(limit) || 250));
  const phase2FreshnessClause = buildCreatorPhase2FreshnessClause(targetSql, {
    forceRefresh,
    pidgetsDedupMinutes,
    deepFreshnessHours
  });

  return targetSql`
    WITH candidate_tracked AS (
      SELECT DISTINCT ON (wctp.pin_id)
        wctp.pin_id,
        wctp.competitor_id,
        wctp.workspace_id,
        cp.username AS account_username,
        p.board_name,
        p.board_id,
        p.save_count AS saves,
        p.repin_count AS repins,
        p.comment_count AS comments,
        p.share_count,
        p.daily_save_velocity AS velocity,
        p.updated_at AS last_updated_at,
        p.created_at_pinterest,
        p.last_scraped_at,
        p.visual_annotations,
        p.image_signature,
        p.is_hydrated,
        p.creation_method,
        p.is_repin,
        p.root_pin_id,
        p.root_age_verified,
        p.metadata AS ump_metadata
      FROM public.workspace_creator_tracked_pins wctp
      INNER JOIN public.competitor_profiles cp
        ON cp.id = wctp.competitor_id
      INNER JOIN public.universal_master_pins p
        ON p.pin_id = wctp.pin_id
      WHERE wctp.is_active = TRUE
        AND cp.is_active = TRUE
        AND ${shardModSql(targetSql, 'wctp.pin_id', workerIndex, workerTotal)}
        AND (${cleanWid}::int IS NULL OR wctp.workspace_id = ${cleanWid})
        AND (${cleanFid}::int IS NULL OR EXISTS (SELECT 1 FROM public.folder_competitor_items fci WHERE fci.competitor_id = wctp.competitor_id AND fci.folder_id = ${cleanFid}))
        AND NOT EXISTS (
          SELECT 1
          FROM public.workspace_watchlist ww
          WHERE ww.workspace_id = wctp.workspace_id
            AND ww.entity_type = 'creator'
            AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
            AND COALESCE(ww.is_paused, FALSE) = TRUE
        )
        AND ${phase2FreshnessClause}
      ORDER BY wctp.pin_id ASC, wctp.enrolled_at DESC
    )
    SELECT *
    FROM candidate_tracked
    ORDER BY last_scraped_at ASC NULLS FIRST, saves DESC NULLS LAST
    LIMIT ${maxLimit};
  `;
}

/**
 * Phase 2: 20-Worker `workspace_creator_tracked_pins` 50-pin `Pidgets` Hydration
 * with `calculateDailyVelocity` 24h velocity computation and `ingestPinsBatch` persistence.
 */
export async function runPhase2TrackedPinsHydration(
  targetSql,
  {
    workerIndex = 0,
    workerTotal = 20,
    workspaceId = null,
    folderId = null,
    limit = 250,
    pidgetsDedupMinutes = PHASE2_PIDGETS_DEDUP_MINUTES,
    deepFreshnessHours = 18,
    forceRefresh = undefined,
    nowMs = Date.now(),
    signal = null,
    skipJitter = false,
    batchPidgetsFn = fetchPinsBatchFromPidgets,
    fetchPinFromPinResourceFn = null,
    fetchPinFromPinterestFn = null,
    syncPinsToMasterCatalogFn = syncPinsToMasterCatalog,
    ingestPinsBatchFn = null
  } = {}
) {
  console.log('\n[*] [Phase 2] Querying active workspace_creator_tracked_pins slice (idx_wctp_active_mod20)...');
  const resolvedForceRefresh = resolveCreatorForceRefresh({ forceRefresh });

  const myTrackedSlice = await fetchTrackedCreatorPinsForWorker(targetSql, {
    workerIndex, workerTotal, workspaceId, folderId, limit, forceRefresh: resolvedForceRefresh, pidgetsDedupMinutes, deepFreshnessHours
  });

  console.log(
    `[*] [Phase 2] Worker #${workerIndex + 1}/${workerTotal} assigned ${myTrackedSlice.length} tracked creator pin(s) ` +
    `(pidgets >= ${pidgetsDedupMinutes}m / deep >= ${deepFreshnessHours}h${resolvedForceRefresh ? ' [FORCE]' : ''}, limit ${limit}).`
  );

  let refreshedCount = 0;
  let pidgetsHitCount = 0;
  const refreshedPins = [];
  const masterPinsToSync = [];

  if (myTrackedSlice.length > 0 && !signal?.aborted) {
    const pidgetsMap = await prehydrateCreatorCatalogWithPidgets(myTrackedSlice, {
      useFreshnessGate: true, useUmpFields: false, includeAllValidPins: true,
      forceRefresh: resolvedForceRefresh, batchPidgetsFn, nowMs
    });
    const sem = new Semaphore(8);
    await Promise.allSettled(myTrackedSlice.map((p) => sem.run(async () => {
      if (signal?.aborted) return;
      let res = null;
      try {
        res = await processCreatorCatalogPin(
          p,
          { useFreshnessGate: true, useUmpFields: false, forceRefresh: resolvedForceRefresh, fetchPinFromPinResourceFn, fetchPinFromPinterestFn, nowMs },
          { refreshedPins, masterPinsToSync, pidgetsMap }
        );
        if (res?.refreshed) refreshedCount++;
        if (res?.usedPidgets) pidgetsHitCount++;
      } catch (pinErr) {
        console.warn(`[Phase 2] Pin ${p.pin_id} refresh warning:`, redactSecrets(pinErr?.message || String(pinErr)));
      }
      if (!skipJitter && !res?.usedPidgets && !res?.fromCache) await sleep(randomJitterMs(150, 300));
    })));
  }

  let syncedCount = 0;
  if (refreshedPins.length > 0 && masterPinsToSync.length > 0) {
    syncedCount = await syncPinsToMasterCatalogFn(targetSql, masterPinsToSync, ingestPinsBatchFn ? { ingestPinsBatchFn } : {});
  }

  return { sliceCount: myTrackedSlice.length, refreshedCount, pidgetsHitCount, syncedCount, masterPinsToSync };
}

/**
 * Mode B: Single-Account 20-Worker Swarm (100% Zero-Cookie profile, boards & catalog hydration).
 */
export async function runSingleAccountSwarm(
  targetSql,
  {
    targetAccountInput = '', accountIdInput = null, workspaceIdInput = null,
    crawlMode = 'sharded_boards', maxPages = 1000, personalBoardsOnly = true,
    targetBoardsInput = '', workerIndex = 0, workerTotal = 20, stepSummaryPath = null, env = process.env
  } = {},
  {
    signal = null,
    syncCompetitorProfileFn = syncCompetitorProfile,
    syncCompetitorBoardsFn = syncCompetitorBoards,
    syncCompetitorPinsFn = syncCompetitorPins,
    syncCompetitorBoardPinsFn = syncCompetitorBoardPins
  } = {}
) {
  let targetAccount = targetAccountInput;
  let targetId = accountIdInput;
  let targetMetadata = {};
  let targetTrackingMode = 'full';

  if (!targetId) {
    const [row] = await targetSql`
      SELECT id, username, metadata, tracking_mode
      FROM competitor_profiles
      WHERE LOWER(LTRIM(BTRIM(username), '@')) = LOWER(${targetAccount})
      LIMIT 1;
    `;
    if (!row) {
      console.error(`[-] FATAL: Account ${redactCreator(targetAccount, { env })} not found in database.`);
      process.exitCode = 1;
      return;
    }
    targetId = row.id;
    targetAccount = row.username;
    targetMetadata = (row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)) ? row.metadata : {};
    targetTrackingMode = row.tracking_mode || 'full';
  } else {
    const [row] = await targetSql`
      SELECT id, username, metadata, tracking_mode FROM competitor_profiles WHERE id = ${targetId} LIMIT 1;
    `;
    if (row) {
      targetAccount = row.username || targetAccount;
      targetMetadata = (row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)) ? row.metadata : {};
      targetTrackingMode = row.tracking_mode || 'full';
    }
  }

  const { workspaceMap, folderWorkspaceMap } = await loadWatchlistCreatorContext(targetSql, { workspaceId: workspaceIdInput });
  const lowerTargetAccount = String(targetAccount || '').replace(/^@+/, '').trim().toLowerCase();
  const resolvedWid = workspaceIdInput ?? workspaceMap.get(lowerTargetAccount) ?? folderWorkspaceMap.get(lowerTargetAccount) ?? 1;
  const syncBounds = resolveCreatorSyncBounds(env, { defaultMaxPages: maxPages });
  const isPulseOnly = targetTrackingMode === 'pulse_only' || targetMetadata.profile_pulse_only === true;
  const earlyStop = 3;
  const targetPages = Math.min(2000, crawlMode === 'refresh' ? earlyStop : syncBounds.maxPages);

  const creatorLabel = redactCreator(targetAccount, { id: targetId, env });
  const ciRedact = isCiRedactionEnabled(env);
  console.log(`\n[*] Target Creator: ${creatorLabel} (ws=${resolvedWid}, zero_cookie=true) [target: ${targetPages} pages, pulseOnly: ${isPulseOnly}]`);

  const runToken = String(
    env.CRAWL_RUN_ID ||
    (env.GITHUB_RUN_ID ? `${env.GITHUB_RUN_ID}_${env.GITHUB_RUN_ATTEMPT || '1'}` : null) ||
    `bucket_${Math.floor(Date.now() / 600000)}`
  );

  const hasTargetBoards = String(targetBoardsInput || '').trim() !== '';
  const targetBoardTokens = hasTargetBoards
    ? String(targetBoardsInput).toLowerCase().split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  let wasPruned = false;
  if (workerIndex === 0) {
    console.log(`\n[*] [Phase 1: Worker 0] Zero-cookie profile, board list, and feed sync for ${creatorLabel} (token: ${runToken})...`);
    await updateCreatorPhase1Metadata(targetSql, targetId, 'crawling_phase1', runToken).catch(() => {});

    try {
      try {
        const syncRes = await syncCompetitorProfileFn(targetSql, targetAccount, '', {
          pulseOnly: isPulseOnly,
          disableGlobalCookieFallback: true
        });
        if (syncRes?.pruned) {
          wasPruned = true;
          console.log(`[*] [Phase 1: Worker 0] Permanently pruned dead (${syncRes.monthly_reach}/${syncRes.profile_views}) creator ${creatorLabel}.`);
          return;
        }
      } catch (err) {
        console.warn('[Phase 1] Profile sync warning:', redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env })));
      }

      if (!isPulseOnly && !signal?.aborted) {
        try {
          await syncCompetitorBoardsFn(targetSql, targetId, targetAccount, '');
        } catch (err) {
          console.warn('[Phase 1] Boards sync warning:', redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env })));
        }

        if (hasTargetBoards) {
          console.log(`[*] [Phase 1: Worker 0] target_boards active (${ciRedact ? `${targetBoardTokens.length} board(s)` : targetBoardTokens.join(', ')}); skipping full-account /_created/ pin sync.`);
        } else {
          try {
            await syncCompetitorPinsFn(targetSql, targetId, targetAccount, {
              mode: crawlMode === 'refresh' ? 'refresh' : 'sharded_boards',
              maxPages: targetPages,
              cookie: '',
              workspaceId: resolvedWid
            });
          } catch (err) {
            console.warn('[Phase 1] Pins discovery warning:', redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env })));
          }
        }
      } else {
        console.log(`[*] [Phase 1: Worker 0] Account ${creatorLabel} is pulse_only. Skipping board and pin catalog discovery.`);
      }
    } finally {
      if (!wasPruned) {
        await updateCreatorPhase1Metadata(targetSql, targetId, 'boards_ready', runToken).catch(() => {});
        console.log(`[*] [Phase 1: Worker 0] Announced boards_ready for parallel board swarm (token: ${runToken}).`);
      }
    }
  } else {
    console.log(`\n[*] [Phase 1: Worker ${workerIndex + 1}/${workerTotal}] Waiting for Worker 0 to announce boards_ready (token: ${runToken})...`);
    const barrierStart = Date.now();
    const BARRIER_TIMEOUT_MS = 180000;
    const isCI = env.GITHUB_ACTIONS === 'true';

    const barrierPollSql = targetSql?.noRetry || targetSql;
    while (Date.now() - barrierStart < BARRIER_TIMEOUT_MS && !signal?.aborted) {
      const pollDelayMs = (Date.now() - barrierStart) < 10_000 ? 500 : 1000;
      let rows;
      try {
        rows = await withDbRetry(() => barrierPollSql`
          SELECT id, metadata->>'phase1_status' AS status, metadata->>'phase1_run_id' AS run_id
          FROM competitor_profiles WHERE id = ${targetId};
        `, { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1200 });
      } catch (pollErr) {
        console.warn(`[Phase 1] Transient barrier poll warning: ${redactSecrets(redactText(pollErr?.message || String(pollErr), { handles: [targetAccount], env }))}`);
        await sleep(pollDelayMs);
        continue;
      }

      const [prof] = Array.isArray(rows) ? rows : [];
      if (!prof) {
        console.log('[Phase 1] Profile no longer exists (pruned as dead 0/0 or 1/1). Exiting cleanly.');
        return;
      }
      if (prof.run_id === runToken && (prof.status === 'boards_ready' || prof.status === 'phase1_done')) {
        console.log(`[Phase 1] Boards ready signal received from Worker 0 in ${((Date.now() - barrierStart) / 1000).toFixed(1)}s!`);
        break;
      }
      if (!isCI && (prof.run_id !== runToken && prof.status !== 'crawling_phase1')) {
        console.log('[Phase 1] Local single-worker test detected. Proceeding.');
        break;
      }
      await sleep(pollDelayMs);
    }
  }

  if (isPulseOnly || signal?.aborted) return;

  let matchedBoardIds = null;
  if (crawlMode === 'sharded_boards' || hasTargetBoards || crawlMode !== 'refresh') {
    try {
      const boards = await targetSql`
        SELECT board_id, name, url, metadata
        FROM competitor_boards
        WHERE competitor_id = ${targetId}
        ORDER BY pin_count DESC NULLS LAST, board_id ASC;
      `;

      let filteredBoards = Array.isArray(boards) ? boards : [];
      if (personalBoardsOnly) {
        filteredBoards = filteredBoards.filter((b) => !b.metadata?.is_group_board && !b.metadata?.is_collaborative);
      }
      if (hasTargetBoards) {
        filteredBoards = filteredBoards.filter((b) => matchesTargetBoard({ ...b, username: b?.username || targetAccount }, targetBoardTokens));
      }

      const candidateBoards = filteredBoards.slice(0, syncBounds.maxBoards);
      if (hasTargetBoards) {
        matchedBoardIds = candidateBoards.map((b) => String(b?.board_id ?? '').trim()).filter(Boolean);
      }
      const myBoards = candidateBoards.filter((_, boardIdx) => boardIdx % workerTotal === workerIndex);
      console.log(`[*] [Phase 1B: Worker ${workerIndex + 1}/${workerTotal}] Assigned ${myBoards.length}/${candidateBoards.length} board(s) for zero-cookie parallel board swarm.`);

      const boardSem = new Semaphore(4);
      await Promise.allSettled(myBoards.map((b) => boardSem.run(async () => {
        if (signal?.aborted) return;
        try {
          await syncCompetitorBoardPinsFn(targetSql, targetId, targetAccount, b, {
            mode: 'discovery',
            maxPages: Math.min(20, targetPages),
            cookie: '',
            workspaceId: resolvedWid
          });
        } catch (bErr) {
          console.warn(`[Phase 1B] Board #${b?.board_id || 'unknown'} crawl warning:`, redactSecrets(redactText(bErr?.message || String(bErr), { handles: [targetAccount], env })));
        }
      })));
    } catch (bQueryErr) {
      if (hasTargetBoards) matchedBoardIds = [];
      console.warn('[Phase 1B] Boards query warning:', redactSecrets(redactText(bQueryErr?.message || String(bQueryErr), { handles: [targetAccount], env })));
    }
  }

  if (workerIndex === 0) {
    await targetSql`UPDATE competitor_profiles SET updated_at = NOW() WHERE id = ${targetId};`.catch(() => {});
  }

  if (signal?.aborted) return;

  if (hasTargetBoards && (!matchedBoardIds || matchedBoardIds.length === 0)) {
    console.log(`[Phase 2] Worker #${workerIndex + 1}/${workerTotal}: 0 boards matched target_boards (${ciRedact ? `${targetBoardTokens.length} board(s)` : targetBoardTokens.join(', ')}); skipping Phase 2.`);
    return;
  }

  console.log(`\n[*] [Phase 2: Worker ${workerIndex + 1}/${workerTotal}] Fetching catalog slice for ${creatorLabel}...`);
  const myCatalogSlice = await targetSql`
    SELECT DISTINCT ON (cbp.pin_id)
           cbp.pin_id, cbp.competitor_id, cbp.board_id,
           ump.board_name, ump.save_count, ump.repin_count, ump.comment_count,
           ump.created_at_pinterest, ump.updated_at AS last_updated_at, ump.daily_save_velocity AS prev_velocity,
           ump.last_scraped_at, ump.save_count AS ump_saves, ump.repin_count AS ump_repins, ump.comment_count AS ump_comments,
           ump.share_count AS ump_shares, ump.daily_save_velocity AS ump_velocity,
           ump.visual_annotations, ump.image_signature, ump.is_hydrated, ump.creation_method,
           ump.is_repin, ump.root_pin_id, ump.root_age_verified, ump.metadata AS ump_metadata
    FROM competitor_board_pins cbp
    JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
    WHERE cbp.competitor_id = ${targetId}
      AND (${matchedBoardIds}::text[] IS NULL OR cbp.board_id = ANY(${matchedBoardIds}::text[]))
      AND cbp.pin_id IS NOT NULL AND cbp.pin_id <> ''
      AND ${shardModSql(targetSql, 'cbp.pin_id', workerIndex, workerTotal)}
    ORDER BY cbp.pin_id ASC, (CASE WHEN cbp.board_id <> '' THEN 0 ELSE 1 END) ASC;
  `;

  console.log(`[Phase 2] Worker #${workerIndex + 1}/${workerTotal} assigned ${myCatalogSlice.length} pins.`);
  let refreshedCount = 0;
  const refreshedPins = [];
  const masterPinsToSync = [];

  if (myCatalogSlice.length > 0 && !signal?.aborted) {
    const pidgetsMap = await prehydrateCreatorCatalogWithPidgets(myCatalogSlice, {
      useFreshnessGate: true,
      useUmpFields: true
    });
    const sem = new Semaphore(8);
    await Promise.allSettled(myCatalogSlice.map((p) => sem.run(async () => {
      if (signal?.aborted) return;
      const res = await processCreatorCatalogPin(
        p,
        { fallbackUsername: targetAccount, competitorId: targetId, useFreshnessGate: true, useUmpFields: true },
        { refreshedPins, masterPinsToSync, pidgetsMap }
      );
      if (res?.refreshed) refreshedCount++;
      if (!res?.usedPidgets && !res?.fromCache) {
        await sleep(randomJitterMs(150, 300));
      }
    })));
  }

  if (refreshedPins.length > 0 && masterPinsToSync.length > 0) {
    await syncPinsToMasterCatalog(targetSql, masterPinsToSync, { competitor_id: targetId });
  }

  console.log(`\n✅ Worker #${workerIndex + 1}/${workerTotal} Complete: Refreshed ${refreshedCount}/${myCatalogSlice.length} pins.`);

  if (stepSummaryPath) {
    try {
      let md = `### 🐝 Swarm Worker #${workerIndex + 1}/${workerTotal} Summary (Creator #${targetId})\n\n`;
      md += `- **Assigned Catalog Slice**: **${myCatalogSlice.length}** pins\n`;
      md += `- **Refreshed via Pidgets / Fast-Path**: **${refreshedCount}** pins\n`;
      md += `- **Master Pins Synced to PostgreSQL**: **${masterPinsToSync.length}**\n\n`;
      fs.appendFileSync(stepSummaryPath, md, 'utf8');
    } catch (_) {}
  }
}
