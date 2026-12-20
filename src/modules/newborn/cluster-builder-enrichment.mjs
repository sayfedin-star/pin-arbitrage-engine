/**
 * src/modules/newborn/cluster-builder-enrichment.mjs
 *
 * Uncapped Zero-Cookie Trends `/metrics/?predicted_days=90` Curve & 90d Peak Extraction,
 * Interest Volume Enrichment with Global Knowledge SSOT Write-Through, and
 * `keyword_expansions` persistence helpers (`<= 418 NL`).
 */

import { Semaphore } from '../../utils.mjs';
import { fetchTrendsMetricsBatch } from '../../core/pinterest/trends-metrics.mjs';
import { normalizePinterestInterestId, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { setInterestTaxonomyCacheEntry } from '../keywords/trends-cache.mjs';
import { persistTermKnowledgeWriteThrough } from '../keywords/taxonomy-knowledge-ssot.mjs';
import {
  persistTrendsExpansions,
  persistTypeaheadExpansions,
  persistInterestExpansions,
  persistSearchRankedGuides,
  handleExpansionPersistError
} from '../keywords/expansion-engine.mjs';
import {
  normalizeClusterTerm,
  hasSeedSemanticOverlap,
  resolveInterestLookupTarget
} from './cluster-builder-scoring.mjs';

/**
 * Uncapped extraction of historical `7d/30d/1y` curves + 90-day predicted peaks via L2
 * `trends-metrics.mjs` (`fetchTrendsMetricsBatch`), writing positive forecasts and
 * `{ metrics_checked: true, has_prediction: false }` negative sentinels to `trends_cache`.
 * Never stamps `last_enriched_at` on volume-pending rows solely from `/metrics/`.
 */
export async function enrichPredictedPeaksBatch(router, keywords = [], country = 'US', {
  endDate = null, sql = null, workspaceId = null, clusterId = null
} = {}) {
  const list = Array.isArray(keywords) ? keywords.filter((k) => k?.keyword) : [];
  if (list.length === 0) return { updatedCount: 0, rateLimited: false };

  const byKey = new Map();
  for (const k of list) {
    const key = normalizeClusterTerm(k.keyword);
    if (key && !byKey.has(key)) byKey.set(key, k);
  }
  const targetTerms = Array.from(byKey.keys());
  if (targetTerms.length === 0) return { updatedCount: 0, rateLimited: false };

  let batch;
  try {
    batch = await fetchTrendsMetricsBatch(targetTerms, {
      country, endDate, router, chunkSize: 12, concurrency: 4
    });
  } catch (err) {
    const msg = redactSecrets(err?.message || 'trends_metrics_failed');
    const rateLimited = Boolean(Number(err?.status || 0) === 429 || err?.code === 'HTTP_429_RATE_LIMIT' || err?.code === 'CIRCUIT_BREAKER_OPEN');
    console.warn(`[cluster-builder] /metrics/ batch failed (${country}):`, msg);
    return { updatedCount: 0, rateLimited, error: msg };
  }

  const writeThroughEntries = [];
  const nowIso = new Date().toISOString();
  for (const term of targetTerms) {
    const row = byKey.get(term);
    const extracted = batch.results.get(term);
    if (!row || !extracted) continue;
    row.metrics_checked = true;
    if ((row.weekly_change === null || row.weekly_change === undefined) && extracted.weekly_change !== null) {
      row.weekly_change = extracted.weekly_change;
    }
    if ((row.monthly_change === null || row.monthly_change === undefined) && extracted.monthly_change !== null) {
      row.monthly_change = extracted.monthly_change;
    }
    if ((row.yearly_change === null || row.yearly_change === undefined) && extracted.yearly_change !== null) {
      row.yearly_change = extracted.yearly_change;
    }
    if (extracted.has_prediction) {
      if (extracted.predicted_90d_growth !== null) row.predicted_90d_growth = extracted.predicted_90d_growth;
      if (extracted.predicted_peak_date) row.predicted_peak_date = extracted.predicted_peak_date;
      row.is_predicted_peak_rising = Boolean(extracted.is_predicted_peak_rising);
      row.has_prediction = true;
    } else {
      row.predicted_90d_growth = null;
      row.predicted_peak_date = null;
      row.is_predicted_peak_rising = false;
      row.has_prediction = false;
    }
    if (row.volume_enriched === true) row.last_enriched_at = nowIso;
    writeThroughEntries.push({ keyword: row.keyword, ...extracted });
  }

  if (typeof sql === 'function' && writeThroughEntries.length > 0) {
    await persistTermKnowledgeWriteThrough(sql, writeThroughEntries, { country, workspaceId, clusterId });
  }
  return { updatedCount: writeThroughEntries.length, rateLimited: false };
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

      const interestId = normalizePinterestInterestId(data?.id);
      if (!res?.ok || !data || typeof data !== 'object' || Array.isArray(data) || !interestId) {
        row.interest_id = null;
        row.idea_url = null;
        row.has_taxonomy = false;
        row.volume = null;
        row.formatted_volume = null;
        if (typeof sql === 'function' && slug) {
          await setInterestTaxonomyCacheEntry(sql, slug, { mapped: false, slug }, { country });
          writeThroughEntries.push({ keyword: row.keyword, slug, mapped: false });
        }
        return;
      }

      const rawSearchCount = data.internal_search_count !== undefined ? data.internal_search_count : data.search_count;
      const hasExplicitCount = rawSearchCount !== undefined && rawSearchCount !== null && rawSearchCount !== '' && Number.isFinite(Number(rawSearchCount)) && Number(rawSearchCount) >= 0;
      const parsedCount = hasExplicitCount ? Math.round(Number(rawSearchCount)) : null;
      const urlName = String(data.url_name || slug).trim();
      const rawBreadcrumbs = Array.isArray(data.seo_breadcrumbs)
        ? data.seo_breadcrumbs.map((b) => String(b?.name || b || '').trim()).filter(Boolean)
        : [];
      if (rawBreadcrumbs.length > 0) row.seo_breadcrumbs = rawBreadcrumbs;

      row.interest_id = interestId;
      row.has_taxonomy = true;
      row.idea_url = `https://www.pinterest.com/ideas/${encodeURIComponent(urlName)}/${encodeURIComponent(interestId)}/`;

      if (parsedCount !== null && parsedCount > 0) {
        row.volume = parsedCount;
        row.formatted_volume = parsedCount.toLocaleString('en-US');
      } else {
        row.volume = parsedCount === 0 ? 0 : null;
        row.formatted_volume = null;
      }

      if (typeof sql === 'function' && slug) {
        const cachePayload = {
          mapped: true, slug, interest_id: interestId, name: String(data.name || data.key || row.keyword).trim(),
          url_name: urlName, canonical_url: row.idea_url, search_volume: parsedCount, has_explicit_volume: hasExplicitCount,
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
          const relId = normalizePinterestInterestId(rel?.id ?? rel?.origin_interest_id);
          const rawRelUrl = String(rel?.url || '').trim();
          const relUrlName = String(rel?.url_name || slugifyInterestTerm(rel?.key || rel?.name || relName) || '').trim();
          const resolvedIdeaUrl = relId
            ? (rawRelUrl
              ? (rawRelUrl.startsWith('http') ? rawRelUrl : `https://www.pinterest.com${rawRelUrl.startsWith('/') ? rawRelUrl : `/${rawRelUrl}`}`)
              : (relUrlName ? `https://www.pinterest.com/ideas/${encodeURIComponent(relUrlName)}/${encodeURIComponent(relId)}/` : null))
            : null;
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
