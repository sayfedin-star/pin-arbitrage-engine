/**
 * src/routes/newborn-cluster-guards.mjs
 *
 * Input validation bounds and server-scoped per-workspace sliding-window rate limiter
 * for `POST /api/newborn/cluster/build` (`<= 418 NL`).
 */

import { toSafePrimitiveString } from '../domain/normalizers.mjs';

const MAX_CLUSTER_FILTER_TERMS = 50;
const MAX_CLUSTER_FILTER_TERM_CHARS = 64;
const MAX_CLUSTER_ENRICH_LIMIT = 50;
const DEFAULT_CLUSTER_BUILD_WINDOW_MS = 60_000;
const DEFAULT_CLUSTER_BUILD_MAX_PER_WINDOW = 3;

function parseClusterTermFilter(rawVal, label) {
  if (rawVal === undefined || rawVal === null || rawVal === '') return { ok: true, terms: [] };
  if (typeof rawVal === 'string') {
    const terms = rawVal
      .split(',')
      .map((t) => toSafePrimitiveString(t).replace(/\s+/g, ' ').trim().toLowerCase())
      .filter(Boolean);
    if (terms.length > MAX_CLUSTER_FILTER_TERMS) {
      return { ok: false, message: `Maximum ${MAX_CLUSTER_FILTER_TERMS} ${label} allowed (received ${terms.length}).` };
    }
    return { ok: true, terms: Array.from(new Set(terms.map((t) => t.slice(0, MAX_CLUSTER_FILTER_TERM_CHARS)))) };
  }
  if (!Array.isArray(rawVal)) return { ok: false, message: `${label} must be a string or array of strings.` };
  if (rawVal.length > MAX_CLUSTER_FILTER_TERMS) {
    return { ok: false, message: `Maximum ${MAX_CLUSTER_FILTER_TERMS} ${label} allowed (received ${rawVal.length}).` };
  }
  if (rawVal.some((v) => v !== null && v !== undefined && typeof v !== 'string' && typeof v !== 'number')) {
    return { ok: false, message: `${label} must be a string or array of strings.` };
  }
  const terms = rawVal
    .map((t) => toSafePrimitiveString(t).replace(/\s+/g, ' ').trim().toLowerCase().slice(0, MAX_CLUSTER_FILTER_TERM_CHARS))
    .filter(Boolean);
  return { ok: true, terms: Array.from(new Set(terms)) };
}

/**
 * Validates and bounds `l1_interest`, `include_terms`, `exclude_terms`, and `enrich_limit`
 * for `POST /api/newborn/cluster/build` before circuit-breaker or rate-limit checks.
 */
export function validateClusterBuildInputs(body) {
  const rawInterest = body?.l1_interest ?? body?.interest;
  if (rawInterest !== undefined && rawInterest !== null && typeof rawInterest !== 'string') {
    return { ok: false, message: 'l1_interest must be a string.' };
  }
  const incCheck = parseClusterTermFilter(
    body?.include_terms !== undefined ? body.include_terms : body?.includeTerms,
    'include_terms'
  );
  if (!incCheck.ok) return incCheck;
  const excCheck = parseClusterTermFilter(
    body?.exclude_terms !== undefined ? body.exclude_terms : body?.excludeTerms,
    'exclude_terms'
  );
  if (!excCheck.ok) return excCheck;

  const rawEnrichLimit = body?.enrich_limit ?? body?.enrichLimit;
  if (
    rawEnrichLimit !== undefined
    && rawEnrichLimit !== null
    && rawEnrichLimit !== ''
    && typeof rawEnrichLimit !== 'number'
    && typeof rawEnrichLimit !== 'string'
  ) {
    return { ok: false, message: 'enrich_limit must be a positive number.' };
  }
  const numEnrich = Number(rawEnrichLimit ?? 20);
  const enrichLimit = Math.min(
    MAX_CLUSTER_ENRICH_LIMIT,
    Math.max(1, (Number.isNaN(numEnrich) || numEnrich === 0) ? 20 : Math.trunc(numEnrich))
  );
  return {
    ok: true,
    l1Interest: rawInterest ?? 'all',
    includeTerms: incCheck.terms,
    excludeTerms: excCheck.terms,
    enrichLimit
  };
}

/**
 * Creates a server-scoped per-workspace sliding-window rate limiter for `POST /api/newborn/cluster/build`.
 */
export function createClusterBuildRateLimiter({
  windowMs = DEFAULT_CLUSTER_BUILD_WINDOW_MS,
  maxPerWindow = DEFAULT_CLUSTER_BUILD_MAX_PER_WINDOW,
  maxWorkspaces = 500
} = {}) {
  const windows = new Map();
  return {
    consume(workspaceId) {
      const now = Date.now();
      const cutoff = now - windowMs;
      const existing = windows.get(workspaceId);
      const recent = existing ? existing.filter((ts) => ts > cutoff) : [];
      if (recent.length >= maxPerWindow) {
        windows.set(workspaceId, recent);
        const retryAfter = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
        return { ok: false, retryAfter, maxPerWindow };
      }
      recent.push(now);
      if (!windows.has(workspaceId) && windows.size >= maxWorkspaces) {
        for (const [k, list] of windows) {
          if (!list.some((ts) => ts > cutoff)) windows.delete(k);
        }
        if (windows.size >= maxWorkspaces) {
          const oldest = windows.keys().next().value;
          if (oldest !== undefined) windows.delete(oldest);
        }
      }
      windows.set(workspaceId, recent);
      return { ok: true, retryAfter: 0, maxPerWindow };
    }
  };
}
