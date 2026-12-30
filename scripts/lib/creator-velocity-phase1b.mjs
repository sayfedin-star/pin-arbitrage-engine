/**
 * scripts/lib/creator-velocity-phase1b.mjs
 *
 * Phase 1B: Watchlisted `full_sweep` execution (Incremental 7d Fast-Sync +
 * weekly Board totals/gains refresh). Runs 100% zero-cookie without any auth
 * cookie gate, stamping `last_swept_at` & `next_sweep_at` using
 * `workspace_settings.watchlist_sweep_interval_days`.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { syncCompetitorProfile } from '../../src/modules/creators/competitors-crud.mjs';
import { isNonActiveProfileSyncResult } from '../../src/modules/creators/competitors-profile-sync-helpers.mjs';
import { syncFullCreatorCatalog } from '../../src/modules/creators/creator-harvest-and-archive.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import {
  INCREMENTAL_SWEEP_CUTOFF_DAYS,
  resolveCreatorSyncBounds,
  stampWatchlistCreatorSweep
} from './creator-velocity-context.mjs';
import { redactCreator } from '../../src/lib/ci-redaction.mjs';

/**
 * Runs Phase 1B zero-cookie Full Sweep ONLY for eligible watchlisted creators:
 *   - `ww.sweep_mode = 'full_sweep'`
 *   - `COALESCE(ww.is_paused, FALSE) = FALSE`
 *   - `(ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)`
 */
