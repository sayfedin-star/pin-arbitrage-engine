/**
 * src/modules/creators/boards-service.mjs
 *
 * Layer 3 — Zero-Cookie Weekly Board Intelligence & Bounded Semaphore(8) Fan-out Facade.
 */

import { chunkArray } from '../../utils.mjs';
import { fetchBoardsResource } from '../../core/pinterest/index.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { decodeWireBoardVase, decodeWireTextOnce, isWireDecoded, markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { lookupCreatorNonBusinessCacheBatch } from '../fanout/creator-metrics-due-sql.mjs';
import { getCompetitorBoards, recomputeBoardTotalsAndGains } from './boards-read-and-detail.mjs';
import { getOrSyncBoardDetail } from './boards-detail.mjs';
import {
  syncCompetitorBoardPins,
  syncAllCompetitorBoardPins as runAllCompetitorBoardPins
} from './boards-pins-sync.mjs';

export { getCompetitorBoards, getOrSyncBoardDetail, recomputeBoardTotalsAndGains, syncCompetitorBoardPins };

/**
 * Sync boards for a creator from zero-cookie Pinterest `BoardsResource`.
 * Persists authentic `board_created_at` (never `NOW()`) and `section_count`.
 */
export async function syncCompetitorBoards(sql, competitorId, username, cookie = '', options = {}) {
  const opts = (typeof cookie === 'object' && cookie !== null) ? cookie : (typeof options === 'object' && options !== null ? options : {});
  let cleanUsername = normalizePinterestUsername(username);
  const rawCompIdStr = String(competitorId ?? '').trim().replace(/^serp_/i, '');
  let numericId = /^\d+$/.test(rawCompIdStr) ? parseInt(rawCompIdStr, 10) : NaN;

  if (!isNaN(numericId)) {
    const [c] = await sql`SELECT id, username FROM competitor_profiles WHERE id = ${numericId} LIMIT 1;`;
    if (!c?.id) {
      throw new Error('Valid competitorId or username is required to sync boards');
    }
    if (cleanUsername && normalizePinterestUsername(c.username) !== cleanUsername) {
      throw new Error('competitor_id and username refer to different creators.');
    }
    numericId = c.id;
    cleanUsername = normalizePinterestUsername(c.username) || cleanUsername;
  } else if (cleanUsername) {
    const [c] = await sql`SELECT id, username FROM competitor_profiles WHERE LOWER(username) = ${cleanUsername} LIMIT 1;`;
    if (c?.id) { numericId = c.id; cleanUsername = c.username; }
  }

  if (cleanUsername && isNaN(numericId) && (opts.autoCreate || opts.generateIfEmpty)) {
    const nonBiz = await lookupCreatorNonBusinessCacheBatch(sql, [cleanUsername]);
    const cached = nonBiz.get(cleanUsername);
    if (cached && (String(cached.classification || '').toLowerCase() === 'personal' || cached.is_personal_account === true)) {
      throw Object.assign(new Error(`@${cleanUsername} is a Pinterest Personal Account lacking business reach metrics.`), { status: 422, statusCode: 422, code: 'PERSONAL_ACCOUNT_NOT_ELIGIBLE' });
    }
    const [c] = await sql`
      INSERT INTO competitor_profiles (username, display_name, profile_status, updated_at)
      VALUES (${cleanUsername}, ${cleanUsername}, 'active', NOW())
      ON CONFLICT (username) DO UPDATE SET updated_at = NOW()
      RETURNING id, username;
    `;
    if (c?.id) { numericId = c.id; cleanUsername = c.username; }
  }

  if (isNaN(numericId) || !cleanUsername) {
    throw new Error('Valid competitorId or username is required to sync boards');
  }

  const fetchBoardsFn = typeof opts.fetchBoardsResource === 'function' ? opts.fetchBoardsResource : fetchBoardsResource;
  const res = await fetchBoardsFn(cleanUsername, '', opts.maxPages || 45, { rawText: true });
  if (!res.ok || !Array.isArray(res.boards)) {
    return { ok: false, error: res.error || 'Failed to fetch boards from Pinterest' };
  }

  const records = [];
  const authenticNames = [];

  for (const b of res.boards) {
    const boardId = String(b.board_id || '').trim();
    if (!boardId || boardId === 'undefined') continue;
    let lastPinnedDate = null;
    if (b.last_pinned_at) {
      const d = new Date(b.last_pinned_at);
      if (!isNaN(d.getTime())) lastPinnedDate = d.toISOString();
    }
    let boardCreatedAt = null;
    const rawCreated = b.board_created_at || b.created_at;
    if (rawCreated) {
      const cd = new Date(rawCreated);
      if (!isNaN(cd.getTime())) boardCreatedAt = cd.toISOString();
    }
    const sectionCount = Math.max(0, Number(b.section_count ?? b.metadata?.section_count ?? 0) || 0);
    const rawBoardName = String(b.name || 'Untitled Board').slice(0, 255);
    const rawBoardDesc = String(b.description || b.metadata?.description || '');
    const rawVase = Array.isArray(b.board_vase) && b.board_vase.length > 0 ? b.board_vase : (Array.isArray(b.metadata?.board_vase) ? b.metadata.board_vase : []);
    const storedVase = decodeWireBoardVase(rawVase, 0, { decodeText: false });

    const metadataObj = {
      image_cover_url: b.image_cover_url || b.metadata?.image_cover_url || null,
      board_vase: storedVase,
      description: rawBoardDesc,
      section_count: sectionCount,
      privacy: b.metadata?.privacy || 'public',
      is_collaborative: Boolean(b.is_collaborative || b.metadata?.is_collaborative),
      is_group_board: Boolean(b.is_group_board || b.metadata?.is_group_board),
      owner_username: b.owner_username || b.metadata?.owner_username || null,
      collaborator_count: Number(b.collaborator_count || b.metadata?.collaborator_count || 0)
    };
    records.push({
      board_id: boardId,
      name: rawBoardName,
      url: b.url || '',
      pin_count: Number(b.pin_count) || 0,
      follower_count: Number(b.follower_count) || 0,
      section_count: sectionCount,
      last_pinned_at: lastPinnedDate,
      board_created_at: boardCreatedAt,
      metadata: metadataObj
    });
    if (!boardId.startsWith('cb-') && rawBoardName) {
      authenticNames.push(rawBoardName.trim().toLowerCase());
    }
  }

  const dedupedRecordsMap = new Map();
  for (const rec of records) {
    if (rec?.board_id) dedupedRecordsMap.set(String(rec.board_id), rec);
  }
  const dedupedRecords = Array.from(dedupedRecordsMap.values()).sort((a, b) => String(a.board_id).localeCompare(String(b.board_id)));

  let syncedCount = 0;
  await runInTx(sql, async (tx) => {
    if (authenticNames.length > 0) {
      await tx`
        DELETE FROM competitor_boards
        WHERE competitor_id = ${numericId}
          AND board_id LIKE 'cb-%'
          AND LOWER(TRIM(name)) = ANY(${authenticNames});
      `;
    }

    for (const chunk of chunkArray(dedupedRecords, 200)) {
      const inserted = await tx`
        INSERT INTO competitor_boards (
          competitor_id, board_id, name, url, pin_count, follower_count,
          section_count, last_pinned_at, board_created_at, last_metadata_synced_at,
          metadata, created_at, updated_at
        )
        SELECT
          ${numericId}, x.board_id, x.name, x.url,
          COALESCE(x.pin_count, 0), COALESCE(x.follower_count, 0),
          COALESCE(x.section_count, 0), x.last_pinned_at, x.board_created_at, NOW(),
          COALESCE(x.metadata, '{}'::jsonb), COALESCE(x.board_created_at, NOW()), NOW()
        FROM jsonb_to_recordset(${jsonbParam(tx, chunk)}) AS x(
          board_id VARCHAR(64), name VARCHAR(255), url TEXT, pin_count INT, follower_count INT,
          section_count INT, last_pinned_at TIMESTAMPTZ, board_created_at TIMESTAMPTZ, metadata JSONB
        )
        ON CONFLICT (competitor_id, board_id) DO UPDATE SET
          name = EXCLUDED.name,
          url = EXCLUDED.url,
          prev_pin_count = CASE
            WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
            THEN competitor_boards.pin_count
            ELSE COALESCE(competitor_boards.prev_pin_count, competitor_boards.pin_count)
          END,
          pin_count_delta = CASE
            WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
            THEN EXCLUDED.pin_count - COALESCE(competitor_boards.pin_count, 0)
            WHEN competitor_boards.prev_pin_count IS NOT NULL THEN EXCLUDED.pin_count - competitor_boards.prev_pin_count
            ELSE COALESCE(competitor_boards.pin_count_delta, 0) + (EXCLUDED.pin_count - COALESCE(competitor_boards.pin_count, 0))
          END,
          follower_count_delta = CASE
            WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
            THEN EXCLUDED.follower_count - COALESCE(competitor_boards.follower_count, 0)
            ELSE COALESCE(competitor_boards.follower_count_delta, 0) + (EXCLUDED.follower_count - COALESCE(competitor_boards.follower_count, 0))
          END,
          section_count_delta = CASE
            WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
            THEN EXCLUDED.section_count - COALESCE(competitor_boards.section_count, 0)
            ELSE COALESCE(competitor_boards.section_count_delta, 0) + (EXCLUDED.section_count - COALESCE(competitor_boards.section_count, 0))
          END,
          prev_last_pinned_at = CASE
            WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
            THEN competitor_boards.last_pinned_at
            ELSE competitor_boards.prev_last_pinned_at
          END,
          pin_count = EXCLUDED.pin_count,
          follower_count = EXCLUDED.follower_count,
          section_count = EXCLUDED.section_count,
          last_pinned_at = COALESCE(EXCLUDED.last_pinned_at, competitor_boards.last_pinned_at),
          board_created_at = COALESCE(EXCLUDED.board_created_at, competitor_boards.board_created_at),
          is_new_board = CASE
            WHEN competitor_boards.last_metadata_synced_at IS NULL OR (competitor_boards.last_metadata_synced_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
            THEN FALSE
            ELSE COALESCE(competitor_boards.is_new_board, FALSE)
          END,
          last_metadata_synced_at = NOW(),
          metadata = (CASE WHEN jsonb_typeof(competitor_boards.metadata) = 'object' THEN competitor_boards.metadata ELSE '{}'::jsonb END)
            || jsonb_strip_nulls(EXCLUDED.metadata),
          updated_at = NOW()
        RETURNING id;
      `;
      syncedCount += Array.isArray(inserted) ? inserted.length : 0;
    }

    await tx`
      UPDATE competitor_profiles
      SET total_boards = GREATEST(
            COALESCE(total_boards, 0),
            ${dedupedRecords.length},
            (SELECT count(DISTINCT LOWER(TRIM(name)))::int FROM competitor_boards WHERE competitor_id = ${numericId})
          ),
          boards_baseline_indexed_at = COALESCE(boards_baseline_indexed_at, NOW()),
          boards_last_synced_at = NOW(),
          updated_at = NOW()
      WHERE id = ${numericId};
    `;
  });

  const wireBoards = res.boards.map((b) => {
    if (!b || typeof b !== 'object') return b;
    const bDec = isWireDecoded(b);
    const bMeta = b.metadata && typeof b.metadata === 'object' && !Array.isArray(b.metadata) ? b.metadata : null;
    return markWireDecoded({
      ...b,
      name: decodeWireTextOnce(b.name || 'Untitled Board', bDec),
      description: decodeWireTextOnce(b.description || '', bDec),
      board_vase: decodeWireBoardVase(b.board_vase || []),
      ...(bMeta ? {
        metadata: markWireDecoded({
          ...bMeta,
          description: decodeWireTextOnce(bMeta.description || '', isWireDecoded(bMeta)),
          board_vase: decodeWireBoardVase(bMeta.board_vase || [])
        })
      } : {})
    });
  });

  return { ok: true, synced: syncedCount, synced_boards_count: syncedCount, boards: wireBoards };
}

/**
 * Orchestrates bounded `new Semaphore(8)` zero-cookie board fan-out across ALL creator boards.
 */
export async function syncAllCompetitorBoardPins(sql, competitorId, username, options = {}) {
  return await runAllCompetitorBoardPins(sql, competitorId, username, {
    ...options,
    syncBoardsFn: syncCompetitorBoards
  });
}
