/**
 * src/modules/newborn/cluster-keywords-repo.mjs
 *
 * Relational SSOT Repository (`<= 300 NL`) over `public.newborn_cluster_keywords`
 * (Option 5B), joined on read with `public.pinterest_interest_taxonomy` and
 * `public.trends_cache('predicted_peaks_90d')` + `< 65 KiB` wire-budget guard.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isPeakMetricsChecked } from '../../core/pinterest/trends-metrics.mjs';
import { normalizePinterestInterestId, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { clampPgVarchar, stripPgNulAndLoneSurrogates, toSafePgDate, toFiniteNumberOr } from '../../domain/pg-payload-guards.mjs';
import { enforceArrayWireBudget, WIRE_BUDGET_BYTES } from '../../lib/wire-budget.mjs';
import { escapeSqlWildcards, parseJsonArray, parseJsonObject, sanitizeForJsonb, toIsoOrNull, toTimestampMs } from '../../utils.mjs';

const PREDICTED_PEAKS_CACHE_KIND = 'predicted_peaks_90d';
const UPSERT_CHUNK_SIZE = 300;
const EMPTY_SOURCE_COUNTS = Object.freeze({ trends: 0, typeahead: 0, idea_page: 0, search_bubbles: 0, verified_taxonomy: 0 });

const normTerm = (v) => clampPgVarchar(stripPgNulAndLoneSurrogates(v).replace(/\s+/g, ' ').trim().toLowerCase(), 255).trim();
const normCountry = (v) => { const cc = String(v || '').trim().toUpperCase(); return /^[A-Z]{2}$/.test(cc) ? cc : 'US'; };
const toNum = (v) => (v === null || v === undefined || v === '' || typeof v === 'boolean' || !Number.isFinite(Number(v)) ? null : Number(v));
const toDateOnly = (v) => toSafePgDate(v);
function parseTermFilterList(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || '').split(',');
  return Array.from(new Set(arr.map((t) => String(t ?? '').replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean))).slice(0, 25);
}
function pitJoinSql(sql, cc) {
  if (cc === 'US') return sql`LEFT JOIN pinterest_interest_taxonomy pit ON pit.country = ${cc} AND pit.slug = nck.slug`;
  return sql`LEFT JOIN LATERAL (
    SELECT slug, mapped, interest_id, canonical_url, search_volume, has_explicit_volume, breadcrumbs, updated_at
    FROM pinterest_interest_taxonomy
    WHERE slug = nck.slug AND country IN (${cc}, 'US')
    ORDER BY (country = ${cc}) DESC LIMIT 1
  ) pit ON TRUE`;
}
const validTaxonomySql = (sql) => sql`((pit.mapped = TRUE AND pit.interest_id ~ '^[1-9][0-9]*$') OR (pit.mapped IS NULL AND nck.interest_id ~ '^[1-9][0-9]*$'))`;
const safeMetaVolSql = (sql) => sql`(CASE WHEN NULLIF(nck.metadata->>'volume', '') ~ '^[0-9]+$' THEN NULLIF(NULLIF(nck.metadata->>'volume', '')::bigint, 0) END)`;
const safePeakNumSql = (sql, key) => sql`(CASE WHEN NULLIF(tc.payload->>${key}, '') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN NULLIF(tc.payload->>${key}, '')::double precision END)`;
const safeLastEnrichedSql = (sql) => sql`(CASE WHEN pit.slug IS NOT NULL OR COALESCE((nck.metadata->>'volume_enriched')::boolean, FALSE) THEN GREATEST(pit.updated_at, CASE WHEN (nck.metadata->>'last_enriched_at') ~ '^\\d{4}-\\d{2}-\\d{2}T' THEN (nck.metadata->>'last_enriched_at')::timestamptz END, tc.updated_at, CASE WHEN (tc.payload->>'last_enriched_at') ~ '^\\d{4}-\\d{2}-\\d{2}T' THEN (tc.payload->>'last_enriched_at')::timestamptz END) ELSE NULL END)`;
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
  const pitId = row?.pit_mapped === true ? normalizePinterestInterestId(row?.pit_interest_id) : null;
  const storedId = normalizePinterestInterestId(row?.interest_id);
  const interestId = hasPit ? (row.pit_mapped === true ? (pitId || storedId) : null) : storedId;
  const rawPitVol = toNum(row?.pit_search_volume);
  const pitVol = hasPit && row.pit_mapped === true && rawPitVol !== null && rawPitVol >= 0
    ? ((Math.round(rawPitVol) === 0 && row.pit_has_explicit_volume !== true) ? null : Math.round(rawPitVol))
    : null;
  const metaVol = toNum(meta.volume);
  const volume = pitVol ?? (hasPit ? null : (metaVol !== null && metaVol > 0 ? Math.round(metaVol) : null));
  const pitCrumbs = hasPit && row.pit_mapped === true
    ? normalizeTaxonomyBreadcrumbLinks(parseJsonArray(row?.pit_breadcrumbs), []).map((l) => l.name)
    : [];
  const metaCrumbs = Array.isArray(meta.seo_breadcrumbs) ? meta.seo_breadcrumbs.filter(Boolean) : [];
  const hasTaxonomy = hasPit ? Boolean(row.pit_mapped === true && interestId) : Boolean(interestId);
  const volumeError = Boolean(row?.volume_error === true && !hasPit);
  const volumeEnriched = hasPit ? true : Boolean(meta.volume_enriched === true && !volumeError);
  const slug = String(row?.slug || slugifyInterestTerm(keyword) || '').trim() || null;
  const rawUrl = hasTaxonomy
    ? (row?.idea_url || (hasPit && row.pit_mapped === true ? row?.pit_canonical_url : null) ||
      (interestId && slug ? `https://www.pinterest.com/ideas/${encodeURIComponent(slug)}/${interestId}/` : null))
    : null;
  const ideaUrl = rawUrl ? (sanitizeHttpUrl(String(rawUrl), { allowRelative: true }) || null) : null;
  const weekly = toNum(row?.weekly_change) ?? toNum(peak.weekly_change);
  const monthly = toNum(row?.monthly_change) ?? toNum(peak.monthly_change);
  const yearly = toNum(row?.yearly_change) ?? toNum(peak.yearly_change);
  const peakNegative = peak.has_prediction === false;
  const pred90 = peakNegative ? null : (toNum(row?.predicted_90d_growth) ?? toNum(peak.predicted_90d_growth));
  const predDate = peakNegative ? null : (toDateOnly(row?.predicted_peak_date) ?? toDateOnly(peak.predicted_peak_date));
  const hasPrediction = peakNegative ? false : Boolean(meta.has_prediction === true || peak.has_prediction === true || pred90 !== null || predDate !== null);
  const metricsChecked = Boolean(meta.metrics_checked === true || isPeakMetricsChecked(peak) || hasPrediction);
  const isRising = hasPrediction && Boolean(meta.is_predicted_peak_rising === true || peak.is_predicted_peak_rising === true || (pred90 !== null && pred90 > 5));
  const lastEnrichedAt = volumeEnriched
    ? maxUtcIso(row?.pit_updated_at, row?.peak_updated_at, meta.last_enriched_at, peak.last_enriched_at)
    : null;

  return {
    keyword, slug, sources, trend_tabs: Array.isArray(meta.trend_tabs) ? meta.trend_tabs : [],
    volume, formatted_volume: volume !== null && volume > 0 ? volume.toLocaleString('en-US') : null,
    has_taxonomy: hasTaxonomy,
    is_related_interest: Boolean(meta.is_related_interest || sources.includes('related_interest') || sources.includes('idea_pivot')),
    is_search_bubble: Boolean(meta.is_search_bubble || sources.includes('search_bubble') || sources.includes('serp_capsule') || sources.includes('pin_graph_capsule')),
    interest_id: interestId, idea_url: ideaUrl,
    weekly_change: weekly, monthly_change: monthly, yearly_change: yearly,
    has_prediction: hasPrediction, metrics_checked: metricsChecked,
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
  const display = clampPgVarchar(
    stripPgNulAndLoneSurrogates(kw?.keyword ?? kw?.term ?? normalized).replace(/\s+/g, ' '),
    255,
    { trim: true }
  ) || normalized;
  const slug = clampPgVarchar(slugifyInterestTerm(stripPgNulAndLoneSurrogates(kw?.slug || normalized)), 255, { trim: true }) || null;
  const interestId = normalizePinterestInterestId(kw?.interest_id);
  const hasTax = Boolean(interestId);
  const ideaUrl = hasTax && kw?.idea_url ? (sanitizeHttpUrl(String(kw.idea_url), { allowRelative: true }) || null) : null;
  const sources = Array.isArray(kw?.sources) ? kw.sources.map((s) => stripPgNulAndLoneSurrogates(s).trim().toLowerCase()).filter(Boolean) : [];
  const volNum = toNum(kw?.volume);
  const pred90 = toNum(kw?.predicted_90d_growth);
  const predDate = toDateOnly(kw?.predicted_peak_date);
  const hasPred = kw?.has_prediction === false ? false : Boolean(kw?.has_prediction === true || pred90 !== null || predDate !== null);
  const metricsChecked = Boolean(kw?.metrics_checked === true || kw?.has_prediction === false || hasPred);
  const meta = sanitizeForJsonb({
    ...(volNum !== null && volNum > 0 ? { volume: Math.round(volNum) } : {}),
    has_taxonomy: hasTax,
    volume_enriched: Boolean(kw?.volume_enriched),
    volume_rechecked_v2: Boolean(kw?.volume_rechecked_v2),
    is_related_interest: Boolean(kw?.is_related_interest),
    is_search_bubble: Boolean(kw?.is_search_bubble),
    has_prediction: hasPred,
    metrics_checked: metricsChecked,
    is_predicted_peak_rising: hasPred && Boolean(kw?.is_predicted_peak_rising),
    ...(Array.isArray(kw?.trend_tabs) && kw.trend_tabs.length > 0 ? { trend_tabs: kw.trend_tabs } : {}),
    ...(kw?.l1_interest ? { l1_interest: String(kw.l1_interest).trim().toLowerCase() } : {}),
    ...(Array.isArray(kw?.seo_breadcrumbs) && kw.seo_breadcrumbs.length > 0 ? { seo_breadcrumbs: kw.seo_breadcrumbs } : {}),
    ...(toNum(kw?.trends_search_count) !== null ? { trends_search_count: Math.round(Number(kw.trends_search_count)) } : {}),
    ...(kw?.volume_enriched && toIsoOrNull(kw?.last_enriched_at) ? { last_enriched_at: toIsoOrNull(kw.last_enriched_at) } : {})
  });
  return {
    normalized_keyword: normalized, keyword: display, slug, interest_id: interestId, idea_url: ideaUrl, sources,
    weekly_change: toNum(kw?.weekly_change), monthly_change: toNum(kw?.monthly_change), yearly_change: toNum(kw?.yearly_change),
    predicted_90d_growth: hasPred ? pred90 : null, predicted_peak_date: hasPred ? predDate : null,
    volume_error: Boolean(kw?.volume_error && !kw?.volume_enriched),
    volume_error_reason: kw?.volume_error && !kw?.volume_enriched && kw?.volume_error_reason ? (clampPgVarchar(kw.volume_error_reason, 64, { trim: true }) || null) : null,
    sort_score: toFiniteNumberOr(kw?.cluster_score ?? kw?.sort_score, 0), metadata: meta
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
        interest_id = CASE
          WHEN COALESCE((EXCLUDED.metadata->>'volume_enriched')::boolean, FALSE) AND NOT COALESCE((EXCLUDED.metadata->>'has_taxonomy')::boolean, FALSE) THEN NULL
          ELSE COALESCE(EXCLUDED.interest_id, newborn_cluster_keywords.interest_id)
        END,
        idea_url = CASE
          WHEN COALESCE((EXCLUDED.metadata->>'volume_enriched')::boolean, FALSE) AND NOT COALESCE((EXCLUDED.metadata->>'has_taxonomy')::boolean, FALSE) THEN NULL
          ELSE COALESCE(EXCLUDED.idea_url, newborn_cluster_keywords.idea_url)
        END,
        sources = EXCLUDED.sources, weekly_change = COALESCE(EXCLUDED.weekly_change, newborn_cluster_keywords.weekly_change),
        monthly_change = COALESCE(EXCLUDED.monthly_change, newborn_cluster_keywords.monthly_change), yearly_change = COALESCE(EXCLUDED.yearly_change, newborn_cluster_keywords.yearly_change),
        predicted_90d_growth = CASE
          WHEN COALESCE((EXCLUDED.metadata->>'metrics_checked')::boolean, FALSE) AND NOT COALESCE((EXCLUDED.metadata->>'has_prediction')::boolean, FALSE) THEN NULL
          ELSE COALESCE(EXCLUDED.predicted_90d_growth, newborn_cluster_keywords.predicted_90d_growth)
        END,
        predicted_peak_date = CASE
          WHEN COALESCE((EXCLUDED.metadata->>'metrics_checked')::boolean, FALSE) AND NOT COALESCE((EXCLUDED.metadata->>'has_prediction')::boolean, FALSE) THEN NULL
          ELSE COALESCE(EXCLUDED.predicted_peak_date, newborn_cluster_keywords.predicted_peak_date)
        END,
        volume_error = EXCLUDED.volume_error, volume_error_reason = EXCLUDED.volume_error_reason,
        sort_score = EXCLUDED.sort_score,
        metadata = (CASE
          WHEN COALESCE((EXCLUDED.metadata->>'volume_enriched')::boolean, FALSE) AND NOT COALESCE((EXCLUDED.metadata->>'has_taxonomy')::boolean, FALSE)
            THEN (COALESCE(newborn_cluster_keywords.metadata, '{}'::jsonb) - 'volume')
          ELSE COALESCE(newborn_cluster_keywords.metadata, '{}'::jsonb)
        END) || EXCLUDED.metadata,
        updated_at = NOW();`;
    written += chunk.length;
  }
  return written;
}

function buildOrderBySql(sql, sort = 'score', sortDir = 'desc') {
  const dir = String(sortDir || 'desc').toLowerCase() === 'asc' ? sql`ASC` : sql`DESC`;
  const s = String(sort || 'score').toLowerCase();
  const metaVol = safeMetaVolSql(sql);
  const effVol = sql`COALESCE(CASE WHEN pit.mapped THEN pit.search_volume END, ${metaVol}, 0)`;
  if (s === 'keyword') return sql`nck.normalized_keyword ${dir}`;
  if (s === 'volume') return sql`COALESCE(CASE WHEN pit.mapped THEN pit.search_volume END, ${metaVol}) ${dir} NULLS LAST, nck.sort_score DESC, nck.normalized_keyword ASC`;
  if (s === 'taxonomy') return sql`${validTaxonomySql(sql)} ${dir}, ${effVol} DESC, nck.normalized_keyword ASC`;
  if (s === 'weekly') return sql`COALESCE(nck.weekly_change, ${safePeakNumSql(sql, 'weekly_change')}) ${dir} NULLS LAST, nck.sort_score DESC`;
  if (s === 'monthly') return sql`COALESCE(nck.monthly_change, ${safePeakNumSql(sql, 'monthly_change')}) ${dir} NULLS LAST, nck.sort_score DESC`;
  if (s === 'yearly') return sql`COALESCE(nck.yearly_change, ${safePeakNumSql(sql, 'yearly_change')}) ${dir} NULLS LAST, nck.sort_score DESC`;
  if (s === 'predicted_90d') return sql`COALESCE(nck.predicted_90d_growth, ${safePeakNumSql(sql, 'predicted_90d_growth')}) ${dir} NULLS LAST, nck.sort_score DESC`;
  if (s === 'last_enriched') return sql`${safeLastEnrichedSql(sql)} ${dir} NULLS LAST, nck.sort_score DESC`;
  return sql`(${effVol} > 0) ${dir}, ${effVol} ${dir}, nck.sort_score ${dir}, nck.normalized_keyword ASC`;
}

/** Exact cluster keyword enrichment + full-cluster source counts via single-pass SQL JOIN. */
export async function getClusterKeywordCounts(sql, { clusterId, workspaceId, country = 'US' } = {}) {
  const empty = { total: 0, enriched: 0, failed: 0, remaining: 0, unattempted: 0, last_enriched_at: null, source_counts: { ...EMPTY_SOURCE_COUNTS } };
  if (typeof sql !== 'function') return empty;
  const cc = normCountry(country);
  const pitJoin = pitJoinSql(sql, cc);
  const rows = await sql`
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE pit.slug IS NOT NULL OR (COALESCE((nck.metadata->>'volume_enriched')::boolean, FALSE) AND NOT nck.volume_error))::int AS enriched,
           COUNT(*) FILTER (WHERE nck.volume_error AND pit.slug IS NULL AND NOT COALESCE((nck.metadata->>'volume_enriched')::boolean, FALSE))::int AS failed,
           COUNT(*) FILTER (WHERE nck.sources ?| ARRAY['trends','trends_growing','trends_seasonal','trends_monthly','trends_yearly','trends_related'])::int AS trends_count,
           COUNT(*) FILTER (WHERE nck.sources ? 'typeahead')::int AS typeahead_count,
           COUNT(*) FILTER (WHERE nck.sources ?| ARRAY['related_interest','idea_pivot','seo_related_interest','ideas_pivot'])::int AS idea_page_count,
           COUNT(*) FILTER (WHERE nck.sources ?| ARRAY['search_bubble','serp_capsule','pin_graph_capsule'])::int AS search_bubbles_count,
           COUNT(*) FILTER (WHERE ${validTaxonomySql(sql)})::int AS verified_taxonomy_count,
           MAX(${safeLastEnrichedSql(sql)}) AS last_enriched_at
    FROM newborn_cluster_keywords nck
    ${pitJoin}
    LEFT JOIN trends_cache tc ON tc.cache_kind = ${PREDICTED_PEAKS_CACHE_KIND} AND tc.country = ${cc} AND tc.filter_key = nck.normalized_keyword AND tc.expires_at > NOW()
    WHERE nck.cluster_id = ${Number(clusterId)}::bigint AND nck.workspace_id = ${Number(workspaceId)}::int;
  `;
  const r = Array.isArray(rows) ? rows[0] : null;
  const total = Number(r?.total || 0);
  const enriched = Number(r?.enriched || 0);
  const failed = Number(r?.failed || 0);
  const remaining = Math.max(0, total - enriched);
  return {
    total, enriched, failed, remaining, unattempted: Math.max(0, remaining - failed),
    last_enriched_at: toIsoOrNull(r?.last_enriched_at),
    source_counts: {
      trends: Number(r?.trends_count || 0),
      typeahead: Number(r?.typeahead_count || 0),
      idea_page: Number(r?.idea_page_count || 0),
      search_bubbles: Number(r?.search_bubbles_count || 0),
      verified_taxonomy: Number(r?.verified_taxonomy_count || 0)
    }
  };
}

