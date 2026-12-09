/**
 * Unified Workspace Watchlist Service (`src/modules/workspaces/watchlist-service.mjs`)
 *
 * Layer-4 service:
 * - Strictly tenant-isolated `workspace_watchlist` (`creator`, `domain`, `pin`)
 * - Uses canonical `sweep_mode` (`metrics_only` | `full_sweep`), `is_paused`, `last_swept_at`, `next_sweep_at`
 * - Tracks state transitions accurately so notes-only PATCH edits never trigger spurious GHA dispatches (`F-16`)
 * - Zero cross-tenant mutations on `competitor_profiles`
 */

import { runInTx } from '../../db/client.mjs';
import {
  decodeHtmlEntities,
  isValidCreatorHandle,
  normalizePinterestUsername
} from '../../domain/normalizers.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_WATCHLIST_TYPES,
  parsePositiveWorkspaceId,
  normalizeWatchlistSweepMode
} from './context.mjs';
import { reapOrphanedCreatorsAfterUnlink } from './entity-lifecycle.mjs';
import { clusterSeedHasAnyOwnerSql } from './seed-ownership-sql.mjs';
import {
  assertPinAdmissibleInWorkspace,
  assertDomainAdmissibleInWorkspace
} from './pin-admission-sql.mjs';
import {
  queryWatchlistCampaignMaps,
  formatWatchlistMutationRow,
  formatWatchlistListItem
} from './watchlist-formatter.mjs';

const badWatchReq = (msg, status = 400) => Object.assign(new Error(msg), { status, statusCode: status });

function attachDispatchTransitionFlag(formattedRow, shouldDispatch) {
  if (formattedRow && typeof formattedRow === 'object') {
    Object.defineProperty(formattedRow, 'should_dispatch_full_sweep', {
      value: Boolean(shouldDispatch),
      enumerable: false,
      configurable: true
    });
  }
  return formattedRow;
}

