/**
 * src/modules/creators/boards-rate-limit-helpers.mjs
 *
 * Host-isolated Pinterest rate-limit / 403 classifiers and circuit breaker helpers
 * shared across `boards-pins-hydrate.mjs` and `boards-pins-fanout.mjs` (`< 80 LOC`).
 */

import {
  redactSecrets,
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker
} from '../../http/security-and-response.mjs';

export async function readHostBreakerSafe(env, host = 'www', label = 'boards-pins-sync') {
  try {
    return await checkPinterestCircuitBreaker(env, host);
  } catch (err) {
    console.warn(`[${label}] Circuit breaker read warning (${host}):`, redactSecrets(err?.message || String(err)));
    return null;
  }
}

export async function tripBreakerSafe(env, reason, ttlSec, host, label = 'boards-pins-sync') {
  try {
    await tripPinterestCircuitBreaker(env, reason, ttlSec, host);
  } catch (err) {
    console.warn(`[${label}] Circuit breaker trip warning (${host}):`, redactSecrets(err?.message || String(err)));
  }
}

export function isRateLimitOrForbidden(status, errorMsg = '') {
  const numericStatus = Number(status || 0);
  if (numericStatus === 429 || numericStatus === 403) return true;
  return /\b(429|403)\b|rate\s*limit|access\s*denied/i.test(String(errorMsg || ''));
}

/**
 * Public-widget Pidgets (`widgets.pinterest.com`) rate-limit classifier:
 * returns TRUE strictly for HTTP 429, explicit `rate_limited: true`, or circuit-breaker signals.
 * Isolated HTTP 403 responses on private/widget-restricted boards or sections return FALSE.
 */
export function isPidgetsRateLimited(status, errorMsg = '', explicitRateLimited = false) {
  if (explicitRateLimited === true) return true;
  const numericStatus = Number(status || 0);
  if (numericStatus === 429) return true;
  if (numericStatus === 403) return false;
  return /\b429\b|rate\s*limit|too\s*many\s*requests|circuit\s*breaker/i.test(String(errorMsg || ''));
}

/**
 * Returns TRUE when a public-widget Pidgets board or section endpoint returned an isolated
 * HTTP 403 (private or widget-restricted resource) that should be skipped locally without
 * tripping the global public-widget circuit breaker or marking the crawl rate-limited.
 */
export function isPidgetsForbidden(status, errorMsg = '', explicitRateLimited = false) {
  if (isPidgetsRateLimited(status, errorMsg, explicitRateLimited)) return false;
  const numericStatus = Number(status || 0);
  if (numericStatus === 403) return true;
  return /\b403\b|access\s*denied|forbidden/i.test(String(errorMsg || ''));
}
