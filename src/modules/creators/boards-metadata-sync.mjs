/**
 * src/modules/creators/boards-metadata-sync.mjs
 *
 * Layer 4 — Zero-Cookie Competitor Boards Metadata & Daily Delta Sync (Safeguard 3).
 * Uses `BoardsResource/get` strictly zero-cookie with zero writes to `competitor_board_pins`:
 * - 20-page cap on initial baseline (`boards_baseline_indexed_at IS NULL`, `is_new_board = FALSE`)
 * - 4-page cap on subsequent daily delta syncs (`is_new_board = TRUE` on brand-new boards)
 * - Leaves unswept `total_saves`, `total_repins`, and `*_gain_last_sweep` strictly `NULL`
 * - Preserves `GREATEST(COALESCE(total_boards, 0), fetchedCount)` floor on `competitor_profiles`
 */

import { toIsoOrNull } from '../../utils.mjs';
import { runInTx } from '../../db/client.mjs';
import { fetchBoardsResource } from '../../core/pinterest/creators-boards.mjs';
import { normalizePinterestUsername, decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl, decodeWireBoardVase } from '../../domain/wire-sanitizer.mjs';
import { lookupCreatorNonBusinessCacheBatch } from '../workspaces/creator-metrics-due-sql.mjs';
import { upsertCompetitorBoardsBatchTx } from './boards-upsert-sql.mjs';

const BASELINE_MAX_PAGES = 20;
const DELTA_MAX_PAGES = 4;

const toNonNegInt = (val) => (Number.isFinite(Number(val)) ? Math.max(0, Math.trunc(Number(val))) : 0);

function sanitizeBoardUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s.startsWith('/') ? s.slice(0, 500) : (sanitizeDestinationUrl(s) || '');
}

function buildBoardMetadataRecord(rawBoard, isNewOnInsert) {
  if (!rawBoard || typeof rawBoard !== 'object') return null;
  const boardId = String(rawBoard.board_id || rawBoard.id || '').trim();
  if (!boardId) return null;
  const rawMeta = (rawBoard.metadata && typeof rawBoard.metadata === 'object' && !Array.isArray(rawBoard.metadata)) ? rawBoard.metadata : {};
  const rawName = decodeHtmlEntities(String(rawBoard.name || 'Untitled Board').trim()) || 'Untitled Board';
  const sectionCount = toNonNegInt(rawBoard.section_count ?? rawMeta.section_count);
  const rawCover = rawBoard.image_cover_url || rawBoard.cover_url || rawMeta.image_cover_url || rawMeta.cover_url || '';
  const coverUrl = sanitizeHttpUrl(rawCover, { allowRelative: false }) || null;
  const rawVase = Array.isArray(rawBoard.board_vase) && rawBoard.board_vase.length > 0
    ? rawBoard.board_vase : (Array.isArray(rawMeta.board_vase) ? rawMeta.board_vase : []);
  return {
    board_id: boardId.slice(0, 64), name: rawName.slice(0, 255), url: sanitizeBoardUrl(rawBoard.url),
    pin_count: toNonNegInt(rawBoard.pin_count), follower_count: toNonNegInt(rawBoard.follower_count),
    section_count: sectionCount, last_pinned_at: toIsoOrNull(rawBoard.last_pinned_at),
    board_created_at: toIsoOrNull(rawBoard.created_at || rawBoard.board_created_at), is_new_board: Boolean(isNewOnInsert),
    metadata: {
      description: decodeHtmlEntities(String(rawBoard.description || rawMeta.description || '')),
      image_cover_url: coverUrl, section_count: sectionCount,
      is_collaborative: Boolean(rawBoard.is_collaborative ?? rawMeta.is_collaborative),
      is_group_board: Boolean(rawBoard.is_group_board ?? rawMeta.is_group_board),
      privacy: rawBoard.privacy || rawMeta.privacy || 'public',
      owner_username: rawBoard.owner_username ?? rawMeta.owner_username ?? null,
      collaborator_count: toNonNegInt(rawBoard.collaborator_count ?? rawMeta.collaborator_count),
      board_vase: decodeWireBoardVase(rawVase)
    }
  };
}

