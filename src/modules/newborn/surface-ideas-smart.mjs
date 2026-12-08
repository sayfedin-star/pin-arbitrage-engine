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

import { safeString } from '../../core/pinterest/pins.mjs';
import { isValidPinId } from '../../http/security-and-response.mjs';
import { extractImageSignature } from '../../domain/normalizers.mjs';
import { extractPwsInitialProps, collectPinsFromSsrTree } from './cookie-router.mjs';
import {
  extractBookmark,
  normalizeSurfaceCandidatePin,
  mergeCandidatePinRecords
} from './surface-normalizers.mjs';

const NATURAL_IPSF_PAGE_SIZE = 25;
const MAX_IDEA_AUTO_PIVOTS = 6;

function normalizeQueryKey(raw) {
  return String(raw || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function toRelativeIdeaSourceUrl(rawUrl, fallbackPath) {
  const s = String(rawUrl || '').trim();
  if (!s || s.includes('\\')) return fallbackPath;
  if (s.startsWith('/')) {
    if (s.startsWith('//')) return fallbackPath;
    return s;
  }
  try {
    const u = new URL(s);
    const pathname = u.pathname || '';
    return pathname.startsWith('/') && !pathname.startsWith('//') ? pathname : fallbackPath;
  } catch (_) {
    return fallbackPath;
  }
}

function selectDistinctPivotQueries(interestData, { coveredSet, seedKeys, maxPivots = MAX_IDEA_AUTO_PIVOTS }) {
  const blocked = new Set([...coveredSet, ...seedKeys]);
  const selected = [];

  const tryAdd = (rawQuery, rawUrl = '') => {
    if (selected.length >= maxPivots) return;
    const display = safeString(rawQuery || '').trim();
    const norm = normalizeQueryKey(display);
    if (!norm || norm.length < 2 || blocked.has(norm)) return;
    blocked.add(norm);
    selected.push({ query: display, normalized: norm, url: safeString(rawUrl || '') });
  };

  const pivots = Array.isArray(interestData?.ideas_pivots) ? interestData.ideas_pivots : [];
  for (const p of pivots) {
    tryAdd(p?.full_name || p?.pivot_full_name || p?.label || '', p?.url || p?.pivot_url || '');
  }

  const related = Array.isArray(interestData?.related_interests) ? interestData.related_interests : [];
  for (const r of related) {
    tryAdd(r?.name || r?.key || '', r?.url || '');
  }

  return selected;
}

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
      query: cleanQuery,
      scope: 'pins',
      rs: 'ipsf',
      appliedProductFilters: '---',
      auto_correction_disabled: false,
      filter_genai: false,
      page_size: NATURAL_IPSF_PAGE_SIZE,
      source_url: cleanSourceUrl,
      ...(bookmark ? { bookmarks: [bookmark] } : {})
    };
    const url = `https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=${encodeURIComponent(cleanSourceUrl)}&data=${encodeURIComponent(JSON.stringify({ options: opts, context: {} }))}`;

    const res = await router.requestJson(url, {
      endpointKey: 'search_pins',
      sourceUrl: cleanSourceUrl,
      handler: 'www/ideas/[interest_url_name]/[interest_id].js',
      signal
    });

    if (!res.ok || !res.data) break;
    pagesFetched++;

    const resourceResponse = res.data?.resource_response || res.data || {};
    const rr = resourceResponse.data || res.data?.data || {};
    const rawItems = Array.isArray(rr) ? rr : (rr.results || rr.items || rr.pins || []);

    let newOnPage = 0;
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      if ((localCollected + guestE1Collected) >= pinTarget) break;
      if (item.is_promoted || item.promoter) continue;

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

async function resolveInterestMetadata(router, cleanTerm, slug, preResolvedInterest, signal) {
  if (preResolvedInterest && preResolvedInterest.found && preResolvedInterest.id) {
    return {
      found: true,
      id: String(preResolvedInterest.id),
      key: safeString(preResolvedInterest.key || cleanTerm),
      display_name: safeString(preResolvedInterest.display_name || preResolvedInterest.name || preResolvedInterest.key || cleanTerm),
      url_name: safeString(preResolvedInterest.url_name || slug),
      internal_search_count: Number(preResolvedInterest.internal_search_count || 0),
      ideas_pivots: Array.isArray(preResolvedInterest.ideas_pivots) ? preResolvedInterest.ideas_pivots : [],
      related_interests: Array.isArray(preResolvedInterest.related_interests) ? preResolvedInterest.related_interests : []
    };
  }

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

  const data = interestRes.data?.resource_response?.data || interestRes.data?.data || null;
  const interestId = safeString(data?.id || '').trim();
  const isOfficial = Boolean(
    interestRes.ok &&
    data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    /^\d+$/.test(interestId) &&
    !/^0+$/.test(interestId)
  );
  if (!isOfficial) return { found: false };

  const rawPivots = Array.isArray(data.ideas_klp_pivots) ? data.ideas_klp_pivots : [];
  const rawRelated = Array.isArray(data.seo_related_interests) ? data.seo_related_interests : [];
  return {
    found: true,
    id: interestId,
    key: safeString(data.key || cleanTerm),
    display_name: safeString(data.seo_canonical_display_name || data.name || data.key || cleanTerm),
    url_name: safeString(data.url_name || slug),
    internal_search_count: Number(data.internal_search_count || 0),
    ideas_pivots: rawPivots.map((p) => ({
      label: safeString(p.pivot_display_text || ''),
      full_name: safeString(p.pivot_full_name || ''),
      url: safeString(p.pivot_url || '')
    })).filter((p) => p.full_name),
    related_interests: rawRelated.map((r) => ({
      name: safeString(r.name || r.key || ''),
      key: safeString(r.key || r.name || ''),
      url: safeString(r.url || '')
    })).filter((r) => r.name)
  };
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
  const slug = cleanTerm.replace(/[^a-z0-9\s-]/gi, ' ').trim().replace(/[\s_]+/g, '-');
  if (!slug) {
    return { ok: false, surface: 'ideas_feeds', skipped_non_interest: true, pins: [], guest_e1_items: [], pages_fetched: 0 };
  }

  const interest = await resolveInterestMetadata(router, cleanTerm, slug, preResolvedInterest, signal);
  if (!interest.found) {
    return { ok: false, surface: 'ideas_feeds', skipped_non_interest: true, term: cleanTerm, pins: [], guest_e1_items: [], pages_fetched: 0 };
  }

  const urlName = interest.url_name || slug;
  const ideasSourceUrl = `/ideas/${urlName}/${interest.id}/`;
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
    const opts = {
      interest_id: interest.id,
      interest: urlName,
      url_name: urlName,
      field_set_key: 'grid_item',
      page_size: 25
    };
    const feedUrl = `https://www.pinterest.com/resource/BestPinsFeedAltResource/get/?source_url=${encodeURIComponent(ideasSourceUrl)}&data=${encodeURIComponent(JSON.stringify({ options: opts, context: {} }))}`;
    const feedRes = await router.requestJson(feedUrl, {
      endpointKey: 'best_pins_ideas',
      sourceUrl: ideasSourceUrl,
      handler: 'www/ideas/[interest_url_name]/[interest_id].js',
      signal
    });
    if (feedRes.ok && feedRes.data) {
      pagesFetched++;
      const rr = feedRes.data?.resource_response?.data || feedRes.data?.data || [];
      const list = Array.isArray(rr) ? rr : (rr.results || rr.items || rr.pins || []);
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        if (raw.is_promoted || raw.promoter) continue;
        const rawId = String(raw.id ?? raw.pin_id ?? '').trim();
        if (rawId.startsWith('e1_')) {
          localGuestE1Items.push({ rawPin: raw, surface: 'ideas_feeds', seed_query: canonicalDisplayName });
          continue;
        }
        if (rawId && !isValidPinId(rawId)) continue;
        const norm = normalizeSurfaceCandidatePin(raw, {
          surface: 'ideas_feeds',
          seed_query: canonicalDisplayName
        });
        if (norm) pinsMap.set(norm.pin_id, mergeCandidatePinRecords(pinsMap.get(norm.pin_id), norm));
      }
    }
  }

  if (pinsMap.size === 0 && localGuestE1Items.length === 0 && !signal?.aborted) {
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
      const ssrPins = collectPinsFromSsrTree(props, pinTarget);
      for (const sp of ssrPins) {
        if (pinsMap.size >= pinTarget) break;
        const norm = normalizeSurfaceCandidatePin(sp, {
          surface: 'ideas_feeds',
          seed_query: canonicalDisplayName
        });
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
