/**
 * Unified Workspace Watchlist Service (`src/modules/workspaces/watchlist-service.mjs`)
 *
 * Layer-4 service split from `workspaces/tracking.mjs`:
 * - Strictly tenant-isolated `workspace_watchlist` (`creator`, `domain`, `pin`)
 * - Uses `sweep_mode` (`metrics_only` | `full_sweep`), `is_paused`, `last_swept_at`, `next_sweep_at`
 * - Zero cross-tenant mutations on `competitor_profiles`
 */

import { runInTx } from '../../db/client.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_WATCHLIST_TYPES,
  parsePositiveWorkspaceId,
  normalizeWatchlistSweepMode
} from './context.mjs';
import { reapOrphanedCreatorsAfterUnlink } from './entity-lifecycle.mjs';

const badWatchReq = (msg, status = 400) => Object.assign(new Error(msg), { status, statusCode: status });

export function normalizeWatchlistEntityKey(entityType, rawKey) {
  if (typeof entityType !== 'string' || (typeof rawKey !== 'string' && typeof rawKey !== 'number')) return '';
  const type = entityType.trim().toLowerCase();
  const raw = String(rawKey).trim();
  if (!raw) return '';
  if (type === 'creator') {
    const u = raw.replace(/^@+/, '').replace(/^https?:\/\/(www\.)?pinterest\.[a-z.]+\//i, '').replace(/\/.*$/, '').trim().toLowerCase();
    return u && !/[\s[\]{}<>"']/.test(u) ? u : '';
  }
  if (type === 'domain') {
    const d = raw.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/.*$/, '').trim().toLowerCase();
    return d && !/[\s[\]{}<>"']/.test(d) ? d : '';
  }
  if (type === 'pin') {
    if (/^[0-9]{10,30}$/.test(raw)) return raw;
    const urlMatch = raw.match(/(?:^|\/)pin\/([0-9]{10,30})(?:\/|\?|#|$)/i);
    return urlMatch ? urlMatch[1] : '';
  }
  return '';
}

function formatWatchlistMutationRow(item, wid, fallbackMode = 'metrics_only') {
  if (!item) return null;
  const sweepMode = normalizeWatchlistSweepMode(item.sweep_mode ?? item.creator_tracking_mode ?? fallbackMode);
  const compatMode = sweepMode === 'full_sweep' ? 'metrics_full_catalog' : 'metrics_only';
  const isPaused = Boolean(item.is_paused);
  return {
    ...item,
    id: Number(item.id),
    workspace_id: Number(item.workspace_id || wid),
    sweep_mode: sweepMode,
    creator_tracking_mode: compatMode,
    is_paused: isPaused,
    ...(typeof item.notes === 'string' ? { notes: decodeHtmlEntities(item.notes) } : {}),
    ...(item.metadata !== undefined ? { metadata: item.metadata != null ? sanitizeWireMetadata(item.metadata) : null } : {}),
    last_swept_at: item.last_swept_at || null,
    next_sweep_at: item.next_sweep_at || null,
    is_active: !isPaused,
    added_at: item.created_at || null
  };
}

export async function listWatchlist(sql, { workspaceId = DEFAULT_WORKSPACE_ID, entityType = null, limit = 250, offset = 0 } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql) {
    return { items: [], counts: { all: 0, creator: 0, domain: 0, pin: 0 } };
  }
  const cleanType = entityType && VALID_WATCHLIST_TYPES.includes(String(entityType).toLowerCase())
    ? String(entityType).toLowerCase()
    : null;
  const lim = Math.max(1, Math.min(500, Number(limit) || 250));
  const off = Math.max(0, Number(offset) || 0);

  const [rows, countRows] = await Promise.all([
    sql`
      SELECT
        w.id,
        w.workspace_id,
        w.entity_type,
        w.entity_key,
        w.sweep_mode,
        w.is_paused,
        w.last_swept_at,
        w.next_sweep_at,
        w.notes,
        w.added_from_folder_id,
        w.created_at,
        w.updated_at,
        cp.id AS competitor_id,
        cp.display_name AS creator_display_name,
        cp.avatar_url AS creator_avatar_url,
        cp.monthly_reach AS creator_monthly_reach,
        cp.profile_views AS creator_profile_views,
        cp.total_pins AS creator_total_pins,
        cp.total_boards AS creator_total_boards,
        cp.delta_reach_24h AS creator_delta_reach_24h,
        cp.delta_views_24h AS creator_delta_views_24h,
        ump.title AS pin_title,
        ump.image_url AS pin_image_url,
        ump.save_count AS pin_save_count,
        ump.repin_count AS pin_repin_count,
        ump.daily_save_velocity AS pin_daily_save_velocity,
        ump.daily_repin_velocity AS pin_daily_repin_velocity,
        ump.delta_saves_24h AS pin_delta_saves_24h,
        ump.delta_repins_24h AS pin_delta_repins_24h,
        COALESCE(ump.clean_domain, ump.domain, '') AS pin_domain
      FROM workspace_watchlist w
      LEFT JOIN competitor_profiles cp
        ON w.entity_type = 'creator' AND LOWER(cp.username) = LOWER(w.entity_key)
      LEFT JOIN universal_master_pins ump
        ON w.entity_type = 'pin' AND ump.pin_id = w.entity_key
      WHERE w.workspace_id = ${wid}
        AND (${cleanType}::text IS NULL OR w.entity_type = ${cleanType})
      ORDER BY w.updated_at DESC, w.id DESC
      LIMIT ${lim} OFFSET ${off};
    `,
    sql`
      SELECT entity_type, COUNT(*)::int AS cnt
      FROM workspace_watchlist
      WHERE workspace_id = ${wid}
      GROUP BY entity_type;
    `
  ]);

  const counts = { all: 0, creator: 0, domain: 0, pin: 0 };
  for (const row of (Array.isArray(countRows) ? countRows : [])) {
    const key = String(row.entity_type || '').toLowerCase();
    const cnt = Number(row.cnt || 0);
    if (key in counts) {
      counts[key] = cnt;
      counts.all += cnt;
    }
  }

  const rawRows = Array.isArray(rows) ? rows : [];
  const pinIds = Array.from(new Set(
    rawRows
      .filter((r) => String(r.entity_type || '').toLowerCase() === 'pin' && r.entity_key)
      .map((r) => String(r.entity_key).trim())
      .filter(Boolean)
  ));

  const campaignsByPin = new Map();
  if (pinIds.length > 0) {
    const campRows = await sql`
      WITH combined AS (
        SELECT
          ctp.pin_id,
          kf.id AS folder_id,
          kf.name AS folder_name,
          kf.color AS folder_color,
          ctp.source_type,
          0 AS priority
        FROM campaign_tracked_pins ctp
        JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
        WHERE ctp.pin_id = ANY(${pinIds}::text[])
          AND ctp.is_active = TRUE
          AND ctp.workspace_id = ${wid}
        UNION ALL
        SELECT
          wnp.pin_id,
          kf.id AS folder_id,
          kf.name AS folder_name,
          kf.color AS folder_color,
          'newborn'::text AS source_type,
          1 AS priority
        FROM workspace_newborn_pins wnp
        JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
        WHERE wnp.workspace_id = ${wid}
          AND wnp.pin_id = ANY(${pinIds}::text[])
          AND wnp.folder_id IS NOT NULL
          AND wnp.stage = 'promoted'
          AND kf.workspace_id = ${wid}
        UNION ALL
        SELECT
          ksp.pin_id,
          kf.id AS folder_id,
          kf.name AS folder_name,
          kf.color AS folder_color,
          CASE
            WHEN BOOL_OR(ksp.is_displaced = FALSE AND ((ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1) OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1)))
              THEN 'serp'
            ELSE 'vault'
          END AS source_type,
          3 AS priority
        FROM keyword_serp_positions ksp
        JOIN keyword_folder_items kfi
          ON kfi.workspace_id = ksp.workspace_id
         AND kfi.keyword_id = ksp.keyword_id
        JOIN keyword_folders kf
          ON kf.id = kfi.folder_id
         AND kf.workspace_id = kfi.workspace_id
        WHERE ksp.workspace_id = ${wid}
          AND ksp.pin_id = ANY(${pinIds}::text[])
          AND ((ksp.is_displaced = FALSE AND ((ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1) OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1))) OR ksp.is_displaced = TRUE)
          AND kf.workspace_id = ${wid}
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
        GROUP BY ksp.pin_id, kf.id, kf.name, kf.color
      )
      SELECT DISTINCT ON (pin_id, folder_id)
        pin_id,
        folder_id,
        folder_name,
        folder_color,
        source_type
      FROM combined
      ORDER BY pin_id ASC, folder_id ASC, priority ASC;
    `;
    for (const cr of (Array.isArray(campRows) ? campRows : [])) {
      const pid = String(cr.pin_id || '').trim();
      const fid = Number(cr.folder_id);
      if (!pid || !Number.isInteger(fid) || fid <= 0) continue;
      if (!campaignsByPin.has(pid)) campaignsByPin.set(pid, []);
      campaignsByPin.get(pid).push({
        folder_id: fid,
        folder_name: cr.folder_name ? decodeHtmlEntities(String(cr.folder_name)) : `Campaign #${fid}`,
        folder_color: cr.folder_color || null,
        source_type: String(cr.source_type || 'tracked').trim().toLowerCase()
      });
    }
  }

  const items = rawRows.map((r) => {
    const decodedCreatorName = r.creator_display_name ? decodeHtmlEntities(r.creator_display_name) : null;
    const decodedTitle = r.pin_title ? decodeHtmlEntities(r.pin_title) : null;
    const cleanCreatorAvatar = r.creator_avatar_url
      ? (sanitizeHttpUrl(String(r.creator_avatar_url), { allowRelative: false }) || null)
      : null;
    const cleanPinImage = r.pin_image_url
      ? (sanitizeHttpUrl(String(r.pin_image_url), { allowRelative: false }) || null)
      : null;
    const sweepMode = normalizeWatchlistSweepMode(r.sweep_mode ?? r.creator_tracking_mode);
    const compatMode = sweepMode === 'full_sweep' ? 'metrics_full_catalog' : 'metrics_only';
    const isPaused = Boolean(r.is_paused);
    const isPin = String(r.entity_type || '').toLowerCase() === 'pin';
    const pinCampaigns = isPin ? (campaignsByPin.get(String(r.entity_key || '').trim()) || []) : [];
    const deltaSaves24h = r.pin_delta_saves_24h !== null && r.pin_delta_saves_24h !== undefined && r.pin_delta_saves_24h !== ''
      ? Number(r.pin_delta_saves_24h)
      : null;
    const deltaRepins24h = r.pin_delta_repins_24h !== null && r.pin_delta_repins_24h !== undefined && r.pin_delta_repins_24h !== ''
      ? Number(r.pin_delta_repins_24h)
      : null;
    const creatorDeltaReach24h = r.creator_delta_reach_24h !== null && r.creator_delta_reach_24h !== undefined && r.creator_delta_reach_24h !== ''
      ? Number(r.creator_delta_reach_24h)
      : null;
    const creatorDeltaViews24h = r.creator_delta_views_24h !== null && r.creator_delta_views_24h !== undefined && r.creator_delta_views_24h !== ''
      ? Number(r.creator_delta_views_24h)
      : null;
    return {
      ...r,
      id: Number(r.id),
      workspace_id: Number(r.workspace_id || wid),
      sweep_mode: sweepMode,
      creator_tracking_mode: compatMode,
      is_paused: isPaused,
      ...(typeof r.notes === 'string' ? { notes: decodeHtmlEntities(r.notes) } : {}),
      ...(r.metadata !== undefined ? { metadata: r.metadata != null ? sanitizeWireMetadata(r.metadata) : null } : {}),
      last_swept_at: r.last_swept_at || null,
      next_sweep_at: r.next_sweep_at || null,
      creator_display_name: decodedCreatorName,
      creator_avatar_url: cleanCreatorAvatar,
      creator_delta_reach_24h: Number.isFinite(creatorDeltaReach24h) ? creatorDeltaReach24h : null,
      creator_delta_views_24h: Number.isFinite(creatorDeltaViews24h) ? creatorDeltaViews24h : null,
      display_label: decodedCreatorName || decodedTitle || r.entity_key,
      is_active: !isPaused,
      added_at: r.created_at || null,
      pin_title: decodedTitle,
      pin_image_url: cleanPinImage,
      pin_delta_saves_24h: Number.isFinite(deltaSaves24h) ? deltaSaves24h : null,
      pin_delta_repins_24h: Number.isFinite(deltaRepins24h) ? deltaRepins24h : null,
      pin_daily_repin_velocity: r.pin_daily_repin_velocity != null ? Number(r.pin_daily_repin_velocity) : null,
      campaigns: pinCampaigns
    };
  });

  return { items, counts };
}

export async function upsertWatchlistItem(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  entityType,
  entityKey,
  sweepMode,
  creatorTrackingMode,
  isPaused,
  notes = '',
  addedFromFolderId = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanType = typeof entityType === 'string' ? entityType.trim().toLowerCase() : '';
  if (!VALID_WATCHLIST_TYPES.includes(cleanType)) {
    throw badWatchReq(`Invalid entity_type. Allowed values: ${VALID_WATCHLIST_TYPES.join(', ')}`);
  }

  const cleanKey = normalizeWatchlistEntityKey(cleanType, entityKey);
  if (!cleanKey) throw badWatchReq(`Invalid entity_key for ${cleanType}.`);

  const rawMode = sweepMode !== undefined ? sweepMode : creatorTrackingMode;
  const cleanMode = normalizeWatchlistSweepMode(rawMode);
  const hasExplicitPaused = typeof isPaused === 'boolean';
  const cleanIsPaused = hasExplicitPaused ? isPaused : false;
  if (notes !== undefined && notes !== null && typeof notes !== 'string') throw badWatchReq('notes must be a string.');
  const cleanNotes = typeof notes === 'string' ? notes.trim().slice(0, 1000) : '';
  const parsedFolderId = (typeof addedFromFolderId === 'number' || typeof addedFromFolderId === 'string') ? Number(addedFromFolderId) : NaN;
  const cleanFolderId = Number.isInteger(parsedFolderId) && parsedFolderId > 0 ? parsedFolderId : null;

  const [item] = await sql`
    INSERT INTO workspace_watchlist (
      workspace_id, entity_type, entity_key,
      sweep_mode, is_paused, notes, added_from_folder_id, created_at, updated_at
    ) VALUES (
      ${wid}, ${cleanType}, ${cleanKey},
      ${cleanMode}, ${cleanIsPaused}, ${cleanNotes}, ${cleanFolderId}, NOW(), NOW()
    )
    ON CONFLICT (workspace_id, entity_type, entity_key) DO UPDATE SET
      sweep_mode = EXCLUDED.sweep_mode,
      is_paused = CASE WHEN ${hasExplicitPaused} THEN EXCLUDED.is_paused ELSE workspace_watchlist.is_paused END,
      notes = CASE WHEN EXCLUDED.notes <> '' THEN EXCLUDED.notes ELSE workspace_watchlist.notes END,
      added_from_folder_id = COALESCE(EXCLUDED.added_from_folder_id, workspace_watchlist.added_from_folder_id),
      updated_at = NOW()
    RETURNING *;
  `;

  return formatWatchlistMutationRow(item, wid, cleanMode);
}

export async function updateWatchlistItem(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  id,
  sweepMode,
  creatorTrackingMode,
  isPaused,
  notes
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const itemId = (typeof id === 'number' || typeof id === 'string') ? Number(id) : NaN;
  if (!Number.isInteger(itemId) || itemId <= 0) throw badWatchReq('Invalid watchlist item ID.');

  const rawMode = sweepMode !== undefined ? sweepMode : creatorTrackingMode;
  let cleanMode = null;
  if (rawMode !== undefined) {
    if (rawMode === null || typeof rawMode !== 'string' || !rawMode.trim()) {
      throw badWatchReq('Invalid sweep_mode. Allowed values: metrics_only, full_sweep');
    }
    cleanMode = normalizeWatchlistSweepMode(rawMode);
  }

  let cleanIsPaused = null;
  if (isPaused !== undefined) {
    if (typeof isPaused !== 'boolean') throw badWatchReq('is_paused must be a boolean.');
    cleanIsPaused = isPaused;
  }

  if (notes !== undefined && notes !== null && typeof notes !== 'string') throw badWatchReq('notes must be a string.');
  const cleanNotes = notes !== undefined ? (notes === null ? '' : notes.trim().slice(0, 1000)) : null;

  const [updated] = await sql`
    UPDATE workspace_watchlist
    SET
      sweep_mode = COALESCE(${cleanMode}, sweep_mode),
      is_paused = COALESCE(${cleanIsPaused}, is_paused),
      notes = COALESCE(${cleanNotes}, notes),
      updated_at = NOW()
    WHERE id = ${itemId}
      AND workspace_id = ${wid}
    RETURNING *;
  `;

  if (!updated) {
    const err = new Error(`Watchlist item #${itemId} not found in active workspace.`);
    err.status = 404;
    throw err;
  }

  return formatWatchlistMutationRow(updated, wid, cleanMode || 'metrics_only');
}

export async function removeWatchlistItem(sql, { workspaceId = DEFAULT_WORKSPACE_ID, id } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const itemId = Number(id);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    const err = new Error('Invalid watchlist item ID.');
    err.status = 400;
    throw err;
  }

  const deleted = await runInTx(sql, async (tx) => {
    const [deletedRow] = await tx`
      DELETE FROM workspace_watchlist
      WHERE id = ${itemId}
        AND workspace_id = ${wid}
      RETURNING *;
    `;
    if (deletedRow && String(deletedRow.entity_type || '').toLowerCase() === 'creator') {
      const [cp] = await tx`
        SELECT id FROM competitor_profiles
        WHERE LOWER(username) = LOWER(${deletedRow.entity_key})
        LIMIT 1;
      `;
      if (cp?.id) {
        await reapOrphanedCreatorsAfterUnlink(tx, [Number(cp.id)], wid);
      }
    }
    return deletedRow || null;
  });

  if (!deleted) {
    const err = new Error(`Watchlist item #${itemId} not found in active workspace.`);
    err.status = 404;
    throw err;
  }

  return {
    removed: true,
    id: Number(deleted.id),
    entity_type: deleted.entity_type,
    entity_key: deleted.entity_key,
    ...(typeof deleted.notes === 'string' ? { notes: decodeHtmlEntities(deleted.notes) } : {})
  };
}

export async function removeWatchlistItemByEntity(sql, { workspaceId = DEFAULT_WORKSPACE_ID, entityType, entityKey } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanType = typeof entityType === 'string' ? entityType.trim().toLowerCase() : '';
  if (!VALID_WATCHLIST_TYPES.includes(cleanType)) {
    throw badWatchReq(`Invalid entity_type. Allowed values: ${VALID_WATCHLIST_TYPES.join(', ')}`);
  }

  const cleanKey = normalizeWatchlistEntityKey(cleanType, entityKey);
  if (!cleanKey) throw badWatchReq(`Invalid entity_key for ${cleanType}.`);

  const deleted = await runInTx(sql, async (tx) => {
    const [deletedRow] = await tx`
      DELETE FROM workspace_watchlist
      WHERE workspace_id = ${wid}
        AND entity_type = ${cleanType}
        AND entity_key = ${cleanKey}
      RETURNING *;
    `;
    if (deletedRow && String(deletedRow.entity_type || '').toLowerCase() === 'creator') {
      const [cp] = await tx`
        SELECT id FROM competitor_profiles
        WHERE LOWER(username) = LOWER(${deletedRow.entity_key})
        LIMIT 1;
      `;
      if (cp?.id) {
        await reapOrphanedCreatorsAfterUnlink(tx, [Number(cp.id)], wid);
      }
    }
    return deletedRow || null;
  });

  return {
    removed: Boolean(deleted),
    ...(deleted?.id ? { id: Number(deleted.id) } : {}),
    entity_type: cleanType,
    entity_key: cleanKey,
    ...(typeof deleted?.notes === 'string' ? { notes: decodeHtmlEntities(deleted.notes) } : {})
  };
}
