/**
 * Campaign / Project Folder CRUD & Keyword Linking Service (`< 500 LOC`)
 *
 * Supports nullable `serp_top_n` (`COALESCE(kf.serp_top_n, ws.default_serp_top_n, 25)`) and
 * per-campaign automation switches (`serp_crawl_enabled`, `newborn_crawl_enabled`, `velocity_tracking_enabled`).
 * Re-exports read, creator, domain-pinning, pruning, and liveness helpers from split `< 500 LOC` siblings.
 */

import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import { jsonbParam, runInTx, runInSavepoint } from '../../db/client.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  assertFolderInWorkspace,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import {
  parseStrictPositiveInt,
  parseStrictPositiveIntList,
  reapOrphanedKeywordsAfterUnlink,
  reapOrphanedCreatorsAfterUnlink
} from '../workspaces/entity-lifecycle.mjs';
import { normalizeFolderMetadata } from './folders-crossover-helpers.mjs';
import {
  isAliveFolderCreatorRow,
  makeHttpError,
  sanitizeHexColor,
  sanitizeFolderPinGraphRules,
  parseNullableCampaignSwitch,
  sanitizeFolderMetadataPatch
} from './folders-crud-helpers.mjs';
import { formatFolderRow, listFoldersLite, listFolders, getFolder } from './folders-read.mjs';
import {
  computeNextNewbornRehuntAt,
  parseNullableNewbornCadenceDays
} from '../newborn/settings-schedule.mjs';
import {
  resolveEffectiveFolderCadenceDays,
  initializeFolderKeywordNewbornScheduleTx,
  syncFolderNewbornScheduleOnUpdate
} from '../newborn/cadence-store.mjs';

export { isAliveFolderCreatorRow, listFoldersLite, listFolders, getFolder };
export {
  linkCreatorToFolder,
  unlinkCreatorFromFolder,
  listFolderCreators,
  listFolderCreatorsWithDiscovery,
  toggleFolderCreatorTracking,
  resolveFolderCreatorTrackingMode,
  bulkPulseTrackFolderCreators,
  autoDiscoverFolderCreatorsForKeyword
} from './folders-creators.mjs';
export {
  pinDomainToFolder,
  unpinDomainFromFolder,
  listFolderPinnedDomains,
  getPruningCandidates,
  pruneFolderPins,
  getFoldersForKeyword
} from './folders-pruning.mjs';

async function runOptionalNewbornScheduleOp(db, spName, fn) {
  try {
    if (typeof db?.savepoint === 'function') {
      await runInSavepoint(db, spName, fn);
    } else {
      await fn(db);
    }
  } catch (err) {
    console.warn(`[folders-crud] ${spName} warning:`, err?.message || String(err));
  }
}

