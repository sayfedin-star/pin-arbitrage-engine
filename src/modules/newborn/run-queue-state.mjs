/**
 * src/modules/newborn/run-queue-state.mjs
 *
 * In-memory Run Progress Cache, AbortController Registry, Dedupe Key Builder,
 * and Bounded `NewbornRunQueue` Singleton (`< 500 LOC`).
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets, registerDrainableQueue } from '../../http/security-and-response.mjs';
import { schedulePostCrawlFanout } from '../fanout/post-crawl-fanout.mjs';
import { invalidateNewbornRunCache } from './run-read-cache.mjs';

export const ACTIVE_RUN_STATUSES = new Set(['waiting_for_serp', 'queued', 'running']);
export const TERMINAL_RUN_STATUSES = new Set(['completed', 'partial', 'partial_rate_limited', 'cancelled', 'failed']);

const MAX_PROGRESS_CACHE_ENTRIES = 100;
const TERMINAL_PROGRESS_TTL_MS = 15 * 60 * 1000;

export const inflightNewbornRuns = new Map();
export const inMemoryRunProgressCache = new Map();
export const activeRunAbortControllers = new Map();

export async function assertClusterInWorkspace(sql, clusterId, wid) {
  const cid = Number(clusterId);
  if (!Number.isInteger(cid) || cid <= 0) throw Object.assign(new Error('Valid numeric cluster ID is required.'), { status: 400 });
  const rows = await sql`SELECT id, workspace_id, folder_id, country FROM newborn_keyword_clusters WHERE id = ${cid} AND workspace_id = ${wid} LIMIT 1;`;
  if (!Array.isArray(rows) || rows.length === 0) throw Object.assign(new Error(`Newborn keyword cluster ${cid} not found in workspace ${wid}.`), { status: 404 });
  return rows[0];
}

function pruneProgressCache(nowMs = Date.now()) {
  for (const [id, entry] of inMemoryRunProgressCache.entries()) {
    if (entry._terminalAt && (nowMs - entry._terminalAt) > TERMINAL_PROGRESS_TTL_MS) {
      inMemoryRunProgressCache.delete(id);
    }
  }
  while (inMemoryRunProgressCache.size > MAX_PROGRESS_CACHE_ENTRIES) {
    const oldestKey = inMemoryRunProgressCache.keys().next().value;
    if (oldestKey === undefined) break;
    inMemoryRunProgressCache.delete(oldestKey);
  }
}

export function setInMemoryRunProgress(runId, patch = {}) {
  const numericId = Number(runId);
  if (!Number.isInteger(numericId) || numericId <= 0) return null;
  const existing = inMemoryRunProgressCache.get(numericId) || {};
  const mergedTelemetry = {
    ...(existing.telemetry && typeof existing.telemetry === 'object' ? existing.telemetry : {}),
    ...(patch.telemetry && typeof patch.telemetry === 'object' ? patch.telemetry : {})
  };
  const nextStatus = patch.status ?? existing.status ?? 'running';
  const isTerminal = TERMINAL_RUN_STATUSES.has(nextStatus);
  const resolvedWsId = Number.isInteger(Number(patch.workspace_id ?? existing.workspace_id)) && Number(patch.workspace_id ?? existing.workspace_id) > 0
    ? Number(patch.workspace_id ?? existing.workspace_id)
    : 1;
  const nextEntry = {
    ...existing,
    ...patch,
    id: numericId,
    workspace_id: resolvedWsId,
    execution_mode: patch.execution_mode ?? existing.execution_mode ?? 'direct',
    status: nextStatus,
    telemetry: mergedTelemetry,
    _updatedAt: Date.now(),
    _terminalAt: isTerminal ? (existing._terminalAt || Date.now()) : null
  };
  inMemoryRunProgressCache.delete(numericId);
  inMemoryRunProgressCache.set(numericId, nextEntry);
  pruneProgressCache();
  return nextEntry;
}

class NewbornRunQueue {
  constructor(concurrency = 2, maxPending = 30) {
    this.concurrency = Math.max(1, Number(concurrency) || 2);
    this.maxPending = Math.max(1, Number(maxPending) || 30);
    this.running = 0;
    this.reserved = 0;
    this.queue = [];
    this._idleWaiters = [];
  }

  get pending() {
    return this.queue.length + this.reserved;
  }

  get isSaturated() {
    return (this.queue.length + this.reserved) >= this.maxPending;
  }

  reserveSlot() {
    if ((this.queue.length + this.reserved) >= this.maxPending) return null;
    this.reserved++;
    return { committed: false, released: false };
  }

  releaseSlot(slot) {
    if (!slot || slot.committed || slot.released) return;
    slot.released = true;
    this.reserved = Math.max(0, this.reserved - 1);
    this._notifyIdleIfDone();
  }

  add(taskFn, slot = null, meta = null) {
    if (slot) {
      if (slot.committed || slot.released) {
        const err = new Error('Newborn queue reservation slot is no longer valid');
        err.code = 'QUEUE_SLOT_INVALID';
        err.status = 503;
        err.statusCode = 503;
        return Promise.reject(err);
      }
      slot.committed = true;
      this.reserved = Math.max(0, this.reserved - 1);
    } else if ((this.queue.length + this.reserved) >= this.maxPending) {
      const err = new Error(`Newborn worker queue saturated (pending=${this.queue.length + this.reserved}, maxPending=${this.maxPending})`);
      err.code = 'QUEUE_SATURATED';
      err.status = 503;
      err.statusCode = 503;
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ fn: taskFn, resolve, reject, meta: meta && typeof meta === 'object' ? meta : null });
      this._drain();
    });
  }

  _notifyIdleIfDone() {
    if (this.running === 0 && this.queue.length === 0 && this.reserved === 0 && this._idleWaiters.length > 0) {
      const waiters = this._idleWaiters.splice(0, this._idleWaiters.length);
      for (const resolve of waiters) resolve();
    }
  }

  _drain() {
    while (this.running < this.concurrency && this.queue.length > 0) {
      const item = this.queue.shift();
      this.running++;
      Promise.resolve()
        .then(() => item.fn())
        .then(item.resolve, item.reject)
        .finally(() => {
          this.running = Math.max(0, this.running - 1);
          this._drain();
          this._notifyIdleIfDone();
        });
    }
    this._notifyIdleIfDone();
  }

  async drain(timeoutMs = 4000, options = {}) {
    const abortOnShutdown = Boolean(options?.abortOnShutdown);
    const sql = typeof options?.sql === 'function' ? options.sql : null;
    const cancelledRunIds = new Set();

    if (abortOnShutdown) {
      const queued = this.queue.splice(0, this.queue.length);
      for (const item of queued) {
        const queuedRunId = Number(item.meta?.runId);
        if (Number.isInteger(queuedRunId) && queuedRunId > 0) cancelledRunIds.add(queuedRunId);
        if (item.meta?.dedupeKey && inflightNewbornRuns.get(item.meta.dedupeKey)?.runId === queuedRunId) {
          inflightNewbornRuns.delete(item.meta.dedupeKey);
        }
        const cancelErr = Object.assign(new Error('Newborn queued task cancelled during shutdown'), {
          name: 'AbortError',
          code: 'ABORT_ERR'
        });
        try { item.reject(cancelErr); } catch (_) {}
      }
      for (const [runId, controller] of activeRunAbortControllers.entries()) {
        const numericId = Number(runId);
        if (Number.isInteger(numericId) && numericId > 0) cancelledRunIds.add(numericId);
        try { controller.abort(new DOMException('Server shutdown', 'AbortError')); } catch (_) {}
      }
    }

    const isAlreadyIdle = abortOnShutdown
      ? (this.running === 0 && this.queue.length === 0)
      : (this.running === 0 && this.queue.length === 0 && this.reserved === 0);

    if (!isAlreadyIdle) {
      let timedOut = false;
      await new Promise((resolve) => {
        let settled = false;
        let timerId = null;
        const done = () => {
          if (settled) return;
          settled = true;
          if (timerId !== null) clearTimeout(timerId);
          resolve();
        };
        timerId = setTimeout(() => { timedOut = true; done(); }, Math.max(10, Number(timeoutMs) || 4000));
        if (typeof timerId.unref === 'function') timerId.unref();
        this._idleWaiters.push(done);
      });

      if (timedOut) {
        for (const [runId, controller] of activeRunAbortControllers.entries()) {
          const numericId = Number(runId);
          if (Number.isInteger(numericId) && numericId > 0) cancelledRunIds.add(numericId);
          try { controller.abort(new DOMException('Queue drain timeout', 'AbortError')); } catch (_) {}
        }
      }
    }

    if (cancelledRunIds.size > 0) {
      const ids = Array.from(cancelledRunIds);
      const nowIso = new Date().toISOString();
      for (const id of ids) {
        activeRunAbortControllers.delete(id);
        const cached = inMemoryRunProgressCache.get(id);
        if (cached && ACTIVE_RUN_STATUSES.has(cached.status)) {
          setInMemoryRunProgress(id, {
            status: 'cancelled',
            progress_stage: 'cancelled',
            progress_detail: 'Cancelled during server shutdown.',
            completed_at: nowIso,
            telemetry: { stop_reason: 'shutdown_cancelled' }
          });
        }
      }
      if (sql) {
        await sql`
          UPDATE newborn_runs
          SET status = 'cancelled', progress_stage = 'cancelled',
              progress_detail = 'Cancelled during server shutdown.', completed_at = COALESCE(completed_at, NOW())
          WHERE id = ANY(${ids}::bigint[]) AND status IN ('waiting_for_serp', 'queued', 'running');
        `.catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          console.warn('[newborn/run-queue-state] shutdown run cancel DB warning:', redactSecrets(err?.message || String(err)));
        });
        invalidateNewbornRunCache(ids);
      }
    }
  }
}

export const newbornBackgroundQueue = new NewbornRunQueue(2, 30);
registerDrainableQueue(newbornBackgroundQueue);

function stripCacheInternalFields(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const { _updatedAt: _u, _terminalAt: _t, ...publicCopy } = entry;
  return {
    ...publicCopy,
    telemetry: publicCopy.telemetry ? { ...publicCopy.telemetry } : {}
  };
}

export function getInMemoryRunProgress(runId) {
  const numericId = Number(runId);
  if (!Number.isInteger(numericId) || numericId <= 0) return null;
  const entry = inMemoryRunProgressCache.get(numericId);
  if (!entry) return null;
  if (entry._terminalAt && (Date.now() - entry._terminalAt) > TERMINAL_PROGRESS_TTL_MS) {
    inMemoryRunProgressCache.delete(numericId);
    return null;
  }
  inMemoryRunProgressCache.delete(numericId);
  inMemoryRunProgressCache.set(numericId, entry);
  return stripCacheInternalFields(entry);
}

export function clearNewbornInflightRunsForTest() {
  inflightNewbornRuns.clear();
  inMemoryRunProgressCache.clear();
  for (const controller of activeRunAbortControllers.values()) {
    try { controller.abort(new DOMException('Test reset', 'AbortError')); } catch (_) {}
  }
  activeRunAbortControllers.clear();
}

/**
 * Reaps stale `newborn_runs` stuck in `queued` (> `maxQueuedMin`), `running` (> `maxRunningMin`),
 * or chained `waiting_for_serp` (> `maxChainedWaitMin`). Uses `started_at` exclusively.
 * Reaped `'waiting_for_serp'` runs trigger `schedulePostCrawlFanout` so Stage-3 never drops.
 */