export function normalizeWatchlistEntityKey(entityType, rawKey) {
  if (typeof entityType !== 'string' || (typeof rawKey !== 'string' && typeof rawKey !== 'number')) return '';
  const type = entityType.trim().toLowerCase();
  const raw = String(rawKey).trim();
  if (!raw) return '';
  if (type === 'creator') {
    const u = normalizePinterestUsername(raw);
    return u && isValidCreatorHandle(u) ? u : '';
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
        CASE
          WHEN w.sweep_mode = 'full_sweep' AND w.is_paused = FALSE THEN
            COALESCE(
              NULLIF((SELECT COUNT(DISTINCT LOWER(TRIM(cb.name)))::int FROM competitor_boards cb WHERE cb.competitor_id = cp.id), 0),
              cp.total_boards
            )
          ELSE cp.total_boards
        END AS creator_total_boards,
        cp.delta_reach_24h AS creator_delta_reach_24h,
        cp.delta_views_24h AS creator_delta_views_24h,
        (ump.pin_id IS NOT NULL) AS pin_has_dossier,
        ump.title AS pin_title,
        ump.image_url AS pin_image_url,
        ump.save_count AS pin_save_count,
        ump.repin_count AS pin_repin_count,
        CASE WHEN COALESCE(pin_anchor.has_multi_day, FALSE) THEN ump.daily_save_velocity ELSE NULL END AS pin_daily_save_velocity,
        CASE WHEN COALESCE(pin_anchor.has_multi_day, FALSE) THEN ump.daily_repin_velocity ELSE NULL END AS pin_daily_repin_velocity,
        CASE WHEN COALESCE(pin_anchor.has_multi_day, FALSE) THEN ump.delta_saves_24h ELSE NULL END AS pin_delta_saves_24h,
        CASE WHEN COALESCE(pin_anchor.has_multi_day, FALSE) THEN ump.delta_repins_24h ELSE NULL END AS pin_delta_repins_24h,
        COALESCE(ump.clean_domain, ump.domain, '') AS pin_domain,
        CASE
          WHEN w.entity_type = 'pin' AND w.last_swept_at IS NOT NULL THEN COALESCE(pin_rel.related_count, 0)::int
          ELSE 0
        END AS pin_related_count,
        dir.total_pins AS domain_total_pins,
        dir.total_saves AS domain_total_saves,
        dir.daily_saves_velocity AS domain_daily_saves_velocity,
        df.ad_network AS domain_ad_network,
        df.age_years AS domain_age_years
      FROM workspace_watchlist w
      LEFT JOIN competitor_profiles cp
        ON w.entity_type = 'creator' AND LOWER(cp.username) = LOWER(w.entity_key)
      LEFT JOIN universal_master_pins ump
        ON w.entity_type = 'pin' AND ump.pin_id = w.entity_key
      LEFT JOIN LATERAL (
        SELECT (COUNT(*) >= 2 AND MAX(pdm.recorded_date) > MIN(pdm.recorded_date)) AS has_multi_day
        FROM pins_daily_metrics pdm
        WHERE w.entity_type = 'pin'
          AND (w.created_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
          AND pdm.pin_id = ump.pin_id
          AND pdm.recorded_date >= (w.created_at AT TIME ZONE 'UTC')::date
      ) pin_anchor ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS related_count
        FROM candidate_graph_nodes cgn
        WHERE w.entity_type = 'pin'
          AND w.last_swept_at IS NOT NULL
          AND cgn.seed_pin_id = w.entity_key
      ) pin_rel ON TRUE
      LEFT JOIN domain_intelligence_rollup dir
        ON w.entity_type = 'domain' AND dir.workspace_id = w.workspace_id AND dir.domain = LOWER(w.entity_key)
      LEFT JOIN domain_facts df
        ON w.entity_type = 'domain' AND df.domain = LOWER(w.entity_key)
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
  const campaignMaps = await queryWatchlistCampaignMaps(sql, wid, rawRows);
  const items = rawRows.map((r) => formatWatchlistListItem(r, wid, campaignMaps));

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

  if (cleanType === 'pin') {
    await assertPinAdmissibleInWorkspace(sql, cleanKey, wid, { throwOnMissing: true });
  } else if (cleanType === 'domain') {
    await assertDomainAdmissibleInWorkspace(sql, cleanKey, wid);
  }

  const rawMode = sweepMode !== undefined ? sweepMode : creatorTrackingMode;
  const cleanMode = normalizeWatchlistSweepMode(rawMode);
  const hasExplicitPaused = typeof isPaused === 'boolean';
  const cleanIsPaused = hasExplicitPaused ? isPaused : false;
  if (notes !== undefined && notes !== null && typeof notes !== 'string') throw badWatchReq('notes must be a string.');
  const cleanNotes = typeof notes === 'string' ? notes.trim().slice(0, 1000) : '';
  const parsedFolderId = (typeof addedFromFolderId === 'number' || typeof addedFromFolderId === 'string') ? Number(addedFromFolderId) : NaN;
  const cleanFolderId = Number.isInteger(parsedFolderId) && parsedFolderId > 0 ? parsedFolderId : null;

  const { existing, item } = await runInTx(sql, async (tx) => {
    const existingRows = await tx`
      SELECT id, sweep_mode, is_paused
      FROM workspace_watchlist
      WHERE workspace_id = ${wid}
        AND entity_type = ${cleanType}
        AND entity_key = ${cleanKey}
      LIMIT 1;
    `;
    const prev = Array.isArray(existingRows) ? existingRows[0] : null;

    const [upserted] = await tx`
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

    if (cleanType === 'creator') {
      await tx`
        INSERT INTO competitor_profiles (username, display_name, updated_at)
        VALUES (${cleanKey}, ${cleanKey}, NOW())
        ON CONFLICT (username) DO NOTHING;
      `;
    }

    return { existing: prev, item: upserted };
  });

  const formatted = formatWatchlistMutationRow(item, wid, cleanMode);
  const becameActiveFullSweep = Boolean(
    formatted &&
    formatted.entity_type === 'creator' &&
    formatted.sweep_mode === 'full_sweep' &&
    !formatted.is_paused &&
    (!existing || existing.sweep_mode !== 'full_sweep' || existing.is_paused === true)
  );
  return attachDispatchTransitionFlag(formatted, becameActiveFullSweep);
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
    WITH prior AS (
      SELECT id, sweep_mode AS prev_sweep_mode, is_paused AS prev_is_paused
      FROM workspace_watchlist
      WHERE id = ${itemId}
        AND workspace_id = ${wid}
    )
    UPDATE workspace_watchlist w
    SET
      sweep_mode = COALESCE(${cleanMode}, w.sweep_mode),
      is_paused = COALESCE(${cleanIsPaused}, w.is_paused),
      notes = COALESCE(${cleanNotes}, w.notes),
      updated_at = NOW()
    FROM prior
    WHERE w.id = prior.id
    RETURNING w.*, prior.prev_sweep_mode, prior.prev_is_paused;
  `;

  if (!updated) {
    const err = new Error(`Watchlist item #${itemId} not found in active workspace.`);
    err.status = 404;
    throw err;
  }

  const prevMode = updated.prev_sweep_mode ?? null;
  const prevPaused = Boolean(updated.prev_is_paused);
  const formatted = formatWatchlistMutationRow(updated, wid, cleanMode || 'metrics_only');
  const transitionedToActiveFullSweep = Boolean(
    formatted &&
    formatted.entity_type === 'creator' &&
    formatted.sweep_mode === 'full_sweep' &&
    !formatted.is_paused &&
    (
      (cleanMode !== null && prevMode !== 'full_sweep') ||
      (cleanIsPaused === false && prevPaused === true)
    )
  );
  return attachDispatchTransitionFlag(formatted, transitionedToActiveFullSweep);
}

async function reapOrphanedPinClusterSeedTx(tx, pinId) {
  const cleanPinId = String(pinId || '').trim();
  if (!cleanPinId) return;
  await tx`
    SELECT pin_id
    FROM cluster_seeds
    WHERE pin_id = ${cleanPinId}
    FOR UPDATE;
  `;
  await tx`
    DELETE FROM cluster_seeds cs
    WHERE cs.pin_id = ${cleanPinId}
      AND NOT ${clusterSeedHasAnyOwnerSql(tx, 'cs')};
  `;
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
    const deletedType = String(deletedRow?.entity_type || '').toLowerCase();
    if (deletedRow && deletedType === 'creator') {
      const [cp] = await tx`
        SELECT id FROM competitor_profiles
        WHERE LOWER(username) = LOWER(${deletedRow.entity_key})
        LIMIT 1;
      `;
      if (cp?.id) {
        await reapOrphanedCreatorsAfterUnlink(tx, [Number(cp.id)], wid);
      }
    } else if (deletedRow && deletedType === 'pin') {
      await reapOrphanedPinClusterSeedTx(tx, deletedRow.entity_key);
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
    const deletedType = String(deletedRow?.entity_type || '').toLowerCase();
    if (deletedRow && deletedType === 'creator') {
      const [cp] = await tx`
        SELECT id FROM competitor_profiles
        WHERE LOWER(username) = LOWER(${deletedRow.entity_key})
        LIMIT 1;
      `;
      if (cp?.id) {
        await reapOrphanedCreatorsAfterUnlink(tx, [Number(cp.id)], wid);
      }
    } else if (deletedRow && deletedType === 'pin') {
      await reapOrphanedPinClusterSeedTx(tx, deletedRow.entity_key);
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
