/**
 * src/core/pinterest/circuit-breaker-hosts.mjs
 *
 * Layer-2 Pure Per-Host Circuit Breaker Routing, 403 Breaker Exemptions
 * (`widgets` & `trends/term_images`), and Timeout Classification (`< 150 LOC`,
 * `0` SQL or `src/modules/` imports).
 */

import {
  CircuitBreakerOpenError,
  globalPinterestCircuitBreaker,
  globalPinterestAuthCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker
} from '../../lib/circuit-breaker.mjs';

export {
  CircuitBreakerOpenError,
  globalPinterestCircuitBreaker,
  globalPinterestAuthCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker
};

function isTrendsTermImagesUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    const host = parsed.hostname.toLowerCase();
    return (host === 'trends.pinterest.com' || host.startsWith('trends.')) && /\/+term_images(?:\/|$)/i.test(parsed.pathname);
  } catch (_) {
    return /^https?:\/\/trends\.pinterest\.com\/+term_images(?:\/|\?|#|$)/i.test(String(url || ''));
  }
}

function isPidgetsWidgetHostUrl(url) {
  try {
    const host = new URL(String(url || '')).hostname.toLowerCase();
    return host === 'widgets.pinterest.com' || host.startsWith('widgets.');
  } catch (_) {
    return String(url || '').toLowerCase().includes('widgets.pinterest.com');
  }
}

export function isBreakerExemptResponse(url, status, zone = 'ZERO_COOKIE') {
  const code = Number(status || 0);
  if (zone === 'AUTH_COOKIE' && (code === 401 || code === 412)) return true;
  if (code === 403 && isTrendsTermImagesUrl(url)) return true;
  if (code === 403 && isPidgetsWidgetHostUrl(url)) return true;
  return false;
}

export function isTimeoutError(err) {
  return Boolean(
    err?.name === 'TimeoutError' ||
    err?.name === 'AbortError' ||
    err?.code === 'ETIMEDOUT' ||
    err?.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    String(err?.message || '').toLowerCase().includes('timeout')
  );
}

/**
 * Routes any Pinterest URL to its isolated per-host CircuitBreaker singleton
 * (`www`, `www_auth`, `pidgets`, `trends`, `api`).
 */
export function resolvePinterestCircuitBreaker(url, { isAuth = false } = {}) {
  try {
    const hostname = new URL(String(url || '')).hostname.toLowerCase();
    if (hostname === 'widgets.pinterest.com' || hostname.startsWith('widgets.')) return globalPidgetsCircuitBreaker;
    if (hostname === 'trends.pinterest.com' || hostname.startsWith('trends.')) return globalTrendsCircuitBreaker;
    if (hostname === 'api.pinterest.com' || hostname.startsWith('api.')) return globalPinterestApiCircuitBreaker;
  } catch (_) {
    const raw = String(url || '').toLowerCase();
    if (raw.includes('widgets.pinterest.com')) return globalPidgetsCircuitBreaker;
    if (raw.includes('trends.pinterest.com')) return globalTrendsCircuitBreaker;
    if (raw.includes('api.pinterest.com')) return globalPinterestApiCircuitBreaker;
  }
  return isAuth === true ? globalPinterestAuthCircuitBreaker : globalPinterestCircuitBreaker;
}
