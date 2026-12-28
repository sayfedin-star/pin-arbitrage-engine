/**
 * src/modules/newborn/surface-ideas-smart.mjs
 *
 * Smart Anti-Duplicate Official Idea Page Harvester (`< 450 LOC`).
 *
 * Upgrades `ideas_feeds` beyond the 20-pin evergreen `BestPinsFeedAltResource` hero grid:
 * 1. Paginates `"Ideas like this"` via `BaseSearchResource/get` (`scope: "pins"`, `rs: "ipsf"`,
 *    strictly `page_size: 25` per §4.1, `gated` strictly omitted).
 * 2. Smart Anti-Duplication Routing:
 *    - When `Search` (`pin_serp_capsules`) is OFF or does NOT cover the interest query:
 *      paginates `"Ideas like this"` directly for the resolved Interest canonical display name.
 *    - When `Search` (`pin_serp_capsules`) is ON and already covers the seed query:
 *      resolves the official Idea Page (`InterestResource/get`) and automatically fans out
 *      `"Ideas like this"` (`rs: "ipsf"`) across distinct sub-niche `ideas_pivots` (`full_name`)
 *      and `related_interests` queries not already in `coveredSearchQueries`, distributing the
 *      `target_pins` budget cleanly across pivots.
 *    - Falls back to ungated `BestPinsFeedAltResource/get` (and zero-cookie SSR HTML) ONLY if
 *      no pivots or `"Ideas like this"` items resolve.
 */

import { isValidPinId } from '../../http/security-and-response.mjs';
import { isCommercialOrAdPin } from '../../domain/ad-classifier.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { extractImageSignature } from '../../domain/normalizers.mjs';
import { extractPwsInitialProps, collectPinsFromSsrTree } from '../../core/pinterest/pin-ssr-tree.mjs';
import { encodeHeaderPath } from '../../core/pinterest/header-encoding.mjs';
import {
  extractBookmark,
  normalizeSurfaceCandidatePin,
  mergeCandidatePinRecords
} from './surface-normalizers.mjs';
import {
  NATURAL_IPSF_PAGE_SIZE,
  MAX_IDEA_AUTO_PIVOTS,
  IDEAS_HANDLER,
  buildIdeaResourceUrl,
  extractIdeaPinList,
  normalizeQueryKey,
  toRelativeIdeaSourceUrl,
  selectDistinctPivotQueries,
  resolveInterestMetadata
} from './surface-ideas-metadata.mjs';

/**
 * Paginates Pinterest's `"Ideas like this"` stream (`BaseSearchResource/get`, `rs: 'ipsf'`,
 * strict `page_size: 25`, `gated` omitted). Tolerates transient low-new duplicate bands by
 * stopping only on `zeroNewStreak >= 2`, `-end-`, bookmark loop, or reaching `targetPins`.
 */
export async function harvestIdeasLikeThisQuery(
  router,
  query,
  {
    sourceUrl = '/ideas/',
    maxPages = 20,
    targetPins = 250,
    heroDedupeIds = null,
    heroDedupeSigs = null,
    pinsMap = null,
    guestE1Items = null,
    onPageProgress = null,
    signal = null
  } = {}
) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    return { collected: 0, pages_fetched: 0, guest_e1_collected: 0 };
  }

  const activeMap = pinsMap instanceof Map ? pinsMap : new Map();
  const pinTarget = targetPins !== null && targetPins !== undefined && Number(targetPins) > 0
    ? Math.max(10, Math.min(1000, Math.round(Number(targetPins))))
    : 250;
  const maxP = Math.max(1, Math.min(60, Number(maxPages) || (Math.ceil(pinTarget / NATURAL_IPSF_PAGE_SIZE) + 4)));
  const cleanSourceUrl = toRelativeIdeaSourceUrl(sourceUrl, '/ideas/');

  let bookmark = null;
  let lastBookmark = null;
  let pagesFetched = 0;
  let zeroNewStreak = 0;
  let localCollected = 0;
  let guestE1Collected = 0;

  for (let page = 1; page <= maxP; page++) {
    if (signal?.aborted) break;
    if ((localCollected + guestE1Collected) >= pinTarget) break;

    const opts = {
      query: cleanQuery, scope: 'pins', rs: 'ipsf', appliedProductFilters: '---',
      auto_correction_disabled: false, filter_genai: false, page_size: NATURAL_IPSF_PAGE_SIZE,
      source_url: cleanSourceUrl, ...(bookmark ? { bookmarks: [bookmark] } : {})
    };
    const res = await router.requestJson(buildIdeaResourceUrl('BaseSearchResource', cleanSourceUrl, opts), {
      zone: 'ZERO_COOKIE', endpointKey: 'search_pins', sourceUrl: cleanSourceUrl, handler: IDEAS_HANDLER, signal
    });

    if (!res.ok || !res.data) break;
    pagesFetched++;

    const rawItems = extractIdeaPinList(res.data);

    let newOnPage = 0;
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      if ((localCollected + guestE1Collected) >= pinTarget) break;
      if (isCommercialOrAdPin(item)) continue;

      const rawId = String(item.id ?? item.pin_id ?? '').trim();
      const rawImg = item.images?.['736x']?.url || item.images?.orig?.url || item.images?.['474x']?.url || item.images?.['236x']?.url || '';
      const imgSig = extractImageSignature(item, rawImg);

      if (heroDedupeIds?.has(rawId) || (imgSig && heroDedupeSigs?.has(imgSig))) {
        continue;
      }

      if (rawId.startsWith('e1_')) {
        if (Array.isArray(guestE1Items)) {
          guestE1Items.push({ rawPin: item, surface: 'ideas_feeds', seed_query: cleanQuery });
          guestE1Collected++;
          newOnPage++;
        }
        continue;
      }
      if (rawId && !isValidPinId(rawId)) continue;

      const norm = normalizeSurfaceCandidatePin(item, {
        surface: 'ideas_feeds',
        seed_query: cleanQuery
      });
      if (norm) {
        const isNew = !activeMap.has(norm.pin_id);
        activeMap.set(norm.pin_id, mergeCandidatePinRecords(activeMap.get(norm.pin_id), norm));
        if (isNew) {
          localCollected++;
          newOnPage++;
        }
      }
    }

    if (newOnPage === 0) {
      zeroNewStreak++;
      if (zeroNewStreak >= 2) break;
    } else {
      zeroNewStreak = 0;
    }

    const totalCollectedSoFar = activeMap.size + (Array.isArray(guestE1Items) ? guestE1Items.length : guestE1Collected);
    if (typeof onPageProgress === 'function' && (page === 1 || page % 3 === 0 || (localCollected + guestE1Collected) >= pinTarget)) {
      await onPageProgress({ page, pagesFetched, collected: totalCollectedSoFar, target: pinTarget, query: cleanQuery });
    }

    if ((localCollected + guestE1Collected) >= pinTarget) break;
    bookmark = extractBookmark(res.data);
    if (!bookmark || bookmark === lastBookmark) break;
    lastBookmark = bookmark;
  }

  return { collected: localCollected, pages_fetched: pagesFetched, guest_e1_collected: guestE1Collected };
}

