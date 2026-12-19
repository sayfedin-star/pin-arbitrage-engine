/**
 * src/modules/newborn/surface-search-boards.mjs
 *
 * Pin SERP + Guided Capsules (`rankedGuides` via `expansion-engine.mjs`) and `/ideas/` Taxonomy Hub
 * Surface Harvesters, plus re-exports for Fresh Boards / Board Feed / Board More Ideas (`< 500 LOC`).
 */

import { isValidPinId } from '../../http/security-and-response.mjs';
import { isCommercialOrAdPin } from '../../domain/ad-classifier.mjs';
import { extractRankedGuidesFromSearchResponse } from '../keywords/expansion-engine.mjs';
import { extractPwsInitialProps, collectPinsFromSsrTree } from '../../core/pinterest/index.mjs';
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
import {
  harvestIdeasHubSurface
} from './surface-ideas-smart.mjs';

export {
  harvestFreshBoardsSurface,
  harvestBoardFeedSurface,
  harvestBoardMoreIdeasSurface,
  harvestIdeasHubSurface
};

const NATURAL_BASE_SEARCH_PAGE_SIZE = 25;

/**
 * SURFACE 3: Pin SERP + Guided Capsules (`BaseSearchResource/get`, `scope: "pins"`).
 * Extracts `rankedGuides` / `guides` / `search_guides` for persistence into `keyword_expansions`.
 */
export async function harvestPinSerpWithCapsulesSurface(
  router,
  query,
  { maxPages = 20, targetPins = null, collectGuestE1 = null, onPageProgress = null, signal = null } = {}
) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    return { ok: false, surface: 'pin_serp_capsules', query: '', pins: [], guest_e1_items: [], capsules: [], ranked_guides: [], encrypted_skipped_count: 0, pages_fetched: 0 };
  }

  // Strict §4.1 natural browser fingerprint: BaseSearchResource/get always requests page_size: 25.
  const pSize = NATURAL_BASE_SEARCH_PAGE_SIZE;
  const pinTarget = targetPins !== null && targetPins !== undefined && Number(targetPins) > 0
    ? Math.max(10, Math.min(1000, Math.round(Number(targetPins))))
    : null;
  const derivedPages = pinTarget ? Math.ceil(pinTarget / pSize) + 2 : (Number(maxPages) || 2);
  const maxP = Math.max(1, Math.min(200, derivedPages));
  const encodedQ = encodeURIComponent(cleanQuery);
  const sourceUrl = `/search/pins/?q=${encodedQ}`;

  const pinsMap = new Map();
  const localGuestE1Items = [];
  const pushGuestE1 = (entry) => {
    localGuestE1Items.push(entry);
    if (Array.isArray(collectGuestE1)) collectGuestE1.push(entry);
  };
  const capsulesMap = new Map();
  let encryptedSkippedCount = 0;
  let bookmark = null;
  let lastBookmark = null;
  let pagesFetched = 0;
  let consecutiveEmptyPages = 0;

  for (let page = 1; page <= maxP; page++) {
    if (signal?.aborted) break;
    if (pinTarget !== null && (pinsMap.size + localGuestE1Items.length) >= pinTarget) break;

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
    const sizeBefore = pinsMap.size + localGuestE1Items.length;

    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      if (pinTarget !== null && (pinsMap.size + localGuestE1Items.length) >= pinTarget) break;
      const rawId = String(item.id ?? item.pin_id ?? '').trim();
      if (rawId.startsWith('e1_') || (rawId && !isValidPinId(rawId))) {
        encryptedSkippedCount++;
        if (rawId.startsWith('e1_') && !isCommercialOrAdPin(item)) {
          pushGuestE1({
            rawPin: item,
            surface: 'pin_serp_capsules',
            seed_query: cleanQuery,
            guided_capsules: pageCapsules
          });
        }
        continue;
      }
      const norm = normalizeSurfaceCandidatePin(item, {
        surface: 'pin_serp_capsules',
        seed_query: cleanQuery,
        guided_capsules: pageCapsules
      });
      if (norm) pinsMap.set(norm.pin_id, mergeCandidatePinRecords(pinsMap.get(norm.pin_id), norm));
    }

    if ((pinsMap.size + localGuestE1Items.length) === sizeBefore) {
      consecutiveEmptyPages++;
      if (consecutiveEmptyPages >= 2) break;
    } else {
      consecutiveEmptyPages = 0;
    }

    if (typeof onPageProgress === 'function' && (page === 1 || page % 3 === 0 || (pinTarget !== null && (pinsMap.size + localGuestE1Items.length) >= pinTarget))) {
      await onPageProgress({ page, pagesFetched, collected: pinsMap.size + localGuestE1Items.length, target: pinTarget });
    }

    if (pinTarget !== null && (pinsMap.size + localGuestE1Items.length) >= pinTarget) break;
    bookmark = extractBookmark(res.data);
    if (!bookmark || bookmark === lastBookmark) break;
    lastBookmark = bookmark;
  }

  if (pinsMap.size === 0 && localGuestE1Items.length === 0 && !signal?.aborted) {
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
    ok: pinsMap.size > 0 || localGuestE1Items.length > 0 || allGuides.length > 0,
    surface: 'pin_serp_capsules',
    query: cleanQuery,
    pins: Array.from(pinsMap.values()),
    guest_e1_items: localGuestE1Items,
    capsules: allGuides,
    ranked_guides: allGuides,
    encrypted_skipped_count: encryptedSkippedCount,
    pages_fetched: pagesFetched
  };
}

