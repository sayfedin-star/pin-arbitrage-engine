/**
 * scripts/lib/keyword-velocity-flush.mjs
 *
 * Streaming Chunked PostgreSQL SSOT Flush Engine (`< 420 LOC`):
 * - Processes enriched pins in independent 500-pin transactions (eliminating monolithic 65s lock/timeout rollbacks)
 * - Delegates 24h velocity/delta math strictly to `ingestPinsBatch` SQL LATERALs (0 duplicate 16-day JS SELECTs)
 *   and 7d rolling gains to Stage 2 `refreshRollingWindowGainsBatch`
 * - Preserves continuous `vacuum_opportunity_score` (never clobbering with crude tier constants)
 * - Stamps `workspace_newborn_pins.last_polled_at = NOW()` for all live-scraped non-dismissed Newborn pins
 */

import { withDbRetry, runInTx, jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { tombstoneMasterPins } from '../../src/modules/pins/tombstone.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS, sanitizeVisualAnnotations } from '../../src/domain/pin-intelligence-titles.mjs';
import { buildRichPinMetadataPayload } from '../../src/domain/pin-intelligence-meta.mjs';
import { toIsoOrNull } from '../../src/utils.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import { buildActiveVelocityWsKeywordExistsSql } from './keyword-velocity-due-sql.mjs';
import { isPinConfirmedDeleted } from './keyword-velocity-guard.mjs';

let defaultSqlHandle = null;
export function setDefaultFlushSql(sqlHandle) { defaultSqlHandle = sqlHandle || null; }

const DEFAULT_FLUSH_CHUNK_SIZE = 500;
const CHUNK_TIMEOUT_MS = 35000;
const DEFAULT_TX_STATEMENT_TIMEOUT_MS = 25000;

function sanitizePinMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined || v === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (k === 'board_pin_count' && (Number(v) === 0 || Number.isNaN(Number(v)))) continue;
    clean[k] = v;
  }
  return clean;
}

/**
 * Updates `keyword_serp_positions.crawled_at` strictly per exact `(pin_id, keyword_id)` pair
 * for live-scraped pins in a chunk without touching rank slots or `vacuum_opportunity_score`.
 */
