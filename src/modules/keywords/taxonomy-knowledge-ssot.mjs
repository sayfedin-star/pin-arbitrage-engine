/**
 * src/modules/keywords/taxonomy-knowledge-ssot.mjs
 *
 * Global keyword-knowledge SSOT (pure L2 leaf, `<= 280 NL`): read-through over
 * `public.pinterest_interest_taxonomy`, `public.trends_cache('predicted_peaks_90d')`, and
 * global `public.tracked_keywords`, write-through after definitive live Pinterest outcomes,
 * and intake-tx reads of `public.newborn_cluster_keywords`. Imports ONLY src/db, src/domain, src/utils.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { parseJsonArray as toJsonArray, parseJsonObject, toIsoOrNull, toTimestampMs } from '../../utils.mjs';

const DAY_MS = 86_400_000;
const PREDICTED_PEAKS_CACHE_KIND = 'predicted_peaks_90d';
const INTEREST_ID_RE = /^[1-9]\d{0,29}$/;
const IDEA_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.[a-z.]{2,8}\/ideas\//i;

const normalizeTerm = (raw) => String(raw ?? '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 255);
const normalizeCountry = (raw) => { const cc = String(raw || '').trim().toUpperCase(); return /^[A-Z]{2}$/.test(cc) ? cc : 'US'; };
const toPositiveInt = (raw) => { const n = Number(raw); return Number.isSafeInteger(n) && n > 0 ? n : null; };
const toInterestId = (raw) => { const id = String(raw ?? '').trim().replace(/^0+(?=\d)/, ''); return INTEREST_ID_RE.test(id) ? id : null; };
const toFiniteOrNull = (raw) => (raw === null || raw === undefined || raw === '' || !Number.isFinite(Number(raw)) ? null : Number(raw));
const toVolume = (raw, hasExplicit = true) => { const n = toFiniteOrNull(raw); if (n === null || n < 0) return null; const r = Math.round(n); return r === 0 && hasExplicit === false ? null : r; };
const toDateOnly = (raw) => (raw instanceof Date ? (Number.isFinite(raw.getTime()) ? raw.toISOString().slice(0, 10) : null) : (/^\d{4}-\d{2}-\d{2}/.test(String(raw || '').trim()) ? String(raw).trim().slice(0, 10) : null));
function maxUtcIso(...vals) {
  let best = NaN;
  for (const v of vals) { const ms = toTimestampMs(v); if (Number.isFinite(ms) && (!Number.isFinite(best) || ms > best)) best = ms; }
  return Number.isFinite(best) ? toIsoOrNull(new Date(best)) : null;
}
function buildIdeaUrl(rawUrl, slug, interestId) {
  const clean = sanitizeHttpUrl(String(rawUrl || ''), { pinterestBase: true });
  if (clean && IDEA_URL_RE.test(clean)) return clean.endsWith('/') ? clean : `${clean}/`;
  return (slug && interestId) ? `https://www.pinterest.com/ideas/${encodeURIComponent(slug)}/${interestId}/` : null;
}
function buildBreadcrumbChain(rawLinks, rawNames, keyword) {
  const links = normalizeTaxonomyBreadcrumbLinks(toJsonArray(rawLinks), toJsonArray(rawNames));
  const kwSlug = slugifyInterestTerm(keyword || '');
  if (links.length === 0 || (links.length === 1 && kwSlug && slugifyInterestTerm(links[0].name) === kwSlug)) return [];
  return links.map((l) => ({ name: l.name, url: l.url || '', id: l.id || null }));
}
const isRecent = (ts, refreshDays, nowMs) => { const ms = toTimestampMs(ts); return Number.isFinite(ms) && (refreshDays === 0 || (nowMs - ms) < refreshDays * DAY_MS); };

/**
 * Read-through: batch-reads global knowledge for keyword strings from
 * `pinterest_interest_taxonomy` (PK `(country, slug)`), `trends_cache('predicted_peaks_90d')`,
 * and `tracked_keywords` (global dictionary). Terms unknown in all 3 tables are ABSENT.
 */
