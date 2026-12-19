/**
 * src/modules/newborn/cluster-builder-sources.mjs
 *
 * Internal source fetch & 4-source raw entry assembly helpers for `cluster-builder.mjs`.
 */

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
  let bubblesOut = [];
  const routerOwnsAuthHooks = Boolean(router?._authHooks && typeof router._authHooks.onAuthCooldown === 'function');
  const sessionRes = await runWorkspaceAuthSession(sql, wid, async () => {
    try {
      bubblesOut = await fetchLiveSearchBubblesForSeed(router, seedKeyword);
      return { bursted: true };
    } finally {
      if (!routerOwnsAuthHooks) await router?.flushTelemetry?.();
    }
  }, {
    cookieSource: router?.cookieSource || `workspace:${wid}:pinterest_cookie_enc`,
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
  const seedHasRealVolume = Boolean(ideaPageRes?.found && Number(ideaPageRes?.internal_search_count || 0) > 0);
  const rawEntries = [{
    keyword: seedKeyword,
    source: 'seed',
    growth_source: 'prefix_match',
    volume: ideaPageRes?.found ? ideaPageRes.internal_search_count : null,
    interest_id: ideaPageRes?.found ? ideaPageRes.id : null,
    idea_url: ideaPageRes?.found ? ideaPageRes.idea_url : null,
    seo_breadcrumbs: Array.isArray(ideaPageRes?.seo_breadcrumbs) ? ideaPageRes.seo_breadcrumbs : [],
    has_taxonomy: Boolean(ideaPageRes?.found),
    weekly_change: ideaPageRes?.weekly_change ?? null,
    monthly_change: ideaPageRes?.monthly_change ?? null,
    yearly_change: ideaPageRes?.yearly_change ?? null,
    volume_enriched: seedHasRealVolume,
    volume_rechecked_v2: Boolean(ideaPageRes?.found)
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
      rawEntries.push({
        keyword: rel.name || rel.key,
        source: 'related_interest',
        is_related_interest: true,
        interest_id: rel.id || null,
        idea_url: rel.url || null,
        has_taxonomy: Boolean(rel.id)
      });
    }
    for (const piv of (ideaPageRes.ideas_pivots || [])) {
      rawEntries.push({
        keyword: piv.full_name || piv.label,
        source: 'idea_pivot',
        is_related_interest: true,
        interest_id: piv.id || null,
        idea_url: piv.url || null,
        has_taxonomy: Boolean(piv.id)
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
  for (const exp of (Array.isArray(storedBubbleExpansions) ? storedBubbleExpansions : [])) {
    const expTerm = normalizeClusterTerm(exp?.expanded_term || exp?.term || exp?.keyword);
    if (!expTerm || expTerm === seedKeyword) continue;
    searchBubbleDbCount++;
    rawEntries.push({
      keyword: expTerm,
      expanded_term: expTerm,
      source: 'search_bubble',
      sources: ['search_bubble', exp?.source_type || 'serp_capsule'],
      from_cache: true,
      is_search_bubble: true,
      volume: exp?.search_volume ?? null,
      interest_id: exp?.interest_id || null,
      idea_url: exp?.idea_url || null,
      has_taxonomy: Boolean(exp?.has_taxonomy || exp?.interest_id),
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
