/**
 * src/routes/creators-board-pins-helpers.mjs
 *
 * Extracted server pagination (`limit`, `offset`, `has_more`) and unpaginated `board_kpis`
 * helpers for Dedicated Board Detail (`GET /api/creators/all-pins` & `GET /api/creators/boards/:boardId/pins`).
 */

import { isFatalPgSqlError } from '../db/retry.mjs';
import { makeRawSqlFragment as makeRawFrag } from '../lib/sql-guards.mjs';
import { toNullableNumber } from '../lib/validators.mjs';
import { PINTEREST_METRIC_CEILING } from '../lib/hydration-sql.mjs';
import { liveMasterPinPredicateSql } from '../lib/live-pin-sql.mjs';
import { workspaceOwnsCreatorSql } from '../modules/workspaces/ownership-sql.mjs';
import { workspaceOwnsVisiblePinSql } from '../modules/workspaces/pin-admission-sql.mjs';
import { buildCreatorPinVelocityGateCtesSql } from '../modules/creators/creator-velocity-anchor-sql.mjs';
import { listCompetitorAccountPins } from '../modules/creators/creator-pins-list.mjs';
import { clampLimit, jsonResponse } from '../http/security-and-response.mjs';
import {
  checkCreatorOwnership,
  parseCreatorAllPinsQueryParams,
  resolveCreatorTarget
} from './creators-route-helpers.mjs';
import { resolveEffectiveWorkspaceId } from './route-helpers.mjs';
import { boundPageParam, boundOffsetParam } from './route-bounds-helpers.mjs';

export function resolveAllPinsPageAndOffset(searchParams, defaultLimit = 10, maxLimit = 100) {
  const limit = clampLimit(searchParams.get('limit'), defaultLimit, maxLimit);
  const rawOffset = searchParams.get('offset');
  const hasOffset = rawOffset !== null && String(rawOffset).trim() !== '';
  const rawPage = searchParams.get('page');
  const hasPage = rawPage !== null && String(rawPage).trim() !== '';
  const parsedOffset = hasOffset ? boundOffsetParam(rawOffset) : null;
  const page = hasPage
    ? boundPageParam(rawPage)
    : (parsedOffset !== null ? boundPageParam(Math.floor(parsedOffset / limit) + 1) : 1);
  const offset = parsedOffset !== null ? parsedOffset : boundOffsetParam((page - 1) * limit);
  return { limit, page, offset };
}

