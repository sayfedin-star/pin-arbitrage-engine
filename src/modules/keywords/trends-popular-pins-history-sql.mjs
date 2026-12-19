/**
 * src/modules/keywords/trends-popular-pins-history-sql.mjs
 *
 * Extracted PostgreSQL persistence & cache lookup helpers for `trends-popular-pins.mjs`.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isTransientPgConnectionError } from '../../db/retry.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { isPgProgrammingError } from './trends-cache.mjs';

const SNOWFLAKE_PIN_ID_RE = /^[0-9]{10,30}$/;

export function isRethrowablePgError(err) {
  return isPgProgrammingError(err) || isTransientPgConnectionError(err);
}

export async function resolveTrackedKeywordIdForTrends(sql, { keywordId = null, term = '' } = {}) {
  const nKid = Number(keywordId);
  if (Number.isInteger(nKid) && nKid > 0) return nKid;
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (typeof sql !== 'function' || !cleanTerm) return null;
  const rows = await sql`
    SELECT id FROM tracked_keywords WHERE LOWER(BTRIM(keyword)) = ${cleanTerm} ORDER BY id ASC LIMIT 1;
  `.catch((err) => { if (isRethrowablePgError(err)) throw err; return []; });
  const found = Number(rows?.[0]?.id);
  return Number.isInteger(found) && found > 0 ? found : null;
}

export async function resolvePinIdsByImageSignatures(sql, sigs) {
  const sigToPinId = new Map();
  if (!Array.isArray(sigs) || sigs.length === 0) return sigToPinId;
  const umpRows = await sql`
    SELECT DISTINCT ON (ump.image_signature) ump.image_signature, ump.pin_id
    FROM universal_master_pins ump
    WHERE ump.image_signature = ANY(${sigs}::text[])
      AND ump.image_signature IS NOT NULL
      AND ump.image_signature <> ''
      AND ${liveMasterPinPredicateSql(sql, 'ump')}
    ORDER BY ump.image_signature ASC, COALESCE(ump.save_count, -1) DESC, ump.is_hydrated DESC, ump.pin_id ASC;
  `.catch((err) => { if (isRethrowablePgError(err)) throw err; return []; });
  for (const r of (Array.isArray(umpRows) ? umpRows : [])) {
    const sig = String(r?.image_signature || '').toLowerCase();
    const pid = String(r?.pin_id || '').trim();
    if (sig && SNOWFLAKE_PIN_ID_RE.test(pid)) sigToPinId.set(sig, pid);
  }
  return sigToPinId;
}

export async function upsertPopularPinsHistoryRows(sql, { keywordId, country, upsertRows }) {
  if (!Array.isArray(upsertRows) || upsertRows.length === 0) return;
  await sql`
    INSERT INTO keyword_popular_pins_history (
      keyword_id, country, recorded_date, slot_rank,
      image_signature, image_url, resolved_pin_id, recorded_at
    )
    SELECT
      ${keywordId}, ${country}, (NOW() AT TIME ZONE 'UTC')::date, u.slot_rank,
      NULLIF(u.image_signature, ''), u.image_url, NULLIF(u.resolved_pin_id, ''), NOW()
    FROM jsonb_to_recordset(${jsonbParam(sql, upsertRows)}) AS u(
      slot_rank int, image_signature text, image_url text, resolved_pin_id text
    )
    ORDER BY u.slot_rank ASC
    ON CONFLICT (keyword_id, country, recorded_date, slot_rank) DO UPDATE SET
      image_signature = EXCLUDED.image_signature,
      image_url = EXCLUDED.image_url,
      resolved_pin_id = COALESCE(
        EXCLUDED.resolved_pin_id,
        CASE
          WHEN keyword_popular_pins_history.image_signature = EXCLUDED.image_signature
          THEN keyword_popular_pins_history.resolved_pin_id
          ELSE NULL
        END
      ),
      recorded_at = NOW();
  `.catch((err) => { if (isRethrowablePgError(err)) throw err; });
}

export async function queryKeywordPopularPinsHistoryRows(sql, { keywordId, country }) {
  return await sql`
    WITH latest_snap AS (
      SELECT country, recorded_date
      FROM keyword_popular_pins_history
      WHERE keyword_id = ${keywordId}
      ORDER BY (country = ${country}) DESC, recorded_date DESC, recorded_at DESC
      LIMIT 1
    ),
    seen_counts AS (
      SELECT image_signature, COUNT(DISTINCT recorded_date)::int AS times_seen
      FROM keyword_popular_pins_history
      WHERE keyword_id = ${keywordId}
        AND image_signature IS NOT NULL
      GROUP BY image_signature
    )
    SELECT
      kpph.slot_rank,
      kpph.recorded_date,
      kpph.image_signature,
      kpph.image_url,
      COALESCE(sc.times_seen, 1)::int AS times_seen,
      COALESCE(ump.pin_id, ump_sig.pin_id) AS resolved_pin_id
    FROM keyword_popular_pins_history kpph
    JOIN latest_snap ls
      ON ls.country = kpph.country
     AND ls.recorded_date = kpph.recorded_date
    LEFT JOIN seen_counts sc
      ON sc.image_signature = kpph.image_signature
    LEFT JOIN universal_master_pins ump
      ON ump.pin_id = kpph.resolved_pin_id
     AND ${liveMasterPinPredicateSql(sql, 'ump')}
    LEFT JOIN LATERAL (
      SELECT ump2.pin_id
      FROM universal_master_pins ump2
      WHERE kpph.resolved_pin_id IS NULL
        AND kpph.image_signature IS NOT NULL
        AND kpph.image_signature <> ''
        AND ump2.image_signature = kpph.image_signature
        AND ${liveMasterPinPredicateSql(sql, 'ump2')}
      ORDER BY COALESCE(ump2.save_count, -1) DESC, ump2.is_hydrated DESC, ump2.pin_id ASC
      LIMIT 1
    ) ump_sig ON TRUE
    WHERE kpph.keyword_id = ${keywordId}
    ORDER BY kpph.slot_rank ASC
    LIMIT 9;
  `.catch((err) => { if (isRethrowablePgError(err)) throw err; return []; });
}

export async function queryCachedTrendsTermImages(sql, { country, cleanTerm }) {
  const rows = await sql`
    SELECT payload
    FROM trends_cache
    WHERE cache_kind = 'term_images'
      AND country = ${country}
      AND filter_key = ${cleanTerm}
      AND expires_at > NOW()
    LIMIT 1;
  `;
  return rows?.[0]?.payload?.images;
}