export async function runPhase1BWatchlistFullSweep(
  targetSql,
  accounts = [],
  watchlistContext = {},
  {
    workspaceId = null,
    maxPages = 500,
    personalBoardsOnly = true,
    excludeIds = null,
    skipProfileCheck = true,
    incrementalDays = INCREMENTAL_SWEEP_CUTOFF_DAYS,
    nowMs = Date.now(),
    deadlineMs = null,
    env = process.env,
    signal = null,
    syncCompetitorProfileFn = syncCompetitorProfile,
    syncFullCreatorCatalogFn = syncFullCreatorCatalog,
    stampWatchlistCreatorSweepFn = stampWatchlistCreatorSweep
  } = {}
) {
  const dueMap = watchlistContext?.fullSweepDueMap instanceof Map ? watchlistContext.fullSweepDueMap : new Map();
  const excludedSet = excludeIds instanceof Set ? excludeIds : new Set(Array.isArray(excludeIds) ? excludeIds : []);
  const syncBounds = resolveCreatorSyncBounds(env, { defaultMaxPages: maxPages });
  const cutoffIso = new Date(nowMs - (Math.max(1, Number(incrementalDays) || INCREMENTAL_SWEEP_CUTOFF_DAYS) * 86_400_000)).toISOString();

  const dueAccounts = [];
  for (const acc of (Array.isArray(accounts) ? accounts : [])) {
    if (!acc || excludedSet.has(Number(acc.id))) continue;
    const cleanUser = String(acc.username || '').replace(/^@+/, '').trim();
    const lowerUser = cleanUser.toLowerCase();
    if (!lowerUser) continue;
    const dueEntries = dueMap.get(lowerUser);
    if (Array.isArray(dueEntries) && dueEntries.length > 0) {
      dueAccounts.push({ acc, cleanUser, lowerUser, dueEntries });
    }
  }

  if (dueAccounts.length === 0 || signal?.aborted) {
    return { eligibleCount: 0, attemptedCount: 0, sweptCount: 0, stampedCount: 0, skippedCount: Math.max(0, (accounts?.length || 0)), errors: [] };
  }

  console.log(`\n[*] [Phase 1B] Executing Zero-Cookie Full Sweep for ${dueAccounts.length} due full_sweep creator(s) (incremental=${incrementalDays}d)...`);
  let attemptedCount = 0;
  let sweptCount = 0;
  let stampedCount = 0;
  const errors = [];

  const fullSem = new Semaphore(Math.min(3, Math.max(1, dueAccounts.length)));
  const settled = await Promise.allSettled(dueAccounts.map(({ acc, cleanUser, dueEntries }, idx) => fullSem.run(async () => {
    if (signal?.aborted || (deadlineMs && Date.now() >= deadlineMs)) return;
    const primaryWorkspaceId = workspaceId ?? dueEntries[0]?.workspace_id ?? null;

    const creatorLabel = redactCreator(cleanUser, { id: acc.id, env });
    console.log(`[Phase 1B: ${idx + 1}/${dueAccounts.length}] Zero-Cookie Full Sweep: ${creatorLabel} (ws=${primaryWorkspaceId}, dueWorkspaces=${dueEntries.length})`);

    if (!skipProfileCheck) {
      try {
        const syncRes = await syncCompetitorProfileFn(targetSql, cleanUser, '', {
          pulseOnly: false
        });
        if (isNonActiveProfileSyncResult(syncRes) || syncRes?.reason === 'DEAD_ZERO_OR_ONE_CREATOR') {
          console.log(`[*] [Phase 1B] Skipping full sweep for non-active creator ${creatorLabel} (reason=${syncRes?.reason || 'non_active'}).`);
          return;
        }
      } catch (pErr) {
        if (isFatalPgSqlError(pErr)) throw pErr;
        console.warn(`[!] [Phase 1B] Profile check warning for ${creatorLabel}:`, redactSecrets(pErr?.message || String(pErr)));
      }
    }

    if (signal?.aborted) return;

    attemptedCount += 1;
    try {
      const catalogRes = await syncFullCreatorCatalogFn(targetSql, acc.id, cleanUser, {
        maxPages: syncBounds.maxPages,
        maxPagesPerBoard: syncBounds.maxPagesPerBoard,
        maxBoards: syncBounds.maxBoards,
        maxDurationMs: syncBounds.maxDurationMs,
        cookie: '',
        syncBoardsFirst: true,
        personalBoardsOnly,
        workspaceId: primaryWorkspaceId,
        incremental: true,
        fastJitter: true,
        incrementalDays,
        stopBeforeTimestamp: cutoffIso,
        signal
      });

      const blockedStop = ['aborted', 'rate_limited', 'circuit_breaker_open'].includes(catalogRes?.stopped_reason);
      if (catalogRes?.ok !== false && !blockedStop) {
        sweptCount++;
        const hasCampaignFullSweep = dueEntries.some((e) => e?.source === 'campaign_full_sweep');
        const stamped = await stampWatchlistCreatorSweepFn(targetSql, {
          username: cleanUser,
          workspaceId,
          ...(hasCampaignFullSweep ? { includeCampaignStamp: true } : {})
        });
        stampedCount += Array.isArray(stamped) ? stamped.length : 0;
      } else if (catalogRes?.ok === false && !blockedStop && !(Array.isArray(catalogRes?.errors) && catalogRes.errors.length > 0)) {
        errors.push(redactSecrets(String(catalogRes?.error || `Full sweep returned ok=false for ${creatorLabel}`)));
      }

      console.log(
        `[✓] [Phase 1B] ${creatorLabel} full sweep: boards=${catalogRes?.boards_crawled || 0}/${catalogRes?.boards_found || 0}, ` +
        `board_pins=${catalogRes?.board_pins_ingested || 0}, created_pins=${catalogRes?.created_pins_ingested || 0}, ` +
        `errors=${catalogRes?.errors?.length || 0}`
      );
      if (!blockedStop && Array.isArray(catalogRes?.errors) && catalogRes.errors.length > 0) {
        errors.push(...catalogRes.errors.map((e) => redactSecrets(typeof e === 'string' ? e : (e?.message || JSON.stringify(e)))));
      }
    } catch (catErr) {
      if (isFatalPgSqlError(catErr)) throw catErr;
      const safeErr = redactSecrets(catErr?.message || String(catErr));
      console.warn(`[!] [Phase 1B] Full sweep error for ${creatorLabel}:`, safeErr);
      errors.push(safeErr);
    }

    await targetSql`
      UPDATE competitor_profiles
      SET updated_at = NOW()
      WHERE id = ${acc.id};
    `.catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`[!] [Phase 1B] Failed updating timestamp for ${creatorLabel}:`, redactSecrets(err?.message || String(err)));
    });
  })));
  const firstFatal = settled.find((s) => s.status === 'rejected' && isFatalPgSqlError(s.reason));
  if (firstFatal) throw firstFatal.reason;

  return {
    eligibleCount: dueAccounts.length,
    attemptedCount,
    sweptCount,
    stampedCount,
    skippedCount: Math.max(0, (accounts?.length || 0) - dueAccounts.length),
    errors
  };
}

