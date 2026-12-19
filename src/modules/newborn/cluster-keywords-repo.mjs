/**
 * src/modules/newborn/cluster-keywords-repo.mjs
 *
 * Relational SSOT Repository (`<= 300 NL`) over `public.newborn_cluster_keywords`
 * (Option 5B), joined on read with `public.pinterest_interest_taxonomy` and
 * `public.trends_cache('predicted_peaks_90d')` + `< 65 KiB` wire-budget guard.
 */

import { jsonbParam } from '../../db/client.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { enforceArrayWireBudget, WIRE_BUDGET_BYTES } from '../../lib/wire-budget.mjs';
import { parseJsonArray, parseJsonObject, sanitizeForJsonb, toIsoOrNull, toTimestampMs } from '../../utils.mjs';

const PREDICTED_PEAKS_CACHE_KIND = 'predicted_peaks_90d';
const UPSERT_CHUNK_SIZE = 300;
const INTEREST_ID_RE = /^[1-9]\d{0,29}$/;

const normTerm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 255);
const normCountry = (v) => { const cc = String(v || '').trim().toUpperCase(); return /^[A-Z]{2}$/.test(cc) ? cc : 'US'; };
const toNum = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const toIntId = (v) => { const s = String(v ?? '').trim().replace(/^0+(?=\d)/, ''); return INTEREST_ID_RE.test(s) ? s : null; };
const toDateOnly = (v) => (v instanceof Date ? (Number.isFinite(v.getTime()) ? v.toISOString().slice(0, 10) : null) : (/^\d{4}-\d{2}-\d{2}/.test(String(v || '').trim()) ? String(v).trim().slice(0, 10) : null));
function maxUtcIso(...vals) {
  let best = NaN;
  for (const v of vals) { const ms = toTimestampMs(v); if (Number.isFinite(ms) && (!Number.isFinite(best) || ms > best)) best = ms; }
  return Number.isFinite(best) ? toIsoOrNull(new Date(best)) : null;
}

