/**
 * src/core/pinterest/creators.mjs
 *
 * Canonical Barrel & UserResource Client for Creator Profiles, Boards, Sections,
 * RSS/Pidgets Streams, and Board Feed Clients (strict ZERO_COOKIE, zero inline retries).
 */

import { cancelResponseBody, readBoundedResponseJson } from '../../lib/bounded-response.mjs';
import {
  getPinterestXhrHeaders,
  randomJitterMs,
  sleep,
  getDefaultDispatcher,
  pinterestFetch
} from './client.mjs';
import { encodeHeaderPath } from './header-encoding.mjs';
import { decodeHtmlEntities, normalizeUtcTimestampIso } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { formatPin } from './pin-formatter.mjs';
import { parseCleanMetric } from './pin-metrics.mjs';
import {
  fetchUserProfileUnauth,
  fetchBoardDetailUnauth
} from './creators-ssr.mjs';
import {
  fetchBoardSectionsResource,
  fetchBoardsResource,
  fetchBoardFeedResource
} from './creators-boards.mjs';
import {
  fetchCreatorLatestPinsPidgets,
  fetchBoardPinsPidgets,
  fetchBoardRssPubDates,
  fetchSectionPinsPidgets
} from './creators-pidgets.mjs';

export {
  fetchCreatorLatestPinsPidgets,
  fetchBoardPinsPidgets,
  fetchBoardRssPubDates,
  fetchSectionPinsPidgets,
  fetchBoardSectionsResource,
  fetchBoardsResource,
  fetchBoardFeedResource,
  fetchBoardDetailUnauth
};

/**
 * Creator Profile Client (`UserResource/get`, strict ZERO_COOKIE, zero inline 429/403 retries).
 */