/**
 * Orchestrates Mode A (`creator_sweep`) Phases 1A -> 1B for a worker's assigned creators.
 * Strictly honors `crawlMode === 'pulse_only'` by running Phase 1A profile pulse + dead-account
 * pruning while skipping Phase 1B watchlist full board sweeps.
 */
export async function runModeACreatorSweep(
  dbSql,
  myAccounts = [],
  cfg = {},
  {
    env = process.env,
    signal = null,
    deadlineMs = null,
    loadWatchlistCreatorContextFn,
    runPhase1ABatchPulseFn,
    runPhase1BWatchlistFullSweepFn = runPhase1BWatchlistFullSweep
  } = {}
) {
  const isPulseOnly = String(cfg?.crawlMode || '').trim().toLowerCase() === 'pulse_only';
  const watchlistContext = typeof loadWatchlistCreatorContextFn === 'function'
    ? await loadWatchlistCreatorContextFn(dbSql, { workspaceId: cfg.workspaceIdInput })
    : {};
  const dailyBlocked = watchlistContext?.dailyMetricsBlockedUsernames instanceof Set
    ? watchlistContext.dailyMetricsBlockedUsernames
    : null;
  const phase1aAccounts = (dailyBlocked && dailyBlocked.size > 0)
    ? (Array.isArray(myAccounts) ? myAccounts : []).filter((acc) => {
        const u = String(acc?.username || '').replace(/^@+/, '').trim().toLowerCase();
        return !u || !dailyBlocked.has(u);
      })
    : myAccounts;

  // PHASE 1A: Daily lightweight zero-cookie UserResource/get + immediate 0/0 & 1/1 purge
  const phase1aRes = await runPhase1ABatchPulseFn(dbSql, phase1aAccounts, { signal });
  if (signal?.aborted) {
    return {
      aborted: true,
      phase1aRes,
      phase1bRes: { eligibleCount: 0, attemptedCount: 0, sweptCount: 0, stampedCount: 0, skippedCount: myAccounts.length, errors: [] }
    };
  }

  if (isPulseOnly) {
    console.log('[*] [Mode A: pulse_only] Skipping Phase 1B watchlist full_sweep boards.');
    return {
      aborted: false,
      phase1aRes,
      phase1bRes: {
        eligibleCount: 0,
        attemptedCount: 0,
        sweptCount: 0,
        stampedCount: 0,
        skippedCount: Array.isArray(myAccounts) ? myAccounts.length : 0,
        skippedReason: 'pulse_only',
        errors: []
      }
    };
  }

  // PHASE 1B: Watchlisted Full Sweep (100% zero-cookie; incremental 7d + weekly boards)
  const phase1aExcludedIds = new Set([
    ...(phase1aRes?.deadPurgedIds ?? phase1aRes?.deadIds ?? []),
    ...(phase1aRes?.tombstonedIds || []),
    ...(phase1aRes?.personalChurnedIds ?? phase1aRes?.personalIds ?? [])
  ]);
  const phase1bRes = await runPhase1BWatchlistFullSweepFn(dbSql, myAccounts, watchlistContext, {
    workspaceId: cfg.workspaceIdInput,
    maxPages: cfg.maxPages,
    personalBoardsOnly: cfg.personalBoardsOnly,
    excludeIds: phase1aExcludedIds,
    skipProfileCheck: true,
    deadlineMs,
    env,
    signal
  });
  if (signal?.aborted || (deadlineMs && Date.now() >= deadlineMs)) {
    return {
      aborted: Boolean(signal?.aborted),
      softWallClockHit: Boolean(deadlineMs && Date.now() >= deadlineMs),
      phase1aRes,
      phase1bRes
    };
  }

  return { aborted: false, phase1aRes, phase1bRes };
}
