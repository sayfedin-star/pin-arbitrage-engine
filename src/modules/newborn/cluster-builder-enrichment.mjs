/**
 * src/modules/newborn/cluster-builder-enrichment.mjs
 *
 * Uncapped Zero-Cookie Trends `/metrics/?predicted_days=90` Curve & 90d Peak Extraction,
 * Interest Volume Enrichment with Global Knowledge SSOT Write-Through, and
 * `keyword_expansions` persistence helpers (`<= 418 NL`).
 */

import { Semaphore } from '../../utils.mjs';
import { computeTrendsCurveChanges } from '../../core/pinterest/trends-client.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { setInterestTaxonomyCacheEntry } from '../keywords/trends-cache.mjs';
import { persistTermKnowledgeWriteThrough } from '../keywords/taxonomy-knowledge-ssot.mjs';
import {
  persistTrendsExpansions,
  persistTypeaheadExpansions,
  persistInterestExpansions,
  persistSearchRankedGuides,
  handleExpansionPersistError
} from '../keywords/expansion-engine.mjs';
import { resolveIdeaPageIntelligence } from './surface-trends.mjs';
import {
  normalizeClusterTerm,
  hasSeedSemanticOverlap,
  resolveInterestLookupTarget
} from './cluster-builder-scoring.mjs';

function extractMetricsCountsSeries(rawSeries) {
  if (!rawSeries) return null;
  const rawList = Array.isArray(rawSeries)
    ? rawSeries
    : (typeof rawSeries === 'object' ? Object.keys(rawSeries).sort().map((k) => rawSeries[k]) : null);
  if (!rawList || rawList.length < 2) return null;
  const nums = rawList
    .map((pt) => Number(pt && typeof pt === 'object' ? (pt.value ?? pt.count ?? pt.normalized_count ?? pt.normalizedCount ?? NaN) : pt))
    .filter((n) => Number.isFinite(n));
  return nums.length >= 2 ? nums : null;
}

function normalizePredictedSeries(rawPred) {
  if (Array.isArray(rawPred)) return rawPred;
  if (rawPred && typeof rawPred === 'object') {
    return Object.keys(rawPred).sort().map((date) => ({ date, value: rawPred[date] }));
  }
  return null;
}

/**
 * Extracts BOTH historical `7d/30d/1y` (`computeTrendsCurveChanges`) AND 90-day predicted peak
 * metrics (`predicted_90d_growth`, `predicted_peak_date`) from a `/metrics/?predicted_days=90` entry.
 */
export function extractMetricsCurveEntry(seriesEntry) {
  if (!seriesEntry || typeof seriesEntry !== 'object') return null;
  const counts = extractMetricsCountsSeries(
    seriesEntry.counts || seriesEntry.normalized_trends || seriesEntry.historical || seriesEntry.time_series || seriesEntry.timeSeries || seriesEntry.values
  );
  const changes = counts ? computeTrendsCurveChanges(counts) : { weekly_change: null, monthly_change: null, yearly_change: null };
  let predicted_90d_growth = null;
  let predicted_peak_date = null;
  let is_predicted_peak_rising = false;
  let has_prediction = false;

  const predictedArr = normalizePredictedSeries(seriesEntry.predicted ?? seriesEntry.predictions ?? seriesEntry.predicted_trends);
  if (predictedArr && predictedArr.length >= 1) {
    const ptVal = (pt) => Number(pt?.value ?? pt?.count ?? pt ?? NaN);
    const baselineVal = predictedArr.length >= 2 ? ptVal(predictedArr[0]) : (counts ? counts[counts.length - 1] : NaN);
    const lastVal = ptVal(predictedArr[predictedArr.length - 1]);
    if (Number.isFinite(baselineVal) && Number.isFinite(lastVal) && baselineVal > 0) {
      predicted_90d_growth = Math.round(((lastVal - baselineVal) / baselineVal) * 1000) / 10;
      has_prediction = true;
      if (predicted_90d_growth > 5) is_predicted_peak_rising = true;
    }
    let maxVal = -Infinity;
    let peakDate = null;
    for (const pt of predictedArr) {
      const v = ptVal(pt);
      if (Number.isFinite(v) && v > maxVal) {
        maxVal = v;
        const rawDate = String(pt?.date || pt?.ds || pt?.week || '').trim();
        peakDate = /^\d{4}-\d{2}-\d{2}/.test(rawDate) ? rawDate.slice(0, 10) : (rawDate || null);
      }
    }
    if (peakDate) { predicted_peak_date = peakDate; has_prediction = true; }
    if (Number.isFinite(baselineVal) && baselineVal > 0 && maxVal > baselineVal * 1.1) {
      is_predicted_peak_rising = true;
      has_prediction = true;
    }
  }
  const hasAny = changes.weekly_change !== null || changes.monthly_change !== null || changes.yearly_change !== null || has_prediction;
  if (!hasAny) return null;
  return { ...changes, predicted_90d_growth, predicted_peak_date, is_predicted_peak_rising, has_prediction };
}