async function flushChunkToHub(activeEntries, kw, targetSql = null, workspaceId = null) {
  if (!Array.isArray(activeEntries) || activeEntries.length === 0) return;
  const rawWid = workspaceId ?? kw?.workspace_id ?? null;
  const cleanWid = (rawWid !== null && rawWid !== undefined && Number.isInteger(Number(rawWid)) && Number(rawWid) > 0)
    ? Number(rawWid)
    : null;

  const pairMap = new Map();
  for (const entry of activeEntries) {
    if (!entry?.wasLive || !entry?.pin?.pin_id) continue;
    const pid = String(entry.pin.pin_id).trim();
    if (!pid) continue;
    for (const kid of (entry.liveKeywordIds || [])) {
      const kNum = toPositiveIntOrNull(kid);
      if (kNum === null) continue;
      const key = `${pid}:${kNum}`;
      if (!pairMap.has(key)) pairMap.set(key, { pin_id: pid, keyword_id: kNum });
    }
  }
  const pairRows = Array.from(pairMap.values()).sort(
    (a, b) => (a.keyword_id - b.keyword_id) || a.pin_id.localeCompare(b.pin_id)
  );
  if (pairRows.length === 0) return;

  const dbSql = targetSql || defaultSqlHandle?.noRetry || defaultSqlHandle;
  if (!dbSql) return;

  const notIgnoredSql = dbSql`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;
  const wsScopeSql = cleanWid !== null
    ? dbSql`AND ksp.workspace_id = ${cleanWid}`
    : dbSql`AND ${buildActiveVelocityWsKeywordExistsSql(dbSql, 'ksp')}`;

  await dbSql`
    UPDATE keyword_serp_positions ksp
    SET crawled_at = NOW(), updated_at = NOW()
    FROM jsonb_to_recordset(${jsonbParam(dbSql, pairRows)}) AS u(pin_id text, keyword_id int)
    WHERE ksp.pin_id = u.pin_id AND ksp.keyword_id = u.keyword_id
      AND ${notIgnoredSql}
      ${wsScopeSql};`;
}

/**
 * Stamps `workspace_newborn_pins.last_polled_at = NOW()` for all live-scraped non-dismissed Newborn pins.
 */
async function stampNewbornPolledAtTx(tx, batchSlice, workspaceId = null) {
  const livePinIds = Array.from(new Set(
    batchSlice
      .filter((sp) => sp?.pin_id && sp.was_live_scraped !== false && sp.from_hydration_cache !== true && !sp.scrape_failed && sp.save_count != null && sp.has_explicit_saves !== false)
      .map((sp) => String(sp.pin_id).trim())
      .filter((id) => /^\d{10,30}$/.test(id))
  )).sort((a, b) => a.localeCompare(b));

  if (livePinIds.length === 0) return 0;
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;

  const updated = await tx`
    UPDATE workspace_newborn_pins SET last_polled_at = NOW(), updated_at = NOW()
    WHERE pin_id = ANY(${livePinIds}::text[]) AND stage IN ('discovered', 'watchlist', 'promoted')
      AND (${cleanWid}::int IS NULL OR workspace_id = ${cleanWid})
    RETURNING pin_id;`;
  return Array.isArray(updated) ? updated.length : 0;
}

/**
 * Stamps `universal_master_pins.metadata.hydration_attempted_utc` and `hydration_attempted_at`
 * strictly for non-transient deep fetches yielding no accepted `save_count`.
 */
async function stampHydrationAttemptedUtcTx(tx, batchSlice) {
  const rows = [];
  const seen = new Set();
  for (const sp of batchSlice) {
    if (!sp?.pin_id || sp.is_deleted || sp.from_hydration_cache === true) continue;
    if (sp.has_explicit_saves === true || sp.was_live_scraped === true) continue;
    const pid = String(sp.pin_id).trim();
    if (!pid || seen.has(pid)) continue;
    const attemptedUtc = String(sp.extra_meta?.hydration_attempted_utc ?? sp.metadata?.hydration_attempted_utc ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(attemptedUtc)) continue;
    const attemptedAt = toIsoOrNull(sp.extra_meta?.hydration_attempted_at ?? sp.metadata?.hydration_attempted_at) || new Date().toISOString();
    seen.add(pid);
    rows.push({ pin_id: pid, attempted_utc: attemptedUtc, attempted_at: attemptedAt });
  }
  if (rows.length === 0) return 0;
  rows.sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  const updated = await tx`
    UPDATE universal_master_pins ump
    SET metadata = (CASE WHEN jsonb_typeof(ump.metadata) = 'object' THEN ump.metadata ELSE '{}'::jsonb END)
                   || jsonb_build_object('hydration_attempted_utc', u.attempted_utc, 'hydration_attempted_at', u.attempted_at),
        updated_at = NOW()
    FROM jsonb_to_recordset(${jsonbParam(tx, rows)}) AS u(pin_id text, attempted_utc text, attempted_at text)
    WHERE ump.pin_id = u.pin_id
      AND (ump.save_count IS NULL OR ump.is_hydrated = FALSE)
      AND (COALESCE(ump.metadata->>'hydration_attempted_utc', '') IS DISTINCT FROM u.attempted_utc
           OR COALESCE(ump.metadata->>'hydration_attempted_at', '') IS DISTINCT FROM u.attempted_at)
    RETURNING ump.pin_id;
  `;
  return Array.isArray(updated) ? updated.length : 0;
}

function isFlushPinConfirmedDeleted(sp) {
  if (!sp || typeof sp !== 'object') return false;
  if (isPinConfirmedDeleted(sp)) return true;
  const rawHttp = Number(sp.status ?? sp.http_status ?? sp.metadata?.http_status ?? sp.extra_meta?.http_status ?? 0);
  return rawHttp === 404 || rawHttp === 410;
}

function isDeleted410Entry(sp) {
  const rawHttp = Number(sp?.status ?? sp?.http_status ?? sp?.metadata?.http_status ?? sp?.extra_meta?.http_status ?? 0);
  const delStatus = String(sp?.deleted_status || sp?.metadata?.deleted_status || sp?.extra_meta?.deleted_status || '').toLowerCase();
  return rawHttp === 410 || delStatus === 'deleted_410';
}

function extractRecordKeywordIds(sp, kw) {
  const ids = new Set();
  const direct = toPositiveIntOrNull(sp?.keyword_id);
  if (direct !== null) ids.add(direct);
  if (Array.isArray(sp?.folder_positions)) {
    for (const fp of sp.folder_positions) {
      const fpKid = toPositiveIntOrNull(fp?.keyword_id);
      if (fpKid !== null) ids.add(fpKid);
    }
  }
  if (ids.size === 0 && kw && !kw.is_synthetic_context && !kw.folder_id && !kw.is_global_fleet) {
    const fallbackKid = toPositiveIntOrNull(kw.id);
    if (fallbackKid !== null) ids.add(fallbackKid);
  }
  return Array.from(ids);
}

/**
 * Deduplicates `enrichedPins` by `pin_id` BEFORE 500-pin chunking so multi-keyword pins never
 * straddle chunk boundaries, while accumulating exact `(pin_id, keyword_id)` pairs and letting
 * confirmed 404/410 tombstones win monotonically.
 */
function groupEnrichedPinsForFlush(enrichedPins, kw = null) {
  const byPinId = new Map();
  for (const sp of (Array.isArray(enrichedPins) ? enrichedPins : [])) {
    if (!sp || typeof sp !== 'object') continue;
    const pid = String(sp.pin_id || '').trim();
    if (!pid) continue;
    const isDeleted = isFlushPinConfirmedDeleted(sp);
    const wasLive = !isDeleted && sp.save_count != null && sp.has_explicit_saves !== false && (sp.was_live_scraped !== undefined
      ? Boolean(sp.was_live_scraped)
      : (!sp.from_hydration_cache && !sp.scrape_failed));
    const itemKwIds = extractRecordKeywordIds(sp, kw);
    const existing = byPinId.get(pid);
    if (!existing) {
      byPinId.set(pid, { pin: { ...sp, pin_id: pid }, isDeleted, wasLive, liveKeywordIds: new Set(wasLive ? itemKwIds : []) });
      continue;
    }
    if (isDeleted) {
      if (!existing.isDeleted || (!isDeleted410Entry(existing.pin) && isDeleted410Entry(sp))) existing.pin = { ...sp, pin_id: pid };
      existing.isDeleted = true;
      existing.wasLive = false;
      existing.liveKeywordIds.clear();
      continue;
    }
    if (existing.isDeleted) continue;
    if (wasLive) {
      for (const kid of itemKwIds) existing.liveKeywordIds.add(kid);
      if (!existing.wasLive) { existing.pin = { ...existing.pin, ...sp, pin_id: pid }; existing.wasLive = true; }
    }
    if (sp.is_newborn_inbox_pin) existing.pin.is_newborn_inbox_pin = true;
  }
  return Array.from(byPinId.values())
    .map((e) => ({ pin: e.pin, isDeleted: e.isDeleted, wasLive: e.wasLive, liveKeywordIds: Array.from(e.liveKeywordIds).sort((a, b) => a - b) }))
    .sort((a, b) => a.pin.pin_id.localeCompare(b.pin.pin_id));
}

async function stampDeletedPinsTx(tx, deletedSlice) {
  if (!Array.isArray(deletedSlice) || deletedSlice.length === 0) return 0;
  const res = await tombstoneMasterPins(tx, deletedSlice, { inTransaction: true, displaceSerp: true });
  return res.pinIds.length;
}

function computeBoundedStatementTimeoutMs(remainingMs, requestedCapMs) {
  if (remainingMs <= 1) return 0;
  const headroom = Math.min(5000, Math.max(1, Math.floor(remainingMs * 0.25)));
  const maxSafe = Math.max(1, remainingMs - headroom);
  return Math.max(1, Math.min(requestedCapMs, maxSafe));
}

async function flushSingleChunk(activeSql, batchEntries, {
  kw, signal, workspaceId, chunkTimeoutMs = CHUNK_TIMEOUT_MS,
  statementTimeoutMs = DEFAULT_TX_STATEMENT_TIMEOUT_MS, onLateError = null
}) {
  const effectiveTimeoutMs = Math.max(20, Math.trunc(Number(chunkTimeoutMs) || CHUNK_TIMEOUT_MS));
  const requestedStmtCapMs = Math.max(1, Math.trunc(Number(statementTimeoutMs) || DEFAULT_TX_STATEMENT_TIMEOUT_MS));
  const deadlineMs = Date.now() + effectiveTimeoutMs;
  const chunkAbortCtrl = new AbortController();
  const onOuterAbort = () => {
    if (!chunkAbortCtrl.signal.aborted) {
      chunkAbortCtrl.abort(signal?.reason || Object.assign(new Error('Chunk flush aborted (signal aborted)'), { name: 'AbortError' }));
    }
  };
  if (signal?.aborted) onOuterAbort();
  else signal?.addEventListener?.('abort', onOuterAbort, { once: true });

  let timedOut = false;
  let txRunning = false;
  let timerId = null;

  const makeTimeoutErr = () => Object.assign(new Error(`Chunk flush timeout (${effectiveTimeoutMs}ms limit)`), { code: 'FLUSH_CHUNK_TIMEOUT' });
  const assertChunkActive = (stage) => {
    if (signal?.aborted) throw Object.assign(new Error(`Chunk flush aborted (${stage}: signal aborted)`), { name: 'AbortError' });
    if (timedOut || chunkAbortCtrl.signal.aborted || Date.now() >= deadlineMs) { timedOut = true; throw makeTimeoutErr(); }
  };

  const chunkTask = withDbRetry(async () => {
    assertChunkActive('pre-prepare');
    if (txRunning) throw Object.assign(new Error('Overlapping chunk flush transaction rejected'), { code: 'FLUSH_TX_OVERLAP' });

    const deletedSlice = [];
    const activeEntries = [];
    for (const entry of batchEntries) {
      if (entry.isDeleted) deletedSlice.push(entry.pin);
      else activeEntries.push(entry);
    }
    const activeSlice = activeEntries.map((e) => e.pin);

    if (activeSlice.length > 0) {
      // 24h velocity & deltas are computed authoritatively inside `ingestPinsBatch` SQL LATERALs;
      // 7d rolling gains are computed in Stage 2 `refreshRollingWindowGainsBatch` (0 duplicate 16d JS SELECTs).
      for (const sp of activeSlice) {
        Object.assign(sp, {
          visual_annotations: sanitizeVisualAnnotations(sp.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS }),
          daily_save_velocity: null, daily_repin_velocity: null, delta_saves_24h: null, delta_repins_24h: null,
          gains_7d: null
        });
        if (sp.was_live_scraped !== false && sp.from_hydration_cache !== true && sp.save_count == null) {
          sp.save_count = null;
          sp.repin_count = sp.repin_count != null ? Number(sp.repin_count) : null;
          sp.is_hydrated = false;
        }
        const rawMeta = (sp.extra_meta && typeof sp.extra_meta === 'object') ? sp.extra_meta : (sp.metadata || {});
        const pendingAttemptUtc = String(sp.extra_meta?.hydration_attempted_utc ?? sp.metadata?.hydration_attempted_utc ?? '').trim();
        const pendingAttemptAt = toIsoOrNull(sp.extra_meta?.hydration_attempted_at ?? sp.metadata?.hydration_attempted_at);
        if (/^\d{4}-\d{2}-\d{2}$/.test(pendingAttemptUtc)) {
          const stampPatch = { hydration_attempted_utc: pendingAttemptUtc, ...(pendingAttemptAt ? { hydration_attempted_at: pendingAttemptAt } : {}) };
          sp.extra_meta = (sp.extra_meta && typeof sp.extra_meta === 'object') ? { ...sp.extra_meta, ...stampPatch } : stampPatch;
        }
        const cleanedMeta = sanitizePinMeta(buildRichPinMetadataPayload(sp, rawMeta));
        delete cleanedMeta.hydration_attempted_utc;
        delete cleanedMeta.hydration_attempted_at;
        sp.metadata = cleanedMeta;
      }
    }

    assertChunkActive('before-tx');
    txRunning = true;
    try {
      await runInTx(activeSql, async (tx) => {
        assertChunkActive('tx-start');
        if (typeof activeSql.begin === 'function') {
          const stmtTimeoutMs = computeBoundedStatementTimeoutMs(deadlineMs - Date.now(), requestedStmtCapMs);
          if (stmtTimeoutMs <= 0) throw makeTimeoutErr();
          await tx`SELECT set_config('statement_timeout', ${String(stmtTimeoutMs)}, true);`;
        }
        if (activeSlice.length > 0) {
          assertChunkActive('ingest-pins');
          await ingestPinsBatch(tx, activeSlice, { pillar: 'keyword', inTransaction: true, skipSerpUpsert: true });
          assertChunkActive('stamp-hydration');
          await stampHydrationAttemptedUtcTx(tx, activeSlice);
          if (kw) { assertChunkActive('flush-hub'); await flushChunkToHub(activeEntries, kw, tx, workspaceId); }
          assertChunkActive('stamp-newborn');
          await stampNewbornPolledAtTx(tx, activeSlice, workspaceId);
        }
        if (deletedSlice.length > 0) { assertChunkActive('stamp-deleted'); await stampDeletedPinsTx(tx, deletedSlice); }
        assertChunkActive('pre-commit');
      });
    } finally {
      txRunning = false;
    }
  }, { maxRetries: 2, baseDelayMs: 800, maxDelayMs: 3500, signal: chunkAbortCtrl.signal });

  const settledChunkTask = chunkTask.then(() => ({ ok: true, err: null }), (err) => ({ ok: false, err }));

  let onCancelAbort = null;
  const cancelTask = new Promise((_, reject) => {
    onCancelAbort = () => {
      const reason = chunkAbortCtrl.signal.reason;
      reject(reason instanceof Error ? reason : Object.assign(new Error('Chunk flush aborted (signal aborted)'), { name: 'AbortError' }));
    };
    if (chunkAbortCtrl.signal.aborted) { onCancelAbort(); return; }
    chunkAbortCtrl.signal.addEventListener('abort', onCancelAbort, { once: true });
    timerId = setTimeout(() => {
      timedOut = true;
      const timeoutErr = makeTimeoutErr();
      if (!chunkAbortCtrl.signal.aborted) chunkAbortCtrl.abort(timeoutErr);
    }, effectiveTimeoutMs);
    timerId.unref?.();
  });

  try {
    await Promise.race([chunkTask, cancelTask]);
    return 1;
  } catch (err) {
    if (err?.code === 'FLUSH_CHUNK_TIMEOUT' || err?.name === 'AbortError') {
      const graceMs = Math.min(100, Math.max(50, Math.floor(effectiveTimeoutMs / 4)));
      let graceTimer = null;
      const outcome = await Promise.race([
        settledChunkTask,
        new Promise((resolve) => { graceTimer = setTimeout(() => resolve(null), graceMs); graceTimer.unref?.(); })
      ]);
      if (graceTimer) clearTimeout(graceTimer);
      if (outcome && !outcome.ok && isFatalPgSqlError(outcome.err)) throw outcome.err;
      if (!outcome) {
        settledChunkTask.then((late) => {
          if (!late.ok && isFatalPgSqlError(late.err)) {
            console.error('[DB Flush Fatal] Late fatal PG error after chunk timeout:', late.err?.code || late.err?.message || String(late.err));
            if (typeof onLateError === 'function') onLateError(late.err);
          }
        });
      }
    }
    throw err;
  } finally {
    if (timerId) clearTimeout(timerId);
    if (onCancelAbort) chunkAbortCtrl.signal.removeEventListener('abort', onCancelAbort);
    signal?.removeEventListener?.('abort', onOuterAbort);
  }
}

/**
 * Streaming Chunked Flush to Unified PostgreSQL SSOT.
 * Commits independent 500-pin transactions so 10,000+ pins flush smoothly with bounded memory & zero monolithic rollback.
 */
export async function flushToUnifiedPostgres(enrichedPins, kw = null, signal = null, options = {}) {
  if (!enrichedPins || enrichedPins.length === 0) return 0;
  const targetSql = options?.sql || defaultSqlHandle;
  const activeSql = targetSql?.noRetry || targetSql;
  const groupedEntries = groupEnrichedPinsForFlush(enrichedPins, kw);
  if (groupedEntries.length === 0) return 0;
  const chunkSize = Math.max(50, Math.min(500, Number(options?.chunkSize) || DEFAULT_FLUSH_CHUNK_SIZE));
  const workspaceId = options?.workspaceId ?? kw?.workspace_id ?? null;

  let chunksCommitted = 0;
  try {
    for (let i = 0; i < groupedEntries.length; i += chunkSize) {
      if (signal?.aborted) throw new Error('Unified Postgres streaming flush aborted by signal');
      await flushSingleChunk(activeSql, groupedEntries.slice(i, i + chunkSize), {
        kw, signal, workspaceId,
        chunkTimeoutMs: options?.chunkTimeoutMs,
        statementTimeoutMs: options?.statementTimeoutMs,
        onLateError: options?.onLateError
      });
      chunksCommitted++;
    }
    return chunksCommitted;
  } catch (err) {
    const wrapped = new Error(
      `[DB Flush Fatal] Unified Postgres write failed after ${chunksCommitted} chunk(s) (${enrichedPins.length} total pins): ${err?.message || String(err)}`,
      { cause: err }
    );
    for (const k of ['code', 'sqlState', 'severity', 'constraint_name', 'constraint']) {
      if (err?.[k] !== undefined) wrapped[k] = err[k];
    }
    throw wrapped;
  }
}
