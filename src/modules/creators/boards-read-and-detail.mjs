/**
 * src/modules/creators/boards-read-and-detail.mjs
 *
 * Layer 3 helper for reading creator boards with weekly intelligence sorting
 * and atomic per-board totals/gains recomputation.
 */

import crypto from 'node:crypto';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { decodeHtmlEntities, normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, decodeWireBoardVase } from '../../domain/wire-sanitizer.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { resolveLocalCompetitorId } from './competitors-crud.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { computeBoardAgeDays } from './creator-detail-helpers.mjs';
import { buildCreatorPinVelocityGateCtesSql, creatorHasFullSweepModeSql } from './creator-velocity-anchor-sql.mjs';

const VALID_BOARD_SORTS = new Set(['growing_7d', 'saves_desc', 'repins_desc', 'age_asc', 'pins_desc']);

const sanitizeBoardUrl = (raw) => sanitizeHttpUrl(toSafePrimitiveString(raw), { allowRelative: true }) || null;
const sanitizeBoardCoverUrl = (raw) => sanitizeHttpUrl(toSafePrimitiveString(raw), { allowRelative: false }) || null;

export function generateSyntheticBoardId(competitorId, boardName) {
  const norm = String(boardName || 'General').trim().toLowerCase();
  const hash = crypto.createHash('md5').update(`${competitorId}:${norm}`).digest('hex').slice(0, 16);
  return `cb-${hash}`;
}

