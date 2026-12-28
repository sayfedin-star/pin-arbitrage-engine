/**
 * scripts/lib/keyword-velocity-lease-queue.mjs
 *
 * Layer-6 Phase 1A Adaptive Work-Stealing Lease Queue & Anti-IP-Churn Workspace Affinity (`<= 418 NL`).
 * Pulls micro-batches (`10..15`, default `12`) from `workspace_keywords` using `FOR UPDATE SKIP LOCKED`
 * matching `idx_wk_active_lease_claim (workspace_id, last_crawled_at ASC NULLS FIRST, keyword_id) WHERE is_active = TRUE`
 * with guaranteed `try / finally` lease release so zero leases are ever left stranded.
 */

import crypto from 'node:crypto';
import { withDbRetry } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { resolveEffectiveZoneAShardCap } from '../../src/lib/cookie-runtime-policy.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

export const PHASE1A_LEASE_TTL_SECONDS = 600;
export const PHASE1A_DEFAULT_CLAIM_BATCH_SIZE = 12;

const MAX_CLAIM_BATCH_SIZE = 100;
const MIN_LEASE_TTL_SECONDS = 30;
const MAX_LEASE_TTL_SECONDS = 3600;
const DEFAULT_MAX_SWEEP_BATCHES = 10_000;

function normalizeWorkspaceIdList(workspaceIds) {
  const out = [];
  const seen = new Set();
  for (const raw of (Array.isArray(workspaceIds) ? workspaceIds : [])) {
    const wid = toPositiveIntOrNull(raw);
    if (wid !== null && !seen.has(wid)) {
      seen.add(wid);
      out.push(wid);
    }
  }
  return out;
}

/**
 * Deterministically selects workspaces eligible for `workerIndex` under Anti-IP-Churn
 * Workspace Affinity:
 *   `offset = (max(1, workspaceId) - 1) % totalWorkers`
 *   `slot = (workerIndex - offset + totalWorkers) % totalWorkers`
 *   eligible iff `slot < resolveEffectiveZoneAShardCap(...)`.
 */
export function computeEligiblePhase1AWorkspacesForWorker({
  workspaces = [],
  workerIndex = 0,
  totalWorkers = 1
} = {}) {
  const safeTotal = Math.max(1, Math.trunc(Number(totalWorkers) || 1));
  const rawIdx = Math.trunc(Number(workerIndex) || 0);
  const safeWorker = ((rawIdx % safeTotal) + safeTotal) % safeTotal;
  const eligible = [];
  const seen = new Set();

  for (const w of (Array.isArray(workspaces) ? workspaces : [])) {
    if (!w || typeof w !== 'object') continue;
    const wid = toPositiveIntOrNull(w.workspaceId ?? w.workspace_id);
    if (wid === null || seen.has(wid)) continue;
    seen.add(wid);

    const healthyCount = Number(w.healthyCookieCount ?? w.healthy_count ?? 0);
    const queueDepth = Number(w.queueDepth ?? w.queue_depth ?? 0);
    const minTargetRps = Number(w.minTargetRps ?? w.min_target_rps ?? 2.0);
    const cap = resolveEffectiveZoneAShardCap({
      plannedShards: safeTotal,
      guestOnly: Boolean(w.guestOnly ?? w.guest_only_discovery),
      healthyCookieCount: Number.isFinite(healthyCount) && healthyCount > 0 ? Math.floor(healthyCount) : 0,
      manualShardsPerCookie: w.manualShardsPerCookie ?? w.auth_max_concurrent_shards_per_cookie ?? null,
      queueDepth: Number.isFinite(queueDepth) && queueDepth > 0 ? Math.floor(queueDepth) : 0,
      minTargetRps: Number.isFinite(minTargetRps) && minTargetRps > 0 ? minTargetRps : 2.0
    });

    const offset = (Math.max(1, wid) - 1) % safeTotal;
    const slot = (safeWorker - offset + safeTotal) % safeTotal;
    if (slot < cap) eligible.push(wid);
  }
  return eligible;
}