export async function createFolder(sql, {
  name, description = '', color = '#ec4899', icon = 'folder', projectId = 'default',
  workspaceId = DEFAULT_WORKSPACE_ID, serp_top_n = null,
  serp_crawl_enabled = true, newborn_crawl_enabled = true, velocity_tracking_enabled = true,
  newborn_cadence_days = null, auto_track_serp_creators = undefined,
  pin_graph_rules = {}, status = 'active', metadata = {}
}) {
  if (typeof name !== 'string' || !name.trim()) throw makeHttpError('Folder name is required.', 400);
  const cleanName = name.trim();
  if (cleanName.length > 255) throw makeHttpError('Folder name must be 255 characters or fewer.', 400);
  if (description !== null && description !== undefined && typeof description !== 'string') throw makeHttpError('description must be a string.', 400);
  if (icon !== null && icon !== undefined && typeof icon !== 'string') throw makeHttpError('icon must be a string.', 400);
  if (projectId !== null && projectId !== undefined && typeof projectId !== 'string') throw makeHttpError('project_id must be a string.', 400);
  if (status !== null && status !== undefined && typeof status !== 'string') {
    throw makeHttpError('Invalid folder status. Allowed values: active, archived, paused, completed', 400);
  }

  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  let cleanSerpTopN = null;
  if (serp_top_n !== null && serp_top_n !== undefined && serp_top_n !== '') {
    if (typeof serp_top_n !== 'number' && typeof serp_top_n !== 'string') {
      throw makeHttpError('serp_top_n must be a finite number or null.', 400);
    }
    const rawTopN = Number(serp_top_n);
    if (!Number.isFinite(rawTopN)) throw makeHttpError('serp_top_n must be a finite number or null.', 400);
    cleanSerpTopN = Math.min(100, Math.max(5, Math.round(rawTopN)));
  }

  const cleanSerpCrawl = parseNullableCampaignSwitch(serp_crawl_enabled, 'serp_crawl_enabled') ?? true;
  const cleanNewbornCrawl = parseNullableCampaignSwitch(newborn_crawl_enabled, 'newborn_crawl_enabled') ?? true;
  const cleanVelocityTrack = parseNullableCampaignSwitch(velocity_tracking_enabled, 'velocity_tracking_enabled') ?? true;
  const parsedCadence = parseNullableNewbornCadenceDays(newborn_cadence_days);
  const cleanCadenceDays = parsedCadence.provided ? parsedCadence.value : null;
  const cleanAutoTrackCreators = auto_track_serp_creators === null || auto_track_serp_creators === ''
    ? null
    : parseNullableCampaignSwitch(auto_track_serp_creators, 'auto_track_serp_creators');
  const cleanColor = sanitizeHexColor(color, '#ec4899');
  const cleanPinGraphRules = sanitizeFolderPinGraphRules(pin_graph_rules);
  const validStatuses = ['active', 'archived', 'paused', 'completed'];
  const statusStr = String(status ?? 'active').trim().toLowerCase();
  const cleanStatus = validStatuses.includes(statusStr) ? statusStr : 'active';
  const cleanMetadata = { ...sanitizeFolderMetadataPatch(metadata), status: cleanStatus };

  const effectiveDays = cleanNewbornCrawl
    ? await resolveEffectiveFolderCadenceDays(sql, { workspaceId: wid, explicitCadenceDays: cleanCadenceDays })
    : 0;
  const initialNextHuntAt = cleanNewbornCrawl
    ? computeNextNewbornRehuntAt({ cadenceDays: effectiveDays, emptyCycles: 0 })
    : null;

  const [created] = await sql`
    INSERT INTO keyword_folders (
      name, description, color, icon, project_id, workspace_id,
      serp_top_n, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled,
      newborn_cadence_days, newborn_next_hunt_at, auto_track_serp_creators,
      pin_graph_rules, metadata, created_at, updated_at
    ) VALUES (
      ${cleanName}, ${String(description || '').trim()}, ${cleanColor}, ${String(icon || 'folder').trim()},
      ${String(projectId || 'default').trim()}, ${wid},
      ${cleanSerpTopN}, ${cleanSerpCrawl}, ${cleanNewbornCrawl}, ${cleanVelocityTrack},
      ${cleanCadenceDays}, ${initialNextHuntAt}::timestamptz, ${cleanAutoTrackCreators},
      ${jsonbParam(sql, cleanPinGraphRules)}, ${jsonbParam(sql, cleanMetadata)},
      NOW(), NOW()
    )
    RETURNING *;
  `;
  return created ? formatFolderRow(created, wid) : null;
}