export function extractBoardSlug(boardUrl = '', boardName = '') {
  const rawUrl = String(boardUrl || '').trim();
  if (rawUrl) {
    let pathname = rawUrl;
    if (rawUrl.startsWith('http')) {
      try { pathname = new URL(rawUrl).pathname; } catch (_urlErr) { pathname = ''; }
    }
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length >= 2) {
      try { return decodeURIComponent(parts[1]).trim(); } catch (_decErr) { return parts[1].trim(); }
    }
  }
  return String(boardName || '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Atomically recomputes and stores per-board `total_saves`, `total_repins`,
 * `saves_gain_last_sweep`, `repins_gain_last_sweep`, `pins_gain_last_sweep`,
 * and `last_swept_at = NOW()` on `competitor_boards`.
 */
export async function recomputeBoardTotalsAndGains(sql, competitorId, boardId) {
  const numericId = Number(competitorId);
  const cleanBoardId = String(boardId || '').trim();
  if (!sql || !Number.isInteger(numericId) || numericId <= 0 || !cleanBoardId) {
    return null;
  }

  const [updated] = await sql`
    WITH agg AS (
      SELECT
        COUNT(*)::int AS live_pin_count,
        COALESCE(SUM(COALESCE(ump.save_count, 0)), 0)::bigint AS new_total_saves,
        COALESCE(SUM(COALESCE(ump.repin_count, 0)), 0)::bigint AS new_total_repins
      FROM public.competitor_board_pins cbp
      JOIN public.universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE cbp.competitor_id = ${numericId}
        AND cbp.board_id = ${cleanBoardId}
        AND ${liveMasterPinPredicateSql(sql, 'ump')}
    )
    UPDATE public.competitor_boards cb
    SET
      pin_count = GREATEST(COALESCE(cb.pin_count, 0), agg.live_pin_count),
      total_saves = agg.new_total_saves,
      total_repins = agg.new_total_repins,
      saves_gain_last_sweep = CASE
        WHEN cb.last_swept_at IS NOT NULL THEN agg.new_total_saves - COALESCE(cb.total_saves, 0)
        ELSE 0
      END,
      repins_gain_last_sweep = CASE
        WHEN cb.last_swept_at IS NOT NULL THEN agg.new_total_repins - COALESCE(cb.total_repins, 0)
        ELSE 0
      END,
      pins_gain_last_sweep = CASE
        WHEN cb.last_swept_at IS NOT NULL THEN COALESCE(
          cb.pin_count_delta,
          GREATEST(COALESCE(cb.pin_count, 0), agg.live_pin_count) - COALESCE(cb.prev_pin_count, cb.pin_count, 0)
        )
        ELSE 0
      END,
      last_swept_at = NOW(),
      updated_at = NOW()
    FROM agg
    WHERE cb.competitor_id = ${numericId}
      AND cb.board_id = ${cleanBoardId}
    RETURNING
      cb.board_id, cb.pin_count, cb.total_saves, cb.total_repins,
      cb.saves_gain_last_sweep, cb.repins_gain_last_sweep, cb.pins_gain_last_sweep, cb.last_swept_at;
  `;

  if (!updated) return null;
  return {
    board_id: updated.board_id, pin_count: Number(updated.pin_count || 0),
    total_saves: Number(updated.total_saves || 0), total_repins: Number(updated.total_repins || 0),
    saves_gain_last_sweep: Number(updated.saves_gain_last_sweep || 0),
    repins_gain_last_sweep: Number(updated.repins_gain_last_sweep || 0),
    pins_gain_last_sweep: Number(updated.pins_gain_last_sweep || 0),
    last_swept_at: updated.last_swept_at || null
  };
}

function toNullableMetric(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function cmpDescNullsLast(aVal, bVal) {
  const aNull = aVal === null || aVal === undefined;
  const bNull = bVal === null || bVal === undefined;
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;
  return bVal - aVal;
}

function sortBoardList(boards, sortMode) {
  const mode = VALID_BOARD_SORTS.has(sortMode) ? sortMode : 'pins_desc';
  return [...boards].sort((a, b) => {
    if (mode === 'growing_7d') {
      const diff = cmpDescNullsLast(a.saves_gain_last_sweep, b.saves_gain_last_sweep);
      if (diff !== 0) return diff;
      const repDiff = cmpDescNullsLast(a.repins_gain_last_sweep, b.repins_gain_last_sweep);
      if (repDiff !== 0) return repDiff;
      const pinDeltaDiff = cmpDescNullsLast(a.pin_count_delta, b.pin_count_delta);
      if (pinDeltaDiff !== 0) return pinDeltaDiff;
      return cmpDescNullsLast(a.total_saves, b.total_saves) || ((b.pin_count || 0) - (a.pin_count || 0));
    }
    if (mode === 'saves_desc') {
      const diff = cmpDescNullsLast(a.total_saves, b.total_saves);
      return diff !== 0 ? diff : ((b.pin_count || 0) - (a.pin_count || 0));
    }
    if (mode === 'repins_desc') {
      const diff = cmpDescNullsLast(a.total_repins, b.total_repins);
      return diff !== 0 ? diff : (cmpDescNullsLast(a.total_saves, b.total_saves) || ((b.pin_count || 0) - (a.pin_count || 0)));
    }
    if (mode === 'age_asc') {
      const aAge = a.board_age_days === null || a.board_age_days === undefined ? Number.MAX_SAFE_INTEGER : a.board_age_days;
      const bAge = b.board_age_days === null || b.board_age_days === undefined ? Number.MAX_SAFE_INTEGER : b.board_age_days;
      return aAge !== bAge ? aAge - bAge : (cmpDescNullsLast(a.total_saves, b.total_saves) || ((b.pin_count || 0) - (a.pin_count || 0)));
    }
    const diff = (b.pin_count || 0) - (a.pin_count || 0);
    return diff !== 0 ? diff : cmpDescNullsLast(a.total_saves, b.total_saves);
  });
}

/**
 * Get all boards for a creator with zero-cookie board metadata deltas & optional swept intelligence metrics.
 * Supports `sort` in `('growing_7d', 'saves_desc', 'repins_desc', 'age_asc', 'pins_desc')`.
 * Unlocked for `metrics_only` (zero-cookie `competitor_boards` metadata ONLY — zero `competitor_board_pins` reads).
 */
export async function getCompetitorBoards(sql, competitorId, {
  username = '',
  sort = 'pins_desc',
  workspaceId = null,
  workspace_id = null,
  hasFullSweep = undefined
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId ?? workspace_id);

  let cleanUser = username ? normalizePinterestUsername(username) : null;
  const rawCompIdStr = String(competitorId ?? '').trim().replace(/^serp_/i, '');
  const hasExplicitNumericId = /^\d+$/.test(rawCompIdStr);
  let numericId = hasExplicitNumericId ? parseInt(rawCompIdStr, 10) : NaN;
  if (!cleanUser && !hasExplicitNumericId && competitorId) {
    cleanUser = normalizePinterestUsername(competitorId);
  }

  const lookupTarget = hasExplicitNumericId ? numericId : cleanUser;
  numericId = await resolveLocalCompetitorId(sql, lookupTarget, { expectedUsername: cleanUser || '', throwOnError: true });
  if (!numericId || isNaN(numericId)) return [];

  let effectiveFullSweep = typeof hasFullSweep === 'boolean' ? hasFullSweep : true;
  if (wid !== null && typeof hasFullSweep !== 'boolean') {
    const [fsRow] = await sql`
      SELECT cp.username, ${creatorHasFullSweepModeSql(sql, wid, 'cp')} AS has_full_sweep
      FROM competitor_profiles cp
      WHERE cp.id = ${numericId}
      LIMIT 1;
    `;
    if (fsRow?.username && !cleanUser) cleanUser = normalizePinterestUsername(fsRow.username);
    effectiveFullSweep = Boolean(fsRow?.has_full_sweep);
  } else if (!cleanUser) {
    const userRows = await sql`SELECT username FROM competitor_profiles WHERE id = ${numericId} LIMIT 1;`;
    const row = Array.isArray(userRows) ? userRows[0] : null;
    if (row?.username) cleanUser = normalizePinterestUsername(row.username);
  }

  const rawBoardVelGateSql = effectiveFullSweep ? buildCreatorPinVelocityGateCtesSql(sql, { wid, pinIdsCteName: 'vel_pin_scope' }) : null;
  const board24hVelGateSql = effectiveFullSweep ? buildCreatorPinVelocityGateCtesSql(sql, { wid, pinIdsCteName: 'vel_pin_scope' }) : null;
  const wsVisibleUmpSql = !effectiveFullSweep && wid !== null ? workspaceOwnsVisiblePinSql(sql, wid, 'ump') : sql`TRUE`;
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');

  const [storedBoards, rawBoards, boardDynamicRows, board24hRows, wsMetricsBoardRows] = await Promise.all([
    sql`
      WITH deduped AS (
        SELECT DISTINCT ON (LOWER(TRIM(cb.name))) cb.*
        FROM competitor_boards cb
        WHERE cb.competitor_id = ${numericId}
        ORDER BY LOWER(TRIM(cb.name)), (CASE WHEN cb.board_id NOT LIKE 'cb-%' THEN 0 ELSE 1 END) ASC, cb.pin_count DESC NULLS LAST
      )
      SELECT * FROM deduped
      ORDER BY pin_count DESC NULLS LAST;
    `,
    effectiveFullSweep
      ? sql`
          WITH board_pin_scope AS MATERIALIZED (
            SELECT cbp.pin_id, ump.board_name, ump.save_count, ump.repin_count, ump.delta_saves_24h, ump.daily_save_velocity, ump.created_at_pinterest
            FROM competitor_board_pins cbp
            JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
            WHERE NOT EXISTS (SELECT 1 FROM competitor_boards cb_ex WHERE cb_ex.competitor_id = ${numericId})
              AND cbp.competitor_id = ${numericId}
              AND ${liveUmpSql}
              AND ump.board_name IS NOT NULL AND TRIM(ump.board_name) <> ''
          ),
          vel_pin_scope AS MATERIALIZED (
            SELECT DISTINCT pin_id FROM board_pin_scope
            WHERE COALESCE(delta_saves_24h, daily_save_velocity, 0) > 0 AND COALESCE(save_count, 0) < 10000001
          ),
          ${rawBoardVelGateSql}
          board_rollup AS (
            SELECT
              COALESCE(NULLIF(TRIM(bps.board_name), ''), 'General') AS name,
              COUNT(*)::int AS pin_count,
              0::int AS follower_count,
              COALESCE(SUM(COALESCE(bps.save_count, 0)), 0)::bigint AS total_saves,
              COALESCE(SUM(COALESCE(bps.repin_count, 0)), 0)::bigint AS total_repins,
              COALESCE(SUM(CASE
                WHEN pvg.pin_id IS NOT NULL AND NOT COALESCE(pvg.has_save_ceiling, FALSE) AND COALESCE(bps.save_count, 0) < 10000001
                  THEN COALESCE(bps.delta_saves_24h, bps.daily_save_velocity, 0)
                ELSE 0
              END), 0)::double precision AS gain_24h,
              MAX(bps.created_at_pinterest) AS last_pinned_at,
              NULL::timestamptz AS board_created_at
            FROM board_pin_scope bps
            LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = bps.pin_id
            GROUP BY name
          )
          SELECT * FROM board_rollup ORDER BY pin_count DESC NULLS LAST;
        `
      : Promise.resolve([]),
    effectiveFullSweep
      ? sql`
          SELECT
            cbp.board_id,
            COUNT(*)::int AS indexed_pin_count,
            COALESCE(SUM(COALESCE(ump.save_count, 0)), 0)::bigint AS dynamic_total_saves,
            COALESCE(SUM(COALESCE(ump.repin_count, 0)), 0)::bigint AS dynamic_total_repins,
            COUNT(*) FILTER (WHERE ump.repin_count IS NOT NULL)::int AS repin_hydrated_count
          FROM competitor_board_pins cbp
          JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
          WHERE cbp.competitor_id = ${numericId}
            AND ${liveUmpSql}
          GROUP BY cbp.board_id;
        `
      : Promise.resolve([]),
    effectiveFullSweep
      ? sql`
          WITH vel_pin_scope AS MATERIALIZED (
            SELECT cbp.board_id, cbp.pin_id, ump.save_count, ump.delta_saves_24h, ump.daily_save_velocity
            FROM competitor_board_pins cbp
            JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
            WHERE cbp.competitor_id = ${numericId}
              AND ${liveUmpSql}
              AND COALESCE(ump.delta_saves_24h, ump.daily_save_velocity, 0) > 0
              AND COALESCE(ump.save_count, 0) < 10000001
          ),
          ${board24hVelGateSql}
          board_24h_gains AS (
            SELECT
              cbp.board_id,
              COALESCE(SUM(CASE
                WHEN pvg.pin_id IS NOT NULL AND NOT COALESCE(pvg.has_save_ceiling, FALSE) AND COALESCE(cbp.save_count, 0) < 10000001
                  THEN COALESCE(cbp.delta_saves_24h, cbp.daily_save_velocity, 0)
                ELSE 0
              END), 0)::double precision AS gain_24h
            FROM vel_pin_scope cbp
            LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = cbp.pin_id
            GROUP BY cbp.board_id
          )
          SELECT board_id, gain_24h FROM board_24h_gains;
        `
      : Promise.resolve([]),
    (!effectiveFullSweep && cleanUser && wid !== null)
      ? sql`
          SELECT
            ump.board_id,
            COUNT(*)::int AS indexed_pin_count,
            COALESCE(SUM(COALESCE(ump.save_count, 0)), 0)::bigint AS ws_total_saves,
            COALESCE(SUM(COALESCE(ump.repin_count, 0)), 0)::bigint AS ws_total_repins,
            COUNT(*) FILTER (WHERE ump.repin_count IS NOT NULL)::int AS repin_hydrated_count
          FROM universal_master_pins ump
          WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, '')::text, '@', ''))) = ${cleanUser}
            AND ${liveUmpSql}
            AND ump.board_id IS NOT NULL
            AND ump.board_id <> ''
            AND ${wsVisibleUmpSql}
          GROUP BY ump.board_id;
        `.catch((err) => { if (isFatalPgSqlError(err)) throw err; return []; })
      : Promise.resolve([])
  ]);

  const boardRollupByBoardId = new Map();
  for (const r of (Array.isArray(boardDynamicRows) ? boardDynamicRows : [])) {
    if (r?.board_id) {
      boardRollupByBoardId.set(String(r.board_id), {
        indexed_pin_count: Number(r.indexed_pin_count || 0),
        dynamic_total_saves: r.dynamic_total_saves != null ? Number(r.dynamic_total_saves) : null,
        dynamic_total_repins: r.dynamic_total_repins != null ? Number(r.dynamic_total_repins) : null,
        repin_hydrated_count: Number(r.repin_hydrated_count || 0),
        gain_24h: 0
      });
    }
  }
  for (const r of (Array.isArray(board24hRows) ? board24hRows : [])) {
    if (!r?.board_id) continue;
    const key = String(r.board_id);
    const prev = boardRollupByBoardId.get(key);
    boardRollupByBoardId.set(key, {
      indexed_pin_count: prev ? prev.indexed_pin_count : Number(r.indexed_pin_count || 0),
      dynamic_total_saves: prev ? prev.dynamic_total_saves : (r.dynamic_total_saves != null ? Number(r.dynamic_total_saves) : null),
      dynamic_total_repins: prev ? prev.dynamic_total_repins : (r.dynamic_total_repins != null ? Number(r.dynamic_total_repins) : null),
      repin_hydrated_count: prev ? prev.repin_hydrated_count : Number(r.repin_hydrated_count || 0),
      gain_24h: Math.round(Number(r.gain_24h || 0))
    });
  }
  const wsBoardRollupByBoardId = new Map();
  for (const r of (Array.isArray(wsMetricsBoardRows) ? wsMetricsBoardRows : [])) {
    if (r?.board_id && Number(r.indexed_pin_count || 0) > 0) {
      wsBoardRollupByBoardId.set(String(r.board_id), {
        indexed_pin_count: Number(r.indexed_pin_count || 0),
        ws_total_saves: Number(r.ws_total_saves || 0),
        ws_total_repins: Number(r.ws_total_repins || 0),
        repin_hydrated_count: Number(r.repin_hydrated_count || 0)
      });
    }
  }

  let boards = Array.isArray(storedBoards) ? [...storedBoards] : [];
  if (boards.length === 0) {
    const existingNames = new Set();
    for (const b of (Array.isArray(rawBoards) ? rawBoards : [])) {
      const rawName = String(b.name || '').trim();
      const decodedName = decodeHtmlEntities(rawName).trim();
      const norm = decodedName.toLowerCase();
      if (norm && !existingNames.has(norm)) {
        existingNames.add(norm);
        boards.push({
          id: boards.length + 1,
          competitor_id: numericId,
          board_id: generateSyntheticBoardId(numericId, decodedName),
          name: rawName,
          url: `https://www.pinterest.com/${cleanUser || 'pin'}/${encodeURIComponent(decodedName.toLowerCase().replace(/\s+/g, '-'))}/`,
          pin_count: Number(b.pin_count || 0),
          follower_count: Number(b.follower_count || 0),
          section_count: 0,
          total_saves: Number(b.total_saves || 0),
          total_repins: Number(b.total_repins || 0),
          saves_gain_last_sweep: 0,
          repins_gain_last_sweep: 0,
          pins_gain_last_sweep: 0,
          gain_24h: Math.round(Number(b.gain_24h || 0)),
          last_pinned_at: b.last_pinned_at || null,
          board_created_at: b.board_created_at || null,
          created_at: b.board_created_at || null,
          last_swept_at: null,
          metadata: {}
        });
      }
    }
  }

  const uniqueBoardMap = new Map();
  for (const b of boards) {
    const decodedName = decodeHtmlEntities(toSafePrimitiveString(b.name)).trim();
    const norm = decodedName.toLowerCase();
    if (!norm) continue;
    const existing = uniqueBoardMap.get(norm);
    if (!existing) {
      uniqueBoardMap.set(norm, { ...b, name: decodedName });
    } else {
      const isCurAuthentic = !toSafePrimitiveString(b.board_id).startsWith('cb-');
      const isExistingAuthentic = !toSafePrimitiveString(existing.board_id).startsWith('cb-');
      if ((isCurAuthentic && !isExistingAuthentic) || (isCurAuthentic === isExistingAuthentic && (b.pin_count || 0) > (existing.pin_count || 0))) {
        uniqueBoardMap.set(norm, { ...b, name: decodedName });
      }
    }
  }

  boards = Array.from(uniqueBoardMap.values()).map((b) => {
    const meta = (typeof b.metadata === 'object' && b.metadata !== null) ? b.metadata : {};
    const boardCreatedAt = b.board_created_at || null;
    const extBoardId = toSafePrimitiveString(b.board_id);
    const dynamicRollup = boardRollupByBoardId.get(extBoardId) || null;
    const wsRollup = wsBoardRollupByBoardId.get(extBoardId) || null;
    const rawGain24h = b.gain_24h !== undefined ? Math.round(Number(b.gain_24h || 0)) : (dynamicRollup?.gain_24h ?? 0);
    const exposeSwept = effectiveFullSweep === true;
    const rawTotalSaves = toNullableMetric(b.total_saves);
    const rawTotalRepins = toNullableMetric(b.total_repins);
    const dynamicIndexed = dynamicRollup?.indexed_pin_count || 0;
    const hasBoardSweepData = exposeSwept && Boolean(b.last_swept_at || dynamicIndexed > 0 || (rawTotalSaves !== null && rawTotalSaves > 0) || (rawTotalRepins !== null && rawTotalRepins > 0));

    let effectiveSaves = null;
    let effectiveRepins = null;
    if (hasBoardSweepData) {
      effectiveSaves = dynamicIndexed > 0 && dynamicRollup?.dynamic_total_saves !== null
        ? Math.max(dynamicRollup.dynamic_total_saves, rawTotalSaves ?? 0)
        : rawTotalSaves;
      effectiveRepins = (dynamicRollup?.repin_hydrated_count || 0) > 0 && dynamicRollup?.dynamic_total_repins !== null
        ? Math.max(dynamicRollup.dynamic_total_repins, rawTotalRepins ?? 0)
        : rawTotalRepins;
    } else if (!exposeSwept && wsRollup && wsRollup.indexed_pin_count > 0) {
      effectiveSaves = wsRollup.ws_total_saves;
      effectiveRepins = wsRollup.repin_hydrated_count > 0 ? wsRollup.ws_total_repins : null;
    }

    const gain24h = hasBoardSweepData ? rawGain24h : null;
    const indexedPinCount = exposeSwept ? dynamicIndexed : (wsRollup?.indexed_pin_count || 0);
    return {
      id: b.id, competitor_id: b.competitor_id, board_id: b.board_id,
      name: b.name || '',
      url: sanitizeBoardUrl(b.url),
      board_created_at: boardCreatedAt,
      board_age_days: computeBoardAgeDays(boardCreatedAt),
      created_at: b.created_at || boardCreatedAt, updated_at: b.updated_at || null,
      last_pinned_at: b.last_pinned_at || null,
      prev_last_pinned_at: b.prev_last_pinned_at || null,
      pin_count: Number(b.pin_count || 0),
      indexed_pin_count: indexedPinCount,
      follower_count: Number(b.follower_count || 0),
      section_count: Number(b.section_count ?? meta.section_count ?? 0),
      prev_pin_count: toNullableMetric(b.prev_pin_count),
      pin_count_delta: toNullableMetric(b.pin_count_delta),
      follower_count_delta: toNullableMetric(b.follower_count_delta),
      section_count_delta: toNullableMetric(b.section_count_delta),
      first_indexed_at: b.first_indexed_at || null,
      is_new_board: Boolean(b.is_new_board),
      last_metadata_synced_at: b.last_metadata_synced_at || null,
      total_saves: effectiveSaves,
      total_repins: effectiveRepins,
      saves_gain_last_sweep: hasBoardSweepData ? toNullableMetric(b.saves_gain_last_sweep) : null,
      repins_gain_last_sweep: hasBoardSweepData ? toNullableMetric(b.repins_gain_last_sweep) : null,
      pins_gain_last_sweep: hasBoardSweepData ? toNullableMetric(b.pins_gain_last_sweep) : null,
      last_swept_at: exposeSwept ? (b.last_swept_at || null) : null,
      gain_24h: gain24h, '24h_gain': gain24h,
      image_cover_url: sanitizeBoardCoverUrl(b.image_cover_url) || sanitizeBoardCoverUrl(meta.image_cover_url) || sanitizeBoardCoverUrl(meta.cover_url),
      board_vase: decodeWireBoardVase(Array.isArray(b.board_vase) && b.board_vase.length > 0 ? b.board_vase : meta.board_vase),
      description: decodeHtmlEntities(toSafePrimitiveString(b.description) || toSafePrimitiveString(meta.description))
    };
  });

  const boardsNeedingCover = effectiveFullSweep ? boards.filter((b) => !b.image_cover_url && b.name) : [];
  if (boardsNeedingCover.length > 0 && cleanUser) {
    try {
      const pinCovers = await sql`
        SELECT DISTINCT ON (LOWER(TRIM(ump.board_name)))
          LOWER(TRIM(ump.board_name)) AS b_name,
          ump.image_url
        FROM universal_master_pins ump
        WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${cleanUser}
          AND ${liveUmpSql}
          AND ump.image_url IS NOT NULL AND ump.image_url <> ''
        ORDER BY LOWER(TRIM(ump.board_name)), ump.save_count DESC NULLS LAST;
      `;
      const coverMap = new Map();
      for (const row of (Array.isArray(pinCovers) ? pinCovers : [])) {
        const safeImg = sanitizeBoardCoverUrl(row.image_url);
        if (safeImg) coverMap.set(decodeHtmlEntities(row.b_name || '').trim().toLowerCase(), safeImg);
      }
      for (const b of boards) {
        if (!b.image_cover_url && b.name) {
          const c = coverMap.get(b.name.trim().toLowerCase());
          if (c) b.image_cover_url = c;
        }
      }
    } catch (coverErr) {
      if (isFatalPgSqlError(coverErr)) throw coverErr;
      console.warn('[getCompetitorBoards] Board cover fallback warning:', redactSecrets(coverErr?.message || String(coverErr)));
    }
  }

  return sortBoardList(boards, sort);
}
