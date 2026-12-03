/**
 * src/modules/keywords/expansion-engine.mjs
 *
 * Layer-3 Canonical 4-Source Zero-Cookie Keyword Expansion Engine (`< 500 LOC`).
 * Persists all 11 canonical `source_type` values into `public.keyword_expansions`.
 */

import { jsonbParam } from '../../db/client.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { sanitizeKeywordWireUrl, sanitizeKeywordMetadataUrls } from './displaced-and-tombstones.mjs';

export const VALID_EXPANSION_SOURCE_TYPES = Object.freeze([
  'serp_capsule',
  'pin_graph_capsule',
  'seo_related_interest',
  'ideas_pivot',
  'trends_growing',
  'trends_seasonal',
  'trends_monthly',
  'trends_yearly',
  'trends_related',
  'typeahead',
  'zero_query'
]);

const SOURCE_TYPE_SET = new Set(VALID_EXPANSION_SOURCE_TYPES);
const ROUTING_STATUS_SET = new Set(['suggested', 'queued_newborn', 'tracked_keyword', 'dismissed']);

function cleanTermText(raw, maxLen = 250) {
  return decodeHtmlEntities(String(raw || '')).replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function normalizeCountryCode(country) {
  const c = String(country || 'US').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? c : 'US';
}

function clampHopDepth(val, fallback = 1) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.min(2, Math.trunc(n))) : fallback;
}

function toNullableNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function toNullableInt(val) {
  const n = toNullableNumber(val);
  return n === null ? null : Math.trunc(n);
}

function tokenizeWords(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s'-]+/gu, ' ').split(/\s+/).filter(Boolean);
}

/**
 * Deterministic Pinterest Guided Search Capsule combiner.
 * - `mode = 'raw_capsule'`: returns the cleaned guide term verbatim.
 * - `mode = 'smart_compound'` (default): combines `seed` and `guide` while deduplicating
 *   overlapping tokens deterministically.
 */
export function formatCapsuleTerm(seed, guide, mode = 'smart_compound') {
  const cleanSeed = cleanTermText(seed, 160).toLowerCase();
  const rawGuide = (guide && typeof guide === 'object')
    ? (guide.display || guide.display_label || guide.term || guide.name || '')
    : guide;
  const cleanGuide = cleanTermText(rawGuide, 160).toLowerCase();
  if (!cleanGuide) return cleanSeed;
  if (String(mode || 'smart_compound').trim().toLowerCase() === 'raw_capsule') return cleanGuide;
  if (!cleanSeed) return cleanGuide;

  const seedTokens = tokenizeWords(cleanSeed);
  const guideTokens = tokenizeWords(cleanGuide);
  if (seedTokens.length === 0) return cleanGuide;
  if (guideTokens.length === 0) return cleanSeed;

  const seedPhrase = seedTokens.join(' ');
  const guidePhrase = guideTokens.join(' ');
  if (guidePhrase === seedPhrase || (` ${guidePhrase} `).includes(` ${seedPhrase} `)) return guidePhrase;
  if ((` ${seedPhrase} `).includes(` ${guidePhrase} `)) return seedPhrase;

  const seen = new Set(seedTokens);
  const merged = [...seedTokens];
  for (const tok of guideTokens) {
    if (!seen.has(tok)) {
      seen.add(tok);
      merged.push(tok);
    }
  }
  return merged.join(' ').slice(0, 240);
}

/**
 * Extracts normalized search guides from Pinterest `BaseSearchResource/get` responses
 * across `rankedGuides`, `guides`, and `search_guides`.
 */