/**
 * Atomically claims a micro-batch of active `workspace_keywords` rows across `workspaceIds`
 * via `FOR UPDATE SKIP LOCKED`, matching `idx_wk_active_lease_claim`.
 */
export async function claimPhase1AKeywordLeaseBatch(sql, {
  workspaceIds = [],
  leaseToken = '',
  batchSize = PHASE1A_DEFAULT_CLAIM_BATCH_SIZE,
  leaseTtlSeconds = PHASE1A_LEASE_TTL_SECONDS,
  staleBeforeIso = null
} = {}) {
  const cleanWids = normalizeWorkspaceIdList(workspaceIds);
  const cleanToken = typeof leaseToken === 'string' ? leaseToken.trim() : '';
  if (typeof sql !== 'function' || cleanWids.length === 0 || !cleanToken) return [];

  const limit = Math.max(1, Math.min(MAX_CLAIM_BATCH_SIZE, Math.trunc(Number(batchSize) || PHASE1A_DEFAULT_CLAIM_BATCH_SIZE)));
  const ttlSec = Math.max(MIN_LEASE_TTL_SECONDS, Math.min(MAX_LEASE_TTL_SECONDS, Math.trunc(Number(leaseTtlSeconds) || PHASE1A_LEASE_TTL_SECONDS)));
  const cleanStaleBefore = typeof staleBeforeIso === 'string' && staleBeforeIso.trim() ? staleBeforeIso.trim() : null;
  const staleFilterSql = cleanStaleBefore
    ? sql`AND (wk.last_crawled_at IS NULL OR wk.last_crawled_at < ${cleanStaleBefore}::timestamptz)`
    : sql``;

  const rows = await sql`
    WITH claimed AS (
      SELECT wk.workspace_id, wk.keyword_id
      FROM workspace_keywords wk
      WHERE wk.is_active = TRUE
        AND wk.workspace_id = ANY(${cleanWids}::int[])
        AND (wk.crawl_lease_until IS NULL OR wk.crawl_lease_until < NOW())
        ${staleFilterSql}
      ORDER BY wk.workspace_id, wk.last_crawled_at ASC NULLS FIRST, wk.keyword_id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE workspace_keywords target
    SET crawl_lease_token = ${cleanToken}::uuid,
        crawl_lease_until = NOW() + (${ttlSec} * INTERVAL '1 second'),
        updated_at = NOW()
    FROM claimed
    WHERE target.workspace_id = claimed.workspace_id
      AND target.keyword_id = claimed.keyword_id
    RETURNING
      target.workspace_id,
      target.keyword_id,
      target.last_crawled_at,
      target.crawl_lease_token,
      target.crawl_lease_until;
  `;
  return Array.isArray(rows) ? rows : [];
}

/**
 * Releases all `workspace_keywords` leases stamped with `leaseToken`.
 * Never swallows fatal PostgreSQL errors (`isFatalPgSqlError`).
 */
export async function releasePhase1ALeaseTokenBatch(sql, leaseToken) {
  const cleanToken = typeof leaseToken === 'string' ? leaseToken.trim() : '';
  if (typeof sql !== 'function' || !cleanToken) return 0;
  const leaseSql = sql?.noRetry || sql;
  const rows = await withDbRetry(
    () => leaseSql`
      UPDATE workspace_keywords
      SET crawl_lease_token = NULL,
          crawl_lease_until = NULL,
          updated_at = NOW()
      WHERE crawl_lease_token = ${cleanToken}::uuid
      RETURNING workspace_id, keyword_id;
    `,
    { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 2000 }
  );
  return Array.isArray(rows) ? rows.length : 0;
}

/**
 * Pulls Phase 1A micro-batches until exhausted or `shouldStop()` returns true,
 * wrapping every claimed batch in `try / finally` lease release (zero stranded leases).
 */
