/**
 * scripts/lib/reconcile-v6-cgn-backfill.mjs
 *
 * Modular `candidate_graph_nodes` hydration & non-destructive UMP backfill helpers (`< 120 LOC`)
 * extracted from `scripts/reconcile-v6-overhaul-dml.mjs`.
 * Strictly uses `jsonbParam(tx, ...)` (0 raw `::jsonb` casts).
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { upsertMasterCatalogNonDestructiveTx } from './reconcile-v6-hydration.mjs';

function extractCount(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const n = Number(rows[0]?.cnt ?? rows.length);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

export async function backfillHydratedRecordsToCgnTx(tx, hydratedRecords = []) {
  if (!Array.isArray(hydratedRecords) || hydratedRecords.length === 0) return 0;
  const rows = hydratedRecords.map((r) => {
    const createdMs = r.pin_created_at ? Date.parse(String(r.pin_created_at)) : NaN;
    const ageDays = Number.isFinite(createdMs) && createdMs > 0
      ? Math.max(1, Math.round(((Date.now() - createdMs) / 86_400_000) * 10) / 10)
      : null;
    const dailyVel = (r.saves !== null && r.saves > 0 && ageDays !== null)
      ? Math.min(1000.0, Math.round((r.saves / Math.max(1, ageDays)) * 100) / 100)
      : null;
    return {
      candidate_pin_id: String(r.pin_id),
      title: r.title || null,
      destination_url: r.is_linkless ? null : (r.destination_url || null),
      domain: r.is_linkless ? null : (r.clean_domain || r.domain || null),
      is_linkless: Boolean(r.is_linkless),
      saves: r.saves,
      repins: r.repins,
      pin_created_at: r.pin_created_at || null,
      age_days: ageDays,
      daily_velocity: dailyVel,
      image_url: r.image_url || null,
      creator_username: r.creator_username || null
    };
  }).sort((a, b) => a.candidate_pin_id.localeCompare(b.candidate_pin_id));

  let totalUpdated = 0;
  for (let i = 0; i < rows.length; i += 250) {
    const chunk = rows.slice(i, i + 250);
    const res = await tx`
      WITH updated AS (
        UPDATE candidate_graph_nodes cgn
        SET
          title = COALESCE(NULLIF(BTRIM(x.title), ''), cgn.title),
          destination_url = CASE WHEN x.is_linkless THEN NULL ELSE COALESCE(NULLIF(BTRIM(x.destination_url), ''), cgn.destination_url) END,
          domain = CASE WHEN x.is_linkless THEN NULL ELSE COALESCE(NULLIF(BTRIM(x.domain), ''), cgn.domain) END,
          saves = COALESCE(x.saves, cgn.saves),
          repins = COALESCE(x.repins, cgn.repins),
          pin_created_at = COALESCE(NULLIF(BTRIM(x.pin_created_at), '')::timestamptz, cgn.pin_created_at),
          age_days = COALESCE(cgn.age_days, x.age_days),
          daily_velocity = CASE WHEN COALESCE(cgn.daily_velocity, 0) = 0 AND x.daily_velocity IS NOT NULL AND x.daily_velocity > 0 THEN x.daily_velocity ELSE cgn.daily_velocity END,
          image_url = COALESCE(NULLIF(BTRIM(cgn.image_url), ''), x.image_url),
          creator_username = COALESCE(NULLIF(BTRIM(cgn.creator_username), ''), x.creator_username)
        FROM jsonb_to_recordset(${jsonbParam(tx, chunk)}) AS x(
          candidate_pin_id text, title text, destination_url text, domain text, is_linkless boolean,
          saves bigint, repins bigint, pin_created_at text, age_days numeric, daily_velocity numeric,
          image_url text, creator_username text
        )
        WHERE cgn.candidate_pin_id = x.candidate_pin_id
          AND (
            (NULLIF(BTRIM(x.title), '') IS NOT NULL AND cgn.title IS DISTINCT FROM x.title)
            OR (x.is_linkless AND (cgn.destination_url IS NOT NULL OR cgn.domain IS NOT NULL))
            OR (NOT x.is_linkless AND NULLIF(BTRIM(x.destination_url), '') IS NOT NULL AND cgn.destination_url IS DISTINCT FROM x.destination_url)
            OR (NOT x.is_linkless AND NULLIF(BTRIM(x.domain), '') IS NOT NULL AND cgn.domain IS DISTINCT FROM x.domain)
            OR (x.saves IS NOT NULL AND cgn.saves IS DISTINCT FROM x.saves)
            OR (x.repins IS NOT NULL AND cgn.repins IS DISTINCT FROM x.repins)
            OR (NULLIF(BTRIM(x.pin_created_at), '') IS NOT NULL AND cgn.pin_created_at IS NULL)
            OR (cgn.age_days IS NULL AND x.age_days IS NOT NULL)
            OR (COALESCE(cgn.daily_velocity, 0) = 0 AND x.daily_velocity IS NOT NULL AND x.daily_velocity > 0)
            OR (NULLIF(BTRIM(cgn.image_url), '') IS NULL AND NULLIF(BTRIM(x.image_url), '') IS NOT NULL)
            OR (NULLIF(BTRIM(cgn.creator_username), '') IS NULL AND NULLIF(BTRIM(x.creator_username), '') IS NOT NULL)
          )
        RETURNING 1
      )
      SELECT COUNT(*)::int AS cnt FROM updated;
    `;
    totalUpdated += extractCount(res);
  }
  return totalUpdated;
}

export async function backfillAllNumericCgnIntoUmpTx(tx, { dryRun = false } = {}) {
  const missingRows = await tx`
    SELECT DISTINCT ON (cgn.candidate_pin_id)
      cgn.candidate_pin_id AS pin_id,
      cgn.title,
      cgn.saves AS save_count,
      cgn.repins AS repin_count,
      cgn.pin_created_at AS created_at_pinterest,
      cgn.domain AS clean_domain,
      cgn.destination_url,
      cgn.image_url,
      cgn.dominant_color,
      cgn.creator_username,
      cgn.is_video,
      cgn.is_product
    FROM candidate_graph_nodes cgn
    LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
    WHERE cgn.candidate_pin_id ~ '^[0-9]{10,30}$'
      AND ump.pin_id IS NULL
    ORDER BY cgn.candidate_pin_id ASC, cgn.saves DESC NULLS LAST, cgn.extracted_at DESC NULLS LAST;
  `;
  const list = Array.isArray(missingRows) ? missingRows : [];
  if (dryRun) return { upserted: 0, missing_candidates: list.length };
  const upserted = list.length > 0 ? await upsertMasterCatalogNonDestructiveTx(tx, list, { dryRun: false }) : 0;
  return { upserted, missing_candidates: list.length };
}
