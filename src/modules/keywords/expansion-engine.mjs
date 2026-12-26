/**
 * src/modules/keywords/expansion-engine.mjs
 *
 * Layer-3 Canonical 4-Source Zero-Cookie Keyword Expansion Engine (`< 300 LOC`).
 * Persists all 11 canonical `source_type` values into `public.keyword_expansions`.
 */

import { jsonbParam, runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { invalidateWorkspaceMutation } from '../workspaces/workspace-invalidation.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  invalidateWorkspaceCache
} from '../workspaces/context.mjs';
import {
  MAX_INTAKE_KEYWORDS,
  parseCampaignSelectionInputs,
  createCampaignRequiredError,
  findOrCreateCampaignFolderTx
} from './intake-helpers.mjs';
import {
  SOURCE_TYPE_SET,
  ROUTING_STATUS_SET,
  cleanTermText,
  formatCapsuleTerm,
  extractRankedGuidesFromSearchResponse,
  buildRankedGuideExpansionItems,
  buildInterestExpansionItems,
  buildTypeaheadExpansionItems,
  buildTrendsExpansionItems,
  sanitizeExpansionRow
} from './expansion-mappers.mjs';
import {
  prepareExpansionUpsertRows,
  routeExpansionsViaIntake
} from './expansion-engine-helpers.mjs';

export {
  formatCapsuleTerm,
  extractRankedGuidesFromSearchResponse
};