export async function runPhase1AWorkStealingSweep(sql, {
  workspaceIds = null,
  workspaces = null,
  workerIndex = 0,
  totalWorkers = 1,
  batchSize = PHASE1A_DEFAULT_CLAIM_BATCH_SIZE,
  leaseTtlSeconds = PHASE1A_LEASE_TTL_SECONDS,
  staleBeforeIso = null,
  makeLeaseToken = null,
  claimBatchFn = claimPhase1AKeywordLeaseBatch,
  releaseBatchFn = releasePhase1ALeaseTokenBatch,
  processBatch = null,
  shouldStop = null,
  logger = console,
  maxBatches = DEFAULT_MAX_SWEEP_BATCHES
} = {}) {
  const eligibleWorkspaceIds = Array.isArray(workspaceIds) && workspaceIds.length > 0
    ? normalizeWorkspaceIdList(workspaceIds)
    : computeEligiblePhase1AWorkspacesForWorker({ workspaces, workerIndex, totalWorkers });

  const stats = {
    eligibleWorkspaceIds,
    batchesClaimed: 0,
    rowsClaimed: 0,
    rowsProcessed: 0,
    releasedBatches: 0,
    stoppedEarly: false
  };
  if (typeof sql !== 'function' || eligibleWorkspaceIds.length === 0 || typeof processBatch !== 'function') {
    return stats;
  }

  const safeMaxBatches = Math.max(1, Math.trunc(Number(maxBatches) || DEFAULT_MAX_SWEEP_BATCHES));
  const attemptedPairs = new Set();

  for (let batchIndex = 0; batchIndex < safeMaxBatches; batchIndex++) {
    if (typeof shouldStop === 'function' && shouldStop()) {
      stats.stoppedEarly = true;
      break;
    }

    const leaseToken = typeof makeLeaseToken === 'function'
      ? String(makeLeaseToken({ batchIndex, workerIndex, totalWorkers }) || '').trim()
      : crypto.randomUUID();
    if (!leaseToken) break;

    const claimedRows = await claimBatchFn(sql, {
      workspaceIds: eligibleWorkspaceIds,
      leaseToken,
      batchSize,
      leaseTtlSeconds,
      staleBeforeIso
    });
    if (!Array.isArray(claimedRows) || claimedRows.length === 0) break;

    stats.batchesClaimed += 1;
    stats.rowsClaimed += claimedRows.length;

    let allDuplicateInSweep = false;
    let sweepErr = null;
    let releaseErr = null;
    try {
      const freshRows = [];
      for (const row of claimedRows) {
        const pairKey = `${Number(row?.workspace_id)}:${Number(row?.keyword_id)}`;
        if (attemptedPairs.has(pairKey)) continue;
        attemptedPairs.add(pairKey);
        freshRows.push(row);
      }
      if (freshRows.length === 0) {
        allDuplicateInSweep = true;
      } else {
        await processBatch(freshRows, { leaseToken, batchIndex, workerIndex, totalWorkers });
        stats.rowsProcessed += freshRows.length;
      }
    } catch (err) {
      sweepErr = err;
    } finally {
      try {
        await releaseBatchFn(sql, leaseToken);
        stats.releasedBatches += 1;
      } catch (rErr) {
        releaseErr = rErr;
        if (!isFatalPgSqlError(rErr) && logger && typeof logger.warn === 'function') {
          logger.warn(`[phase1a-lease-queue] Lease batch release warning (${leaseToken}): ${rErr?.message || rErr}`);
        }
      }
    }

    if (releaseErr && isFatalPgSqlError(releaseErr)) throw releaseErr;
    if (sweepErr) throw sweepErr;
    if (releaseErr) throw releaseErr;

    if (allDuplicateInSweep) break;
    if (typeof shouldStop === 'function' && shouldStop()) {
      stats.stoppedEarly = true;
      break;
    }
  }

  return stats;
}