function hydrateJoinedClusterKeywordRow(row) {
  const keyword = String(row?.keyword || row?.normalized_keyword || '').trim();
  const meta = parseJsonObject(row?.metadata, { fallback: {} });
  const peak = parseJsonObject(row?.peak_payload, { fallback: {} });
  const sources = parseJsonArray(row?.sources);
  const hasPit = row?.pit_mapped === true || row?.pit_mapped === false;
  const pitId = row?.pit_mapped === true ? toIntId(row?.pit_interest_id) : null;
  const storedId = toIntId(row?.interest_id);
  const interestId = hasPit ? (row.pit_mapped === true ? (pitId || storedId) : null) : storedId;
  const rawPitVol = toNum(row?.pit_search_volume);
  const pitVol = hasPit && row.pit_mapped === true && rawPitVol !== null && rawPitVol >= 0
    ? ((Math.round(rawPitVol) === 0 && row.pit_has_explicit_volume !== true) ? null : Math.round(rawPitVol))
    : null;
  const metaVol = toNum(meta.volume);
  const volume = pitVol ?? (metaVol !== null && metaVol > 0 ? Math.round(metaVol) : null);
  const pitCrumbs = hasPit && row.pit_mapped === true
    ? normalizeTaxonomyBreadcrumbLinks(parseJsonArray(row?.pit_breadcrumbs), []).map((l) => l.name)
    : [];
  const metaCrumbs = Array.isArray(meta.seo_breadcrumbs) ? meta.seo_breadcrumbs.filter(Boolean) : [];
  const hasTaxonomy = hasPit ? Boolean(row.pit_mapped === true && interestId) : Boolean(meta.has_taxonomy === true || interestId);
  const volumeError = Boolean(row?.volume_error === true && !hasPit);
  const volumeEnriched = hasPit ? true : Boolean(meta.volume_enriched === true && !volumeError);
  const slug = String(row?.slug || slugifyInterestTerm(keyword) || '').trim() || null;
  const rawUrl = row?.idea_url || (hasPit && row.pit_mapped === true ? row?.pit_canonical_url : null) ||
    (interestId && slug ? `https://www.pinterest.com/ideas/${encodeURIComponent(slug)}/${interestId}/` : null);
  const ideaUrl = rawUrl ? (sanitizeHttpUrl(String(rawUrl), { allowRelative: true }) || null) : null;
  const weekly = toNum(row?.weekly_change) ?? toNum(peak.weekly_change);
  const monthly = toNum(row?.monthly_change) ?? toNum(peak.monthly_change);
  const yearly = toNum(row?.yearly_change) ?? toNum(peak.yearly_change);
  const pred90 = toNum(row?.predicted_90d_growth) ?? toNum(peak.predicted_90d_growth);
  const predDate = toDateOnly(row?.predicted_peak_date) ?? toDateOnly(peak.predicted_peak_date);
  const isRising = Boolean(meta.is_predicted_peak_rising === true || peak.is_predicted_peak_rising === true || (pred90 !== null && pred90 > 5));
  const lastEnrichedAt = maxUtcIso(row?.pit_updated_at, row?.peak_updated_at, meta.last_enriched_at, peak.last_enriched_at);

  return {
    keyword, slug, sources, trend_tabs: Array.isArray(meta.trend_tabs) ? meta.trend_tabs : [],
    volume, formatted_volume: volume !== null && volume > 0 ? volume.toLocaleString('en-US') : null,
    has_taxonomy: hasTaxonomy,
    is_related_interest: Boolean(meta.is_related_interest || sources.includes('related_interest') || sources.includes('idea_pivot')),
    is_search_bubble: Boolean(meta.is_search_bubble || sources.includes('search_bubble') || sources.includes('serp_capsule') || sources.includes('pin_graph_capsule')),
    interest_id: interestId, idea_url: ideaUrl,
    weekly_change: weekly, monthly_change: monthly, yearly_change: yearly,
    has_prediction: Boolean(meta.has_prediction || pred90 !== null || predDate !== null),
    predicted_peak_date: predDate, predicted_90d_growth: pred90, is_predicted_peak_rising: isRising,
    l1_interest: meta.l1_interest || null, seo_breadcrumbs: pitCrumbs.length > 0 ? pitCrumbs : metaCrumbs,
    volume_enriched: volumeEnriched, volume_rechecked_v2: Boolean(meta.volume_rechecked_v2 || volumeEnriched),
    volume_error: volumeError, volume_error_reason: volumeError ? (row?.volume_error_reason || null) : null,
    trends_search_count: toNum(meta.trends_search_count), cluster_score: toNum(row?.sort_score) ?? 0,
    last_enriched_at: lastEnrichedAt
  };
}

function toUpsertRecord(kw) {
  const normalized = normTerm(kw?.keyword ?? kw?.term ?? kw?.name);
  if (!normalized) return null;
  const display = String(kw?.keyword ?? kw?.term ?? normalized).replace(/\s+/g, ' ').trim().slice(0, 255) || normalized;
  const slug = slugifyInterestTerm(kw?.slug || normalized).slice(0, 255) || null;
  const interestId = toIntId(kw?.interest_id);
  const ideaUrl = kw?.idea_url ? (sanitizeHttpUrl(String(kw.idea_url), { allowRelative: true }) || null) : null;
  const sources = Array.isArray(kw?.sources) ? kw.sources.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean) : [];
  const volNum = toNum(kw?.volume);
  const meta = sanitizeForJsonb({
    ...(volNum !== null && volNum > 0 ? { volume: Math.round(volNum) } : {}),
    has_taxonomy: Boolean(kw?.has_taxonomy || interestId),
    volume_enriched: Boolean(kw?.volume_enriched),
    volume_rechecked_v2: Boolean(kw?.volume_rechecked_v2),
    is_related_interest: Boolean(kw?.is_related_interest),
    is_search_bubble: Boolean(kw?.is_search_bubble),
    has_prediction: Boolean(kw?.has_prediction || kw?.predicted_90d_growth != null || kw?.predicted_peak_date),
    is_predicted_peak_rising: Boolean(kw?.is_predicted_peak_rising),
    ...(Array.isArray(kw?.trend_tabs) && kw.trend_tabs.length > 0 ? { trend_tabs: kw.trend_tabs } : {}),
    ...(kw?.l1_interest ? { l1_interest: String(kw.l1_interest).trim().toLowerCase() } : {}),
    ...(Array.isArray(kw?.seo_breadcrumbs) && kw.seo_breadcrumbs.length > 0 ? { seo_breadcrumbs: kw.seo_breadcrumbs } : {}),
    ...(toNum(kw?.trends_search_count) !== null ? { trends_search_count: Math.round(Number(kw.trends_search_count)) } : {}),
    ...(toIsoOrNull(kw?.last_enriched_at) ? { last_enriched_at: toIsoOrNull(kw.last_enriched_at) } : {})
  });
  return {
    normalized_keyword: normalized, keyword: display, slug, interest_id: interestId, idea_url: ideaUrl, sources,
    weekly_change: toNum(kw?.weekly_change), monthly_change: toNum(kw?.monthly_change), yearly_change: toNum(kw?.yearly_change),
    predicted_90d_growth: toNum(kw?.predicted_90d_growth), predicted_peak_date: toDateOnly(kw?.predicted_peak_date),
    volume_error: Boolean(kw?.volume_error && !kw?.volume_enriched),
    volume_error_reason: kw?.volume_error && !kw?.volume_enriched && kw?.volume_error_reason ? String(kw.volume_error_reason).slice(0, 64) : null,
    sort_score: toNum(kw?.cluster_score ?? kw?.sort_score) ?? 0, metadata: meta
  };
}

