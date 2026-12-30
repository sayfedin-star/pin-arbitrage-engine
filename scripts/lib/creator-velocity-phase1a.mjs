/**
 * scripts/lib/creator-velocity-phase1a.mjs
 *
 * Phase 1A: Daily lightweight zero-cookie `UserResource/get` pulse, shared profile
 * metric / 10M+ ceiling record builder, and immediate zero-tolerance `(0, 0)` & `(1, 1)`
 * dead-account purge in the same pass.
 */

import { runInTx } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import {
  markCompetitorRemoved404,
  markExistingCreatorsPersonalChurn,
  pruneDeadZeroOneCreators
} from '../../src/modules/creators/competitors-crud.mjs';
import { syncCompetitorBoardsMetadata } from '../../src/modules/creators/boards-metadata-sync.mjs';
import { upsertCompetitorHistorySnapshotsBatchSql } from '../../src/modules/creators/competitors-snapshot-upsert-sql.mjs';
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
  loadCreatorHistoryBaselinesBatch
} from './creator-profile-metrics-queries.mjs';
import {
  classifyFetchedCreatorProfile,
  isExistingBusinessProfileRow,
  upsertCreatorNonBusinessCacheBatch,
  deleteCreatorNonBusinessCacheBatch,
  deleteCreatorProfileNegCacheBatch
} from '../../src/modules/workspaces/creator-metrics-due-sql.mjs';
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
    deleted_count: 0, deleted_ids: [], deleted_usernames: [], unlinked_ids: [],
    deleted_watchlist_count: 0, protected_ids: [], strike_recorded_ids: [], same_day_skipped_ids: [], tombstoned_count: 0, tombstoned_ids: []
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
  const unlinkedIdsSet = new Set();
  const protectedIdsSet = new Set();
  const strikeRecordedIdsSet = new Set();
  const sameDaySkippedIdsSet = new Set();
  const tombstonedIdsSet = new Set();
  let deletedWatchlistCount = 0;

  try {
    if (tombstoneEntries.length > 0) {
      const tombRes = await markCompetitorRemoved404(targetSql, { entries: tombstoneEntries });
      for (const tid of (tombRes?.tombstoned_ids || [])) {
        const n = toPositiveIntOrNull(tid);
        if (n !== null) { tombstonedIdsSet.add(n); protectedIdsSet.add(n); }
      }
      for (const sid of (tombRes?.strike_recorded_ids || [])) {
        const n = toPositiveIntOrNull(sid);
        if (n !== null) strikeRecordedIdsSet.add(n);
      }
      for (const did of (tombRes?.same_day_skipped_ids || [])) {
        const n = toPositiveIntOrNull(did);
        if (n !== null) sameDaySkippedIdsSet.add(n);
      }
    }
    if (inactiveIds.size > 0 && typeof pruneDeadZeroOneCreatorsFn === 'function') {
      const baseRes = await pruneDeadZeroOneCreatorsFn(targetSql, {
        competitorIds: [...inactiveIds].sort((a, b) => a - b),
        includeUnsynced: true, confirmedDead: true, deadReason: 'inactive'
      });
      for (const id of (baseRes?.deleted_ids || [])) { const n = toPositiveIntOrNull(id); if (n !== null) deletedIdsSet.add(n); }
      for (const id of (baseRes?.unlinked_ids || [])) { const n = toPositiveIntOrNull(id); if (n !== null) unlinkedIdsSet.add(n); }
      for (const u of (baseRes?.deleted_usernames || [])) { const c = normalizePinterestUsername(u) || String(u || '').toLowerCase().trim(); if (c) deletedUsernamesSet.add(c); }
      for (const pid of (baseRes?.protected_ids || [])) { const n = toPositiveIntOrNull(pid); if (n !== null) protectedIdsSet.add(n); }
      for (const sid of (baseRes?.strike_recorded_ids || [])) { const n = toPositiveIntOrNull(sid); if (n !== null) strikeRecordedIdsSet.add(n); }
      for (const did of (baseRes?.same_day_skipped_ids || [])) { const n = toPositiveIntOrNull(did); if (n !== null) sameDaySkippedIdsSet.add(n); }
      deletedWatchlistCount += Number(baseRes?.deleted_watchlist_count || 0);
    }
    const deletedIds = [...deletedIdsSet].sort((a, b) => a - b);
    const tombstonedIds = [...tombstonedIdsSet].sort((a, b) => a - b);
    return {
      deleted_count: deletedIds.length, deleted_ids: deletedIds, deleted_usernames: [...deletedUsernamesSet].sort(),
      unlinked_ids: [...unlinkedIdsSet].sort((a, b) => a - b),
      deleted_watchlist_count: deletedWatchlistCount, protected_ids: [...protectedIdsSet].sort((a, b) => a - b),
      strike_recorded_ids: [...strikeRecordedIdsSet].sort((a, b) => a - b),
      same_day_skipped_ids: [...sameDaySkippedIdsSet].sort((a, b) => a - b),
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
    return {
      accountsProcessed: 0, flushedCount: 0, failedBatches: 0, droppedCreators: 0, httpErrorCount: 0,
      deadIds: new Set(), deadPurgedIds: new Set(), tombstonedIds: new Set(), tombstonedCount: 0,
      personalIds: new Set(), personalChurnedIds: new Set(), personalChurnedCount: 0,
      strikeRecordedCount: 0, prunedCount: 0, boardsSyncedCount: 0, skippedBoardsCount: 0
    };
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
  let failedBatches = 0;
  let droppedCreators = 0;
  let httpErrorCount = 0;
  const pulseFlushSem = new Semaphore(1);
  const deadEntries = [];
  const deadIds = new Set();
  const deadPurgedIds = new Set();
  const tombstone404Entries = [];
  const tombstonedIds = new Set();
  const personalIds = new Set();
  const personalChurnedIds = new Set();
  const personalCacheById = new Map();
  const nonBizBatch = [];
  const usernameById = new Map();
  let strikeRecordedCount = 0;

  const flushPulseBatch = async (chunk) => {
    if (!chunk || chunk.length === 0) return;
    const sortedChunk = [...chunk].sort((a, b) => Number(a.competitor_id) - Number(b.competitor_id));
    const positiveHandles = sortedChunk
      .map((r) => usernameById.get(Number(r.competitor_id)) || r.username)
      .filter(Boolean);
    await pulseFlushSem.run(async () => {
      try {
        await runInTx(targetSql, async (tx) => {
          await flushProfilesFn(tx, sortedChunk);
          await upsertCompetitorHistorySnapshotsBatchSql(tx, sortedChunk);
          if (positiveHandles.length > 0) {
            await deleteCreatorNonBusinessCacheBatch(tx, positiveHandles);
            await deleteCreatorProfileNegCacheBatch(tx, positiveHandles);
          }
        });
        flushedCount += sortedChunk.length;
      } catch (flushErr) {
        if (isFatalPgSqlError(flushErr)) throw flushErr;
        failedBatches += 1;
        droppedCreators += sortedChunk.length;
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
        } else {
          httpErrorCount += 1;
        }
        return;
      }
      // Pre-flush Personal Account & Dead-Shell gate (1:1 with creator-profile-metrics.mjs).
      const isExistingBiz = isExistingBusinessProfileRow(acc);
      const classified = classifyFetchedCreatorProfile(res, cleanUser, { isExistingBusinessProfile: isExistingBiz });
      if (classified.classification === 'personal') {
        const cid = toPositiveIntOrNull(acc.id);
        if (cid !== null) {
          personalIds.add(cid);
          if (isExistingBiz) personalCacheById.set(cid, classified);
          else nonBizBatch.push(classified);
        } else {
          nonBizBatch.push(classified);
        }
        return;
      }
      if (classified.classification === 'dead_shell') {
        if (isExistingBiz) {
          deadEntries.push({ id: Number(acc.id), username: cleanUser, deadReason: 'inactive' });
          deadIds.add(Number(acc.id));
        }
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
      usernameById.set(Number(acc.id), cleanUser);
      pulseBuffer.push({
        competitor_id: Number(acc.id), ...metricFields,
        tracking_mode: acc.tracking_mode || 'full', custom_label: acc.custom_label || ''
      });
      liveBoardTargets.push({ competitorId: Number(acc.id), username: cleanUser, totalBoards: built.record.total_boards });
      if (pulseBuffer.length >= batchSize) await flushPulseBatch(pulseBuffer.splice(0, batchSize));
    } catch (pErr) {
      if (isFatalPgSqlError(pErr)) throw pErr;
      httpErrorCount += 1;
      console.warn(`[!] [Phase 1A] Pulse sync warning for ${redactCreator(cleanUser, { id: acc.id })}:`, redactSecrets(pErr?.message || String(pErr)));
    } finally {
      accountsProcessed++;
      if (accountsProcessed % 50 === 0) console.log(`  [Phase 1A Progress] Inspected ${accountsProcessed}/${accounts.length} active creators...`);
      if (!skipJitter) await sleep(randomJitterMs(120, 250));
    }
  })));

  if (pulseBuffer.length > 0) await flushPulseBatch(pulseBuffer.splice(0, pulseBuffer.length));

  let personalChurnedCount = 0;
  if (personalIds.size > 0 || nonBizBatch.length > 0) {
    try {
      const cacheToWrite = [...nonBizBatch];
      if (personalIds.size > 0) {
        const churnRes = await markExistingCreatorsPersonalChurn(targetSql, [...personalIds]);
        personalChurnedCount = Number(churnRes?.churned_count || 0);
        for (const cid of (churnRes?.churned_ids || [])) {
          const n = toPositiveIntOrNull(cid);
          if (n !== null) personalChurnedIds.add(n);
        }
        strikeRecordedCount +=
          (Array.isArray(churnRes?.strike_recorded_ids) ? churnRes.strike_recorded_ids.length : Number(churnRes?.strike_recorded_count || 0)) +
          (Array.isArray(churnRes?.same_day_skipped_ids) ? churnRes.same_day_skipped_ids.length : 0);
        for (const [cid, classified] of personalCacheById.entries()) {
          if (personalChurnedIds.has(cid)) cacheToWrite.push(classified);
        }
      }
      if (cacheToWrite.length > 0) await upsertCreatorNonBusinessCacheBatch(targetSql, cacheToWrite);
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
      for (const tid of (tombRes?.tombstoned_ids || [])) {
        const n = toPositiveIntOrNull(tid);
        if (n !== null) tombstonedIds.add(n);
      }
      strikeRecordedCount +=
        (Array.isArray(tombRes?.strike_recorded_ids) ? tombRes.strike_recorded_ids.length : Number(tombRes?.strike_recorded_count || 0)) +
        (Array.isArray(tombRes?.same_day_skipped_ids) ? tombRes.same_day_skipped_ids.length : 0);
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
      for (const did of [...(pruneRes?.deleted_ids || []), ...(pruneRes?.unlinked_ids || [])]) {
        const n = toPositiveIntOrNull(did);
        if (n !== null) deadPurgedIds.add(n);
      }
      strikeRecordedCount +=
        (Array.isArray(pruneRes?.strike_recorded_ids) ? pruneRes.strike_recorded_ids.length : 0) +
        (Array.isArray(pruneRes?.same_day_skipped_ids) ? pruneRes.same_day_skipped_ids.length : 0) +
        (Array.isArray(pruneRes?.protected_ids) ? pruneRes.protected_ids.length : 0);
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

  console.log(`[✓] [Phase 1A] Completed batch pulse for ${accounts.length} creators (flushed=${flushedCount}, failedBatches=${failedBatches}, dropped=${droppedCreators}, httpErrors=${httpErrorCount}, boardsMeta=${boardsSyncedCount}, boardsSkipped=${skippedBoardsCount}, tombstoned404=${tombstonedCount}, personalChurned=${personalChurnedCount}, strikeRecorded=${strikeRecordedCount}, pruned=${prunedCount}).`);
  return {
    accountsProcessed, flushedCount, failedBatches, droppedCreators, httpErrorCount,
    deadIds, deadPurgedIds, tombstonedIds, tombstonedCount,
    personalIds, personalChurnedIds, personalChurnedCount,
    strikeRecordedCount, prunedCount, boardsSyncedCount, skippedBoardsCount
  };
}