export async function syncCompetitorBoardsMetadata(
  sql,
  {
    competitorId = null, username = '', maxPages = null, isBaseline = undefined, autoCreate = false,
    fetchBoardsResourceFn = fetchBoardsResource, signal = null,
    dispatcher = undefined, timeoutMs = undefined, circuitBreaker = undefined
  } = {}
) {
  if (!sql) return { ok: false, error: 'missing_sql', fetched_count: 0, synced_count: 0 };

  let numericId = Number.isInteger(Number(competitorId)) && Number(competitorId) > 0 ? Number(competitorId) : null;
  let cleanUser = normalizePinterestUsername(username);
  let effectiveIsBaseline = typeof isBaseline === 'boolean' ? isBaseline : null;

  if (!numericId || !cleanUser || effectiveIsBaseline === null) {
    let [profile] = numericId
      ? await sql`SELECT id, username, profile_status, boards_baseline_indexed_at FROM competitor_profiles WHERE id = ${numericId} LIMIT 1;`
      : (cleanUser
        ? await sql`SELECT id, username, profile_status, boards_baseline_indexed_at FROM competitor_profiles WHERE username = ${cleanUser} LIMIT 1;`
        : []);
    if (String(profile?.profile_status || '').toLowerCase() === 'personal') {
      return { ok: false, error: 'personal_account_not_eligible', is_personal_account: true, fetched_count: 0, synced_count: 0 };
    }
    if (!profile?.id && autoCreate && cleanUser) {
      const nonBiz = await lookupCreatorNonBusinessCacheBatch(sql, [cleanUser]);
      const cached = nonBiz.get(cleanUser);
      if (cached && (String(cached.classification || '').toLowerCase() === 'personal' || cached.is_personal_account === true)) {
        return { ok: false, error: 'personal_account_not_eligible', is_personal_account: true, fetched_count: 0, synced_count: 0 };
      }
      [profile] = await sql`
        INSERT INTO competitor_profiles (username, display_name, profile_status, updated_at)
        VALUES (${cleanUser}, ${cleanUser}, 'active', NOW())
        ON CONFLICT (username) DO UPDATE SET updated_at = NOW()
        RETURNING id, username, profile_status, boards_baseline_indexed_at;
      `;
    }
    if (!profile?.id) return { ok: false, error: 'competitor_not_found', fetched_count: 0, synced_count: 0 };
    numericId = Number(profile.id);
    cleanUser = cleanUser || normalizePinterestUsername(profile.username);
    if (effectiveIsBaseline === null) effectiveIsBaseline = !profile.boards_baseline_indexed_at;
  }

  if (!cleanUser) return { ok: false, error: 'invalid_username', fetched_count: 0, synced_count: 0 };

  const defaultCap = effectiveIsBaseline ? BASELINE_MAX_PAGES : DELTA_MAX_PAGES;
  const parsedCap = (maxPages !== null && maxPages !== undefined && Number.isFinite(Number(maxPages)) && Number(maxPages) > 0) ? Math.trunc(Number(maxPages)) : defaultCap;
  const effectiveMaxPages = Math.max(1, Math.min(45, parsedCap));
  const res = await fetchBoardsResourceFn(cleanUser, '', effectiveMaxPages, {
    ...(signal ? { signal } : {}), ...(dispatcher !== undefined ? { dispatcher } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(circuitBreaker !== undefined ? { circuitBreaker } : {})
  });
  if (!res?.ok) {
    return {
      ok: false, competitor_id: numericId, username: cleanUser, is_baseline: effectiveIsBaseline, max_pages: effectiveMaxPages,
      rate_limited: Boolean(res?.rate_limited), status: res?.status ?? null, error: res?.error || 'boards_resource_failed', fetched_count: 0, synced_count: 0
    };
  }

  const isNewOnInsert = !effectiveIsBaseline;
  const dedupedMap = new Map();
  const authenticNames = [];
  for (const rawBoard of (Array.isArray(res.boards) ? res.boards : [])) {
    const rec = buildBoardMetadataRecord(rawBoard, isNewOnInsert);
    if (!rec) continue;
    dedupedMap.set(rec.board_id, rec);
    if (!rec.board_id.startsWith('cb-') && rec.name) authenticNames.push(rec.name.trim().toLowerCase());
  }
  const dedupedRecords = Array.from(dedupedMap.values()).sort((a, b) => a.board_id.localeCompare(b.board_id));
  const fetchedCount = dedupedRecords.length;
  let syncedCount = 0, newBoardsCount = 0;

  await runInTx(sql, async (tx) => {
    if (authenticNames.length > 0) {
      await tx`DELETE FROM competitor_boards WHERE competitor_id = ${numericId} AND board_id LIKE 'cb-%' AND LOWER(TRIM(name)) = ANY(${authenticNames});`;
    }
    const upsertRes = await upsertCompetitorBoardsBatchTx(tx, numericId, dedupedRecords, {
      includeMetadata: true,
      includeIsNewBoard: true
    });
    syncedCount = upsertRes.syncedCount;
    newBoardsCount = upsertRes.newBoardsCount;
    await tx`
      UPDATE competitor_profiles
      SET total_boards = GREATEST(COALESCE(total_boards, 0), ${fetchedCount}, (SELECT COUNT(DISTINCT LOWER(TRIM(name)))::int FROM competitor_boards WHERE competitor_id = ${numericId})),
          boards_baseline_indexed_at = COALESCE(boards_baseline_indexed_at, NOW()), boards_last_synced_at = NOW(), updated_at = NOW()
      WHERE id = ${numericId};
    `;
  });

  return {
    ok: true, competitor_id: numericId, username: cleanUser, is_baseline: effectiveIsBaseline,
    max_pages: effectiveMaxPages, fetched_count: fetchedCount, synced_count: syncedCount,
    new_boards_count: newBoardsCount
  };
}
