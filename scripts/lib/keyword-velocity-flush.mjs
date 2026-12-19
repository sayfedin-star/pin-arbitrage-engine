/**
 * scripts/lib/keyword-velocity-flush.mjs
 *
 * Streaming Chunked PostgreSQL SSOT Flush Engine (`< 310 LOC`):
 * - Processes enriched pins in independent 500-pin transactions (eliminating monolithic 65s lock/timeout rollbacks)
 * - Fetches 16-day `pins_daily_metrics` snapshots per chunk to compute authentic rolling deltas/velocity
 * - Preserves continuous `vacuum_opportunity_score` (never clobbering with crude tier constants)
 * - Stamps `workspace_newborn_pins.last_polled_at = NOW()` for all live-scraped non-dismissed Newborn pins
 */

import {
  withDbRetry,
  runInTx,
  jsonbParam,
  isTransientPgConnectionError,
  isStatementTimeoutError
} from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { tombstoneMasterPins } from '../../src/modules/pins/tombstone.mjs';
import { calculateRollingGainsFromSnapshots } from '../../src/lib/math-rolling-gains.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../src/domain/pin-intelligence-titles.mjs';
import { buildRichPinMetadataPayload } from '../../src/domain/pin-intelligence-meta.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import { isPinConfirmedDeleted } from './keyword-velocity-guard.mjs';

let defaultSqlHandle = null;

export function setDefaultFlushSql(sqlHandle) {
  defaultSqlHandle = sqlHandle || null;
}

const DEFAULT_FLUSH_CHUNK_SIZE = 500;
const CHUNK_TIMEOUT_MS = 35000;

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

  await dbSql`
    UPDATE keyword_serp_positions ksp
    SET
      crawled_at = NOW(),
      updated_at = NOW()
    FROM jsonb_to_recordset(${jsonbParam(dbSql, pairRows)}) AS u(
      pin_id text,
      keyword_id int
    )
    WHERE ksp.pin_id = u.pin_id
      AND ksp.keyword_id = u.keyword_id
      AND (${cleanWid}::int IS NULL OR ksp.workspace_id = ${cleanWid});
  `;
}

/**
 * Stamps `workspace_newborn_pins.last_polled_at = NOW()` for all live-scraped non-dismissed Newborn pins.
 */
