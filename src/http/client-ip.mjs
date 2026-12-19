/**
 * Trusted Proxy Peer & Client IP Resolution + Login Rate Limiter (src/http/client-ip.mjs)
 *
 * Layer-1 module (`node:net` + `../lib/validators.mjs` only; 0 cycles).
 * Extracted from `src/http/auth-gate.mjs` to keep both modules strictly `< 450 LOC`.
 */

import net from 'node:net';
import { parseTrustedProxyOption } from '../lib/validators.mjs';

export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_LOCKOUT_WINDOW_MS = 600_000; // 10 minutes

const LOGIN_RATE_STORE_MAX_KEYS = 2000;
const MAX_PROXY_CACHE_ENTRIES = 16;

const loginFailureStore = new Map();
const proxyMatcherCache = new Map();

function readEnvValue(env, key) {
  if (env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, key)) {
    return env[key];
  }
  return typeof process !== 'undefined' ? process.env?.[key] : undefined;
}

function getRequestHeader(request, name) {
  if (!request?.headers) return '';
  if (typeof request.headers.get === 'function') return String(request.headers.get(name) ?? '');
  const lower = String(name).toLowerCase();
  const raw = request.headers[lower] ?? request.headers[name];
  if (Array.isArray(raw)) return raw.join(', ');
  return raw !== undefined && raw !== null ? String(raw) : '';
}

function compileTrustedProxyMatcher(cidrs) {
  const key = cidrs.join(',');
  const cached = proxyMatcherCache.get(key);
  if (cached) return cached;

  const v4List = new net.BlockList();
  const v6List = new net.BlockList();
  for (const entry of cidrs) {
    const slashIdx = entry.indexOf('/');
    const ipPart = slashIdx === -1 ? entry : entry.slice(0, slashIdx);
    const prefix = slashIdx === -1 ? null : Number(entry.slice(slashIdx + 1));
    const family = net.isIP(ipPart);
    if (family === 4) {
      if (prefix === null || prefix === 32) v4List.addAddress(ipPart, 'ipv4');
      else v4List.addSubnet(ipPart, prefix, 'ipv4');
    } else if (family === 6) {
      if (prefix === null || prefix === 128) v6List.addAddress(ipPart, 'ipv6');
      else v6List.addSubnet(ipPart, prefix, 'ipv6');
    }
  }

  const matcher = { v4List, v6List };
  if (proxyMatcherCache.size >= MAX_PROXY_CACHE_ENTRIES) {
    const oldest = proxyMatcherCache.keys().next().value;
    if (oldest !== undefined) proxyMatcherCache.delete(oldest);
  }
  proxyMatcherCache.set(key, matcher);
  return matcher;
}

/**
 * Checks whether a raw peer IP matches `TRUSTED_PROXY_CIDRS`
 * (default loopback: `127.0.0.1/32`, `::1/128`, plus IPv4-mapped `::ffff:127.0.0.1`).
 */
export function isTrustedProxyPeerIp(rawIp, env = {}) {
  if (typeof rawIp !== 'string') return false;
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!cleaned) return false;

  const family = net.isIP(cleaned);
  if (family === 0) return false;

  const cidrs = parseTrustedProxyOption(readEnvValue(env, 'TRUSTED_PROXY_CIDRS'));
  const { v4List, v6List } = compileTrustedProxyMatcher(cidrs);

  if (family === 4) {
    return v4List.check(cleaned, 'ipv4');
  }
  if (v6List.check(cleaned, 'ipv6')) return true;
  if (cleaned.startsWith('::ffff:')) {
    const mappedV4 = cleaned.slice(7);
    if (net.isIPv4(mappedV4)) {
      return v4List.check(mappedV4, 'ipv4');
    }
  }
  return false;
}

/**
 * Resolves the trusted client IP for login rate limiting (Zero-Footgun Cloudflare Proxy Trust).
 * Trusts `CF-Connecting-IP` (validated via `net.isIP(ip) !== 0`) ONLY when BOTH:
 *   1. `TRUST_CLOUDFLARE_HEADER === '1'` (explicit opt-in; unset/0 rejects `CF-Connecting-IP` even if `CF-Ray` is present), AND
 *   2. Raw socket `remoteAddress` matches `TRUSTED_PROXY_CIDRS` (`isTrustedProxyPeerIp(rawPeerIp, env)`).
 */