/** Paginated relational read joined with `pinterest_interest_taxonomy` + `trends_cache('predicted_peaks_90d')`. */
export async function queryClusterKeywordsPage(sql, {
  clusterId, workspaceId, country = 'US', page = 1, limit = 50,
  q = '', includeTerms = [], excludeTerms = [], source = 'all',
  taxonomyOnly = false, minVolume = 0, sort = 'score', sortDir = 'desc', fields = 'full'
} = {}) {
  const keywordsOnly = String(fields || '').trim().toLowerCase() === 'keywords_only';
  const maxAllowed = keywordsOnly ? 500 : 50;
  const safeLimit = Math.max(1, Math.min(maxAllowed, Math.trunc(Number(limit) || maxAllowed)));
  const safePage = Math.max(1, Math.trunc(Number(page) || 1));
  const offset = (safePage - 1) * safeLimit;
  const cc = normCountry(country);
  const cleanQ = String(q || '').trim().toLowerCase();
  const escapedQ = cleanQ ? escapeSqlWildcards(cleanQ) : '';
  const incPatterns = parseTermFilterList(includeTerms).map((t) => `%${escapeSqlWildcards(t)}%`);
  const excPatterns = parseTermFilterList(excludeTerms).map((t) => `%${escapeSqlWildcards(t)}%`);
  const cleanSrc = String(source || 'all').trim().toLowerCase();
  const minVolNum = Math.max(0, Number(minVolume) || 0);
  const qClause = escapedQ ? sql`AND nck.normalized_keyword LIKE ${`%${escapedQ}%`} ESCAPE '\\'` : sql``;
  const incClause = incPatterns.length > 0 ? sql`AND EXISTS (SELECT 1 FROM UNNEST(${incPatterns}::text[]) AS inc_pat WHERE nck.normalized_keyword LIKE inc_pat ESCAPE '\\')` : sql``;
  const excClause = excPatterns.length > 0 ? sql`AND NOT EXISTS (SELECT 1 FROM UNNEST(${excPatterns}::text[]) AS exc_pat WHERE nck.normalized_keyword LIKE exc_pat ESCAPE '\\')` : sql``;
  const taxClause = taxonomyOnly ? sql`AND ${validTaxonomySql(sql)}` : sql``;
  const volClause = minVolNum > 0 ? sql`AND COALESCE(CASE WHEN pit.mapped THEN pit.search_volume END, ${safeMetaVolSql(sql)}, 0) >= ${minVolNum}` : sql``;
  const srcClause = cleanSrc === 'trends' ? sql`AND nck.sources ?| ARRAY['trends','trends_growing','trends_seasonal','trends_monthly','trends_yearly','trends_related']`
    : (cleanSrc === 'typeahead' ? sql`AND nck.sources ? 'typeahead'`
      : (cleanSrc === 'idea_page' ? sql`AND nck.sources ?| ARRAY['related_interest','idea_pivot','seo_related_interest','ideas_pivot']`
        : (cleanSrc === 'search_bubbles' ? sql`AND nck.sources ?| ARRAY['search_bubble','serp_capsule','pin_graph_capsule']` : sql``)));
  const pitJoin = pitJoinSql(sql, cc);
  const orderSql = buildOrderBySql(sql, sort, sortDir);
  const whereClause = sql`nck.cluster_id = ${Number(clusterId)}::bigint AND nck.workspace_id = ${Number(workspaceId)}::int ${qClause} ${incClause} ${excClause} ${taxClause} ${volClause} ${srcClause}`;

  const [rows, counts] = await Promise.all([
    keywordsOnly
      ? sql`SELECT nck.normalized_keyword, nck.keyword, COUNT(*) OVER()::int AS filtered_total
            FROM newborn_cluster_keywords nck
            ${pitJoin}
            LEFT JOIN trends_cache tc ON tc.cache_kind = ${PREDICTED_PEAKS_CACHE_KIND} AND tc.country = ${cc} AND tc.filter_key = nck.normalized_keyword AND tc.expires_at > NOW()
            WHERE ${whereClause}
            ORDER BY ${orderSql} LIMIT ${safeLimit} OFFSET ${offset};`
      : sql`SELECT nck.normalized_keyword, nck.keyword, nck.slug, nck.interest_id, nck.idea_url, nck.sources,
                   nck.weekly_change, nck.monthly_change, nck.yearly_change, nck.predicted_90d_growth, nck.predicted_peak_date,
                   nck.volume_error, nck.volume_error_reason, nck.sort_score, nck.metadata, pit.mapped AS pit_mapped,
                   pit.interest_id AS pit_interest_id, pit.canonical_url AS pit_canonical_url, pit.search_volume AS pit_search_volume,
                   pit.has_explicit_volume AS pit_has_explicit_volume, pit.breadcrumbs AS pit_breadcrumbs, pit.updated_at AS pit_updated_at,
                   tc.payload AS peak_payload, tc.updated_at AS peak_updated_at, COUNT(*) OVER()::int AS filtered_total
            FROM newborn_cluster_keywords nck
            ${pitJoin}
            LEFT JOIN trends_cache tc ON tc.cache_kind = ${PREDICTED_PEAKS_CACHE_KIND} AND tc.country = ${cc} AND tc.filter_key = nck.normalized_keyword AND tc.expires_at > NOW()
            WHERE ${whereClause}
            ORDER BY ${orderSql} LIMIT ${safeLimit} OFFSET ${offset};`,
    getClusterKeywordCounts(sql, { clusterId, workspaceId, country: cc })
  ]);

  const list = Array.isArray(rows) ? rows : [];
  const hasFilter = Boolean(cleanQ || incPatterns.length > 0 || excPatterns.length > 0 || taxonomyOnly || minVolNum > 0 || cleanSrc !== 'all');
  let filteredTotal;
  if (list.length > 0 && list[0].filtered_total != null) {
    filteredTotal = Number(list[0].filtered_total);
  } else if (hasFilter && offset > 0) {
    const fallbackRows = await sql`
      SELECT COUNT(*)::int AS filtered_total
      FROM newborn_cluster_keywords nck
      ${pitJoin}
      WHERE ${whereClause};`;
    filteredTotal = Number(Array.isArray(fallbackRows) ? (fallbackRows[0]?.filtered_total || 0) : 0);
  } else {
    filteredTotal = hasFilter ? list.length : Math.max(list.length, counts.total);
  }
  const totalPages = Math.max(1, Math.ceil(filteredTotal / safeLimit));
  return {
    ...(keywordsOnly ? { fields: 'keywords_only' } : {}),
    keywords: keywordsOnly
      ? list.map((r) => String(r?.keyword || r?.normalized_keyword || '').trim()).filter(Boolean)
      : list.map(hydrateJoinedClusterKeywordRow),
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
  const pitJoin = pitJoinSql(sql, cc);
  const rows = await sql`
    SELECT nck.normalized_keyword, nck.keyword, nck.slug, nck.interest_id, nck.idea_url, nck.sources,
           nck.weekly_change, nck.monthly_change, nck.yearly_change, nck.predicted_90d_growth, nck.predicted_peak_date,
           nck.volume_error, nck.volume_error_reason, nck.sort_score, nck.metadata, pit.mapped AS pit_mapped,
           pit.interest_id AS pit_interest_id, pit.canonical_url AS pit_canonical_url, pit.search_volume AS pit_search_volume,
           pit.has_explicit_volume AS pit_has_explicit_volume, pit.breadcrumbs AS pit_breadcrumbs, pit.updated_at AS pit_updated_at,
           tc.payload AS peak_payload, tc.updated_at AS peak_updated_at
    FROM newborn_cluster_keywords nck
    ${pitJoin}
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