/** Chunked set-based upsert into `public.newborn_cluster_keywords` (deadlock-safe sorted order). */
export async function upsertClusterKeywords(sql, { clusterId, workspaceId, keywords = [] } = {}) {
  const cid = Number(clusterId);
  const wid = Number(workspaceId);
  if (typeof sql !== 'function' || !Number.isSafeInteger(cid) || cid <= 0 || !Number.isSafeInteger(wid) || wid <= 0) return 0;
  const byKey = new Map();
  for (const kw of (Array.isArray(keywords) ? keywords : [])) {
    const rec = toUpsertRecord(kw);
    if (rec) byKey.set(rec.normalized_keyword, rec);
  }
  const sorted = Array.from(byKey.values()).sort((a, b) => (a.normalized_keyword < b.normalized_keyword ? -1 : a.normalized_keyword > b.normalized_keyword ? 1 : 0));
  if (sorted.length === 0) return 0;

  let written = 0;
  for (let i = 0; i < sorted.length; i += UPSERT_CHUNK_SIZE) {
    const chunk = sorted.slice(i, i + UPSERT_CHUNK_SIZE);
    await sql`
      INSERT INTO newborn_cluster_keywords (
        cluster_id, workspace_id, normalized_keyword, keyword, slug, interest_id, idea_url, sources,
        weekly_change, monthly_change, yearly_change, predicted_90d_growth, predicted_peak_date,
        volume_error, volume_error_reason, sort_score, metadata, created_at, updated_at
      )
      SELECT
        ${cid}::bigint, ${wid}::int, r.normalized_keyword, r.keyword, r.slug, r.interest_id, r.idea_url,
        COALESCE(r.sources, '[]'::jsonb), r.weekly_change, r.monthly_change, r.yearly_change,
        r.predicted_90d_growth, NULLIF(r.predicted_peak_date, '')::date, COALESCE(r.volume_error, FALSE),
        r.volume_error_reason, COALESCE(r.sort_score, 0), COALESCE(r.metadata, '{}'::jsonb), NOW(), NOW()
      FROM jsonb_to_recordset(${jsonbParam(sql, chunk)}) AS r(
        normalized_keyword text, keyword text, slug text, interest_id text, idea_url text, sources jsonb,
        weekly_change double precision, monthly_change double precision, yearly_change double precision,
        predicted_90d_growth double precision, predicted_peak_date text, volume_error boolean,
        volume_error_reason text, sort_score double precision, metadata jsonb
      )
      ON CONFLICT (cluster_id, normalized_keyword) DO UPDATE SET
        keyword = EXCLUDED.keyword, slug = COALESCE(EXCLUDED.slug, newborn_cluster_keywords.slug),
        interest_id = COALESCE(EXCLUDED.interest_id, newborn_cluster_keywords.interest_id), idea_url = COALESCE(EXCLUDED.idea_url, newborn_cluster_keywords.idea_url),
        sources = EXCLUDED.sources, weekly_change = COALESCE(EXCLUDED.weekly_change, newborn_cluster_keywords.weekly_change),
        monthly_change = COALESCE(EXCLUDED.monthly_change, newborn_cluster_keywords.monthly_change), yearly_change = COALESCE(EXCLUDED.yearly_change, newborn_cluster_keywords.yearly_change),
        predicted_90d_growth = COALESCE(EXCLUDED.predicted_90d_growth, newborn_cluster_keywords.predicted_90d_growth),
        predicted_peak_date = COALESCE(EXCLUDED.predicted_peak_date, newborn_cluster_keywords.predicted_peak_date),
        volume_error = EXCLUDED.volume_error, volume_error_reason = EXCLUDED.volume_error_reason,
        sort_score = EXCLUDED.sort_score, metadata = COALESCE(newborn_cluster_keywords.metadata, '{}'::jsonb) || EXCLUDED.metadata, updated_at = NOW();`;
    written += chunk.length;
  }
  return written;
}

