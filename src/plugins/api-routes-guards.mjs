/**
 * src/plugins/api-routes-guards.mjs
 *
 * Pure route classification, outbound Pinterest host-breaker mapping, non-DB allowlist,
 * and fan-out scope validation helpers for `src/plugins/api-routes.mjs`.
 */

import { CANONICAL_CACHE_SCOPES } from '../lib/cache-epochs.mjs';

export const CANONICAL_SCOPE_SET = new Set(CANONICAL_CACHE_SCOPES);
export const GLOBAL_WILDCARD_SCOPES = new Set(['global', 'all', 'all_folders', '*']);

export const FLEET_ROUTABLE_NEWBORN_PATHS = new Set([
  '/api/newborn/cluster/hunt',
  '/api/newborn/cluster/build',
  '/api/newborn/cluster/enrich',
  '/api/newborn/discover'
]);

export function isPinterestOutboundProxyGet(method, pathname) {
  if (method !== 'GET') return false;
  return (
    pathname === '/api/urls/global-saves' ||
    pathname === '/api/pins/resolve-shortlink' ||
    /^\/api\/boards\/[^/]+\/sections$/.test(pathname) ||
    /^\/api\/creators\/[^/]+\/latest-pins$/.test(pathname) ||
    /^\/api\/creators\/[^/]+\/boards\/[^/]+\/latest-pins$/.test(pathname) ||
    pathname === '/api/keywords/trends' ||
    pathname === '/api/keywords/related-interests' ||
    pathname === '/api/keywords/typeahead' ||
    pathname === '/api/newborn/idea-intelligence'
  );
}

export function resolveOutboundCircuitBreakerHost(pathname) {
  if (pathname === '/api/keywords/trends') {
    return 'trends';
  }
  if (
    pathname === '/api/urls/global-saves' ||
    pathname === '/api/urls/batch-global-saves' ||
    pathname === '/api/pins/resolve-shortlink'
  ) {
    return 'api';
  }
  if (
    /^\/api\/creators\/[^/]+\/latest-pins$/.test(pathname) ||
    /^\/api\/creators\/[^/]+\/boards\/[^/]+\/latest-pins$/.test(pathname) ||
    /^\/api\/pins\/[^/]+\/related-pins\/hydrate$/.test(pathname)
  ) {
    return 'pidgets';
  }
  return 'www';
}

export function isNonDbApiRoute(method, pathname) {
  return (
    pathname === '/api/cache/invalidate' ||
    pathname === '/api/cache/post-crawl-fanout' ||
    pathname === '/api/pins/resolve-shortlink' ||
    pathname === '/api/urls/global-saves' ||
    pathname === '/api/urls/batch-global-saves' ||
    (method === 'GET' && (
      pathname === '/api/workspaces' ||
      pathname === '/api/workspaces/settings' ||
      pathname === '/api/newborn/launchpad' ||
      pathname === '/api/newborn/idea-intelligence' ||
      pathname === '/api/newborn/clusters'
    )) ||
    (method === 'POST' && pathname === '/api/workspaces/switch')
  );
}

export function parseOptionalFanoutScopes(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw === 'string') return { ok: true, value: raw };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') return { ok: false, message: 'scopes array entries must be strings.' };
    }
    return { ok: true, value: raw };
  }
  return { ok: false, message: 'scopes must be a string or array of strings.' };
}