/**
 * SURFACE 7: Smart Anti-Duplicate Official Idea Page Harvester (`/ideas/`).
 */
export async function harvestIdeasHubSurface(
  router,
  termOrInterest,
  {
    maxPages = 12,
    targetPins = 250,
    preResolvedInterest = null,
    coveredSearchQueries = null,
    collectGuestE1 = null,
    onPageProgress = null,
    signal = null
  } = {}
) {
  const rawInput = typeof termOrInterest === 'string'
    ? termOrInterest
    : (termOrInterest?.name || termOrInterest?.key || termOrInterest?.term || '');
  const cleanTerm = String(rawInput || '').trim().toLowerCase();
  const slug = slugifyInterestTerm(cleanTerm);
  if (!slug) {
    return { ok: false, surface: 'ideas_feeds', skipped_non_interest: true, pins: [], guest_e1_items: [], pages_fetched: 0 };
  }

  const interest = await resolveInterestMetadata(router, cleanTerm, slug, preResolvedInterest, signal);
  if (!interest.found) {
    return { ok: false, surface: 'ideas_feeds', skipped_non_interest: true, term: cleanTerm, pins: [], guest_e1_items: [], pages_fetched: 0 };
  }

  const urlName = interest.url_name || slug;
  const ideasSourceUrl = encodeHeaderPath(`/ideas/${urlName}/${interest.id}/`) || '/ideas/';
  const canonicalDisplayName = interest.display_name || interest.key || cleanTerm;
  const pinTarget = targetPins !== null && targetPins !== undefined && Number(targetPins) > 0
    ? Math.max(10, Math.min(1000, Math.round(Number(targetPins))))
    : 250;

  const coveredSet = new Set();
  if (coveredSearchQueries instanceof Set || Array.isArray(coveredSearchQueries)) {
    for (const q of coveredSearchQueries) {
      const k = normalizeQueryKey(q);
      if (k) coveredSet.add(k);
    }
  }

  const canonicalNorm = normalizeQueryKey(canonicalDisplayName);
  const cleanNorm = normalizeQueryKey(cleanTerm);
  const seedCoveredBySearch = coveredSet.has(canonicalNorm) || coveredSet.has(cleanNorm);

  const pinsMap = new Map();
  const localGuestE1Items = [];
  const pivotsExecuted = [];
  let pagesFetched = 0;
  let usedSsrFallback = false;
  let mode = 'ideas_like_this_direct';

  if (seedCoveredBySearch) {
    const maxPivotCount = Math.min(MAX_IDEA_AUTO_PIVOTS, Math.max(1, Math.floor(pinTarget / NATURAL_IPSF_PAGE_SIZE)));
    const pivots = selectDistinctPivotQueries(interest, {
      coveredSet,
      seedKeys: new Set([canonicalNorm, cleanNorm]),
      maxPivots: maxPivotCount
    });

    if (pivots.length > 0) {
      mode = 'ideas_auto_pivots';
      for (let i = 0; i < pivots.length; i++) {
        if (signal?.aborted) break;
        const remainingPins = pinTarget - (pinsMap.size + localGuestE1Items.length);
        if (remainingPins <= 0) break;
        const remainingPivots = pivots.length - i;
        const pivotBudget = Math.max(NATURAL_IPSF_PAGE_SIZE, Math.ceil(remainingPins / remainingPivots));
        const pivotSourceUrl = toRelativeIdeaSourceUrl(pivots[i].url, ideasSourceUrl);
        pivotsExecuted.push(pivots[i].query);
        const subRes = await harvestIdeasLikeThisQuery(router, pivots[i].query, {
          sourceUrl: pivotSourceUrl,
          maxPages: Math.max(1, Math.min(40, Math.ceil(pivotBudget / NATURAL_IPSF_PAGE_SIZE) + 2)),
          targetPins: Math.min(remainingPins, pivotBudget),
          pinsMap,
          guestE1Items: localGuestE1Items,
          onPageProgress,
          signal
        });
        pagesFetched += subRes.pages_fetched;
      }
    } else {
      mode = 'ideas_hero_fallback_covered_no_pivots';
    }
  } else {
    const directRes = await harvestIdeasLikeThisQuery(router, canonicalDisplayName, {
      sourceUrl: ideasSourceUrl,
      maxPages: Math.max(1, Math.min(60, Math.max(Number(maxPages) || 12, Math.ceil(pinTarget / NATURAL_IPSF_PAGE_SIZE) + 4))),
      targetPins: pinTarget,
      pinsMap,
      guestE1Items: localGuestE1Items,
      onPageProgress,
      signal
    });
    pagesFetched += directRes.pages_fetched;
  }

  // Fallback to ungated BestPinsFeedAltResource (gated strictly omitted) only if no pins/guest-e1 resolved
  if (pinsMap.size === 0 && localGuestE1Items.length === 0 && !signal?.aborted) {
    const opts = { interest: String(interest.id), field_set_key: 'unauth_react', add_vase: true, img_nii: true, override_ids: [] };
    const feedRes = await router.requestJson(buildIdeaResourceUrl('BestPinsFeedAltResource', ideasSourceUrl, opts), {
      zone: 'ZERO_COOKIE', endpointKey: 'best_pins_ideas', sourceUrl: ideasSourceUrl, handler: IDEAS_HANDLER, signal
    });
    if (feedRes.ok && feedRes.data) {
      pagesFetched++;
      for (const raw of extractIdeaPinList(feedRes.data)) {
        if (!raw || typeof raw !== 'object' || isCommercialOrAdPin(raw)) continue;
        const rawId = String(raw.id ?? raw.pin_id ?? '').trim();
        if (rawId.startsWith('e1_')) {
          localGuestE1Items.push({ rawPin: raw, surface: 'ideas_feeds', seed_query: canonicalDisplayName });
          continue;
        }
        if (rawId && !isValidPinId(rawId)) continue;
        const norm = normalizeSurfaceCandidatePin(raw, { surface: 'ideas_feeds', seed_query: canonicalDisplayName });
        if (norm) pinsMap.set(norm.pin_id, mergeCandidatePinRecords(pinsMap.get(norm.pin_id), norm));
      }
    }
  }

  if (pinsMap.size === 0 && localGuestE1Items.length === 0 && !signal?.aborted) {
    const htmlRes = await router.requestJson(`https://www.pinterest.com${ideasSourceUrl}`, {
      endpointKey: 'ssr_page_zero_cookie', isDocumentHtml: true, referer: 'https://www.pinterest.com/', signal
    });
    if (htmlRes.ok && typeof htmlRes.data === 'string') {
      usedSsrFallback = true;
      pagesFetched++;
      for (const sp of collectPinsFromSsrTree(extractPwsInitialProps(htmlRes.data), pinTarget)) {
        if (pinsMap.size >= pinTarget) break;
        const norm = normalizeSurfaceCandidatePin(sp, { surface: 'ideas_feeds', seed_query: canonicalDisplayName });
        if (norm) pinsMap.set(norm.pin_id, mergeCandidatePinRecords(pinsMap.get(norm.pin_id), norm));
      }
    }
  }

  if (Array.isArray(collectGuestE1) && localGuestE1Items.length > 0) {
    collectGuestE1.push(...localGuestE1Items);
  }

  return {
    ok: pinsMap.size > 0 || localGuestE1Items.length > 0,
    surface: 'ideas_feeds',
    mode,
    skipped_non_interest: false,
    interest: {
      id: interest.id,
      key: interest.key,
      display_name: canonicalDisplayName,
      url_name: urlName,
      idea_url: `https://www.pinterest.com${ideasSourceUrl}`,
      internal_search_count: interest.internal_search_count
    },
    pivots_executed: pivotsExecuted,
    pins: Array.from(pinsMap.values()),
    guest_e1_items: localGuestE1Items,
    used_ssr_fallback: usedSsrFallback,
    pages_fetched: pagesFetched
  };
}