export async function reapStaleNewbornRuns(sql, {
  maxQueuedMin = 240, maxRunningMin = 210, maxChainedWaitMin = 150,
  workspaceId = null, nowMs = Date.now(), excludeRunId = null, env = null, ctx = null
} = {}) {
  if (!sql || typeof sql !== 'function') return { reapedCount: 0, reapedIds: [] };
  const safeQueuedMin = Math.max(1, Math.min(1440, Math.round(Number(maxQueuedMin) || 240)));
  const safeRunningMin = Math.max(5, Math.min(1440, Math.round(Number(maxRunningMin) || 210)));
  const safeChainedMin = Math.max(5, Math.min(1440, Math.round(Number(maxChainedWaitMin) || 150)));
  const safeDeferredChainedMin = Math.max(safeChainedMin, 480);
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const exclId = Number.isInteger(Number(excludeRunId)) && Number(excludeRunId) > 0 ? Number(excludeRunId) : null;
  const effectiveNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const nowIso = new Date(effectiveNowMs).toISOString();
  const queuedDetail = `Timed out in queued state after ${safeQueuedMin}m (reaped by watchdog).`;
  const runningDetail = `Timed out in running state after ${safeRunningMin}m (reaped by watchdog).`;
  const chainedDetail = `Timed out waiting for SERP after ${safeChainedMin}m (reaped by watchdog).`;
  const deferredDetail = `Timed out waiting for overnight-deferred launch after ${safeDeferredChainedMin}m (reaped by watchdog).`;
  const queuedError = `Stale queued run exceeded ${safeQueuedMin}m timeout`;
  const runningError = `Stale running run exceeded ${safeRunningMin}m timeout`;
  const chainedError = `Stale waiting_for_serp run exceeded ${safeChainedMin}m timeout`;
  const deferredError = `Stale overnight-deferred waiting_for_serp run exceeded ${safeDeferredChainedMin}m timeout`;

  const rows = await sql`
    WITH target_stale AS (
      SELECT id, status AS prev_status, workspace_id, folder_id, chained_after_intake_batch_id,
        (COALESCE(telemetry->>'serp_completed_deferred_overnight', 'false') = 'true') AS deferred_overnight
      FROM newborn_runs
      WHERE (${wid}::int IS NULL OR workspace_id = ${wid}::int)
        AND (${exclId}::bigint IS NULL OR id <> ${exclId}::bigint)
        AND (
          (status = 'queued' AND started_at < (${nowIso}::timestamptz - MAKE_INTERVAL(mins => ${safeQueuedMin})))
          OR (status = 'running' AND started_at < (${nowIso}::timestamptz - MAKE_INTERVAL(mins => ${safeRunningMin})))
          OR (status = 'waiting_for_serp' AND COALESCE(telemetry->>'serp_completed_deferred_overnight', 'false') <> 'true' AND started_at < (${nowIso}::timestamptz - MAKE_INTERVAL(mins => ${safeChainedMin})))
          OR (status = 'waiting_for_serp' AND COALESCE(telemetry->>'serp_completed_deferred_overnight', 'false') = 'true' AND started_at < (${nowIso}::timestamptz - MAKE_INTERVAL(mins => ${safeDeferredChainedMin})))
        )
      ORDER BY id ASC
      FOR UPDATE SKIP LOCKED
    )
    UPDATE newborn_runs nr
    SET
      status = 'failed', progress_stage = 'failed',
      progress_detail = CASE
        WHEN ts.prev_status = 'queued' THEN ${queuedDetail}
        WHEN ts.prev_status = 'waiting_for_serp' AND ts.deferred_overnight THEN ${deferredDetail}
        WHEN ts.prev_status = 'waiting_for_serp' THEN ${chainedDetail}
        ELSE ${runningDetail}
      END,
      error_message = COALESCE(NULLIF(nr.error_message, ''), CASE
        WHEN ts.prev_status = 'queued' THEN ${queuedError}
        WHEN ts.prev_status = 'waiting_for_serp' AND ts.deferred_overnight THEN ${deferredError}
        WHEN ts.prev_status = 'waiting_for_serp' THEN ${chainedError}
        ELSE ${runningError}
      END),
      completed_at = COALESCE(nr.completed_at, NOW())
    FROM target_stale ts
    WHERE nr.id = ts.id AND nr.status = ts.prev_status
    RETURNING nr.id, ts.prev_status, nr.workspace_id, nr.folder_id, ts.chained_after_intake_batch_id;
  `;

  const reapedRows = Array.isArray(rows) ? rows : [];
  const reapedIds = reapedRows.map((r) => Number(r?.id)).filter((id) => Number.isInteger(id) && id > 0);
  if (reapedIds.length > 0) {
    const reapedSet = new Set(reapedIds);
    const idsByWs = new Map();
    for (const r of reapedRows) {
      const id = Number(r?.id);
      if (!Number.isInteger(id) || id <= 0) continue;
      const rWid = Number(r?.workspace_id) > 0 ? Number(r.workspace_id) : wid;
      const list = idsByWs.get(rWid) || [];
      list.push(id);
      idsByWs.set(rWid, list);
    }
    for (const [rWid, wsIds] of idsByWs.entries()) invalidateNewbornRunCache(wsIds, rWid);
    for (const id of reapedIds) {
      const controller = activeRunAbortControllers.get(id);
      if (controller) { activeRunAbortControllers.delete(id); try { controller.abort(new DOMException('Stale run reaped', 'AbortError')); } catch (_) {} }
      const cached = inMemoryRunProgressCache.get(id);
      if (cached && ACTIVE_RUN_STATUSES.has(cached.status)) {
        setInMemoryRunProgress(id, { status: 'failed', progress_stage: 'failed', progress_detail: 'Reaped stale newborn run.', completed_at: nowIso, telemetry: { stop_reason: 'stale_reaped' } });
      }
    }
    for (const [key, entry] of inflightNewbornRuns.entries()) {
      if (reapedSet.has(Number(entry?.runId))) inflightNewbornRuns.delete(key);
    }
    const fanoutSeen = new Set();
    for (const r of reapedRows) {
      if (r?.prev_status !== 'waiting_for_serp' && !r?.chained_after_intake_batch_id) continue;
      const rWid = Number(r.workspace_id) > 0 ? Number(r.workspace_id) : wid;
      const rFid = Number(r.folder_id) > 0 ? Number(r.folder_id) : null;
      const dedupKey = `${rWid ?? 'all'}:${rFid ?? 'all'}`;
      if (fanoutSeen.has(dedupKey)) continue;
      fanoutSeen.add(dedupKey);
      schedulePostCrawlFanout({ sql, env, ctx, workspaceId: rWid, folderId: rFid, source: 'reaped_chained_newborn', scopes: ['newborn', 'folders', 'keywords', 'pulse', 'domains', 'creators'] });
    }
  }
  return { reapedCount: reapedIds.length, reapedIds };
}