export async function hydrateTermsFromGlobalKnowledge(sql, terms, { country = 'US', refreshDays = 7 } = {}) {
  const out = new Map();
  if (typeof sql !== 'function' || !Array.isArray(terms) || terms.length === 0) return out;
  const pairs = new Map();
  for (const raw of terms) {
    const term = normalizeTerm(raw);
    const slug = term ? slugifyInterestTerm(term).slice(0, 255) : '';
    if (term && slug && !pairs.has(term)) pairs.set(term, slug);
  }
  if (pairs.size === 0) return out;
  const cc = normalizeCountry(country);
  const days = Number.isFinite(Number(refreshDays)) && Number(refreshDays) >= 0 ? Number(refreshDays) : 7;
  const termList = Array.from(pairs.keys()).sort();
  const slugList = termList.map((t) => pairs.get(t));
  let rows;
  try {
    rows = await sql`
      SELECT i.term, i.slug,
             pit.mapped, pit.interest_id AS pit_interest_id, pit.canonical_url,
             pit.search_volume AS pit_search_volume, pit.has_explicit_volume,
             pit.breadcrumbs, pit.expires_at, pit.updated_at AS pit_updated_at,
             tc.payload AS peak_payload, tc.updated_at AS peak_updated_at,
             tk.interest_id AS tk_interest_id, tk.search_volume AS tk_search_volume,
             tk.seo_breadcrumbs AS tk_seo_breadcrumbs, tk.taxonomy_checked_at
      FROM UNNEST(${termList}::text[], ${slugList}::text[]) AS i(term, slug)
      LEFT JOIN pinterest_interest_taxonomy pit ON pit.country = ${cc} AND pit.slug = i.slug
      LEFT JOIN trends_cache tc ON tc.cache_kind = ${PREDICTED_PEAKS_CACHE_KIND}
        AND tc.country = ${cc} AND tc.filter_key = i.term AND tc.expires_at > NOW()
      LEFT JOIN LATERAL (
        SELECT t.interest_id, t.search_volume, t.seo_breadcrumbs, t.taxonomy_checked_at
        FROM tracked_keywords t WHERE LOWER(t.keyword) = i.term
        ORDER BY (t.interest_id IS NOT NULL) DESC, t.taxonomy_checked_at DESC NULLS LAST, t.id ASC LIMIT 1
      ) tk ON TRUE
      WHERE pit.slug IS NOT NULL OR tc.filter_key IS NOT NULL OR tk.taxonomy_checked_at IS NOT NULL OR tk.interest_id IS NOT NULL;
    `;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[taxonomy-knowledge] read-through failed (${cc}):`, String(err?.message || err).slice(0, 200));
    return out;
  }
  const nowMs = Date.now();
  for (const row of (Array.isArray(rows) ? rows : [])) {
    const term = normalizeTerm(row?.term);
    if (!term) continue;
    const slug = String(row.slug || pairs.get(term) || '');
    const hasPit = row.mapped === true || row.mapped === false;
    const pitId = row.mapped === true ? toInterestId(row.pit_interest_id) : null;
    const tkId = toInterestId(row.tk_interest_id);
    const mapped = hasPit ? Boolean(row.mapped === true && pitId) : Boolean(tkId);
    const interestId = hasPit ? (mapped ? pitId : null) : tkId;
    const pitChain = mapped && hasPit ? buildBreadcrumbChain(row.breadcrumbs, [], term) : [];
    const tkChain = mapped ? toJsonArray(row.tk_seo_breadcrumbs) : [];
    const pitVol = mapped && hasPit ? toVolume(row.pit_search_volume, row.has_explicit_volume === true) : null;
    const pitExpMs = hasPit ? toTimestampMs(row.expires_at) : NaN;
    const pitExpired = Number.isFinite(pitExpMs) && pitExpMs <= nowMs;
    const checkedAt = hasPit ? (row.pit_updated_at || row.taxonomy_checked_at || null) : (row.taxonomy_checked_at || null);
    const peak = parseJsonObject(row.peak_payload, { fallback: {} });
    const pred90 = toFiniteOrNull(peak.predicted_90d_growth);
    const predPeakDate = toDateOnly(peak.predicted_peak_date);
    out.set(term, {
      keyword: term, slug, mapped, interest_id: interestId,
      search_volume: mapped ? (pitVol ?? toVolume(row.tk_search_volume)) : null,
      seo_breadcrumbs: pitChain.length > 0 ? pitChain : tkChain,
      canonical_url: mapped ? buildIdeaUrl(row.canonical_url, slug, interestId) : null,
      taxonomy_checked_at: checkedAt,
      fresh: hasPit ? (!pitExpired && isRecent(row.pit_updated_at, days, nowMs)) : (Boolean(tkId || row.taxonomy_checked_at) && isRecent(row.taxonomy_checked_at, days, nowMs)),
      weekly_change: toFiniteOrNull(peak.weekly_change), monthly_change: toFiniteOrNull(peak.monthly_change), yearly_change: toFiniteOrNull(peak.yearly_change),
      predicted_90d_growth: pred90, predicted_peak_date: predPeakDate,
      is_predicted_peak_rising: Boolean(peak.is_predicted_peak_rising === true || (pred90 !== null && pred90 > 5)),
      last_enriched_at: maxUtcIso(row.pit_updated_at, row.peak_updated_at, row.taxonomy_checked_at, peak.last_enriched_at)
    });
  }
  return out;
}

/**
 * Write-through after definitive live Pinterest outcomes. Updates pre-existing `tracked_keywords`,
 * persists 90d forecast & historical curves into `trends_cache('predicted_peaks_90d')`, and updates
 * matching `newborn_cluster_keywords` rows scoped by `(cluster_id, workspace_id)`.
 */
export async function persistTermKnowledgeWriteThrough(sql, entries, {
  country = 'US', workspaceId = null, folderId = null, clusterId = null
} = {}) {
  const result = { trackedUpdated: 0, clusterKeywordsUpdated: 0, predictedPeaksUpdated: 0 };
  if (typeof sql !== 'function' || !Array.isArray(entries) || entries.length === 0) return result;
  const nowIso = new Date().toISOString();
  const byKeyword = new Map();
  for (const e of entries) {
    const keyword = normalizeTerm(e?.keyword ?? e?.term ?? e?.name);
    if (!keyword) continue;
    const slug = slugifyInterestTerm(e.slug || keyword).slice(0, 255) || null;
    const interestId = e.mapped === false ? null : toInterestId(e.interest_id ?? e.id);
    const hasExplicit = e.has_explicit_volume !== false;
    const searchVolume = e.mapped === false ? null : toVolume(e.search_volume ?? e.internal_search_count, hasExplicit);
    const seoBreadcrumbs = interestId ? buildBreadcrumbChain(e.seo_breadcrumb_links ?? e.breadcrumbs, e.seo_breadcrumbs, keyword) : [];
    const [weekly, monthly, yearly, pred90] = [e.weekly_change, e.monthly_change, e.yearly_change, e.predicted_90d_growth].map(toFiniteOrNull);
    const predDate = toDateOnly(e.predicted_peak_date);
    const hasTax = e.mapped === true || e.mapped === false || Boolean(interestId) || searchVolume !== null || seoBreadcrumbs.length > 0;
    const hasPeak = weekly !== null || monthly !== null || yearly !== null || pred90 !== null || predDate !== null;
    byKeyword.set(keyword, {
      keyword, slug, interest_id: interestId, search_volume: searchVolume, seo_breadcrumbs: seoBreadcrumbs,
      idea_url: interestId ? buildIdeaUrl(e.canonical_url ?? e.idea_url, slug, interestId) : null,
      weekly_change: weekly, monthly_change: monthly, yearly_change: yearly, predicted_90d_growth: pred90, predicted_peak_date: predDate,
      is_predicted_peak_rising: Boolean(e.is_predicted_peak_rising === true || (pred90 !== null && pred90 > 5)), hasTax, hasPeak
    });
  }
  if (byKeyword.size === 0) return result;
  const rows = Array.from(byKeyword.values()).sort((a, b) => (a.keyword < b.keyword ? -1 : a.keyword > b.keyword ? 1 : 0));
  const taxRows = rows.filter((r) => r.hasTax);
  const peakRows = rows.filter((r) => r.hasPeak).map((r) => ({
    filter_key: r.keyword,
    payload: {
      ...(r.weekly_change !== null ? { weekly_change: r.weekly_change } : {}), ...(r.monthly_change !== null ? { monthly_change: r.monthly_change } : {}),
      ...(r.yearly_change !== null ? { yearly_change: r.yearly_change } : {}), ...(r.predicted_90d_growth !== null ? { predicted_90d_growth: r.predicted_90d_growth } : {}),
      ...(r.predicted_peak_date ? { predicted_peak_date: r.predicted_peak_date } : {}), is_predicted_peak_rising: r.is_predicted_peak_rising, last_enriched_at: nowIso
    }
  }));
  const [cc, wid, cid, fid] = [normalizeCountry(country), toPositiveInt(workspaceId), toPositiveInt(clusterId), toPositiveInt(folderId)];
  try {
    if (taxRows.length > 0) {
      const tkRes = await sql`
        WITH incoming AS (
          SELECT r.keyword, r.interest_id, r.search_volume, r.seo_breadcrumbs
          FROM jsonb_to_recordset(${jsonbParam(sql, taxRows)}) AS r(keyword text, interest_id text, search_volume bigint, seo_breadcrumbs jsonb)
        )
        UPDATE tracked_keywords tk
        SET interest_id = COALESCE(inc.interest_id, tk.interest_id),
            search_volume = COALESCE(inc.search_volume, tk.search_volume),
            seo_breadcrumbs = CASE WHEN jsonb_typeof(inc.seo_breadcrumbs) = 'array' AND jsonb_array_length(inc.seo_breadcrumbs) > 0
              THEN inc.seo_breadcrumbs ELSE tk.seo_breadcrumbs END,
            taxonomy_checked_at = NOW(), updated_at = NOW()
        FROM incoming inc
        WHERE LOWER(tk.keyword) = inc.keyword
          AND (COALESCE(inc.interest_id, tk.interest_id) IS DISTINCT FROM tk.interest_id
            OR COALESCE(inc.search_volume, tk.search_volume) IS DISTINCT FROM tk.search_volume
            OR (jsonb_typeof(inc.seo_breadcrumbs) = 'array' AND jsonb_array_length(inc.seo_breadcrumbs) > 0 AND inc.seo_breadcrumbs IS DISTINCT FROM tk.seo_breadcrumbs)
            OR tk.taxonomy_checked_at IS NULL OR tk.taxonomy_checked_at <= NOW() - INTERVAL '15 minutes')
        RETURNING tk.id;
      `;
      result.trackedUpdated = Array.isArray(tkRes) ? tkRes.length : 0;
    }
    if (peakRows.length > 0) {
      const pkRes = await sql`
        INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
        SELECT ${PREDICTED_PEAKS_CACHE_KIND}, ${cc}, r.filter_key, r.payload, NOW() + INTERVAL '7 days', NOW()
        FROM jsonb_to_recordset(${jsonbParam(sql, peakRows)}) AS r(filter_key text, payload jsonb)
        ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
          payload = COALESCE(trends_cache.payload, '{}'::jsonb) || EXCLUDED.payload,
          expires_at = EXCLUDED.expires_at, updated_at = NOW()
        RETURNING filter_key;
      `;
      result.predictedPeaksUpdated = Array.isArray(pkRes) ? pkRes.length : 0;
    }
    if (wid && (cid || fid)) {
      const nckRes = await sql`
        WITH incoming AS (
          SELECT r.keyword, r.slug, r.interest_id, r.idea_url, r.weekly_change, r.monthly_change,
                 r.yearly_change, r.predicted_90d_growth, NULLIF(r.predicted_peak_date, '')::date AS predicted_peak_date, r."hasTax" AS has_tax
          FROM jsonb_to_recordset(${jsonbParam(sql, rows)}) AS r(
            keyword text, slug text, interest_id text, idea_url text, weekly_change double precision, monthly_change double precision,
            yearly_change double precision, predicted_90d_growth double precision, predicted_peak_date text, "hasTax" boolean)
        )
        UPDATE newborn_cluster_keywords nck
        SET interest_id = COALESCE(inc.interest_id, nck.interest_id), slug = COALESCE(inc.slug, nck.slug), idea_url = COALESCE(inc.idea_url, nck.idea_url),
            weekly_change = COALESCE(inc.weekly_change, nck.weekly_change), monthly_change = COALESCE(inc.monthly_change, nck.monthly_change),
            yearly_change = COALESCE(inc.yearly_change, nck.yearly_change), predicted_90d_growth = COALESCE(inc.predicted_90d_growth, nck.predicted_90d_growth),
            predicted_peak_date = COALESCE(inc.predicted_peak_date, nck.predicted_peak_date),
            volume_error = CASE WHEN inc.has_tax THEN FALSE ELSE nck.volume_error END,
            volume_error_reason = CASE WHEN inc.has_tax THEN NULL ELSE nck.volume_error_reason END, updated_at = NOW()
        FROM incoming inc
        WHERE nck.workspace_id = ${wid} AND nck.normalized_keyword = inc.keyword
          AND nck.cluster_id = COALESCE(${cid}::bigint, (SELECT kf.source_cluster_id FROM keyword_folders kf WHERE kf.id = ${fid}::int AND kf.workspace_id = ${wid}))
        RETURNING nck.normalized_keyword;`;
      result.clusterKeywordsUpdated = Array.isArray(nckRes) ? nckRes.length : 0;
    }
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[taxonomy-knowledge] write-through failed (${cc}):`, String(err?.message || err).slice(0, 200));
  }
  return result;
}

