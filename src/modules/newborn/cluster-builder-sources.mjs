/**
 * src/modules/newborn/cluster-builder-sources.mjs
 *
 * Internal source fetch & 4-source raw entry assembly helpers for `cluster-builder.mjs`.
 */

import { normalizePinterestInterestId } from '../../domain/interest-slug.mjs';
import { buildPoolCookieSource } from '../workspaces/auth-session-sql.mjs';
import { runWorkspaceAuthSession } from '../workspaces/auth-session-guard.mjs';
import {
  extractRankedGuidesFromSearchResponse,
  formatCapsuleTerm
} from '../keywords/expansion-engine.mjs';
import { normalizeClusterTerm } from './cluster-builder-scoring.mjs';

async function fetchLiveSearchBubblesForSeed(router, seedKeyword) {
  if (!router || typeof router.requestJson !== 'function' || !seedKeyword) return [];
  const dataParam = encodeURIComponent(JSON.stringify({
    options: { query: seedKeyword, scope: 'pins', page_size: 25 },
    context: {}
  }));
  const srcPath = `/search/pins/?q=${encodeURIComponent(seedKeyword)}`;
  const url = `https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=${encodeURIComponent(srcPath)}&data=${dataParam}`;
  try {
    const res = await router.requestJson(url, {
      endpointKey: 'search_pins',
      sourceUrl: srcPath,
      handler: 'www/search/pins.js'
    });
    if (!res?.ok || !res.data) return [];
    const rr = res.data?.resource_response || res.data;
    return extractRankedGuidesFromSearchResponse(rr);
  } catch (_) {
    return [];
  }
}

export async function fetchLiveSearchBubblesWithLease(sql, router, wid, seedKeyword) {
  if (!router?.canUseAuthSession || typeof sql !== 'function') {
    return fetchLiveSearchBubblesForSeed(router, seedKeyword);
  }
  if (router?.poolSession && router.poolSession.size > 0) {
    try {
      return await fetchLiveSearchBubblesForSeed(router, seedKeyword);
    } finally {
      await router.flushTelemetry?.();
    }
  }
  let bubblesOut = [];
  const routerOwnsAuthHooks = Boolean(router?._authHooks && typeof router._authHooks.onAuthCooldown === 'function');
  const resolvedSrc = router?.cookieSource || (router?.cookieId ? buildPoolCookieSource(wid, router.cookieId) : '');
  const sessionRes = await runWorkspaceAuthSession(sql, wid, async () => {
    try {
      bubblesOut = await fetchLiveSearchBubblesForSeed(router, seedKeyword);
      return { bursted: true };
    } finally {
      if (!routerOwnsAuthHooks) await router?.flushTelemetry?.();
    }
  }, {
    cookieId: router?.cookieId ?? null,
    cookieSource: resolvedSrc,
    authHooks: routerOwnsAuthHooks ? router._authHooks : null,
    authState: router?._authState || null
  });
  if (sessionRes?.blocked) {
    return fetchLiveSearchBubblesForSeed({
      ...router,
      canUseAuthSession: false,
      requestJson: (u, o = {}) => router.requestJson(u, { ...o, zone: 'ZERO_COOKIE' })
    }, seedKeyword);
  }
  return bubblesOut;
}

