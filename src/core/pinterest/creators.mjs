/**
 * src/core/pinterest/creators.mjs
 *
 * Canonical Barrel & UserResource Client for Creator Profiles, Boards, Sections,
 * RSS/Pidgets Streams, and Board Feed Clients (strict ZERO_COOKIE, zero inline retries).
 */

import {
  getPinterestXhrHeaders,
  getDefaultDispatcher,
  pinterestFetch
} from './client.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { parseCleanMetric, sanitizeDestinationUrl, sanitizeHttpUrl } from './pin-metrics.mjs';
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
import { fetchUserActivityPinsResource } from './creators-activity.mjs';

export {
  fetchCreatorLatestPinsPidgets,
  fetchUserActivityPinsResource,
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

  const sourceUrl = encodeURIComponent(`/${cleanUser}/`);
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
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      if (res.status === 429 || res.status === 403 || res.status >= 500) {
        return { ok: false, status: res.status, rate_limited: res.status === 429 };
      }
      const unauthRes = await fetchUserProfileUnauth(cleanUser, { dispatcher, signal: options.signal, timeoutMs, ...breakerOpt });
      if (unauthRes.ok) return unauthRes;
      return { ok: false, status: res.status };
    }

    const json = await res.json();
    if (json.resource_response?.status === 'failure' || json.resource_response?.error) {
      const unauthRes = await fetchUserProfileUnauth(cleanUser, { dispatcher, signal: options.signal, timeoutMs, ...breakerOpt });
      if (unauthRes.ok) return unauthRes;
      const errMsg = json.resource_response?.error?.message || json.resource_response?.message || 'Pinterest resource failure';
      return { ok: false, error: errMsg };
    }

    const data = json.resource_response?.data;
    if (!data) {
      const unauthRes = await fetchUserProfileUnauth(cleanUser, { dispatcher, signal: options.signal, timeoutMs, ...breakerOpt });
      if (unauthRes.ok) return unauthRes;
      return { ok: false, error: 'no_data' };
    }

    const monthlyViews = parseCleanMetric(data.profile_views ?? data.monthly_views ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const monthlyReach = parseCleanMetric(data.profile_reach ?? data.monthly_reach ?? data.reach ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const followerCount = parseCleanMetric(data.follower_count ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const followingCount = parseCleanMetric(data.following_count ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const pinCount = parseCleanMetric(data.pin_count ?? data.total_pins ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const boardCount = parseCleanMetric(data.board_count ?? data.total_boards ?? 0, 0, { preserveCeiling: true, cap: 0 });

    return {
      ok: true,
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
      last_pin_save_time: data.last_pin_save_time || null,
      pinterest_id: data.id ? String(data.id) : null,
      group_board_count: data.group_board_count !== undefined ? parseCleanMetric(data.group_board_count, 0) : undefined,
      domain_verified: data.domain_verified !== undefined ? Boolean(data.domain_verified) : undefined,
      is_verified_merchant: data.is_verified_merchant !== undefined ? Boolean(data.is_verified_merchant) : undefined,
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