export async function queryBoardPinKpis(sql, { competitorId, workspaceId, hasFullSweep, normCreator, boardId, boardName }) {
  if (typeof sql !== 'function' || !competitorId) return null;
  const cleanBoardId = boardId ? String(boardId).trim() : null;
  const boardNameLower = boardName ? String(boardName).trim().toLowerCase() : null;
  const rawSlug = boardNameLower ? boardNameLower.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') : null;
  const boardSlug = rawSlug || null;
  if (!cleanBoardId && !boardNameLower) return null;
  try {
    const liveSql = liveMasterPinPredicateSql(sql, 'ump');
    const visSql = workspaceOwnsVisiblePinSql(sql, workspaceId, 'ump');
    const ceilLitSql = makeRawFrag(sql, String(PINTEREST_METRIC_CEILING));
    const velocityGateCtesSql = buildCreatorPinVelocityGateCtesSql(sql, {
      wid: workspaceId,
      pinIdsCteName: 'board_pins',
      pinIdsAlreadyDistinct: true
    });
    const rows = await sql`
      WITH board_pins AS MATERIALIZED (
        SELECT DISTINCT ON (ump.pin_id)
          ump.pin_id, ump.save_count, ump.is_product
        FROM universal_master_pins ump
        LEFT JOIN competitor_board_pins cbp
          ON ${Boolean(hasFullSweep)} = TRUE AND cbp.competitor_id = ${Number(competitorId)} AND cbp.pin_id = ump.pin_id
        LEFT JOIN competitor_boards cb
          ON ${Boolean(hasFullSweep)} = TRUE AND cb.competitor_id = cbp.competitor_id AND cb.board_id = cbp.board_id
        WHERE ${liveSql}
          AND (
            (${Boolean(hasFullSweep)} = TRUE AND cbp.competitor_id = ${Number(competitorId)})
            OR (${String(normCreator || '')} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${String(normCreator || '')} AND ${visSql})
          )
          AND (${cleanBoardId}::text IS NULL OR cbp.board_id = ${cleanBoardId} OR ump.board_id = ${cleanBoardId})
          AND (${boardNameLower}::text IS NULL OR LOWER(TRIM(COALESCE(cb.name, ump.board_name, ''))) = ${boardNameLower} OR (${boardSlug}::text IS NOT NULL AND ump.board_slug = ${boardSlug}))
        ORDER BY ump.pin_id
      ),
      ${velocityGateCtesSql}
      board_kpi_agg AS (
        SELECT
          COUNT(*)::int AS indexed_pins,
          SUM(p.save_count)::bigint AS total_saves,
          COUNT(*) FILTER (WHERE p.save_count IS NOT NULL)::int AS save_hydrated_pins,
          COUNT(*) FILTER (WHERE
            COALESCE(p.save_count, 0) >= 100
            OR (
              pvg.pin_id IS NOT NULL
              AND NOT COALESCE(pvg.has_save_ceiling, FALSE)
              AND COALESCE(p.save_count, 0) < ${ceilLitSql}
              AND COALESCE(pvg.ws_daily_save_velocity, 0) >= 3.5
            )
          )::int AS winning_pins_count,
          COUNT(*) FILTER (WHERE COALESCE(p.is_product, FALSE) = TRUE)::int AS product_pins_count
        FROM board_pins p
        LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = p.pin_id
      )
      SELECT * FROM board_kpi_agg;
    `;
    const r = Array.isArray(rows) ? rows[0] : null;
    if (!r) return null;
    const indexedPins = Number(r.indexed_pins || 0);
    const rawTotalSaves = toNullableNumber(r.total_saves);
    const saveHydratedPins = r.save_hydrated_pins !== undefined
      ? Number(r.save_hydrated_pins || 0)
      : (rawTotalSaves !== null ? indexedPins : 0);
    return {
      total_pins: indexedPins,
      indexed_pins: indexedPins,
      total_saves: (hasFullSweep && saveHydratedPins > 0) ? rawTotalSaves : null,
      winning_pins_count: Number(r.winning_pins_count || 0),
      product_pins_count: Number(r.product_pins_count || 0)
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return null;
  }
}

export async function handleCreatorBoardPinsRequest(request, runCachedCreatorRead) {
  const { sql, workspaceId, searchParams } = request.paeApi;
  const boardId = String(request.params?.boardId || '').trim();
  if (!boardId) return jsonResponse({ success: false, error: 'boardId is required' }, 400);
  const numericWid = resolveEffectiveWorkspaceId(workspaceId);
  const resTarget = resolveCreatorTarget(null, searchParams);
  if (!resTarget.ok) return jsonResponse(resTarget.payload, resTarget.status);
  let owned = null;
  if (resTarget.target !== '') {
    const own = await checkCreatorOwnership(sql, resTarget, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    owned = own.owned;
  } else if (typeof sql === 'function') {
    const [row] = await sql`
      SELECT cb.competitor_id, cp.username
      FROM competitor_boards cb
      JOIN competitor_profiles cp ON cp.id = cb.competitor_id
      WHERE cb.board_id = ${boardId} AND ${workspaceOwnsCreatorSql(sql, numericWid, 'cp')}
      ORDER BY cb.id ASC
      LIMIT 1;
    `;
    if (!row?.competitor_id) return jsonResponse({ success: false, error: 'Board not found in current workspace' }, 404);
    const own = await checkCreatorOwnership(sql, { ok: true, target: Number(row.competitor_id), competitorId: Number(row.competitor_id), username: row.username || '' }, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    owned = own.owned;
  }
  if (!owned) return jsonResponse({ success: false, error: 'Board not found in current workspace' }, 404);
  const hasFullSweep = owned.hasFullSweep === true;
  const { limit, page, offset } = resolveAllPinsPageAndOffset(searchParams, 10, 100);
  const parsed = parseCreatorAllPinsQueryParams(searchParams, {
    workspaceId: numericWid,
    idOrUser: owned.id,
    username: owned.username || ''
  });
  const cacheParams = { ...parsed, board_id: boardId, page, limit, offset, hasFullSweep, has_full_sweep: hasFullSweep };
  return runCachedCreatorRead(searchParams, {
    cachePrefix: 'creators:board-pins',
    cacheParams,
    fetcher: async () => {
      const [listData, boardKpis] = await Promise.all([
        listCompetitorAccountPins(sql, owned.id, { ...cacheParams, prefetchedProfile: owned.profile || null }),
        queryBoardPinKpis(sql, {
          competitorId: owned.id,
          workspaceId: numericWid,
          hasFullSweep,
          normCreator: owned.username || '',
          boardId,
          boardName: parsed.board
        })
      ]);
      const pinsCount = Array.isArray(listData?.pins) ? listData.pins.length : 0;
      const total = Number(listData?.total || 0);
      return {
        ...listData,
        board_id: boardId,
        offset,
        has_more: (offset + pinsCount) < total,
        board_kpis: boardKpis || { total_pins: total, indexed_pins: total, total_saves: null, winning_pins_count: 0, product_pins_count: 0 }
      };
    },
    resolveErrorStatus: () => 500
  });
}
