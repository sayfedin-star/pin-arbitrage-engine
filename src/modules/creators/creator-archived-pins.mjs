/**
 * src/modules/creators/creator-archived-pins.mjs
 *
 * Layer 4 — Archived creator pins list with filtering, sorting, stage classification,
 * `idx_ump_creator_clean` alignment, and L0 `decodeHtmlEntities`.
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizeDestinationUrl, sanitizeWireAnnotations } from '../../domain/wire-sanitizer.mjs';
import { computePinStage } from './creator-pins-list.mjs';

function sanitizeExternalPinUrl(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  if (s.startsWith('/') && !s.startsWith('//')) return '';
  return sanitizeDestinationUrl(s);
}

/**
 * List archived pins with filtering, topic matching, search, and sorting.
 */
export async function listArchivedPins(sql, {
  search = '',
  topic = '',
  board = '',
  stage = '',
  minSaves = 0,
  maxSaves = null,
  account = '',
  changedOnly = false,
  sortBy = 'saves',
  order = 'desc',
  limit = 50,
  offset = 0,
  workspaceId = null,
  workspace_id = null
} = {}) {
  const minNum = Math.max(0, isNaN(Number(minSaves)) ? 0 : Number(minSaves));
  const maxNum = (maxSaves !== null && !isNaN(Number(maxSaves))) ? Number(maxSaves) : null;
  const lim = Math.max(1, Math.min(isNaN(Number(limit)) ? 50 : Number(limit), 1000));
  const off = Math.max(0, isNaN(Number(offset)) ? 0 : Number(offset));
  const cleanSearch = (search && typeof search === 'string' && search.trim()) ? escapeSqlWildcards(search.toLowerCase().trim()) : null;
  const searchPattern = cleanSearch ? `%${cleanSearch}%` : null;
  const cleanTopic = (topic && typeof topic === 'string' && topic.trim()) ? escapeSqlWildcards(topic.toLowerCase().trim()) : null;
  const topicPattern = cleanTopic ? `%${cleanTopic}%` : null;
  const exactCleanAccount = (account && typeof account === 'string' && account.trim())
    ? account.trim().toLowerCase().replace(/^@+/, '').trim()
    : null;
  const cleanBoard = (board && typeof board === 'string' && board.trim()) ? escapeSqlWildcards(board.toLowerCase().trim()) : null;
  const boardPattern = cleanBoard ? `%${cleanBoard}%` : null;
  const isAsc = String(order).toLowerCase() === 'asc';
  const rawWid = workspaceId ?? workspace_id ?? null;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;
  const scopeWid = wid;

  const stageFilter = stage ? String(stage).trim().toUpperCase() : null;
  const filterChangedOnly = Boolean(changedOnly);

  let sortColumn = 'save_count';
  if (sortBy === 'velocity' || sortBy === 'delta_saves') sortColumn = 'daily_save_velocity';
  else if (sortBy === 'created_at' || sortBy === 'date' || sortBy === 'newest') sortColumn = 'created_at_pinterest';
  else if (sortBy === 'repins') sortColumn = 'repin_count';
  else if (sortBy === 'comments') sortColumn = 'comment_count';
  else if (sortBy === 'shares' || sortBy === 'share_count') sortColumn = 'share_count';

  const [rows, [countRow]] = await Promise.all([
    sql`
      SELECT
        pin_id,
        creator_username AS account_username,
        title,
        description,
        board_name,
        clean_domain AS domain,
        destination_url AS link,
        image_url,
        dominant_color,
        save_count AS saves,
        repin_count AS repins,
        comment_count AS comments,
        share_count,
        daily_save_velocity AS velocity,
        delta_saves_24h,
        delta_repins_24h,
        daily_repin_velocity,
        gains_5d,
        gains_7d,
        gains_10d,
        gains_15d,
        visual_annotations AS annotations,
        is_video,
        is_product,
        created_at_pinterest,
        first_discovered_at AS first_seen_at,
        updated_at AS last_updated_at
      FROM universal_master_pins ump
      WHERE (COALESCE(save_count, 0) >= ${minNum})
        AND (${maxNum}::bigint IS NULL OR COALESCE(save_count, 0) <= ${maxNum})
        AND (${searchPattern}::text IS NULL OR (
          COALESCE(LOWER(title), '') LIKE ${searchPattern} ESCAPE '\\' OR
          COALESCE(LOWER(description), '') LIKE ${searchPattern} ESCAPE '\\' OR
          COALESCE(LOWER(board_name), '') LIKE ${searchPattern} ESCAPE '\\' OR
          COALESCE(ump.pin_id, '') LIKE ${searchPattern} ESCAPE '\\'
        ))
        AND (${boardPattern}::text IS NULL OR COALESCE(LOWER(board_name), '') LIKE ${boardPattern} ESCAPE '\\')
        AND (${topicPattern}::text IS NULL OR (
          COALESCE(LOWER(board_name), '') LIKE ${topicPattern} ESCAPE '\\' OR
          COALESCE(LOWER(title), '') LIKE ${topicPattern} ESCAPE '\\' OR
          EXISTS (
            SELECT 1
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(visual_annotations) = 'array' THEN visual_annotations ELSE '[]'::jsonb END) AS elem
            WHERE (
              (jsonb_typeof(elem) = 'object' AND LOWER(elem->>'name') LIKE ${topicPattern} ESCAPE '\\')
              OR (jsonb_typeof(elem) = 'string' AND LOWER(elem #>> '{}') LIKE ${topicPattern} ESCAPE '\\')
            )
          )
        ))
        AND (
          ${exactCleanAccount}::text IS NULL
          OR LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${exactCleanAccount}
          OR EXISTS (SELECT 1 FROM competitor_board_pins cbp JOIN competitor_profiles cp_acc ON cp_acc.id = cbp.competitor_id WHERE cbp.pin_id = ump.pin_id AND LOWER(cp_acc.username) = ${exactCleanAccount})
        )
        AND (
          ${stageFilter}::text IS NULL OR
          (${stageFilter} = 'DORMANT' AND COALESCE(daily_save_velocity, 0) < 0.5) OR
          (${stageFilter} = 'COOLING' AND COALESCE(daily_save_velocity, 0) >= 0.5 AND COALESCE(daily_save_velocity, 0) < 2.0 AND (COALESCE(created_at_pinterest, first_discovered_at) < NOW() - INTERVAL '14 days' OR COALESCE(created_at_pinterest, first_discovered_at) IS NULL)) OR
          (${stageFilter} = 'NEW' AND COALESCE(daily_save_velocity, 0) >= 0.5 AND COALESCE(created_at_pinterest, first_discovered_at) >= NOW() - INTERVAL '14 days') OR
          (${stageFilter} = 'GROWING' AND COALESCE(daily_save_velocity, 0) >= 10.0 AND (COALESCE(created_at_pinterest, first_discovered_at) < NOW() - INTERVAL '14 days' OR COALESCE(created_at_pinterest, first_discovered_at) IS NULL)) OR
          (${stageFilter} = 'MATURE' AND COALESCE(daily_save_velocity, 0) >= 2.0 AND COALESCE(daily_save_velocity, 0) < 10.0 AND (COALESCE(created_at_pinterest, first_discovered_at) < NOW() - INTERVAL '14 days' OR COALESCE(created_at_pinterest, first_discovered_at) IS NULL))
        )
        AND (NOT ${filterChangedOnly} OR COALESCE(daily_save_velocity, 0) > 0)
        AND (
          ${scopeWid}::int IS NULL
          OR (${scopeWid} > 1 AND (
            EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${scopeWid} AND wctp.pin_id = ump.pin_id)
            OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = ${scopeWid} AND ww.entity_type = 'creator' AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))))
            OR EXISTS (
              SELECT 1 FROM competitor_profiles cp
              WHERE (LOWER(cp.username) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))
                OR EXISTS (SELECT 1 FROM competitor_board_pins cbp WHERE cbp.pin_id = ump.pin_id AND cbp.competitor_id = cp.id))
                AND (
                  EXISTS (SELECT 1 FROM folder_competitor_items fci JOIN keyword_folders kf ON kf.id = fci.folder_id WHERE fci.competitor_id = cp.id AND kf.workspace_id = ${scopeWid})
                  OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = ${scopeWid} AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username))
                  OR EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = cp.source_folder_id AND kf.workspace_id = ${scopeWid})
                  OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${scopeWid} AND wctp.competitor_id = cp.id)
                )
            )
          ))
          OR (${scopeWid} = 1 AND NOT EXISTS (
            SELECT 1 FROM competitor_profiles cp
            WHERE (LOWER(cp.username) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))
              OR EXISTS (SELECT 1 FROM competitor_board_pins cbp WHERE cbp.pin_id = ump.pin_id AND cbp.competitor_id = cp.id))
              AND (
                EXISTS (SELECT 1 FROM folder_competitor_items fci JOIN keyword_folders kf ON kf.id = fci.folder_id WHERE fci.competitor_id = cp.id AND kf.workspace_id <> 1)
                OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id <> 1 AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username))
                OR EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = cp.source_folder_id AND kf.workspace_id <> 1)
                OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id <> 1 AND wctp.competitor_id = cp.id)
              )
              AND NOT EXISTS (SELECT 1 FROM folder_competitor_items fci JOIN keyword_folders kf ON kf.id = fci.folder_id WHERE fci.competitor_id = cp.id AND kf.workspace_id = 1)
              AND NOT EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = 1 AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username))
              AND NOT EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = cp.source_folder_id AND kf.workspace_id = 1)
              AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = 1 AND wctp.competitor_id = cp.id)
          ) AND NOT (
            EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id <> 1 AND ww.entity_type = 'creator' AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))))
            AND NOT EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = 1 AND ww.entity_type = 'creator' AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))))
            AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = 1 AND wctp.pin_id = ump.pin_id)
            AND NOT EXISTS (
              SELECT 1 FROM competitor_profiles cp_ws1
              WHERE (LOWER(cp_ws1.username) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))
                OR EXISTS (SELECT 1 FROM competitor_board_pins cbp_ws1 WHERE cbp_ws1.pin_id = ump.pin_id AND cbp_ws1.competitor_id = cp_ws1.id))
                AND (
                  EXISTS (SELECT 1 FROM folder_competitor_items fci JOIN keyword_folders kf ON kf.id = fci.folder_id WHERE fci.competitor_id = cp_ws1.id AND kf.workspace_id = 1)
                  OR EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = cp_ws1.source_folder_id AND kf.workspace_id = 1)
                  OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = 1 AND wctp.competitor_id = cp_ws1.id)
                )
            )
          ))
        )
      ORDER BY
        CASE WHEN ${sortColumn} = 'save_count' AND ${isAsc} THEN save_count END ASC NULLS LAST,
        CASE WHEN ${sortColumn} = 'save_count' AND NOT ${isAsc} THEN save_count END DESC NULLS LAST,
        CASE WHEN ${sortColumn} = 'daily_save_velocity' AND ${isAsc} THEN daily_save_velocity END ASC NULLS LAST,
        CASE WHEN ${sortColumn} = 'daily_save_velocity' AND NOT ${isAsc} THEN daily_save_velocity END DESC NULLS LAST,
        CASE WHEN ${sortColumn} = 'created_at_pinterest' AND ${isAsc} THEN created_at_pinterest END ASC NULLS LAST,
        CASE WHEN ${sortColumn} = 'created_at_pinterest' AND NOT ${isAsc} THEN created_at_pinterest END DESC NULLS LAST,
        CASE WHEN ${sortColumn} = 'repin_count' AND ${isAsc} THEN repin_count END ASC NULLS LAST,
        CASE WHEN ${sortColumn} = 'repin_count' AND NOT ${isAsc} THEN repin_count END DESC NULLS LAST,
        CASE WHEN ${sortColumn} = 'comment_count' AND ${isAsc} THEN comment_count END ASC NULLS LAST,
        CASE WHEN ${sortColumn} = 'comment_count' AND NOT ${isAsc} THEN comment_count END DESC NULLS LAST,
        CASE WHEN ${sortColumn} = 'share_count' AND ${isAsc} THEN share_count END ASC NULLS LAST,
        CASE WHEN ${sortColumn} = 'share_count' AND NOT ${isAsc} THEN share_count END DESC NULLS LAST,
        save_count DESC NULLS LAST
      LIMIT ${lim} OFFSET ${off};
    `,
    sql`
      SELECT COUNT(*)::int AS total
      FROM universal_master_pins ump
      WHERE (COALESCE(save_count, 0) >= ${minNum})
        AND (${maxNum}::bigint IS NULL OR COALESCE(save_count, 0) <= ${maxNum})
        AND (${searchPattern}::text IS NULL OR (
          COALESCE(LOWER(title), '') LIKE ${searchPattern} ESCAPE '\\' OR
          COALESCE(LOWER(description), '') LIKE ${searchPattern} ESCAPE '\\' OR
          COALESCE(LOWER(board_name), '') LIKE ${searchPattern} ESCAPE '\\' OR
          COALESCE(ump.pin_id, '') LIKE ${searchPattern} ESCAPE '\\'
        ))
        AND (${boardPattern}::text IS NULL OR COALESCE(LOWER(board_name), '') LIKE ${boardPattern} ESCAPE '\\')
        AND (${topicPattern}::text IS NULL OR (
          COALESCE(LOWER(board_name), '') LIKE ${topicPattern} ESCAPE '\\' OR
          COALESCE(LOWER(title), '') LIKE ${topicPattern} ESCAPE '\\' OR
          EXISTS (
            SELECT 1
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(visual_annotations) = 'array' THEN visual_annotations ELSE '[]'::jsonb END) AS elem
            WHERE (
              (jsonb_typeof(elem) = 'object' AND LOWER(elem->>'name') LIKE ${topicPattern} ESCAPE '\\')
              OR (jsonb_typeof(elem) = 'string' AND LOWER(elem #>> '{}') LIKE ${topicPattern} ESCAPE '\\')
            )
          )
        ))
        AND (
          ${exactCleanAccount}::text IS NULL
          OR LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${exactCleanAccount}
          OR EXISTS (SELECT 1 FROM competitor_board_pins cbp JOIN competitor_profiles cp_acc ON cp_acc.id = cbp.competitor_id WHERE cbp.pin_id = ump.pin_id AND LOWER(cp_acc.username) = ${exactCleanAccount})
        )
        AND (
          ${stageFilter}::text IS NULL OR
          (${stageFilter} = 'DORMANT' AND COALESCE(daily_save_velocity, 0) < 0.5) OR
          (${stageFilter} = 'COOLING' AND COALESCE(daily_save_velocity, 0) >= 0.5 AND COALESCE(daily_save_velocity, 0) < 2.0 AND (COALESCE(created_at_pinterest, first_discovered_at) < NOW() - INTERVAL '14 days' OR COALESCE(created_at_pinterest, first_discovered_at) IS NULL)) OR
          (${stageFilter} = 'NEW' AND COALESCE(daily_save_velocity, 0) >= 0.5 AND COALESCE(created_at_pinterest, first_discovered_at) >= NOW() - INTERVAL '14 days') OR
          (${stageFilter} = 'GROWING' AND COALESCE(daily_save_velocity, 0) >= 10.0 AND (COALESCE(created_at_pinterest, first_discovered_at) < NOW() - INTERVAL '14 days' OR COALESCE(created_at_pinterest, first_discovered_at) IS NULL)) OR
          (${stageFilter} = 'MATURE' AND COALESCE(daily_save_velocity, 0) >= 2.0 AND COALESCE(daily_save_velocity, 0) < 10.0 AND (COALESCE(created_at_pinterest, first_discovered_at) < NOW() - INTERVAL '14 days' OR COALESCE(created_at_pinterest, first_discovered_at) IS NULL))
        )
        AND (NOT ${filterChangedOnly} OR COALESCE(daily_save_velocity, 0) > 0)
        AND (
          ${scopeWid}::int IS NULL
          OR (${scopeWid} > 1 AND (
            EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${scopeWid} AND wctp.pin_id = ump.pin_id)
            OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = ${scopeWid} AND ww.entity_type = 'creator' AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))))
            OR EXISTS (
              SELECT 1 FROM competitor_profiles cp
              WHERE (LOWER(cp.username) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))
                OR EXISTS (SELECT 1 FROM competitor_board_pins cbp WHERE cbp.pin_id = ump.pin_id AND cbp.competitor_id = cp.id))
                AND (
                  EXISTS (SELECT 1 FROM folder_competitor_items fci JOIN keyword_folders kf ON kf.id = fci.folder_id WHERE fci.competitor_id = cp.id AND kf.workspace_id = ${scopeWid})
                  OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = ${scopeWid} AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username))
                  OR EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = cp.source_folder_id AND kf.workspace_id = ${scopeWid})
                  OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${scopeWid} AND wctp.competitor_id = cp.id)
                )
            )
          ))
          OR (${scopeWid} = 1 AND NOT EXISTS (
            SELECT 1 FROM competitor_profiles cp
            WHERE (LOWER(cp.username) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))
              OR EXISTS (SELECT 1 FROM competitor_board_pins cbp WHERE cbp.pin_id = ump.pin_id AND cbp.competitor_id = cp.id))
              AND (
                EXISTS (SELECT 1 FROM folder_competitor_items fci JOIN keyword_folders kf ON kf.id = fci.folder_id WHERE fci.competitor_id = cp.id AND kf.workspace_id <> 1)
                OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id <> 1 AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username))
                OR EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = cp.source_folder_id AND kf.workspace_id <> 1)
                OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id <> 1 AND wctp.competitor_id = cp.id)
              )
              AND NOT EXISTS (SELECT 1 FROM folder_competitor_items fci JOIN keyword_folders kf ON kf.id = fci.folder_id WHERE fci.competitor_id = cp.id AND kf.workspace_id = 1)
              AND NOT EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = 1 AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username))
              AND NOT EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = cp.source_folder_id AND kf.workspace_id = 1)
              AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = 1 AND wctp.competitor_id = cp.id)
          ) AND NOT (
            EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id <> 1 AND ww.entity_type = 'creator' AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))))
            AND NOT EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = 1 AND ww.entity_type = 'creator' AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))))
            AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = 1 AND wctp.pin_id = ump.pin_id)
            AND NOT EXISTS (
              SELECT 1 FROM competitor_profiles cp_ws1
              WHERE (LOWER(cp_ws1.username) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))
                OR EXISTS (SELECT 1 FROM competitor_board_pins cbp_ws1 WHERE cbp_ws1.pin_id = ump.pin_id AND cbp_ws1.competitor_id = cp_ws1.id))
                AND (
                  EXISTS (SELECT 1 FROM folder_competitor_items fci JOIN keyword_folders kf ON kf.id = fci.folder_id WHERE fci.competitor_id = cp_ws1.id AND kf.workspace_id = 1)
                  OR EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = cp_ws1.source_folder_id AND kf.workspace_id = 1)
                  OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = 1 AND wctp.competitor_id = cp_ws1.id)
                )
            )
          ))
        );
    `
  ]);

  const now = Date.now();
  const mapped = rows.map((p) => {
    const rawVel = Number(p.velocity ?? 0);
    const velocity = Number.isFinite(rawVel) ? Math.max(0, rawVel) : 0;
    const rawCreatedDate = p.created_at_pinterest || p.first_seen_at || null;
    const parsedDate = rawCreatedDate ? new Date(rawCreatedDate) : null;
    const hasValidDate = Boolean(parsedDate && !isNaN(parsedDate.getTime()));
    const ageDays = hasValidDate ? Math.max(1, Math.round((now - parsedDate.getTime()) / 86_400_000)) : null;

    const curSaves = Number.isFinite(Number(p.saves ?? 0)) ? Math.max(0, Number(p.saves ?? 0)) : 0;
    const curRepins = Number.isFinite(Number(p.repins ?? 0)) ? Math.max(0, Number(p.repins ?? 0)) : 0;
    const deltaSaves = (p.delta_saves_24h !== null && p.delta_saves_24h !== undefined && p.delta_saves_24h !== '' && Number.isFinite(Number(p.delta_saves_24h)))
      ? Math.round(Number(p.delta_saves_24h)) : null;
    const deltaRepins = p.delta_repins_24h != null && Number.isFinite(Number(p.delta_repins_24h))
      ? Math.round(Number(p.delta_repins_24h))
      : (p.daily_repin_velocity != null && Number.isFinite(Number(p.daily_repin_velocity)) ? Math.round(Number(p.daily_repin_velocity)) : 0);
    const gains5d = p.gains_5d != null && Number.isFinite(Number(p.gains_5d)) ? Math.round(Number(p.gains_5d)) : null;
    const gains7d = p.gains_7d != null && Number.isFinite(Number(p.gains_7d)) ? Math.round(Number(p.gains_7d)) : null;
    const deltaSaves3d = p.delta_saves_3d != null && Number.isFinite(Number(p.delta_saves_3d)) ? Math.round(Number(p.delta_saves_3d)) : null;

    return {
      ...p,
      title: decodeHtmlEntities(p.title || ''),
      description: decodeHtmlEntities(p.description || ''),
      board_name: decodeHtmlEntities(p.board_name || ''),
      link: sanitizeExternalPinUrl(p.link),
      image_url: sanitizeHttpUrl(p.image_url, { allowRelative: false }),
      annotations: sanitizeWireAnnotations(p.annotations),
      saves: curSaves,
      repins: curRepins,
      comments: Number(p.comments || 0),
      share_count: Number(p.share_count || 0),
      velocity: Number(velocity.toFixed(1)),
      age_days: ageDays,
      delta_saves: deltaSaves,
      delta_saves_24h: deltaSaves,
      delta_repins: deltaRepins,
      delta_repins_24h: deltaRepins,
      gains_5d: gains5d,
      gains_7d: gains7d,
      delta_saves_3d: deltaSaves3d,
      delta_saves_7d: gains7d ?? null,
      stage: computePinStage(velocity, deltaSaves ?? 0, ageDays),
      formatted_created: hasValidDate ? parsedDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—',
      formatted_first_pulled: p.first_seen_at ? new Date(p.first_seen_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : (p.created_at_pinterest ? new Date(p.created_at_pinterest).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—')
    };
  });

  mapped.total = countRow ? countRow.total : mapped.length;
  return mapped;
}
