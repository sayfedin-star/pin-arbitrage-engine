/**
 * Campaign / Project Folder CRUD & Keyword Linking Service (`< 400 LOC`)
 *
 * Supports nullable `serp_top_n` (`COALESCE(kf.serp_top_n, ws.default_serp_top_n, 25)`) and
 * per-campaign automation switches (`serp_crawl_enabled`, `newborn_crawl_enabled`, `velocity_tracking_enabled`).
 * Re-exports read, creator, domain-pinning, pruning, and liveness helpers from split siblings.
 */

import { createHttpError } from '../../http/security-and-response.mjs';
import { clampSerpTopN } from '../../lib/validators.mjs';
import { jsonbParam, runInTx, runInSavepoint } from '../../db/client.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { DEFAULT_WORKSPACE_ID, resolveVerifiedFolder, parsePositiveWorkspaceId, invalidateWorkspaceCache } from '../workspaces/context.mjs';
import { invalidateWorkspaceMutation } from '../workspaces/workspace-invalidation.mjs';
import { parseStrictPositiveInt, reapOrphanedKeywordsAfterUnlink, reapOrphanedCreatorsAfterUnlink } from '../workspaces/entity-lifecycle.mjs';
import { normalizeFolderMetadata } from './folders-crossover-helpers.mjs';
import {
  sanitizeHexColor, sanitizeFolderPinGraphRules, parseNullableCampaignSwitch,
  parseNullableTaxonomyRefreshDays, parseNullableTaxonomyIncludeRelated,
  sanitizeFolderMetadataPatch, assertUniqueCampaignNameTx
} from './folders-crud-helpers.mjs';
import { formatFolderRow, listFoldersLite, listFolders, getFolder } from './folders-read.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { stripPgNulAndLoneSurrogates } from '../../domain/pg-payload-guards.mjs';
import { computeNextNewbornRehuntAt, parseNullableNewbornCadenceDays } from '../newborn/settings-schedule.mjs';
import { resolveEffectiveFolderCadenceDays, initializeFolderKeywordNewbornScheduleTx, syncFolderNewbornScheduleOnUpdate } from '../newborn/cadence-store.mjs';

export { listFoldersLite, listFolders, getFolder };
export { linkCreatorToFolder, unlinkCreatorFromFolder, listFolderCreators, listFolderCreatorsWithDiscovery, toggleFolderCreatorTracking, autoDiscoverFolderCreatorsForKeyword } from './folders-creators.mjs';
export { pinDomainToFolder, unpinDomainFromFolder, listFolderPinnedDomains, pruneFolderPins, getFoldersForKeyword } from './folders-pruning.mjs';

const VALID_FOLDER_STATUSES = ['active', 'archived', 'paused', 'completed'];

function cleanOptionalString(val, fieldName, maxLen = null) {
  if (val === undefined || val === null) return null;
  if (typeof val !== 'string') throw createHttpError(400, `${fieldName} must be a string.`);
  const cleaned = stripPgNulAndLoneSurrogates(val).trim();
  if (maxLen !== null && cleaned.length > maxLen) {
    throw createHttpError(400, `${fieldName} must be ${maxLen} characters or fewer.`);
  }
  return cleaned;
}

function parseOptionalSerpTopN(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw createHttpError(400, 'serp_top_n must be a finite number or null.');
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) throw createHttpError(400, 'serp_top_n must be a finite number or null.');
  return clampSerpTopN(n);
}

function parseAutoTrackSerpCreators(raw) {
  return (raw === undefined || raw === null || raw === '')
    ? null
    : parseNullableCampaignSwitch(raw, 'auto_track_serp_creators');
}

function extractUniquePositiveIds(rows, key) {
  return [...new Set(
    (Array.isArray(rows) ? rows : [])
      .map((r) => parseStrictPositiveInt(r?.[key]))
      .filter((n) => n !== null)
  )];
}

