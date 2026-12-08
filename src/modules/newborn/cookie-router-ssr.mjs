/**
 * src/modules/newborn/cookie-router-ssr.mjs
 *
 * Extracted SSR __PWS_INITIAL_PROPS__ extractors, shared cookie-header helpers,
 * and Zone-A RelatedModulesResource execution helper (`< 500 LOC`).
 * Re-exported cleanly from `src/modules/newborn/cookie-router.mjs`.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import {
  CANONICAL_FINGERPRINT,
  CircuitBreakerOpenError,
  globalPinterestCircuitBreaker,
  resolveDispatcherAndFetch
} from '../../core/pinterest/client.mjs';
import {
  normalizeHeadersToPlainObject as canonicalNormalizeHeadersToPlainObject,
  isTimeoutError
} from '../../core/pinterest/client-transport.mjs';
import { globalPinterestAimdController } from '../../core/pinterest/aimd-controller.mjs';
import { extractRelayCompletedPayloads } from '../../core/pinterest/pin-html-extractor.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { normalizePinterestCookie } from '../../utils.mjs';
import { resolveNewbornRawCookie } from './settings.mjs';

export const normalizeHeadersToPlainObject = (headers) =>
  canonicalNormalizeHeadersToPlainObject(headers, { skipNullValues: true, stringifyPlainValues: true });

/**
 * Deletes every `cookie` and `x-csrftoken` header key (case-insensitive)
 * to guarantee strict zero-cookie, zero-CSRF execution on `ZERO_COOKIE` endpoints.
 */
export function stripAllCookiesFromHeaders(headers = {}) {
  const clean = normalizeHeadersToPlainObject(headers);
  for (const key of Object.keys(clean)) {
    const lower = key.toLowerCase();
    if (lower === 'cookie' || lower === 'x-csrftoken') {
      delete clean[key];
    }
  }
  return clean;
}

export function buildBaseXhrHeaders({ sourceUrl = '/', handler = 'www/index.js', referer = null, extraHeaders = {} } = {}) {
  const cleanSource = sourceUrl.startsWith('/') ? sourceUrl : `/${sourceUrl}`;
  const normalizedExtra = normalizeHeadersToPlainObject(extraHeaders);
  return {
    'User-Agent': CANONICAL_FINGERPRINT.USER_AGENT,
    'X-App-Version': CANONICAL_FINGERPRINT.APP_VERSION,
    'Accept': 'application/json, text/javascript, */*, q=0.01',
    'Accept-Language': 'en-US,en;q=0.9',
    'X-Requested-With': 'XMLHttpRequest',
    'X-Pinterest-AppState': 'active',
    'X-Pinterest-PWS-Handler': handler,
    'X-Pinterest-Source-Url': cleanSource,
    'Referer': referer || `https://www.pinterest.com${cleanSource}`,
    'Sec-Ch-Ua': `"Google Chrome";v="${CANONICAL_FINGERPRINT.CHROME_MAJOR}", "Chromium";v="${CANONICAL_FINGERPRINT.CHROME_MAJOR}", "Not_A Brand";v="24"`,
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    'priority': 'u=0, i',
    ...normalizedExtra
  };
}

function buildTimeoutSignal(timeoutMs = 8000, externalSignal = null) {
  if (typeof AbortSignal?.timeout === 'function') {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    if (!externalSignal) return { signal: timeoutSignal, cleanup() {} };
    if (typeof AbortSignal?.any === 'function') {
      return { signal: AbortSignal.any([externalSignal, timeoutSignal]), cleanup() {} };
    }
  }
  const controller = new AbortController();
  const fallbackTimer = setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), timeoutMs);
  if (typeof fallbackTimer.unref === 'function') fallbackTimer.unref();
  let abortListener = null;
  if (externalSignal) {
    abortListener = () => controller.abort(externalSignal.reason);
    externalSignal.addEventListener('abort', abortListener, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(fallbackTimer);
      if (externalSignal && abortListener) externalSignal.removeEventListener('abort', abortListener);
    }
  };
}

function isVaultCookieSource(cookieSource = '') {
  const src = String(cookieSource || '').trim();
  return !src || src.startsWith('workspace:');
}

export async function persistVaultCookieExpired(sql, workspaceId, cookieSource, errMsg) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !wid || !isVaultCookieSource(cookieSource)) return;
  const safeErr = redactSecrets(String(errMsg || 'Session cookie expired')).slice(0, 128);
  try {
    await sql`
      UPDATE workspace_settings
      SET cookie_health = 'expired',
          cookie_checked_at = NOW(),
          cookie_last_error = ${safeErr},
          updated_at = NOW()
      WHERE workspace_id = ${wid};
    `;
  } catch (dbErr) {
    console.warn(`[cookie-router] Failed to persist expired cookie_health for workspace ${wid}:`, redactSecrets(dbErr?.message || String(dbErr)));
  }
}

export async function persistVaultCookieValid(sql, workspaceId, cookieSource) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !wid || !isVaultCookieSource(cookieSource)) return;
  try {
    await sql`
      UPDATE workspace_settings
      SET cookie_health = 'valid',
          cookie_checked_at = NOW(),
          cookie_last_error = NULL,
          updated_at = NOW()
      WHERE workspace_id = ${wid}
        AND cookie_health = 'untested';
    `;
  } catch (dbErr) {
    console.warn(`[cookie-router] Failed to persist valid cookie_health for workspace ${wid}:`, redactSecrets(dbErr?.message || String(dbErr)));
  }
}

export function extractRetryAfterHeader(res) {
  return res?.headers?.get?.('retry-after') ?? null;
}