/**
 * Uncapped extraction of historical `7d/30d/1y` curves + 90-day predicted peaks in chunks of 12
 * from `trends.pinterest.com/metrics/?predicted_days=90` with write-through into `trends_cache('predicted_peaks_90d')`.
 */
export async function enrichPredictedPeaksBatch(router, keywords = [], country = 'US', {
  sql = null, workspaceId = null, clusterId = null
} = {}) {
  const list = Array.isArray(keywords) ? keywords.filter((k) => k?.keyword) : [];
  if (list.length === 0) return { updatedCount: 0 };

  const byKey = new Map(list.map((k) => [k.keyword, k]));
  const targetTerms = Array.from(byKey.keys());
  const chunks = [];
  for (let i = 0; i < targetTerms.length; i += 12) chunks.push(targetTerms.slice(i, i + 12));

  const sem = new Semaphore(4);
  const writeThroughEntries = [];
  const nowIso = new Date().toISOString();

  await Promise.all(chunks.map((chunk) => sem.run(async () => {
    const metricsUrl = `https://trends.pinterest.com/metrics/?terms=${encodeURIComponent(chunk.join(','))}&country=${encodeURIComponent(country)}&predicted_days=90`;
    const metricsRes = await router.requestJson(metricsUrl, {
      endpointKey: 'trends_api',
      referer: 'https://trends.pinterest.com/',
      extraHeaders: { 'x-new-site': 'true' }
    }).catch(() => ({ ok: false }));
    if (!metricsRes?.ok || !metricsRes.data || typeof metricsRes.data !== 'object') return;
    const metricsPayload = metricsRes.data.metrics || metricsRes.data.data || metricsRes.data;

    for (const term of chunk) {
      const row = byKey.get(term);
      const extracted = extractMetricsCurveEntry(metricsPayload?.[term]);
      if (!row || !extracted) continue;
      if (row.weekly_change === null || row.weekly_change === undefined) {
        if (extracted.weekly_change !== null) row.weekly_change = extracted.weekly_change;
      }
      if (row.monthly_change === null || row.monthly_change === undefined) {
        if (extracted.monthly_change !== null) row.monthly_change = extracted.monthly_change;
      }
      if (row.yearly_change === null || row.yearly_change === undefined) {
        if (extracted.yearly_change !== null) row.yearly_change = extracted.yearly_change;
      }
      if (extracted.predicted_90d_growth !== null) {
        row.predicted_90d_growth = extracted.predicted_90d_growth;
        row.has_prediction = true;
      }
      if (extracted.predicted_peak_date) {
        row.predicted_peak_date = extracted.predicted_peak_date;
        row.has_prediction = true;
      }
      if (extracted.is_predicted_peak_rising) {
        row.is_predicted_peak_rising = true;
        row.has_prediction = true;
      }
      row.last_enriched_at = nowIso;
      writeThroughEntries.push({ keyword: term, ...extracted });
    }
  })));

  if (typeof sql === 'function' && writeThroughEntries.length > 0) {
    await persistTermKnowledgeWriteThrough(sql, writeThroughEntries, { country, workspaceId, clusterId });
  }
  return { updatedCount: writeThroughEntries.length };
}

/**
 * Enriches cluster keywords via Zero-Cookie `InterestResource/get` (`Semaphore(4)`),
 * collects ALL `seo_related_interests` (UNCAPPED), and persists definitive outcomes to
 * `pinterest_interest_taxonomy` + global knowledge SSOT write-through.
 */
