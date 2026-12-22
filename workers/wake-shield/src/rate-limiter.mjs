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
const DO_UNAVAILABLE_RETRY_AFTER_SEC = 30;
const MAX_DIAG_MESSAGE_LEN = 200;

const pinFailureStore = new Map();

export function resetPinFailureStore() {
  pinFailureStore.clear();
}

export function getClientIpKey(request) {
  // Trust only Cloudflare's edge-injected CF-Connecting-IP (never spoofable X-Forwarded-For)
  const cfIp = (request.headers.get('CF-Connecting-IP') || '').trim();
  return cfIp || 'unknown';
}

function maskClientIpForLog(ipKey) {
  const raw = typeof ipKey === 'string' ? ipKey.trim() : '';
  if (!raw || raw === 'unknown') return 'unknown';
  const v4 = raw.split('.');
  if (v4.length === 4 && v4.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)) {
    return `${v4[0]}.${v4[1]}.x.x`;
  }
  if (raw.includes(':')) {
    const v6 = raw.split(':');
    if (v6.length >= 2 && v6.length <= 8 && v6.every((g) => /^[0-9a-fA-F]{0,4}$/.test(g))) {
      const prefix = v6.slice(0, 2).filter(Boolean).join(':');
      return prefix ? `${prefix}::masked` : '::masked';
    }
  }
  return 'masked';
}

