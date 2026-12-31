/**
 * scripts/lib/phase1b-work-batches-sql.mjs
 *
 * Layer-6 PostgreSQL 16 Phase-1B Work-Batch Queue SQL & Lease Fencing Primitives (`<= 418 NL`, 0 SCCs):
 * - Adaptive 50..250 batch sizing (1:1 aligned with 250-pin flush chunks; zero 99->100 cliff)
 * - Non-blocking `batch_no = -1` run-header seeding sentinel with 90s stale-leader takeover
 *   (zero `pg_advisory_xact_lock`, zero `trends_cache.phase1b_seeded` gating)
 * - Split-index `0 Sort` `SKIP LOCKED` claiming (`idx_p1b_wb_pending` fast-path -> `idx_p1b_wb_claimed_lease` recovery)
 * - Lease heartbeat renewal, state-coherent completion/requeue/fail transitions, queue summary & run cleanup
 */

import crypto from 'node:crypto';
import { jsonbParam, runInTx } from '../../src/db/client.mjs';
import { TRENDS_CACHE_KINDS } from '../../src/lib/trends-cache-kinds.mjs';
import { sleepAbortable } from '../../src/utils.mjs';
import { clampInt, toPositiveIntOrNull } from './fleet-matrix.mjs';
import { discoverOrderedDueVelocityPins } from './phase1b-due-pins-sql.mjs';

const PHASE1B_MAX_BATCH_PINS = 250, PHASE1B_DB_MAX_BATCH_PINS = 500;
const SEED_LEASE_SECONDS = 90, DEFAULT_MAX_SEED_WAIT_MS = 120_000;
export const PHASE1B_BATCH_LEASE_SECONDS = 300, MAX_PHASE1B_BATCH_ATTEMPTS = 3, MAX_PHASE1B_BATCH_REQUEUES = 10;
export const VALID_PHASE1B_MODES = new Set(['keyword_sweep', 'folder_pin_partition', 'pin_partition']);

export function resolveAdaptivePhase1BBatchSize(totalPins, workerTotal = 1) {
  const total = Math.max(0, Math.trunc(Number(totalPins) || 0));
  if (total <= 0) return 0;
  const workers = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const floor = total >= workers * 50 ? 50 : 1;
  return Math.min(PHASE1B_MAX_BATCH_PINS, Math.max(floor, Math.ceil(total / (workers * 2))));
}

