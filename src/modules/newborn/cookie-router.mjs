/**
 * src/modules/newborn/cookie-router.mjs
 *
 * Two-Zone Pinterest 2026 Cookie Router (`< 500 LOC`).
 * - ZONE_AUTH_SESSION (`_auth=1`): RelatedModulesResource, BaseSearchResource (`pins`),
 *   BoardContentRecommendationResource, BestPinsFeedAltResource, SearchTabResource, UserHomefeedResource.
 * - ZONE_ZERO_COOKIE (strictly strips `cookie` & `x-csrftoken` case-insensitively):
 *   PinResource, widgets.pinterest.com/v3/pidgets/*, UserResource, UserActivityPinsResource,
 *   BoardsResource, BoardFeedResource, BoardSectionsResource, AdvancedTypeaheadResource,
 *   BaseSearchResource (`boards`), InterestResource, trends.pinterest.com/*, SSR HTML.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import {
  PINTEREST_PAGE_HEADERS,
  globalPinterestCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker
} from '../../core/pinterest/client.mjs';
import { isBaseSearchBoardsUrl, parseRetryAfterSeconds } from '../../core/pinterest/client-transport.mjs';
import { buildTrendsApiHeaders } from '../../core/pinterest/trends-client.mjs';
import { globalPinterestAimdController } from '../../core/pinterest/aimd-controller.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { getWorkspaceAuthGuardState } from '../workspaces/auth-session-guard.mjs';
import { normalizePinterestCookie } from '../../utils.mjs';
import {
  normalizeHeadersToPlainObject,
  stripAllCookiesFromHeaders,
  buildBaseXhrHeaders,
  persistVaultCookieExpired,
  persistVaultCookieValid,
  extractRetryAfterHeader,
  executeRouterNetworkFetch,
  extractPwsInitialProps,
  collectPinsFromSsrTree
} from './cookie-router-ssr.mjs';
import {
  buildZoneARelatedModulesHeaders,
  fetchRelatedModulesWithZoneA
} from './cookie-router-related.mjs';

export {
  normalizeHeadersToPlainObject,
  stripAllCookiesFromHeaders,
  extractPwsInitialProps,
  collectPinsFromSsrTree,
  buildZoneARelatedModulesHeaders,
  fetchRelatedModulesWithZoneA
};

export const COOKIE_ZONES = Object.freeze({
  AUTH_SESSION: 'auth_session',
  ZERO_COOKIE: 'zero_cookie'
});

const STRICT_ZERO = Object.freeze({ zone: COOKIE_ZONES.ZERO_COOKIE, strictZeroCookie: true });

export const ENDPOINT_BOUNDARY_RULES = Object.freeze({
  related_pin_feed: { zone: COOKIE_ZONES.AUTH_SESSION, allowGuestRetry: false, requiresAuthCookie: true },
  related_modules: { zone: COOKIE_ZONES.AUTH_SESSION, allowGuestRetry: false, requiresAuthCookie: true },
  search_pins: { zone: COOKIE_ZONES.AUTH_SESSION, allowGuestRetry: true, requiresAuthCookie: false },
  board_more_ideas: { zone: COOKIE_ZONES.AUTH_SESSION, allowGuestRetry: false, requiresAuthCookie: true },
  best_pins_ideas: { zone: COOKIE_ZONES.AUTH_SESSION, allowGuestRetry: false, requiresAuthCookie: false },
  search_tab_ideas: { zone: COOKIE_ZONES.AUTH_SESSION, allowGuestRetry: false, requiresAuthCookie: false },
  home_feed: { zone: COOKIE_ZONES.AUTH_SESSION, allowGuestRetry: false, requiresAuthCookie: true },
  pin_resource: STRICT_ZERO,
  pidgets: STRICT_ZERO,
  user_resource: STRICT_ZERO,
  user_activity_pins: STRICT_ZERO,
  boards_resource: STRICT_ZERO,
  board_feed: STRICT_ZERO,
  board_sections: STRICT_ZERO,
  advanced_typeahead: STRICT_ZERO,
  search_boards: STRICT_ZERO,
  interest_resource: STRICT_ZERO,
  trends_api: { zone: COOKIE_ZONES.ZERO_COOKIE, strictZeroCookie: true, extraHeaders: { 'x-new-site': 'true' } },
  ssr_page_zero_cookie: STRICT_ZERO
});

const TRENDS_HOST_RE = /^https?:\/\/trends\.pinterest\.com(?:\/|\?|#|$)/i;
const PUBLIC_SSR_HTML_URL_RE = /^https?:\/\/(?!api\.|widgets\.)(?:[a-z0-9-]+\.)?pinterest\.[a-z.]+\/+(?!\/|resource(?:\/|$)|api(?:\/|$)|v1(?:\/|$)|v3(?:\/|$)|_)/i;
const AUTH_GUARD_TTL_MS = 15_000;

const STRICT_ZERO_COOKIE_URL_PATTERNS = Object.freeze([
  /PinResource\/+get/i,
  /widgets\.pinterest\.com\/+v3\/+pidgets/i,
  /UserActivityPinsResource\/+get/i,
  /UserResource\/+get/i,
  /BoardSectionsResource\/+get/i,
  /BoardsResource\/+get/i,
  /\/+resource\/+BoardResource\/+get\b/i,
  /BoardFeedResource\/+get/i,
  /AdvancedTypeaheadResource\/+get/i,
  /InterestResource\/+get/i,
  /api\.pinterest\.com\/+url_shortener\//i,
  /\/+v1\/+urls\/+count\.json\b/i,
  /\.rss(?:\?|#|$)/i,
  TRENDS_HOST_RE,
  /^https?:\/\/(?:[a-z0-9-]+\.)?pinterest\.[a-z.]+\/+pin\/+\d+\/*(?:\?|#|$)/i,
  PUBLIC_SSR_HTML_URL_RE
]);

export function resolveUrlCookieZone(urlStr, endpointHint = '') {
  const u = String(urlStr || '');
  if (TRENDS_HOST_RE.test(u)) return ENDPOINT_BOUNDARY_RULES.trends_api;
  if (/PinResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.pin_resource;
  if (/widgets\.pinterest\.com\/+v3\/+pidgets/i.test(u)) return ENDPOINT_BOUNDARY_RULES.pidgets;
  if (/UserActivityPinsResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.user_activity_pins;
  if (/UserResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.user_resource;
  if (/BoardSectionsResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.board_sections;
  if (/BoardsResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.boards_resource;
  if (/\/+resource\/+BoardResource\/+get\b/i.test(u)) return ENDPOINT_BOUNDARY_RULES.board_feed;
  if (/BoardFeedResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.board_feed;
  if (/AdvancedTypeaheadResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.advanced_typeahead;
  if (/InterestResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.interest_resource;
  if (STRICT_ZERO_COOKIE_URL_PATTERNS.some((re) => re.test(u))) return ENDPOINT_BOUNDARY_RULES.ssr_page_zero_cookie;
  if (isBaseSearchBoardsUrl(u)) return ENDPOINT_BOUNDARY_RULES.search_boards;

  if (endpointHint && ENDPOINT_BOUNDARY_RULES[endpointHint]) {
    return ENDPOINT_BOUNDARY_RULES[endpointHint];
  }
  if (/BaseSearchResource\/+get/i.test(u)) {
    return ENDPOINT_BOUNDARY_RULES.search_pins;
  }
  if (/RelatedPinFeedResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.related_pin_feed;
  if (/RelatedModulesResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.related_modules;
  if (/BestPinsFeedAltResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.best_pins_ideas;
  if (/SearchTabResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.search_tab_ideas;
  if (/UserHomefeedResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.home_feed;
  if (/BoardContentRecommendationResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.board_more_ideas;
  return ENDPOINT_BOUNDARY_RULES.ssr_page_zero_cookie;
}

export class NewbornCookieRouter {
  constructor(options = {}) {
    const rawCookie = typeof options.rawCookie === 'string' ? options.rawCookie.trim() : '';
    this.authCookieHeader = normalizePinterestCookie(rawCookie, { authFlag: 1 });
    this.hasInitialAuthCookie = Boolean(this.authCookieHeader && this.authCookieHeader.includes('_auth=1'));
    this.authDegraded = false;
    this.degradedReason = null;
    this.consecutive412Count = 0;
    this.sql = typeof options.sql === 'function' ? options.sql : null;
    this.workspaceId = parseStrictPositiveInt(options.workspaceId);
    this.cookieSource = typeof options.cookieSource === 'string' ? options.cookieSource.trim() : '';
    this._cookieExpiredPersisted = false;
    this._cookieValidatedPersisted = false;
    this._authGuardCheckedAt = 0;
    this._authCooldownUntilMs = 0;
    this.discoveryBreaker = options.discoveryBreaker !== undefined
      ? options.discoveryBreaker
      : (options.circuitBreaker !== undefined ? options.circuitBreaker : globalPinterestCircuitBreaker);
    this.pidgetsBreaker = options.pidgetsBreaker !== undefined ? options.pidgetsBreaker : globalPidgetsCircuitBreaker;
    this.trendsBreaker = options.trendsBreaker !== undefined ? options.trendsBreaker : globalTrendsCircuitBreaker;
    this.apiBreaker = options.apiBreaker !== undefined ? options.apiBreaker : globalPinterestApiCircuitBreaker;
    this.circuitBreaker = this.discoveryBreaker;
    this.dispatcher = options.dispatcher !== undefined ? options.dispatcher : undefined;
    this._explicitFetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : undefined;
    this.fetchImpl = this._explicitFetchImpl || globalThis.fetch;
    this.aimdController = options.aimdController !== undefined ? options.aimdController : globalPinterestAimdController;
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 8000;
    this.telemetry = {
      authZoneRequests: 0,
      zeroCookieZoneRequests: 0,
      http412Fallbacks: 0,
      http401Fallbacks: 0,
      guestRetriesSucceeded: 0,
      skippedAuthOnlyEndpoints: 0
    };
  }

  _selectBreaker(url, endpointRule = null) {
    if (endpointRule === ENDPOINT_BOUNDARY_RULES.pidgets) return this.pidgetsBreaker;
    if (endpointRule === ENDPOINT_BOUNDARY_RULES.trends_api) return this.trendsBreaker;
    try {
      const host = new URL(String(url || '')).hostname.toLowerCase();
      if (host === 'widgets.pinterest.com' || host.startsWith('widgets.')) return this.pidgetsBreaker;
      if (host === 'trends.pinterest.com' || host.startsWith('trends.')) return this.trendsBreaker;
      if (host === 'api.pinterest.com' || host.startsWith('api.')) return this.apiBreaker;
    } catch (_) {
      const raw = String(url || '').toLowerCase();
      if (raw.includes('widgets.pinterest.com')) return this.pidgetsBreaker;
      if (raw.includes('trends.pinterest.com')) return this.trendsBreaker;
      if (raw.includes('api.pinterest.com')) return this.apiBreaker;
    }
    return this.discoveryBreaker;
  }

  get canUseAuthSession() { return this.hasInitialAuthCookie && !this.authDegraded; }
  get effectiveMode() {
    if (!this.hasInitialAuthCookie) return 'guest_only';
    return this.authDegraded ? 'guest_fallback_412' : 'auth_two_zone';
  }
  getRedactedTelemetry() {
    return {
      mode: this.effectiveMode,
      has_auth_cookie: this.hasInitialAuthCookie,
      auth_degraded: this.authDegraded,
      degraded_reason: this.degradedReason,
      ...this.telemetry
    };
  }

  async _checkSharedAuthGuard() {
    if (!this.canUseAuthSession || !this.sql || !this.workspaceId || !this.cookieSource.startsWith('workspace:')) {
      return { blocked: false, status: 412, reason: null };
    }
    const now = Date.now();
    if (this._authCooldownUntilMs > now) {
      return { blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE' };
    }
    if (this._authGuardCheckedAt > 0 && (now - this._authGuardCheckedAt) < AUTH_GUARD_TTL_MS) {
      return { blocked: false, status: 412, reason: null };
    }
    this._authGuardCheckedAt = now;
    try {
      const state = await getWorkspaceAuthGuardState(this.sql, this.workspaceId, { nowMs: now });
      if (!state?.rowFound) return { blocked: false, status: 412, reason: null };
      if (state.cookieHealth === 'expired' || state.cookieHealth === 'missing' || state.cookieHealth === 'decrypt_failed') {
        this.authDegraded = true;
        this.degradedReason = 'VAULT_EXPIRED';
        return { blocked: true, status: 412, reason: 'AUTH_SESSION_EXPIRED_412' };
      }
      if (state.cooldownActive) {
        const parsedMs = state.cooldownUntil ? Date.parse(state.cooldownUntil) : 0;
        this._authCooldownUntilMs = Number.isFinite(parsedMs) && parsedMs > now
          ? parsedMs
          : now + (Math.max(15, Number(state.cooldownRemainingSec || 180)) * 1000);
        return { blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE' };
      }
    } catch (_) {
      return { blocked: false, status: 412, reason: null };
    }
    return { blocked: false, status: 412, reason: null };
  }

  async _executeRawFetch(url, headers, { method = 'GET', body = undefined, timeoutMs, signal: externalSignal, skipCircuitBreaker = false, endpointRule = null } = {}) {
    return executeRouterNetworkFetch({
      url,
      headers,
      method,
      body,
      timeoutMs: timeoutMs || this.timeoutMs,
      externalSignal,
      activeBreaker: this._selectBreaker(url, endpointRule),
      skipCircuitBreaker,
      aimdController: this.aimdController,
      dispatcher: this.dispatcher,
      fetchImpl: this._explicitFetchImpl,
      sql: this.sql,
      workspaceId: this.workspaceId,
      cookieSource: this.cookieSource
    });
  }

  async requestJson(url, options = {}) {
    const {
      endpointKey = '', sourceUrl = '/', handler = 'www/index.js', referer = null,
      extraHeaders = {}, isDocumentHtml = false, timeoutMs = this.timeoutMs, signal = null,
      method = 'GET', body = undefined
    } = options;

    const rule = resolveUrlCookieZone(url, endpointKey);
    const normalizedExtra = normalizeHeadersToPlainObject(extraHeaders);
    const baseHeaders = isDocumentHtml
      ? { ...PINTEREST_PAGE_HEADERS, ...(referer ? { Referer: referer } : {}), ...normalizedExtra }
      : (rule === ENDPOINT_BOUNDARY_RULES.trends_api
        ? buildTrendsApiHeaders({ ...(rule.extraHeaders || {}), ...normalizedExtra })
        : buildBaseXhrHeaders({ sourceUrl, handler, referer, extraHeaders: { ...(rule.extraHeaders || {}), ...normalizedExtra } }));

    const fail = (status, zone, usedAuthCookie, extra = {}) => ({
      ok: false, status, zone, usedAuthCookie, retryAfter: null, breakerRecorded: true, data: null, error: `HTTP_${status}`, ...extra
    });
    const okResp = async (res, zone, usedAuthCookie, extra = {}) => ({
      ok: true, status: res.status, zone, usedAuthCookie, retryAfter: extractRetryAfterHeader(res),
      breakerRecorded: true, data: isDocumentHtml ? await res.text() : await res.json(), ...extra
    });

    // ZONE 2: STRICT ZERO-COOKIE (strips `cookie` & `x-csrftoken` case-insensitively)
    if (rule.zone === COOKIE_ZONES.ZERO_COOKIE) {
      const zeroHeaders = stripAllCookiesFromHeaders(baseHeaders);
      this.telemetry.zeroCookieZoneRequests++;
      const res = await this._executeRawFetch(url, zeroHeaders, { method, body, timeoutMs, signal, endpointRule: rule });
      if (!res.ok) {
        if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
        return fail(res.status, COOKIE_ZONES.ZERO_COOKIE, false, { retryAfter: extractRetryAfterHeader(res) });
      }
      return await okResp(res, COOKIE_ZONES.ZERO_COOKIE, false);
    }

    // ZONE 1: AUTH SESSION (`_auth=1`) WITH GRACEFUL FALLBACK & SHARED PG16 GUARD
    const authGuard = await this._checkSharedAuthGuard();
    if (!this.canUseAuthSession || authGuard.blocked) {
      if (rule.requiresAuthCookie && !rule.allowGuestRetry) {
        this.telemetry.skippedAuthOnlyEndpoints++;
        return fail(authGuard.blocked ? authGuard.status : 412, COOKIE_ZONES.AUTH_SESSION, false, {
          skippedAuthOnly: true, authRequiredFallback: true, breakerRecorded: false,
          error: authGuard.reason || (this.authDegraded ? 'AUTH_SESSION_EXPIRED_412' : 'NO_AUTH_COOKIE_CONFIGURED')
        });
      }
      this.telemetry.zeroCookieZoneRequests++;
      const guestRes = await this._executeRawFetch(url, stripAllCookiesFromHeaders(baseHeaders), { method, body, timeoutMs, signal, endpointRule: rule });
      const guestRetryAfter = extractRetryAfterHeader(guestRes);
      if (guestRes.status === 412 || guestRes.status === 401) {
        if (guestRes.body && !guestRes.bodyUsed) await guestRes.body.cancel().catch(() => {});
        this.telemetry.http412Fallbacks++;
        return fail(guestRes.status, COOKIE_ZONES.ZERO_COOKIE, false, { authRequiredFallback: true, retryAfter: guestRetryAfter });
      }
      if (!guestRes.ok) {
        if (guestRes.body && !guestRes.bodyUsed) await guestRes.body.cancel().catch(() => {});
        return fail(guestRes.status, COOKIE_ZONES.ZERO_COOKIE, false, { retryAfter: guestRetryAfter });
      }
      return await okResp(guestRes, COOKIE_ZONES.ZERO_COOKIE, false, { fallbackFromAuth: true });
    }

    const authHeaders = { ...stripAllCookiesFromHeaders(baseHeaders), Cookie: this.authCookieHeader };
    this.telemetry.authZoneRequests++;
    const res = await this._executeRawFetch(url, authHeaders, { method, body, timeoutMs, signal, endpointRule: rule });
    const retryAfter = extractRetryAfterHeader(res);

    if (res.status === 412 || res.status === 401) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      if (res.status === 401) {
        this.authDegraded = true;
        this.degradedReason = 'HTTP_401';
        this.telemetry.http401Fallbacks++;
        if (!this._cookieExpiredPersisted) {
          this._cookieExpiredPersisted = true;
          await persistVaultCookieExpired(this.sql, this.workspaceId, this.cookieSource, 'HTTP 401 session expired');
        }
      } else {
        this.consecutive412Count = (this.consecutive412Count || 0) + 1;
        this.telemetry.http412Fallbacks++;
        if (this.consecutive412Count >= 3) {
          this.authDegraded = true;
          this.degradedReason = 'HTTP_412';
          if (!this._cookieExpiredPersisted) {
            this._cookieExpiredPersisted = true;
            await persistVaultCookieExpired(this.sql, this.workspaceId, this.cookieSource, 'HTTP 412 login required (3 consecutive)');
          }
        }
      }
      if (rule.allowGuestRetry) {
        this.telemetry.zeroCookieZoneRequests++;
        const retryRes = await this._executeRawFetch(url, stripAllCookiesFromHeaders(baseHeaders), { method, body, timeoutMs, signal, endpointRule: rule });
        if (retryRes.ok) {
          this.telemetry.guestRetriesSucceeded++;
          return await okResp(retryRes, COOKIE_ZONES.ZERO_COOKIE, false, { fallbackFromAuth: true });
        }
        if (retryRes.body && !retryRes.bodyUsed) await retryRes.body.cancel().catch(() => {});
      }
      return fail(res.status, COOKIE_ZONES.AUTH_SESSION, true, {
        authRequiredFallback: true, retryAfter,
        error: redactSecrets(`Session cookie rejected with HTTP ${res.status}${this.authDegraded ? '; degraded to guest surfaces.' : ' (transient).'}`)
      });
    }

    if (!res.ok) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      if (res.status === 429 || res.status === 403) {
        this._authCooldownUntilMs = Date.now() + (parseRetryAfterSeconds(retryAfter, 180) * 1000);
      }
      return fail(res.status, COOKIE_ZONES.AUTH_SESSION, true, { retryAfter });
    }

    this.consecutive412Count = 0;
    if (!this._cookieValidatedPersisted) {
      this._cookieValidatedPersisted = true;
      await persistVaultCookieValid(this.sql, this.workspaceId, this.cookieSource);
    }
    return await okResp(res, COOKIE_ZONES.AUTH_SESSION, true);
  }
}