export async function updateFolder(sql, folderId, {
  name, description, color, icon, status, serp_top_n,
  serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled,
  newborn_cadence_days, auto_track_serp_creators,
  pin_graph_rules, workspaceId = DEFAULT_WORKSPACE_ID, metadata
}) {
  const fid = Number(folderId);
  if (!fid || !Number.isInteger(fid) || fid <= 0) throw makeHttpError('Invalid folder ID', 400);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw makeHttpError('Folder name cannot be empty.', 400);
  const cleanName = name !== undefined ? name.trim() : null;
  if (cleanName !== null && cleanName.length > 255) throw makeHttpError('Folder name must be 255 characters or fewer.', 400);
  if (description !== undefined && description !== null && typeof description !== 'string') throw makeHttpError('description must be a string.', 400);
  if (icon !== undefined && icon !== null && typeof icon !== 'string') throw makeHttpError('icon must be a string.', 400);
  const cleanDescription = (description !== undefined && description !== null) ? description.trim() : null;
  const cleanIcon = (icon !== undefined && icon !== null) ? icon.trim() : null;
  const cleanColor = color !== undefined ? sanitizeHexColor(color) : null;

  const hasSerpTopN = serp_top_n !== undefined;
  let cleanSerpTopN = null;
  if (hasSerpTopN && serp_top_n !== null && serp_top_n !== '') {
    if (typeof serp_top_n !== 'number' && typeof serp_top_n !== 'string') {
      throw makeHttpError('serp_top_n must be a finite number or null.', 400);
    }
    const n = Number(serp_top_n);
    if (!Number.isFinite(n)) throw makeHttpError('serp_top_n must be a finite number or null.', 400);
    cleanSerpTopN = Math.min(100, Math.max(5, Math.round(n)));
  }

  const parsedCadence = parseNullableNewbornCadenceDays(newborn_cadence_days);
  const hasCadenceDays = parsedCadence.provided;
  const cleanCadenceDays = parsedCadence.value;

  const hasAutoTrackCreators = auto_track_serp_creators !== undefined;
  const cleanAutoTrackCreators = !hasAutoTrackCreators || auto_track_serp_creators === null || auto_track_serp_creators === ''
    ? null
    : parseNullableCampaignSwitch(auto_track_serp_creators, 'auto_track_serp_creators');

  const cleanSerpCrawl = parseNullableCampaignSwitch(serp_crawl_enabled, 'serp_crawl_enabled');
  const cleanNewbornCrawl = parseNullableCampaignSwitch(newborn_crawl_enabled, 'newborn_crawl_enabled');
  const cleanVelocityTrack = parseNullableCampaignSwitch(velocity_tracking_enabled, 'velocity_tracking_enabled');
  const cleanPinGraphRules = pin_graph_rules !== undefined ? sanitizeFolderPinGraphRules(pin_graph_rules) : null;

  let cleanMetadata = metadata !== undefined ? sanitizeFolderMetadataPatch(metadata) : null;
  if (status !== undefined) {
    const validStatuses = ['active', 'archived', 'paused', 'completed'];
    const normalizedStatus = typeof status === 'string' ? status.trim().toLowerCase() : '';
    if (!validStatuses.includes(normalizedStatus)) {
      throw makeHttpError('Invalid folder status. Allowed values: active, archived, paused, completed', 400);
    }
    cleanMetadata = { ...(cleanMetadata || {}), status: normalizedStatus };
  }

  const [updated] = await sql`
    UPDATE keyword_folders
    SET
      name = COALESCE(${cleanName}, name),
      description = COALESCE(${cleanDescription}, description),
      color = COALESCE(${cleanColor}, color),
      icon = COALESCE(${cleanIcon}, icon),
      serp_top_n = CASE WHEN ${hasSerpTopN} THEN ${cleanSerpTopN}::int ELSE serp_top_n END,
      serp_crawl_enabled = COALESCE(${cleanSerpCrawl}, serp_crawl_enabled),
      newborn_crawl_enabled = COALESCE(${cleanNewbornCrawl}, newborn_crawl_enabled),
      newborn_cadence_days = CASE WHEN ${hasCadenceDays} THEN ${cleanCadenceDays}::smallint ELSE newborn_cadence_days END,
      auto_track_serp_creators = CASE WHEN ${hasAutoTrackCreators} THEN ${cleanAutoTrackCreators}::boolean ELSE auto_track_serp_creators END,
      velocity_tracking_enabled = COALESCE(${cleanVelocityTrack}, velocity_tracking_enabled),
      pin_graph_rules = CASE
        WHEN ${cleanPinGraphRules !== null} THEN ${jsonbParam(sql, cleanPinGraphRules ?? {})}
        ELSE pin_graph_rules
      END,
      metadata = CASE
        WHEN ${cleanMetadata !== null} THEN (
          CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END
        ) || ${jsonbParam(sql, cleanMetadata ?? {})}
        ELSE metadata
      END,
      updated_at = NOW()
    WHERE id = ${fid} AND workspace_id = ${wid}
    RETURNING *;
  `;

  if (updated && (hasCadenceDays || cleanNewbornCrawl !== null)) {
    await runOptionalNewbornScheduleOp(sql, 'sp_sync_folder_newborn_sched', (db) =>
      syncFolderNewbornScheduleOnUpdate(db, {
        workspaceId: wid,
        folderId: fid,
        newbornCrawlEnabled: updated.newborn_crawl_enabled !== false,
        newbornCadenceDays: updated.newborn_cadence_days ?? null
      })
    );
  }

  invalidateFolderCache(fid, wid);
  if (!updated) return null;
  const fullFolder = await getFolder(sql, fid, { workspaceId: wid });
  return fullFolder || formatFolderRow(updated, wid);
}

