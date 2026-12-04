/**
 * scripts/lib/keyword-fleet-gains.mjs
 *
 * Keyset-paginated rolling window save/repin gains batch refresher (5d/7d/10d/15d)
 * for `scripts/keyword-fleet.mjs`.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { calculateRollingGainsFromSnapshots } from '../../src/lib/math.mjs';

/**
 * Recomputes rolling save gains (5d, 7d, 10d, 15d) from pins_daily_metrics
 * using strict span & tolerance gates in calculateRollingGainsFromSnapshots.
 * Keyset-paginated over universal_master_pins (pageSize = 2000) to keep memory bounded.
 */
export async function refreshRollingWindowGainsBatch(sql, { pageSize = 2000, nowUtc: injectedNowUtc = null } = {}) {
  const nowUtc = injectedNowUtc ? new Date(injectedNowUtc) : new Date();
  const safePageSize = Math.max(1, Math.min(10000, Math.floor(Number(pageSize) || 2000)));
  const normalizeIntGain = (val) => {
    if (val === null || val === undefined || val === '') return null;
    const num = Number(val);
    return Number.isFinite(num) ? Math.round(num) : null;
  };
  const normalizeFloatGain = (val) => {
    if (val === null || val === undefined || val === '') return null;
    const num = Number(val);
    return Number.isFinite(num) ? num : null;
  };

  let lastPinId = '';
  let totalUpdated = 0;

  while (true) {
    const pinRows = await sql`
      SELECT pin_id, created_at_pinterest, gains_5d, gains_7d, gains_10d, gains_15d, delta_repins_24h, daily_repin_velocity
      FROM universal_master_pins
      WHERE pin_id > ${lastPinId}
        AND (
          is_hydrated = TRUE
          OR gains_5d IS NOT NULL
          OR gains_7d IS NOT NULL
          OR gains_10d IS NOT NULL
          OR gains_15d IS NOT NULL
        )
      ORDER BY pin_id ASC
      LIMIT ${safePageSize};
    `;

    if (!Array.isArray(pinRows) || pinRows.length === 0) break;

    const pagePinIds = pinRows.map((p) => String(p.pin_id || '')).filter(Boolean);
    if (pagePinIds.length === 0) break;

    const snapRows = await sql`
      SELECT pin_id, recorded_date::text AS recorded_date, save_count, repin_count, daily_save_velocity, is_hydrated
      FROM pins_daily_metrics
      WHERE pin_id = ANY(${pagePinIds}::text[])
        AND recorded_date >= ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '25 days')::date
        AND save_count IS NOT NULL
      ORDER BY pin_id ASC, recorded_date DESC;
    `;

    const snapsByPin = new Map();
    for (const row of snapRows) {
      const pid = String(row.pin_id || '');
      if (!pid) continue;
      let bucket = snapsByPin.get(pid);
      if (!bucket) {
        bucket = [];
        snapsByPin.set(pid, bucket);
      }
      bucket.push(row);
    }

    const changed = [];
    for (const pin of pinRows) {
      const pid = String(pin.pin_id || '');
      if (!pid) continue;
      const rawSnaps = snapsByPin.get(pid) || [];
      const snaps = (rawSnaps.length > 0 && !rawSnaps[0].created_at_pinterest)
        ? [{ ...rawSnaps[0], created_at_pinterest: pin.created_at_pinterest || null }, ...rawSnaps.slice(1)]
        : rawSnaps;
      const computed = calculateRollingGainsFromSnapshots(snaps, nowUtc);
      const next5 = normalizeIntGain(computed.gains_5d);
      const next7 = normalizeIntGain(computed.gains_7d);
      const next10 = normalizeIntGain(computed.gains_10d);
      const next15 = normalizeIntGain(computed.gains_15d);
      const distinctSnapDates = new Set(snaps.map((s) => String(s.recorded_date || '').slice(0, 10)).filter(Boolean));
      const hasMultiDaySnaps = distinctSnapDates.size >= 2;
      const nextDeltaRepins24h = hasMultiDaySnaps ? normalizeIntGain(computed.delta_repins_24h) : null;
      const nextDailyRepinVel = hasMultiDaySnaps
        ? normalizeFloatGain(computed.daily_repin_velocity ?? computed.delta_repins_24h)
        : null;

      if (
        normalizeIntGain(pin.gains_5d) !== next5 ||
        normalizeIntGain(pin.gains_7d) !== next7 ||
        normalizeIntGain(pin.gains_10d) !== next10 ||
        normalizeIntGain(pin.gains_15d) !== next15 ||
        normalizeIntGain(pin.delta_repins_24h) !== nextDeltaRepins24h ||
        normalizeFloatGain(pin.daily_repin_velocity) !== nextDailyRepinVel
      ) {
        changed.push({
          pin_id: pid,
          gains_5d: next5,
          gains_7d: next7,
          gains_10d: next10,
          gains_15d: next15,
          delta_repins_24h: nextDeltaRepins24h,
          daily_repin_velocity: nextDailyRepinVel
        });
      }
    }

    changed.sort((a, b) => a.pin_id.localeCompare(b.pin_id));
    const CHUNK_SIZE = 500;
    for (let i = 0; i < changed.length; i += CHUNK_SIZE) {
      const chunk = changed.slice(i, i + CHUNK_SIZE);
      await sql`
        UPDATE universal_master_pins ump
        SET
          gains_5d = u.gains_5d,
          gains_7d = u.gains_7d,
          gains_10d = u.gains_10d,
          gains_15d = u.gains_15d,
          delta_repins_24h = u.delta_repins_24h,
          daily_repin_velocity = u.daily_repin_velocity
        FROM jsonb_to_recordset(${jsonbParam(sql, chunk)}) AS u(
          pin_id text,
          gains_5d bigint,
          gains_7d bigint,
          gains_10d bigint,
          gains_15d bigint,
          delta_repins_24h bigint,
          daily_repin_velocity numeric
        )
        WHERE ump.pin_id = u.pin_id
          AND (
            ump.gains_5d IS DISTINCT FROM u.gains_5d
            OR ump.gains_7d IS DISTINCT FROM u.gains_7d
            OR ump.gains_10d IS DISTINCT FROM u.gains_10d
            OR ump.gains_15d IS DISTINCT FROM u.gains_15d
            OR ump.delta_repins_24h IS DISTINCT FROM u.delta_repins_24h
            OR ump.daily_repin_velocity IS DISTINCT FROM u.daily_repin_velocity
          );
      `;
    }

    totalUpdated += changed.length;
    lastPinId = pagePinIds[pagePinIds.length - 1];
    if (pinRows.length < safePageSize) break;
  }

  return totalUpdated;
}
