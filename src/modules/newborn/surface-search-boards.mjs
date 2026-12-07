/**
 * src/modules/newborn/surface-search-boards.mjs
 *
 * Pin SERP + Guided Capsules (`rankedGuides` via `expansion-engine.mjs`) and `/ideas/` Taxonomy Hub
 * Surface Harvesters, plus re-exports for Fresh Boards / Board Feed / Board More Ideas (`< 500 LOC`).
 */

import { safeString } from '../../core/pinterest/pins.mjs';
import { isValidPinId } from '../../http/security-and-response.mjs';
import { extractRankedGuidesFromSearchResponse } from '../keywords/expansion-engine.mjs';
import { extractPwsInitialProps, collectPinsFromSsrTree } from './cookie-router.mjs';
import {
  extractBookmark,
  normalizeSurfaceCandidatePin,
  mergeCandidatePinRecords
} from './surface-normalizers.mjs';
import {
  harvestFreshBoardsSurface,
  harvestBoardFeedSurface,
  harvestBoardMoreIdeasSurface
} from './surface-boards.mjs';

export {
  harvestFreshBoardsSurface,
  harvestBoardFeedSurface,
  harvestBoardMoreIdeasSurface
};

const NATURAL_BASE_SEARCH_PAGE_SIZE = 25;

/**
 * SURFACE 3: Pin SERP + Guided Capsules (`BaseSearchResource/get`, `scope: "pins"`).
 * Extracts `rankedGuides` / `guides` / `search_guides` for persistence into `keyword_expansions`.
 */
export async function harvestPinSerpWithCapsulesSurface(
  router,
  query,
  { maxPages = 20, targetPins = null, onPageProgress = null, signal = null } = {}
) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    return { ok: false, surface: 'pin_serp_capsules', query: '', pins: [], capsules: [], ranked_guides: [], encrypted_skipped_count: 0, pages_fetched: 0 };
  }

  // Strict §4.1 natural browser fingerprint: BaseSearchResource/get always requests page_size: 25.
  const pSize = NATURAL_BASE_SEARCH_PAGE_SIZE;
  const pinTarget = targetPins !== null && targetPins !== undefined && Number(targetPins) > 0
    ? Math.max(10, Math.min(10000, Math.round(Number(targetPins))))
    : null;
  const derivedPages = pinTarget ? Math.ceil(pinTarget / pSize) + 2 : (Number(maxPages) || 2);
  const maxP = Math.max(1, Math.min(200, derivedPages));
  const encodedQ = encodeURIComponent(cleanQuery);
  const sourceUrl = `/search/pins/?q=${encodedQ}`;

  const pinsMap = new Map();
  const capsulesMap = new Map();
  let encryptedSkippedCount = 0;
  let bookmark = null;
  let lastBookmark = null;
  let pagesFetched = 0;
  let consecutiveEmptyPages = 0;

  for (let page = 1; page <= maxP; page++) {
    if (signal?.aborted) break;
    if (pinTarget !== null && pinsMap.size >= pinTarget) break;

    const opts = {
      query: cleanQuery,
      scope: 'pins',
      page_size: pSize,
      ...(bookmark ? { bookmarks: [bookmark] } : {})
    };
    const url = `https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=${encodeURIComponent(sourceUrl)}&data=${encodeURIComponent(JSON.stringify({ options: opts, context: {} }))}`;

    const res = await router.requestJson(url, {
      endpointKey: 'search_pins',
      sourceUrl,
      handler: 'www/search/pins.js',
      signal
    });

    if (!res.ok || !res.data) break;
    pagesFetched++;

    const resourceResponse = res.data?.resource_response || res.data || {};
    const rr = resourceResponse.data || res.data?.data || {};
    const rawItems = Array.isArray(rr) ? rr : (rr.results || rr.items || []);

    const extractedGuides = extractRankedGuidesFromSearchResponse(resourceResponse);
    for (const g of extractedGuides) {
      const key = g.term.toLowerCase();
      if (!capsulesMap.has(key)) {
        capsulesMap.set(key, {
          term: g.term,
          display: g.display_label || g.term,
          display_label: g.display_label || g.term,
          score: g.score ?? 0,
          dominant_color: g.dominant_color || '#10b981',
          image_url: g.image_url || null,
          display_order: g.display_order
        });
      }
    }

    const pageCapsules = Array.from(capsulesMap.values());
    const sizeBefore = pinsMap.size;

    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      if (pinTarget !== null && pinsMap.size >= pinTarget) break;
      const rawId = String(item.id ?? item.pin_id ?? '').trim();
      if (rawId.startsWith('e1_') || (rawId && !isValidPinId(rawId))) {
        encryptedSkippedCount++;
        continue;
      }
      const norm = normalizeSurfaceCandidatePin(item, {
        surface: 'pin_serp_capsules',
        seed_query: cleanQuery,
        guided_capsules: pageCapsules
      });
      if (norm) pinsMap.set(norm.pin_id, mergeCandidatePinRecords(pinsMap.get(norm.pin_id), norm));
    }

    if (pinsMap.size === sizeBefore) {
      consecutiveEmptyPages++;
      if (consecutiveEmptyPages >= 2) break;
    } else {
      consecutiveEmptyPages = 0;
    }

    if (typeof onPageProgress === 'function' && (page === 1 || page % 3 === 0 || (pinTarget !== null && pinsMap.size >= pinTarget))) {
      await onPageProgress({ page, pagesFetched, collected: pinsMap.size, target: pinTarget });
    }

    if (pinTarget !== null && pinsMap.size >= pinTarget) break;
    bookmark = extractBookmark(res.data);
    if (!bookmark || bookmark === lastBookmark) break;
    lastBookmark = bookmark;
  }

  if (pinsMap.size === 0 && !signal?.aborted) {
    const ssrUrl = `https://www.pinterest.com/search/pins/?q=${encodedQ}`;
    const ssrRes = await router.requestJson(ssrUrl, {
      endpointKey: 'ssr_page_zero_cookie',
      isDocumentHtml: true,
      referer: 'https://www.pinterest.com/',
      signal
    });
    if (ssrRes.ok && typeof ssrRes.data === 'string') {
      const props = extractPwsInitialProps(ssrRes.data);
      const ssrPins = collectPinsFromSsrTree(props, pinTarget || pSize);
      for (const sp of ssrPins) {
        const norm = normalizeSurfaceCandidatePin(sp, {
          surface: 'pin_serp_capsules',
          seed_query: cleanQuery,
          guided_capsules: Array.from(capsulesMap.values())
        });
        if (norm) pinsMap.set(norm.pin_id, mergeCandidatePinRecords(pinsMap.get(norm.pin_id), norm));
      }
    }
  }

  const allGuides = Array.from(capsulesMap.values());
  return {
    ok: pinsMap.size > 0 || allGuides.length > 0,
    surface: 'pin_serp_capsules',
    query: cleanQuery,
    pins: Array.from(pinsMap.values()),
    capsules: allGuides,
    ranked_guides: allGuides,
    encrypted_skipped_count: encryptedSkippedCount,
    pages_fetched: pagesFetched
  };
}