export async function enrichKeywordsInterestVolumes(
  router,
  rowsToEnrich = [],
  { discoveredRelatedOut = null, seedKeyword = '', country = 'US', sql = null, workspaceId = null, clusterId = null } = {}
) {
  if (!Array.isArray(rowsToEnrich) || rowsToEnrich.length === 0) {
    return { enrichedCount: 0, failedCount: 0, rateLimited: false };
  }

  const sem = new Semaphore(4);
  let enrichedCount = 0;
  let failedCount = 0;
  let rateLimited = false;
  const writeThroughEntries = [];

  await Promise.all(
    rowsToEnrich.map((row) => sem.run(async () => {
      const { slug, interestId: knownId, sourceUrl } = resolveInterestLookupTarget(row);
      if (!slug && !knownId) {
        row.volume_enriched = true;
        row.volume_rechecked_v2 = true;
        row.volume_error = false;
        row.volume_error_reason = null;
        row.has_taxonomy = false;
        enrichedCount++;
        return;
      }

      const fetchByOptions = async (opts, srcUrl) => {
        const dataParam = encodeURIComponent(JSON.stringify({ options: { ...opts, field_set_key: 'ideas_hub' }, context: {} }));
        const url = `https://www.pinterest.com/resource/InterestResource/get/?source_url=${encodeURIComponent(srcUrl)}&data=${dataParam}`;
        return await router.requestJson(url, {
          endpointKey: 'interest_resource',
          sourceUrl: srcUrl,
          handler: 'www/ideas/[interest_url_name]/[interest_id].js'
        }).catch((err) => ({ ok: false, status: 0, error: err?.message || 'network_error' }));
      };

      let res = null;
      let attempts = 0;
      if (knownId) {
        attempts++;
        res = await fetchByOptions({ interest: slug || knownId, interest_id: knownId }, sourceUrl || `/ideas/${encodeURIComponent(slug || knownId)}/${encodeURIComponent(knownId)}/`);
        const firstStatus = Number(res?.status || 0);
        const firstErr = String(res?.error || '').toLowerCase();
        const firstHardBlocked = firstStatus === 429 || firstStatus === 403 || firstErr.includes('circuit') || firstErr.includes('timeout');
        const firstData = res?.data?.resource_response?.data || res?.data?.data || null;
        const firstCount = Number(firstData?.internal_search_count ?? firstData?.search_count ?? 0);
        if (!firstHardBlocked && slug && (!res || !res.ok || !firstData || !(Number.isFinite(firstCount) && firstCount > 0))) {
          attempts++;
          const slugOnlyRes = await fetchByOptions({ interest: slug }, `/ideas/${encodeURIComponent(slug)}/`);
          const slugOnlyData = slugOnlyRes?.data?.resource_response?.data || slugOnlyRes?.data?.data || null;
          const slugOnlyCount = Number(slugOnlyData?.internal_search_count ?? slugOnlyData?.search_count ?? 0);
          if (slugOnlyRes?.ok && slugOnlyData && (slugOnlyCount > 0 || !firstData)) res = slugOnlyRes;
        }
      } else {
        attempts++;
        res = await fetchByOptions({ interest: slug }, `/ideas/${encodeURIComponent(slug)}/`);
      }

      const status = Number(res?.status || 0);
      if (attempts < 2 && !res?.ok && (status === 0 || status >= 500) && !String(res?.error || '').toLowerCase().includes('circuit')) {
        await new Promise((r) => setTimeout(r, 250));
        res = knownId
          ? await fetchByOptions({ interest: slug || knownId, interest_id: knownId }, sourceUrl || `/ideas/${encodeURIComponent(slug || knownId)}/`)
          : await fetchByOptions({ interest: slug }, `/ideas/${encodeURIComponent(slug)}/`);
      }

      const finalStatus = Number(res?.status || 0);
      const errMsg = String(res?.error || '').trim();
      const isTransientFailure = Boolean(
        !res?.ok && (
          finalStatus === 429 || finalStatus === 0 || finalStatus >= 500 || finalStatus === 403 ||
          errMsg.toLowerCase().includes('circuit') || errMsg.toLowerCase().includes('timeout') ||
          errMsg.toLowerCase().includes('abort') || errMsg.toLowerCase().includes('network')
        )
      );
      if (isTransientFailure) {
        if (finalStatus === 429 || errMsg.toLowerCase().includes('circuit')) rateLimited = true;
        row.volume_enriched = false;
        row.volume_error = true;
        row.volume_error_reason = finalStatus === 429
          ? 'HTTP_429_RATE_LIMIT'
          : (errMsg || (finalStatus ? `HTTP_${finalStatus}` : 'NETWORK_ERROR')).slice(0, 64);
        failedCount++;
        return;
      }

      const data = res?.data?.resource_response?.data || res?.data?.data || null;
      const nowIso = new Date().toISOString();
      row.volume_enriched = true;
      row.volume_rechecked_v2 = true;
      row.volume_error = false;
      row.volume_error_reason = null;
      row.last_enriched_at = nowIso;
      enrichedCount++;

      const rawInterestId = String(data?.id || '').trim();
      const hasValidResponseId = /^\d+$/.test(rawInterestId) && !/^0+$/.test(rawInterestId);
      const hasKnownId = /^\d+$/.test(String(knownId || '').trim()) && !/^0+$/.test(String(knownId || '').trim());

      if (!res?.ok || !data || typeof data !== 'object' || Array.isArray(data) || (!hasValidResponseId && !hasKnownId)) {
        if (!hasKnownId) row.has_taxonomy = false;
        if (typeof sql === 'function' && slug) {
          await setInterestTaxonomyCacheEntry(sql, slug, { mapped: false, slug }, { country });
          writeThroughEntries.push({ keyword: row.keyword, slug, mapped: false });
        }
        return;
      }

      const interestId = hasValidResponseId ? rawInterestId : String(knownId).trim();
      let searchCount = Number(data.internal_search_count ?? data.search_count ?? 0);
      let urlName = String(data.url_name || slug).trim();
      const rawBreadcrumbs = Array.isArray(data.seo_breadcrumbs)
        ? data.seo_breadcrumbs.map((b) => String(b?.name || b || '').trim()).filter(Boolean)
        : [];
      if (rawBreadcrumbs.length > 0) row.seo_breadcrumbs = rawBreadcrumbs;

      if (interestId && interestId !== '0') {
        row.interest_id = interestId;
        row.has_taxonomy = true;
        row.idea_url = `https://www.pinterest.com/ideas/${encodeURIComponent(urlName)}/${encodeURIComponent(interestId)}/`;
      }

      if ((!Number.isFinite(searchCount) || searchCount <= 0) && row.has_taxonomy) {
        try {
          const fallbackIdea = await resolveIdeaPageIntelligence(row.keyword, { router, country });
          const fbVol = Number(fallbackIdea?.internal_search_count ?? 0);
          if (fallbackIdea?.found && Number.isFinite(fbVol) && fbVol > 0) {
            searchCount = fbVol;
            if (fallbackIdea.url_name) urlName = String(fallbackIdea.url_name).trim();
            if (Array.isArray(fallbackIdea.seo_breadcrumbs) && fallbackIdea.seo_breadcrumbs.length > 0) row.seo_breadcrumbs = fallbackIdea.seo_breadcrumbs;
            if (fallbackIdea.id && /^\d+$/.test(String(fallbackIdea.id)) && String(fallbackIdea.id) !== '0') {
              row.interest_id = String(fallbackIdea.id);
              row.idea_url = `https://www.pinterest.com/ideas/${encodeURIComponent(urlName)}/${encodeURIComponent(row.interest_id)}/`;
            }
          }
        } catch (_) {}
      }

      if (Number.isFinite(searchCount) && searchCount > 0) {
        row.volume = Math.round(searchCount);
        row.formatted_volume = row.volume.toLocaleString('en-US');
      } else if (row.volume !== null && Number(row.volume) <= 0) {
        row.volume = null;
        row.formatted_volume = null;
      }

      if (typeof sql === 'function' && slug) {
        const cachePayload = {
          mapped: true, slug, interest_id: row.interest_id, name: String(data.name || data.key || row.keyword).trim(),
          url_name: urlName, canonical_url: row.idea_url, search_volume: row.volume, has_explicit_volume: row.volume !== null,
          seo_breadcrumbs: row.seo_breadcrumbs || [], seo_breadcrumb_links: Array.isArray(data.seo_breadcrumbs) ? data.seo_breadcrumbs : []
        };
        await setInterestTaxonomyCacheEntry(sql, slug, cachePayload, { country });
        writeThroughEntries.push({ ...cachePayload, keyword: row.keyword });
      }

      if (Array.isArray(discoveredRelatedOut)) {
        const relList = Array.isArray(data.seo_related_interests) ? data.seo_related_interests : [];
        for (const rel of relList) {
          const relName = normalizeClusterTerm(rel?.name || rel?.key || rel?.url_name?.replace(/-/g, ' '));
          if (!relName || (seedKeyword && !hasSeedSemanticOverlap(seedKeyword, relName))) continue;
          const relId = String(rel?.id || rel?.origin_interest_id || '').trim() || null;
          const rawRelUrl = String(rel?.url || '').trim();
          const relUrlName = String(rel?.url_name || slugifyInterestTerm(rel?.key || rel?.name || relName) || '').trim();
          const resolvedIdeaUrl = rawRelUrl
            ? (rawRelUrl.startsWith('http') ? rawRelUrl : `https://www.pinterest.com${rawRelUrl.startsWith('/') ? rawRelUrl : `/${rawRelUrl}`}`)
            : (relId && relUrlName ? `https://www.pinterest.com/ideas/${encodeURIComponent(relUrlName)}/${encodeURIComponent(relId)}/` : null);
          discoveredRelatedOut.push({
            keyword: relName, source: 'related_interest', is_related_interest: true,
            interest_id: relId, idea_url: resolvedIdeaUrl, has_taxonomy: Boolean(relId)
          });
        }
      }
    }))
  );

  if (typeof sql === 'function' && writeThroughEntries.length > 0) {
    await persistTermKnowledgeWriteThrough(sql, writeThroughEntries, { country, workspaceId, clusterId });
  }
  return { enrichedCount, failedCount, rateLimited };
}

