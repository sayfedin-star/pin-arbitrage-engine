/**
 * Helper fragments, wire sanitizers & KPI mappers for `pulse-single-pass-sql.mjs` (`< 200 LOC`).
 */

import { parseJsonArray } from '../../utils.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { sqlFrag } from '../domains/rollup-workspace-scope.mjs';
import { buildSaveHydrationJumpPredSql } from '../workspaces/workspace-velocity-sql.mjs';

function buildRecent3dPdmCteFrag() {
  const endJumpSql = buildSaveHydrationJumpPredSql({
    curSaves: 's3.cur_saves', prevSaves: 's3.prev_saves',
    curRepins: 's3.cur_repins', prevRepins: 's3.prev_repins',
    prevIsHydrated: 's3.prev_is_hydrated', curDate: 's3.cur_date',
    prevDate: 's3.prev_date', createdAt: 's3.created_at_pinterest'
  });
  const stepJumpSql = buildSaveHydrationJumpPredSql({
    curSaves: 'w3.save_count', prevSaves: 'w3.lag_saves',
    curRepins: 'w3.repin_count', prevRepins: 'w3.lag_repins',
    prevIsHydrated: 'w3.lag_hyd', curDate: 'w3.recorded_date',
    prevDate: 'w3.lag_date', createdAt: 'w3.created_at_pinterest'
  });
  const today = "(NOW() AT TIME ZONE 'UTC')::date";
  const lsDate = "(lu3.last_scraped_at AT TIME ZONE 'UTC')::date";
  return sqlFrag([`,
    pa_recent_pdm_3d AS MATERIALIZED (
      SELECT
        s3.pin_id,
        CASE
          WHEN s3.row_cnt < 2 OR s3.cur_date IS NULL OR s3.prev_date IS NULL OR s3.cur_date <= s3.prev_date THEN NULL::bigint
          WHEN COALESCE(s3.ump_save_count, 0) >= 10000001 OR s3.cur_saves >= 10000001 OR s3.prev_saves >= 10000001 OR COALESCE(s3.has_ceil, FALSE) THEN 0::bigint
          WHEN COALESCE(s3.has_step_jump, FALSE) OR ${endJumpSql} THEN 0::bigint
          ELSE LEAST(75000::bigint, GREATEST(0::bigint, (s3.cur_saves - s3.prev_saves)::bigint))
        END AS gains_3d
      FROM (
        SELECT
          t3.pin_id, MAX(t3.ump_save_count) AS ump_save_count, MAX(t3.created_at_pinterest) AS created_at_pinterest,
          COUNT(*)::int AS row_cnt, MAX(t3.recorded_date) AS cur_date, MIN(t3.recorded_date) AS prev_date,
          (ARRAY_AGG(t3.save_count ORDER BY t3.recorded_date DESC))[1] AS cur_saves,
          (ARRAY_AGG(t3.save_count ORDER BY t3.recorded_date ASC))[1] AS prev_saves,
          (ARRAY_AGG(t3.repin_count ORDER BY t3.recorded_date DESC))[1] AS cur_repins,
          (ARRAY_AGG(t3.repin_count ORDER BY t3.recorded_date ASC))[1] AS prev_repins,
          (ARRAY_AGG(t3.is_hydrated ORDER BY t3.recorded_date ASC))[1] AS prev_is_hydrated,
          COALESCE(BOOL_OR(t3.save_count >= 10000001), FALSE) AS has_ceil,
          COALESCE(BOOL_OR(t3.step_jump), FALSE) AS has_step_jump
        FROM (
          SELECT w3.*, CASE WHEN w3.lag_date IS NOT NULL AND (${stepJumpSql}) THEN TRUE ELSE FALSE END AS step_jump
          FROM (
            SELECT
              r3.pin_id, r3.ump_save_count, r3.created_at_pinterest, r3.recorded_date, r3.save_count, r3.repin_count, r3.is_hydrated,
              LAG(r3.recorded_date) OVER w3_win AS lag_date, LAG(r3.save_count) OVER w3_win AS lag_saves,
              LAG(r3.repin_count) OVER w3_win AS lag_repins, LAG(r3.is_hydrated) OVER w3_win AS lag_hyd
            FROM (
              SELECT
                pdm3.pin_id, lu3.save_count AS ump_save_count, lu3.created_at_pinterest,
                pdm3.recorded_date, pdm3.save_count, pdm3.repin_count, pdm3.is_hydrated,
                ROW_NUMBER() OVER (PARTITION BY pdm3.pin_id ORDER BY pdm3.recorded_date DESC) AS rn3
              FROM pa a3
              JOIN live_universe lu3 ON lu3.pin_id = a3.pin_id
              JOIN pins_daily_metrics pdm3
                ON pdm3.pin_id = a3.pin_id
               AND pdm3.recorded_date >= GREATEST(a3.anchor_date, ${today} - 3)
               AND pdm3.recorded_date >= ${today} - 3
               AND pdm3.save_count IS NOT NULL
              WHERE a3.anchor_date IS NOT NULL
                AND NOT (lu3.last_scraped_at IS NOT NULL AND ${lsDate} <= a3.anchor_date)
            ) r3
            WHERE r3.rn3 <= 4
            WINDOW w3_win AS (PARTITION BY r3.pin_id ORDER BY r3.recorded_date ASC)
          ) w3
        ) t3
        GROUP BY t3.pin_id
      ) s3
    )`]);
}