async function stampNewbornPolledAtTx(tx, batchSlice, workspaceId = null) {
  const livePinIds = Array.from(new Set(
    batchSlice
      .filter((sp) => sp?.pin_id && sp.was_live_scraped !== false && sp.from_hydration_cache !== true && !sp.scrape_failed)
      .map((sp) => String(sp.pin_id).trim())
      .filter((id) => /^\d{10,30}$/.test(id))
  )).sort((a, b) => a.localeCompare(b));

  if (livePinIds.length === 0) return 0;
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;

  const updated = await tx`
    UPDATE workspace_newborn_pins
    SET last_polled_at = NOW(),
        updated_at = NOW()
    WHERE pin_id = ANY(${livePinIds}::text[])
      AND stage IN ('discovered', 'watchlist', 'promoted')
      AND (${cleanWid}::int IS NULL OR workspace_id = ${cleanWid})
    RETURNING pin_id;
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
    const wasLive = !isDeleted && (sp.was_live_scraped !== undefined
      ? Boolean(sp.was_live_scraped)
      : (!sp.from_hydration_cache && !sp.scrape_failed));
    const itemKwIds = extractRecordKeywordIds(sp, kw);
    const existing = byPinId.get(pid);
    if (!existing) {
      byPinId.set(pid, {
        pin: { ...sp, pin_id: pid },
        isDeleted,
        wasLive,
        liveKeywordIds: new Set(wasLive ? itemKwIds : [])
      });
      continue;
    }
    if (isDeleted) {
      if (!existing.isDeleted || (!isDeleted410Entry(existing.pin) && isDeleted410Entry(sp))) {
        existing.pin = { ...sp, pin_id: pid };
      }
      existing.isDeleted = true;
      existing.wasLive = false;
      existing.liveKeywordIds.clear();
      continue;
    }
    if (existing.isDeleted) continue;
    if (wasLive) {
      for (const kid of itemKwIds) existing.liveKeywordIds.add(kid);
      if (!existing.wasLive) {
        existing.pin = { ...existing.pin, ...sp, pin_id: pid };
        existing.wasLive = true;
      }
    }
    if (sp.is_newborn_inbox_pin) existing.pin.is_newborn_inbox_pin = true;
  }
  return Array.from(byPinId.values())
    .map((e) => ({
      pin: e.pin,
      isDeleted: e.isDeleted,
      wasLive: e.wasLive,
      liveKeywordIds: Array.from(e.liveKeywordIds).sort((a, b) => a - b)
    }))
    .sort((a, b) => a.pin.pin_id.localeCompare(b.pin.pin_id));
}

async function stampDeletedPinsTx(tx, deletedSlice) {
  if (!Array.isArray(deletedSlice) || deletedSlice.length === 0) return 0;
  const res = await tombstoneMasterPins(tx, deletedSlice, { inTransaction: true, displaceSerp: true });
  return res.pinIds.length;
}

async function flushSingleChunk(activeSql, batchEntries, { kw, signal, todayUtcIso, workspaceId }) {
  let timedOut = false;
  let timerId;

  const chunkTask = withDbRetry(async () => {
    if (timedOut || signal?.aborted) {
      throw new Error(`Chunk flush aborted (${signal?.aborted ? 'signal aborted' : `${CHUNK_TIMEOUT_MS}ms timeout`})`);
    }

    const deletedSlice = [];
    const activeEntries = [];
    for (const entry of batchEntries) {
      if (entry.isDeleted) deletedSlice.push(entry.pin);
      else activeEntries.push(entry);
    }
    const activeSlice = activeEntries.map((e) => e.pin);

    if (activeSlice.length > 0) {
      const pinIds = Array.from(new Set(activeSlice.map((sp) => String(sp.pin_id)))).sort((a, b) => a.localeCompare(b));
      let snapshots = [];
      let snapQueryFailed = false;
      try {
        const chunkSnaps = await activeSql`
          SELECT pin_id, recorded_date AS snapshot_date, save_count, repin_count, daily_save_velocity, daily_repin_velocity, is_hydrated
          FROM pins_daily_metrics
          WHERE pin_id = ANY(${pinIds}::text[])
            AND recorded_date >= ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '16 days')::date
          ORDER BY recorded_date DESC;
        `;
        if (Array.isArray(chunkSnaps)) snapshots = chunkSnaps;
      } catch (snapErr) {
        if (isFatalPgSqlError(snapErr) || isTransientPgConnectionError(snapErr) || isStatementTimeoutError(snapErr) || timedOut || signal?.aborted) {
          throw snapErr;
        }
        snapQueryFailed = true;
        console.warn(`    [Unified DB] Snapshots query warning: ${snapErr.message}`);
      }

      const pinSnapshotsMap = new Map();
      for (const snap of snapshots) {
        if (!snap?.pin_id) continue;
        if (!pinSnapshotsMap.has(snap.pin_id)) pinSnapshotsMap.set(snap.pin_id, []);
        pinSnapshotsMap.get(snap.pin_id).push(snap);
      }

      for (const sp of activeSlice) {
        sp.visual_annotations = sanitizeVisualAnnotations(sp.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });

        if (sp.was_live_scraped === false || sp.from_hydration_cache === true) {
          sp.daily_save_velocity = null;
          sp.daily_repin_velocity = null;
          sp.delta_saves_24h = null;
          sp.delta_repins_24h = null;
          sp.gains_5d = null;
          sp.gains_7d = null;
          sp.gains_10d = null;
          sp.gains_15d = null;
        } else {
          const allSnaps = pinSnapshotsMap.get(String(sp.pin_id)) || [];
          const priorDaySnaps = [];
          let todayPrevSnap = null;
          for (const snap of allSnaps) {
            const snapIso = snap?.snapshot_date
              ? (snap.snapshot_date instanceof Date ? snap.snapshot_date.toISOString().slice(0, 10) : String(snap.snapshot_date).slice(0, 10))
              : null;
            if (snapIso === todayUtcIso) {
              if (!todayPrevSnap) todayPrevSnap = snap;
            } else if (snapIso && snapIso < todayUtcIso) {
              priorDaySnaps.push(snap);
            }
          }

          if (sp.save_count != null) {
            const currentSnap = {
              snapshot_date: todayUtcIso,
              save_count: Number(sp.save_count),
              repin_count: sp.repin_count != null ? Number(sp.repin_count) : null,
              is_hydrated: true,
              created_at_pinterest: sp.created_at_pinterest || null
            };
            const gains = calculateRollingGainsFromSnapshots([currentSnap, ...priorDaySnaps]);
            if (priorDaySnaps.length > 0 && gains.daily_save_velocity != null) {
              sp.daily_save_velocity = Number(gains.daily_save_velocity);
              sp.delta_saves_24h = gains.delta_saves_24h != null ? Math.round(Number(gains.delta_saves_24h)) : null;
              sp.delta_repins_24h = gains.delta_repins_24h != null ? Math.round(Number(gains.delta_repins_24h)) : null;
              sp.daily_repin_velocity = gains.daily_repin_velocity ?? gains.delta_repins_24h ?? null;
            } else if (todayPrevSnap) {
              sp.daily_save_velocity = null;
              sp.delta_saves_24h = null;
              sp.delta_repins_24h = null;
              sp.daily_repin_velocity = null;
            } else if (priorDaySnaps.length === 0 && !snapQueryFailed) {
              sp.daily_save_velocity = gains.daily_save_velocity ?? null;
              sp.delta_saves_24h = gains.delta_saves_24h != null ? Math.round(Number(gains.delta_saves_24h)) : null;
              sp.delta_repins_24h = null;
              sp.daily_repin_velocity = null;
            }
            sp.gains_5d = gains.gains_5d;
            sp.gains_7d = gains.gains_7d;
            sp.gains_10d = gains.gains_10d;
            sp.gains_15d = gains.gains_15d;
          } else {
            sp.save_count = null;
            sp.repin_count = sp.repin_count != null ? Number(sp.repin_count) : null;
            sp.daily_save_velocity = null;
            sp.daily_repin_velocity = null;
            sp.delta_saves_24h = null;
            sp.delta_repins_24h = null;
            sp.gains_5d = null;
            sp.gains_7d = null;
            sp.gains_10d = null;
            sp.gains_15d = null;
            sp.is_hydrated = false;
          }
        }

        const rawMeta = (sp.extra_meta && typeof sp.extra_meta === 'object') ? sp.extra_meta : (sp.metadata || {});
        sp.metadata = sanitizePinMeta(buildRichPinMetadataPayload(sp, rawMeta));
      }
    }

    if (timedOut || signal?.aborted) {
      throw new Error(`Chunk flush aborted before tx (${signal?.aborted ? 'signal aborted' : `${CHUNK_TIMEOUT_MS}ms timeout`})`);
    }

    await runInTx(activeSql, async (tx) => {
      if (typeof activeSql.begin === 'function') {
        await tx`SET LOCAL statement_timeout = '30000';`;
      }
      if (activeSlice.length > 0) {
        await ingestPinsBatch(tx, activeSlice, { pillar: 'keyword', inTransaction: true, skipSerpUpsert: true });
        if (kw) {
          await flushChunkToHub(activeEntries, kw, tx, workspaceId);
        }
        await stampNewbornPolledAtTx(tx, activeSlice, workspaceId);
      }
      if (deletedSlice.length > 0) {
        await stampDeletedPinsTx(tx, deletedSlice);
      }
    });
  }, { maxRetries: 2, baseDelayMs: 800, maxDelayMs: 3500 });

  const timeoutTask = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      timedOut = true;
      reject(new Error(`Chunk flush timeout (${CHUNK_TIMEOUT_MS}ms limit)`));
    }, CHUNK_TIMEOUT_MS);
  });

  try {
    await Promise.race([chunkTask, timeoutTask]);
    return 1;
  } catch (err) {
    chunkTask.catch(() => {});
    throw err;
  } finally {
    if (timerId) clearTimeout(timerId);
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
  const todayUtcIso = options?.todayUtcIso || new Date().toISOString().slice(0, 10);
  const workspaceId = options?.workspaceId ?? kw?.workspace_id ?? null;

  let chunksCommitted = 0;
  try {
    for (let i = 0; i < groupedEntries.length; i += chunkSize) {
      if (signal?.aborted) {
        throw new Error('Unified Postgres streaming flush aborted by signal');
      }
      const batchEntries = groupedEntries.slice(i, i + chunkSize);
      await flushSingleChunk(activeSql, batchEntries, { kw, signal, todayUtcIso, workspaceId });
      chunksCommitted++;
    }
    return chunksCommitted;
  } catch (err) {
    const wrapped = new Error(
      `[DB Flush Fatal] Unified Postgres write failed after ${chunksCommitted} chunk(s) (${enrichedPins.length} total pins): ${err?.message || String(err)}`,
      { cause: err }
    );
    if (err?.code !== undefined) wrapped.code = err.code;
    if (err?.sqlState !== undefined) wrapped.sqlState = err.sqlState;
    if (err?.severity !== undefined) wrapped.severity = err.severity;
    if (err?.constraint_name !== undefined) wrapped.constraint_name = err.constraint_name;
    if (err?.constraint !== undefined) wrapped.constraint = err.constraint;
    throw wrapped;
  }
}
