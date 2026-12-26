/**
 * src/modules/keywords/trends-popular-pins-history-sql.mjs
 *
 * Extracted PostgreSQL persistence & cache lookup helpers for `trends-popular-pins.mjs`.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isTransientPgConnectionError } from '../../db/retry.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { isPgProgrammingError } from './trends-cache.mjs';

const SNOWFLAKE_PIN_ID_RE = /^[0-9]{10,30}$/;
export const POPULAR_HISTORY_MAX_AGE_MS = 21600 * 1000;

export function isPopularPinsHistoryFresh(entries, { country = 'US', nowMs = Date.now(), maxAgeMs = POPULAR_HISTORY_MAX_AGE_MS } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  const expectedCc = String(country || 'US').trim().toUpperCase();
  let maxRecordedAtMs = -Infinity;
  let maxDate = '';
  let matchedCountry = false;
  for (const e of entries) {
    const entryCc = e?.country ? String(e.country).trim().toUpperCase() : '';
    if (entryCc && expectedCc && entryCc !== expectedCc) continue;
    matchedCountry = true;
    const rawAt = e?.recorded_at;
    const ts = rawAt instanceof Date ? rawAt.getTime() : (rawAt ? Date.parse(String(rawAt)) : NaN);
    if (Number.isFinite(ts) && ts > maxRecordedAtMs) maxRecordedAtMs = ts;
    const rawDate = e?.recorded_date instanceof Date
      ? e.recorded_date.toISOString().slice(0, 10)
      : (typeof e?.recorded_date === 'string' ? e.recorded_date.trim().slice(0, 10) : '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate) && rawDate > maxDate) maxDate = rawDate;
  }
  if (!matchedCountry) return false;
  if (Number.isFinite(maxRecordedAtMs)) return (nowMs - maxRecordedAtMs) <= maxAgeMs && maxRecordedAtMs <= nowMs + 300_000;
  if (maxDate) return maxDate >= new Date(nowMs).toISOString().slice(0, 10);
  return false;
}

function parseOptionalWorkspaceId(workspaceId) {
  if (workspaceId === null || workspaceId === undefined || workspaceId === '') return null;
  const n = Number(workspaceId);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function buildPopularPinHasDossierSql(sql, wid, pinIdExpr) {
  if (!wid) return sql`FALSE`;
  const pid = makeRawSqlFragment(sql, pinIdExpr);
  return sql`(
    ${pid} IS NOT NULL AND ${pid} ~ '^[0-9]{10,30}$'
    AND (
      EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_p WHERE ctp_p.workspace_id = ${wid} AND ctp_p.pin_id = ${pid} AND ctp_p.is_active = TRUE)
      OR EXISTS (SELECT 1 FROM workspace_watchlist ww_p WHERE ww_p.workspace_id = ${wid} AND ww_p.entity_type = 'pin' AND ww_p.entity_key = ${pid})
      OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_p WHERE wnp_p.workspace_id = ${wid} AND wnp_p.pin_id = ${pid})
      OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_p WHERE wctp_p.workspace_id = ${wid} AND wctp_p.pin_id = ${pid} AND wctp_p.is_active = TRUE)
      OR EXISTS (
        SELECT 1 FROM keyword_serp_positions ksp_p
        WHERE ksp_p.workspace_id = ${wid} AND ksp_p.pin_id = ${pid}
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_p WHERE kip_p.workspace_id = ${wid} AND kip_p.keyword_id = ksp_p.keyword_id AND kip_p.pin_id = ksp_p.pin_id)
      )
      OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs_p WHERE cpgs_p.workspace_id = ${wid} AND cpgs_p.seed_pin_id = ${pid} AND cpgs_p.status = 'crawled')
      OR EXISTS (SELECT 1 FROM competitor_seed_pins csp_p WHERE csp_p.workspace_id = ${wid} AND csp_p.pin_id = ${pid})
    )
  )`;
}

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

export async function resolvePinIdsByImageSignatures(sql, sigs, { workspaceId = null } = {}) {
  const sigToMeta = new Map();
  if (!Array.isArray(sigs) || sigs.length === 0) return sigToMeta;
  const wid = parseOptionalWorkspaceId(workspaceId);
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const umpRows = wid !== null
    ? await (() => {
        const hasDossierSql = buildPopularPinHasDossierSql(sql, wid, 'mp.pin_id');
        const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
          wid,
          pinIdsCteName: 'matched_pins',
          pinIdColumn: 'pin_id',
          anchorCteName: 'ws_pin_anchors',
          pinIdsAlreadyDistinct: true,
          smallTargetSet: true
        });
        const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
          pinIdExpr: 'mp.pin_id',
          umpAlias: 'mp',
          anchorDateCol: 'pa.anchor_date',
          lateralAlias: 'ws_vel',
          knownLive: true,
          mode: 'saves_only'
        });
        return sql`
          WITH matched_pins AS MATERIALIZED (
            SELECT DISTINCT ON (ump.image_signature)
              ump.image_signature,
              ump.pin_id,
              ump.title,
              ump.clean_domain,
              ump.save_count,
              ump.repin_count,
              ump.delta_saves_24h,
              ump.delta_repins_24h,
              ump.daily_save_velocity,
              ump.daily_repin_velocity,
              ump.first_discovered_at,
              ump.last_scraped_at,
              ump.created_at_pinterest
            FROM universal_master_pins ump
            WHERE ump.image_signature = ANY(${sigs}::text[])
              AND ump.image_signature IS NOT NULL
              AND ump.image_signature <> ''
              AND ${liveUmpSql}
            ORDER BY ump.image_signature ASC, COALESCE(ump.save_count, -1) DESC, ump.is_hydrated DESC, ump.pin_id ASC
          ),
          ${anchorsCteSql}
          SELECT
            mp.image_signature,
            mp.pin_id,
            mp.title,
            mp.clean_domain,
            mp.save_count,
            mp.repin_count,
            ws_vel.daily_save_velocity AS daily_save_velocity,
            ${hasDossierSql} AS has_dossier
          FROM matched_pins mp
          LEFT JOIN ws_pin_anchors pa ON pa.pin_id = mp.pin_id
          ${velLateralSql}
          ORDER BY mp.image_signature ASC;
        `;
      })().catch((err) => { if (isRethrowablePgError(err)) throw err; return []; })
    : await sql`
        SELECT DISTINCT ON (ump.image_signature)
          ump.image_signature,
          ump.pin_id,
          ump.title,
          ump.clean_domain,
          ump.save_count,
          ump.repin_count,
          NULL::double precision AS daily_save_velocity,
          FALSE AS has_dossier
        FROM universal_master_pins ump
        WHERE ump.image_signature = ANY(${sigs}::text[])
          AND ump.image_signature IS NOT NULL
          AND ump.image_signature <> ''
          AND ${liveUmpSql}
        ORDER BY ump.image_signature ASC, COALESCE(ump.save_count, -1) DESC, ump.is_hydrated DESC, ump.pin_id ASC;
      `.catch((err) => { if (isRethrowablePgError(err)) throw err; return []; });
  for (const r of (Array.isArray(umpRows) ? umpRows : [])) {
    const sig = String(r?.image_signature || '').toLowerCase();
    const pid = String(r?.pin_id || '').trim();
    if (sig && SNOWFLAKE_PIN_ID_RE.test(pid)) {
      sigToMeta.set(sig, {
        pin_id: pid,
        has_dossier: Boolean(wid && r?.has_dossier === true),
        title: r?.title ?? null,
        clean_domain: r?.clean_domain ?? null,
        save_count: r?.save_count ?? null,
        repin_count: r?.repin_count ?? null,
        daily_save_velocity: r?.daily_save_velocity ?? null
      });
    }
  }
  return sigToMeta;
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

export async function queryKeywordPopularPinsHistoryRows(sql, { keywordId, country, workspaceId = null }) {
  const wid = parseOptionalWorkspaceId(workspaceId);
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const liveUmp2Sql = liveMasterPinPredicateSql(sql, 'ump2');
  const resolvedPopularCteSql = sql`
    latest_snap AS (
      SELECT country, recorded_date
      FROM keyword_popular_pins_history
      WHERE keyword_id = ${keywordId}
      ORDER BY (country = ${country}) DESC, recorded_date DESC, recorded_at DESC
      LIMIT 1
    ),
    seen_counts AS (
      SELECT kpph_s.image_signature, COUNT(DISTINCT kpph_s.recorded_date)::int AS times_seen
      FROM keyword_popular_pins_history kpph_s
      JOIN latest_snap ls_s ON ls_s.country = kpph_s.country
      WHERE kpph_s.keyword_id = ${keywordId}
        AND kpph_s.image_signature IS NOT NULL
      GROUP BY kpph_s.image_signature
    ),
    resolved_popular AS MATERIALIZED (
      SELECT
        kpph.country,
        kpph.slot_rank,
        kpph.recorded_date,
        kpph.recorded_at,
        kpph.image_signature,
        kpph.image_url,
        COALESCE(sc.times_seen, 1)::int AS times_seen,
        rp.pin_id,
        COALESCE(ump.title, ump_sig.title) AS title,
        COALESCE(ump.clean_domain, ump_sig.clean_domain) AS clean_domain,
        COALESCE(ump.save_count, ump_sig.save_count) AS save_count,
        COALESCE(ump.repin_count, ump_sig.repin_count) AS repin_count,
        COALESCE(ump.delta_saves_24h, ump_sig.delta_saves_24h) AS delta_saves_24h,
        COALESCE(ump.delta_repins_24h, ump_sig.delta_repins_24h) AS delta_repins_24h,
        COALESCE(ump.daily_save_velocity, ump_sig.daily_save_velocity) AS daily_save_velocity,
        COALESCE(ump.daily_repin_velocity, ump_sig.daily_repin_velocity) AS daily_repin_velocity,
        COALESCE(ump.first_discovered_at, ump_sig.first_discovered_at) AS first_discovered_at,
        COALESCE(ump.last_scraped_at, ump_sig.last_scraped_at) AS last_scraped_at,
        COALESCE(ump.created_at_pinterest, ump_sig.created_at_pinterest) AS created_at_pinterest
      FROM keyword_popular_pins_history kpph
      JOIN latest_snap ls
        ON ls.country = kpph.country
       AND ls.recorded_date = kpph.recorded_date
      LEFT JOIN seen_counts sc
        ON sc.image_signature = kpph.image_signature
      LEFT JOIN universal_master_pins ump
        ON ump.pin_id = kpph.resolved_pin_id
       AND ${liveUmpSql}
      LEFT JOIN LATERAL (
        SELECT
          ump2.pin_id, ump2.title, ump2.clean_domain, ump2.save_count, ump2.repin_count,
          ump2.delta_saves_24h, ump2.delta_repins_24h, ump2.daily_save_velocity, ump2.daily_repin_velocity,
          ump2.first_discovered_at, ump2.last_scraped_at, ump2.created_at_pinterest
        FROM universal_master_pins ump2
        WHERE ump.pin_id IS NULL
          AND kpph.image_signature IS NOT NULL
          AND kpph.image_signature <> ''
          AND ump2.image_signature = kpph.image_signature
          AND ${liveUmp2Sql}
        ORDER BY COALESCE(ump2.save_count, -1) DESC, ump2.is_hydrated DESC, ump2.pin_id ASC
        LIMIT 1
      ) ump_sig ON TRUE
      CROSS JOIN LATERAL (SELECT COALESCE(ump.pin_id, ump_sig.pin_id) AS pin_id) rp
      WHERE kpph.keyword_id = ${keywordId}
      ORDER BY kpph.slot_rank ASC
      LIMIT 9
    )`;

  if (wid !== null) {
    const hasDossierSql = buildPopularPinHasDossierSql(sql, wid, 'r.pin_id');
    const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
      wid,
      pinIdsCteName: 'resolved_popular',
      pinIdColumn: 'pin_id',
      anchorCteName: 'ws_pin_anchors',
      smallTargetSet: true
    });
    const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
      pinIdExpr: 'r.pin_id',
      umpAlias: 'r',
      anchorDateCol: 'pa.anchor_date',
      lateralAlias: 'ws_vel',
      knownLive: true,
      mode: 'saves_only'
    });
    return await sql`
      WITH ${resolvedPopularCteSql},
      ${anchorsCteSql}
      SELECT
        r.country,
        r.slot_rank,
        r.recorded_date,
        r.recorded_at,
        r.image_signature,
        r.image_url,
        r.times_seen,
        r.pin_id AS resolved_pin_id,
        ${hasDossierSql} AS has_dossier,
        r.title,
        r.clean_domain,
        r.save_count,
        r.repin_count,
        CASE WHEN r.pin_id IS NOT NULL THEN ws_vel.daily_save_velocity ELSE NULL::double precision END AS daily_save_velocity
      FROM resolved_popular r
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = r.pin_id
      ${velLateralSql}
      ORDER BY r.slot_rank ASC;
    `.catch((err) => { if (isRethrowablePgError(err)) throw err; return []; });
  }

  return await sql`
    WITH ${resolvedPopularCteSql}
    SELECT
      r.country,
      r.slot_rank,
      r.recorded_date,
      r.recorded_at,
      r.image_signature,
      r.image_url,
      r.times_seen,
      r.pin_id AS resolved_pin_id,
      FALSE AS has_dossier,
      r.title,
      r.clean_domain,
      r.save_count,
      r.repin_count,
      NULL::double precision AS daily_save_velocity
    FROM resolved_popular r
    ORDER BY r.slot_rank ASC;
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