function sanitizeDiagnosticMessage(input) {
  const raw = typeof input === 'string' ? input : String(input ?? '');
  const singleLine = raw.replace(/[\r\n\t]+/g, ' ').trim();
  if (!singleLine) return 'Rate-limit backend error';
  const redacted = singleLine
    .replace(/pin_fail:[^\s,'";)}\]]+/gi, 'pin_fail:[REDACTED]')
    .replace(/postgres(?:ql)?:\/\/[^\s,'";)}\]]+/gi, '[REDACTED_URL]')
    .replace(/\bBearer\s+[^\s,'";)}\]]+/gi, 'Bearer [REDACTED]')
    .replace(/\bibk_[A-Za-z0-9_-]+/g, '[REDACTED_KEY]')
    .replace(/\b(?:pae_shield_auth|cookie|x-api-key|authorization|api[_-]?key|shield[_-]?pin|pin|password|secret|token)\s*[:=]\s*[^\s,;)}\]]+/gi, '[REDACTED_CREDENTIAL]')
    .replace(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, '[REDACTED_IP]');
  return redacted.length > MAX_DIAG_MESSAGE_LEN
    ? `${redacted.slice(0, MAX_DIAG_MESSAGE_LEN - 3)}...`
    : redacted;
}

function logRateLimitBackendFailure({ backend, operation, ipKey, err = null, httpStatus = null, fallback = 'isolate' }) {
  const hasStatus = Number.isInteger(httpStatus);
  const errorName = err && typeof err.name === 'string' && err.name.trim()
    ? err.name.trim().slice(0, 64)
    : (hasStatus ? 'HttpError' : 'Error');
  const errorCode = err?.code !== undefined && err?.code !== null && String(err.code).trim()
    ? String(err.code).trim().slice(0, 64)
    : (hasStatus ? `HTTP_${httpStatus}` : null);
  const rawMsg = err?.message ?? (
    hasStatus ? `Rate-limit backend returned HTTP ${httpStatus}` : (typeof err === 'string' ? err : 'Unavailable rate-limit backend response')
  );
  console.error(JSON.stringify({
    component: 'wake-shield:rate-limiter', event: 'rate_limit_backend_error',
    backend, operation, ipKey: maskClientIpForLog(ipKey), errorName, errorCode,
    httpStatus: hasStatus ? httpStatus : null, message: sanitizeDiagnosticMessage(rawMsg), fallback
  }));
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
    return { limited: false, retryAfterSec: 0, count: 0, oldestTs: null };
  }
  const recent = existing.filter((ts) => nowMs - ts < PIN_FAIL_WINDOW_MS);
  if (recent.length === 0) {
    pinFailureStore.delete(ipKey);
    return { limited: false, retryAfterSec: 0, count: 0, oldestTs: null };
  }
  pinFailureStore.set(ipKey, recent);
  const oldest = recent.reduce((min, ts) => (ts < min ? ts : min), recent[0]);
  if (recent.length >= PIN_MAX_FAILURES) {
    const retryAfterSec = Math.max(1, Math.ceil((PIN_FAIL_WINDOW_MS - (nowMs - oldest)) / 1000));
    return { limited: true, retryAfterSec, count: recent.length, oldestTs: oldest };
  }
  return { limited: false, retryAfterSec: 0, count: recent.length, oldestTs: oldest };
}

function mergeWithIsolateVerdict(remote, isolate, { nowMs, combineCounts = false, degraded = false } = {}) {
  const remoteLimited = Boolean(remote?.limited);
  const remoteRetry = remoteLimited ? Math.max(1, Number(remote?.retryAfterSec) || 1) : 0;
  const isolateLimited = Boolean(isolate?.limited);
  const isolateRetry = isolateLimited ? Math.max(1, Number(isolate?.retryAfterSec) || 1) : 0;
  let limited = remoteLimited || isolateLimited;
  let retryAfterSec = Math.max(remoteRetry, isolateRetry);

  if (!limited && combineCounts && Number.isFinite(remote?.count) && isolate.count > 0) {
    if (remote.count + isolate.count >= PIN_MAX_FAILURES) {
      limited = true;
      const oldest = isolate.oldestTs ?? nowMs;
      retryAfterSec = Math.max(1, Math.ceil((PIN_FAIL_WINDOW_MS - (nowMs - oldest)) / 1000));
    }
  }
  return { limited, retryAfterSec: limited ? Math.max(1, retryAfterSec) : 0, degraded, serviceUnavailable: false };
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

function resolveDoBinding(env) {
  const b = env?.SHIELD_RATE_LIMIT_DO || env?.RATE_LIMIT_DO;
  return b && typeof b.idFromName === 'function' && typeof b.get === 'function' ? b : null;
}

function resolveKvBinding(env) {
  return env?.SHIELD_RATE_LIMIT_KV || env?.RATE_LIMIT_KV || null;
}

async function callRateLimitDo(doBinding, { operation, path, ipKey, body, parseJson = false, fallback = 'isolate' }) {
  let doRes;
  try {
    const stub = doBinding.get(doBinding.idFromName(ipKey));
    doRes = await stub.fetch(new Request(`https://rate-limit.internal${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }));
    if (doRes && doRes.ok) {
      if (!parseJson) return { ok: true, payload: null };
      const payload = await doRes.json().catch(() => null);
      if (payload && typeof payload.limited === 'boolean') return { ok: true, payload };
      logRateLimitBackendFailure({
        backend: 'do', operation, ipKey, httpStatus: doRes.status,
        err: new Error('Durable Object returned malformed JSON payload'), fallback
      });
      return { ok: false, payload: null };
    }
    logRateLimitBackendFailure({ backend: 'do', operation, ipKey, httpStatus: doRes?.status ?? null, fallback });
    return { ok: false, payload: null };
  } catch (err) {
    logRateLimitBackendFailure({ backend: 'do', operation, ipKey, err, fallback });
    return { ok: false, payload: null };
  } finally {
    await cancelBodySafely(doRes);
  }
}

export async function checkPinRateLimit(ipKey, nowMs = Date.now(), env = null) {
  const isolateVerdict = checkIsolatePinRateLimit(ipKey, nowMs);
  const doBinding = resolveDoBinding(env);
  const kvBinding = resolveKvBinding(env);
  const hasKv = Boolean(kvBinding && typeof kvBinding.get === 'function');
  let doFailed = false;
  let kvFailed = false;

  if (doBinding) {
    const doFallback = hasKv ? 'kv' : (isolateVerdict.limited ? 'isolate' : 'fail_closed');
    const res = await callRateLimitDo(doBinding, {
      operation: 'check', path: '/check', ipKey, parseJson: true, fallback: doFallback,
      body: { ipKey, nowMs, windowMs: PIN_FAIL_WINDOW_MS, maxFailures: PIN_MAX_FAILURES }
    });
    if (res.ok) {
      return mergeWithIsolateVerdict(
        {
          limited: res.payload.limited,
          retryAfterSec: Math.max(0, Number(res.payload.retryAfterSec) || 0),
          count: typeof res.payload.count === 'number' && Number.isFinite(res.payload.count) ? res.payload.count : NaN
        },
        isolateVerdict,
        { nowMs, combineCounts: true, degraded: false }
      );
    }
    doFailed = true;
  }

  if (hasKv) {
    try {
      const raw = await kvBinding.get(`pin_fail:${ipKey}`);
      let kvLimited = false;
      let kvRetryAfterSec = 0;
      if (raw) {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const timestamps = Array.isArray(parsed)
          ? parsed.filter((ts) => Number.isFinite(ts) && nowMs - ts < PIN_FAIL_WINDOW_MS)
          : [];
        if (timestamps.length >= PIN_MAX_FAILURES) {
          const oldest = timestamps.reduce((min, ts) => (ts < min ? ts : min), timestamps[0]);
          kvLimited = true;
          kvRetryAfterSec = Math.max(1, Math.ceil((PIN_FAIL_WINDOW_MS - (nowMs - oldest)) / 1000));
        }
      }
      return mergeWithIsolateVerdict(
        { limited: kvLimited, retryAfterSec: kvRetryAfterSec },
        isolateVerdict,
        { nowMs, combineCounts: false, degraded: doFailed }
      );
    } catch (err) {
      kvFailed = true;
      logRateLimitBackendFailure({
        backend: 'kv', operation: 'check', ipKey, err,
        fallback: doFailed && !isolateVerdict.limited ? 'fail_closed' : 'isolate'
      });
    }
  }

  if (doFailed) {
    return isolateVerdict.limited
      ? { limited: true, retryAfterSec: isolateVerdict.retryAfterSec, degraded: true, serviceUnavailable: false }
      : { limited: true, retryAfterSec: DO_UNAVAILABLE_RETRY_AFTER_SEC, degraded: true, serviceUnavailable: true };
  }

  return { limited: isolateVerdict.limited, retryAfterSec: isolateVerdict.retryAfterSec, degraded: kvFailed, serviceUnavailable: false };
}

export async function recordPinFailure(ipKey, nowMs = Date.now(), env = null) {
  const doBinding = resolveDoBinding(env);
  const kvBinding = resolveKvBinding(env);
  const hasKv = Boolean(kvBinding && typeof kvBinding.get === 'function' && typeof kvBinding.put === 'function');
  let doFailed = false;

  if (doBinding) {
    const res = await callRateLimitDo(doBinding, {
      operation: 'record', path: '/record', ipKey, fallback: hasKv ? 'kv+isolate' : 'isolate',
      body: { ipKey, nowMs, windowMs: PIN_FAIL_WINDOW_MS, maxFailures: PIN_MAX_FAILURES }
    });
    if (res.ok) return;
    doFailed = true;
  }

  let kvSucceeded = false;
  if (hasKv) {
    try {
      const key = `pin_fail:${ipKey}`;
      const raw = await kvBinding.get(key);
      const parsed = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : [];
      const recent = (Array.isArray(parsed) ? parsed : []).filter((ts) => Number.isFinite(ts) && nowMs - ts < PIN_FAIL_WINDOW_MS);
      recent.push(nowMs);
      await kvBinding.put(key, JSON.stringify(recent.slice(-PIN_MAX_FAILURES)), {
        expirationTtl: Math.ceil(PIN_FAIL_WINDOW_MS / 1000)
      });
      kvSucceeded = true;
    } catch (err) {
      logRateLimitBackendFailure({ backend: 'kv', operation: 'record', ipKey, err, fallback: 'isolate' });
    }
  }

  if (doFailed || !kvSucceeded) {
    recordIsolatePinFailure(ipKey, nowMs);
  }
}

export async function clearPinFailures(ipKey, env = null) {
  pinFailureStore.delete(ipKey);
  const doBinding = resolveDoBinding(env);
  if (doBinding) {
    await callRateLimitDo(doBinding, { operation: 'clear', path: '/reset', ipKey, body: { ipKey }, fallback: 'none' });
  }
  const kvBinding = resolveKvBinding(env);
  if (kvBinding && typeof kvBinding.delete === 'function') {
    try {
      await kvBinding.delete(`pin_fail:${ipKey}`);
    } catch (err) {
      logRateLimitBackendFailure({ backend: 'kv', operation: 'clear', ipKey, err, fallback: 'none' });
    }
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
