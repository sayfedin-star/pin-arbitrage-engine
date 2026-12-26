/**
 * URL Global Saves Same-Origin & Rate-Limit Policy
 * (src/routes/urls-global-saves-policy.mjs)
 *
 * Layer-5 sibling helper extracted from `./urls-global-saves-guards.mjs` to keep
 * all route modules strictly `<= 418 NL` with zero SCC cycles.
 * Delegates same-origin / Origin / Sec-Fetch-Site / trusted-proxy scheme &
 * machine API key verification to Layer-1 `../http/auth-gate.mjs`, and owns
 * `getTrustedClientIp`-keyed batch rate limiting and per-app GET rate limiting.
 */

import { getTrustedClientIp } from '../http/client-ip.mjs';
import { verifyRequestSameOrigin, verifyMachineApiKey } from '../http/auth-gate.mjs';

const BATCH_GLOBAL_SAVES_WINDOW_MS = 60_000;
const BATCH_GLOBAL_SAVES_MAX_REQUESTS = 20;
const BATCH_GLOBAL_SAVES_MAX_KEYS = 2000;
const SINGLE_GLOBAL_SAVES_WINDOW_MS = 60_000;
const SINGLE_GLOBAL_SAVES_MAX_REQUESTS = 30;

const batchGlobalSavesRateStore = new Map();

export function _resetBatchGlobalSavesRateLimitForTest() {
  batchGlobalSavesRateStore.clear();
}

export function _getBatchGlobalSavesRateStoreStatsForTest() {
  let maxBucketLength = 0;
  for (const timestamps of batchGlobalSavesRateStore.values()) {
    if (Array.isArray(timestamps) && timestamps.length > maxBucketLength) maxBucketLength = timestamps.length;
  }
  return {
    size: batchGlobalSavesRateStore.size,
    maxKeys: BATCH_GLOBAL_SAVES_MAX_KEYS,
    maxTimestampsPerKey: BATCH_GLOBAL_SAVES_MAX_REQUESTS,
    maxBucketLength
  };
}

export function verifySameOriginBrowserOrApiRequest(request, env = {}) {
  const sameOrigin = verifyRequestSameOrigin(request, env);
  if (!sameOrigin.ok) {
    return { allowed: false, reason: sameOrigin.reason };
  }
  if (sameOrigin.hasOrigin) {
    return { allowed: true };
  }
  if (request?.authMode === 'session' || request?.authMode === 'api_key' || sameOrigin.secFetchSite === 'same-origin') {
    return { allowed: true };
  }
  const apiKeyCheck = verifyMachineApiKey(request, env);
  if (apiKeyCheck.matched) {
    return { allowed: true };
  }
  if (apiKeyCheck.provided) {
    return { allowed: false, reason: 'Invalid API credentials.' };
  }
  return { allowed: false, reason: 'Same-origin Origin header or valid API credentials required.' };
}

function checkSlidingWindowLru(store, key, { nowMs, windowMs, maxRequests, maxKeys }) {
  const existing = store.get(key);
  const recent = existing ? existing.filter((ts) => nowMs - ts < windowMs).slice(-maxRequests) : [];
  const touchLru = (timestamps) => {
    if (store.has(key)) {
      store.delete(key);
    } else {
      while (store.size >= maxKeys) {
        const oldestKey = store.keys().next().value;
        if (oldestKey === undefined) break;
        store.delete(oldestKey);
      }
    }
    store.set(key, timestamps.slice(-maxRequests));
  };

  if (recent.length >= maxRequests) {
    touchLru(recent);
    return { limited: true, retryAfterSec: Math.max(1, Math.ceil((windowMs - (nowMs - recent[0])) / 1000)) };
  }
  recent.push(nowMs);
  touchLru(recent);
  return { limited: false, remaining: Math.max(0, maxRequests - recent.length) };
}

export function enforceBatchGlobalSavesRateLimit(
  request,
  nowMsOrOpts = Date.now(),
  maxRequests = BATCH_GLOBAL_SAVES_MAX_REQUESTS,
  maxKeys = BATCH_GLOBAL_SAVES_MAX_KEYS,
  env = {}
) {
  const isOpts = Boolean(nowMsOrOpts && typeof nowMsOrOpts === 'object');
  const nowMs = isOpts ? (Number(nowMsOrOpts.nowMs) || Date.now()) : (Number(nowMsOrOpts) || Date.now());
  const rawMaxReq = isOpts ? nowMsOrOpts.maxRequests : maxRequests;
  const rawMaxKeys = isOpts ? nowMsOrOpts.maxKeys : maxKeys;
  const effectiveEnv = isOpts ? (nowMsOrOpts.env || {}) : env;
  const safeMaxRequests = Math.max(1, Math.floor(Number(rawMaxReq) || BATCH_GLOBAL_SAVES_MAX_REQUESTS));
  const safeMaxKeys = Math.max(1, Math.floor(Number(rawMaxKeys) || BATCH_GLOBAL_SAVES_MAX_KEYS));
  const clientKey = getTrustedClientIp(request, effectiveEnv);
  return checkSlidingWindowLru(batchGlobalSavesRateStore, clientKey, {
    nowMs,
    windowMs: BATCH_GLOBAL_SAVES_WINDOW_MS,
    maxRequests: safeMaxRequests,
    maxKeys: safeMaxKeys
  });
}

export function createSingleUrlSavesRateLimiter({
  windowMs = SINGLE_GLOBAL_SAVES_WINDOW_MS,
  maxRequests = SINGLE_GLOBAL_SAVES_MAX_REQUESTS,
  maxKeys = BATCH_GLOBAL_SAVES_MAX_KEYS
} = {}) {
  const store = new Map();
  const safeMaxRequests = Math.max(1, Math.floor(Number(maxRequests) || SINGLE_GLOBAL_SAVES_MAX_REQUESTS));
  const safeMaxKeys = Math.max(1, Math.floor(Number(maxKeys) || BATCH_GLOBAL_SAVES_MAX_KEYS));
  return {
    check(request, env = {}, workspaceId = 1, nowMs = Date.now()) {
      const clientIp = getTrustedClientIp(request, env);
      const key = `${clientIp}:${workspaceId}`;
      return checkSlidingWindowLru(store, key, {
        nowMs,
        windowMs,
        maxRequests: safeMaxRequests,
        maxKeys: safeMaxKeys
      });
    }
  };
}