/**
 * SURFACE 7: `/ideas/` Taxonomy Feeds.
 */
export async function harvestIdeasHubSurface(
  router,
  termOrInterest,
  { maxPages = 5, pageSize = 50, targetPins = null, preResolvedInterest = null, onPageProgress = null, signal = null } = {}
) {
  const rawInput = typeof termOrInterest === 'string'
    ? termOrInterest
    : (termOrInterest?.name || termOrInterest?.key || termOrInterest?.term || '');
  const cleanTerm = String(rawInput || '').trim().toLowerCase();
  const slug = cleanTerm.replace(/[^a-z0-9\s-]/gi, ' ').trim().replace(/[\s_]+/g, '-');
  if (!slug) {
    return { ok: false, surface: 'ideas_feeds', skipped_non_interest: true, pins: [], pages_fetched: 0 };
  }

  let interestData = null;
  let interestId = '';
  let isOfficialInterest = false;

  if (preResolvedInterest && preResolvedInterest.found && preResolvedInterest.id) {
    interestData = {
      id: preResolvedInterest.id,
      key: preResolvedInterest.key || cleanTerm,
      url_name: preResolvedInterest.url_name || slug,
      internal_search_count: preResolvedInterest.internal_search_count || 0,
      is_interest: true
    };
    interestId = String(preResolvedInterest.id);
    isOfficialInterest = true;
  } else {
    const interestDataParam = encodeURIComponent(JSON.stringify({
      options: { interest: slug, field_set_key: 'ideas_hub' },
      context: {}
    }));
    const interestUrl = `https://www.pinterest.com/resource/InterestResource/get/?source_url=${encodeURIComponent(`/ideas/${slug}/`)}&data=${interestDataParam}`;
    const interestRes = await router.requestJson(interestUrl, {
      endpointKey: 'interest_resource',
      sourceUrl: `/ideas/${slug}/`,
      handler: 'www/ideas/[interest_url_name]/[interest_id].js',
      signal
    });

    interestData = interestRes.data?.resource_response?.data || interestRes.data?.data || null;
    interestId = safeString(interestData?.id || '').trim();
    isOfficialInterest = Boolean(
      interestRes.ok &&
      interestData &&
      typeof interestData === 'object' &&
      !Array.isArray(interestData) &&
      /^\d+$/.test(interestId) &&
      !/^0+$/.test(interestId)
    );
  }

  if (!isOfficialInterest) {
    return { ok: false, surface: 'ideas_feeds', skipped_non_interest: true, term: cleanTerm, pins: [], pages_fetched: 0 };
  }

  const urlName = safeString(interestData.url_name || slug);
  const ideasSourceUrl = `/ideas/${urlName}/${interestId}/`;
  const pSize = Math.max(10, Math.min(50, Number(pageSize) || 50));
  const pinTarget = targetPins !== null && targetPins !== undefined && Number(targetPins) > 0
    ? Math.max(25, Math.min(5000, Math.round(Number(targetPins))))
    : null;
  const maxP = Math.max(1, Math.min(120, pinTarget ? Math.ceil(pinTarget / Math.max(20, pSize)) + 2 : (Number(maxPages) || 2)));

  const pinsMap = new Map();
  let bookmark = null;
  let lastBookmark = null;
  let pagesFetched = 0;
  let usedSsrFallback = false;

  if (router.canUseAuthSession) {
    for (let page = 1; page <= maxP; page++) {
      if (signal?.aborted) break;
      if (pinTarget !== null && pinsMap.size >= pinTarget) break;
      const opts = {
        interest_id: interestId,
        interest: urlName,
        url_name: urlName,
        field_set_key: 'grid_item',
        page_size: pSize,
        ...(bookmark ? { bookmarks: [bookmark] } : {})
      };
      const feedUrl = `https://www.pinterest.com/resource/BestPinsFeedAltResource/get/?source_url=${encodeURIComponent(ideasSourceUrl)}&data=${encodeURIComponent(JSON.stringify({ options: opts, context: {} }))}`;

      const feedRes = await router.requestJson(feedUrl, {
        endpointKey: 'best_pins_ideas',
        sourceUrl: ideasSourceUrl,
        handler: 'www/ideas/[interest_url_name]/[interest_id].js',
        signal
      });

      if (!feedRes.ok || !feedRes.data) break;
      pagesFetched++;

      const rr = feedRes.data?.resource_response?.data || feedRes.data?.data || [];
      const list = Array.isArray(rr) ? rr : (rr.results || rr.items || rr.pins || []);
      for (const raw of list) {
        if (pinTarget !== null && pinsMap.size >= pinTarget) break;
        const norm = normalizeSurfaceCandidatePin(raw, {
          surface: 'ideas_feeds',
          seed_query: interestData.key || cleanTerm
        });
        if (norm) pinsMap.set(norm.pin_id, mergeCandidatePinRecords(pinsMap.get(norm.pin_id), norm));
      }

      if (typeof onPageProgress === 'function' && (page === 1 || page % 3 === 0 || (pinTarget !== null && pinsMap.size >= pinTarget))) {
        await onPageProgress({ page, pagesFetched, collected: pinsMap.size, target: pinTarget });
      }

      if (pinTarget !== null && pinsMap.size >= pinTarget) break;
      bookmark = extractBookmark(feedRes.data);
      if (!bookmark || bookmark === lastBookmark) break;
      lastBookmark = bookmark;
    }
  }

  if (pinsMap.size === 0 && !signal?.aborted) {
    const htmlRes = await router.requestJson(`https://www.pinterest.com${ideasSourceUrl}`, {
      endpointKey: 'ssr_page_zero_cookie',
      isDocumentHtml: true,
      referer: 'https://www.pinterest.com/',
      signal
    });

    if (htmlRes.ok && typeof htmlRes.data === 'string') {
      usedSsrFallback = true;
      pagesFetched++;
      const props = extractPwsInitialProps(htmlRes.data);
      const ssrPins = collectPinsFromSsrTree(props, pinTarget || (pSize * maxP));
      for (const sp of ssrPins) {
        if (pinTarget !== null && pinsMap.size >= pinTarget) break;
        const norm = normalizeSurfaceCandidatePin(sp, {
          surface: 'ideas_feeds',
          seed_query: interestData.key || cleanTerm
        });
        if (norm) pinsMap.set(norm.pin_id, mergeCandidatePinRecords(pinsMap.get(norm.pin_id), norm));
      }
    }
  }

  return {
    ok: pinsMap.size > 0,
    surface: 'ideas_feeds',
    skipped_non_interest: false,
    interest: {
      id: interestId,
      key: safeString(interestData.key || cleanTerm),
      url_name: urlName,
      idea_url: `https://www.pinterest.com${ideasSourceUrl}`,
      internal_search_count: Number(interestData.internal_search_count || 0)
    },
    pins: Array.from(pinsMap.values()),
    used_ssr_fallback: usedSsrFallback,
    pages_fetched: pagesFetched
  };
}