/** Intake-tx read of `newborn_cluster_keywords` rows for `(cluster_id, workspace_id)` matching `terms`. */
export async function loadClusterKeywordsForIntakeTx(tx, { workspaceId, clusterId, terms } = {}) {
  const out = new Map();
  const wid = toPositiveInt(workspaceId);
  const cid = toPositiveInt(clusterId);
  const termList = Array.from(new Set((Array.isArray(terms) ? terms : []).map(normalizeTerm).filter(Boolean))).sort();
  if (typeof tx !== 'function' || !wid || !cid || termList.length === 0) return out;
  const rows = await tx`
    SELECT normalized_keyword, keyword, slug, interest_id, idea_url, sources, weekly_change, monthly_change,
           yearly_change, predicted_90d_growth, predicted_peak_date, sort_score, metadata
    FROM newborn_cluster_keywords
    WHERE cluster_id = ${cid} AND workspace_id = ${wid} AND normalized_keyword = ANY(${termList}::text[])
    ORDER BY normalized_keyword ASC;
  `;
  for (const row of (Array.isArray(rows) ? rows : [])) {
    const nk = normalizeTerm(row?.normalized_keyword);
    if (!nk) continue;
    out.set(nk, {
      keyword: String(row.keyword || nk), slug: row.slug ? String(row.slug) : null,
      interest_id: toInterestId(row.interest_id),
      idea_url: row.idea_url ? (sanitizeHttpUrl(String(row.idea_url), { pinterestBase: true }) || null) : null,
      sources: toJsonArray(row.sources), weekly_change: toFiniteOrNull(row.weekly_change),
      monthly_change: toFiniteOrNull(row.monthly_change), yearly_change: toFiniteOrNull(row.yearly_change),
      predicted_90d_growth: toFiniteOrNull(row.predicted_90d_growth),
      predicted_peak_date: toDateOnly(row.predicted_peak_date),
      sort_score: toFiniteOrNull(row.sort_score) ?? 0, metadata: parseJsonObject(row.metadata, { fallback: {} })
    });
  }
  return out;
}