export const RECENT_3D_PDM_CTE_FRAG = buildRecent3dPdmCteFrag();

function sanitizeFolderList(rawFolders) {
  return parseJsonArray(rawFolders).map((f) => (f && typeof f === 'object'
    ? markWireDecoded({ ...f, folder_name: f.folder_name != null ? decodeHtmlEntities(f.folder_name) : '' })
    : f));
}

function sanitizeVisualAnnotations(rawAnns) {
  return parseJsonArray(rawAnns).map((a) => {
    if (typeof a === 'string') return decodeHtmlEntities(a);
    if (a && typeof a === 'object') {
      return markWireDecoded({
        ...a,
        ...(a.display != null ? { display: decodeHtmlEntities(a.display) } : {}),
        ...(a.name != null ? { name: decodeHtmlEntities(a.name) } : {}),
        ...(a.norm != null ? { norm: decodeHtmlEntities(a.norm) } : {})
      });
    }
    return a;
  });
}

export function sanitizeWinningPinRow(row) {
  if (!row || typeof row !== 'object') return row;
  const serpKeywords = parseJsonArray(row.serp_keywords).map((kw) => (kw && typeof kw === 'object'
    ? markWireDecoded({
        ...kw,
        keyword_text: kw.keyword_text != null ? decodeHtmlEntities(kw.keyword_text) : '',
        folders: sanitizeFolderList(kw.folders)
      })
    : kw));
  const trackedFolders = sanitizeFolderList(row.tracked_folders);
  const directFolders = Array.isArray(row.folders) ? sanitizeFolderList(row.folders) : [];
  return markWireDecoded({
    ...row,
    ...(row.keyword_text != null ? { keyword_text: decodeHtmlEntities(row.keyword_text) } : {}),
    ...(row.matched_keyword_text != null ? { matched_keyword_text: decodeHtmlEntities(row.matched_keyword_text) } : {}),
    ...(directFolders.length > 0 ? { folders: directFolders } : {}),
    ...(row.visual_annotations !== undefined ? { visual_annotations: sanitizeVisualAnnotations(row.visual_annotations) } : {}),
    serp_keywords: serpKeywords,
    tracked_folders: trackedFolders,
    title: row.title != null ? decodeHtmlEntities(row.title) : '',
    board_name: row.board_name != null ? decodeHtmlEntities(row.board_name) : '',
    image_url: sanitizeHttpUrl(toSafePrimitiveString(row.image_url), { allowRelative: false }) || '',
    destination_url: sanitizeDestinationUrl(toSafePrimitiveString(row.destination_url)) || ''
  });
}

export function mapSinglePassKpis(r, win, windowDays) {
  const totalWindowGain = r.total_window_saves_gain !== undefined
    ? Number(r.total_window_saves_gain || 0)
    : Number(r.total_delta_saves_24h || 0);
  const total24hVel = r.total_24h_saves_velocity !== undefined
    ? Number(r.total_24h_saves_velocity || 0)
    : totalWindowGain;
  return {
    window: win,
    window_days: windowDays,
    total_active_serp_pins: Number(r.total_active_serp_pins || 0),
    total_active_serp_slots: Number(r.total_active_serp_slots || 0),
    active_pins_24h: Number(r.active_pins_24h || 0),
    pins_gaining_in_window: Number(r.pins_gaining_in_window || 0),
    total_window_saves_gain: totalWindowGain,
    total_24h_saves_velocity: total24hVel,
    total_24h_repins_delta: Number(r.total_24h_repins_delta || 0),
    fresh_rocket_pins_30d_count: Number(r.fresh_rocket_pins_30d_count || 0),
    fresh_rocket_pins_14d_count: Number(r.fresh_rocket_pins_14d_count || 0),
    vault_surge_pins_count: Number(r.vault_surge_pins_count || 0),
    domainless_viral_pins_count: Number(r.domainless_viral_pins_count || 0),
    active_domains_24h: Number(r.active_domains_24h || 0),
    active_creators_24h: Number(r.active_creators_24h || 0),
    avg_velocity_24h: Number(r.avg_velocity_24h || 0),
    max_velocity_24h: Number(r.max_velocity_24h || 0),
    total_delta_saves_24h: Number(r.total_delta_saves_24h || 0)
  };
}