/**
 * Authenticated Home Feed Deep Scroll (`UserHomefeedResource/get`, Zone 1 `_auth=1`).
 * Gracefully skips on missing cookie / HTTP 412 without tripping host circuit breakers.
 */
export async function harvestHomeFeedSurface(
  router,
  { maxPages = 5, pageSize = 50, targetPins = 250, seedQuery = null, onPageProgress = null, signal = null } = {}
) {
  const pSize = Math.max(10, Math.min(50, Number(pageSize) || 50));
  const pinTarget = targetPins !== null && targetPins !== undefined && Number(targetPins) > 0
    ? Math.max(25, Math.min(2000, Math.round(Number(targetPins))))
    : null;
  const maxP = Math.max(1, Math.min(120, pinTarget ? Math.ceil(pinTarget / Math.max(20, pSize)) + 2 : (Number(maxPages) || 5)));

  const pinsMap = new Map();
  let bookmark = null;
  let lastBookmark = null;
  let pagesFetched = 0;
  let skippedAuthOnly = false;
  let consecutiveEmptyPages = 0;

  for (let page = 1; page <= maxP; page++) {
    if (signal?.aborted) break;
    if (pinTarget !== null && pinsMap.size >= pinTarget) break;

    const opts = {
      field_set_key: 'hf_grid_partner',
      in_nux: false,
      prependPartner: false,
      prependUserNews: false,
      static_feed: false,
      page_size: pSize,
      ...(bookmark ? { bookmarks: [bookmark] } : {})
    };
    const url = `https://www.pinterest.com/resource/UserHomefeedResource/get/?source_url=%2F&data=${encodeURIComponent(JSON.stringify({ options: opts, context: {} }))}`;

    const res = await router.requestJson(url, {
      endpointKey: 'home_feed',
      sourceUrl: '/',
      handler: 'www/index.js',
      signal
    });

    if (res.skippedAuthOnly || res.authRequiredFallback) {
      skippedAuthOnly = true;
      break;
    }
    if (!res.ok || !res.data) break;
    pagesFetched++;

    const rr = res.data?.resource_response?.data ?? res.data?.data ?? [];
    const list = Array.isArray(rr) ? rr : (rr.results || rr.items || rr.pins || []);
    const sizeBefore = pinsMap.size;

    for (const raw of list) {
      if (pinTarget !== null && pinsMap.size >= pinTarget) break;
      const norm = normalizeSurfaceCandidatePin(raw, {
        surface: 'home_feed',
        seed_query: seedQuery || 'home feed'
      });
      if (norm) {
        pinsMap.set(norm.pin_id, mergeCandidatePinRecords(pinsMap.get(norm.pin_id), norm));
      }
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

  return {
    ok: pinsMap.size > 0,
    surface: 'home_feed',
    pins: Array.from(pinsMap.values()),
    skipped_auth_only: skippedAuthOnly,
    pages_fetched: pagesFetched
  };
}
