/**
 * src/modules/creators/boards-read-and-detail.mjs
 *
 * Layer 3 helper for reading creator boards with weekly intelligence sorting
 * and atomic per-board totals/gains recomputation.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { makeRawSqlFragment as makeRawFrag } from '../../lib/sql-guards.mjs';
import { PINTEREST_METRIC_CEILING } from '../../lib/hydration-sql.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { resolveLocalCompetitorId } from './competitors-crud.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { buildCreatorPinVelocityGateCtesSql, creatorHasFullSweepModeSql } from './creator-velocity-anchor-sql.mjs';
import {
  generateSyntheticBoardId,
  extractBoardSlug,
  sanitizeBoardCoverUrl,
  sortBoardList,
  aggregateAndFormatBoards
} from './boards-read-helpers.mjs';

export { generateSyntheticBoardId, extractBoardSlug };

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

/**
 * Atomically recomputes and stores per-board `total_saves`, `total_repins`,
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

  const rawBoardVelGateSql = effectiveFullSweep
    ? buildCreatorPinVelocityGateCtesSql(sql, { wid, pinIdsCteName: 'vel_pin_scope', pinIdsAlreadyDistinct: true })
    : null;
  const board24hVelGateSql = effectiveFullSweep ? buildCreatorPinVelocityGateCtesSql(sql, { wid, pinIdsCteName: 'vel_pin_scope' }) : null;
  const wsVisibleUmpSql = !effectiveFullSweep && wid !== null ? workspaceOwnsVisiblePinSql(sql, wid, 'ump') : sql`TRUE`;
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const ceilLitSql = makeRawFrag(sql, String(PINTEREST_METRIC_CEILING));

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
            WHERE (delta_saves_24h IS NOT NULL OR daily_save_velocity IS NOT NULL)
              AND COALESCE(save_count, 0) < ${ceilLitSql}
          ),
          ${rawBoardVelGateSql}
          board_rollup AS (
            SELECT
              COALESCE(NULLIF(TRIM(bps.board_name), ''), 'General') AS name,
              COUNT(*)::int AS pin_count,
              0::int AS follower_count,
              SUM(bps.save_count)::bigint AS total_saves,
              SUM(bps.repin_count)::bigint AS total_repins,
              SUM(CASE
                WHEN pvg.pin_id IS NULL THEN NULL::double precision
                WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(bps.save_count, 0) >= ${ceilLitSql} THEN 0::double precision
                ELSE COALESCE(pvg.ws_delta_saves_24h::double precision, pvg.ws_daily_save_velocity)
              END)::double precision AS gain_24h,
              COUNT(*) FILTER (WHERE pvg.pin_id IS NOT NULL AND (COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(bps.save_count, 0) >= ${ceilLitSql} OR pvg.ws_delta_saves_24h IS NOT NULL OR pvg.ws_daily_save_velocity IS NOT NULL))::int AS velocity_pin_count,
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
            SUM(ump.save_count)::bigint AS dynamic_total_saves,
            SUM(ump.repin_count)::bigint AS dynamic_total_repins,
            COUNT(*) FILTER (WHERE ump.save_count IS NOT NULL)::int AS save_hydrated_count,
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
            SELECT cbp.board_id, cbp.pin_id, ump.save_count
            FROM competitor_board_pins cbp
            JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
            WHERE cbp.competitor_id = ${numericId}
              AND ${liveUmpSql}
              AND (ump.delta_saves_24h IS NOT NULL OR ump.daily_save_velocity IS NOT NULL)
              AND COALESCE(ump.save_count, 0) < ${ceilLitSql}
          ),
          ${board24hVelGateSql}
          board_24h_gains AS (
            SELECT
              cbp.board_id,
              SUM(CASE
                WHEN pvg.pin_id IS NULL THEN NULL::double precision
                WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(cbp.save_count, 0) >= ${ceilLitSql} THEN 0::double precision
                ELSE COALESCE(pvg.ws_delta_saves_24h::double precision, pvg.ws_daily_save_velocity)
              END)::double precision AS gain_24h,
              COUNT(*) FILTER (WHERE pvg.pin_id IS NOT NULL AND (COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(cbp.save_count, 0) >= ${ceilLitSql} OR pvg.ws_delta_saves_24h IS NOT NULL OR pvg.ws_daily_save_velocity IS NOT NULL))::int AS velocity_pin_count
            FROM vel_pin_scope cbp
            LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = cbp.pin_id
            GROUP BY cbp.board_id
          )
          SELECT board_id, gain_24h, velocity_pin_count FROM board_24h_gains;
        `
      : Promise.resolve([]),
    (!effectiveFullSweep && cleanUser && wid !== null)
      ? sql`
          SELECT
            ump.board_id,
            COUNT(*)::int AS indexed_pin_count,
            SUM(ump.save_count)::bigint AS ws_total_saves,
            SUM(ump.repin_count)::bigint AS ws_total_repins,
            COUNT(*) FILTER (WHERE ump.save_count IS NOT NULL)::int AS save_hydrated_count,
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

  const boards = aggregateAndFormatBoards({
    numericId,
    cleanUser,
    effectiveFullSweep,
    storedBoards,
    rawBoards,
    boardDynamicRows,
    board24hRows,
    wsMetricsBoardRows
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
