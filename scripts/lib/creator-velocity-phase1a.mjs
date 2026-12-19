/**
 * scripts/lib/creator-velocity-phase1a.mjs
 *
 * Phase 1A: Daily lightweight zero-cookie `UserResource/get` pulse, shared profile
 * metric / 10M+ ceiling record builder, and immediate zero-tolerance `(0, 0)` & `(1, 1)`
 * dead-account purge in the same pass.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import {
  markCompetitorRemoved404,
  pruneDeadZeroOneCreators
} from '../../src/modules/creators/competitors-crud.mjs';
import { syncCompetitorBoardsMetadata } from '../../src/modules/creators/boards-metadata-sync.mjs';
import { PINTEREST_CLAMP_VALUE, PINTEREST_CEILING_VALUE } from '../../src/core/pinterest/pin-metrics.mjs';
import {
  randomJitterMs,
  sleep,
  fetchUserResource
} from '../../src/core/pinterest/index.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { redactCreator } from '../../src/lib/ci-redaction.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import { runSettledFatalSafe } from './fleet-runner.mjs';
import {
  buildCreatorProfileMetricRecord,
  loadCreatorHistoryBaselinesBatch,
  markExistingCreatorsPersonalChurn
} from './creator-profile-metrics-queries.mjs';
import {
  classifyFetchedCreatorProfile,
  upsertCreatorNonBusinessCacheBatch
} from '../../src/modules/fanout/creator-metrics-due-sql.mjs';
import { flushCreatorProfilesChunk } from './creator-velocity-context.mjs';
import { syncPhase1ABoardsMetadataPass } from './creator-velocity-board-gate.mjs';

/**
 * Delegates dead `(0, 0)` / `(1, 1)` / `404` creator candidates to the single-strike
 * `pruneDeadZeroOneCreators` gate (protecting ONLY explicit user-watchlisted creators).
 */