export function extractRankedGuidesFromSearchResponse(resourceResponse) {
  const rr = resourceResponse && typeof resourceResponse === 'object' ? resourceResponse : {};
  const rawList = rr.rankedGuides || rr.guides || rr.search_guides || rr.data?.guides || rr.data?.rankedGuides || [];
  if (!Array.isArray(rawList) || rawList.length === 0) return [];

  const guides = [];
  for (let idx = 0; idx < rawList.length; idx++) {
    const g = rawList[idx];
    if (!g) continue;
    const rawTerm = typeof g === 'string' ? g : (g.term || g.display || g.display_name || g.name || g.query || '');
    const term = cleanTermText(rawTerm, 180);
    if (!term) continue;
    guides.push({
      term,
      display_label: cleanTermText(typeof g === 'string' ? g : (g.display || g.display_name || g.name || g.term || term), 180) || term,
      score: toNullableNumber(typeof g === 'object' ? (g.score ?? g.rank_score ?? g.weight) : null) ?? 0,
      dominant_color: typeof g === 'object' && typeof g.dominant_color === 'string' && g.dominant_color.trim()
        ? g.dominant_color.trim().slice(0, 32)
        : null,
      image_url: typeof g === 'object'
        ? String(g.image_url || g.image_medium_url || g.thumbnail_url || '').trim() || null
        : null,
      display_order: typeof g === 'object' && Number.isFinite(Number(g.position)) ? Math.trunc(Number(g.position)) : idx
    });
  }
  return guides;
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

  const items = guides.map((g, idx) => {
    const rawGuideTerm = typeof g === 'string' ? g : (g?.term || g?.display_label || g?.display || '');
    const formatted = formatCapsuleTerm(cleanSeed, rawGuideTerm, mode);
    if (!formatted) return null;
    return {
      seed_term: cleanSeed,
      expanded_term: formatted,
      display_label: cleanTermText(typeof g === 'string' ? g : (g?.display_label || g?.display || g?.term || formatted), 200),
      source_type: sourceType,
      expansion_score: toNullableNumber(typeof g === 'object' ? g?.score : null) ?? 0,
      dominant_color: typeof g === 'object' ? (g?.dominant_color || null) : null,
      image_url: typeof g === 'object' ? (g?.image_url || null) : null,
      metadata: {
        capsule_mode: mode,
        raw_guide: cleanTermText(rawGuideTerm, 180),
        display_order: typeof g === 'object' && Number.isFinite(Number(g?.display_order)) ? Math.trunc(Number(g.display_order)) : idx
      }
    };
  }).filter(Boolean);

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

  const mapEntry = (raw, sourceType, forceTax) => {
    const term = cleanTermText(typeof raw === 'string' ? raw : (raw?.name || raw?.term || raw?.keyword || ''), 200);
    if (!term) return null;
    return {
      seed_term: cleanSeed,
      expanded_term: term.toLowerCase(),
      display_label: term,
      source_type: sourceType,
      interest_id: typeof raw === 'object' ? (raw.id || raw.interest_id || null) : null,
      idea_url: typeof raw === 'object' ? (raw.url || raw.idea_url || null) : null,
      has_taxonomy: forceTax || Boolean(typeof raw === 'object' ? (raw.id || raw.interest_id) : false),
      expansion_score: toNullableNumber(typeof raw === 'object' ? raw.score : null) ?? 1
    };
  };

  const items = [
    ...(Array.isArray(relatedInterests) ? relatedInterests : []).map((r) => mapEntry(r, 'seo_related_interest', true)),
    ...(Array.isArray(ideasPivots) ? ideasPivots : []).map((p) => mapEntry(p, 'ideas_pivot', false))
  ].filter(Boolean);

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

  const safeType = SOURCE_TYPE_SET.has(sourceType) ? sourceType : 'typeahead';
  const items = suggestions.map((s, idx) => {
    const term = cleanTermText(typeof s === 'string' ? s : (s?.term || s?.query || s?.keyword || ''), 200);
    if (!term) return null;
    return {
      seed_term: cleanSeed,
      expanded_term: term.toLowerCase(),
      display_label: term,
      source_type: safeType,
      expansion_score: Math.max(1, suggestions.length - idx),
      metadata: { rank: idx + 1 }
    };
  }).filter(Boolean);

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

  const safeType = SOURCE_TYPE_SET.has(sourceType) ? sourceType : 'trends_related';
  const normalized = items.map((it) => {
    const term = cleanTermText(typeof it === 'string' ? it : (it?.term || it?.keyword || it?.name || ''), 200);
    if (!term) return null;
    const obj = typeof it === 'object' ? it : {};
    return {
      seed_term: cleanSeed,
      expanded_term: term.toLowerCase(),
      display_label: term,
      source_type: SOURCE_TYPE_SET.has(obj.source_type) ? obj.source_type : safeType,
      l1_interest: obj.l1_interest || l1Interest || null,
      search_volume: toNullableInt(obj.search_volume ?? obj.volume ?? obj.normalized_volume),
      weekly_change: toNullableNumber(obj.weekly_change ?? obj.week_over_week),
      monthly_change: toNullableNumber(obj.monthly_change ?? obj.month_over_month),
      yearly_change: toNullableNumber(obj.yearly_change ?? obj.year_over_year),
      predicted_90d_growth: toNullableNumber(obj.predicted_90d_growth),
      predicted_peak_date: obj.predicted_peak_date || null,
      seasonality_score: toNullableNumber(obj.seasonality_score),
      expansion_score: toNullableNumber(obj.expansion_score ?? obj.trend_score ?? obj.score) ?? 0
    };
  }).filter(Boolean);

  return await upsertKeywordExpansionsBatch(sqlOrTx, normalized, {
    workspaceId, folderId, clusterId, seedKeywordId, seedTerm: cleanSeed, hopDepth, country
  });
}

function sanitizeExpansionRow(row) {
  if (!row || typeof row !== 'object') return row;
  return {
    ...row,
    display_label: row.display_label != null ? decodeHtmlEntities(String(row.display_label)) : row.display_label,
    idea_url: row.idea_url ? (sanitizeKeywordWireUrl(String(row.idea_url), { allowRelative: true }) || null) : row.idea_url,
    image_url: row.image_url ? (sanitizeKeywordWireUrl(String(row.image_url)) || null) : row.image_url,
    metadata: (row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata))
      ? sanitizeKeywordMetadataUrls(row.metadata)
      : row.metadata
  };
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
  folderId = null, trackedKeywordId = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const status = ROUTING_STATUS_SET.has(String(routingStatus || '').trim()) ? String(routingStatus).trim() : 'tracked_keyword';
  const ids = Array.from(new Set(
    (Array.isArray(expansionIds) ? expansionIds : [expansionIds]).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)
  )).sort((a, b) => a - b);
  if (ids.length === 0) return { updated_count: 0 };

  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const kwId = Number.isInteger(Number(trackedKeywordId)) && Number(trackedKeywordId) > 0 ? Number(trackedKeywordId) : null;

  const ownedRows = await sql`
    SELECT id FROM keyword_expansions WHERE workspace_id = ${wid} AND id = ANY(${ids}::bigint[]);
  `;
  if (!Array.isArray(ownedRows) || ownedRows.length !== ids.length) {
    const err = new Error('One or more keyword expansions were not found in this workspace.');
    err.status = 404;
    err.code = 'NOT_FOUND';
    throw err;
  }

  const updated = await sql`
    UPDATE keyword_expansions
    SET
      routing_status = ${status},
      folder_id = COALESCE(${fid}::int, folder_id),
      tracked_keyword_id = COALESCE(${kwId}::int, tracked_keyword_id),
      updated_at = NOW()
    WHERE workspace_id = ${wid}
      AND id = ANY(${ids}::bigint[])
    RETURNING id;
  `;
  return { updated_count: Array.isArray(updated) ? updated.length : 0 };
}