export async function deleteFolder(sql, folderId, { workspaceId = DEFAULT_WORKSPACE_ID } = {}) {
  const numericId = parseStrictPositiveInt(folderId);
  if (!numericId) throw makeHttpError('Invalid folder ID', 400);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await assertFolderInWorkspace(sql, numericId, wid);

  const deleted = await runInTx(sql, async (tx) => {
    const kwRows = await tx`
      SELECT keyword_id FROM keyword_folder_items WHERE folder_id = ${numericId} AND workspace_id = ${wid};
    `;
    const affectedKeywordIds = [...new Set(
      (Array.isArray(kwRows) ? kwRows : [])
        .map((r) => parseStrictPositiveInt(r?.keyword_id))
        .filter((n) => n !== null)
    )];

    const compRows = await tx`
      SELECT competitor_id FROM folder_competitor_items WHERE folder_id = ${numericId} AND workspace_id = ${wid};
    `;
    const affectedCompetitorIds = [...new Set(
      (Array.isArray(compRows) ? compRows : [])
        .map((r) => parseStrictPositiveInt(r?.competitor_id))
        .filter((n) => n !== null)
    )];

    if (affectedKeywordIds.length > 0) {
      await tx`DELETE FROM keyword_folder_items WHERE folder_id = ${numericId} AND workspace_id = ${wid};`;
    }
    if (affectedCompetitorIds.length > 0) {
      await tx`DELETE FROM folder_competitor_items WHERE folder_id = ${numericId} AND workspace_id = ${wid};`;
    }
    await tx`
      UPDATE workspace_watchlist
      SET added_from_folder_id = NULL, updated_at = NOW()
      WHERE workspace_id = ${wid} AND added_from_folder_id = ${numericId};
    `;

    const rows = await tx`
      DELETE FROM keyword_folders
      WHERE id = ${numericId} AND workspace_id = ${wid}
      RETURNING *;
    `;
    const delRow = Array.isArray(rows) ? rows[0] || null : null;
    if (delRow) {
      if (affectedKeywordIds.length > 0) {
        await reapOrphanedKeywordsAfterUnlink(tx, affectedKeywordIds, wid);
      }
      if (affectedCompetitorIds.length > 0) {
        await reapOrphanedCreatorsAfterUnlink(tx, affectedCompetitorIds, wid);
      }
    }
    if (delRow && 'metadata' in delRow) {
      delRow.metadata = normalizeFolderMetadata(delRow.metadata);
    }
    return delRow;
  });

  invalidateFolderCache(numericId, wid);
  return deleted;
}

export async function addKeywordToFolder(sql, folderId, keywordId, notes = '', { workspaceId = null } = {}) {
  const fid = Number(folderId);
  const kid = Number(keywordId);
  if (!fid || !kid) throw new Error('Invalid folderId or keywordId');
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await assertFolderInWorkspace(sql, fid, wid);

  const [item] = await sql`
    INSERT INTO keyword_folder_items (folder_id, workspace_id, keyword_id, notes, added_at)
    VALUES (${fid}, ${wid}, ${kid}, ${String(notes || '').trim()}, NOW())
    ON CONFLICT (folder_id, keyword_id) DO UPDATE SET notes = EXCLUDED.notes
    RETURNING *;
  `;

  await runOptionalNewbornScheduleOp(sql, 'sp_add_kw_newborn_sched', (db) =>
    initializeFolderKeywordNewbornScheduleTx(db, {
      workspaceId: wid,
      folderId: fid,
      keywordIds: [kid]
    })
  );

  await sql`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${fid} AND workspace_id = ${wid};`;
  invalidateFolderCache(fid, wid);
  if (!item || typeof item !== 'object') return item;
  return {
    ...item,
    ...(typeof item.notes === 'string' ? { notes: decodeHtmlEntities(item.notes) } : {}),
    ...(item.metadata !== undefined ? { metadata: item.metadata != null ? sanitizeWireMetadata(item.metadata) : null } : {})
  };
}