function buildWorkBatchRows(duePins, workerTotal) {
  const batchSize = resolveAdaptivePhase1BBatchSize(duePins.length, workerTotal);
  if (duePins.length === 0 || batchSize <= 0) return [];
  const rows = [];
  for (let i = 0; i < duePins.length; i += batchSize) {
    let minTier = 3;
    const pinIds = [];
    for (const item of duePins.slice(i, i + batchSize)) {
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

async function readPhase1BSeedSentinel(db, cleanKey) {
  const rows = await db`
    SELECT status, (lease_until IS NOT NULL AND lease_until < NOW()) AS lease_expired
    FROM public.phase1b_work_batches WHERE run_key = ${cleanKey} AND batch_no = -1 LIMIT 1;`;
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return { exists: false, seeded: false, seeding: false, leaseExpired: false };
  if (row.seeded === true || row.exists === true) return { exists: true, seeded: true, seeding: false, leaseExpired: false };
  const status = String(row.status || '').trim().toLowerCase();
  if (!status) return { exists: false, seeded: false, seeding: false, leaseExpired: false };
  return { exists: true, seeded: status === 'seeded', seeding: status === 'seeding', leaseExpired: Boolean(row.lease_expired === true) };
}

async function tryAcquirePhase1BSeedLease(db, { cleanKey, cleanMode, cleanWid, cleanFid, leaderId, seedToken, seedLeaseSec }) {
  const rows = await db`
    INSERT INTO public.phase1b_work_batches (
      run_key, mode, workspace_id, folder_id, batch_no, priority_tier, pin_ids,
      status, claimed_by, lease_token, claimed_at, lease_until
    )
    VALUES (
      ${cleanKey}, ${cleanMode}, ${cleanWid}, ${cleanFid}, -1, 1, ARRAY[]::text[],
      'seeding', ${leaderId}, ${seedToken}, NOW(), NOW() + (${seedLeaseSec}::int * INTERVAL '1 second')
    )
    ON CONFLICT (run_key, batch_no) DO UPDATE SET
      claimed_by = EXCLUDED.claimed_by, lease_token = EXCLUDED.lease_token,
      claimed_at = NOW(), lease_until = EXCLUDED.lease_until,
      attempt_count = public.phase1b_work_batches.attempt_count + 1, updated_at = NOW()
    WHERE public.phase1b_work_batches.status = 'seeding' AND public.phase1b_work_batches.lease_until < NOW()
    RETURNING batch_id, lease_token;`;
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

export async function ensurePhase1BWorkBatchesSeeded(sql, {
  runKey = '', hasManifestKey = null, manifestKey = null, mode = 'keyword_sweep',
  workspaceId = null, folderId = null, keywordId = null, scopedKeywordIds = null,
  targetTerms = null, targetUtcDate = null, includeStandalonePools = true,
  skipSameDayUtc = undefined, force = undefined, forceDeep = undefined,
  enforceDailyFreshnessCap = false, runStartedAt = null,
  emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7,
  maxCatalogInspect = 0, maxLimit = 0, workerTotal = 1,
  claimedBy = '', signal = null, deadlineMs = null,
  seedLeaseSeconds = SEED_LEASE_SECONDS, maxSeedWaitMs = DEFAULT_MAX_SEED_WAIT_MS,
  seedPollMs = null, randomFn = Math.random
} = {}) {
  const cleanKey = String(runKey || manifestKey || '').trim().slice(0, 255);
  if (!cleanKey || typeof sql !== 'function') return { seeded: false, alreadySeeded: false, pinCount: 0, batchCount: 0 };
  const cleanMode = VALID_PHASE1B_MODES.has(String(mode || '').trim()) ? String(mode).trim() : 'keyword_sweep';
  const cleanWid = toPositiveIntOrNull(workspaceId), cleanFid = toPositiveIntOrNull(folderId), cleanKid = toPositiveIntOrNull(keywordId);
  const isManifestRun = hasManifestKey !== null ? Boolean(hasManifestKey) : Boolean(manifestKey || !cleanKey.startsWith('adhoc-p1b:'));
  const cap = Math.max(0, Math.trunc(Number(maxCatalogInspect || maxLimit) || 0));
  const seedLeaseSec = clampInt(seedLeaseSeconds, SEED_LEASE_SECONDS, 1, 600);
  const leaderId = (String(claimedBy || '').trim() || `seeder-${process.pid}`).slice(0, 96);
  const safeMaxWaitMs = clampInt(maxSeedWaitMs, DEFAULT_MAX_SEED_WAIT_MS, 50, 600_000);
  const explicitPollMs = seedPollMs !== null && seedPollMs !== undefined && Number.isFinite(Number(seedPollMs)) ? Math.max(5, Math.trunc(Number(seedPollMs))) : null;
  const parsedDeadline = Number.isFinite(Number(deadlineMs)) && Number(deadlineMs) > 0 ? Number(deadlineMs) : null;
  const waitDeadlineMs = Math.min(Date.now() + safeMaxWaitMs, parsedDeadline ?? Infinity);
  const discoverOpts = {
    mode: cleanMode, workspaceId: cleanWid, folderId: cleanFid, keywordId: cleanKid, scopedKeywordIds,
    targetTerms, targetUtcDate, includeStandalonePools, skipSameDayUtc, force, forceDeep,
    enforceDailyFreshnessCap, runStartedAt, emptyAnnotationRetryEnabled, emptyAnnotationRetryDays, maxLimit: cap
  };
  let missingSentinelStreak = 0;

  while (true) {
    if (signal?.aborted) return { seeded: false, alreadySeeded: false, aborted: true, pinCount: 0, batchCount: 0 };
    const sentinel = await readPhase1BSeedSentinel(sql, cleanKey);
    if (sentinel.seeded) return { seeded: false, alreadySeeded: true, pinCount: 0, batchCount: 0 };

    if (!sentinel.exists || sentinel.leaseExpired) {
      const seedToken = crypto.randomUUID().slice(0, 96);
      const acquired = await tryAcquirePhase1BSeedLease(sql, {
        cleanKey, cleanMode, cleanWid, cleanFid, leaderId, seedToken, seedLeaseSec
      });
      if (acquired) {
        try {
          const duePins = await discoverOrderedDueVelocityPins(sql, discoverOpts);
          const batchRows = buildWorkBatchRows(duePins, workerTotal);

          const commitRes = await runInTx(sql, async (tx) => {
            const locked = await tx`
              SELECT batch_id FROM public.phase1b_work_batches
              WHERE run_key = ${cleanKey} AND batch_no = -1 AND status = 'seeding' AND lease_token = ${seedToken} FOR UPDATE;`;
            if (!Array.isArray(locked) || locked.length === 0) return { lostLease: true };
            if (cleanWid !== null) {
              await tx`
                DELETE FROM public.phase1b_work_batches wb
                WHERE wb.workspace_id IS NOT NULL AND wb.workspace_id = ${cleanWid}
                  AND wb.mode = ${cleanMode} AND wb.folder_id IS NOT DISTINCT FROM ${cleanFid} AND wb.run_key <> ${cleanKey}
                  AND EXISTS (SELECT 1 FROM public.phase1b_work_batches wb_inc WHERE wb_inc.run_key = wb.run_key
                    AND ((wb_inc.batch_no >= 0 AND wb_inc.status <> 'completed') OR (wb_inc.batch_no = -1 AND wb_inc.status = 'seeding')))
                  AND NOT EXISTS (SELECT 1 FROM public.phase1b_work_batches wb_act WHERE wb_act.run_key = wb.run_key
                    AND wb_act.status IN ('claimed', 'seeding') AND wb_act.lease_until IS NOT NULL AND wb_act.lease_until >= NOW());`;
            } else {
              await tx`
                DELETE FROM public.phase1b_work_batches wb
                WHERE wb.workspace_id IS NULL
                  AND wb.mode = ${cleanMode} AND wb.folder_id IS NOT DISTINCT FROM ${cleanFid} AND wb.run_key <> ${cleanKey}
                  AND EXISTS (SELECT 1 FROM public.phase1b_work_batches wb_inc WHERE wb_inc.run_key = wb.run_key
                    AND ((wb_inc.batch_no >= 0 AND wb_inc.status <> 'completed') OR (wb_inc.batch_no = -1 AND wb_inc.status = 'seeding')))
                  AND NOT EXISTS (SELECT 1 FROM public.phase1b_work_batches wb_act WHERE wb_act.run_key = wb.run_key
                    AND wb_act.status IN ('claimed', 'seeding') AND wb_act.lease_until IS NOT NULL AND wb_act.lease_until >= NOW());`;
            }
            if (batchRows.length > 0) {
              await tx`
                INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, folder_id, batch_no, priority_tier, pin_ids)
                SELECT ${cleanKey}, ${cleanMode}, ${cleanWid}, ${cleanFid}, r.batch_no, r.priority_tier, r.pin_ids
                FROM jsonb_to_recordset(${jsonbParam(tx, batchRows)}) AS r(batch_no int, priority_tier smallint, pin_ids text[])
                ORDER BY r.batch_no ASC ON CONFLICT (run_key, batch_no) DO NOTHING;`;
            }
            await tx`
              UPDATE public.phase1b_work_batches
              SET status = 'seeded', completed_at = NOW(), claimed_by = NULL, lease_token = NULL, claimed_at = NULL, lease_until = NULL, updated_at = NOW()
              WHERE run_key = ${cleanKey} AND batch_no = -1 AND lease_token = ${seedToken};`;
            if (isManifestRun) {
              const patch = { phase1b_pin_count: duePins.length, phase1b_batch_count: batchRows.length };
              await tx`
                INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
                VALUES (${TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST}, 'GL', ${cleanKey}, ${jsonbParam(tx, patch)}, NOW() + INTERVAL '24 hours', NOW())
                ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
                  payload = (CASE WHEN jsonb_typeof(trends_cache.payload) = 'object' THEN trends_cache.payload ELSE '{}'::jsonb END) || EXCLUDED.payload,
                  expires_at = GREATEST(trends_cache.expires_at, EXCLUDED.expires_at), updated_at = NOW();`;
            }
            return { seeded: true, alreadySeeded: false, pinCount: duePins.length, batchCount: batchRows.length };
          });

          if (commitRes?.lostLease) { missingSentinelStreak = 0; continue; }
          return commitRes;
        } catch (seedErr) {
          try {
            await sql`DELETE FROM public.phase1b_work_batches WHERE run_key = ${cleanKey} AND batch_no = -1 AND status = 'seeding' AND lease_token = ${seedToken};`;
          } catch (relErr) {
            console.warn(`[Phase1B] Failed releasing seeding sentinel after error: ${relErr?.message || String(relErr)}`);
          }
          throw seedErr;
        }
      }
      if (!sentinel.exists) {
        const recheck = await readPhase1BSeedSentinel(sql, cleanKey);
        if (recheck.seeded) return { seeded: false, alreadySeeded: true, pinCount: 0, batchCount: 0 };
        if (!recheck.exists) {
          missingSentinelStreak += 1;
          if (missingSentinelStreak >= 2) {
            const duePins = await discoverOrderedDueVelocityPins(sql, discoverOpts);
            return { seeded: false, alreadySeeded: false, pinCount: duePins.length, batchCount: 0 };
          }
          continue;
        }
      }
    }
    missingSentinelStreak = 0;

    const nowMs = Date.now();
    if (nowMs >= waitDeadlineMs) {
      if (parsedDeadline !== null && nowMs >= parsedDeadline) {
        return { seeded: false, alreadySeeded: false, softWallClockHit: true, pinCount: 0, batchCount: 0 };
      }
      throw new Error(`Phase 1B seeding wait timeout (${safeMaxWaitMs}ms) exceeded for run_key=${cleanKey}`);
    }
    const jitter = explicitPollMs !== null ? explicitPollMs : (300 + Math.floor(Math.max(0, Math.min(0.999999, Number(randomFn()) || 0)) * 200));
    try {
      await sleepAbortable(Math.max(1, Math.min(jitter, waitDeadlineMs - nowMs)), signal);
    } catch (sleepErr) {
      if (signal?.aborted) return { seeded: false, alreadySeeded: false, aborted: true, pinCount: 0, batchCount: 0 };
      throw sleepErr;
    }
  }
}

export async function claimNextPhase1BWorkBatch(sql, {
  runKey = '', claimedBy = '', leaseToken = '', leaseSeconds = PHASE1B_BATCH_LEASE_SECONDS, excludeBatchIds = []
} = {}) {
  const cleanKey = String(runKey || '').trim().slice(0, 255);
  if (!cleanKey || typeof sql !== 'function') return null;
  const cleanClaimedBy = (String(claimedBy || '').trim() || `worker-${process.pid}`).slice(0, 96);
  const cleanToken = (String(leaseToken || '').trim() || crypto.randomUUID()).slice(0, 96);
  const safeLeaseSec = clampInt(leaseSeconds, PHASE1B_BATCH_LEASE_SECONDS, 30, 3600);
  const cleanExcluded = Array.from(new Set(
    (Array.isArray(excludeBatchIds) ? excludeBatchIds : []).map(toPositiveIntOrNull).filter((n) => n !== null)
  ));

  // Step 1: Pending fast-path hitting `idx_p1b_wb_pending` with 0 Sort nodes (scalar-only hot path)
  const pendingRows = cleanExcluded.length > 0
    ? await sql`
        WITH candidate AS (
          SELECT wb.batch_id FROM public.phase1b_work_batches wb
          WHERE wb.run_key = ${cleanKey} AND wb.status = 'pending' AND wb.batch_no >= 0 AND wb.available_at <= NOW()
            AND wb.attempt_count < 3 AND wb.requeue_count < 10 AND NOT (wb.batch_id = ANY(${cleanExcluded}::bigint[]))
          ORDER BY wb.priority_tier ASC, wb.batch_no ASC LIMIT 1 FOR UPDATE OF wb SKIP LOCKED
        )
        UPDATE public.phase1b_work_batches t SET status = 'claimed', claimed_by = ${cleanClaimedBy}, lease_token = ${cleanToken},
          claimed_at = NOW(), lease_until = NOW() + (${safeLeaseSec}::int * INTERVAL '1 second'), attempt_count = t.attempt_count + 1,
          completed_at = NULL, updated_at = NOW() FROM candidate c WHERE t.batch_id = c.batch_id
        RETURNING t.batch_id, t.run_key, t.mode, t.workspace_id, t.folder_id, t.batch_no, t.priority_tier, t.pin_ids, t.status, t.claimed_by, t.lease_token, t.attempt_count, t.requeue_count;`
    : await sql`
        WITH candidate AS (
          SELECT wb.batch_id FROM public.phase1b_work_batches wb
          WHERE wb.run_key = ${cleanKey} AND wb.status = 'pending' AND wb.batch_no >= 0 AND wb.available_at <= NOW()
            AND wb.attempt_count < 3 AND wb.requeue_count < 10
          ORDER BY wb.priority_tier ASC, wb.batch_no ASC LIMIT 1 FOR UPDATE OF wb SKIP LOCKED
        )
        UPDATE public.phase1b_work_batches t SET status = 'claimed', claimed_by = ${cleanClaimedBy}, lease_token = ${cleanToken},
          claimed_at = NOW(), lease_until = NOW() + (${safeLeaseSec}::int * INTERVAL '1 second'), attempt_count = t.attempt_count + 1,
          completed_at = NULL, updated_at = NOW() FROM candidate c WHERE t.batch_id = c.batch_id
        RETURNING t.batch_id, t.run_key, t.mode, t.workspace_id, t.folder_id, t.batch_no, t.priority_tier, t.pin_ids, t.status, t.claimed_by, t.lease_token, t.attempt_count, t.requeue_count;`;
  if (Array.isArray(pendingRows) && pendingRows.length > 0) return pendingRows[0];

  // Step 2: Expired-lease recovery hitting `idx_p1b_wb_claimed_lease` with 0 Sort & 0 heap fetches when none expired
  const expiredRows = cleanExcluded.length > 0
    ? await sql`
        WITH candidate AS (
          SELECT wb.batch_id FROM public.phase1b_work_batches wb
          WHERE wb.run_key = ${cleanKey} AND wb.status = 'claimed' AND wb.batch_no >= 0 AND wb.lease_until < NOW()
            AND wb.attempt_count < 3 AND wb.requeue_count < 10 AND NOT (wb.batch_id = ANY(${cleanExcluded}::bigint[]))
          ORDER BY wb.lease_until ASC LIMIT 1 FOR UPDATE OF wb SKIP LOCKED
        )
        UPDATE public.phase1b_work_batches t SET status = 'claimed', claimed_by = ${cleanClaimedBy}, lease_token = ${cleanToken},
          claimed_at = NOW(), lease_until = NOW() + (${safeLeaseSec}::int * INTERVAL '1 second'), attempt_count = t.attempt_count + 1,
          completed_at = NULL, updated_at = NOW() FROM candidate c WHERE t.batch_id = c.batch_id
        RETURNING t.batch_id, t.run_key, t.mode, t.workspace_id, t.folder_id, t.batch_no, t.priority_tier, t.pin_ids, t.status, t.claimed_by, t.lease_token, t.attempt_count, t.requeue_count;`
    : await sql`
        WITH candidate AS (
          SELECT wb.batch_id FROM public.phase1b_work_batches wb
          WHERE wb.run_key = ${cleanKey} AND wb.status = 'claimed' AND wb.batch_no >= 0 AND wb.lease_until < NOW()
            AND wb.attempt_count < 3 AND wb.requeue_count < 10
          ORDER BY wb.lease_until ASC LIMIT 1 FOR UPDATE OF wb SKIP LOCKED
        )
        UPDATE public.phase1b_work_batches t SET status = 'claimed', claimed_by = ${cleanClaimedBy}, lease_token = ${cleanToken},
          claimed_at = NOW(), lease_until = NOW() + (${safeLeaseSec}::int * INTERVAL '1 second'), attempt_count = t.attempt_count + 1,
          completed_at = NULL, updated_at = NOW() FROM candidate c WHERE t.batch_id = c.batch_id
        RETURNING t.batch_id, t.run_key, t.mode, t.workspace_id, t.folder_id, t.batch_no, t.priority_tier, t.pin_ids, t.status, t.claimed_by, t.lease_token, t.attempt_count, t.requeue_count;`;
  return Array.isArray(expiredRows) && expiredRows.length > 0 ? expiredRows[0] : null;
}

export async function renewPhase1BWorkBatchLease(sql, { batchId, leaseToken, leaseSeconds = PHASE1B_BATCH_LEASE_SECONDS } = {}) {
  const bid = toPositiveIntOrNull(batchId), cleanToken = String(leaseToken || '').trim().slice(0, 96);
  if (bid === null || !cleanToken || typeof sql !== 'function') return false;
  const safeLeaseSec = clampInt(leaseSeconds, PHASE1B_BATCH_LEASE_SECONDS, 30, 3600);
  const rows = await sql`
    UPDATE public.phase1b_work_batches SET lease_until = NOW() + (${safeLeaseSec}::int * INTERVAL '1 second'), updated_at = NOW()
    WHERE batch_id = ${bid} AND lease_token = ${cleanToken} AND status = 'claimed' RETURNING batch_id;`;
  return Array.isArray(rows) && rows.length > 0;
}

export async function completePhase1BWorkBatch(sql, { batchId, leaseToken } = {}) {
  const bid = toPositiveIntOrNull(batchId), cleanToken = String(leaseToken || '').trim().slice(0, 96);
  if (bid === null || !cleanToken || typeof sql !== 'function') return false;
  const rows = await sql`
    UPDATE public.phase1b_work_batches
    SET status = 'completed', completed_at = NOW(), claimed_by = NULL, lease_token = NULL, claimed_at = NULL, lease_until = NULL, updated_at = NOW()
    WHERE batch_id = ${bid} AND lease_token = ${cleanToken} AND status = 'claimed' RETURNING batch_id;`;
  return Array.isArray(rows) && rows.length > 0;
}

export async function requeuePhase1BWorkBatch(sql, {
  batchId, leaseToken, remainingPinIds = [], lastError = null, backoffMs = 0, penalizeAttempt = false
} = {}) {
  const bid = toPositiveIntOrNull(batchId), cleanToken = String(leaseToken || '').trim().slice(0, 96);
  const cleanPinIds = Array.from(new Set((Array.isArray(remainingPinIds) ? remainingPinIds : []).map((id) => String(id ?? '').trim()).filter(Boolean))).slice(0, PHASE1B_DB_MAX_BATCH_PINS);
  if (bid === null || !cleanToken || cleanPinIds.length === 0 || typeof sql !== 'function') return false;
  const errTag = lastError ? String(lastError).trim().slice(0, 240) : null;
  const safeBackoffMs = clampInt(backoffMs, 0, 0, 120_000);
  const rows = penalizeAttempt
    ? await sql`
        UPDATE public.phase1b_work_batches SET pin_ids = ${cleanPinIds}::text[], status = 'pending', requeue_count = requeue_count + 1,
          available_at = NOW() + (${safeBackoffMs}::int * INTERVAL '1 millisecond'), claimed_by = NULL, lease_token = NULL,
          claimed_at = NULL, lease_until = NULL, completed_at = NULL, last_error = ${errTag}, updated_at = NOW()
        WHERE batch_id = ${bid} AND lease_token = ${cleanToken} AND status = 'claimed' RETURNING batch_id;`
    : await sql`
        UPDATE public.phase1b_work_batches SET pin_ids = ${cleanPinIds}::text[], status = 'pending', requeue_count = requeue_count + 1,
          attempt_count = GREATEST(0, attempt_count - 1), available_at = NOW() + (${safeBackoffMs}::int * INTERVAL '1 millisecond'),
          claimed_by = NULL, lease_token = NULL, claimed_at = NULL, lease_until = NULL, completed_at = NULL, last_error = ${errTag}, updated_at = NOW()
        WHERE batch_id = ${bid} AND lease_token = ${cleanToken} AND status = 'claimed' RETURNING batch_id;`;
  return Array.isArray(rows) && rows.length > 0;
}

export async function failPhase1BWorkBatch(sql, {
  batchId, leaseToken, remainingPinIds = null, lastError = 'max_requeues_exceeded'
} = {}) {
  const bid = toPositiveIntOrNull(batchId), cleanToken = String(leaseToken || '').trim().slice(0, 96);
  if (bid === null || !cleanToken || typeof sql !== 'function') return false;
  const errTag = (String(lastError || '').trim() || 'max_requeues_exceeded').slice(0, 240);
  const cleanPinIds = Array.isArray(remainingPinIds) ? Array.from(new Set(remainingPinIds.map((id) => String(id ?? '').trim()).filter(Boolean))).slice(0, PHASE1B_DB_MAX_BATCH_PINS) : [];
  const rows = cleanPinIds.length > 0
    ? await sql`
        UPDATE public.phase1b_work_batches SET pin_ids = ${cleanPinIds}::text[], status = 'failed', claimed_by = NULL,
          lease_token = NULL, claimed_at = NULL, lease_until = NULL, completed_at = NULL, last_error = ${errTag}, updated_at = NOW()
        WHERE batch_id = ${bid} AND lease_token = ${cleanToken} AND status = 'claimed' RETURNING batch_id;`
    : await sql`
        UPDATE public.phase1b_work_batches SET status = 'failed', claimed_by = NULL, lease_token = NULL,
          claimed_at = NULL, lease_until = NULL, completed_at = NULL, last_error = ${errTag}, updated_at = NOW()
        WHERE batch_id = ${bid} AND lease_token = ${cleanToken} AND status = 'claimed' RETURNING batch_id;`;
  return Array.isArray(rows) && rows.length > 0;
}

export async function peekNextPendingPhase1BBatch(sql, runKey, excludeBatchIds = []) {
  const cleanKey = String(runKey || '').trim().slice(0, 255);
  if (!cleanKey || typeof sql !== 'function') return null;
  const cleanExcluded = Array.from(new Set(
    (Array.isArray(excludeBatchIds) ? excludeBatchIds : []).map(toPositiveIntOrNull).filter((n) => n !== null)
  ));
  const rows = cleanExcluded.length > 0
    ? await sql`
        SELECT MIN(available_at) AS next_at FROM public.phase1b_work_batches
        WHERE run_key = ${cleanKey} AND batch_no >= 0 AND status = 'pending' AND attempt_count < 3 AND requeue_count < 10
          AND NOT (batch_id = ANY(${cleanExcluded}::bigint[]));`
    : await sql`
        SELECT MIN(available_at) AS next_at FROM public.phase1b_work_batches
        WHERE run_key = ${cleanKey} AND batch_no >= 0 AND status = 'pending' AND attempt_count < 3 AND requeue_count < 10;`;
  const raw = Array.isArray(rows) ? rows[0]?.next_at : null;
  if (!raw) return null;
  const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

export async function inspectPhase1BRunQueueSummary(sql, runKey) {
  const empty = { wasSeeded: false, seedingIncomplete: false, totalBatches: 0, completedBatches: 0, unfinishedBatches: 0, unfinishedPins: 0 };
  const cleanKey = String(runKey || '').trim().slice(0, 255);
  if (!cleanKey || typeof sql !== 'function') return empty;
  const rows = await sql`
    SELECT
      BOOL_OR(batch_no = -1 AND status = 'seeded') AS has_seeded_sentinel,
      BOOL_OR(batch_no = -1 AND status = 'seeding') AS has_seeding_sentinel,
      COUNT(*) FILTER (WHERE batch_no >= 0)::int AS total_batches,
      COUNT(*) FILTER (WHERE batch_no >= 0 AND status = 'completed')::int AS completed_batches,
      COUNT(*) FILTER (WHERE batch_no >= 0 AND status <> 'completed')::int AS unfinished_batches,
      COALESCE(SUM(cardinality(pin_ids)) FILTER (WHERE batch_no >= 0 AND status <> 'completed'), 0)::int AS unfinished_pins
    FROM public.phase1b_work_batches WHERE run_key = ${cleanKey};`;
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return empty;
  const totalBatches = Math.max(0, Math.trunc(Number(row.total_batches) || 0));
  const completedBatches = Math.max(0, Math.trunc(Number(row.completed_batches) || 0));
  const unfinishedBatches = Math.max(0, Math.trunc(Number(row.unfinished_batches) || 0));
  const unfinishedPins = Math.max(0, Math.trunc(Number(row.unfinished_pins) || 0));
  const hasSeeded = Boolean(row.has_seeded_sentinel === true), hasSeeding = Boolean(row.has_seeding_sentinel === true);
  return {
    wasSeeded: hasSeeded || (totalBatches > 0 && !hasSeeding),
    seedingIncomplete: hasSeeding && !hasSeeded,
    totalBatches, completedBatches, unfinishedBatches, unfinishedPins
  };
}

export async function cleanupPhase1BWorkBatchesForRun(sql, runKey) {
  const cleanKey = String(runKey || '').trim().slice(0, 255);
  if (!cleanKey || typeof sql !== 'function') return 0;
  const rows = await sql`DELETE FROM public.phase1b_work_batches WHERE run_key = ${cleanKey} RETURNING batch_id;`;
  await sql`
    UPDATE trends_cache SET payload = payload - 'phase1b_seeded', updated_at = NOW()
    WHERE cache_kind = ${TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST} AND country = 'GL' AND filter_key = ${cleanKey}
      AND jsonb_typeof(payload) = 'object' AND payload ? 'phase1b_seeded';`;
  return Array.isArray(rows) ? rows.length : Math.max(0, Number(rows?.count) || 0);
}
