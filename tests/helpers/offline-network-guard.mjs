/**
 * tests/helpers/offline-network-guard.mjs
 *
 * Global offline network kill-switch loaded via `--import` in `npm test`.
 * Blocks non-loopback egress on `globalThis.fetch`, `http.request`, `http.get`,
 * `https.request`, and `https.get` while allowing loopback targets and Unix sockets.
 * Strictly zero filesystem/module-loader imports and zero public IPv4 literals.
 */

import http from 'node:http';
import https from 'node:https';

export const OFFLINE_NETWORK_GUARD_PREFIX = '[OFFLINE_TEST_NETWORK_GUARD]';

const INSTALL_SYMBOL = Symbol.for('pae.offlineNetworkGuard.installed');
const NON_NETWORK_PROTOCOLS = new Set(['data:', 'blob:', 'about:']);
const EXACT_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

function stripHostPort(rawHost) {
  const s = String(rawHost || '').trim();
  if (!s) return '';
  if (s.startsWith('[')) {
    const closeIdx = s.indexOf(']');
    return closeIdx !== -1 ? s.slice(0, closeIdx + 1) : s;
  }
  const firstColon = s.indexOf(':');
  const lastColon = s.lastIndexOf(':');
  // Preserve bare IPv6 literals (multiple colons); strip single `:port` suffix on hostnames/IPv4.
  if (firstColon !== -1 && firstColon === lastColon) {
    return s.slice(0, firstColon);
  }
  return s;
}

export function isLoopbackHost(rawHost) {
  const host = stripHostPort(rawHost).toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  if (EXACT_LOOPBACK_HOSTS.has(host)) return true;
  return host.endsWith('.localhost');
}

function buildBlockedError(target) {
  return new Error(`${OFFLINE_NETWORK_GUARD_PREFIX} Blocked non-loopback network egress to ${target}`);
}

function assertUrlLoopback(rawUrl, channel) {
  let parsed;
  try {
    parsed = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
  } catch {
    return;
  }
  if (NON_NETWORK_PROTOCOLS.has(parsed.protocol)) return;
  if (!isLoopbackHost(parsed.hostname)) {
    throw buildBlockedError(`${channel} ${parsed.origin || `${parsed.protocol}//${parsed.hostname}`}${parsed.pathname || ''}`);
  }
}

function assertHttpArgsLoopback(args, channel) {
  const first = args[0];
  const second = args[1];
  const isFirstUrl = typeof first === 'string' || first instanceof URL;
  const opts = isFirstUrl
    ? (second && typeof second === 'object' ? second : null)
    : (first && typeof first === 'object' ? first : null);

  if (isFirstUrl) assertUrlLoopback(first, channel);

  if (opts) {
    if (typeof opts.href === 'string' && opts.href.trim()) {
      assertUrlLoopback(opts.href, channel);
    }
    const explicitHostname = typeof opts.hostname === 'string' ? opts.hostname.trim() : '';
    const explicitHost = typeof opts.host === 'string' ? opts.host.trim() : '';
    const hasSocketPath = typeof opts.socketPath === 'string' && opts.socketPath.trim().length > 0;

    if (explicitHostname && !isLoopbackHost(explicitHostname)) {
      throw buildBlockedError(`${channel} ${explicitHostname}`);
    }
    if (explicitHost && !isLoopbackHost(explicitHost)) {
      throw buildBlockedError(`${channel} ${explicitHost}`);
    }
    if (hasSocketPath && !explicitHostname && !explicitHost) {
      return;
    }
  }
}

function wrapFetch(originalFetch) {
  if (typeof originalFetch !== 'function') return originalFetch;
  const guardedFetch = function offlineGuardedFetch(input, init) {
    const rawTarget = (typeof input === 'string' || input instanceof URL)
      ? input
      : (input && typeof input === 'object' && typeof input.url === 'string' ? input.url : '');
    if (rawTarget) assertUrlLoopback(rawTarget, 'fetch');
    return originalFetch.call(this, input, init);
  };
  return guardedFetch;
}

function wrapHttpFn(target, methodName, channel) {
  const original = target[methodName];
  if (typeof original !== 'function') return;
  target[methodName] = function offlineGuardedHttp(...args) {
    assertHttpArgsLoopback(args, channel);
    return original.apply(this, args);
  };
}

export function installOfflineNetworkGuard() {
  if (globalThis[INSTALL_SYMBOL]) return false;
  globalThis[INSTALL_SYMBOL] = true;

  if (typeof globalThis.fetch === 'function') {
    globalThis.fetch = wrapFetch(globalThis.fetch);
  }
  wrapHttpFn(http, 'request', 'http.request');
  wrapHttpFn(http, 'get', 'http.get');
  wrapHttpFn(https, 'request', 'https.request');
  wrapHttpFn(https, 'get', 'https.get');
  return true;
}

installOfflineNetworkGuard();