async function runOptionalNewbornScheduleOp(db, spName, fn) {
  try {
    if (typeof db?.savepoint === 'function') {
      await runInSavepoint(db, spName, fn);
    } else {
      await fn(db);
    }
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[folders-crud] ${spName} warning:`, err?.message || String(err));
  }
}

function applyTaxonomyMetadataOverride(meta, key, parsed, initialStrip = false) {
  let strip = Boolean(initialStrip);
  let nextMeta = meta;
  if (nextMeta && Object.prototype.hasOwnProperty.call(nextMeta, key) && nextMeta[key] === null) {
    strip = true;
    delete nextMeta[key];
  }
  if (parsed.provided) {
    if (parsed.value === null) {
      strip = true;
      if (nextMeta) delete nextMeta[key];
    } else {
      strip = false;
      nextMeta = { ...(nextMeta || {}), [key]: parsed.value };
    }
  }
  return { meta: nextMeta, strip };
}

export async function createFolder(sql, {
  name, description = '', color = '#ec4899', icon = 'folder', projectId = undefined, project_id = undefined,
  workspaceId = DEFAULT_WORKSPACE_ID, serp_top_n = null,
  serp_crawl_enabled = true, newborn_crawl_enabled = true, velocity_tracking_enabled = true,
  newborn_cadence_days = null, taxonomy_refresh_days = undefined, taxonomy_scope_include_related = undefined,
  auto_track_serp_creators = undefined,
  pin_graph_rules = {}, status = 'active', metadata = {}
}) {
  const cleanName = typeof name === 'string' ? stripPgNulAndLoneSurrogates(name).trim() : '';
  if (!cleanName) throw createHttpError(400, 'Folder name is required.');
  if (cleanName.length > 255) throw createHttpError(400, 'Folder name must be 255 characters or fewer.');
  const cleanDescription = cleanOptionalString(description, 'description') ?? '';
  const cleanIcon = cleanOptionalString(icon, 'icon', 64) || 'folder';
  const cleanProjectId = cleanOptionalString(projectId !== undefined ? projectId : (project_id !== undefined ? project_id : 'default'), 'project_id', 64) || 'default';
  if (status !== null && status !== undefined && typeof status !== 'string') {
    throw createHttpError(400, 'Invalid folder status. Allowed values: active, archived, paused, completed');
  }

  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanSerpTopN = parseOptionalSerpTopN(serp_top_n);
  const cleanSerpCrawl = parseNullableCampaignSwitch(serp_crawl_enabled, 'serp_crawl_enabled') ?? true;
  const cleanNewbornCrawl = parseNullableCampaignSwitch(newborn_crawl_enabled, 'newborn_crawl_enabled') ?? true;
  const cleanVelocityTrack = parseNullableCampaignSwitch(velocity_tracking_enabled, 'velocity_tracking_enabled') ?? true;
  const parsedCadence = parseNullableNewbornCadenceDays(newborn_cadence_days);
  const cleanCadenceDays = parsedCadence.provided ? parsedCadence.value : null;
  const cleanAutoTrackCreators = parseAutoTrackSerpCreators(auto_track_serp_creators);
  const cleanColor = sanitizeHexColor(color, '#ec4899');
  const cleanPinGraphRules = sanitizeFolderPinGraphRules(pin_graph_rules);
  const statusStr = String(status ?? 'active').trim().toLowerCase();
  const cleanStatus = VALID_FOLDER_STATUSES.includes(statusStr) ? statusStr : 'active';

  let cleanMetadata = { ...sanitizeFolderMetadataPatch(metadata), status: cleanStatus };
  cleanMetadata = applyTaxonomyMetadataOverride(cleanMetadata, 'taxonomy_refresh_days', parseNullableTaxonomyRefreshDays(taxonomy_refresh_days)).meta;
  cleanMetadata = applyTaxonomyMetadataOverride(cleanMetadata, 'taxonomy_scope_include_related', parseNullableTaxonomyIncludeRelated(taxonomy_scope_include_related)).meta;

  const effectiveDays = cleanNewbornCrawl
    ? await resolveEffectiveFolderCadenceDays(sql, { workspaceId: wid, explicitCadenceDays: cleanCadenceDays })
    : 0;
  const initialNextHuntAt = cleanNewbornCrawl
    ? computeNextNewbornRehuntAt({ cadenceDays: effectiveDays, emptyCycles: 0 })
    : null;

  const created = await runInTx(sql, async (tx) => {
    await assertUniqueCampaignNameTx(tx, { workspaceId: wid, name: cleanName });
    const rows = await tx`
      INSERT INTO keyword_folders (
        name, description, color, icon, project_id, workspace_id,
        serp_top_n, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled,
        newborn_cadence_days, newborn_next_hunt_at, auto_track_serp_creators,
        pin_graph_rules, metadata, created_at, updated_at
      ) VALUES (
        ${cleanName}, ${cleanDescription}, ${cleanColor}, ${cleanIcon},
        ${cleanProjectId}, ${wid},
        ${cleanSerpTopN}, ${cleanSerpCrawl}, ${cleanNewbornCrawl}, ${cleanVelocityTrack},
        ${cleanCadenceDays}, ${initialNextHuntAt}::timestamptz, ${cleanAutoTrackCreators},
        ${jsonbParam(tx, cleanPinGraphRules)}, ${jsonbParam(tx, cleanMetadata)},
        NOW(), NOW()
      )
      RETURNING *;
    `;
    return Array.isArray(rows) ? rows[0] || null : null;
  });
  if (!created) return null;
  if (cleanMetadata.taxonomy_refresh_days === undefined) {
    const wsRows = await sql`SELECT extraction_targets FROM workspace_settings WHERE workspace_id = ${wid} LIMIT 1;`
      .catch((err) => { if (isFatalPgSqlError(err)) throw err; return []; });
    if (wsRows?.[0]?.extraction_targets !== undefined) created.ws_extraction_targets = wsRows[0].extraction_targets;
  }
  invalidateWorkspaceMutation(wid, { folderId: created.id, scopes: ['folders'] });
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

  const cleanName = name !== undefined ? stripPgNulAndLoneSurrogates(typeof name === 'string' ? name : '').trim() : null;
  if (name !== undefined && (typeof name !== 'string' || !cleanName)) throw createHttpError(400, 'Folder name cannot be empty.');
  if (cleanName !== null && cleanName.length > 255) throw createHttpError(400, 'Folder name must be 255 characters or fewer.');
  const cleanDescription = cleanOptionalString(description, 'description');
  const cleanIcon = cleanOptionalString(icon, 'icon', 64);
  const cleanColor = color !== undefined ? sanitizeHexColor(color) : null;

  const hasSerpTopN = serp_top_n !== undefined;
  const cleanSerpTopN = hasSerpTopN ? parseOptionalSerpTopN(serp_top_n) : null;
  const parsedCadence = parseNullableNewbornCadenceDays(newborn_cadence_days);
  const hasCadenceDays = parsedCadence.provided;
  const cleanCadenceDays = parsedCadence.value;
  const hasAutoTrackCreators = auto_track_serp_creators !== undefined;
  const cleanAutoTrackCreators = parseAutoTrackSerpCreators(auto_track_serp_creators);

  const cleanSerpCrawl = parseNullableCampaignSwitch(serp_crawl_enabled, 'serp_crawl_enabled');
  const cleanNewbornCrawl = parseNullableCampaignSwitch(newborn_crawl_enabled, 'newborn_crawl_enabled');
  const cleanVelocityTrack = parseNullableCampaignSwitch(velocity_tracking_enabled, 'velocity_tracking_enabled');
  const cleanPinGraphRules = pin_graph_rules !== undefined ? sanitizeFolderPinGraphRules(pin_graph_rules) : null;

  const baseMeta = metadata !== undefined ? sanitizeFolderMetadataPatch(metadata) : null;
  const taxRefState = applyTaxonomyMetadataOverride(baseMeta, 'taxonomy_refresh_days', parseNullableTaxonomyRefreshDays(taxonomy_refresh_days), reset_taxonomy_refresh_days);
  const taxIncState = applyTaxonomyMetadataOverride(taxRefState.meta, 'taxonomy_scope_include_related', parseNullableTaxonomyIncludeRelated(taxonomy_scope_include_related), reset_taxonomy_scope_include_related);
  let cleanMetadata = taxIncState.meta;
  const stripTaxonomyRefreshKey = taxRefState.strip;
  const stripTaxonomyIncRelKey = taxIncState.strip;

  if (status !== undefined) {
    const normalizedStatus = typeof status === 'string' ? status.trim().toLowerCase() : '';
    if (!VALID_FOLDER_STATUSES.includes(normalizedStatus)) {
      throw createHttpError(400, 'Invalid folder status. Allowed values: active, archived, paused, completed');
    }
    cleanMetadata = { ...(cleanMetadata || {}), status: normalizedStatus };
  }
  const hasMetadataMutation = cleanMetadata !== null || stripTaxonomyRefreshKey || stripTaxonomyIncRelKey;

  const updated = await runInTx(sql, async (tx) => {
    if (cleanName !== null) {
      await assertUniqueCampaignNameTx(tx, { workspaceId: wid, name: cleanName, excludeFolderId: fid });
    }
    const rows = await tx`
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
          WHEN ${cleanPinGraphRules !== null} THEN ${jsonbParam(tx, cleanPinGraphRules ?? {})}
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
          ) || ${jsonbParam(tx, cleanMetadata ?? {})}
          ELSE metadata
        END,
        updated_at = NOW()
      WHERE id = ${fid} AND workspace_id = ${wid}
      RETURNING *;
    `;
    return Array.isArray(rows) ? rows[0] || null : null;
  });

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

  invalidateWorkspaceMutation(wid, { folderId: fid, scopes: ['folders', 'taxonomy'] });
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
    const affectedKeywordIds = extractUniquePositiveIds(
      await tx`SELECT keyword_id FROM keyword_folder_items WHERE folder_id = ${numericId} AND workspace_id = ${wid};`,
      'keyword_id'
    );
    const affectedCompetitorIds = extractUniquePositiveIds(
      await tx`SELECT competitor_id FROM folder_competitor_items WHERE folder_id = ${numericId} AND workspace_id = ${wid};`,
      'competitor_id'
    );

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

    const rows = await tx`DELETE FROM keyword_folders WHERE id = ${numericId} AND workspace_id = ${wid} RETURNING *;`;
    const delRow = Array.isArray(rows) ? rows[0] || null : null;
    if (delRow) {
      if (affectedKeywordIds.length > 0) await reapOrphanedKeywordsAfterUnlink(tx, affectedKeywordIds, wid);
      if (affectedCompetitorIds.length > 0) await reapOrphanedCreatorsAfterUnlink(tx, affectedCompetitorIds, wid);
      if ('metadata' in delRow) delRow.metadata = normalizeFolderMetadata(delRow.metadata);
    }
    return delRow;
  });

  invalidateWorkspaceMutation(wid, { folderId: numericId, scopes: ['folders', 'taxonomy', 'newborn', 'pulse'] });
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
    VALUES (${fid}, ${wid}, ${kid}, ${stripPgNulAndLoneSurrogates(notes || '').trim()}, NOW())
    ON CONFLICT (folder_id, keyword_id) DO UPDATE SET notes = EXCLUDED.notes
    RETURNING *;
  `;

  await runOptionalNewbornScheduleOp(sql, 'sp_add_kw_newborn_sched', (db) =>
    initializeFolderKeywordNewbornScheduleTx(db, { workspaceId: wid, folderId: fid, keywordIds: [kid] })
  );

  await sql`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${fid} AND workspace_id = ${wid};`;
  invalidateWorkspaceMutation(wid, { folderId: fid, keywordId: kid, scopes: ['folders', 'keywords', 'taxonomy'] });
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
    initializeFolderKeywordNewbornScheduleTx(db, { workspaceId: wid, folderId: fid, keywordIds: validKids })
  );

  invalidateWorkspaceMutation(wid, { folderId: fid, keywordIds: validKids, scopes: ['folders', 'keywords', 'taxonomy'] });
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

  invalidateWorkspaceMutation(wid, { folderId: numericFolderId, keywordId: numericKeywordId, scopes: ['folders', 'keywords', 'taxonomy'] });
  return deletedRow;
}
