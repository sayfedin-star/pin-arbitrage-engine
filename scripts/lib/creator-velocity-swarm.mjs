/**
 * scripts/lib/creator-velocity-swarm.mjs
 *
 * Extracted Mode B: Single-Account 20-Worker Swarm execution (100% Zero-Cookie profile,
 * boards & catalog hydration, `< 330 LOC`).
 * Re-exported via `scripts/lib/creator-velocity-phase2.mjs`.
 */

import fs from 'node:fs';
import { syncCompetitorProfile } from '../../src/modules/creators/competitors-crud.mjs';
import {
  syncCompetitorBoards,
  syncCompetitorBoardPins
} from '../../src/modules/creators/boards-service.mjs';
import { syncCompetitorPins } from '../../src/modules/creators/creator-ingest.mjs';
import {
  randomJitterMs,
  sleep
} from '../../src/core/pinterest/index.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { withDbRetry } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { shardModSql } from '../../src/lib/sql-guards.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import {
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays
} from '../../src/modules/workspaces/settings-helpers.mjs';
import {
  loadWatchlistCreatorContext,
  resolveCreatorSyncBounds,
  stampWatchlistCreatorSweep,
  updateCreatorPhase1Metadata,
  syncPinsToMasterCatalog
} from './creator-velocity-context.mjs';
import {
  prehydrateCreatorCatalogWithPidgets,
  processCreatorCatalogPin
} from './creator-velocity-pin-refresh.mjs';
import { matchesTargetBoard } from './creator-fleet-helpers.mjs';
import { parseTargetBoardsTokens } from '../../src/domain/board-matcher.mjs';
import { isCiRedactionEnabled, redactCreator, redactText } from '../../src/lib/ci-redaction.mjs';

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
    deadlineMs = null,
    syncCompetitorProfileFn = syncCompetitorProfile,
    syncCompetitorBoardsFn = syncCompetitorBoards,
    syncCompetitorPinsFn = syncCompetitorPins,
    syncCompetitorBoardPinsFn = syncCompetitorBoardPins,
    stampWatchlistCreatorSweepFn = stampWatchlistCreatorSweep
  } = {}
) {
  let targetAccount = targetAccountInput;
  let targetId = accountIdInput;

  if (!targetId) {
    const [row] = await targetSql`
      SELECT id, username
      FROM competitor_profiles
      WHERE username = ${String(targetAccount || '').replace(/^@+/, '').trim().toLowerCase()}
      LIMIT 1;
    `;
    if (!row) {
      console.error(`[-] FATAL: Account ${redactCreator(targetAccount, { env })} not found in database.`);
      process.exitCode = 1;
      return;
    }
    targetId = row.id;
    targetAccount = row.username;
  } else {
    const [row] = await targetSql`
      SELECT id, username FROM competitor_profiles WHERE id = ${targetId} LIMIT 1;
    `;
    if (row) {
      targetAccount = row.username || targetAccount;
    }
  }

  const { workspaceMap, folderWorkspaceMap } = await loadWatchlistCreatorContext(targetSql, { workspaceId: workspaceIdInput });
  const lowerTargetAccount = String(targetAccount || '').replace(/^@+/, '').trim().toLowerCase();
  const resolvedWid = workspaceIdInput ?? workspaceMap.get(lowerTargetAccount) ?? folderWorkspaceMap.get(lowerTargetAccount) ?? null;
  const syncBounds = resolveCreatorSyncBounds(env, { defaultMaxPages: maxPages });
  // Drive pulse-only strictly from explicit crawlMode (never locked by legacy shared profile_pulse_only metadata)
  const isPulseOnly = String(crawlMode || '').trim().toLowerCase() === 'pulse_only';
  const earlyStop = 3;
  const targetPages = isPulseOnly ? 1 : Math.min(2000, crawlMode === 'refresh' ? earlyStop : syncBounds.maxPages);

  const creatorLabel = redactCreator(targetAccount, { id: targetId, env });
  const ciRedact = isCiRedactionEnabled(env);
  console.log(`\n[*] Target Creator: ${creatorLabel} (ws=${resolvedWid ?? 'none'}, zero_cookie=true) [target: ${targetPages} pages, pulseOnly: ${isPulseOnly}]`);

  const runToken = String(
    env.CRAWL_RUN_ID ||
    (env.GITHUB_RUN_ID ? `${env.GITHUB_RUN_ID}_${env.GITHUB_RUN_ATTEMPT || '1'}` : null) ||
    `bucket_${Math.floor(Date.now() / 600000)}`
  );

  const targetBoardTokens = parseTargetBoardsTokens(targetBoardsInput).map((s) => s.toLowerCase());
  const hasTargetBoards = targetBoardTokens.length > 0;

  let wasPruned = false;
  let boardsReadyAnnounced = false;
  const announceBoardsReady = async () => {
    if (wasPruned || boardsReadyAnnounced) return;
    boardsReadyAnnounced = true;
    try {
      await withDbRetry(
        () => updateCreatorPhase1Metadata(targetSql, targetId, 'boards_ready', runToken),
        { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1200 }
      );
      console.log(`[*] [Phase 1: Worker 0] Announced boards_ready for parallel board swarm (token: ${runToken}).`);
    } catch (readyErr) {
      boardsReadyAnnounced = false;
      if (isFatalPgSqlError(readyErr)) throw readyErr;
      console.error('[Phase 1] Failed to announce boards_ready metadata:', redactSecrets(readyErr?.message || String(readyErr)));
    }
  };

  if (workerIndex === 0) {
    console.log(`\n[*] [Phase 1: Worker 0] Zero-cookie profile, board list, and feed sync for ${creatorLabel} (token: ${runToken})...`);
    await updateCreatorPhase1Metadata(targetSql, targetId, 'crawling_phase1', runToken).catch((metaErr) => {
      if (isFatalPgSqlError(metaErr)) throw metaErr;
      console.warn('[Phase 1] crawling_phase1 metadata warning:', redactSecrets(metaErr?.message || String(metaErr)));
    });

    try {
      try {
        const syncRes = await syncCompetitorProfileFn(targetSql, targetAccount, '', {
          pulseOnly: isPulseOnly,
          ...(workspaceIdInput ? { workspaceId: workspaceIdInput } : {})
        });
        if (syncRes?.pruned) {
          wasPruned = true;
          if (syncRes.unlinked_only || syncRes.deleted === false) {
            boardsReadyAnnounced = true;
            await withDbRetry(
              () => updateCreatorPhase1Metadata(targetSql, targetId, 'unlinked', runToken),
              { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1200 }
            ).catch((uErr) => {
              if (isFatalPgSqlError(uErr)) throw uErr;
              console.warn('[Phase 1] Failed to announce unlinked terminal barrier status:', redactSecrets(uErr?.message || String(uErr)));
            });
            console.log(`[*] [Phase 1: Worker 0] Unlinked dead (${syncRes.monthly_reach}/${syncRes.profile_views}) creator ${creatorLabel} for workspace ${resolvedWid ?? workspaceIdInput ?? 'unknown'}; stamped terminal 'unlinked' barrier (token: ${runToken}).`);
            return;
          }
          console.log(`[*] [Phase 1: Worker 0] Permanently pruned dead (${syncRes.monthly_reach}/${syncRes.profile_views}) creator ${creatorLabel}.`);
          return;
        }
      } catch (err) {
        if (isFatalPgSqlError(err)) throw err;
        console.warn('[Phase 1] Profile sync warning:', redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env })));
      }

      if (!isPulseOnly && !signal?.aborted) {
        try {
          await syncCompetitorBoardsFn(targetSql, targetId, targetAccount, '');
        } catch (err) {
          if (isFatalPgSqlError(err)) throw err;
          console.warn('[Phase 1] Boards sync warning:', redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env })));
        }

        // [F-14] Unblock peer board shards immediately once boards are stored (before the 40-page /_created/ crawl)
        await announceBoardsReady();

        if (hasTargetBoards) {
          console.log(`[*] [Phase 1: Worker 0] target_boards active (${ciRedact ? `${targetBoardTokens.length} board(s)` : targetBoardTokens.join(', ')}); skipping full-account /_created/ pin sync.`);
        } else if (!signal?.aborted) {
          try {
            await syncCompetitorPinsFn(targetSql, targetId, targetAccount, {
              mode: crawlMode === 'refresh' ? 'refresh' : 'sharded_boards',
              maxPages: targetPages,
              cookie: '',
              workspaceId: resolvedWid
            });
          } catch (err) {
            if (isFatalPgSqlError(err)) throw err;
            console.warn('[Phase 1] Pins discovery warning:', redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env })));
          }
        }
      } else {
        console.log(`[*] [Phase 1: Worker 0] Account ${creatorLabel} is pulse_only. Skipping board and pin catalog discovery.`);
      }
    } finally {
      await announceBoardsReady();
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
          SELECT
            id,
            COALESCE(
              metadata->'phase1_runs'->${runToken}->>'status',
              CASE WHEN metadata->>'phase1_run_id' = ${runToken} THEN metadata->>'phase1_status' ELSE NULL END
            ) AS status
          FROM competitor_profiles WHERE id = ${targetId};
        `, { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1200 });
      } catch (pollErr) {
        if (isFatalPgSqlError(pollErr)) throw pollErr;
        console.warn(`[Phase 1] Transient barrier poll warning: ${redactSecrets(redactText(pollErr?.message || String(pollErr), { handles: [targetAccount], env }))}`);
        await sleep(pollDelayMs);
        continue;
      }

      const [prof] = Array.isArray(rows) ? rows : [];
      if (!prof) {
        console.log('[Phase 1] Profile no longer exists (pruned as dead 0/0 or 1/1). Exiting cleanly.');
        return;
      }
      if (prof.status === 'unlinked' || prof.status === 'pruned') {
        console.log(`[Phase 1] Creator ${prof.status} for this workspace (dead 0/0 or 1/1). Exiting cleanly without Phase 1B/2.`);
        return;
      }
      if (prof.status === 'boards_ready' || prof.status === 'phase1_done') {
        console.log(`[Phase 1] Boards ready signal received from Worker 0 in ${((Date.now() - barrierStart) / 1000).toFixed(1)}s!`);
        break;
      }
      if (!isCI && prof.status !== 'crawling_phase1') {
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
      const boardSettled = await Promise.allSettled(myBoards.map((b) => boardSem.run(async () => {
        if (signal?.aborted || (deadlineMs && Date.now() >= deadlineMs)) return;
        try {
          await syncCompetitorBoardPinsFn(targetSql, targetId, targetAccount, b, {
            mode: 'discovery',
            maxPages: Math.min(20, targetPages),
            cookie: '',
            workspaceId: resolvedWid
          });
        } catch (bErr) {
          if (isFatalPgSqlError(bErr)) throw bErr;
          console.warn(`[Phase 1B] Board #${b?.board_id || 'unknown'} crawl warning:`, redactSecrets(redactText(bErr?.message || String(bErr), { handles: [targetAccount], env })));
        }
      })));
      const fatalBoard = boardSettled.find((s) => s.status === 'rejected' && isFatalPgSqlError(s.reason));
      if (fatalBoard) throw fatalBoard.reason;
    } catch (bQueryErr) {
      if (isFatalPgSqlError(bQueryErr)) throw bQueryErr;
      if (hasTargetBoards) matchedBoardIds = [];
      console.warn('[Phase 1B] Boards query warning:', redactSecrets(redactText(bQueryErr?.message || String(bQueryErr), { handles: [targetAccount], env })));
    }
  }

  if (workerIndex === 0) {
    await targetSql`UPDATE competitor_profiles SET updated_at = NOW() WHERE id = ${targetId};`.catch((updErr) => {
      if (isFatalPgSqlError(updErr)) throw updErr;
      console.warn('[Phase 1B] competitor_profiles updated_at warning:', redactSecrets(updErr?.message || String(updErr)));
    });
    if (!isPulseOnly && !hasTargetBoards && !wasPruned && !signal?.aborted) {
      await stampWatchlistCreatorSweepFn(targetSql, {
        username: targetAccount,
        workspaceId: workspaceIdInput,
        forceStamp: true
      }).catch((stampErr) => {
        if (isFatalPgSqlError(stampErr)) throw stampErr;
        console.warn('[Phase 1B] watchlist sweep timestamp warning:', redactSecrets(stampErr?.message || String(stampErr)));
      });
    }
  }

  if (signal?.aborted || (deadlineMs && Date.now() >= deadlineMs)) return;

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
      AND ${liveMasterPinPredicateSql(targetSql, 'ump')}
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
    const wsSettings = resolvedWid
      ? await getWorkspaceSettings(targetSql, resolvedWid).catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          console.warn(`[Phase 2] Workspace ${resolvedWid} settings lookup warning:`, redactSecrets(err?.message || String(err)));
          return null;
        })
      : null;
    const emptyAnnotationRetryEnabled = normalizeEmptyAnnotationRetryEnabled(wsSettings?.empty_annotation_retry_enabled, true);
    const emptyAnnotationRetryDays = normalizeEmptyAnnotationRetryDays(wsSettings?.empty_annotation_retry_days, 7);
    const pidgetsMap = await prehydrateCreatorCatalogWithPidgets(myCatalogSlice, {
      useFreshnessGate: true,
      useUmpFields: true,
      signal,
      emptyAnnotationRetryEnabled,
      emptyAnnotationRetryDays
    });
    const sem = new Semaphore(8);
    await Promise.allSettled(myCatalogSlice.map((p) => sem.run(async () => {
      if (signal?.aborted || (deadlineMs && Date.now() >= deadlineMs)) return;
      const res = await processCreatorCatalogPin(
        p,
        {
          fallbackUsername: targetAccount,
          competitorId: targetId,
          useFreshnessGate: true,
          useUmpFields: true,
          emptyAnnotationRetryEnabled,
          emptyAnnotationRetryDays
        },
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