export async function batchAddKeywordsToFolder(sql, folderId, keywordIds = [], { workspaceId = null } = {}) {
  const fid = Number(folderId);
  if (!fid) throw new Error('Invalid folder ID');
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await assertFolderInWorkspace(sql, fid, wid);
  const validKids = (keywordIds || []).map(Number).filter(Boolean);
  if (!validKids.length) return { added: 0 };

  const buildInsertQuery = (db) => db`
    INSERT INTO keyword_folder_items (folder_id, workspace_id, keyword_id, added_at)
    SELECT ${fid}, ${wid}, k_id, NOW()
    FROM UNNEST(${validKids}::int[]) AS k_id
    ON CONFLICT (folder_id, keyword_id) DO NOTHING
    RETURNING keyword_id;
  `;
  const buildUpdateQuery = (db) => db`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${fid} AND workspace_id = ${wid};`;

  let inserted = [];
  if (typeof sql.transaction === 'function') {
    const res = await sql.transaction([(db) => buildInsertQuery(db), (db) => buildUpdateQuery(db)]);
    inserted = res && res[0] ? res[0] : [];
  } else if (typeof sql.begin === 'function') {
    [inserted] = await sql.begin(async (tx) => {
      const rows = await buildInsertQuery(tx);
      await buildUpdateQuery(tx);
      return [rows];
    });
  } else {
    inserted = await buildInsertQuery(sql);
    await buildUpdateQuery(sql);
  }

  await runOptionalNewbornScheduleOp(sql, 'sp_batch_kw_newborn_sched', (db) =>
    initializeFolderKeywordNewbornScheduleTx(db, {
      workspaceId: wid,
      folderId: fid,
      keywordIds: validKids
    })
  );

  invalidateFolderCache(fid, wid);
  return { added: (inserted || []).length };
}

export async function removeKeywordFromFolder(sql, folderId, keywordId, { workspaceId = null } = {}) {
  const numericFolderId = parseStrictPositiveInt(folderId);
  const numericKeywordId = parseStrictPositiveInt(keywordId);
  if (!numericFolderId || !numericKeywordId) throw makeHttpError('Invalid folderId or keywordId', 400);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await assertFolderInWorkspace(sql, numericFolderId, wid);

  const deletedRow = await runInTx(sql, async (tx) => {
    const deleted = await tx`
      DELETE FROM keyword_folder_items WHERE folder_id = ${numericFolderId} AND workspace_id = ${wid} AND keyword_id = ${numericKeywordId} RETURNING keyword_id;
    `;
    await tx`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${numericFolderId} AND workspace_id = ${wid};`;
    if (Array.isArray(deleted) && deleted.length > 0) {
      await reapOrphanedKeywordsAfterUnlink(tx, [numericKeywordId], wid);
    }
    return Array.isArray(deleted) ? deleted[0] : undefined;
  });

  invalidateFolderCache(numericFolderId, wid);
  return deletedRow;
}

export async function batchRemoveKeywordsFromFolder(sql, folderId, keywordIds = [], { workspaceId = null } = {}) {
  const numericFolderId = parseStrictPositiveInt(folderId);
  if (!numericFolderId) throw makeHttpError('Invalid folder ID', 400);
  const parsedIds = parseStrictPositiveIntList(keywordIds);
  if (!parsedIds.ok) throw makeHttpError('Valid positive integer keyword_ids array is required', 400);
  const cleanIds = parsedIds.ids;
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await assertFolderInWorkspace(sql, numericFolderId, wid);

  const unlinkedIds = await runInTx(sql, async (tx) => {
    const deleted = await tx`
      DELETE FROM keyword_folder_items WHERE folder_id = ${numericFolderId} AND workspace_id = ${wid} AND keyword_id = ANY(${cleanIds}::int[]) RETURNING keyword_id;
    `;
    await tx`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${numericFolderId} AND workspace_id = ${wid};`;
    const removed = [...new Set(
      (Array.isArray(deleted) ? deleted : [])
        .map((r) => parseStrictPositiveInt(r?.keyword_id))
        .filter((n) => n !== null)
    )];
    if (removed.length > 0) {
      await reapOrphanedKeywordsAfterUnlink(tx, removed, wid);
    }
    return removed;
  });

  invalidateFolderCache(numericFolderId, wid);
  return { removed: unlinkedIds.length, removed_ids: unlinkedIds };
}