export async function fetchUserResource(username, _activeCookie = '', options = {}) {
  const cleanUser = String(username || '').replace(/^@/, '').trim().toLowerCase();
  if (!cleanUser) return { ok: false, error: 'invalid_username' };
  const dispatcher = options.dispatcher || getDefaultDispatcher();
  const timeoutMs = options.timeoutMs || 10000;
  const breakerOpt = options.circuitBreaker !== undefined ? { circuitBreaker: options.circuitBreaker } : {};

  const sourceUrl = encodeURIComponent(encodeHeaderPath(`/${cleanUser}/`) || '/');
  const dataParam = encodeURIComponent(JSON.stringify({
    options: { username: cleanUser, field_set_key: 'profile' },
    context: {}
  }));
  const url = `https://www.pinterest.com/resource/UserResource/get/?source_url=${sourceUrl}&data=${dataParam}`;
  const headers = getPinterestXhrHeaders(cleanUser, '', { zone: 'ZERO_COOKIE' });

  try {
    const res = await pinterestFetch(url, {
      headers,
      zone: 'ZERO_COOKIE',
      timeoutMs,
      signal: options.signal,
      dispatcher,
      ...breakerOpt
    });

    if (!res.ok) {
      await cancelResponseBody(res);
      if (res.status === 429 || res.status === 403 || res.status >= 500) {
        return { ok: false, status: res.status, httpStatus: res.status, rate_limited: res.status === 429 };
      }
      const unauthRes = await fetchUserProfileUnauth(cleanUser, { dispatcher, signal: options.signal, timeoutMs, ...breakerOpt });
      if (unauthRes.ok) return unauthRes;
      if (
        res.status === 404 || res.status === 410 ||
        unauthRes.status === 404 || unauthRes.status === 410 ||
        unauthRes.httpStatus === 404 || unauthRes.httpStatus === 410 ||
        unauthRes.notFound === true || unauthRes.error === 'user_not_found'
      ) {
        const httpStatus = (res.status === 410 || unauthRes.status === 410 || unauthRes.httpStatus === 410) ? 410 : 404;
        return { ok: false, notFound: true, status: httpStatus, httpStatus, error: 'user_not_found' };
      }
      return { ok: false, status: res.status, httpStatus: res.status };
    }

    const json = await readBoundedResponseJson(res, 4 * 1024 * 1024);
    const rrHttpStatus = Number(json.resource_response?.http_status ?? json.resource_response?.error?.http_status ?? json.resource_response?.code ?? 0);
    if (json.resource_response?.status === 'failure' || json.resource_response?.error) {
      const unauthRes = await fetchUserProfileUnauth(cleanUser, { dispatcher, signal: options.signal, timeoutMs, ...breakerOpt });
      if (unauthRes.ok) return unauthRes;
      if (
        rrHttpStatus === 404 || rrHttpStatus === 410 ||
        unauthRes.status === 404 || unauthRes.status === 410 ||
        unauthRes.httpStatus === 404 || unauthRes.httpStatus === 410 ||
        unauthRes.notFound === true || unauthRes.error === 'user_not_found'
      ) {
        const httpStatus = (rrHttpStatus === 410 || unauthRes.status === 410 || unauthRes.httpStatus === 410) ? 410 : 404;
        return { ok: false, notFound: true, status: httpStatus, httpStatus, error: 'user_not_found' };
      }
      const errMsg = json.resource_response?.error?.message || json.resource_response?.message || 'Pinterest resource failure';
      return { ok: false, error: errMsg };
    }

    const data = json.resource_response?.data;
    if (!data) {
      const unauthRes = await fetchUserProfileUnauth(cleanUser, { dispatcher, signal: options.signal, timeoutMs, ...breakerOpt });
      if (unauthRes.ok) return unauthRes;
      if (
        unauthRes.status === 404 || unauthRes.status === 410 ||
        unauthRes.httpStatus === 404 || unauthRes.httpStatus === 410 ||
        unauthRes.notFound === true || unauthRes.error === 'user_not_found'
      ) {
        const httpStatus = (unauthRes.status === 410 || unauthRes.httpStatus === 410) ? 410 : 404;
        return { ok: false, notFound: true, status: httpStatus, httpStatus, error: 'user_not_found' };
      }
      return { ok: false, error: 'no_data' };
    }

    const monthlyViews = parseCleanMetric(data.profile_views ?? data.monthly_views ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const monthlyReach = parseCleanMetric(data.profile_reach ?? data.monthly_reach ?? data.reach ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const followerCount = parseCleanMetric(data.follower_count ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const followingCount = parseCleanMetric(data.following_count ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const pinCount = parseCleanMetric(data.pin_count ?? data.total_pins ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const boardCount = parseCleanMetric(data.board_count ?? data.total_boards ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const lastPinSaveIso = normalizeUtcTimestampIso(data.last_pin_save_time);
    const isPartner = data.is_partner !== undefined ? Boolean(data.is_partner) : undefined;
    const rawAccountType = typeof data.account_type === 'string' && data.account_type.trim() ? data.account_type.trim().toLowerCase() : null;
    const accountType = rawAccountType || (isPartner === true ? 'business' : (isPartner === false ? 'personal' : undefined));
    const hasBusinessReach = Boolean(monthlyReach > 0 || monthlyViews > 0);

    return {
      ok: true,
      httpStatus: 200,
      username: cleanUser,
      display_name: decodeHtmlEntities(data.full_name || cleanUser),
      avatar_url: sanitizeHttpUrl(data.image_xlarge_url || data.image_large_url || data.image_medium_url || '') || null,
      bio: decodeHtmlEntities(data.about || ''),
      website_url: sanitizeDestinationUrl(data.website_url || data.domain_url || '') || null,
      monthly_views: monthlyViews,
      profile_views: monthlyViews,
      total_audience: monthlyReach,
      monthly_reach: monthlyReach,
      follower_count: followerCount,
      following_count: followingCount,
      pin_count: pinCount,
      total_pins: pinCount,
      board_count: boardCount,
      total_boards: boardCount,
      account_created_at: data.created_at || null,
      last_pin_save_time: lastPinSaveIso,
      pinterest_id: data.id ? String(data.id) : null,
      group_board_count: data.group_board_count !== undefined ? parseCleanMetric(data.group_board_count, 0) : undefined,
      domain_verified: data.domain_verified !== undefined ? Boolean(data.domain_verified) : undefined,
      is_verified_merchant: data.is_verified_merchant !== undefined ? Boolean(data.is_verified_merchant) : undefined,
      is_partner: isPartner,
      account_type: accountType,
      has_business_reach_metrics: hasBusinessReach,
      has_catalog: data.has_catalog !== undefined ? Boolean(data.has_catalog) : undefined,
      video_pin_count: data.video_pin_count !== undefined ? parseCleanMetric(data.video_pin_count, 0) : undefined,
      story_pin_count: data.story_pin_count !== undefined ? parseCleanMetric(data.story_pin_count, 0) : undefined
    };
  } catch (err) {
    const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN';
    if (isBreakerOpen) {
      return { ok: false, status: 429, rate_limited: true, error: err.message };
    }
    const unauthRes = await fetchUserProfileUnauth(cleanUser, { dispatcher, signal: options.signal, timeoutMs, ...breakerOpt });
    if (unauthRes.ok) return unauthRes;
    return { ok: false, error: err.message };
  }
}

function parseTimestampMs(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === '') return null;
  if (rawVal instanceof Date) {
    const ms = rawVal.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
    return rawVal;
  }
  const ms = Date.parse(String(rawVal).trim());
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Strict Zero-Cookie `/_created/` Creator Activity Pins Fetcher (`page_size: 250`).
 * Supports BOTH legacy 4-arg single-page `(username, bookmark, _cookie, options)` AND
 * options-object 2nd arg `(username, { maxPages, stopBeforeTimestamp, knownPinIds, earlyStopStreak, ... })`
 * with Incremental 7d Fast-Sync early stop and zero inline 429/403 double-retries.
 */
export async function fetchUserActivityPinsResource(username, bookmarkOrOptions = null, _activeCookie = '', options = {}) {
  const cleanUser = String(username || '').replace(/^@/, '').trim().toLowerCase();
  if (!cleanUser) {
    return { ok: false, error: 'invalid_username', pins: [], nextBookmark: null, pages_fetched: 0, stopped_incremental: false };
  }

  const isOptsSecondArg = Boolean(bookmarkOrOptions && typeof bookmarkOrOptions === 'object' && !Array.isArray(bookmarkOrOptions));
  const optsArg = isOptsSecondArg ? bookmarkOrOptions : ((options && typeof options === 'object') ? options : {});
  let bookmark = isOptsSecondArg
    ? (typeof optsArg.bookmark === 'string' && optsArg.bookmark.trim() ? optsArg.bookmark.trim() : null)
    : (typeof bookmarkOrOptions === 'string' && bookmarkOrOptions.trim() ? bookmarkOrOptions.trim() : null);

  const stopBeforeMs = parseTimestampMs(optsArg.stopBeforeTimestamp ?? optsArg.stop_before_timestamp ?? null);
  let knownSet = null;
  const rawKnown = optsArg.knownPinIds ?? optsArg.known_pin_ids ?? null;
  if (rawKnown instanceof Set) {
    knownSet = new Set(Array.from(rawKnown, (id) => String(id).trim()).filter(Boolean));
  } else if (Array.isArray(rawKnown)) {
    knownSet = new Set(rawKnown.map((id) => String(id).trim()).filter(Boolean));
  }

  const hasIncrementalCriteria = stopBeforeMs !== null || knownSet !== null;
  const rawMaxPages = optsArg.maxPages ?? optsArg.max_pages;
  const maxPages = rawMaxPages !== undefined && rawMaxPages !== null
    ? Math.max(1, Math.min(2000, Math.floor(Number(rawMaxPages) || 1)))
    : (hasIncrementalCriteria ? 50 : 1);

  const rawPageSize = Number(optsArg.pageSize ?? optsArg.page_size ?? 250);
  const pageSize = Number.isFinite(rawPageSize) && rawPageSize > 0 ? Math.min(250, Math.max(1, Math.floor(rawPageSize))) : 250;
  const rawStreak = Number(optsArg.earlyStopStreak ?? optsArg.early_stop_streak ?? 5);
  const earlyStopStreak = Number.isFinite(rawStreak) && rawStreak > 0 ? Math.floor(rawStreak) : 5;
  const dispatcher = optsArg.dispatcher || getDefaultDispatcher();
  const timeoutMs = optsArg.timeoutMs || 8000;
  const breakerOpt = optsArg.circuitBreaker !== undefined ? { circuitBreaker: optsArg.circuitBreaker } : {};
  const src = encodeHeaderPath(`/${cleanUser}/_created/`) || '/';

  const allPins = [];
  const seenPinIds = new Set();
  let lastSeenBookmark = null;
  let pagesFetched = 0;
  let stoppedIncremental = false;
  let consecutiveStreak = 0;

  for (let page = 1; page <= maxPages; page++) {
    const reqOpts = {
      exclude_add_pin_rep: true,
      field_set_key: 'profile_created_grid_item',
      is_own_profile_pins: false,
      username: cleanUser,
      page_size: pageSize,
      data: { page_size: pageSize },
      noCache: true
    };
    if (bookmark) reqOpts.bookmarks = [bookmark];

    const url = `https://www.pinterest.com/resource/UserActivityPinsResource/get/?source_url=${encodeURIComponent(
      src
    )}&data=${encodeURIComponent(JSON.stringify({ options: reqOpts, context: {} }))}&_=${Date.now()}`;
    const headers = getPinterestXhrHeaders(cleanUser, '', { sourceUrl: src, zone: 'ZERO_COOKIE' });

    try {
      const res = await pinterestFetch(url, {
        headers,
        zone: 'ZERO_COOKIE',
        timeoutMs,
        signal: optsArg.signal,
        dispatcher,
        ...breakerOpt
      });

      if (!res.ok) {
        await cancelResponseBody(res);
        if (pagesFetched === 0) {
          return {
            ok: false,
            status: res.status,
            rate_limited: res.status === 429,
            pins: [],
            nextBookmark: null,
            pages_fetched: 0,
            stopped_incremental: false
          };
        }
        return {
          ok: true,
          pins: allPins,
          nextBookmark: null,
          pages_fetched: pagesFetched,
          stopped_incremental: false,
          rate_limited: res.status === 429,
          partial_status: res.status
        };
      }

      const json = await readBoundedResponseJson(res, 4 * 1024 * 1024);
      if (json.resource_response?.status === 'failure' || json.resource_response?.error) {
        const errMsg = json.resource_response?.error?.message || json.resource_response?.message || 'Pinterest resource failure';
        if (pagesFetched === 0) {
          return { ok: false, error: errMsg, pins: [], nextBookmark: null, pages_fetched: 0, stopped_incremental: false };
        }
        break;
      }

      pagesFetched += 1;
      const data = json.resource_response?.data;
      const rawBookmark = json.resource_response?.bookmark ||
        (Array.isArray(json.resource_response?.bookmarks) ? json.resource_response.bookmarks[0] : null);
      const nextBookmark = (rawBookmark && rawBookmark !== '-end-') ? String(rawBookmark).trim() : null;
      const rawList = Array.isArray(data) ? data : (data?.items || data?.pins || data?.results || []);

      const pagePins = [];
      for (const raw of rawList) {
        const p = formatPin(raw && typeof raw === 'object' ? { ...raw, _source: raw._source || 'UserPinsResource' } : raw);
        if (p && p.pin_id) {
          pagePins.push(p);
          if (!seenPinIds.has(p.pin_id)) {
            seenPinIds.add(p.pin_id);
            allPins.push(p);
          }
        }
      }

      if (hasIncrementalCriteria && pagePins.length > 0) {
        let pageDatedCount = 0;
        let pageOlderCount = 0;
        let pageKnownCount = 0;
        let pageKnownOlderCount = 0;

        for (const p of pagePins) {
          const pinMs = parseTimestampMs(p.created_at_pinterest || p.created_at);
          const isDated = pinMs !== null;
          const isOlder = stopBeforeMs !== null && isDated && pinMs < stopBeforeMs;
          const isKnown = knownSet !== null && knownSet.has(String(p.pin_id));

          if (isDated) pageDatedCount += 1;
          if (isOlder) pageOlderCount += 1;
          if (isKnown) pageKnownCount += 1;
          if (isKnown && isOlder) pageKnownOlderCount += 1;

          const matchesStreak = (stopBeforeMs !== null && knownSet !== null)
            ? (isKnown && isOlder)
            : (stopBeforeMs !== null ? isOlder : isKnown);
          consecutiveStreak = matchesStreak ? (consecutiveStreak + 1) : 0;
        }

        if (consecutiveStreak >= earlyStopStreak) {
          stoppedIncremental = true;
        } else {
          const allDatedOlder = stopBeforeMs !== null && pageDatedCount > 0 && pageOlderCount === pageDatedCount;
          const fullPageKnownOlder = stopBeforeMs !== null && knownSet !== null && pageKnownOlderCount === pagePins.length;
          const fullPageKnownOnly = stopBeforeMs === null && knownSet !== null && pageKnownCount === pagePins.length;
          if (allDatedOlder || fullPageKnownOlder || fullPageKnownOnly) {
            stoppedIncremental = true;
          }
        }
      }

      bookmark = nextBookmark;
      if (stoppedIncremental || !bookmark || bookmark === lastSeenBookmark) {
        break;
      }
      lastSeenBookmark = bookmark;

      if (page < maxPages) {
        const delayMs = optsArg.sleepMs !== undefined
          ? Math.max(0, Number(optsArg.sleepMs) || 0)
          : randomJitterMs(250, 450);
        if (delayMs > 0) await sleep(delayMs);
      }
    } catch (err) {
      if (pagesFetched === 0) {
        const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN';
        return {
          ok: false,
          status: isBreakerOpen ? 429 : (Number(err?.status) || 0),
          rate_limited: isBreakerOpen,
          error: err.message,
          pins: [],
          nextBookmark: null,
          pages_fetched: 0,
          stopped_incremental: false
        };
      }
      break;
    }
  }

  return {
    ok: true,
    pins: allPins,
    nextBookmark: bookmark,
    pages_fetched: pagesFetched,
    stopped_incremental: stoppedIncremental
  };
}
