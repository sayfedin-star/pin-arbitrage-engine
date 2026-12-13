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
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import {
  displaceTombstonedSerpPositionsTx,
  resolveCanonicalDeletedStatus
} from '../../src/modules/pins/catalog-hydration.mjs';
import { calculateRollingGainsFromSnapshots } from '../../src/lib/math.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  buildRichPinMetadataPayload,
  sanitizeVisualAnnotations
} from '../../src/domain/pin-intelligence.mjs';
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
 * Updates `keyword_serp_positions.crawled_at` for live-scraped pins in a chunk without clobbering
 * continuous competition-adjusted `vacuum_opportunity_score` values.
 */
async function flushChunkToHub(pinsChunk, kw, targetSql = null, workspaceId = null) {
  if (!pinsChunk || pinsChunk.length === 0) return;
  const isFolder = Boolean(kw?.folder_id);
  const isGlobalFleet = Boolean(kw?.is_global_fleet && Array.isArray(kw?.all_keyword_ids) && kw.all_keyword_ids.length > 0);
  const rawWid = workspaceId ?? kw?.workspace_id ?? null;
  const cleanWid = (rawWid !== null && rawWid !== undefined && Number.isInteger(Number(rawWid)) && Number(rawWid) > 0)
    ? Number(rawWid)
    : null;

  const payloadRows = pinsChunk
    .map((p) => ({
      pin_id: String(p.pin_id),
      was_live_scraped: p.was_live_scraped !== undefined
        ? Boolean(p.was_live_scraped)
        : (!p.from_hydration_cache && !p.scrape_failed)
    }))
    .filter((r) => r.was_live_scraped)
    .sort((a, b) => a.pin_id.localeCompare(b.pin_id));

  if (payloadRows.length === 0) return;

  const derivedPinKwIds = [];
  if (isFolder || isGlobalFleet) {
    for (const p of pinsChunk) {
      if (p?.keyword_id != null) derivedPinKwIds.push(p.keyword_id);
      if (Array.isArray(p?.folder_positions)) {
        for (const fp of p.folder_positions) {
          if (fp?.keyword_id != null) derivedPinKwIds.push(fp.keyword_id);
        }
      }
    }
  }
  const rawKwIds = (isGlobalFleet || isFolder)
    ? [...(Array.isArray(kw?.all_keyword_ids) ? kw.all_keyword_ids : []), kw?.id, ...derivedPinKwIds]
    : [kw?.id];
  const validKwIds = Array.from(new Set(
    (rawKwIds || []).map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0)
  ));
  const dbSql = targetSql || defaultSqlHandle?.noRetry || defaultSqlHandle;

  if (validKwIds.length > 0 && dbSql) {
    await dbSql`
      UPDATE keyword_serp_positions ksp
      SET
        crawled_at = NOW(),
        updated_at = NOW()
      FROM jsonb_to_recordset(${jsonbParam(dbSql, payloadRows)}) AS u(
        pin_id text,
        was_live_scraped boolean
      )
      WHERE ksp.pin_id = u.pin_id
        AND ksp.keyword_id = ANY(${validKwIds}::int[])
        AND (${cleanWid}::int IS NULL OR ksp.workspace_id = ${cleanWid})
        AND u.was_live_scraped = TRUE;
    `;
  }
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