/**
 * Shared Two-Zone Cookie Router network fetch executor with non-mutating `isOpen()` pre-check,
 * AIMD concurrency gating, RAII `HALF_OPEN` probe settlement, and timeout classification.
 */
export async function executeRouterNetworkFetch({
  url, headers, method = 'GET', body = undefined, timeoutMs = 8000, externalSignal = null,
  activeBreaker = null, skipCircuitBreaker = false, aimdController = null,
  dispatcher = undefined, fetchImpl = undefined
}) {
  if (externalSignal?.aborted) {
    throw externalSignal.reason || new DOMException('The operation was aborted.', 'AbortError');
  }
  if (!skipCircuitBreaker && activeBreaker && typeof activeBreaker.isOpen === 'function' && activeBreaker.isOpen()) {
    throw new CircuitBreakerOpenError(undefined, { host: activeBreaker.host });
  }

  const execNetwork = async () => {
    if (externalSignal?.aborted) {
      throw externalSignal.reason || new DOMException('The operation was aborted.', 'AbortError');
    }
    if (!skipCircuitBreaker && activeBreaker && typeof activeBreaker.canExecute === 'function' && !activeBreaker.canExecute()) {
      throw new CircuitBreakerOpenError(undefined, { host: activeBreaker.host });
    }

    let probeSettled = false;
    const { signal, cleanup } = buildTimeoutSignal(timeoutMs, externalSignal);
    const { fetchFn, effectiveDispatcher } = resolveDispatcherAndFetch(url, { dispatcher, fetchImpl });
    const startedAt = Date.now();

    try {
      const res = await fetchFn(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal,
        ...(effectiveDispatcher ? { dispatcher: effectiveDispatcher } : {})
      });
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      const retryAfter = extractRetryAfterHeader(res);
      probeSettled = true;
      if (res.status === 412 || res.status === 401) {
        activeBreaker?.releaseProbe?.();
      } else if (res.status === 429 || res.status === 403 || res.status >= 500) {
        activeBreaker?.recordFailure?.(res.status, null, retryAfter);
        aimdController?.recordFailure?.(url, res.status);
      } else if (res.status >= 200 && res.status < 300) {
        activeBreaker?.recordSuccess?.();
        aimdController?.recordSuccess?.(url, elapsedMs, res.status);
      } else if (res.status === 404) {
        activeBreaker?.recordSuccess?.();
      } else {
        activeBreaker?.releaseProbe?.();
      }
      return res;
    } catch (err) {
      probeSettled = true;
      if (externalSignal?.aborted) {
        activeBreaker?.releaseProbe?.();
        throw err;
      }
      if (isTimeoutError(err)) {
        aimdController?.recordFailure?.(url, 'TIMEOUT');
      }
      if (err?.name === 'AbortError') {
        activeBreaker?.releaseProbe?.();
      } else {
        activeBreaker?.recordFailure?.(null, err);
      }
      throw err;
    } finally {
      if (!probeSettled) activeBreaker?.releaseProbe?.();
      cleanup();
    }
  };

  return aimdController
    ? await aimdController.run(url, execNetwork, externalSignal)
    : await execNetwork();
}

export function extractPwsInitialProps(rawHtml) {
  if (!rawHtml || typeof rawHtml !== 'string') return null;
  const html = rawHtml.length > 4_000_000 ? rawHtml.slice(0, 4_000_000) : rawHtml;

  const initialPropsMatch = html.match(/<script[^>]*\bid=["']__PWS_INITIAL_PROPS__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (initialPropsMatch && initialPropsMatch[1]) {
    try { return JSON.parse(initialPropsMatch[1]); } catch (_) {}
  }

  const pwsDataMatch = html.match(/<script[^>]*\bid=["']__PWS_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (pwsDataMatch && pwsDataMatch[1]) {
    try { return JSON.parse(pwsDataMatch[1]); } catch (_) {}
  }

  const relayPayloads = extractRelayCompletedPayloads(html);
  if (relayPayloads.length > 0) {
    return { relayPayloads };
  }
  return null;
}

export function collectPinsFromSsrTree(rootNode, maxPins = 200) {
  const collected = new Map();
  if (!rootNode || typeof rootNode !== 'object') return [];

  const visit = (node, depth) => {
    if (depth > 18 || !node || typeof node !== 'object' || collected.size >= maxPins) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, depth + 1);
        if (collected.size >= maxPins) break;
      }
      return;
    }

    const rawId = node.id ?? node.entityId ?? node.pin_id ?? null;
    const idStr = rawId !== null && rawId !== undefined ? String(rawId).trim() : '';
    const hasValidPinStructure = Boolean(
      (node.images && typeof node.images === 'object') ||
      node.imageSpec_736x ||
      node.image_large_url ||
      node.repin_count !== undefined ||
      node.aggregated_pin_data ||
      node.pinner ||
      node.pin_join ||
      node.created_at
    );
    const looksLikePin = Boolean(
      /^\d{10,25}$/.test(idStr) &&
      node.type === 'pin' &&
      !node.is_promoted &&
      hasValidPinStructure
    );

    if (looksLikePin && !collected.has(idStr)) {
      collected.set(idStr, { ...node, id: idStr });
    }

    for (const key of Object.keys(node)) {
      if (key === 'story_pin_data' || key === 'carousel_data') continue;
      visit(node[key], depth + 1);
      if (collected.size >= maxPins) break;
    }
  };

  visit(rootNode, 0);
  return Array.from(collected.values());
}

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

  const execOnce = (reqHeaders) => executeRouterNetworkFetch({
    url,
    headers: reqHeaders,
    timeoutMs,
    externalSignal,
    activeBreaker,
    skipCircuitBreaker,
    aimdController,
    dispatcher,
    fetchImpl
  });

  const wid = parseStrictPositiveInt(workspaceId);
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