function buildOrderBySql(sql, sort = 'score', sortDir = 'desc') {
  const dir = String(sortDir || 'desc').toLowerCase() === 'asc' ? sql`ASC` : sql`DESC`;
  const s = String(sort || 'score').toLowerCase();
  if (s === 'keyword') return sql`nck.normalized_keyword ${dir}`;
  if (s === 'volume') return sql`COALESCE(CASE WHEN pit.mapped THEN pit.search_volume END, NULLIF((nck.metadata->>'volume')::bigint, 0)) ${dir} NULLS LAST, nck.sort_score DESC, nck.normalized_keyword ASC`;
  if (s === 'taxonomy') return sql`(COALESCE(pit.mapped, FALSE) OR nck.interest_id IS NOT NULL) ${dir}, COALESCE(pit.search_volume, 0) DESC, nck.normalized_keyword ASC`;
  if (s === 'weekly') return sql`COALESCE(nck.weekly_change, (tc.payload->>'weekly_change')::double precision) ${dir} NULLS LAST, nck.sort_score DESC`;
  if (s === 'monthly') return sql`COALESCE(nck.monthly_change, (tc.payload->>'monthly_change')::double precision) ${dir} NULLS LAST, nck.sort_score DESC`;
  if (s === 'yearly') return sql`COALESCE(nck.yearly_change, (tc.payload->>'yearly_change')::double precision) ${dir} NULLS LAST, nck.sort_score DESC`;
  if (s === 'predicted_90d') return sql`COALESCE(nck.predicted_90d_growth, (tc.payload->>'predicted_90d_growth')::double precision) ${dir} NULLS LAST, nck.sort_score DESC`;
  if (s === 'last_enriched') return sql`GREATEST(pit.updated_at, tc.updated_at) ${dir} NULLS LAST, nck.sort_score DESC`;
  return sql`(COALESCE(CASE WHEN pit.mapped THEN pit.search_volume END, NULLIF((nck.metadata->>'volume')::bigint, 0), 0) > 0) DESC, COALESCE(CASE WHEN pit.mapped THEN pit.search_volume END, NULLIF((nck.metadata->>'volume')::bigint, 0), 0) DESC, nck.sort_score DESC, nck.normalized_keyword ASC`;
}

/** Exact cluster keyword enrichment counts via indexed SQL JOIN with `pinterest_interest_taxonomy`. */
export async function getClusterKeywordCounts(sql, { clusterId, workspaceId, country = 'US' } = {}) {
  const empty = { total: 0, enriched: 0, failed: 0, remaining: 0, unattempted: 0, last_enriched_at: null };
  if (typeof sql !== 'function') return empty;
  const cc = normCountry(country);
  const rows = await sql`
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE pit.slug IS NOT NULL OR (COALESCE((nck.metadata->>'volume_enriched')::boolean, FALSE) AND NOT nck.volume_error))::int AS enriched,
           COUNT(*) FILTER (WHERE nck.volume_error AND pit.slug IS NULL AND NOT COALESCE((nck.metadata->>'volume_enriched')::boolean, FALSE))::int AS failed,
           MAX(GREATEST(pit.updated_at, tc.updated_at)) AS last_enriched_at
    FROM newborn_cluster_keywords nck
    LEFT JOIN pinterest_interest_taxonomy pit ON pit.country = ${cc} AND pit.slug = nck.slug
    LEFT JOIN trends_cache tc ON tc.cache_kind = ${PREDICTED_PEAKS_CACHE_KIND} AND tc.country = ${cc} AND tc.filter_key = nck.normalized_keyword AND tc.expires_at > NOW()
    WHERE nck.cluster_id = ${Number(clusterId)}::bigint AND nck.workspace_id = ${Number(workspaceId)}::int;
  `;
  const r = Array.isArray(rows) ? rows[0] : null;
  const total = Number(r?.total || 0);
  const enriched = Number(r?.enriched || 0);
  const failed = Number(r?.failed || 0);
  const remaining = Math.max(0, total - enriched);
  return { total, enriched, failed, remaining, unattempted: Math.max(0, remaining - failed), last_enriched_at: toIsoOrNull(r?.last_enriched_at) };
}

