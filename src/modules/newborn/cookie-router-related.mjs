/**
 * src/modules/newborn/cookie-router-related.mjs
 *
 * Extracted Zone-A Related Pins (`RelatedPinFeedResource` / `RelatedModulesResource`)
 * header builder and execution helper (`< 210 LOC`).
 * Re-exported cleanly from `src/modules/newborn/cookie-router.mjs`.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { globalPinterestCircuitBreaker } from '../../core/pinterest/client.mjs';
import { globalPinterestAimdController } from '../../core/pinterest/aimd-controller.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { normalizePinterestCookie } from '../../utils.mjs';
import { resolveNewbornRawCookie } from './settings.mjs';
import {
  normalizeHeadersToPlainObject,
  stripAllCookiesFromHeaders,
  buildBaseXhrHeaders,
  persistVaultCookieExpired,
  persistVaultCookieValid,
  extractRetryAfterHeader,
  executeRouterNetworkFetch
} from './cookie-router-ssr.mjs';

export function buildZoneARelatedModulesHeaders({ pinId = '', rawCookie = '', extraHeaders = {} } = {}) {
  const cleanPinId = String(pinId || '').trim();
  const sourceUrl = cleanPinId ? `/pin/${cleanPinId}/` : '/';
  const referer = cleanPinId ? `https://www.pinterest.com/pin/${cleanPinId}/` : 'https://www.pinterest.com/';
  const normalizedExtra = normalizeHeadersToPlainObject(extraHeaders);
  const guestHeaders = stripAllCookiesFromHeaders(
    buildBaseXhrHeaders({
      sourceUrl,
      handler: 'www/pin/[id].js',
      referer,
      extraHeaders: {
        Origin: 'https://www.pinterest.com',
        'Screen-Dpr': '1',
        ...normalizedExtra
      }
    })
  );

  const authCookie = normalizePinterestCookie(rawCookie, { authFlag: 1 });
  const usedAuthCookie = Boolean(authCookie && authCookie.includes('_auth=1'));
  const headers = usedAuthCookie
    ? { ...guestHeaders, Cookie: authCookie }
    : { ...guestHeaders };

  return { headers, guestHeaders, usedAuthCookie };
}

const relatedModules412Counts = new Map();

export async function fetchRelatedModulesWithZoneA(url, options = {}) {
  const {
    pinId = '',
    sql = null,
    env = null,
    workspaceId = null,
    rawCookie = undefined,
    cookieSource = '',
    fetchImpl = undefined,
    dispatcher = undefined,
    timeoutMs = 8000,
    signal: externalSignal = null,
    extraHeaders = {},
    circuitBreaker = undefined,
    breaker = undefined,
    skipCircuitBreaker = false,
    allowGuestFallback = true,
    aimdController = globalPinterestAimdController
  } = options;

  const activeBreaker = circuitBreaker !== undefined
    ? circuitBreaker
    : (breaker !== undefined ? breaker : globalPinterestCircuitBreaker);

  let resolvedCookie = '';
  let resolvedCookieSource = typeof cookieSource === 'string' ? cookieSource.trim() : '';
  if (typeof rawCookie === 'string') {
    resolvedCookie = rawCookie.trim();
  } else {
    const resolved = await resolveNewbornRawCookie(sql, env || {}, { workspaceId });
    resolvedCookie = resolved?.rawCookie || '';
    if (!resolvedCookieSource && resolved?.source) {
      resolvedCookieSource = String(resolved.source);
    }
  }

  const { headers, guestHeaders, usedAuthCookie } = buildZoneARelatedModulesHeaders({
    pinId,
    rawCookie: resolvedCookie,
    extraHeaders
  });

  const isStrictAuthOnly = /RelatedPinFeedResource\/+get/i.test(String(url || ''));
  const effectiveAllowGuestFallback = isStrictAuthOnly ? false : Boolean(allowGuestFallback);

  if (!usedAuthCookie && !effectiveAllowGuestFallback) {
    return {
      ok: false,
      status: 412,
      usedAuthCookie: false,
      usedGuestFallback: false,
      skippedAuthOnly: true,
      authRequired: true,
      retryAfter: null,
      breakerRecorded: false,
      data: null,
      error: 'NO_AUTH_COOKIE_CONFIGURED'
    };
  }

  const wid = parseStrictPositiveInt(workspaceId);
  const execOnce = (reqHeaders) => executeRouterNetworkFetch({
    url,
    headers: reqHeaders,
    timeoutMs,
    externalSignal,
    activeBreaker,
    skipCircuitBreaker,
    aimdController,
    dispatcher,
    fetchImpl,
    sql,
    workspaceId: wid,
    cookieSource: resolvedCookieSource
  });

  const firstRes = await execOnce(headers);
  const firstRetryAfter = extractRetryAfterHeader(firstRes);

  if (usedAuthCookie && (firstRes.status === 412 || firstRes.status === 401)) {
    if (firstRes.body && !firstRes.bodyUsed) await firstRes.body.cancel().catch(() => {});
    if (firstRes.status === 401) {
      if (wid) relatedModules412Counts.delete(wid);
      await persistVaultCookieExpired(sql, wid, resolvedCookieSource, 'HTTP 401 session expired');
    } else if (wid) {
      const next412 = (relatedModules412Counts.get(wid) || 0) + 1;
      relatedModules412Counts.set(wid, next412);
      if (next412 >= 3) {
        relatedModules412Counts.delete(wid);
        await persistVaultCookieExpired(sql, wid, resolvedCookieSource, 'HTTP 412 login required (3 consecutive)');
      }
    }

    if (!effectiveAllowGuestFallback) {
      return {
        ok: false,
        status: firstRes.status,
        usedAuthCookie: true,
        usedGuestFallback: false,
        skippedAuthOnly: true,
        authRequired: true,
        retryAfter: firstRetryAfter,
        breakerRecorded: false,
        data: null,
        error: redactSecrets(`RelatedPinFeedResource HTTP ${firstRes.status} (auth required)`)
      };
    }

    const retryRes = await execOnce(guestHeaders);
    const retryRetryAfter = extractRetryAfterHeader(retryRes);
    if (!retryRes.ok) {
      if (retryRes.body && !retryRes.bodyUsed) await retryRes.body.cancel().catch(() => {});
      return {
        ok: false,
        status: retryRes.status,
        usedAuthCookie: false,
        usedGuestFallback: true,
        authRequired: retryRes.status === 412 || retryRes.status === 401,
        retryAfter: retryRetryAfter,
        breakerRecorded: true,
        data: null,
        error: redactSecrets(`RelatedModulesResource HTTP ${retryRes.status} after guest fallback`)
      };
    }
    return {
      ok: true,
      status: retryRes.status,
      usedAuthCookie: false,
      usedGuestFallback: true,
      authRequired: false,
      retryAfter: retryRetryAfter,
      breakerRecorded: true,
      data: await retryRes.json()
    };
  }

  if (!firstRes.ok) {
    if (firstRes.body && !firstRes.bodyUsed) await firstRes.body.cancel().catch(() => {});
    return {
      ok: false,
      status: firstRes.status,
      usedAuthCookie,
      usedGuestFallback: false,
      authRequired: firstRes.status === 412 || firstRes.status === 401,
      retryAfter: firstRetryAfter,
      breakerRecorded: true,
      data: null,
      error: redactSecrets(`RelatedModulesResource HTTP ${firstRes.status}`)
    };
  }

  if (usedAuthCookie) {
    if (wid) relatedModules412Counts.delete(wid);
    await persistVaultCookieValid(sql, wid, resolvedCookieSource);
  }

  return {
    ok: true,
    status: firstRes.status,
    usedAuthCookie,
    usedGuestFallback: false,
    authRequired: false,
    retryAfter: firstRetryAfter,
    breakerRecorded: true,
    data: await firstRes.json()
  };
}
