/**
 * src/modules/keywords/expansion-engine.mjs
 *
 * Layer-3 Canonical 4-Source Zero-Cookie Keyword Expansion Engine (`< 300 LOC`).
 * Persists all 11 canonical `source_type` values into `public.keyword_expansions`.
 */

import { toNullableNumber, toNullableInt } from '../../lib/validators.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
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
  VALID_EXPANSION_SOURCE_TYPES,
  SOURCE_TYPE_SET,
  ROUTING_STATUS_SET,
  cleanTermText,
  normalizeCountryCode,
  clampHopDepth,
  formatCapsuleTerm,
  extractRankedGuidesFromSearchResponse,
  buildRankedGuideExpansionItems,
  buildInterestExpansionItems,
  buildTypeaheadExpansionItems,
  buildTrendsExpansionItems,
  sanitizeExpansionRow
} from './expansion-mappers.mjs';

export {
  VALID_EXPANSION_SOURCE_TYPES,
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

  const wid = parsePositiveWorkspaceId(defaults.workspaceId) || DEFAULT_WORKSPACE_ID;
  const posOrNull = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const defaultFolderId = posOrNull(defaults.folderId);
  const defaultClusterId = posOrNull(defaults.clusterId);
  const defaultSeedKeywordId = posOrNull(defaults.seedKeywordId);
  const defaultSeedPinId = defaults.seedPinId ? String(defaults.seedPinId).trim().slice(0, 64) : null;
  const defaultCountry = normalizeCountryCode(defaults.country);
  const defaultHop = clampHopDepth(defaults.hopDepth, 1);

  const dedupMap = new Map();
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const seedTerm = cleanTermText(raw.seed_term ?? defaults.seedTerm ?? '', 240).toLowerCase();
    const expandedTerm = cleanTermText(raw.expanded_term ?? raw.term ?? '', 240).toLowerCase();
    const sourceType = String(raw.source_type ?? defaults.sourceType ?? '').trim().toLowerCase();
    if (!seedTerm || !expandedTerm || !SOURCE_TYPE_SET.has(sourceType)) continue;

    const country = normalizeCountryCode(raw.country ?? defaultCountry);
    const dedupKey = `${wid}|${seedTerm}|${expandedTerm}|${sourceType}|${country}`;
    const score = toNullableNumber(raw.expansion_score ?? raw.score) ?? 0;

    const candidate = {
      workspace_id: wid,
      folder_id: posOrNull(raw.folder_id) ?? defaultFolderId,
      cluster_id: posOrNull(raw.cluster_id) ?? defaultClusterId,
      seed_keyword_id: posOrNull(raw.seed_keyword_id) ?? defaultSeedKeywordId,
      seed_pin_id: raw.seed_pin_id ? String(raw.seed_pin_id).trim().slice(0, 64) : defaultSeedPinId,
      seed_term: seedTerm,
      expanded_term: expandedTerm,
      display_label: cleanTermText(raw.display_label || raw.expanded_term || expandedTerm, 240),
      source_type: sourceType,
      hop_depth: clampHopDepth(raw.hop_depth, defaultHop),
      country,
      l1_interest: raw.l1_interest ? cleanTermText(raw.l1_interest, 128) : null,
      interest_id: raw.interest_id ? String(raw.interest_id).trim().slice(0, 64) : null,
      idea_url: raw.idea_url ? String(raw.idea_url).trim().slice(0, 1000) : null,
      search_volume: toNullableInt(raw.search_volume),
      has_taxonomy: Boolean(raw.has_taxonomy),
      weekly_change: toNullableNumber(raw.weekly_change),
      monthly_change: toNullableNumber(raw.monthly_change),
      yearly_change: toNullableNumber(raw.yearly_change),
      predicted_90d_growth: toNullableNumber(raw.predicted_90d_growth),
      predicted_peak_date: typeof raw.predicted_peak_date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw.predicted_peak_date.trim())
        ? raw.predicted_peak_date.trim().slice(0, 10)
        : null,
      seasonality_score: toNullableNumber(raw.seasonality_score),
      expansion_score: score,
      dominant_color: raw.dominant_color ? String(raw.dominant_color).trim().slice(0, 32) : null,
      image_url: raw.image_url ? String(raw.image_url).trim().slice(0, 1000) : null,
      routing_status: ROUTING_STATUS_SET.has(String(raw.routing_status || '').trim()) ? String(raw.routing_status).trim() : 'suggested',
      metadata: (raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)) ? raw.metadata : {}
    };

    const existing = dedupMap.get(dedupKey);
    if (!existing || candidate.expansion_score > existing.expansion_score) {
      dedupMap.set(dedupKey, candidate);
    }
  }

  const rows = Array.from(dedupMap.values()).sort((a, b) => (
    a.seed_term.localeCompare(b.seed_term) ||
    a.expanded_term.localeCompare(b.expanded_term) ||
    a.source_type.localeCompare(b.source_type) ||
    a.country.localeCompare(b.country)
  ));
  if (rows.length === 0) return { upserted_count: 0, items: [] };

  const saved = await sqlOrTx`
    INSERT INTO keyword_expansions (
      workspace_id, folder_id, cluster_id, seed_keyword_id, seed_pin_id,
      seed_term, expanded_term, display_label, source_type, hop_depth, country,
      l1_interest, interest_id, idea_url, search_volume, has_taxonomy,
      weekly_change, monthly_change, yearly_change, predicted_90d_growth,
      predicted_peak_date, seasonality_score, expansion_score,
      dominant_color, image_url, routing_status, metadata, discovered_at, updated_at
    )
    SELECT
      r.workspace_id, r.folder_id, r.cluster_id, r.seed_keyword_id, r.seed_pin_id,
      r.seed_term, r.expanded_term, r.display_label, r.source_type, r.hop_depth, r.country,
      r.l1_interest, r.interest_id, r.idea_url, r.search_volume, COALESCE(r.has_taxonomy, FALSE),
      r.weekly_change, r.monthly_change, r.yearly_change, r.predicted_90d_growth,
      NULLIF(r.predicted_peak_date, '')::date, r.seasonality_score, COALESCE(r.expansion_score, 0),
      r.dominant_color, r.image_url, COALESCE(r.routing_status, 'suggested'), COALESCE(r.metadata, '{}'::jsonb),
      NOW(), NOW()
    FROM jsonb_to_recordset(${jsonbParam(sqlOrTx, rows)}) AS r(
      workspace_id int, folder_id int, cluster_id bigint, seed_keyword_id int, seed_pin_id varchar,
      seed_term text, expanded_term text, display_label text, source_type varchar, hop_depth smallint,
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

  if (status === 'tracked_keyword' && typeof runKeywordIntakeFn === 'function') {
    const termEntries = ownedRows.map((row) => ({
      id: Number(row.id),
      term: cleanTermText(row.expanded_term || '', 240).toLowerCase(),
      country: row.country ? normalizeCountryCode(row.country) : null
    }));
    const uniqueTerms = Array.from(new Set(termEntries.map((e) => e.term).filter((t) => t.length >= 2)));
    if (uniqueTerms.length === 0) {
      const err = new Error('Selected keyword expansions contain no valid keyword terms (min 2 chars).');
      err.status = 400;
      err.code = 'BAD_REQUEST';
      throw err;
    }
    const distinctCountries = new Set(termEntries.map((e) => e.country).filter(Boolean));
    const sharedCountry = distinctCountries.size === 1 ? Array.from(distinctCountries)[0] : 'US';
    const targetCountry = intakeOptions?.country || sharedCountry || 'US';

    // Runs pre-flight GitHub auth verification & intake dispatch strictly BEFORE mutating keyword_expansions
    const intakeResult = await runKeywordIntakeFn(sql, {
      ...(intakeOptions && typeof intakeOptions === 'object' ? intakeOptions : {}),
      keywords: uniqueTerms,
      workspaceId: wid,
      folderId: fid,
      folder_id: fid,
      ...(cleanNewFolderName ? { new_folder_name: cleanNewFolderName } : {}),
      country: targetCountry,
      env,
      ctx
    });

    const effectiveFolderId = fid ?? (Number.isInteger(Number(intakeResult?.folder_id)) && Number(intakeResult.folder_id) > 0
      ? Number(intakeResult.folder_id)
      : null);

    const kwByLower = new Map();
    const kwBySlug = new Map();
    for (const kw of (Array.isArray(intakeResult?.keywords) ? intakeResult.keywords : [])) {
      const kid = Number(kw?.id);
      if (!Number.isInteger(kid) || kid <= 0) continue;
      const lk = String(kw.keyword || '').trim().toLowerCase();
      const sl = String(kw.canonical_keyword || lk.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')).trim().toLowerCase();
      if (lk && !kwByLower.has(lk)) kwByLower.set(lk, kid);
      if (sl && !kwBySlug.has(sl)) kwBySlug.set(sl, kid);
    }

    const rowUpdates = termEntries.map((e) => {
      const slug = e.term.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      const resolvedKwId = kwByLower.get(e.term) ?? (slug ? kwBySlug.get(slug) : null) ?? kwId ?? null;
      return { id: e.id, tracked_keyword_id: resolvedKwId };
    });

    const updated = await sql`
      UPDATE keyword_expansions ke
      SET
        routing_status = ${status},
        folder_id = COALESCE(${effectiveFolderId}::int, ke.folder_id),
        tracked_keyword_id = COALESCE(u.tracked_keyword_id, ${kwId}::int, ke.tracked_keyword_id),
        updated_at = NOW()
      FROM jsonb_to_recordset(${jsonbParam(sql, rowUpdates)}) AS u(id bigint, tracked_keyword_id int)
      WHERE ke.workspace_id = ${wid}
        AND ke.id = u.id
      RETURNING ke.id, ke.tracked_keyword_id;
    `;
    const trackedKeywordIds = Array.from(new Set(
      rowUpdates.map((r) => r.tracked_keyword_id).filter((id) => Number.isInteger(Number(id)) && Number(id) > 0)
    ));
    return {
      updated_count: Array.isArray(updated) && updated.length > 0 ? updated.length : rowUpdates.length,
      folder_id: effectiveFolderId,
      tracked_keyword_ids: trackedKeywordIds,
      intake: intakeResult
    };
  }

  let effectiveFid = fid;
  let createdFolder = false;
  const updated = await runInTx(sql, async (tx) => {
    if (status === 'tracked_keyword' && !effectiveFid && cleanNewFolderName) {
      const folderRes = await findOrCreateCampaignFolderTx(tx, { workspaceId: wid, name: cleanNewFolderName });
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
  if (createdFolder && effectiveFid) {
    invalidateFolderCache(effectiveFid, wid);
    invalidateWorkspaceCache(sql);
  }
  return {
    updated_count: Array.isArray(updated) ? updated.length : 0,
    ...(effectiveFid !== null ? { folder_id: effectiveFid } : {})
  };
}
