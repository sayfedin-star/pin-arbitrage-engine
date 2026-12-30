/**
 * src/core/pinterest/creators-ssr.mjs
 *
 * Strict Zero-Cookie Unauthenticated Profile & Board HTML SSR Extractors
 * (Zero Inline 429/403 Retries, Universal L0 decodeHtmlEntities).
 */

import {
  getStandardPinterestHeaders,
  getDefaultDispatcher,
  pinterestFetch
} from './client.mjs';
import { decodeHtmlEntities, normalizePinterestUsername, normalizeUtcTimestampIso } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { parseCleanMetric } from './pin-metrics.mjs';
import { normalizeBoardVase } from './creators-pidgets.mjs';
import { extractScriptBlocks } from './html-scan-helpers.mjs';
import { cancelResponseBody, readBoundedResponseText } from '../../lib/bounded-response.mjs';

const MAX_CREATOR_SSR_HTML_BYTES = 5 * 1024 * 1024;
const SSR_ACCOUNTS_HOST_RE = /^accounts\.pinterest\.[a-z]{2,}(?:\.[a-z]{2,})?$/i;
const SSR_LOCALE_SEG_RE = /^[a-z]{2}(?:-[a-z]{2})?$/i;
const SSR_SHOW_ERROR_ROOT_RE = /^(?:\/[a-z]{2}(?:-[a-z]{2})?)?\/?$/i;
const SSR_SOFT_BLOCK_SEGMENTS = new Set([
  'login', 'signin', 'sign-in', 'security_check', 'verify', 'challenge', 'captcha', 'checkpoint', 'auth'
]);
const SSR_NOT_FOUND_MARKER_RE = /user not found|sorry!\s*we couldn(?:'|&#39;|&#x27;|&rsquo;|\u2019)t find that page/i;

function inspectSsrFinalUrl(rawUrl, cleanUser = '') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { isSoftBlock: false, isShowErrorRoot: false };
  }
  try {
    const parsed = new URL(rawUrl);
    const hostname = (parsed.hostname || '').toLowerCase();
    const pathname = parsed.pathname || '';
    const isAccountsHost = SSR_ACCOUNTS_HOST_RE.test(hostname);
    const clean = String(cleanUser || '').replace(/^@+/, '').trim().toLowerCase();
    let decodedPath = pathname;
    try { decodedPath = decodeURIComponent(pathname); } catch (_) {}
    const segments = decodedPath.split('/').filter(Boolean).map((s) => s.toLowerCase());
    const isRequestedProfileRoot = Boolean(
      clean && (
        (segments.length === 1 && segments[0] === clean) ||
        (segments.length === 2 && SSR_LOCALE_SEG_RE.test(segments[0]) && segments[1] === clean)
      )
    );
    const hasCdnCgiChallenge = segments.some((seg, i) => seg === 'cdn-cgi' && segments[i + 1] === 'challenge-platform');
    const hasSoftBlockPath = hasCdnCgiChallenge || segments.some((seg) => SSR_SOFT_BLOCK_SEGMENTS.has(seg));
    return {
      isSoftBlock: isAccountsHost || (hasSoftBlockPath && !isRequestedProfileRoot),
      isShowErrorRoot: !isAccountsHost && SSR_SHOW_ERROR_ROOT_RE.test(pathname) && parsed.searchParams.get('show_error') === 'true'
    };
  } catch (_) {
    return { isSoftBlock: false, isShowErrorRoot: false };
  }
}

