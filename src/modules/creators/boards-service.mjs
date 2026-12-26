/**
 * src/modules/creators/boards-service.mjs
 *
 * Layer 3 — Zero-Cookie Weekly Board Intelligence & Bounded Semaphore(8) Fan-out Facade.
 */

import { fetchBoardsResource } from '../../core/pinterest/index.mjs';
import { runInTx } from '../../db/client.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { decodeWireBoardVase, decodeWireTextOnce, isWireDecoded, markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { lookupCreatorNonBusinessCacheBatch } from '../workspaces/creator-metrics-due-sql.mjs';
import { upsertCompetitorBoardsBatchTx } from './boards-upsert-sql.mjs';
import { getCompetitorBoards } from './boards-read-and-detail.mjs';
import { getOrSyncBoardDetail } from './boards-detail.mjs';
import {
  syncCompetitorBoardPins,
  syncAllCompetitorBoardPins as runAllCompetitorBoardPins
} from './boards-pins-sync.mjs';

export { getCompetitorBoards, getOrSyncBoardDetail, syncCompetitorBoardPins };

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
    const [c] = await sql`SELECT id, username FROM competitor_profiles WHERE username = ${cleanUsername} LIMIT 1;`;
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

    const upsertRes = await upsertCompetitorBoardsBatchTx(tx, numericId, dedupedRecords, {
      includeMetadata: true,
      includeIsNewBoard: false
    });
    syncedCount = upsertRes.syncedCount;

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