/** Paginated relational read joined with `pinterest_interest_taxonomy` + `trends_cache('predicted_peaks_90d')`. */
export async function queryClusterKeywordsPage(sql, {
  clusterId, workspaceId, country = 'US', page = 1, limit = 50,
  q = '', source = 'all', taxonomyOnly = false, minVolume = 0, sort = 'score', sortDir = 'desc'
} = {}) {
  const safeLimit = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 50)));
  const safePage = Math.max(1, Math.trunc(Number(page) || 1));
  const offset = (safePage - 1) * safeLimit;
  const cc = normCountry(country);
  const cleanQ = String(q || '').trim().toLowerCase();
  const escapedQ = cleanQ ? cleanQ.replace(/[\\%_]/g, '\\$&') : '';
  const cleanSrc = String(source || 'all').trim().toLowerCase();
  const minVolNum = Math.max(0, Number(minVolume) || 0);
  const qClause = escapedQ ? sql`AND nck.normalized_keyword LIKE ${`%${escapedQ}%`} ESCAPE '\\'` : sql``;
  const taxClause = taxonomyOnly ? sql`AND (pit.mapped = TRUE OR nck.interest_id IS NOT NULL)` : sql``;
  const volClause = minVolNum > 0 ? sql`AND COALESCE(CASE WHEN pit.mapped THEN pit.search_volume END, NULLIF((nck.metadata->>'volume')::bigint, 0), 0) >= ${minVolNum}` : sql``;
  const srcClause = cleanSrc === 'trends' ? sql`AND nck.sources ? 'trends'`
    : (cleanSrc === 'typeahead' ? sql`AND nck.sources ? 'typeahead'`
      : (cleanSrc === 'idea_page' ? sql`AND (nck.sources ? 'related_interest' OR nck.sources ? 'idea_pivot')`
        : (cleanSrc === 'search_bubbles' ? sql`AND (nck.sources ? 'search_bubble' OR nck.sources ? 'serp_capsule' OR nck.sources ? 'pin_graph_capsule')` : sql``)));
  const orderSql = buildOrderBySql(sql, sort, sortDir);

  const [rows, counts] = await Promise.all([
    sql`SELECT nck.normalized_keyword, nck.keyword, nck.slug, nck.interest_id, nck.idea_url, nck.sources,
               nck.weekly_change, nck.monthly_change, nck.yearly_change, nck.predicted_90d_growth, nck.predicted_peak_date,
               nck.volume_error, nck.volume_error_reason, nck.sort_score, nck.metadata, pit.mapped AS pit_mapped,
               pit.interest_id AS pit_interest_id, pit.canonical_url AS pit_canonical_url, pit.search_volume AS pit_search_volume,
               pit.has_explicit_volume AS pit_has_explicit_volume, pit.breadcrumbs AS pit_breadcrumbs, pit.updated_at AS pit_updated_at,
               tc.payload AS peak_payload, tc.updated_at AS peak_updated_at, COUNT(*) OVER()::int AS filtered_total
        FROM newborn_cluster_keywords nck
        LEFT JOIN pinterest_interest_taxonomy pit ON pit.country = ${cc} AND pit.slug = nck.slug
        LEFT JOIN trends_cache tc ON tc.cache_kind = ${PREDICTED_PEAKS_CACHE_KIND} AND tc.country = ${cc} AND tc.filter_key = nck.normalized_keyword AND tc.expires_at > NOW()
        WHERE nck.cluster_id = ${Number(clusterId)}::bigint AND nck.workspace_id = ${Number(workspaceId)}::int ${qClause} ${taxClause} ${volClause} ${srcClause}
        ORDER BY ${orderSql} LIMIT ${safeLimit} OFFSET ${offset};`,
    getClusterKeywordCounts(sql, { clusterId, workspaceId, country: cc })
  ]);

  const list = Array.isArray(rows) ? rows : [];
  const hasFilter = Boolean(cleanQ || taxonomyOnly || minVolNum > 0 || cleanSrc !== 'all');
  const filteredTotal = list.length > 0 && list[0].filtered_total != null
    ? Number(list[0].filtered_total)
    : (hasFilter ? list.length : Math.max(list.length, counts.total));
  const totalPages = Math.max(1, Math.ceil(filteredTotal / safeLimit));
  return {
    keywords: list.map(hydrateJoinedClusterKeywordRow),
    pagination: { page: safePage, limit: safeLimit, total: filteredTotal, total_pages: totalPages, has_more: safePage < totalPages },
    counts
  };
}