const MAX_CANONICAL_JSON_DEPTH = 16;

function canonicalizeJsonValue(val, depth = 0, seen = new WeakSet()) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (depth >= MAX_CANONICAL_JSON_DEPTH || seen.has(val)) return Array.isArray(val) ? [] : {};
  seen.add(val);
  try {
    if (Array.isArray(val)) return val.map((item) => canonicalizeJsonValue(item, depth + 1, seen));
    const sorted = {};
    for (const key of Object.keys(val).sort()) sorted[key] = canonicalizeJsonValue(val[key], depth + 1, seen);
    return sorted;
  } finally { seen.delete(val); }
}

export function buildNewbornDedupeKey(runType, {
  seedQueries = [], seedPinIds = [], seedBoards = [], folderId = null, workspaceId = 1,
  clusterId = null, workerIndex = null, workerTotal = null,
  autoPromote = null, force = false, forceDiscovery = false, forceWatchlist = false,
  settingsOverrides = null
} = {}) {
  const cleanQueries = Array.from(new Set((Array.isArray(seedQueries) ? seedQueries : [seedQueries]).map((q) => String(q || '').trim().toLowerCase()).filter(Boolean))).sort();
  const cleanPins = Array.from(new Set((Array.isArray(seedPinIds) ? seedPinIds : [seedPinIds]).map((id) => String(id || '').trim()).filter(Boolean))).sort();
  const cleanBoards = Array.from(new Set((Array.isArray(seedBoards) ? seedBoards : []).map((b) => String(b?.board_id || b?.clean_path || b?.url || '').trim().toLowerCase()).filter(Boolean))).sort();
  const normalizedSeeds = JSON.stringify({ q: cleanQueries, p: cleanPins, b: cleanBoards });
  const fid = folderId !== null && folderId !== undefined && Number(folderId) > 0 ? Number(folderId) : 'global';
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const cid = clusterId !== null && clusterId !== undefined && Number(clusterId) > 0 ? `|c:${Number(clusterId)}` : '';
  const hasWorkerIdx = workerIndex !== null && workerIndex !== undefined && Number.isInteger(Number(workerIndex)) && Number(workerIndex) >= 0;
  const hasWorkerTot = workerTotal !== null && workerTotal !== undefined && Number.isInteger(Number(workerTotal)) && Number(workerTotal) > 1;
  const widx = hasWorkerIdx || hasWorkerTot ? `|w:${hasWorkerIdx ? Number(workerIndex) : 0}/${hasWorkerTot ? Number(workerTotal) : 1}` : '';
  const ap = autoPromote !== null && autoPromote !== undefined ? `|ap:${Boolean(autoPromote) ? 1 : 0}` : '';
  const flags = (force || forceDiscovery || forceWatchlist) ? `|f:${force ? 1 : 0}${forceDiscovery ? 1 : 0}${forceWatchlist ? 1 : 0}` : '';
  const hasOverrides = settingsOverrides && typeof settingsOverrides === 'object' && Object.keys(settingsOverrides).length > 0;
  const overrideSig = hasOverrides ? `|${JSON.stringify(canonicalizeJsonValue(settingsOverrides))}` : '';
  return `${String(runType || 'discovery').toLowerCase()}|ws:${wid}|${normalizedSeeds}|${fid}${cid}${widx}${ap}${flags}${overrideSig}`;
}