async function stampDeletedPinsTx(tx, deletedSlice) {
  if (!Array.isArray(deletedSlice) || deletedSlice.length === 0) return 0;
  const byId = new Map();
  for (const sp of deletedSlice) {
    const pid = String(sp?.pin_id || '').trim();
    if (!/^\d{10,30}$/.test(pid) || byId.has(pid)) continue;
    const meta = (sp.extra_meta && typeof sp.extra_meta === 'object') ? sp.extra_meta : (sp.metadata || {});
    byId.set(pid, {
      pin_id: pid,
      deleted_status: resolveCanonicalDeletedStatus(sp),
      deleted_at: String(meta.deleted_at || sp.deleted_at || new Date().toISOString())
    });
  }
  const deletedRows = Array.from(byId.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
  if (deletedRows.length === 0) return 0;
  await tx`
    UPDATE universal_master_pins ump
    SET
      daily_save_velocity = NULL,
      daily_repin_velocity = NULL,
      delta_saves_24h = NULL,
      delta_repins_24h = NULL,
      gains_5d = NULL,
      gains_7d = NULL,
      gains_10d = NULL,
      gains_15d = NULL,
      metadata = (CASE WHEN jsonb_typeof(ump.metadata) = 'object' THEN ump.metadata ELSE '{}'::jsonb END)
        || jsonb_build_object(
          'is_deleted', true,
          'deleted_status', COALESCE(NULLIF(BTRIM(u.deleted_status), ''), 'archived_404'),
          'deleted_at', COALESCE(
            CASE WHEN jsonb_typeof(ump.metadata) = 'object' THEN NULLIF(BTRIM(ump.metadata->>'deleted_at'), '') ELSE NULL END,
            NULLIF(BTRIM(u.deleted_at), ''),
            to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          )
        ),
      last_scraped_at = NOW(),
      updated_at = NOW()
    FROM jsonb_to_recordset(${jsonbParam(tx, deletedRows)}) AS u(
      pin_id text,
      deleted_status text,
      deleted_at text
    )
    WHERE ump.pin_id = u.pin_id;
  `;
  await displaceTombstonedSerpPositionsTx(tx, deletedRows.map((r) => r.pin_id));
  return deletedRows.length;
}

async function flushSingleChunk(activeSql, batchSlice, { kw, signal, todayUtcIso, workspaceId }) {
  let timedOut = false;
  let timerId;

  const chunkTask = withDbRetry(async () => {
    if (timedOut || signal?.aborted) {
      throw new Error(`Chunk flush aborted (${signal?.aborted ? 'signal aborted' : `${CHUNK_TIMEOUT_MS}ms timeout`})`);
    }

    const deletedSlice = [];
    const deletedPinIds = new Set();
    for (const sp of batchSlice) {
      if (isFlushPinConfirmedDeleted(sp)) {
        deletedSlice.push(sp);
        const pid = String(sp?.pin_id || '').trim();
        if (pid) deletedPinIds.add(pid);
      }
    }
    const activeSlice = batchSlice.filter((sp) => !deletedPinIds.has(String(sp?.pin_id || '').trim()));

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
        if (isTransientPgConnectionError(snapErr) || isStatementTimeoutError(snapErr) || timedOut || signal?.aborted) {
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
        await ingestPinsBatch(tx, activeSlice, { pillar: 'keyword', inTransaction: true });
        if (kw) {
          const uniqueHubPinsMap = new Map();
          for (const sp of activeSlice) {
            if (sp && sp.pin_id && !uniqueHubPinsMap.has(String(sp.pin_id))) {
              uniqueHubPinsMap.set(String(sp.pin_id), sp);
            }
          }
          await flushChunkToHub(Array.from(uniqueHubPinsMap.values()), kw, tx, workspaceId);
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
  const sortedPins = [...enrichedPins].sort((a, b) => String(a.pin_id).localeCompare(String(b.pin_id)));
  const chunkSize = Math.max(50, Math.min(500, Number(options?.chunkSize) || DEFAULT_FLUSH_CHUNK_SIZE));
  const todayUtcIso = options?.todayUtcIso || new Date().toISOString().slice(0, 10);
  const workspaceId = options?.workspaceId ?? kw?.workspace_id ?? null;

  let chunksCommitted = 0;
  try {
    for (let i = 0; i < sortedPins.length; i += chunkSize) {
      if (signal?.aborted) {
        throw new Error('Unified Postgres streaming flush aborted by signal');
      }
      const batchSlice = sortedPins.slice(i, i + chunkSize);
      await flushSingleChunk(activeSql, batchSlice, { kw, signal, todayUtcIso, workspaceId });
      chunksCommitted++;
    }
    return chunksCommitted;
  } catch (err) {
    throw new Error(`[DB Flush Fatal] Unified Postgres write failed after ${chunksCommitted} chunk(s) (${enrichedPins.length} total pins): ${err.message}`);
  }
}
