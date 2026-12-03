/**
 * scripts/lib/keyword-velocity-flush.mjs
 *
 * Atomic Unified PostgreSQL SSOT Flush Engine:
 * - Fetches 16-day `pins_daily_metrics` snapshots to compute authentic rolling deltas/velocity
 * - Persists via `ingestPinsBatch` + updates `keyword_serp_positions` vacuum scores
 */

import {
  withDbRetry,
  runInTx,
  jsonbParam,
  isTransientPgConnectionError,
  isStatementTimeoutError
} from '../../src/db/client.mjs';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { calculateRollingGainsFromSnapshots } from '../../src/lib/math.mjs';
import {
  buildRichPinMetadataPayload,
  sanitizeVisualAnnotations
} from '../../src/domain/pin-intelligence.mjs';

let defaultSqlHandle = null;

export function setDefaultFlushSql(sqlHandle) {
  defaultSqlHandle = sqlHandle || null;
}

/**
 * Atomic Multi-Recordset Batch Flush to Central Metadata Hub (`keyword_serp_positions`).
 */
async function flushBatchToHub(pinsChunk, kw, targetSql = null) {
  if (!pinsChunk || pinsChunk.length === 0) return;
  const isFolder = Boolean(kw?.folder_id);
  const isGlobalFleet = Boolean(kw?.is_global_fleet && Array.isArray(kw?.all_keyword_ids) && kw.all_keyword_ids.length > 0);

  const payloadRows = pinsChunk.map((p) => ({
    pin_id: String(p.pin_id),
    from_hydration_cache: Boolean(p.from_hydration_cache),
    scrape_failed: Boolean(p.scrape_failed),
    was_live_scraped: p.was_live_scraped !== undefined
      ? Boolean(p.was_live_scraped)
      : (!p.from_hydration_cache && !p.scrape_failed)
  }));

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
        vacuum_opportunity_score = CASE
          WHEN ksp.is_displaced = TRUE AND COALESCE(ksp.last_known_rank, ksp.rank_position, 100) <= 5 THEN 85
          WHEN ksp.is_displaced = TRUE AND COALESCE(ksp.last_known_rank, ksp.rank_position, 100) <= 15 THEN 75
          WHEN ksp.is_displaced = TRUE AND COALESCE(ksp.last_known_rank, ksp.rank_position, 100) <= 50 THEN 60
          WHEN ksp.is_displaced = TRUE THEN 45
          ELSE ksp.vacuum_opportunity_score
        END,
        crawled_at = CASE WHEN u.was_live_scraped = TRUE THEN NOW() ELSE ksp.crawled_at END,
        updated_at = NOW()
      FROM jsonb_to_recordset(${jsonbParam(dbSql, payloadRows)}) AS u(
        pin_id text,
        from_hydration_cache boolean,
        scrape_failed boolean,
        was_live_scraped boolean
      )
      WHERE ksp.pin_id = u.pin_id
        AND ksp.keyword_id = ANY(${validKwIds}::int[])
        AND (
          u.was_live_scraped = TRUE
          OR (
            ksp.is_displaced = TRUE
            AND ksp.vacuum_opportunity_score IS DISTINCT FROM (
              CASE
                WHEN COALESCE(ksp.last_known_rank, ksp.rank_position, 100) <= 5 THEN 85
                WHEN COALESCE(ksp.last_known_rank, ksp.rank_position, 100) <= 15 THEN 75
                WHEN COALESCE(ksp.last_known_rank, ksp.rank_position, 100) <= 50 THEN 60
                ELSE 45
              END
            )
          )
        );
    `;
  }
}

/**
 * Flush enriched pin records to Unified PostgreSQL SSOT.
 */
export async function flushToUnifiedPostgres(enrichedPins, kw = null, signal = null, options = {}) {
  if (!enrichedPins || enrichedPins.length === 0) return 0;

  const FLUSH_TIMEOUT_MS = 65000;
  let timedOut = false;
  let timerId;

  const syncTask = withDbRetry(async () => {
    if (timedOut || signal?.aborted) {
      throw new Error(`Unified Postgres flush aborted (${signal?.aborted ? 'signal aborted' : `${FLUSH_TIMEOUT_MS}ms timeout`})`);
    }

    const targetSql = options?.sql || defaultSqlHandle;
    const activeSql = targetSql?.noRetry || targetSql;
    const sortedPins = [...enrichedPins].sort((a, b) => String(a.pin_id).localeCompare(String(b.pin_id)));

    const pinIds = sortedPins.map((sp) => String(sp.pin_id));
    const snapshots = [];
    let snapQueryFailed = false;
    try {
      for (let i = 0; i < pinIds.length; i += 500) {
        if (timedOut || signal?.aborted) {
          throw new Error('Unified Postgres flush aborted mid-snapshot lookup');
        }
        const idChunk = pinIds.slice(i, i + 500);
        const chunkSnaps = await activeSql`
          SELECT pin_id, recorded_date AS snapshot_date, save_count, repin_count, daily_save_velocity, daily_repin_velocity, is_hydrated
          FROM pins_daily_metrics
          WHERE pin_id = ANY(${idChunk}::text[])
            AND recorded_date >= ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '16 days')::date
          ORDER BY recorded_date DESC;
        `;
        if (Array.isArray(chunkSnaps) && chunkSnaps.length > 0) {
          snapshots.push(...chunkSnaps);
        }
      }
    } catch (snapErr) {
      if (isTransientPgConnectionError(snapErr) || isStatementTimeoutError(snapErr) || timedOut || signal?.aborted) {
        throw snapErr;
      }
      snapQueryFailed = true;
      console.warn(`    [Unified DB] Snapshots query warning: ${snapErr.message}`);
    }

    const pinSnapshotsMap = new Map();
    for (const snap of snapshots) {
      if (!snap || !snap.pin_id) continue;
      if (!pinSnapshotsMap.has(snap.pin_id)) {
        pinSnapshotsMap.set(snap.pin_id, []);
      }
      pinSnapshotsMap.get(snap.pin_id).push(snap);
    }

    const todayUtcIso = options?.todayUtcIso || new Date().toISOString().slice(0, 10);
    for (const sp of sortedPins) {
      sp.visual_annotations = sanitizeVisualAnnotations(sp.visual_annotations, { maxItems: 15 });

      if (sp.was_live_scraped === false || sp.from_hydration_cache === true) {
        sp.daily_save_velocity = null;
        sp.daily_repin_velocity = null;
        sp.delta_saves_24h = null;
        sp.delta_repins_24h = null;
        sp.gains_5d = null;
        sp.gains_7d = null;
        sp.gains_10d = null;
        sp.gains_15d = null;
        continue;
      }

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

    if (timedOut || signal?.aborted) {
      throw new Error(`Unified Postgres flush aborted (${signal?.aborted ? 'signal aborted' : `${FLUSH_TIMEOUT_MS}ms timeout`})`);
    }

    const sanitizePinMeta = (raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      const clean = {};
      for (const [k, v] of Object.entries(raw)) {
        if (v === null || v === undefined || v === '') continue;
        if (Array.isArray(v) && v.length === 0) continue;
        if (k === 'board_pin_count' && (Number(v) === 0 || isNaN(Number(v)))) continue;
        clean[k] = v;
      }
      return clean;
    };

    for (const sp of sortedPins) {
      const rawMeta = (sp.extra_meta && typeof sp.extra_meta === 'object') ? sp.extra_meta : (sp.metadata || {});
      sp.metadata = sanitizePinMeta(buildRichPinMetadataPayload(sp, rawMeta));
    }

    await runInTx(activeSql, async (tx) => {
      if (typeof activeSql.begin === 'function') {
        await tx`SET LOCAL statement_timeout = '60000';`;
      }
      for (let i = 0; i < sortedPins.length; i += 500) {
        if (timedOut || signal?.aborted) {
          throw new Error('Unified Postgres flush aborted mid-batch');
        }
        const batchSlice = sortedPins.slice(i, i + 500);
        await ingestPinsBatch(tx, batchSlice, { pillar: 'keyword', inTransaction: true });
      }

      if (kw) {
        const uniqueHubPinsMap = new Map();
        for (const sp of sortedPins) {
          if (sp && sp.pin_id && !uniqueHubPinsMap.has(String(sp.pin_id))) {
            uniqueHubPinsMap.set(String(sp.pin_id), sp);
          }
        }
        await flushBatchToHub(Array.from(uniqueHubPinsMap.values()), kw, tx);
      }
    });
  }, { maxRetries: 2, baseDelayMs: 1000, maxDelayMs: 4000 });

  const timeoutTask = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      timedOut = true;
      reject(new Error(`Unified Postgres flush timeout (${FLUSH_TIMEOUT_MS}ms limit)`));
    }, FLUSH_TIMEOUT_MS);
  });

  try {
    await Promise.race([syncTask, timeoutTask]);
    return 1;
  } catch (err) {
    syncTask.catch(() => {});
    throw new Error(`[DB Flush Fatal] Unified Postgres write failed for ${enrichedPins.length} pins: ${err.message}`);
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}
