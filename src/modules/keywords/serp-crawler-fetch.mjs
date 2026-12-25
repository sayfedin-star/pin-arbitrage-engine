/**
 * src/modules/keywords/serp-crawler-fetch.mjs
 *
 * Dual-SERP `BaseSearchResource/get` fetcher (strict natural `page_size: 25` Auth + Guest Zero-Cookie `_auth=0`
 * with bounded ad-compensating pagination `Math.min(4, Math.ceil(safeTargetCount / 25) + 2)`, retaining `e1_*`
 * signatures and always stripping Promoted Ads from organic ranks) & baseline loader (`< 418 NL`).
 */

import { getStandardPinterestHeaders, pinterestFetch, extractCanonicalNumericPinId } from '../../core/pinterest/index.mjs';
import { AuthCookieUnavailableError, CircuitBreakerOpenError, checkLocalAuthSlotBlock } from '../../core/pinterest/circuit-breaker-hosts.mjs';
import { parseRetryAfterSeconds, isPinterestRateLimitedHeader } from '../../core/pinterest/client-transport.mjs';
import { sleepAbortable } from '../../utils.mjs';
import { extractImageSignature, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { isCommercialOrAdPin, extractPromotedPinRecord } from './displaced-helpers.mjs';
import { extractRankedGuidesFromSearchResponse } from './expansion-engine.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { cancelResponseBody, readBoundedResponseJson } from '../../lib/bounded-response.mjs';
import { resolvePoolCookieId } from '../workspaces/auth-session-sql.mjs';
import { applyCookieFailureTransition } from '../workspaces/cookie-state-machine.mjs';

const serpAuth412Counts = new Map();
const isTestEnv = () => typeof process !== 'undefined' && (process.env?.NODE_ENV === 'test' || Boolean(process.env?.NODE_TEST_CONTEXT));
const isAbortError = (err, sig) => Boolean(sig?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
const isCircuitBreakerOpenError = (err) => Boolean(err?.code === 'CIRCUIT_BREAKER_OPEN' || err instanceof CircuitBreakerOpenError);

export const readStandaloneSerp412Count = (key) => (key !== null && key !== undefined ? (serpAuth412Counts.get(key) || 0) : 0);

export function writeStandaloneSerp412Count(key, count) {
  if (key === null || key === undefined) return;
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (n > 0) serpAuth412Counts.set(key, n);
  else serpAuth412Counts.delete(key);
}

export function resetSerpAuth412CountsForTest(cookieId = null) {
  if (cookieId === null || cookieId === undefined) { serpAuth412Counts.clear(); return; }
  const cid = Number(cookieId);
  if (Number.isInteger(cid) && cid > 0) { serpAuth412Counts.delete(cid); serpAuth412Counts.delete(`ws:${cid}`); }
}

export async function fetchSerpSearchPages({
  query, rawCookie = '', mode = null, workspaceId = null, cookieId = null, cookieSource = '',
  initialConsecutive412 = null, targetCount = 25, maxPages = null,
  excludePromoted = true, excludeBoardsAndSuggestions = true, excludeIgnoredPins = true,
  ignoredPinSet = new Set(), skipTopEnrich = false, onHeartbeat = null, authHooks = null, signal = null
}) {
  const cleanCookie = typeof rawCookie === 'string' ? rawCookie.trim() : '';
  const requestedMode = mode === 'guest' ? 'guest' : (mode === 'auth' ? 'auth' : (cleanCookie ? 'auth' : 'guest'));
  const useAuthZone = requestedMode === 'auth' && Boolean(cleanCookie);
  const activeZone = useAuthZone ? 'AUTH_COOKIE' : 'ZERO_COOKIE';
  const effectiveMode = useAuthZone ? 'auth' : 'guest';

  const headers = getStandardPinterestHeaders({
    zone: activeZone,
    ...(useAuthZone ? { cookie: cleanCookie } : {}),
    referer: `https://www.pinterest.com/search/pins/?q=${query}`,
    extraHeaders: { 'x-pinterest-pws-handler': 'www/search/pins.js' }
  });

  const rawResults = [];
  const promotedPins = [];
  let bookmark = null;
  let page = 1;
  let preparedGuides = [];
  const seenPagingIds = new Set(), seenGuestSigs = new Set(), seenPromotedKeys = new Set();
  let organicPinsCollected = 0, e1TokenCount = 0, totalSlotCursor = 0;
  const widKey = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const cookieKey = resolvePoolCookieId(cookieId, cookieSource);
  const countKey = cookieKey !== null ? cookieKey : (widKey !== null ? `ws:${widKey}` : null);
  const hasAuthHooks = Boolean(useAuthZone && authHooks && typeof authHooks.getState === 'function');
  let consecutive412 = hasAuthHooks
    ? Number(authHooks.getState()?.consecutive412Count || 0)
    : (initialConsecutive412 !== null && Number.isFinite(Number(initialConsecutive412))
        ? Math.max(0, Math.floor(Number(initialConsecutive412)))
        : readStandaloneSerp412Count(countKey));
  const fetchAuthHooks = useAuthZone && authHooks
    ? Object.create(authHooks, { onAuthSuccess: { value: undefined, configurable: true } })
    : null;
  let paginationAbortedByHttp = false, authExpired = false, authExpiredReason = null;
  let authLocalBlocked = false, authLocalBlockStatus = null, authLocalBlockReason = null;
  let authRateLimited = false, authRateLimitStatus = null, authRetryAfterSec = null, authRetryAfterHeader = null;
  let authPagesSucceeded = 0, lastHttpStatus = null, lastAuthUrl = '', lastHeartbeatTime = Date.now(), hasMore = false;
  let emptyPageOnContinuation = false, circuitBreakerOpen = false;
  const authSuccessPages = [];
  const applyLocalAuthBlock = (blk) => {
    const st = Number(blk?.status || 429) || 429;
    authLocalBlocked = true; authLocalBlockStatus = st;
    authLocalBlockReason = String(blk?.reason || (st === 429 ? 'AUTH_COOLDOWN_ACTIVE' : 'AUTH_COOKIE_UNAVAILABLE'));
    if (st === 429) { authRateLimited = true; authRateLimitStatus = 429; authRetryAfterSec = Number(blk?.retryAfterSec || 90) || 90; }
    paginationAbortedByHttp = true;
  };

  // Natural `page_size: 25` with bounded ad-compensating top-up (`3` pages for <=25, `4` for <=50).
  const NATURAL_SERP_PAGE_SIZE = 25;
  const safeTargetCount = Math.min(50, Math.max(5, Math.round(Number(targetCount) || NATURAL_SERP_PAGE_SIZE)));
  const pageSize = NATURAL_SERP_PAGE_SIZE;
  const defaultMaxPages = Math.min(4, Math.ceil(safeTargetCount / NATURAL_SERP_PAGE_SIZE) + 2);
  const requestedPages = Number.isFinite(Number(maxPages)) && Number(maxPages) > 0 ? Math.round(Number(maxPages)) : defaultMaxPages;
  const effectiveMaxPages = Math.min(4, Math.max(1, requestedPages));

  while (organicPinsCollected < safeTargetCount && page <= effectiveMaxPages) {
    if (signal?.aborted) throw signal.reason || new DOMException('The operation was aborted.', 'AbortError');
    if (useAuthZone && authHooks) {
      const localBlock = checkLocalAuthSlotBlock(authHooks, null);
      if (localBlock) { applyLocalAuthBlock(localBlock); break; }
    }
    const optionsObj = { query: decodeURIComponent(query), scope: 'pins', page_size: pageSize };
    if (bookmark) optionsObj.bookmarks = [bookmark];
    const url = `https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=%2Fsearch%2Fpins%2F%3Fq%3D${query}&data=${encodeURIComponent(JSON.stringify({ options: optionsObj, context: {} }))}`;

    let res;
    try {
      res = await pinterestFetch(url, {
        zone: activeZone, cookie: useAuthZone ? cleanCookie : '', headers, timeoutMs: 8000,
        ...(useAuthZone ? { deferAuthSuccess: true } : {}),
        ...(fetchAuthHooks ? { authHooks: fetchAuthHooks } : {}),
        ...(signal ? { signal } : {})
      });
      lastHttpStatus = res.status;

      if (res.status === 401 || res.status === 412) {
        await cancelResponseBody(res);
        if (useAuthZone) {
          if (hasAuthHooks) {
            const hs = authHooks.getState() || {};
            consecutive412 = Number(hs.consecutive412Count || 0);
            if (hs.isEnabled === false && !hs.expired && res.status !== 401 && consecutive412 < 3) {
              applyLocalAuthBlock({ status: 412, reason: hs.degradedReason || 'COOKIE_DISABLED' });
            } else if (res.status === 401 || hs.expired === true || consecutive412 >= 3 || (hs.degraded && hs.isEnabled !== false && hs.degradedReason !== 'COOKIE_DISABLED')) {
              authExpired = true;
              authExpiredReason = (hs.expired ? hs.degradedReason : null) || (res.status === 401 ? 'HTTP 401 session expired' : 'HTTP 412 login required (3 consecutive)');
            }
          } else if (res.status === 401) {
            authExpired = true; authExpiredReason = 'HTTP 401 session expired';
            writeStandaloneSerp412Count(countKey, 0);
          } else {
            const tr = applyCookieFailureTransition({ consecutive412Count: consecutive412 }, { status: 412 });
            consecutive412 = tr.consecutive412Count;
            if (tr.handledExpiry) { authExpired = true; authExpiredReason = tr.reason; }
            writeStandaloneSerp412Count(countKey, tr.handledExpiry ? 0 : consecutive412);
          }
          paginationAbortedByHttp = true; break;
        }
        if (page === 1) throw new Error(`Pinterest Guest Search API returned HTTP ${res.status}`);
        paginationAbortedByHttp = true; break;
      }

      const isRateLimitedHdr = isPinterestRateLimitedHeader(res);
      if (res.status === 403 || res.status === 429 || isRateLimitedHdr) {
        await cancelResponseBody(res);
        if (useAuthZone) {
          authRateLimited = true;
          authRateLimitStatus = isRateLimitedHdr ? 429 : res.status;
          authRetryAfterHeader = res.headers?.get?.('retry-after') || null;
          authRetryAfterSec = parseRetryAfterSeconds(authRetryAfterHeader, 90);
          paginationAbortedByHttp = true; break;
        }
        await sleepAbortable(isTestEnv() ? 0 : (2500 + Math.floor(Math.random() * 1500)), signal);
        res = await pinterestFetch(url, { zone: activeZone, cookie: '', headers, timeoutMs: 8000, ...(signal ? { signal } : {}) });
        lastHttpStatus = res.status;
      }

      if (!res.ok) {
        if (page === 1) throw new Error(`Pinterest ${effectiveMode === 'auth' ? 'Auth' : 'Guest'} Search API returned HTTP ${res.status}`);
        paginationAbortedByHttp = true; break;
      }
      if (useAuthZone) { lastAuthUrl = url; authSuccessPages.push({ status: res.status || 200, url }); }

      const data = await readBoundedResponseJson(res, 4 * 1024 * 1024);
      const rr = data?.resource_response || {};
      const pageItems = rr?.data?.results || [];

      if (page === 1) preparedGuides = extractRankedGuidesFromSearchResponse(rr);
      if (pageItems.length === 0) { if (page > 1) emptyPageOnContinuation = true; hasMore = false; break; }
      if (useAuthZone) authPagesSucceeded += 1;
      rawResults.push(...pageItems);

      for (const it of pageItems) {
        if (!it || typeof it !== 'object') continue;
        if (excludeBoardsAndSuggestions && (
          it.format === 'Related Interests' || it.format === 'board'
          || it.type === 'board' || it.type === 'interstitial'
        )) continue;

        const isAd = isCommercialOrAdPin(it);
        if (!isAd && it.type !== 'pin') continue;
        totalSlotCursor++;

        if (excludePromoted && isAd) {
          const adRec = extractPromotedPinRecord(it, { slot: totalSlotCursor, mode: effectiveMode });
          if (adRec && !seenPromotedKeys.has(adRec.ad_identity_key)) { seenPromotedKeys.add(adRec.ad_identity_key); promotedPins.push(adRec); }
          continue;
        }
        if (it.type !== 'pin') continue;

        const pid = extractCanonicalNumericPinId(it);
        if (pid) {
          if (excludeIgnoredPins && ignoredPinSet.has(pid)) continue;
          if (!seenPagingIds.has(pid)) { seenPagingIds.add(pid); organicPinsCollected++; }
          continue;
        }

        const rawId = toSafePrimitiveString(it.id || it.pin_id || it.entityId || '').trim();
        if (/^e1_/i.test(rawId)) e1TokenCount++;
        if (effectiveMode === 'guest') {
          const imgUrl = toSafePrimitiveString(it.images?.['736x']?.url || it.images?.orig?.url || it.images?.['474x']?.url || it.image_url || '');
          const sig = extractImageSignature(it, imgUrl);
          if (sig && !seenGuestSigs.has(sig)) { seenGuestSigs.add(sig); organicPinsCollected++; }
        }
      }

      // Bounded ad-compensating top-up stop: stop immediately once organic target or end-of-feed is reached
      const nextBookmark = rr.bookmark || (Array.isArray(rr.bookmarks) ? rr.bookmarks[0] : null) || rr.data?.bookmark || null;
      const canContinue = Boolean(nextBookmark && nextBookmark !== '-end-' && nextBookmark !== bookmark);
      hasMore = canContinue;
      if (!canContinue) break;
      bookmark = nextBookmark;
      page++;

      if (!useAuthZone && organicPinsCollected < safeTargetCount && page <= effectiveMaxPages) {
        const jitter = skipTopEnrich ? (800 + Math.floor(Math.random() * 600)) : (2500 + Math.floor(Math.random() * 1500));
        await sleepAbortable(isTestEnv() ? 0 : jitter, signal);
      }
      if (onHeartbeat && Date.now() - lastHeartbeatTime > 25000) {
        await onHeartbeat();
        lastHeartbeatTime = Date.now();
      }
    } catch (fetchErr) {
      if (isAbortError(fetchErr, signal)) throw fetchErr;
      if (useAuthZone && (fetchErr instanceof AuthCookieUnavailableError || fetchErr?.code === 'AUTH_COOKIE_UNAVAILABLE')) {
        applyLocalAuthBlock(fetchErr); break;
      }
      if (isCircuitBreakerOpenError(fetchErr)) {
        const rawRetry = Number(fetchErr?.retryAfterSeconds ?? fetchErr?.retryAfterSec ?? fetchErr?.retryAfter ?? 90);
        const breakerRetrySec = Number.isFinite(rawRetry) && rawRetry > 0 ? Math.round(rawRetry) : 90;
        if (useAuthZone) {
          circuitBreakerOpen = true; authRetryAfterSec = breakerRetrySec; paginationAbortedByHttp = true; break;
        }
        if (page === 1) throw fetchErr;
        circuitBreakerOpen = true; paginationAbortedByHttp = true; break;
      }
      if (page === 1) throw fetchErr;
      console.warn(`[crawlKeywordSERP] ${effectiveMode} pagination aborted on page ${page}:`, fetchErr?.message);
      paginationAbortedByHttp = true;
      break;
    } finally {
      await cancelResponseBody(res);
    }
  }

  if (useAuthZone && organicPinsCollected > 0 && !paginationAbortedByHttp && !authExpired && !authRateLimited && !authLocalBlocked && !circuitBreakerOpen && lastHttpStatus !== 412) {
    consecutive412 = 0;
    if (!hasAuthHooks) writeStandaloneSerp412Count(countKey, 0);
    if (typeof authHooks?.onAuthSuccess === 'function') {
      if (typeof authHooks?.onAuthRequestSent === 'function') {
        const lastOk = authSuccessPages[authSuccessPages.length - 1];
        await authHooks.onAuthSuccess({ status: lastOk?.status || 200, url: lastOk?.url || lastAuthUrl, skipTelemetry: true });
      } else {
        for (const pg of authSuccessPages) await authHooks.onAuthSuccess({ status: pg.status, url: pg.url, skipTelemetry: false });
      }
    }
  }

  return {
    modeUsed: effectiveMode, cookieId: cookieKey, authExpired, authExpiredReason, consecutive412,
    authLocalBlocked, authLocalBlockStatus, authLocalBlockReason,
    authRateLimited, authRateLimitStatus, authRetryAfterSec, authRetryAfterHeader, authPagesSucceeded,
    authHooksHandled: Boolean(useAuthZone && authHooks), lastHttpStatus, rawResults, promotedPins,
    preparedGuides, seenPagingIds, organicPinsCollected, maxObservedOrganicRank: organicPinsCollected,
    hasMore, e1TokenCount, paginationAbortedByHttp, emptyPageOnContinuation, circuitBreakerOpen
  };
}

export async function loadSerpBaselines(sql, { kid, workspaceId = 1, seenPagingIds, todayIsoDate, workspaceAnchorDate = null }) {
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const allActiveSnapshots = await sql`
    SELECT
      ksp.pin_id, ksp.rank_position, ksp.prev_rank_position,
      ksp.guest_rank_position, ksp.prev_guest_rank_position, ksp.guest_seen_count,
      ksp.auth_last_seen_at, ksp.first_seen_at,
      ump.save_count, ump.repin_count, ump.comment_count, ksp.crawled_at,
      ump.created_at_pinterest, ump.creation_method, ump.is_hydrated AS is_deep_hydrated,
      ump.title, ump.image_url, COALESCE(ump.clean_domain, '') AS domain,
      ump.destination_url, ump.creator_username, ump.board_name,
      COALESCE(ump.metadata, '{}'::jsonb) AS metadata,
      COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid} AND ksp.is_displaced = FALSE
      AND ${liveMasterPinPredicateSql(sql, 'ump')};
  `;

  // Separate active Auth snapshots (`rank_position >= 1`) from active Guest snapshots (`guest_rank_position >= 1`)
  const immediateSnapshots = [];
  const guestImmediateSnapshots = [];
  const immediateMap = new Map();
  const guestImmediateMap = new Map();
  const baselineMap = new Map();
  const pinWorkspaceFirstSeenDateMap = new Map();
  let baselineSnapshotDate = null;

  for (const s of (allActiveSnapshots || [])) {
    const pid = String(s.pin_id);
    const firstSeenIso = s.first_seen_at instanceof Date
      ? s.first_seen_at.toISOString().slice(0, 10)
      : (s.first_seen_at ? String(s.first_seen_at).slice(0, 10) : null);
    if (firstSeenIso) pinWorkspaceFirstSeenDateMap.set(pid, firstSeenIso);

    if (s.guest_rank_position != null && Number(s.guest_rank_position) >= 1) {
      guestImmediateSnapshots.push(s);
      guestImmediateMap.set(pid, {
        guestRank: Number(s.guest_rank_position),
        guestSeenCount: Number(s.guest_seen_count || 0)
      });
    }

    if (s.rank_position != null && Number(s.rank_position) >= 1) {
      immediateSnapshots.push(s);
      immediateMap.set(pid, {
        snapshotId: null, rank: Number(s.rank_position),
        prevRank: s.prev_rank_position != null ? Number(s.prev_rank_position) : null,
        saves: s.save_count != null ? Number(s.save_count) : null,
        repins: s.repin_count != null ? Number(s.repin_count) : null,
        comments: Number(s.comment_count || 0), title: s.title || '', imageUrl: s.image_url || null,
        domain: s.domain || '', destinationUrl: s.destination_url || '', creatorUsername: s.creator_username || '',
        visualAnnotations: s.visual_annotations || [], snapshotDate: s.crawled_at,
        authLastSeenAt: s.auth_last_seen_at || s.crawled_at, createdAt: s.crawled_at,
        created_at_pinterest: s.created_at_pinterest, creation_method: s.creation_method, is_deep_hydrated: Boolean(s.is_deep_hydrated)
      });
      const snapDateStr = s.crawled_at instanceof Date
        ? s.crawled_at.toISOString().slice(0, 10)
        : (s.crawled_at ? String(s.crawled_at).slice(0, 10) : todayIsoDate);
      if (snapDateStr && snapDateStr < todayIsoDate && s.save_count != null) {
        baselineMap.set(pid, {
          saves: Number(s.save_count),
          repins: s.repin_count != null ? Number(s.repin_count) : null,
          date: snapDateStr,
          is_hydrated: Boolean(s.is_deep_hydrated)
        });
        if (!baselineSnapshotDate) baselineSnapshotDate = new Date(snapDateStr);
      }
    }
  }

  const existingDisplacedRows = await sql`
    SELECT pin_id, last_known_rank, last_known_guest_rank, first_seen_at
    FROM keyword_serp_positions
    WHERE workspace_id = ${wid} AND keyword_id = ${kid} AND is_displaced = TRUE;
  `;
  const existingDisplacedMap = new Map();
  for (const d of (existingDisplacedRows || [])) {
    const pid = String(d.pin_id);
    existingDisplacedMap.set(pid, d);
    const fsIso = d.first_seen_at instanceof Date ? d.first_seen_at.toISOString().slice(0, 10) : (d.first_seen_at ? String(d.first_seen_at).slice(0, 10) : null);
    if (fsIso && !pinWorkspaceFirstSeenDateMap.has(pid)) pinWorkspaceFirstSeenDateMap.set(pid, fsIso);
  }

  const discoveredPids = Array.from(seenPagingIds);
  const globalSavesMap = new Map();
  const globalRepinsMap = new Map();
  const masterCacheMap = new Map();

  if (discoveredPids.length > 0) {
    const [priorMetricRows, masterRows] = await Promise.all([
      sql`
        SELECT DISTINCT ON (pin_id) pin_id, recorded_date::text AS snapshot_date, save_count, repin_count, is_hydrated
        FROM pins_daily_metrics
        WHERE pin_id = ANY(${discoveredPids})
          AND recorded_date < (NOW() AT TIME ZONE 'UTC')::date
          AND save_count IS NOT NULL
        ORDER BY pin_id, recorded_date DESC;
      `,
      sql`
        SELECT pin_id, save_count, repin_count, created_at_pinterest, is_hydrated, visual_annotations, is_repin, root_pin_id, root_age_verified, metadata
        FROM universal_master_pins WHERE pin_id = ANY(${discoveredPids});
      `
    ]);
    for (const r of (masterRows || [])) {
      const pid = String(r.pin_id);
      if (r.save_count != null && (globalSavesMap.get(pid) === undefined || Number(r.save_count) > globalSavesMap.get(pid))) globalSavesMap.set(pid, Number(r.save_count));
      if (r.repin_count != null && (globalRepinsMap.get(pid) === undefined || Number(r.repin_count) > globalRepinsMap.get(pid))) globalRepinsMap.set(pid, Number(r.repin_count));
      masterCacheMap.set(pid, {
        created_at_pinterest: r.created_at_pinterest || null,
        is_hydrated: Boolean(r.is_hydrated),
        visual_annotations: Array.isArray(r.visual_annotations) ? r.visual_annotations : [],
        is_repin: typeof r.is_repin === 'boolean' ? r.is_repin : undefined,
        root_pin_id: r.root_pin_id || null,
        root_age_verified: typeof r.root_age_verified === 'boolean' ? r.root_age_verified : undefined,
        metadata: r.metadata && typeof r.metadata === 'object' ? r.metadata : {}
      });
    }
    for (const pm of (priorMetricRows || [])) {
      const pid = String(pm.pin_id);
      const pmDateStr = String(pm.snapshot_date || '').slice(0, 10);
      // Enforce workspace anchor floor: never borrow another workspace's snapshot prior to this workspace's discovery date
      const pinAnchor = pinWorkspaceFirstSeenDateMap.get(pid) || workspaceAnchorDate || todayIsoDate;
      if (pmDateStr && pmDateStr < todayIsoDate && pmDateStr >= pinAnchor) {
        baselineMap.set(pid, {
          saves: pm.save_count != null ? Number(pm.save_count) : null,
          repins: pm.repin_count != null ? Number(pm.repin_count) : null,
          date: pmDateStr,
          is_hydrated: Boolean(pm.is_hydrated),
          fromDailyMetrics: true
        });
        if (!baselineSnapshotDate) baselineSnapshotDate = new Date(pmDateStr);
      }
    }
  }

  return {
    immediateSnapshots, guestImmediateSnapshots, immediateMap, guestImmediateMap,
    baselineMap, baselineSnapshotDate, existingDisplacedMap,
    globalSavesMap, globalRepinsMap, masterCacheMap
  };
}
