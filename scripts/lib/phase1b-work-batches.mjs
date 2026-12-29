/**
 * scripts/lib/phase1b-work-batches.mjs
 *
 * Layer-6 Dynamic Phase-1B Work-Stealing Queue Orchestrator (`<= 418 NL`, 0 SCCs).
 * Lazily seeds deterministic priority-ordered pin batches into `public.phase1b_work_batches`
 * under a transaction-scoped advisory lock, claims batches via `FOR UPDATE OF wb SKIP LOCKED`
 * hitting `idx_p1b_wb_claimable` with 0 Sort nodes, and lease-fences completion, partial requeue,
 * terminal failure, and ad-hoc single-worker cleanup.
 */

import crypto from 'node:crypto';
import { jsonbParam, runInTx } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { globalPidgetsCircuitBreaker } from '../../src/lib/circuit-breaker.mjs';
import { normalizePositiveIntList } from '../../src/lib/validators.mjs';
import { clampInt, toPositiveIntOrNull } from './fleet-matrix.mjs';
import { resolvePhase1BEmptyAnnotationRetryConfig } from './keyword-velocity-hydrate.mjs';
import { PHASE1B_SOFT_WALL_CLOCK_MS, inspectAndFlushVelocitySlice } from './keyword-velocity-phase1b.mjs';
import { discoverOrderedDueVelocityPins } from './phase1b-due-pins-sql.mjs';

const PHASE1B_MAX_BATCH_PINS = 500;
const PHASE1B_BATCH_LEASE_SECONDS = 300;
const MAX_PHASE1B_BATCH_ATTEMPTS = 3;
const MAX_PHASE1B_BATCH_REQUEUES = 10;
const DAILY_PULSE_MANIFEST_CACHE_KIND = 'daily_pulse_manifest';
const VALID_PHASE1B_MODES = new Set(['keyword_sweep', 'folder_pin_partition', 'pin_partition']);

function resolveAdaptivePhase1BBatchSize(totalPins, workerTotal = 1) {
  const total = Math.max(0, Math.trunc(Number(totalPins) || 0));
  if (total <= 0) return 0;
  const denom = Math.max(1, Math.trunc(Number(workerTotal) || 1) * 2);
  return Math.min(PHASE1B_MAX_BATCH_PINS, Math.max(total >= 100 ? 100 : 1, Math.ceil(total / denom)));
}

async function hasPhase1BRunSeeded(db, runKey, hasManifestKey) {
  const rows = hasManifestKey
    ? await db`
        SELECT (
          EXISTS (SELECT 1 FROM public.phase1b_work_batches WHERE run_key = ${runKey})
          OR EXISTS (
            SELECT 1 FROM trends_cache
            WHERE cache_kind = ${DAILY_PULSE_MANIFEST_CACHE_KIND} AND country = 'GL'
              AND filter_key = ${runKey} AND expires_at > NOW() AND jsonb_typeof(payload) = 'object'
              AND CASE WHEN jsonb_typeof(payload->'phase1b_seeded') = 'boolean'
                THEN (payload->>'phase1b_seeded')::boolean ELSE FALSE END
          )
        ) AS seeded;`
    : await db`SELECT EXISTS (SELECT 1 FROM public.phase1b_work_batches WHERE run_key = ${runKey}) AS seeded;`;
  const row = Array.isArray(rows) ? rows[0] : null;
  return Boolean(row?.seeded === true || row?.exists === true || row?.phase1b_seeded === true);
}

function buildWorkBatchRows(duePins, workerTotal) {
  const batchSize = resolveAdaptivePhase1BBatchSize(duePins.length, workerTotal);
  if (duePins.length === 0 || batchSize <= 0) return [];
  const rows = [];
  for (let i = 0; i < duePins.length; i += batchSize) {
    const slice = duePins.slice(i, i + batchSize);
    let minTier = 3;
    const pinIds = [];
    for (const item of slice) {
      const pid = String(item?.pin_id ?? '').trim();
      if (!pid) continue;
      pinIds.push(pid);
      const t = Number(item?.priority_tier);
      if (Number.isInteger(t) && t >= 1 && t <= 3 && t < minTier) minTier = t;
    }
    if (pinIds.length > 0) rows.push({ batch_no: rows.length, priority_tier: minTier, pin_ids: pinIds });
  }
  return rows;
}

