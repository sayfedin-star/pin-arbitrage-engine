/**
 * Campaign / Project Folder CRUD & Keyword Linking Service (`< 500 LOC`)
 *
 * Supports nullable `serp_top_n` (`COALESCE(kf.serp_top_n, ws.default_serp_top_n, 25)`) and
 * per-campaign automation switches (`serp_crawl_enabled`, `newborn_crawl_enabled`, `velocity_tracking_enabled`).
 * Re-exports read, creator, domain-pinning, pruning, and liveness helpers from split `< 500 LOC` siblings.
 */

import { createHttpError } from '../../http/security-and-response.mjs';
import { invalidateFolderCache, invalidateWorkspaceCaches } from '../../lib/cache-registry.mjs';
import { jsonbParam, runInTx, runInSavepoint } from '../../db/client.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  resolveVerifiedFolder,
  parsePositiveWorkspaceId,
  invalidateWorkspaceCache
} from '../workspaces/context.mjs';
import {
  parseStrictPositiveInt,
  reapOrphanedKeywordsAfterUnlink,
  reapOrphanedCreatorsAfterUnlink
} from '../workspaces/entity-lifecycle.mjs';
import { normalizeFolderMetadata } from './folders-crossover-helpers.mjs';
import {
  isAliveFolderCreatorRow,
  sanitizeHexColor,
  sanitizeFolderPinGraphRules,
  parseNullableCampaignSwitch,
  parseNullableTaxonomyRefreshDays,
  parseNullableTaxonomyIncludeRelated,
  sanitizeFolderMetadataPatch
} from './folders-crud-helpers.mjs';
import { formatFolderRow, listFoldersLite, listFolders, getFolder } from './folders-read.mjs';
import { isPgProgrammingError } from './trends-cache.mjs';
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
  newborn_cadence_days = null, taxonomy_refresh_days = undefined, taxonomy_scope_include_related = undefined,
  auto_track_serp_creators = undefined,
  pin_graph_rules = {}, status = 'active', metadata = {}
}) {
  if (typeof name !== 'string' || !name.trim()) throw createHttpError(400, 'Folder name is required.');
  const cleanName = name.trim();
  if (cleanName.length > 255) throw createHttpError(400, 'Folder name must be 255 characters or fewer.');
  if (description !== null && description !== undefined && typeof description !== 'string') throw createHttpError(400, 'description must be a string.');
  if (icon !== null && icon !== undefined && typeof icon !== 'string') throw createHttpError(400, 'icon must be a string.');
  if (projectId !== null && projectId !== undefined && typeof projectId !== 'string') throw createHttpError(400, 'project_id must be a string.');
  if (status !== null && status !== undefined && typeof status !== 'string') {
    throw createHttpError(400, 'Invalid folder status. Allowed values: active, archived, paused, completed');
  }

  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  let cleanSerpTopN = null;
  if (serp_top_n !== null && serp_top_n !== undefined && serp_top_n !== '') {
    if (typeof serp_top_n !== 'number' && typeof serp_top_n !== 'string') {
      throw createHttpError(400, 'serp_top_n must be a finite number or null.');
    }
    const rawTopN = Number(serp_top_n);
    if (!Number.isFinite(rawTopN)) throw createHttpError(400, 'serp_top_n must be a finite number or null.');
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
  const parsedTaxRefresh = parseNullableTaxonomyRefreshDays(taxonomy_refresh_days);
  const parsedTaxIncRel = parseNullableTaxonomyIncludeRelated(taxonomy_scope_include_related);
  const cleanMetadata = { ...sanitizeFolderMetadataPatch(metadata), status: cleanStatus };
  if (parsedTaxRefresh.provided) {
    if (parsedTaxRefresh.value === null) delete cleanMetadata.taxonomy_refresh_days;
    else cleanMetadata.taxonomy_refresh_days = parsedTaxRefresh.value;
  } else if (cleanMetadata.taxonomy_refresh_days === null) {
    delete cleanMetadata.taxonomy_refresh_days;
  }
  if (parsedTaxIncRel.provided) {
    if (parsedTaxIncRel.value === null) delete cleanMetadata.taxonomy_scope_include_related;
    else cleanMetadata.taxonomy_scope_include_related = parsedTaxIncRel.value;
  } else if (cleanMetadata.taxonomy_scope_include_related === null) {
    delete cleanMetadata.taxonomy_scope_include_related;
  }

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
  if (!created) return null;
  if (cleanMetadata.taxonomy_refresh_days === undefined) {
    const wsRows = await sql`SELECT extraction_targets FROM workspace_settings WHERE workspace_id = ${wid} LIMIT 1;`
      .catch((err) => { if (isPgProgrammingError(err)) throw err; return []; });
    if (wsRows?.[0]?.extraction_targets !== undefined) created.ws_extraction_targets = wsRows[0].extraction_targets;
  }
  invalidateFolderCache(created.id, wid);
  invalidateWorkspaceCache(sql);
  return formatFolderRow(created, wid);
}

export async function updateFolder(sql, folderId, {
  name, description, color, icon, status, serp_top_n,
  serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled,
  newborn_cadence_days, taxonomy_refresh_days, reset_taxonomy_refresh_days = false,
  taxonomy_scope_include_related, reset_taxonomy_scope_include_related = false,
  auto_track_serp_creators,
  pin_graph_rules, workspaceId = DEFAULT_WORKSPACE_ID, metadata
}) {
  const fid = Number(folderId);
  if (!fid || !Number.isInteger(fid) || fid <= 0) throw createHttpError(400, 'Invalid folder ID');
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw createHttpError(400, 'Folder name cannot be empty.');
  const cleanName = name !== undefined ? name.trim() : null;
  if (cleanName !== null && cleanName.length > 255) throw createHttpError(400, 'Folder name must be 255 characters or fewer.');
  if (description !== undefined && description !== null && typeof description !== 'string') throw createHttpError(400, 'description must be a string.');
  if (icon !== undefined && icon !== null && typeof icon !== 'string') throw createHttpError(400, 'icon must be a string.');
  const cleanDescription = (description !== undefined && description !== null) ? description.trim() : null;
  const cleanIcon = (icon !== undefined && icon !== null) ? icon.trim() : null;
  const cleanColor = color !== undefined ? sanitizeHexColor(color) : null;

  const hasSerpTopN = serp_top_n !== undefined;
  let cleanSerpTopN = null;
  if (hasSerpTopN && serp_top_n !== null && serp_top_n !== '') {
    if (typeof serp_top_n !== 'number' && typeof serp_top_n !== 'string') {
      throw createHttpError(400, 'serp_top_n must be a finite number or null.');
    }
    const n = Number(serp_top_n);
    if (!Number.isFinite(n)) throw createHttpError(400, 'serp_top_n must be a finite number or null.');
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
  let stripTaxonomyRefreshKey = Boolean(reset_taxonomy_refresh_days);
  let stripTaxonomyIncRelKey = Boolean(reset_taxonomy_scope_include_related);
  if (cleanMetadata && Object.prototype.hasOwnProperty.call(cleanMetadata, 'taxonomy_refresh_days') && cleanMetadata.taxonomy_refresh_days === null) {
    stripTaxonomyRefreshKey = true;
    delete cleanMetadata.taxonomy_refresh_days;
  }
  if (cleanMetadata && Object.prototype.hasOwnProperty.call(cleanMetadata, 'taxonomy_scope_include_related') && cleanMetadata.taxonomy_scope_include_related === null) {
    stripTaxonomyIncRelKey = true;
    delete cleanMetadata.taxonomy_scope_include_related;
  }
  const parsedTaxRefresh = parseNullableTaxonomyRefreshDays(taxonomy_refresh_days);
  if (parsedTaxRefresh.provided) {
    if (parsedTaxRefresh.value === null) {
      stripTaxonomyRefreshKey = true;
      if (cleanMetadata) delete cleanMetadata.taxonomy_refresh_days;
    } else {
      stripTaxonomyRefreshKey = false;
      cleanMetadata = { ...(cleanMetadata || {}), taxonomy_refresh_days: parsedTaxRefresh.value };
    }
  }
  const parsedTaxIncRel = parseNullableTaxonomyIncludeRelated(taxonomy_scope_include_related);
  if (parsedTaxIncRel.provided) {
    if (parsedTaxIncRel.value === null) {
      stripTaxonomyIncRelKey = true;
      if (cleanMetadata) delete cleanMetadata.taxonomy_scope_include_related;
    } else {
      stripTaxonomyIncRelKey = false;
      cleanMetadata = { ...(cleanMetadata || {}), taxonomy_scope_include_related: parsedTaxIncRel.value };
    }
  }
  if (status !== undefined) {
    const validStatuses = ['active', 'archived', 'paused', 'completed'];
    const normalizedStatus = typeof status === 'string' ? status.trim().toLowerCase() : '';
    if (!validStatuses.includes(normalizedStatus)) {
      throw createHttpError(400, 'Invalid folder status. Allowed values: active, archived, paused, completed');
    }
    cleanMetadata = { ...(cleanMetadata || {}), status: normalizedStatus };
  }
  const hasMetadataMutation = cleanMetadata !== null || stripTaxonomyRefreshKey || stripTaxonomyIncRelKey;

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
        WHEN ${hasMetadataMutation} THEN (
          CASE
            WHEN ${stripTaxonomyIncRelKey} THEN (
              CASE
                WHEN ${stripTaxonomyRefreshKey} THEN (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) - 'taxonomy_refresh_days'
                ELSE (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)
              END
            ) - 'taxonomy_scope_include_related'
            WHEN ${stripTaxonomyRefreshKey} THEN (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) - 'taxonomy_refresh_days'
            ELSE (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)
          END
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
  invalidateWorkspaceCaches(wid, { folderId: fid, scopes: ['folders', 'taxonomy'] });
  if (!updated) return null;
  const fullFolder = await getFolder(sql, fid, { workspaceId: wid });
  return fullFolder || formatFolderRow(updated, wid);
}

export async function deleteFolder(sql, folderId, { workspaceId = DEFAULT_WORKSPACE_ID, verifiedFolder = null } = {}) {
  const numericId = parseStrictPositiveInt(folderId);
  if (!numericId) throw createHttpError(400, 'Invalid folder ID');
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, numericId, wid, verifiedFolder);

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
  invalidateWorkspaceCache(sql);
  return deleted;
}

export async function addKeywordToFolder(sql, folderId, keywordId, notes = '', { workspaceId = null, verifiedFolder = null } = {}) {
  const fid = Number(folderId);
  const kid = Number(keywordId);
  if (!fid || !kid) throw new Error('Invalid folderId or keywordId');
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);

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

export async function batchAddKeywordsToFolder(sql, folderId, keywordIds = [], { workspaceId = null, verifiedFolder = null } = {}) {
  const fid = Number(folderId);
  if (!fid) throw new Error('Invalid folder ID');
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  const validKids = Array.from(new Set(
    (keywordIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0)
  )).sort((a, b) => a - b);
  if (!validKids.length) return { added: 0 };

  const buildInsertQuery = (db) => db`
    INSERT INTO keyword_folder_items (folder_id, workspace_id, keyword_id, added_at)
    SELECT ${fid}, ${wid}, k_id, NOW()
    FROM UNNEST(${validKids}::int[]) AS k_id
    ORDER BY k_id ASC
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

export async function removeKeywordFromFolder(sql, folderId, keywordId, { workspaceId = null, verifiedFolder = null } = {}) {
  const numericFolderId = parseStrictPositiveInt(folderId);
  const numericKeywordId = parseStrictPositiveInt(keywordId);
  if (!numericFolderId || !numericKeywordId) throw createHttpError(400, 'Invalid folderId or keywordId');
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, numericFolderId, wid, verifiedFolder);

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