export function assembleClusterSourceEntries({
  seedKeyword,
  l1Interest,
  defaultCapsuleMode,
  trendsTabResults,
  typeaheadResults,
  ideaPageRes,
  liveSearchGuides,
  storedBubbleExpansions
}) {
  const seedId = ideaPageRes?.found ? normalizePinterestInterestId(ideaPageRes.id) : null;
  const seedHasRealVolume = Boolean(seedId && Number(ideaPageRes?.internal_search_count || 0) > 0);
  const rawEntries = [{
    keyword: seedKeyword,
    source: 'seed',
    growth_source: 'prefix_match',
    volume: seedId ? ideaPageRes.internal_search_count : null,
    interest_id: seedId,
    idea_url: seedId ? ideaPageRes.idea_url : null,
    seo_breadcrumbs: Array.isArray(ideaPageRes?.seo_breadcrumbs) ? ideaPageRes.seo_breadcrumbs : [],
    has_taxonomy: Boolean(seedId),
    weekly_change: ideaPageRes?.weekly_change ?? null,
    monthly_change: ideaPageRes?.monthly_change ?? null,
    yearly_change: ideaPageRes?.yearly_change ?? null,
    volume_enriched: seedHasRealVolume,
    volume_rechecked_v2: Boolean(seedId)
  }];

  const trendsCountsByTab = {};
  for (const tabRes of trendsTabResults) {
    const tabName = tabRes?.trend_type || 'growing';
    const tabFromCache = tabRes?.from_cache === true;
    const list = Array.isArray(tabRes?.trends) ? tabRes.trends : [];
    trendsCountsByTab[tabName] = list.length;
    for (const tr of list) {
      rawEntries.push({
        keyword: tr.term,
        source: 'trends',
        growth_source: 'top_trends_filtered',
        trend_type: tabName,
        from_cache: tabFromCache || tr.from_cache === true,
        l1_interest: tr.l1_interest || (l1Interest !== 'all' ? l1Interest : null),
        weekly_change: tr.weekly_change,
        monthly_change: tr.monthly_change,
        yearly_change: tr.yearly_change,
        trends_search_count: Number.isFinite(Number(tr.search_count)) && Number(tr.search_count) > 0 ? Math.round(Number(tr.search_count)) : null,
        has_prediction: Boolean(tr.has_prediction),
        predicted_peak_date: tr.predicted_peak_date || null,
        predicted_90d_growth: tr.predicted_90d_growth ?? null,
        is_predicted_peak_rising: Boolean(tr.is_predicted_peak_rising)
      });
    }
  }

  const discoveredAccountsMap = new Map();
  let typeaheadSuggestionCount = 0;
  for (let qIdx = 0; qIdx < typeaheadResults.length; qIdx++) {
    const taRes = typeaheadResults[qIdx];
    const suggestions = taRes?.suggestions || [];
    for (let sIdx = 0; sIdx < suggestions.length; sIdx++) {
      typeaheadSuggestionCount++;
      rawEntries.push({ keyword: suggestions[sIdx], source: 'typeahead', _ta_rank: qIdx === 0 ? (sIdx + 1) : (10 + sIdx + 1) });
    }
    for (const acc of (taRes?.accounts || [])) {
      if (acc?.username && !discoveredAccountsMap.has(acc.username)) discoveredAccountsMap.set(acc.username, acc);
    }
  }

  if (ideaPageRes?.found) {
    for (const rel of (ideaPageRes.related_interests || [])) {
      const relId = normalizePinterestInterestId(rel.id);
      rawEntries.push({
        keyword: rel.name || rel.key,
        source: 'related_interest',
        is_related_interest: true,
        interest_id: relId,
        idea_url: relId ? (rel.url || null) : null,
        has_taxonomy: Boolean(relId)
      });
    }
    for (const piv of (ideaPageRes.ideas_pivots || [])) {
      const pivId = normalizePinterestInterestId(piv.id);
      rawEntries.push({
        keyword: piv.full_name || piv.label,
        source: 'idea_pivot',
        is_related_interest: true,
        interest_id: pivId,
        idea_url: pivId ? (piv.url || null) : null,
        has_taxonomy: Boolean(pivId)
      });
    }
  }

  let searchBubbleLiveCount = 0;
  for (const guide of (Array.isArray(liveSearchGuides) ? liveSearchGuides : [])) {
    const formatted = formatCapsuleTerm(seedKeyword, guide, defaultCapsuleMode);
    if (!formatted || formatted === seedKeyword) continue;
    searchBubbleLiveCount++;
    rawEntries.push({
      keyword: formatted,
      source: 'search_bubble',
      is_search_bubble: true
    });
  }

  let searchBubbleDbCount = 0;
  const effCapsuleMode = defaultCapsuleMode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
  for (const exp of (Array.isArray(storedBubbleExpansions) ? storedBubbleExpansions : [])) {
    const expMeta = (exp?.metadata && typeof exp.metadata === 'object' && !Array.isArray(exp.metadata)) ? exp.metadata : {};
    const rawFromMeta = typeof expMeta.raw_guide === 'string' && expMeta.raw_guide.trim() ? expMeta.raw_guide : null;
    const rawTermCandidate = rawFromMeta
      ? formatCapsuleTerm(seedKeyword, rawFromMeta, effCapsuleMode)
      : (effCapsuleMode === 'raw_capsule' && typeof exp?.display_label === 'string' && exp.display_label.trim()
        ? formatCapsuleTerm(seedKeyword, exp.display_label, 'raw_capsule')
        : (exp?.expanded_term || exp?.term || exp?.keyword));
    const expTerm = normalizeClusterTerm(rawTermCandidate);
    if (!expTerm || expTerm === seedKeyword) continue;
    const expId = normalizePinterestInterestId(exp?.interest_id);
    searchBubbleDbCount++;
    rawEntries.push({
      keyword: expTerm,
      expanded_term: expTerm,
      source: 'search_bubble',
      sources: ['search_bubble', exp?.source_type || 'serp_capsule'],
      from_cache: true,
      is_search_bubble: true,
      volume: exp?.search_volume ?? null,
      interest_id: expId,
      idea_url: expId ? (exp?.idea_url || null) : null,
      has_taxonomy: Boolean(expId),
      weekly_change: exp?.weekly_change ?? null,
      monthly_change: exp?.monthly_change ?? null,
      yearly_change: exp?.yearly_change ?? null,
      predicted_90d_growth: exp?.predicted_90d_growth ?? null,
      predicted_peak_date: exp?.predicted_peak_date || null
    });
  }

  return {
    rawEntries,
    trendsCountsByTab,
    discoveredAccountsMap,
    typeaheadSuggestionCount,
    searchBubbleLiveCount,
    searchBubbleDbCount
  };
}
