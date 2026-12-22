/**
 * src/modules/keywords/taxonomy-knowledge-ssot.mjs
 *
 * Global keyword-knowledge SSOT (L3 leaf, `<= 360 NL`): read-through over
 * `public.pinterest_interest_taxonomy`, `public.trends_cache('predicted_peaks_90d')`, and
 * global `public.tracked_keywords`, write-through after definitive live Pinterest outcomes
 * (including negative-cache peak sentinels, stale-poison clearing, slug fallback matching,
 * and SSOT `nck.sort_score` recomputation), and intake-tx reads of `public.newborn_cluster_keywords`.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { buildNegativeMetricsSentinel, isPeakMetricsChecked } from '../../core/pinterest/trends-metrics.mjs';
import { normalizePinterestInterestId, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { parseJsonArray as toJsonArray, parseJsonObject, toIsoOrNull, toTimestampMs } from '../../utils.mjs';
import { computeClusterKeywordScore } from '../newborn/cluster-score-ssot.mjs';

const DAY_MS = 86_400_000;
const KNOWLEDGE_BATCH_SIZE = 500;
const PREDICTED_PEAKS_CACHE_KIND = 'predicted_peaks_90d';
const IDEA_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.[a-z.]{2,8}\/ideas\//i;

const normalizeTerm = (raw) => String(raw ?? '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 255);
const normalizeCountry = (raw) => { const cc = String(raw || '').trim().toUpperCase(); return /^[A-Z]{2}$/.test(cc) ? cc : 'US'; };
const toPositiveInt = (raw) => { const n = Number(raw); return Number.isSafeInteger(n) && n > 0 ? n : null; };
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
  const rows = [];
  try {
    for (let i = 0; i < termList.length; i += KNOWLEDGE_BATCH_SIZE) {
      const tChunk = termList.slice(i, i + KNOWLEDGE_BATCH_SIZE);
      const sChunk = slugList.slice(i, i + KNOWLEDGE_BATCH_SIZE);
      const chunkRows = await sql`
      SELECT i.term, i.slug,
             pit.mapped, pit.interest_id AS pit_interest_id, pit.canonical_url,
             pit.search_volume AS pit_search_volume, pit.has_explicit_volume,
             pit.breadcrumbs, pit.expires_at, pit.updated_at AS pit_updated_at,
             tc.payload AS peak_payload, tc.updated_at AS peak_updated_at,
             tk.interest_id AS tk_interest_id, tk.search_volume AS tk_search_volume,
             tk.seo_breadcrumbs AS tk_seo_breadcrumbs, tk.taxonomy_checked_at
      FROM UNNEST(${tChunk}::text[], ${sChunk}::text[]) AS i(term, slug)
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
      if (Array.isArray(chunkRows) && chunkRows.length > 0) rows.push(...chunkRows);
    }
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
    const pitId = row.mapped === true ? normalizePinterestInterestId(row.pit_interest_id) : null;
    const tkId = normalizePinterestInterestId(row.tk_interest_id);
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
    const hasPrediction = Boolean(peak.has_prediction === true || pred90 !== null || predPeakDate !== null);
    const metricsChecked = isPeakMetricsChecked(peak);
    out.set(term, {
      keyword: term, slug, mapped, interest_id: interestId,
      search_volume: mapped ? (pitVol ?? toVolume(row.tk_search_volume, false)) : null,
      seo_breadcrumbs: pitChain.length > 0 ? pitChain : tkChain,
      canonical_url: mapped ? buildIdeaUrl(row.canonical_url, slug, interestId) : null,
      taxonomy_checked_at: checkedAt,
      fresh: hasPit ? (!pitExpired && isRecent(row.pit_updated_at, days, nowMs)) : (Boolean(tkId || row.taxonomy_checked_at) && isRecent(row.taxonomy_checked_at, days, nowMs)),
      weekly_change: toFiniteOrNull(peak.weekly_change), monthly_change: toFiniteOrNull(peak.monthly_change), yearly_change: toFiniteOrNull(peak.yearly_change),
      predicted_90d_growth: pred90, predicted_peak_date: predPeakDate,
      has_prediction: hasPrediction, metrics_checked: metricsChecked,
      is_predicted_peak_rising: Boolean(hasPrediction && (peak.is_predicted_peak_rising === true || (pred90 !== null && pred90 > 5))),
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
    const clearTax = e.mapped === false;
    const interestId = clearTax ? null : normalizePinterestInterestId(e.interest_id ?? e.id);
    const hasExplicit = e.has_explicit_volume === true;
    const searchVolume = clearTax ? null : toVolume(e.search_volume ?? e.internal_search_count, hasExplicit);
    const seoBreadcrumbs = interestId ? buildBreadcrumbChain(e.seo_breadcrumb_links ?? e.breadcrumbs, e.seo_breadcrumbs, keyword) : [];
    const [weekly, monthly, yearly, pred90] = [e.weekly_change, e.monthly_change, e.yearly_change, e.predicted_90d_growth].map(toFiniteOrNull);
    const predDate = toDateOnly(e.predicted_peak_date);
    const hasTax = e.mapped === true || clearTax || Boolean(interestId) || searchVolume !== null || seoBreadcrumbs.length > 0;
    const hasPositivePeak = pred90 !== null || predDate !== null || e.has_prediction === true;
    const metricsChecked = Boolean(e.metrics_checked === true || hasPositivePeak || e.has_prediction === false);
    const clearPeak = Boolean(metricsChecked && !hasPositivePeak);
    const hasPeakWrite = weekly !== null || monthly !== null || yearly !== null || hasPositivePeak || clearPeak;
    byKeyword.set(keyword, {
      keyword, slug, interest_id: interestId, search_volume: searchVolume, seo_breadcrumbs: seoBreadcrumbs,
      idea_url: interestId ? buildIdeaUrl(e.canonical_url ?? e.idea_url, slug, interestId) : null,
      weekly_change: weekly, monthly_change: monthly, yearly_change: yearly,
      predicted_90d_growth: clearPeak ? null : pred90,
      predicted_peak_date: clearPeak ? null : predDate,
      is_predicted_peak_rising: clearPeak ? false : Boolean(e.is_predicted_peak_rising === true || (pred90 !== null && pred90 > 5)),
      has_tax: hasTax, clear_tax: clearTax, has_positive_peak: hasPositivePeak, clear_peak: clearPeak,
      metrics_checked: metricsChecked, has_peak_write: hasPeakWrite, now_iso: nowIso
    });
  }
  if (byKeyword.size === 0) return result;
  const rows = Array.from(byKeyword.values()).sort((a, b) => (a.keyword < b.keyword ? -1 : a.keyword > b.keyword ? 1 : 0));
  const taxRows = rows.filter((r) => r.has_tax);
  const peakRows = rows.filter((r) => r.has_peak_write).map((r) => {
    const curves = {
      ...(r.weekly_change !== null ? { weekly_change: r.weekly_change } : {}),
      ...(r.monthly_change !== null ? { monthly_change: r.monthly_change } : {}),
      ...(r.yearly_change !== null ? { yearly_change: r.yearly_change } : {})
    };
    const payload = r.clear_peak
      ? { ...buildNegativeMetricsSentinel(nowIso), ...curves }
      : {
          ...curves,
          ...(r.predicted_90d_growth !== null ? { predicted_90d_growth: r.predicted_90d_growth } : {}),
          ...(r.predicted_peak_date ? { predicted_peak_date: r.predicted_peak_date } : {}),
          ...(r.has_positive_peak ? { is_predicted_peak_rising: r.is_predicted_peak_rising, has_prediction: true, metrics_checked: true } : {}),
          last_enriched_at: nowIso
        };
    return { filter_key: r.keyword, payload };
  });
  const [cc, wid, cid, fid] = [normalizeCountry(country), toPositiveInt(workspaceId), toPositiveInt(clusterId), toPositiveInt(folderId)];
  try {
    for (let i = 0; i < taxRows.length; i += KNOWLEDGE_BATCH_SIZE) {
      const taxChunk = taxRows.slice(i, i + KNOWLEDGE_BATCH_SIZE);
      const tkRes = await sql`
        WITH incoming AS (
          SELECT r.keyword, r.interest_id, r.search_volume, r.seo_breadcrumbs
          FROM jsonb_to_recordset(${jsonbParam(sql, taxChunk)}) AS r(keyword text, interest_id text, search_volume bigint, seo_breadcrumbs jsonb)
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
      result.trackedUpdated += Array.isArray(tkRes) ? tkRes.length : 0;
    }
    for (let i = 0; i < peakRows.length; i += KNOWLEDGE_BATCH_SIZE) {
      const peakChunk = peakRows.slice(i, i + KNOWLEDGE_BATCH_SIZE);
      const pkRes = await sql`
        INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
        SELECT ${PREDICTED_PEAKS_CACHE_KIND}, ${cc}, r.filter_key, r.payload, NOW() + INTERVAL '7 days', NOW()
        FROM jsonb_to_recordset(${jsonbParam(sql, peakChunk)}) AS r(filter_key text, payload jsonb)
        ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
          payload = CASE
            WHEN (EXCLUDED.payload->>'has_prediction') = 'false' THEN
              (COALESCE(trends_cache.payload, '{}'::jsonb) - 'predicted_90d_growth' - 'predicted_peak_date' - 'is_predicted_peak_rising') || EXCLUDED.payload
            ELSE
              COALESCE(trends_cache.payload, '{}'::jsonb) || EXCLUDED.payload
          END,
          expires_at = EXCLUDED.expires_at, updated_at = NOW()
        RETURNING filter_key;
      `;
      result.predictedPeaksUpdated += Array.isArray(pkRes) ? pkRes.length : 0;
    }
    if (wid && (cid || fid)) {
      const scoreUpdateByKey = new Map();
      for (let i = 0; i < rows.length; i += KNOWLEDGE_BATCH_SIZE) {
        const nckChunk = rows.slice(i, i + KNOWLEDGE_BATCH_SIZE);
        const nckRes = await sql`
          WITH target_cluster AS (
            SELECT COALESCE(${cid}::bigint, (SELECT kf.source_cluster_id FROM keyword_folders kf WHERE kf.id = ${fid}::int AND kf.workspace_id = ${wid})) AS cid
          ),
          incoming AS (
            SELECT r.keyword, r.slug, r.interest_id, r.idea_url, r.search_volume, r.weekly_change, r.monthly_change,
                   r.yearly_change, r.predicted_90d_growth, NULLIF(r.predicted_peak_date, '')::date AS predicted_peak_date,
                   r.is_predicted_peak_rising, r.has_tax, r.clear_tax, r.clear_peak, r.has_positive_peak, r.now_iso
            FROM jsonb_to_recordset(${jsonbParam(sql, nckChunk)}) AS r(
              keyword text, slug text, interest_id text, idea_url text, search_volume bigint,
              weekly_change double precision, monthly_change double precision, yearly_change double precision,
              predicted_90d_growth double precision, predicted_peak_date text, is_predicted_peak_rising boolean,
              has_tax boolean, clear_tax boolean, clear_peak boolean, has_positive_peak boolean, now_iso text)
          ),
          matched AS (
            SELECT DISTINCT ON (nck.cluster_id, nck.normalized_keyword)
              nck.cluster_id, nck.normalized_keyword, inc.slug, inc.interest_id, inc.idea_url, inc.search_volume,
              inc.weekly_change, inc.monthly_change, inc.yearly_change, inc.predicted_90d_growth, inc.predicted_peak_date,
              inc.is_predicted_peak_rising, inc.has_tax, inc.clear_tax, inc.clear_peak, inc.has_positive_peak, inc.now_iso,
              CASE WHEN pit.mapped THEN pit.search_volume ELSE NULL END AS pit_search_volume
            FROM newborn_cluster_keywords nck
            JOIN target_cluster tc_id ON nck.cluster_id = tc_id.cid
            JOIN incoming inc ON nck.normalized_keyword = inc.keyword OR (inc.slug IS NOT NULL AND nck.slug = inc.slug)
            LEFT JOIN pinterest_interest_taxonomy pit ON pit.country = ${cc} AND pit.slug = COALESCE(inc.slug, nck.slug)
            WHERE nck.workspace_id = ${wid}
            ORDER BY nck.cluster_id, nck.normalized_keyword, (nck.normalized_keyword = inc.keyword) DESC, inc.keyword ASC
          )
          UPDATE newborn_cluster_keywords nck
          SET interest_id = CASE WHEN m.clear_tax THEN NULL ELSE COALESCE(m.interest_id, nck.interest_id) END,
              slug = COALESCE(m.slug, nck.slug),
              idea_url = CASE WHEN m.clear_tax THEN NULL ELSE COALESCE(m.idea_url, nck.idea_url) END,
              weekly_change = COALESCE(m.weekly_change, nck.weekly_change),
              monthly_change = COALESCE(m.monthly_change, nck.monthly_change),
              yearly_change = COALESCE(m.yearly_change, nck.yearly_change),
              predicted_90d_growth = CASE WHEN m.clear_peak THEN NULL ELSE COALESCE(m.predicted_90d_growth, nck.predicted_90d_growth) END,
              predicted_peak_date = CASE WHEN m.clear_peak THEN NULL ELSE COALESCE(m.predicted_peak_date, nck.predicted_peak_date) END,
              volume_error = CASE WHEN m.has_tax THEN FALSE ELSE nck.volume_error END,
              volume_error_reason = CASE WHEN m.has_tax THEN NULL ELSE nck.volume_error_reason END,
              metadata = (CASE WHEN m.clear_tax THEN (COALESCE(nck.metadata, '{}'::jsonb) - 'volume') ELSE COALESCE(nck.metadata, '{}'::jsonb) END)
                || CASE WHEN m.clear_tax THEN jsonb_build_object('has_taxonomy', FALSE, 'volume_enriched', TRUE, 'last_enriched_at', m.now_iso)
                        WHEN m.has_tax THEN jsonb_build_object('has_taxonomy', (m.interest_id IS NOT NULL), 'volume_enriched', TRUE, 'last_enriched_at', m.now_iso)
                          || CASE WHEN m.search_volume IS NOT NULL AND m.search_volume > 0 THEN jsonb_build_object('volume', m.search_volume) ELSE '{}'::jsonb END
                        ELSE '{}'::jsonb END
                || CASE WHEN m.clear_peak THEN jsonb_build_object('has_prediction', FALSE, 'is_predicted_peak_rising', FALSE, 'metrics_checked', TRUE)
                        WHEN m.has_positive_peak THEN jsonb_build_object('has_prediction', TRUE, 'is_predicted_peak_rising', m.is_predicted_peak_rising, 'metrics_checked', TRUE)
                        ELSE '{}'::jsonb END,
              updated_at = NOW()
          FROM matched m
          WHERE nck.cluster_id = m.cluster_id AND nck.normalized_keyword = m.normalized_keyword
          RETURNING nck.cluster_id, nck.normalized_keyword, nck.interest_id, nck.sources,
                    nck.weekly_change, nck.monthly_change, nck.yearly_change,
                    nck.predicted_90d_growth, nck.predicted_peak_date, nck.sort_score, nck.metadata,
                    m.search_volume AS incoming_volume, m.pit_search_volume;`;
        result.clusterKeywordsUpdated += Array.isArray(nckRes) ? nckRes.length : 0;
        for (const updatedRow of (Array.isArray(nckRes) ? nckRes : [])) {
          const rCid = toPositiveInt(updatedRow?.cluster_id);
          const rNk = normalizeTerm(updatedRow?.normalized_keyword);
          if (!rCid || !rNk) continue;
          const meta = parseJsonObject(updatedRow.metadata, { fallback: {} });
          const effVol = toFiniteOrNull(updatedRow.incoming_volume) ?? toFiniteOrNull(updatedRow.pit_search_volume) ?? toFiniteOrNull(meta.volume);
          const nextScore = computeClusterKeywordScore({
            volume: effVol, weekly_change: updatedRow.weekly_change, monthly_change: updatedRow.monthly_change,
            yearly_change: updatedRow.yearly_change, sources: toJsonArray(updatedRow.sources),
            interest_id: updatedRow.interest_id,
            has_taxonomy: meta.has_taxonomy === true || Boolean(normalizePinterestInterestId(updatedRow.interest_id)),
            has_prediction: meta.has_prediction, predicted_90d_growth: updatedRow.predicted_90d_growth,
            predicted_peak_date: updatedRow.predicted_peak_date,
            is_predicted_peak_rising: meta.is_predicted_peak_rising === true, metadata: meta
          });
          const prevScore = toFiniteOrNull(updatedRow.sort_score);
          if (prevScore === null || Math.abs(nextScore - prevScore) >= 0.05) {
            scoreUpdateByKey.set(`${rCid}:${rNk}`, { cluster_id: rCid, normalized_keyword: rNk, sort_score: nextScore });
          }
        }
      }
      const scoreUpdates = Array.from(scoreUpdateByKey.values()).sort((a, b) => (
        a.cluster_id !== b.cluster_id ? a.cluster_id - b.cluster_id : (a.normalized_keyword < b.normalized_keyword ? -1 : a.normalized_keyword > b.normalized_keyword ? 1 : 0)
      ));
      for (let i = 0; i < scoreUpdates.length; i += KNOWLEDGE_BATCH_SIZE) {
        const scoreChunk = scoreUpdates.slice(i, i + KNOWLEDGE_BATCH_SIZE);
        await sql`
          WITH incoming AS (
            SELECT r.cluster_id, r.normalized_keyword, r.sort_score
            FROM jsonb_to_recordset(${jsonbParam(sql, scoreChunk)}) AS r(cluster_id bigint, normalized_keyword text, sort_score double precision)
          )
          UPDATE newborn_cluster_keywords nck
          SET sort_score = inc.sort_score, updated_at = NOW()
          FROM incoming inc
          WHERE nck.cluster_id = inc.cluster_id AND nck.workspace_id = ${wid} AND nck.normalized_keyword = inc.normalized_keyword;`;
      }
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
      interest_id: normalizePinterestInterestId(row.interest_id),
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