export async function purgeDeadCreatorsImmediate(
  targetSql,
  deadEntries = [],
  { pruneDeadZeroOneCreatorsFn = pruneDeadZeroOneCreators, deadReason = 'inactive' } = {}
) {
  const emptyRes = {
    deleted_count: 0, deleted_ids: [], deleted_usernames: [],
    deleted_watchlist_count: 0, protected_ids: [], tombstoned_count: 0, tombstoned_ids: []
  };
  if (!targetSql || !Array.isArray(deadEntries) || deadEntries.length === 0) return emptyRes;

  const inactiveIds = new Set();
  const tombstoneEntries = [];
  for (const item of deadEntries) {
    const id = toPositiveIntOrNull(typeof item === 'object' && item !== null ? item.id : item);
    if (id === null) continue;
    const rawReason = String((typeof item === 'object' && item !== null && item.deadReason) ? item.deadReason : deadReason).trim().toLowerCase();
    if (rawReason === 'not_found' || rawReason === 'gone' || rawReason === 'removed_404') {
      tombstoneEntries.push({ id, httpStatus: (Number(item?.httpStatus ?? item?.status) === 410 || rawReason === 'gone') ? 410 : 404 });
    } else {
      inactiveIds.add(id);
    }
  }

  const deletedIdsSet = new Set();
  const deletedUsernamesSet = new Set();
  const protectedIdsSet = new Set();
  const tombstonedIdsSet = new Set();
  let deletedWatchlistCount = 0;

  try {
    if (tombstoneEntries.length > 0) {
      const tombRes = await markCompetitorRemoved404(targetSql, { entries: tombstoneEntries });
      for (const tid of (tombRes?.tombstoned_ids || [])) {
        const n = toPositiveIntOrNull(tid);
        if (n !== null) { tombstonedIdsSet.add(n); protectedIdsSet.add(n); }
      }
    }
    if (inactiveIds.size > 0 && typeof pruneDeadZeroOneCreatorsFn === 'function') {
      const baseRes = await pruneDeadZeroOneCreatorsFn(targetSql, {
        competitorIds: [...inactiveIds].sort((a, b) => a - b),
        includeUnsynced: true, confirmedDead: true, deadReason: 'inactive'
      });
      for (const id of (baseRes?.deleted_ids || [])) { const n = toPositiveIntOrNull(id); if (n !== null) deletedIdsSet.add(n); }
      for (const u of (baseRes?.deleted_usernames || [])) { const c = normalizePinterestUsername(u) || String(u || '').toLowerCase().trim(); if (c) deletedUsernamesSet.add(c); }
      for (const pid of (baseRes?.protected_ids || [])) { const n = toPositiveIntOrNull(pid); if (n !== null) protectedIdsSet.add(n); }
      deletedWatchlistCount += Number(baseRes?.deleted_watchlist_count || 0);
    }
    const deletedIds = [...deletedIdsSet].sort((a, b) => a - b);
    const tombstonedIds = [...tombstonedIdsSet].sort((a, b) => a - b);
    return {
      deleted_count: deletedIds.length, deleted_ids: deletedIds, deleted_usernames: [...deletedUsernamesSet].sort(),
      deleted_watchlist_count: deletedWatchlistCount, protected_ids: [...protectedIdsSet].sort((a, b) => a - b),
      tombstoned_count: tombstonedIds.length, tombstoned_ids: tombstonedIds
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[Phase 1A] pruneDeadZeroOneCreators delegation warning:', redactSecrets(err?.message || String(err)));
    return emptyRes;
  }
}

/**
 * Phase 1A: Daily lightweight zero-cookie `UserResource/get` pulse + owner-locked zero-cookie
 * `BoardsResource/get` metadata delta sync with immediate single-strike `(0, 0)` / `(1, 1)` / `404` purge.
 */
export async function runPhase1ABatchPulse(
  targetSql,
  accounts = [],
  {
    signal = null, fetchUserResourceFn = fetchUserResource, flushProfilesFn = flushCreatorProfilesChunk,
    pruneDeadZeroOneCreatorsFn = pruneDeadZeroOneCreators, syncBoardsMetadataFn = syncCompetitorBoardsMetadata,
    syncBoardsMetadata = undefined, ownerLockedBoardsMeta = true, workspaceId = null,
    concurrency = 6, batchSize = 100, skipJitter = false
  } = {}
) {
  if (!Array.isArray(accounts) || accounts.length === 0 || signal?.aborted) {
    return { accountsProcessed: 0, flushedCount: 0, deadIds: new Set(), prunedCount: 0, boardsSyncedCount: 0, skippedBoardsCount: 0 };
  }
  const liveBoardTargets = [];
  const shouldSyncBoardsMeta = syncBoardsMetadata !== undefined
    ? Boolean(syncBoardsMetadata)
    : (syncBoardsMetadataFn !== syncCompetitorBoardsMetadata || fetchUserResourceFn === fetchUserResource);

  console.log(`\n[*] [Phase 1A] Lightweight Zero-Cookie Pulse for ${accounts.length} active creator(s) (Semaphore: ${concurrency}, Batch: ${batchSize})...`);
  const accountIds = accounts.map((a) => toPositiveIntOrNull(a.id)).filter((id) => id !== null);
  let historyMap = new Map();
  if (accountIds.length > 0) {
    try {
      historyMap = await loadCreatorHistoryBaselinesBatch(targetSql, accountIds);
    } catch (hErr) {
      if (isFatalPgSqlError(hErr)) throw hErr;
      console.warn('[Phase 1A] Batch history baseline lookup warning:', redactSecrets(hErr?.message || String(hErr)));
    }
  }

  const pulseBuffer = [];
  let accountsProcessed = 0;
  let flushedCount = 0;
  const pulseFlushSem = new Semaphore(1);
  const deadEntries = [];
  const deadIds = new Set();
  const tombstone404Entries = [];
  const tombstonedIds = new Set();
  const personalIds = new Set();
  const personalCacheEntries = [];

  const flushPulseBatch = async (chunk) => {
    if (!chunk || chunk.length === 0) return;
    const sortedChunk = [...chunk].sort((a, b) => Number(a.competitor_id) - Number(b.competitor_id));
    await pulseFlushSem.run(async () => {
      try {
        await flushProfilesFn(targetSql, sortedChunk);
        const snapReachExpr = () => targetSql`CASE WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_history_snapshots.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN competitor_history_snapshots.monthly_reach WHEN EXCLUDED.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} WHEN EXCLUDED.monthly_reach > 0 THEN EXCLUDED.monthly_reach ELSE competitor_history_snapshots.monthly_reach END`;
        const snapViewsExpr = () => targetSql`CASE WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND competitor_history_snapshots.profile_views > ${PINTEREST_CEILING_VALUE} THEN competitor_history_snapshots.profile_views WHEN EXCLUDED.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} WHEN EXCLUDED.profile_views > 0 THEN EXCLUDED.profile_views ELSE competitor_history_snapshots.profile_views END`;
        await targetSql`
          INSERT INTO competitor_history_snapshots (
            competitor_id, monthly_reach, profile_views, follower_count,
            total_pins, total_boards, recorded_date, metadata
          )
          SELECT
            u.competitor_id,
            CASE WHEN u.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} ELSE u.monthly_reach END,
            CASE WHEN u.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} ELSE u.profile_views END,
            u.follower_count,
            u.total_pins, u.total_boards, (NOW() AT TIME ZONE 'UTC')::date, COALESCE(u.snap_meta, '{}'::jsonb)
          FROM jsonb_to_recordset(${jsonbParam(targetSql, sortedChunk)}) AS u(
            competitor_id int, monthly_reach bigint, profile_views bigint,
            follower_count int, total_pins int, total_boards int, snap_meta jsonb
          )
          ON CONFLICT (competitor_id, recorded_date) DO UPDATE SET
            monthly_reach = ${snapReachExpr()},
            profile_views = ${snapViewsExpr()},
            follower_count = CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_history_snapshots.follower_count END,
            total_pins = GREATEST(competitor_history_snapshots.total_pins, EXCLUDED.total_pins),
            total_boards = GREATEST(competitor_history_snapshots.total_boards, EXCLUDED.total_boards),
            metadata = (CASE WHEN jsonb_typeof(competitor_history_snapshots.metadata) = 'object' THEN competitor_history_snapshots.metadata ELSE '{}'::jsonb END)
              || (CASE WHEN jsonb_typeof(EXCLUDED.metadata) = 'object' THEN EXCLUDED.metadata ELSE '{}'::jsonb END)
          WHERE (${snapReachExpr()}) IS DISTINCT FROM competitor_history_snapshots.monthly_reach
            OR (${snapViewsExpr()}) IS DISTINCT FROM competitor_history_snapshots.profile_views
            OR (CASE WHEN EXCLUDED.follower_count > 0 THEN EXCLUDED.follower_count ELSE competitor_history_snapshots.follower_count END) IS DISTINCT FROM competitor_history_snapshots.follower_count
            OR GREATEST(competitor_history_snapshots.total_pins, EXCLUDED.total_pins) IS DISTINCT FROM competitor_history_snapshots.total_pins
            OR GREATEST(competitor_history_snapshots.total_boards, EXCLUDED.total_boards) IS DISTINCT FROM competitor_history_snapshots.total_boards;
        `;
        flushedCount += sortedChunk.length;
      } catch (flushErr) {
        if (isFatalPgSqlError(flushErr)) throw flushErr;
        console.warn('[Phase 1A] Batch pulse upsert warning:', redactSecrets(flushErr?.message || String(flushErr)));
      }
    });
  };

  const pulseSem = new Semaphore(Math.max(1, Number(concurrency) || 6));
  await runSettledFatalSafe(accounts.map((acc) => pulseSem.run(async () => {
    if (signal?.aborted) return;
    const cleanUser = normalizePinterestUsername(acc?.username);
    if (!cleanUser) return;
    try {
      const res = await fetchUserResourceFn(cleanUser, '');
      if (!res?.ok) {
        const rawStatus = Number(res?.httpStatus ?? res?.status ?? 0);
        if (res?.notFound === true || rawStatus === 404 || rawStatus === 410) {
          tombstone404Entries.push({ id: Number(acc.id), username: cleanUser, httpStatus: rawStatus === 410 ? 410 : 404 });
          tombstonedIds.add(Number(acc.id));
        }
        return;
      }
      // Pre-flush Personal Account gate (1:1 with creator-profile-metrics.mjs): personal churns, never flushes.
      const classified = classifyFetchedCreatorProfile(res, cleanUser);
      if (classified.classification === 'personal') {
        personalIds.add(Number(acc.id));
        personalCacheEntries.push(classified);
        return;
      }
      const hist = historyMap.get(Number(acc.id)) || {};
      const built = buildCreatorProfileMetricRecord({ ...acc, username: cleanUser }, res, hist, { mode: 'pulse' });
      if (built.dead) {
        deadEntries.push({ id: Number(acc.id), username: cleanUser, deadReason: 'inactive' });
        deadIds.add(Number(acc.id));
        return;
      }
      const { username: _unused, ...metricFields } = built.record;
      pulseBuffer.push({
        competitor_id: Number(acc.id), ...metricFields,
        tracking_mode: acc.tracking_mode || 'full', custom_label: acc.custom_label || ''
      });
      liveBoardTargets.push({ competitorId: Number(acc.id), username: cleanUser, totalBoards: built.record.total_boards });
      if (pulseBuffer.length >= batchSize) await flushPulseBatch(pulseBuffer.splice(0, batchSize));
    } catch (pErr) {
      if (isFatalPgSqlError(pErr)) throw pErr;
      console.warn(`[!] [Phase 1A] Pulse sync warning for ${redactCreator(cleanUser, { id: acc.id })}:`, redactSecrets(pErr?.message || String(pErr)));
    } finally {
      accountsProcessed++;
      if (accountsProcessed % 50 === 0) console.log(`  [Phase 1A Progress] Inspected ${accountsProcessed}/${accounts.length} active creators...`);
      if (!skipJitter) await sleep(randomJitterMs(120, 250));
    }
  })));

  if (pulseBuffer.length > 0) await flushPulseBatch(pulseBuffer.splice(0, pulseBuffer.length));

  let personalChurnedCount = 0;
  if (personalIds.size > 0) {
    try {
      personalChurnedCount = (await markExistingCreatorsPersonalChurn(targetSql, [...personalIds])).churned_count;
      await upsertCreatorNonBusinessCacheBatch(targetSql, personalCacheEntries);
    } catch (churnErr) {
      if (isFatalPgSqlError(churnErr)) throw churnErr;
      console.warn('[!] [Phase 1A] Personal churn warning:', redactSecrets(churnErr?.message || String(churnErr)));
    }
  }

  let tombstonedCount = 0;
  if (tombstone404Entries.length > 0) {
    try {
      const tombRes = await markCompetitorRemoved404(targetSql, { entries: tombstone404Entries });
      tombstonedCount = Number(tombRes?.tombstoned_count || 0);
    } catch (tombErr) {
      if (isFatalPgSqlError(tombErr)) throw tombErr;
      console.warn('[!] [Phase 1A] Removed 404 tombstone warning:', redactSecrets(tombErr?.message || String(tombErr)));
    }
  }

  let prunedCount = 0;
  if (deadEntries.length > 0) {
    try {
      const pruneRes = await purgeDeadCreatorsImmediate(targetSql, deadEntries, { pruneDeadZeroOneCreatorsFn });
      prunedCount = Number(pruneRes?.deleted_count || 0);
      console.log(`[✓] [Phase 1A] Permanently purged ${prunedCount} dead (0/0 or 1/1) creator account(s) immediately.`);
    } catch (pruneErr) {
      if (isFatalPgSqlError(pruneErr)) throw pruneErr;
      console.warn('[!] [Phase 1A] Dead creator immediate purge warning:', redactSecrets(pruneErr?.message || String(pruneErr)));
    }
  }

  let boardsSyncedCount = 0;
  let skippedBoardsCount = 0;
  if (shouldSyncBoardsMeta && liveBoardTargets.length > 0 && typeof syncBoardsMetadataFn === 'function' && !signal?.aborted) {
    const boardsPass = await syncPhase1ABoardsMetadataPass(targetSql, liveBoardTargets, {
      ownerLockedBoardsMeta, workspaceId, syncBoardsMetadataFn, concurrency, skipJitter, signal
    });
    boardsSyncedCount = boardsPass.boardsSyncedCount;
    skippedBoardsCount = boardsPass.skippedBoardsCount;
  }

  console.log(`[✓] [Phase 1A] Completed batch pulse for ${accounts.length} creators (flushed=${flushedCount}, boardsMeta=${boardsSyncedCount}, boardsSkipped=${skippedBoardsCount}, tombstoned404=${tombstonedCount}, personalChurned=${personalChurnedCount}, pruned=${prunedCount}).`);
  return { accountsProcessed, flushedCount, deadIds, tombstonedIds, tombstonedCount, personalIds, personalChurnedCount, prunedCount, boardsSyncedCount, skippedBoardsCount };
}