export function handleExpansionPersistError(label) {
  return (err) => {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[keywords/expansion-engine] Failed to persist ${label} expansions:`, redactSecrets(err?.message || String(err)));
  };
}

/**
 * Deduplicates by `(workspace_id, seed_term, expanded_term, source_type, country)`,
 * sorts deterministically, and bulk-upserts into `public.keyword_expansions`.
 */
export async function upsertKeywordExpansionsBatch(sqlOrTx, items = [], defaults = {}) {
  if (typeof sqlOrTx !== 'function' || !Array.isArray(items) || items.length === 0) {
    return { upserted_count: 0, items: [] };
  }

  const rows = prepareExpansionUpsertRows(items, defaults);
  if (rows.length === 0) return { upserted_count: 0, items: [] };

  const saved = await sqlOrTx`
    INSERT INTO keyword_expansions (
      workspace_id, folder_id, cluster_id, seed_keyword_id, seed_pin_id,
      seed_term, expanded_term, interest_slug, display_label, source_type, hop_depth, country,
      l1_interest, interest_id, idea_url, search_volume, has_taxonomy,
      weekly_change, monthly_change, yearly_change, predicted_90d_growth,
      predicted_peak_date, seasonality_score, expansion_score,
      dominant_color, image_url, routing_status, metadata, discovered_at, updated_at
    )
    SELECT
      r.workspace_id, r.folder_id, r.cluster_id, r.seed_keyword_id, r.seed_pin_id,
      r.seed_term, r.expanded_term, r.interest_slug, r.display_label, r.source_type, r.hop_depth, r.country,
      r.l1_interest, r.interest_id, r.idea_url, r.search_volume, COALESCE(r.has_taxonomy, FALSE),
      r.weekly_change, r.monthly_change, r.yearly_change, r.predicted_90d_growth,
      NULLIF(r.predicted_peak_date, '')::date, r.seasonality_score, COALESCE(r.expansion_score, 0),
      r.dominant_color, r.image_url, COALESCE(r.routing_status, 'suggested'), COALESCE(r.metadata, '{}'::jsonb),
      NOW(), NOW()
    FROM jsonb_to_recordset(${jsonbParam(sqlOrTx, rows)}) AS r(
      workspace_id int, folder_id int, cluster_id bigint, seed_keyword_id int, seed_pin_id varchar,
      seed_term text, expanded_term text, interest_slug text, display_label text, source_type varchar, hop_depth smallint,
      country char(2), l1_interest varchar, interest_id varchar, idea_url text, search_volume bigint,
      has_taxonomy boolean, weekly_change double precision, monthly_change double precision,
      yearly_change double precision, predicted_90d_growth double precision, predicted_peak_date text,
      seasonality_score double precision, expansion_score double precision, dominant_color varchar,
      image_url text, routing_status varchar, metadata jsonb
    )
    ORDER BY r.seed_term ASC, r.expanded_term ASC, r.source_type ASC, r.country ASC
    ON CONFLICT (workspace_id, seed_term, expanded_term, source_type, country) DO UPDATE SET
      folder_id = COALESCE(EXCLUDED.folder_id, keyword_expansions.folder_id),
      cluster_id = COALESCE(EXCLUDED.cluster_id, keyword_expansions.cluster_id),
      seed_keyword_id = COALESCE(EXCLUDED.seed_keyword_id, keyword_expansions.seed_keyword_id),
      seed_pin_id = COALESCE(EXCLUDED.seed_pin_id, keyword_expansions.seed_pin_id),
      interest_slug = EXCLUDED.interest_slug,
      display_label = COALESCE(NULLIF(EXCLUDED.display_label, ''), keyword_expansions.display_label),
      hop_depth = LEAST(keyword_expansions.hop_depth, EXCLUDED.hop_depth),
      l1_interest = COALESCE(NULLIF(EXCLUDED.l1_interest, ''), keyword_expansions.l1_interest),
      interest_id = COALESCE(NULLIF(EXCLUDED.interest_id, ''), keyword_expansions.interest_id),
      idea_url = COALESCE(NULLIF(EXCLUDED.idea_url, ''), keyword_expansions.idea_url),
      search_volume = COALESCE(EXCLUDED.search_volume, keyword_expansions.search_volume),
      has_taxonomy = keyword_expansions.has_taxonomy OR EXCLUDED.has_taxonomy,
      weekly_change = COALESCE(EXCLUDED.weekly_change, keyword_expansions.weekly_change),
      monthly_change = COALESCE(EXCLUDED.monthly_change, keyword_expansions.monthly_change),
      yearly_change = COALESCE(EXCLUDED.yearly_change, keyword_expansions.yearly_change),
      predicted_90d_growth = COALESCE(EXCLUDED.predicted_90d_growth, keyword_expansions.predicted_90d_growth),
      predicted_peak_date = COALESCE(EXCLUDED.predicted_peak_date, keyword_expansions.predicted_peak_date),
      seasonality_score = COALESCE(EXCLUDED.seasonality_score, keyword_expansions.seasonality_score),
      expansion_score = GREATEST(COALESCE(keyword_expansions.expansion_score, 0), COALESCE(EXCLUDED.expansion_score, 0)),
      dominant_color = COALESCE(NULLIF(EXCLUDED.dominant_color, ''), keyword_expansions.dominant_color),
      image_url = COALESCE(NULLIF(EXCLUDED.image_url, ''), keyword_expansions.image_url),
      metadata = COALESCE(keyword_expansions.metadata, '{}'::jsonb) || COALESCE(EXCLUDED.metadata, '{}'::jsonb),
      updated_at = NOW()
    RETURNING id, seed_term, expanded_term, display_label, source_type, hop_depth, expansion_score, routing_status;
  `;

  return {
    upserted_count: Array.isArray(saved) && saved.length > 0 ? saved.length : rows.length,
    items: Array.isArray(saved) && saved.length > 0 ? saved : rows
  };
}

export async function persistSearchRankedGuides(sqlOrTx, {
  workspaceId = DEFAULT_WORKSPACE_ID, folderId = null, clusterId = null, seedKeywordId = null,
  seedPinId = null, seedTerm = '', guides = [], mode = 'smart_compound', sourceType = 'serp_capsule',
  hopDepth = 1, country = 'US'
} = {}) {
  const cleanSeed = cleanTermText(seedTerm, 200).toLowerCase();
  if (!cleanSeed || !Array.isArray(guides) || guides.length === 0) return { upserted_count: 0, items: [] };
  const items = buildRankedGuideExpansionItems(cleanSeed, guides, { mode, sourceType });
  return await upsertKeywordExpansionsBatch(sqlOrTx, items, {
    workspaceId, folderId, clusterId, seedKeywordId, seedPinId, seedTerm: cleanSeed, sourceType, hopDepth, country
  });
}

export async function persistInterestExpansions(sqlOrTx, {
  workspaceId = DEFAULT_WORKSPACE_ID, folderId = null, clusterId = null, seedKeywordId = null,
  seedTerm = '', relatedInterests = [], ideasPivots = [], hopDepth = 1, country = 'US'
} = {}) {
  const cleanSeed = cleanTermText(seedTerm, 200).toLowerCase();
  if (!cleanSeed) return { upserted_count: 0, items: [] };
  const items = buildInterestExpansionItems(cleanSeed, relatedInterests, ideasPivots);
  return await upsertKeywordExpansionsBatch(sqlOrTx, items, {
    workspaceId, folderId, clusterId, seedKeywordId, seedTerm: cleanSeed, hopDepth, country
  });
}

export async function persistTypeaheadExpansions(sqlOrTx, {
  workspaceId = DEFAULT_WORKSPACE_ID, folderId = null, clusterId = null, seedKeywordId = null,
  seedTerm = '', suggestions = [], sourceType = 'typeahead', hopDepth = 1, country = 'US'
} = {}) {
  const cleanSeed = cleanTermText(seedTerm, 200).toLowerCase();
  if (!cleanSeed || !Array.isArray(suggestions) || suggestions.length === 0) return { upserted_count: 0, items: [] };
  const items = buildTypeaheadExpansionItems(cleanSeed, suggestions, sourceType);
  return await upsertKeywordExpansionsBatch(sqlOrTx, items, {
    workspaceId, folderId, clusterId, seedKeywordId, seedTerm: cleanSeed, hopDepth, country
  });
}

export async function persistTrendsExpansions(sqlOrTx, {
  workspaceId = DEFAULT_WORKSPACE_ID, folderId = null, clusterId = null, seedKeywordId = null,
  seedTerm = '', items = [], sourceType = 'trends_related', hopDepth = 1, country = 'US', l1Interest = null
} = {}) {
  const cleanSeed = cleanTermText(seedTerm || l1Interest || 'pinterest_trends', 200).toLowerCase();
  if (!Array.isArray(items) || items.length === 0) return { upserted_count: 0, items: [] };
  const normalized = buildTrendsExpansionItems(cleanSeed, items, { sourceType, l1Interest });
  return await upsertKeywordExpansionsBatch(sqlOrTx, normalized, {
    workspaceId, folderId, clusterId, seedKeywordId, seedTerm: cleanSeed, hopDepth, country
  });
}

export async function listKeywordExpansions(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID, folderId = null, seedKeywordId = null, seedPinId = null,
  clusterId = null, seedTerm = null, sourceTypes = null, sourceType = null, routingStatus = null, status = null, limit = 200, offset = 0
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const kwId = Number.isInteger(Number(seedKeywordId)) && Number(seedKeywordId) > 0 ? Number(seedKeywordId) : null;
  const cid = Number.isInteger(Number(clusterId)) && Number(clusterId) > 0 ? Number(clusterId) : null;
  const cleanPin = seedPinId ? String(seedPinId).trim() : null;
  const cleanSeed = seedTerm ? cleanTermText(seedTerm, 200).toLowerCase() : null;
  const rawSources = Array.isArray(sourceTypes) ? sourceTypes : (sourceType ? [sourceType] : null);
  const cleanSources = rawSources && rawSources.length > 0
    ? rawSources.map((s) => String(s || '').trim().toLowerCase()).filter((s) => SOURCE_TYPE_SET.has(s))
    : null;
  const rawStatus = routingStatus ?? status;
  const cleanStatus = rawStatus && ROUTING_STATUS_SET.has(String(rawStatus).trim()) ? String(rawStatus).trim() : null;
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));
  const safeOffset = Math.max(0, Number(offset) || 0);

  const rows = await sql`
    SELECT
      id, workspace_id, folder_id, cluster_id, seed_keyword_id, seed_pin_id,
      seed_term, expanded_term, display_label, source_type, hop_depth, country,
      l1_interest, interest_id, idea_url, search_volume, has_taxonomy,
      weekly_change, monthly_change, yearly_change, predicted_90d_growth,
      predicted_peak_date, seasonality_score, expansion_score,
      dominant_color, image_url, routing_status, tracked_keyword_id,
      metadata, discovered_at, updated_at
    FROM keyword_expansions
    WHERE workspace_id = ${wid}
      AND (${fid}::int IS NULL OR folder_id = ${fid}::int)
      AND (${kwId}::int IS NULL OR seed_keyword_id = ${kwId}::int)
      AND (${cid}::bigint IS NULL OR cluster_id = ${cid}::bigint)
      AND (${cleanPin}::text IS NULL OR seed_pin_id = ${cleanPin})
      AND (${cleanSeed}::text IS NULL OR LOWER(seed_term) = ${cleanSeed})
      AND (${cleanSources}::text[] IS NULL OR source_type = ANY(${cleanSources}::text[]))
      AND (${cleanStatus}::text IS NULL OR routing_status = ${cleanStatus})
    ORDER BY expansion_score DESC, updated_at DESC, id DESC
    LIMIT ${safeLimit}
    OFFSET ${safeOffset};
  `;
  return (rows || []).map(sanitizeExpansionRow);
}

export async function routeKeywordExpansions(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID, expansionIds = [], routingStatus = 'tracked_keyword',
  folderId = null, newFolderName = null, new_folder_name = null, trackedKeywordId = null, env = null, ctx = null,
  runKeywordIntakeFn = null, intakeOptions = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const status = ROUTING_STATUS_SET.has(String(routingStatus || '').trim()) ? String(routingStatus).trim() : 'tracked_keyword';
  const rawList = Array.isArray(expansionIds) ? expansionIds : [expansionIds];
  if (rawList.length > MAX_INTAKE_KEYWORDS) {
    const err = new Error(`Routing expansions is limited to at most ${MAX_INTAKE_KEYWORDS} items per request (received ${rawList.length}).`);
    err.status = 400;
    err.code = 'BAD_REQUEST';
    throw err;
  }
  const ids = Array.from(new Set(
    rawList.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)
  )).sort((a, b) => a - b);
  if (ids.length === 0) return { updated_count: 0 };

  const { parsedFolderId: fid, cleanNewFolderName } = parseCampaignSelectionInputs({
    folderId,
    new_folder_name: new_folder_name ?? newFolderName ?? intakeOptions?.new_folder_name ?? intakeOptions?.newFolderName ?? null
  });
  if (status === 'tracked_keyword' && !fid && !cleanNewFolderName) {
    throw createCampaignRequiredError(
      'Campaign selection is required when routing expansions as tracked_keyword: provide a valid folder_id or a non-empty new_folder_name.'
    );
  }
  const kwId = Number.isInteger(Number(trackedKeywordId)) && Number(trackedKeywordId) > 0 ? Number(trackedKeywordId) : null;

  const ownedRows = await sql`
    SELECT id, expanded_term, folder_id, country
    FROM keyword_expansions
    WHERE workspace_id = ${wid} AND id = ANY(${ids}::bigint[])
    ORDER BY id ASC;
  `;
  if (!Array.isArray(ownedRows) || ownedRows.length !== ids.length) {
    const err = new Error('One or more keyword expansions were not found in this workspace.');
    err.status = 404;
    err.code = 'NOT_FOUND';
    throw err;
  }

  const affectedFolderIds = Array.from(new Set([
    ...(fid ? [fid] : []),
    ...ownedRows.map((r) => Number(r?.folder_id)).filter((n) => Number.isInteger(n) && n > 0)
  ]));

  if (status === 'tracked_keyword' && typeof runKeywordIntakeFn === 'function') {
    const intakeOut = await routeExpansionsViaIntake(sql, {
      wid, status, fid, cleanNewFolderName, kwId, ownedRows, env, ctx, runKeywordIntakeFn, intakeOptions
    });
    const postFolderIds = Array.from(new Set([
      ...affectedFolderIds,
      ...(Number.isInteger(Number(intakeOut?.folder_id)) && Number(intakeOut.folder_id) > 0 ? [Number(intakeOut.folder_id)] : [])
    ]));
    invalidateWorkspaceMutation(wid, {
      ...(postFolderIds.length > 0 ? { folderIds: postFolderIds } : {}),
      scopes: ['folders', 'taxonomy']
    });
    return intakeOut;
  }

  let effectiveFid = fid;
  let createdFolder = false;
  const strictCreate = Boolean(intakeOptions?.strict_create === true || intakeOptions?.strictCreate === true);
  const updated = await runInTx(sql, async (tx) => {
    if (status === 'tracked_keyword' && !effectiveFid && cleanNewFolderName) {
      const folderRes = await findOrCreateCampaignFolderTx(tx, { workspaceId: wid, name: cleanNewFolderName, strictCreate });
      effectiveFid = Number(folderRes.folder.id);
      createdFolder = folderRes.created;
    }
    return await tx`
      UPDATE keyword_expansions
      SET
        routing_status = ${status},
        folder_id = COALESCE(${effectiveFid}::int, folder_id),
        tracked_keyword_id = COALESCE(${kwId}::int, tracked_keyword_id),
        updated_at = NOW()
      WHERE workspace_id = ${wid}
        AND id = ANY(${ids}::bigint[])
      RETURNING id;
    `;
  });
  const postFolderIds = Array.from(new Set([
    ...affectedFolderIds,
    ...(effectiveFid ? [effectiveFid] : [])
  ]));
  invalidateWorkspaceMutation(wid, {
    ...(postFolderIds.length > 0 ? { folderIds: postFolderIds } : {}),
    scopes: ['folders', 'taxonomy']
  });
  if (createdFolder && effectiveFid) {
    invalidateWorkspaceCache(sql);
  }
  return {
    updated_count: Array.isArray(updated) ? updated.length : 0,
    ...(effectiveFid !== null ? { folder_id: effectiveFid } : {})
  };
}