async function ensurePhase1BWorkBatchesSeeded(sql, {
  runKey = '', hasManifestKey = null, manifestKey = null, mode = 'keyword_sweep',
  workspaceId = null, folderId = null, keywordId = null, scopedKeywordIds = null,
  targetTerms = null, targetUtcDate = null, includeStandalonePools = true,
  skipSameDayUtc = undefined, force = undefined, forceDeep = undefined,
  emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7,
  maxCatalogInspect = 0, maxLimit = 0, workerTotal = 1
} = {}) {
  const cleanKey = String(runKey || manifestKey || '').trim().slice(0, 255);
  if (!cleanKey || typeof sql !== 'function') {
    return { seeded: false, alreadySeeded: false, pinCount: 0, batchCount: 0 };
  }
  const cleanMode = VALID_PHASE1B_MODES.has(String(mode || '').trim()) ? String(mode).trim() : 'keyword_sweep';
  const cleanWid = toPositiveIntOrNull(workspaceId);
  const cleanFid = toPositiveIntOrNull(folderId);
  const cleanKid = toPositiveIntOrNull(keywordId);
  const isManifestRun = hasManifestKey !== null
    ? Boolean(hasManifestKey)
    : Boolean(manifestKey || !cleanKey.startsWith('adhoc-p1b:'));
  const cap = Math.max(0, Math.trunc(Number(maxCatalogInspect || maxLimit) || 0));

  if (await hasPhase1BRunSeeded(sql, cleanKey, isManifestRun)) {
    return { seeded: false, alreadySeeded: true, pinCount: 0, batchCount: 0 };
  }

  return await runInTx(sql, async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('pae:p1b_seed'), hashtext(${cleanKey}));`;
    if (await hasPhase1BRunSeeded(tx, cleanKey, isManifestRun)) {
      return { seeded: false, alreadySeeded: true, pinCount: 0, batchCount: 0 };
    }

    const duePins = await discoverOrderedDueVelocityPins(tx, {
      mode: cleanMode, workspaceId: cleanWid, folderId: cleanFid, keywordId: cleanKid,
      scopedKeywordIds, targetTerms, targetUtcDate, includeStandalonePools,
      skipSameDayUtc, force, forceDeep, emptyAnnotationRetryEnabled, emptyAnnotationRetryDays, maxLimit: cap
    });

    const rows = buildWorkBatchRows(duePins, workerTotal);
    if (rows.length > 0) {
      await tx`
        INSERT INTO public.phase1b_work_batches (
          run_key, mode, workspace_id, folder_id, batch_no, priority_tier, pin_ids
        )
        SELECT ${cleanKey}, ${cleanMode}, ${cleanWid}, ${cleanFid}, r.batch_no, r.priority_tier, r.pin_ids
        FROM jsonb_to_recordset(${jsonbParam(tx, rows)}) AS r(batch_no int, priority_tier smallint, pin_ids text[])
        ORDER BY r.batch_no ASC
        ON CONFLICT (run_key, batch_no) DO NOTHING;`;
    }

    if (isManifestRun) {
      const patch = { phase1b_seeded: true, phase1b_pin_count: duePins.length, phase1b_batch_count: rows.length };
      await tx`
        INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
        VALUES (${DAILY_PULSE_MANIFEST_CACHE_KIND}, 'GL', ${cleanKey}, ${jsonbParam(tx, patch)}, NOW() + INTERVAL '24 hours', NOW())
        ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
          payload = (CASE WHEN jsonb_typeof(trends_cache.payload) = 'object' THEN trends_cache.payload ELSE '{}'::jsonb END) || EXCLUDED.payload,
          updated_at = NOW();`;
    }

    return { seeded: true, alreadySeeded: false, pinCount: duePins.length, batchCount: rows.length };
  });
}

async function claimNextPhase1BWorkBatch(sql, {
  runKey = '', claimedBy = '', leaseToken = '', leaseSeconds = PHASE1B_BATCH_LEASE_SECONDS
} = {}) {
  const cleanKey = String(runKey || '').trim().slice(0, 255);
  if (!cleanKey || typeof sql !== 'function') return null;
  const cleanClaimedBy = (String(claimedBy || '').trim() || `worker-${process.pid}`).slice(0, 96);
  const cleanToken = (String(leaseToken || '').trim() || crypto.randomUUID()).slice(0, 96);
  const safeLeaseSec = clampInt(leaseSeconds, PHASE1B_BATCH_LEASE_SECONDS, 30, 3600);

  const rows = await sql`
    WITH candidate AS (
      SELECT wb.batch_id
      FROM public.phase1b_work_batches wb
      WHERE wb.run_key = ${cleanKey}
        AND wb.status IN ('pending', 'claimed')
        AND (wb.status = 'pending' OR wb.lease_until < NOW())
        AND wb.attempt_count < ${MAX_PHASE1B_BATCH_ATTEMPTS}
        AND wb.requeue_count < ${MAX_PHASE1B_BATCH_REQUEUES}
      ORDER BY wb.priority_tier ASC, wb.batch_no ASC
      LIMIT 1
      FOR UPDATE OF wb SKIP LOCKED
    )
    UPDATE public.phase1b_work_batches t
    SET status = 'claimed',
        claimed_by = ${cleanClaimedBy},
        lease_token = ${cleanToken},
        claimed_at = NOW(),
        lease_until = NOW() + (${safeLeaseSec}::int * INTERVAL '1 second'),
        attempt_count = t.attempt_count + 1,
        updated_at = NOW()
    FROM candidate c
    WHERE t.batch_id = c.batch_id
    RETURNING t.batch_id, t.run_key, t.mode, t.workspace_id, t.folder_id,
              t.batch_no, t.priority_tier, t.pin_ids, t.status,
              t.claimed_by, t.lease_token, t.attempt_count, t.requeue_count;`;
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

async function completePhase1BWorkBatch(sql, { batchId, leaseToken } = {}) {
  const bid = toPositiveIntOrNull(batchId);
  const cleanToken = String(leaseToken || '').trim().slice(0, 96);
  if (bid === null || !cleanToken || typeof sql !== 'function') return false;
  const rows = await sql`
    UPDATE public.phase1b_work_batches
    SET status = 'completed', completed_at = NOW(), lease_until = NULL, updated_at = NOW()
    WHERE batch_id = ${bid} AND lease_token = ${cleanToken}
    RETURNING batch_id;`;
  return Array.isArray(rows) && rows.length > 0;
}

async function requeuePhase1BWorkBatch(sql, { batchId, leaseToken, remainingPinIds = [], lastError = null } = {}) {
  const bid = toPositiveIntOrNull(batchId);
  const cleanToken = String(leaseToken || '').trim().slice(0, 96);
  const cleanPinIds = Array.from(new Set(
    (Array.isArray(remainingPinIds) ? remainingPinIds : []).map((id) => String(id ?? '').trim()).filter(Boolean)
  )).slice(0, PHASE1B_MAX_BATCH_PINS);
  if (bid === null || !cleanToken || cleanPinIds.length === 0 || typeof sql !== 'function') return false;
  const errTag = lastError ? String(lastError).trim().slice(0, 240) : null;
  const rows = await sql`
    UPDATE public.phase1b_work_batches
    SET pin_ids = ${cleanPinIds}::text[],
        status = 'pending',
        requeue_count = requeue_count + 1,
        attempt_count = GREATEST(0, attempt_count - 1),
        claimed_by = NULL, lease_token = NULL, claimed_at = NULL, lease_until = NULL,
        last_error = ${errTag}, updated_at = NOW()
    WHERE batch_id = ${bid} AND lease_token = ${cleanToken}
    RETURNING batch_id;`;
  return Array.isArray(rows) && rows.length > 0;
}

async function failPhase1BWorkBatch(sql, { batchId, leaseToken, lastError = 'max_requeues_exceeded' } = {}) {
  const bid = toPositiveIntOrNull(batchId);
  const cleanToken = String(leaseToken || '').trim().slice(0, 96);
  if (bid === null || !cleanToken || typeof sql !== 'function') return false;
  const errTag = (String(lastError || '').trim() || 'max_requeues_exceeded').slice(0, 240);
  const rows = await sql`
    UPDATE public.phase1b_work_batches
    SET status = 'failed', requeue_count = requeue_count + 1, lease_until = NULL,
        last_error = ${errTag}, updated_at = NOW()
    WHERE batch_id = ${bid} AND lease_token = ${cleanToken}
    RETURNING batch_id;`;
  return Array.isArray(rows) && rows.length > 0;
}

/**
 * Deletes all `public.phase1b_work_batches` rows belonging to `runKey`.
 * No-ops returning `0` when `runKey` is empty or `sql` is not a function; rethrows fatal PG errors.
 */
export async function cleanupPhase1BWorkBatchesForRun(sql, runKey) {
  const cleanKey = String(runKey || '').trim().slice(0, 255);
  if (!cleanKey || typeof sql !== 'function') return 0;
  const rows = await sql`
    DELETE FROM public.phase1b_work_batches WHERE run_key = ${cleanKey} RETURNING batch_id;`;
  return Array.isArray(rows) ? rows.length : Math.max(0, Number(rows?.count) || 0);
}

/**
 * Runs the dynamic Phase-1B work-stealing worker loop: lazy advisory-locked seeding,
 * `SKIP LOCKED` priority-tier batch claims, streaming inspection/flush, and lease-fenced
 * completion / partial requeue / terminal failure transitions.
 */
export async function runPhase1BDynamicQueueWorker({
  sql, mode = 'keyword_sweep', cfg = {}, context, sliceLabel, logPrefix = '[Velocity]',
  workspaceId = null, folderId = null, defaultKeywordId = null, scopedKeywordIds = null,
  targetTerms = null, includeStandalonePools = true, hydrationScope = null,
  retryConfig = null, signal = null, inspectOptions = null
} = {}) {
  const totals = {
    assignedPinCount: 0, enrichedCount: 0, unifiedDbSynced: 0, cachedCount: 0,
    fetchedCount: 0, deadCount: 0, skippedSameDayCount: 0, sameDayAttemptSkippedCount: 0,
    stampedStubCount: 0, transientDeferredCount: 0, softWallClockHit: false, remainingCount: 0, batchesClaimed: 0
  };
  if (typeof sql !== 'function' || signal?.aborted) return totals;

  const cleanMode = VALID_PHASE1B_MODES.has(String(mode || '').trim()) ? String(mode).trim() : 'keyword_sweep';
  const cleanWid = toPositiveIntOrNull(workspaceId ?? cfg?.workspaceIdInput);
  const cleanFid = toPositiveIntOrNull(folderId ?? cfg?.folderIdInput);
  const scopedKwList = Array.isArray(scopedKeywordIds) ? normalizePositiveIntList(scopedKeywordIds) : [];
  const cleanKid = toPositiveIntOrNull(
    defaultKeywordId ?? (cleanMode === 'pin_partition' ? (cfg?.keywordIdInput ?? scopedKwList[0]) : null)
  );
  const rawManifestKey = String(cfg?.manifestKey || '').trim().slice(0, 255);
  const hasManifestKey = Boolean(rawManifestKey);
  const runKey = (
    rawManifestKey ||
    `adhoc-p1b:${cleanMode}:w${cleanWid ?? 'all'}:f${cleanFid ?? 'all'}:k${cleanKid ?? 'all'}:${process.env.GITHUB_RUN_ID || process.pid}`
  ).slice(0, 255);
  const workerIndex = Number.isFinite(Number(cfg?.workerIndex)) ? Math.max(0, Math.trunc(Number(cfg.workerIndex))) : 0;
  const workerTotal = Math.max(1, Math.trunc(Number(cfg?.workerTotal) || 1));
  const claimedBy = `w${workerIndex + 1}/${workerTotal}:${process.env.GITHUB_RUN_ID || process.pid}`.slice(0, 96);
  const cleanTargetUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(cfg?.targetUtcDate || '').trim())
    ? String(cfg.targetUtcDate).trim()
    : null;
  const maxCatalogInspect = Number.isFinite(Number(cfg?.maxCatalogInspect)) && Number(cfg.maxCatalogInspect) > 0
    ? Math.trunc(Number(cfg.maxCatalogInspect))
    : 0;
  const effectiveRetryConfig = retryConfig && typeof retryConfig === 'object'
    ? retryConfig
    : await resolvePhase1BEmptyAnnotationRetryConfig(sql, { workspaceId: cleanWid, logPrefix });
  const rawSoftWall = cfg?.softWallClockMs;
  const resolvedWallMs = rawSoftWall !== null && rawSoftWall !== undefined
    ? Math.max(0, Number(rawSoftWall) || 0)
    : clampInt(process.env.PHASE1B_SOFT_WALL_CLOCK_MS ?? process.env.SOFT_WALL_CLOCK_MS, PHASE1B_SOFT_WALL_CLOCK_MS, 0, 120 * 60 * 1000);
  const deadlineMs = Number.isFinite(resolvedWallMs) && resolvedWallMs > 0 ? (Date.now() + resolvedWallMs) : null;

  let workerErr = null;
  let cleanupFatalErr = null;
  try {
    await ensurePhase1BWorkBatchesSeeded(sql, {
      runKey, hasManifestKey, mode: cleanMode, workspaceId: cleanWid, folderId: cleanFid,
      keywordId: cleanKid, scopedKeywordIds, targetTerms, targetUtcDate: cleanTargetUtcDate,
      includeStandalonePools, skipSameDayUtc: cfg?.skipSameDayUtc, force: cfg?.force, forceDeep: cfg?.forceDeep,
      emptyAnnotationRetryEnabled: effectiveRetryConfig.emptyAnnotationRetryEnabled,
      emptyAnnotationRetryDays: effectiveRetryConfig.emptyAnnotationRetryDays,
      maxCatalogInspect, workerTotal
    });

    while (true) {
      if (signal?.aborted) break;
      if (deadlineMs !== null && Date.now() >= deadlineMs) { totals.softWallClockHit = true; break; }
      if (globalPidgetsCircuitBreaker.getState().state === 'OPEN') break;

      const wb = await claimNextPhase1BWorkBatch(sql, {
        runKey, claimedBy, leaseToken: crypto.randomUUID(), leaseSeconds: PHASE1B_BATCH_LEASE_SECONDS
      });
      if (!wb) break;

      totals.batchesClaimed += 1;
      const rawPinIds = Array.isArray(wb.pin_ids) ? wb.pin_ids.map((id) => String(id ?? '').trim()).filter(Boolean) : [];
      if (rawPinIds.length === 0) {
        await completePhase1BWorkBatch(sql, { batchId: wb.batch_id, leaseToken: wb.lease_token });
        continue;
      }

      const batchPins = rawPinIds.map((pin_id) => (cleanKid !== null ? { pin_id, keyword_id: cleanKid } : { pin_id }));
      totals.assignedPinCount += batchPins.length;

      const batchRes = await inspectAndFlushVelocitySlice({
        sql, pins: batchPins, context,
        sliceLabel: sliceLabel ? `${sliceLabel} [batch #${wb.batch_no}]` : `Phase 1B Batch #${wb.batch_no}`,
        workspaceId: cleanWid, logPrefix, defaultKeywordId: cleanKid, signal, deadlineMs,
        softWallClockMs: resolvedWallMs, manifestKey: hasManifestKey ? runKey : null,
        workerIndex, targetUtcDate: cleanTargetUtcDate, inspectOptions,
        retryConfig: effectiveRetryConfig, hydrationScope
      });

      totals.enrichedCount += Number(batchRes?.enrichedCount || 0);
      totals.unifiedDbSynced += Number(batchRes?.unifiedDbSynced || 0);
      totals.cachedCount += Number(batchRes?.cachedCount || 0);
      totals.fetchedCount += Number(batchRes?.fetchedCount || 0);
      totals.deadCount += Number(batchRes?.deadCount || 0);
      totals.skippedSameDayCount += Number(batchRes?.skippedSameDayCount || 0);
      totals.sameDayAttemptSkippedCount += Number(batchRes?.sameDayAttemptSkippedCount || 0);
      totals.stampedStubCount += Number(batchRes?.stampedStubCount || 0);
      totals.transientDeferredCount += Number(batchRes?.transientDeferredCount || 0);
      if (batchRes?.softWallClockHit) totals.softWallClockHit = true;

      const breakerOpen = globalPidgetsCircuitBreaker.getState().state === 'OPEN';
      const isClean = Number(batchRes?.transientDeferredCount || 0) === 0
        && !batchRes?.softWallClockHit && !breakerOpen && !signal?.aborted;

      if (isClean) {
        await completePhase1BWorkBatch(sql, { batchId: wb.batch_id, leaseToken: wb.lease_token });
      } else {
        const completedSet = new Set(
          (Array.isArray(batchRes?.enrichedList) ? batchRes.enrichedList : [])
            .map((r) => String(r?.pin_id ?? '').trim()).filter(Boolean)
        );
        const remainingPinIds = rawPinIds.filter((id) => !completedSet.has(id));
        totals.remainingCount += remainingPinIds.length;
        if (remainingPinIds.length === 0) {
          await completePhase1BWorkBatch(sql, { batchId: wb.batch_id, leaseToken: wb.lease_token });
        } else if (Number(wb.requeue_count || 0) + 1 < MAX_PHASE1B_BATCH_REQUEUES) {
          const errTag = breakerOpen
            ? 'pidgets_circuit_open'
            : (batchRes?.softWallClockHit ? 'soft_wall_clock_hit' : (signal?.aborted ? 'worker_aborted' : 'transient_deferred'));
          await requeuePhase1BWorkBatch(sql, {
            batchId: wb.batch_id, leaseToken: wb.lease_token, remainingPinIds, lastError: errTag
          });
        } else {
          await failPhase1BWorkBatch(sql, {
            batchId: wb.batch_id, leaseToken: wb.lease_token, lastError: 'max_requeues_exceeded'
          });
        }
      }

      if (breakerOpen || batchRes?.softWallClockHit || signal?.aborted) break;
    }
  } catch (err) {
    workerErr = err;
  } finally {
    if (!hasManifestKey && workerTotal <= 1) {
      try {
        await cleanupPhase1BWorkBatchesForRun(sql, runKey);
      } catch (err) {
        if (isFatalPgSqlError(err)) cleanupFatalErr = err;
        else console.warn(`${logPrefix} Ad-hoc Phase 1B work-batch cleanup warning: ${err?.message || String(err)}`);
      }
    }
  }
  if (cleanupFatalErr) throw cleanupFatalErr;
  if (workerErr) throw workerErr;

  return totals;
}

export {
  ensurePhase1BWorkBatchesSeeded as ensurePhase1BWorkBatchesSeededForTest,
  claimNextPhase1BWorkBatch as claimNextPhase1BWorkBatchForTest,
  completePhase1BWorkBatch as completePhase1BWorkBatchForTest,
  requeuePhase1BWorkBatch as requeuePhase1BWorkBatchForTest,
  failPhase1BWorkBatch as failPhase1BWorkBatchForTest,
  resolveAdaptivePhase1BBatchSize as resolveAdaptivePhase1BBatchSizeForTest
};