export function parseSsrIsoTimestamp(rawVal) {
  if (!rawVal) return null;
  const d = new Date(rawVal);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/**
 * Unauthenticated Profile HTML SSR Extractor (strict ZERO_COOKIE).
 */
export async function fetchUserProfileUnauth(username, options = {}) {
  const cleanUser = String(username || '').replace(/^@/, '').trim().toLowerCase();
  if (!cleanUser) return { ok: false, error: 'invalid_username' };
  const dispatcher = options.dispatcher || getDefaultDispatcher();
  const timeoutMs = options.timeoutMs || 10000;
  const decodeText = options.rawText !== true;
  const breakerOpt = options.circuitBreaker !== undefined ? { circuitBreaker: options.circuitBreaker } : {};

  try {
    const url = `https://www.pinterest.com/${encodeURIComponent(cleanUser)}/`;
    const res = await pinterestFetch(url, {
      headers: getStandardPinterestHeaders({
        zone: 'ZERO_COOKIE',
        referer: '',
        extraHeaders: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-User': '?1',
          'upgrade-insecure-requests': '1',
          'Cache-Control': 'no-cache'
        }
      }),
      zone: 'ZERO_COOKIE',
      redirect: 'follow',
      timeoutMs,
      signal: options.signal,
      dispatcher,
      ...breakerOpt
    });

    const { isSoftBlock, isShowErrorRoot } = inspectSsrFinalUrl(res.url, cleanUser);
    if (isSoftBlock) {
      await cancelResponseBody(res);
      return {
        ok: false,
        hardTransient: true,
        transient: true,
        softBlocked: true,
        status: 403,
        httpStatus: res.status || 200,
        error: 'ssr_soft_block_redirect'
      };
    }

    if (!res.ok) {
      await cancelResponseBody(res);
      if (res.status === 404 || res.status === 410) {
        return {
          ok: false,
          notFound: true,
          ssrExplicitNotFound: true,
          status: res.status,
          httpStatus: res.status,
          source: 'ssr_http',
          error: 'user_not_found'
        };
      }
      const status = Number(res.status) || 503;
      return {
        ok: false,
        hardTransient: true,
        transient: true,
        status,
        httpStatus: status,
        rate_limited: status === 429,
        error: `HTTP ${status}`
      };
    }

    if (isShowErrorRoot) {
      await cancelResponseBody(res);
      return {
        ok: false,
        notFound: false,
        ssrShowError: true,
        ssrExplicitNotFound: true,
        ssrMissingUserState: true,
        transient: true,
        status: 200,
        httpStatus: res.status || 200,
        error: 'ssr_show_error_redirect'
      };
    }
    const html = await readBoundedResponseText(res, MAX_CREATOR_SSR_HTML_BYTES);

    let userData = null;
    const initialBoards = [];

    for (const block of extractScriptBlocks(html)) {
      const scriptContent = block.body;
      if (scriptContent.includes('initialReduxState')) {
        try {
          const parsed = JSON.parse(scriptContent);
          const state = parsed.initialReduxState || {};
          const users = state.users;
          if (!userData && users && typeof users === 'object') {
            for (const u of Object.values(users)) {
              if (u && typeof u === 'object' && normalizePinterestUsername(u.username) === cleanUser) {
                userData = u;
                break;
              }
            }
          }
          if (state.boards && typeof state.boards === 'object') {
            for (const b of Object.values(state.boards)) {
              if (b && b.id && !String(b.id).startsWith('-')) {
                const coverImg = sanitizeHttpUrl(
                  b.image_cover_hd_url || b.image_cover_url || b.images?.['736x']?.url || b.images?.['236x']?.url || b.image_thumbnail_url || ''
                ) || null;
                const boardVase = normalizeBoardVase(b.board_vase || [], { decodeText });
                const desc = decodeText ? decodeHtmlEntities(b.description || '') : String(b.description || '');
                const boardCreatedAt = parseSsrIsoTimestamp(b.created_at);
                const sectionCount = parseCleanMetric(b.section_count || 0);

                initialBoards.push({
                  board_id: String(b.id),
                  name: decodeText ? decodeHtmlEntities(b.name || 'Untitled Board') : String(b.name || 'Untitled Board'),
                  url: sanitizeHttpUrl(b.url || '', { pinterestBase: true }),
                  pin_count: parseCleanMetric(b.pin_count || 0, 0, { preserveCeiling: true, cap: 0 }),
                  follower_count: parseCleanMetric(b.follower_count || 0, 0, { preserveCeiling: true, cap: 0 }),
                  board_created_at: boardCreatedAt,
                  created_at: boardCreatedAt,
                  section_count: sectionCount,
                  image_cover_url: coverImg,
                  board_vase: boardVase,
                  description: desc,
                  metadata: {
                    image_cover_url: coverImg,
                    board_vase: boardVase,
                    description: desc,
                    section_count: sectionCount
                  }
                });
              }
            }
          }
        } catch (_) {}
      }
    }

    if (!userData) {
      if (SSR_NOT_FOUND_MARKER_RE.test(html)) {
        return {
          ok: false,
          notFound: false,
          ssrShowError: true,
          ssrExplicitNotFound: true,
          ssrMissingUserState: true,
          transient: true,
          status: 200,
          httpStatus: res.status || 200,
          error: 'ssr_show_error_redirect'
        };
      }
      return {
        ok: false,
        notFound: false,
        ssrExplicitNotFound: false,
        ssrMissingUserState: true,
        transient: true,
        status: 200,
        httpStatus: res.status || 200,
        error: 'ssr_missing_user_state'
      };
    }

    const monthlyViews = parseCleanMetric(userData.profile_views ?? userData.monthly_views ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const monthlyReach = parseCleanMetric(userData.profile_reach ?? userData.monthly_reach ?? userData.reach ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const followerCount = parseCleanMetric(userData.follower_count ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const followingCount = parseCleanMetric(userData.following_count ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const pinCount = parseCleanMetric(userData.pin_count ?? userData.total_pins ?? 0, 0, { preserveCeiling: true, cap: 0 });
    const boardCount = parseCleanMetric(userData.board_count ?? userData.total_boards ?? initialBoards.length, 0, { preserveCeiling: true, cap: 0 });
    const lastPinSaveIso = normalizeUtcTimestampIso(userData.last_pin_save_time);
    const isPartner = userData.is_partner !== undefined ? Boolean(userData.is_partner) : undefined;
    const rawAccountType = typeof userData.account_type === 'string' && userData.account_type.trim() ? userData.account_type.trim().toLowerCase() : null;
    const accountType = rawAccountType || (isPartner === true ? 'business' : (isPartner === false ? 'personal' : undefined));
    const hasBusinessReach = Boolean(monthlyReach > 0 || monthlyViews > 0);

    return {
      ok: true,
      httpStatus: 200,
      username: cleanUser,
      display_name: decodeHtmlEntities(userData.full_name || cleanUser),
      avatar_url: sanitizeHttpUrl(userData.image_xlarge_url || userData.image_large_url || userData.image_medium_url || '') || null,
      bio: decodeHtmlEntities(userData.about || ''),
      website_url: sanitizeDestinationUrl(userData.website_url || userData.domain_url || '') || null,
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
      account_created_at: userData.created_at || null,
      last_pin_save_time: lastPinSaveIso,
      pinterest_id: userData.id ? String(userData.id) : null,
      group_board_count: userData.group_board_count !== undefined ? parseCleanMetric(userData.group_board_count, 0) : undefined,
      domain_verified: userData.domain_verified !== undefined ? Boolean(userData.domain_verified) : undefined,
      is_verified_merchant: userData.is_verified_merchant !== undefined ? Boolean(userData.is_verified_merchant) : undefined,
      is_partner: isPartner,
      account_type: accountType,
      has_business_reach_metrics: hasBusinessReach,
      has_catalog: userData.has_catalog !== undefined ? Boolean(userData.has_catalog) : undefined,
      video_pin_count: userData.video_pin_count !== undefined ? parseCleanMetric(userData.video_pin_count, 0) : undefined,
      story_pin_count: userData.story_pin_count !== undefined ? parseCleanMetric(userData.story_pin_count, 0) : undefined,
      initial_boards: initialBoards
    };
  } catch (err) {
    const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN' || err?.name === 'CircuitBreakerOpenError';
    const status = isBreakerOpen ? 429 : (Number(err?.status) || 503);
    return {
      ok: false,
      hardTransient: true,
      transient: true,
      status,
      httpStatus: status,
      rate_limited: isBreakerOpen || status === 429,
      ...(isBreakerOpen ? { circuitBreakerOpen: true } : {}),
      error: err?.message || 'ssr_fetch_error'
    };
  }
}

/**
 * Unauthenticated Board Page SSR Detail Extractor (strict ZERO_COOKIE, zero inline retries).
 */
export async function fetchBoardDetailUnauth(username, boardSlugOrName, options = {}) {
  const cleanUser = String(username || '').replace(/^@/, '').trim().toLowerCase();
  if (!cleanUser) return { ok: false, error: 'invalid_username' };
  const dispatcher = options.dispatcher || getDefaultDispatcher();
  const decodeText = options.rawText !== true;
  const breakerOpt = options.circuitBreaker !== undefined ? { circuitBreaker: options.circuitBreaker } : {};

  let rawBoard = String(boardSlugOrName || '').trim();
  if (rawBoard.startsWith('http')) {
    try {
      const u = new URL(rawBoard);
      const parts = u.pathname.split('/').filter(Boolean);
      rawBoard = parts[1] || parts[0] || '';
    } catch (_) {}
  }
  const cleanSlug = rawBoard
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]+/gu, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');

  if (!cleanSlug) return { ok: false, error: 'invalid_board_name' };

  const timeoutMs = options.timeoutMs || 10000;
  const url = `https://www.pinterest.com/${encodeURIComponent(cleanUser)}/${encodeURIComponent(cleanSlug)}/`;
  try {
    const res = await pinterestFetch(url, {
      headers: getStandardPinterestHeaders({
        zone: 'ZERO_COOKIE',
        referer: '',
        extraHeaders: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-User': '?1',
          'upgrade-insecure-requests': '1',
          'Cache-Control': 'no-cache'
        }
      }),
      zone: 'ZERO_COOKIE',
      redirect: 'follow',
      timeoutMs,
      signal: options.signal,
      dispatcher,
      ...breakerOpt
    });

    if (!res.ok) {
      await cancelResponseBody(res);
      return { ok: false, status: res.status, rate_limited: res.status === 429, error: `HTTP ${res.status}` };
    }
    const html = await readBoundedResponseText(res, MAX_CREATOR_SSR_HTML_BYTES);

    let targetBoard = null;
    for (const block of extractScriptBlocks(html)) {
      const content = block.body;
      if (content.includes('initialReduxState') && (content.includes('boards') || content.includes('board_vase'))) {
        try {
          const parsed = JSON.parse(content);
          const boards = parsed?.initialReduxState?.boards || {};
          for (const [id, b] of Object.entries(boards)) {
            if (b && (b.id || b.name)) {
              const bSlug = String(b.url || b.name || '').toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
              if ((bSlug && (bSlug.includes(cleanSlug) || cleanSlug.includes(bSlug))) || String(id) === cleanSlug) {
                targetBoard = b;
                break;
              }
            }
          }
          if (targetBoard) break;
        } catch (_) {}
      }
    }

    if (!targetBoard) {
      return { ok: false, status: 404, error: 'board_not_found_in_ssr' };
    }

    const coverImg = sanitizeHttpUrl(
      targetBoard.image_cover_hd_url || targetBoard.image_cover_url || targetBoard.images?.['736x']?.url || targetBoard.images?.['236x']?.url || targetBoard.image_thumbnail_url || ''
    ) || null;
    const boardVase = normalizeBoardVase(targetBoard.board_vase || [], { decodeText });
    const desc = decodeText ? decodeHtmlEntities(targetBoard.description || '') : String(targetBoard.description || '');
    const boardCreatedAt = parseSsrIsoTimestamp(targetBoard.created_at);
    const sectionCount = parseCleanMetric(targetBoard.section_count || 0);

    return {
      ok: true,
      board_id: String(targetBoard.id || ''),
      name: decodeText ? decodeHtmlEntities(targetBoard.name || 'Untitled Board') : String(targetBoard.name || 'Untitled Board'),
      slug: cleanSlug,
      url: sanitizeHttpUrl(targetBoard.url || '', { pinterestBase: true }) || `https://www.pinterest.com/${encodeURIComponent(cleanUser)}/${encodeURIComponent(cleanSlug)}/`,
      pin_count: parseCleanMetric(targetBoard.pin_count || 0, 0, { preserveCeiling: true, cap: 0 }),
      follower_count: parseCleanMetric(targetBoard.follower_count || 0, 0, { preserveCeiling: true, cap: 0 }),
      board_created_at: boardCreatedAt,
      created_at: boardCreatedAt,
      section_count: sectionCount,
      image_cover_url: coverImg,
      board_vase: boardVase,
      description: desc,
      metadata: {
        image_cover_url: coverImg,
        board_vase: boardVase,
        description: desc,
        section_count: sectionCount
      }
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
