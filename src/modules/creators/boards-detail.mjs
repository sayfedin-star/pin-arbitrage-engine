/**
 * src/modules/creators/boards-detail.mjs
 *
 * Layer 3 helper for single-board detail read & live unauth detail sync (`getOrSyncBoardDetail`).
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { fetchBoardDetailUnauth } from '../../core/pinterest/index.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { decodeHtmlEntities, normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { clampPgInt4, clampPgVarchar, toSafePgIsoTimestamp } from '../../domain/pg-payload-guards.mjs';
import { decodeWireBoardVase } from '../../domain/wire-sanitizer.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { computeBoardAgeDays } from './creator-detail-helpers.mjs';
import { creatorHasFullSweepModeSql } from './creator-velocity-anchor-sql.mjs';
import { sanitizeBoardUrl, sanitizeBoardCoverUrl } from './boards-read-helpers.mjs';

/**
 * Retrieve board details with authentic algorithmic board_vase (Related Interests).
 */
export async function getOrSyncBoardDetail(sql, username, boardNameOrSlug, options = {}) {
  const cleanUsername = normalizePinterestUsername(username);
  if (!cleanUsername) throw new Error('username is required');
  const rawBoard = String(boardNameOrSlug || '').trim();
  if (!rawBoard) throw new Error('board is required');
  const decodedBoardArg = decodeHtmlEntities(rawBoard).trim();

  const forceRefresh = options?.forceRefresh === true || options?.refresh === true;
  const readOnly = options?.readOnly === true;
  const isZeroCookiePreview = options?.preview === true || options?.zeroCookiePreview === true;
  const allowScrape = !readOnly && (options?.allowScrape === true || forceRefresh);
  const wid = parsePositiveWorkspaceId(options?.workspaceId ?? options?.workspace_id);

  if (options?.hasFullSweep === false && !isZeroCookiePreview) {
    const err = new Error('Full Sweep mode is required to access scraped board details.');
    err.status = 403;
    err.statusCode = 403;
    err.code = 'FULL_SWEEP_REQUIRED';
    throw err;
  }

  let competitorId = null;
  let hasFullSweep = options?.hasFullSweep === true;
  const profRows = wid !== null && typeof options?.hasFullSweep !== 'boolean'
    ? await sql`SELECT cp.id, cp.username, ${creatorHasFullSweepModeSql(sql, wid, 'cp')} AS has_full_sweep FROM competitor_profiles cp WHERE cp.username = ${cleanUsername} LIMIT 1;`
    : await sql`SELECT id, username FROM competitor_profiles WHERE username = ${cleanUsername} LIMIT 1;`;
  const c = Array.isArray(profRows) ? profRows[0] : null;
  if (c?.id) competitorId = c.id;
  if (wid !== null && typeof options?.hasFullSweep !== 'boolean') {
    hasFullSweep = Boolean(c?.has_full_sweep);
  }

  if (wid !== null && !hasFullSweep && !isZeroCookiePreview) {
    const err = new Error('Full Sweep mode is required to access scraped board details.');
    err.status = 403;
    err.statusCode = 403;
    err.code = 'FULL_SWEEP_REQUIRED';
    throw err;
  }

  let existingBoard = null;
  if (competitorId) {
    const rows = await sql`
      SELECT * FROM competitor_boards
      WHERE competitor_id = ${competitorId}
        AND (
          board_id = ${rawBoard} OR
          LOWER(TRIM(name)) = ${rawBoard.toLowerCase()} OR
          REPLACE(LOWER(TRIM(name)), ' ', '-') = REPLACE(${rawBoard.toLowerCase()}, ' ', '-') OR
          REPLACE(LOWER(TRIM(name)), '-', ' ') = REPLACE(${rawBoard.toLowerCase()}, '-', ' ') OR
          LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(name), '[^[:alnum:]]+', '-', 'g'), '^-|-$', '', 'g')) = LOWER(REGEXP_REPLACE(REGEXP_REPLACE(${rawBoard}, '[^[:alnum:]]+', '-', 'g'), '^-|-$', '', 'g')) OR
          url ILIKE ${'%' + escapeSqlWildcards(encodeURIComponent(rawBoard.toLowerCase().replace(/\s+/g, '-'))) + '%'} ESCAPE '\\' OR
          url ILIKE ${'%' + escapeSqlWildcards(rawBoard.toLowerCase().replace(/\s+/g, '-')) + '%'} ESCAPE '\\'
        )
      ORDER BY (CASE WHEN board_id NOT LIKE 'cb-%' THEN 0 ELSE 1 END) ASC, pin_count DESC NULLS LAST
      LIMIT 1;
    `;
    existingBoard = Array.isArray(rows) ? (rows[0] || null) : null;
  }

  const toNullableNum = (v) => (v === null || v === undefined || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
  const existingMeta = (typeof existingBoard?.metadata === 'object' && existingBoard?.metadata !== null) ? existingBoard.metadata : {};
  const existingVase = decodeWireBoardVase(
    Array.isArray(existingBoard?.board_vase) && existingBoard.board_vase.length > 0 ? existingBoard.board_vase : existingMeta.board_vase
  );

  const exposeSweptMetrics = !isZeroCookiePreview || hasFullSweep;
  const formatExisting = () => ({
    board_id: existingBoard.board_id,
    name: decodeHtmlEntities(toSafePrimitiveString(existingBoard.name) || rawBoard),
    url: sanitizeBoardUrl(existingBoard.url),
    pin_count: Number(existingBoard.pin_count || 0),
    follower_count: Number(existingBoard.follower_count || 0),
    section_count: Number(existingBoard.section_count ?? existingMeta.section_count ?? 0),
    total_saves: exposeSweptMetrics ? toNullableNum(existingBoard.total_saves) : null,
    total_repins: exposeSweptMetrics ? toNullableNum(existingBoard.total_repins) : null,
    saves_gain_last_sweep: exposeSweptMetrics ? toNullableNum(existingBoard.saves_gain_last_sweep) : null,
    repins_gain_last_sweep: exposeSweptMetrics ? toNullableNum(existingBoard.repins_gain_last_sweep) : null,
    pins_gain_last_sweep: exposeSweptMetrics ? toNullableNum(existingBoard.pins_gain_last_sweep) : null,
    last_swept_at: exposeSweptMetrics ? (existingBoard.last_swept_at || null) : null,
    image_cover_url: sanitizeBoardCoverUrl(existingBoard.image_cover_url) || sanitizeBoardCoverUrl(existingMeta.image_cover_url) || sanitizeBoardCoverUrl(existingMeta.cover_url),
    description: decodeHtmlEntities(toSafePrimitiveString(existingBoard.description) || toSafePrimitiveString(existingMeta.description)),
    board_vase: existingVase,
    last_pinned_at: existingBoard.last_pinned_at || null,
    board_created_at: existingBoard.board_created_at || null,
    board_age_days: computeBoardAgeDays(existingBoard.board_created_at || null),
    created_at: existingBoard.created_at || null
  });

  if (existingBoard && existingVase.length > 0 && !forceRefresh) return formatExisting();
  if (!allowScrape) {
    if (existingBoard) return formatExisting();
    return {
      board_id: null,
      name: decodedBoardArg,
      url: `https://www.pinterest.com/${cleanUsername}/${encodeURIComponent(decodedBoardArg.toLowerCase().replace(/\s+/g, '-'))}/`,
      pin_count: 0,
      follower_count: 0,
      section_count: 0,
      image_cover_url: null,
      description: '',
      board_vase: []
    };
  }

  let scraped = null;
  try {
    const sRes = await fetchBoardDetailUnauth(cleanUsername, rawBoard, { rawText: true });
    if (sRes?.ok) {
      const candidate = sRes.board || sRes;
      if (candidate && (candidate.board_id || candidate.name)) scraped = candidate;
    }
  } catch (err) {
    console.warn(`[getOrSyncBoardDetail] Anonymous board scrape failed for ${cleanUsername}/${rawBoard}:`, redactSecrets(err?.message || String(err)));
  }

  if (scraped) {
    const safeBoardId = clampPgVarchar(scraped.board_id, 64, { trim: true });
    const rawScrapedName = clampPgVarchar(scraped.name || rawBoard, 255, { trim: true })
      || clampPgVarchar(rawBoard, 255, { trim: true });
    const rawScrapedDesc = String(scraped.description ?? existingMeta.description ?? '');
    const rawVaseToSave = decodeWireBoardVase(scraped.board_vase || [], 0, { decodeText: false });
    const decodedName = decodeHtmlEntities(rawScrapedName);
    const decodedDesc = decodeHtmlEntities(rawScrapedDesc);
    const decodedVase = decodeWireBoardVase(rawVaseToSave);
    const safeScrapedUrl = sanitizeBoardUrl(scraped.url);
    const safeCoverUrl = sanitizeBoardCoverUrl(scraped.image_cover_url) || sanitizeBoardCoverUrl(existingMeta.image_cover_url);
    const pinCount = clampPgInt4(scraped.pin_count, { fallback: 0, min: 0 });
    const followerCount = clampPgInt4(scraped.follower_count, { fallback: 0, min: 0 });
    const sectionCount = clampPgInt4(scraped.section_count ?? existingBoard?.section_count ?? existingMeta.section_count ?? 0, { fallback: 0, min: 0 });
    const metaToSave = {
      ...(existingMeta || {}),
      image_cover_url: safeCoverUrl,
      board_vase: rawVaseToSave,
      description: rawScrapedDesc,
      section_count: sectionCount
    };

    const safeBoardCreatedAt = toSafePgIsoTimestamp(scraped.board_created_at)
      ?? toSafePgIsoTimestamp(scraped.created_at)
      ?? toSafePgIsoTimestamp(existingBoard?.board_created_at);

    if (competitorId && safeBoardId) {
      try {
        await runInTx(sql, async (tx) => {
          if (!safeBoardId.startsWith('cb-')) {
            await tx`
              DELETE FROM competitor_boards
              WHERE competitor_id = ${competitorId}
                AND board_id LIKE 'cb-%'
                AND (
                  LOWER(TRIM(name)) = ${rawBoard.toLowerCase()} OR
                  LOWER(TRIM(name)) = LOWER(TRIM(${rawScrapedName})) OR
                  LOWER(TRIM(name)) = LOWER(TRIM(${decodedName})) OR
                  LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(name), '[^[:alnum:]]+', '-', 'g'), '^-|-$', '', 'g')) = LOWER(REGEXP_REPLACE(REGEXP_REPLACE(${rawBoard}, '[^[:alnum:]]+', '-', 'g'), '^-|-$', '', 'g'))
                );
            `;
          }

          await tx`
            INSERT INTO competitor_boards (
              competitor_id, board_id, name, url, pin_count, follower_count,
              section_count, board_created_at, metadata, created_at, updated_at
            ) VALUES (
              ${competitorId},
              ${safeBoardId},
              ${rawScrapedName},
              ${safeScrapedUrl},
              ${pinCount},
              ${followerCount},
              ${sectionCount},
              ${safeBoardCreatedAt}::timestamptz,
              ${jsonbParam(tx, metaToSave)},
              COALESCE(${safeBoardCreatedAt}::timestamptz, NOW()),
              NOW()
            )
            ON CONFLICT (competitor_id, board_id) DO UPDATE SET
              name = EXCLUDED.name,
              url = EXCLUDED.url,
              pin_count = GREATEST(competitor_boards.pin_count, EXCLUDED.pin_count),
              follower_count = EXCLUDED.follower_count,
              section_count = EXCLUDED.section_count,
              board_created_at = COALESCE(EXCLUDED.board_created_at, competitor_boards.board_created_at),
              metadata = EXCLUDED.metadata,
              updated_at = NOW();
          `;
        });
      } catch (saveErr) {
        if (isFatalPgSqlError(saveErr)) throw saveErr;
        console.warn('[getOrSyncBoardDetail] Failed to persist board to DB:', redactSecrets(saveErr?.message || String(saveErr)));
      }
    }

    return {
      board_id: safeBoardId || null,
      name: decodedName,
      url: safeScrapedUrl,
      pin_count: pinCount,
      follower_count: followerCount,
      section_count: sectionCount,
      total_saves: toNullableNum(existingBoard?.total_saves),
      total_repins: toNullableNum(existingBoard?.total_repins),
      saves_gain_last_sweep: toNullableNum(existingBoard?.saves_gain_last_sweep),
      repins_gain_last_sweep: toNullableNum(existingBoard?.repins_gain_last_sweep),
      pins_gain_last_sweep: toNullableNum(existingBoard?.pins_gain_last_sweep),
      last_swept_at: existingBoard?.last_swept_at || null,
      image_cover_url: safeCoverUrl,
      description: decodedDesc,
      board_vase: decodedVase,
      board_order_modified_at: scraped.board_order_modified_at || null,
      board_created_at: safeBoardCreatedAt,
      board_age_days: computeBoardAgeDays(safeBoardCreatedAt),
      created_at: safeBoardCreatedAt
    };
  }

  if (existingBoard) return formatExisting();

  return {
    board_id: null,
    name: decodedBoardArg,
    url: `https://www.pinterest.com/${cleanUsername}/${encodeURIComponent(decodedBoardArg.toLowerCase().replace(/\s+/g, '-'))}/`,
    pin_count: 0,
    follower_count: 0,
    section_count: 0,
    image_cover_url: null,
    description: '',
    board_vase: []
  };
}
