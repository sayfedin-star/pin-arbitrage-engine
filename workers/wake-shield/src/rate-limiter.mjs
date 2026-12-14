/**
 * workers/wake-shield/src/rate-limiter.mjs
 *
 * Layer-1 Durable Object (`ShieldRateLimiter`, bound via `wrangler.toml`) and
 * per-IP PIN brute-force sliding-window rate-limiting helpers (DO -> KV -> isolate fallback).
 */

import { buildNoStoreJsonHeaders, cancelBodySafely } from './crypto-auth.mjs';

const PIN_FAIL_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const PIN_MAX_FAILURES = 5;
const PIN_RATE_MAP_MAX_SIZE = 2000;

const pinFailureStore = new Map();

export function resetPinFailureStore() {
  pinFailureStore.clear();
}

export function getClientIpKey(request) {
  // Trust only Cloudflare's edge-injected CF-Connecting-IP (never spoofable X-Forwarded-For)
  const cfIp = (request.headers.get('CF-Connecting-IP') || '').trim();
  return cfIp || 'unknown';
}

function prunePinFailureStore(nowMs) {
  for (const [ip, timestamps] of pinFailureStore.entries()) {
    const recent = timestamps.filter((ts) => nowMs - ts < PIN_FAIL_WINDOW_MS);
    if (recent.length === 0) {
      pinFailureStore.delete(ip);
    } else {
      pinFailureStore.set(ip, recent);
    }
  }
  while (pinFailureStore.size > PIN_RATE_MAP_MAX_SIZE) {
    const oldestKey = pinFailureStore.keys().next().value;
    if (oldestKey === undefined) break;
    pinFailureStore.delete(oldestKey);
  }
}

function checkIsolatePinRateLimit(ipKey, nowMs = Date.now()) {
  const existing = pinFailureStore.get(ipKey);
  if (!existing || existing.length === 0) {
    return { limited: false, retryAfterSec: 0 };
  }
  const recent = existing.filter((ts) => nowMs - ts < PIN_FAIL_WINDOW_MS);
  if (recent.length === 0) {
    pinFailureStore.delete(ipKey);
    return { limited: false, retryAfterSec: 0 };
  }
  pinFailureStore.set(ipKey, recent);
  if (recent.length >= PIN_MAX_FAILURES) {
    const oldest = recent[0];
    const retryAfterSec = Math.max(1, Math.ceil((PIN_FAIL_WINDOW_MS - (nowMs - oldest)) / 1000));
    return { limited: true, retryAfterSec };
  }
  return { limited: false, retryAfterSec: 0 };
}

function recordIsolatePinFailure(ipKey, nowMs = Date.now()) {
  if (!pinFailureStore.has(ipKey) && pinFailureStore.size >= PIN_RATE_MAP_MAX_SIZE) {
    prunePinFailureStore(nowMs);
    if (pinFailureStore.size >= PIN_RATE_MAP_MAX_SIZE) {
      const oldestKey = pinFailureStore.keys().next().value;
      if (oldestKey !== undefined) pinFailureStore.delete(oldestKey);
    }
  }
  const existing = (pinFailureStore.get(ipKey) || []).filter((ts) => nowMs - ts < PIN_FAIL_WINDOW_MS);
  existing.push(nowMs);
  pinFailureStore.set(ipKey, existing);
}

export async function checkPinRateLimit(ipKey, nowMs = Date.now(), env = null) {
  const doBinding = env?.SHIELD_RATE_LIMIT_DO || env?.RATE_LIMIT_DO;
  if (doBinding && typeof doBinding.idFromName === 'function' && typeof doBinding.get === 'function') {
    let doRes;
    try {
      const stub = doBinding.get(doBinding.idFromName(ipKey));
      doRes = await stub.fetch(new Request('https://rate-limit.internal/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ipKey, nowMs, windowMs: PIN_FAIL_WINDOW_MS, maxFailures: PIN_MAX_FAILURES })
      }));
      if (doRes && doRes.ok) {
        const payload = await doRes.json().catch(() => null);
        if (payload && typeof payload.limited === 'boolean') {
          return {
            limited: payload.limited,
            retryAfterSec: Math.max(0, Number(payload.retryAfterSec) || 0)
          };
        }
      }
    } catch (_) {
      // Fall back to isolate store
    } finally {
      await cancelBodySafely(doRes);
    }
  }

  const kvBinding = env?.SHIELD_RATE_LIMIT_KV || env?.RATE_LIMIT_KV;
  if (kvBinding && typeof kvBinding.get === 'function') {
    try {
      const raw = await kvBinding.get(`pin_fail:${ipKey}`);
      if (raw) {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const timestamps = Array.isArray(parsed)
          ? parsed.filter((ts) => Number.isFinite(ts) && nowMs - ts < PIN_FAIL_WINDOW_MS)
          : [];
        if (timestamps.length >= PIN_MAX_FAILURES) {
          const oldest = timestamps[0];
          const retryAfterSec = Math.max(1, Math.ceil((PIN_FAIL_WINDOW_MS - (nowMs - oldest)) / 1000));
          return { limited: true, retryAfterSec };
        }
      }
      return { limited: false, retryAfterSec: 0 };
    } catch (_) {
      // Fall back to isolate store
    }
  }

  return checkIsolatePinRateLimit(ipKey, nowMs);
}