/** Uncapped relational read of cluster keywords joined with global knowledge for enrich / hunt / cluster_sync. */
export async function listClusterKeywordsForWork(sql, { clusterId, workspaceId, country = 'US', keywordsFilter = null } = {}) {
  if (typeof sql !== 'function') return [];
  const cc = normCountry(country);
  const filterArr = Array.isArray(keywordsFilter) ? Array.from(new Set(keywordsFilter.map(normTerm).filter(Boolean))) : null;
  const kwClause = filterArr && filterArr.length > 0 ? sql`AND nck.normalized_keyword = ANY(${filterArr}::text[])` : sql``;
  const rows = await sql`
    SELECT nck.normalized_keyword, nck.keyword, nck.slug, nck.interest_id, nck.idea_url, nck.sources,
           nck.weekly_change, nck.monthly_change, nck.yearly_change, nck.predicted_90d_growth, nck.predicted_peak_date,
           nck.volume_error, nck.volume_error_reason, nck.sort_score, nck.metadata, pit.mapped AS pit_mapped,
           pit.interest_id AS pit_interest_id, pit.canonical_url AS pit_canonical_url, pit.search_volume AS pit_search_volume,
           pit.has_explicit_volume AS pit_has_explicit_volume, pit.breadcrumbs AS pit_breadcrumbs, pit.updated_at AS pit_updated_at,
           tc.payload AS peak_payload, tc.updated_at AS peak_updated_at
    FROM newborn_cluster_keywords nck
    LEFT JOIN pinterest_interest_taxonomy pit ON pit.country = ${cc} AND pit.slug = nck.slug
    LEFT JOIN trends_cache tc ON tc.cache_kind = ${PREDICTED_PEAKS_CACHE_KIND} AND tc.country = ${cc} AND tc.filter_key = nck.normalized_keyword AND tc.expires_at > NOW()
    WHERE nck.cluster_id = ${Number(clusterId)}::bigint AND nck.workspace_id = ${Number(workspaceId)}::int ${kwClause}
    ORDER BY nck.sort_score DESC, nck.normalized_keyword ASC;`;
  return (Array.isArray(rows) ? rows : []).map(hydrateJoinedClusterKeywordRow);
}

/** Deterministic `< 65 KiB` UTF-8 wire-budget enforcer for cluster detail & keyword page payloads. */
export function enforceClusterWireBudget(payload, { listPath = 'cluster.keywords', maxBytes = WIRE_BUDGET_BYTES } = {}) {
  return enforceArrayWireBudget(payload, {
    maxBytes, listPaths: [listPath],
    auxTrimSteps: [
      (p) => {
        const c = p?.cluster;
        if (c?.idea_page && typeof c.idea_page === 'object') {
          if (Array.isArray(c.idea_page.related_interests) && c.idea_page.related_interests.length > 20) c.idea_page.related_interests = c.idea_page.related_interests.slice(0, 20);
          if (Array.isArray(c.idea_page.ideas_pivots) && c.idea_page.ideas_pivots.length > 20) c.idea_page.ideas_pivots = c.idea_page.ideas_pivots.slice(0, 20);
        }
        if (Array.isArray(c?.discovered_accounts) && c.discovered_accounts.length > 10) c.discovered_accounts = c.discovered_accounts.slice(0, 10);
      },
      (p) => {
        const c = p?.cluster;
        if (c?.idea_page && typeof c.idea_page === 'object') { c.idea_page.related_interests = []; c.idea_page.ideas_pivots = []; }
        if (Array.isArray(c?.discovered_accounts)) c.discovered_accounts = [];
      }
    ]
  });
}