/**
 * Persists all cluster discovery expansions (`trends_*`, `typeahead`, `seo_related_interest`, `ideas_pivot`)
 * into `public.keyword_expansions` via `expansion-engine.mjs`.
 */
export async function persistClusterExpansions(sql, {
  workspaceId = 1, folderId = null, clusterId = null, seedKeyword = '', country = 'US', l1Interest = 'all',
  trendsTabResults = [], typeaheadResults = [], ideaPageRes = null, discoveredRelatedFromTop = [],
  searchGuides = [], capsuleMode = 'smart_compound'
} = {}) {
  if (!sql || typeof sql !== 'function' || !seedKeyword) return;
  const tasks = [];
  for (const tabRes of (Array.isArray(trendsTabResults) ? trendsTabResults : [])) {
    const tabName = tabRes?.trend_type || 'growing';
    const list = Array.isArray(tabRes?.trends) ? tabRes.trends : [];
    if (list.length > 0) {
      tasks.push(persistTrendsExpansions(sql, {
        workspaceId, folderId, clusterId, seedTerm: seedKeyword, items: list,
        sourceType: `trends_${tabName}`, country, l1Interest: l1Interest !== 'all' ? l1Interest : null
      }).catch(handleExpansionPersistError(`trends_${tabName}`)));
    }
  }
  const allTypeahead = [];
  for (const taRes of (Array.isArray(typeaheadResults) ? typeaheadResults : [])) {
    for (const s of (taRes?.suggestions || [])) { if (s) allTypeahead.push(s); }
  }
  if (allTypeahead.length > 0) {
    tasks.push(persistTypeaheadExpansions(sql, {
      workspaceId, folderId, clusterId, seedTerm: seedKeyword,
      suggestions: Array.from(new Set(allTypeahead)), sourceType: 'typeahead', country
    }).catch(handleExpansionPersistError('typeahead')));
  }
  const allRelated = [
    ...(Array.isArray(ideaPageRes?.related_interests) ? ideaPageRes.related_interests : []),
    ...(Array.isArray(discoveredRelatedFromTop) ? discoveredRelatedFromTop.map((r) => ({ name: r.keyword, id: r.interest_id, url: r.idea_url })) : [])
  ];
  const allPivots = Array.isArray(ideaPageRes?.ideas_pivots) ? ideaPageRes.ideas_pivots : [];
  if (allRelated.length > 0 || allPivots.length > 0) {
    tasks.push(persistInterestExpansions(sql, {
      workspaceId, folderId, clusterId, seedTerm: seedKeyword, relatedInterests: allRelated, ideasPivots: allPivots, country
    }).catch(handleExpansionPersistError('interest')));
  }
  if (Array.isArray(searchGuides) && searchGuides.length > 0) {
    tasks.push(persistSearchRankedGuides(sql, {
      workspaceId, folderId, clusterId, seedTerm: seedKeyword, guides: searchGuides,
      mode: capsuleMode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound', sourceType: 'serp_capsule', country
    }).catch(handleExpansionPersistError('serp_capsule')));
  }
  await Promise.all(tasks);
}