export async function recordPinFailure(ipKey, nowMs = Date.now(), env = null) {
  const doBinding = env?.SHIELD_RATE_LIMIT_DO || env?.RATE_LIMIT_DO;
  if (doBinding && typeof doBinding.idFromName === 'function' && typeof doBinding.get === 'function') {
    let doRes;
    try {
      const stub = doBinding.get(doBinding.idFromName(ipKey));
      doRes = await stub.fetch(new Request('https://rate-limit.internal/record', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ipKey, nowMs, windowMs: PIN_FAIL_WINDOW_MS, maxFailures: PIN_MAX_FAILURES })
      }));
      if (doRes && doRes.ok) {
        return;
      }
    } catch (_) {
      // Fall back to isolate store
    } finally {
      await cancelBodySafely(doRes);
    }
  }

  const kvBinding = env?.SHIELD_RATE_LIMIT_KV || env?.RATE_LIMIT_KV;
  if (kvBinding && typeof kvBinding.get === 'function' && typeof kvBinding.put === 'function') {
    try {
      const key = `pin_fail:${ipKey}`;
      const raw = await kvBinding.get(key);
      const parsed = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : [];
      const recent = (Array.isArray(parsed) ? parsed : []).filter((ts) => Number.isFinite(ts) && nowMs - ts < PIN_FAIL_WINDOW_MS);
      recent.push(nowMs);
      await kvBinding.put(key, JSON.stringify(recent.slice(-PIN_MAX_FAILURES)), {
        expirationTtl: Math.ceil(PIN_FAIL_WINDOW_MS / 1000)
      });
      return;
    } catch (_) {
      // Fall back to isolate store
    }
  }

  recordIsolatePinFailure(ipKey, nowMs);
}

export async function clearPinFailures(ipKey, env = null) {
  pinFailureStore.delete(ipKey);
  const doBinding = env?.SHIELD_RATE_LIMIT_DO || env?.RATE_LIMIT_DO;
  if (doBinding && typeof doBinding.idFromName === 'function' && typeof doBinding.get === 'function') {
    let doRes;
    try {
      const stub = doBinding.get(doBinding.idFromName(ipKey));
      doRes = await stub.fetch(new Request('https://rate-limit.internal/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ipKey })
      }));
    } catch (_) {
    } finally {
      await cancelBodySafely(doRes);
    }
  }
  const kvBinding = env?.SHIELD_RATE_LIMIT_KV || env?.RATE_LIMIT_KV;
  if (kvBinding && typeof kvBinding.delete === 'function') {
    try {
      await kvBinding.delete(`pin_fail:${ipKey}`);
    } catch (_) {}
  }
}

/**
 * Durable Object implementing edge-wide per-IP sliding-window PIN rate limiting.
 * Supports POST /check, POST /record, and POST /reset matching the worker JSON contract.
 */
export class ShieldRateLimiter {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(requestOrUrl, init) {
    const request = requestOrUrl instanceof Request ? requestOrUrl : new Request(requestOrUrl, init);
    const url = new URL(request.url);
    const methodUpper = (request.method || 'GET').toUpperCase();
    if (methodUpper !== 'POST') {
      return new Response(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }), {
        status: 405,
        headers: buildNoStoreJsonHeaders({ Allow: 'POST' })
      });
    }

    let body = {};
    try {
      body = await request.json();
    } catch (_) {
      body = {};
    }

    const ipKey = typeof body?.ipKey === 'string' && body.ipKey.trim() ? body.ipKey.trim() : 'default';
    const nowMs = Number.isFinite(Number(body?.nowMs)) ? Number(body.nowMs) : Date.now();
    const windowMs = Math.max(1000, Math.floor(Number(body?.windowMs) || PIN_FAIL_WINDOW_MS));
    const maxFailures = Math.max(1, Math.floor(Number(body?.maxFailures) || PIN_MAX_FAILURES));
    const storageKey = `pin_fail:${ipKey}`;

    if (url.pathname === '/reset') {
      await this.state.storage.delete(storageKey);
      return new Response(JSON.stringify({ reset: true }), {
        status: 200,
        headers: buildNoStoreJsonHeaders()
      });
    }

    if (url.pathname === '/check') {
      const existing = await this.state.storage.get(storageKey);
      const list = Array.isArray(existing) ? existing : [];
      const recent = list.filter((ts) => Number.isFinite(ts) && nowMs - ts < windowMs);
      if (recent.length === 0 && list.length > 0) {
        await this.state.storage.delete(storageKey);
      } else if (recent.length !== list.length) {
        await this.state.storage.put(storageKey, recent);
      }
      const limited = recent.length >= maxFailures;
      const retryAfterSec = limited
        ? Math.max(1, Math.ceil((windowMs - (nowMs - recent[0])) / 1000))
        : 0;
      return new Response(JSON.stringify({ limited, retryAfterSec, count: recent.length }), {
        status: 200,
        headers: buildNoStoreJsonHeaders()
      });
    }

    if (url.pathname === '/record') {
      const existing = await this.state.storage.get(storageKey);
      const list = Array.isArray(existing) ? existing : [];
      const recent = list.filter((ts) => Number.isFinite(ts) && nowMs - ts < windowMs);
      recent.push(nowMs);
      const bounded = recent.slice(-maxFailures);
      await this.state.storage.put(storageKey, bounded);
      const limited = bounded.length >= maxFailures;
      const retryAfterSec = limited
        ? Math.max(1, Math.ceil((windowMs - (nowMs - bounded[0])) / 1000))
        : 0;
      return new Response(JSON.stringify({ recorded: true, limited, retryAfterSec, count: bounded.length }), {
        status: 200,
        headers: buildNoStoreJsonHeaders()
      });
    }

    return new Response(JSON.stringify({ error: 'NOT_FOUND' }), {
      status: 404,
      headers: buildNoStoreJsonHeaders()
    });
  }
}