export function getTrustedClientIp(request, env = {}) {
  const rawPeerIp = String(
    request?.raw?.socket?.remoteAddress ||
    request?.socket?.remoteAddress ||
    request?.raw?.connection?.remoteAddress ||
    request?.ip ||
    ''
  ).trim();

  const trustCfFlag = String(readEnvValue(env, 'TRUST_CLOUDFLARE_HEADER') ?? '').trim();
  if (trustCfFlag === '1' && rawPeerIp && isTrustedProxyPeerIp(rawPeerIp, env)) {
    const cfConnectingIp = getRequestHeader(request, 'cf-connecting-ip').trim();
    if (cfConnectingIp && net.isIP(cfConnectingIp) !== 0) {
      return cfConnectingIp;
    }
  }

  const fallbackIp = request?.ip || rawPeerIp || 'unknown';
  return String(fallbackIp).trim() || 'unknown';
}

export function _resetLoginRateLimiterForTest() {
  loginFailureStore.clear();
}

function pruneAndEvictLoginStore(nowMs, maxKeys = LOGIN_RATE_STORE_MAX_KEYS) {
  if (loginFailureStore.size < maxKeys) return;
  for (const [key, list] of loginFailureStore.entries()) {
    const active = list.filter((ts) => nowMs - ts < LOGIN_LOCKOUT_WINDOW_MS);
    if (active.length === 0) loginFailureStore.delete(key);
    else loginFailureStore.set(key, active.slice(-LOGIN_MAX_FAILURES));
  }
  if (loginFailureStore.size >= maxKeys) {
    for (const [key, list] of loginFailureStore.entries()) {
      if (loginFailureStore.size < maxKeys) break;
      if (list.length < LOGIN_MAX_FAILURES) loginFailureStore.delete(key);
    }
  }
  while (loginFailureStore.size >= maxKeys) {
    const oldestKey = loginFailureStore.keys().next().value;
    if (oldestKey === undefined) break;
    loginFailureStore.delete(oldestKey);
  }
}

export function checkLoginRateLimit(clientIp, nowMs = Date.now()) {
  const key = String(clientIp || 'unknown').trim() || 'unknown';
  const existing = loginFailureStore.get(key);
  if (!existing || existing.length === 0) return { limited: false, retryAfterSec: 0, failures: 0 };
  const recent = existing.filter((ts) => nowMs - ts < LOGIN_LOCKOUT_WINDOW_MS).slice(-LOGIN_MAX_FAILURES);
  if (recent.length === 0) {
    loginFailureStore.delete(key);
    return { limited: false, retryAfterSec: 0, failures: 0 };
  }
  if (recent.length >= LOGIN_MAX_FAILURES) {
    loginFailureStore.delete(key);
    loginFailureStore.set(key, recent);
    const retryAfterSec = Math.max(1, Math.ceil((LOGIN_LOCKOUT_WINDOW_MS - (nowMs - recent[0])) / 1000));
    return { limited: true, retryAfterSec, failures: recent.length };
  }
  return { limited: false, retryAfterSec: 0, failures: recent.length };
}

export function recordLoginFailure(clientIp, nowMs = Date.now()) {
  const key = String(clientIp || 'unknown').trim() || 'unknown';
  const existing = loginFailureStore.get(key) || [];
  const recent = existing.filter((ts) => nowMs - ts < LOGIN_LOCKOUT_WINDOW_MS).slice(-(LOGIN_MAX_FAILURES - 1));
  recent.push(nowMs);
  if (loginFailureStore.has(key)) loginFailureStore.delete(key);
  else pruneAndEvictLoginStore(nowMs);
  loginFailureStore.set(key, recent);
  return recent.length;
}

export function clearLoginFailures(clientIp) {
  loginFailureStore.delete(String(clientIp || 'unknown').trim() || 'unknown');
}
