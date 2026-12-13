/**
 * Post-Serialization Pre-Compression Weak ETag & 304 Conditional Revalidation
 * (`src/http/conditional-cache.mjs`)
 *
 * Registered strictly BEFORE `registerCompressionHook` in `src/server.mjs` so:
 * - Weak ETags (`W/"<sha256>"`) hash final uncompressed serialized bytes (post response-schema serialization)
 * - `304 Not Modified` short-circuits before Brotli/Gzip compression (zero compression CPU)
 * - Tier 1 static immutable/versioned assets pass through untouched
 * - Tier 2 sensitive/unauthenticated/force-refresh/mutating/error routes stay locked to `no-store`
 * - Tier 3 revalidatable JSON GETs & authenticated SSR pages get Weak ETag, `304`, and `GET`/`HEAD` parity
 */

import crypto from 'node:crypto';
import { appendVaryHeader, isCompressibleContentType } from './compression.mjs';

const STRICT_NO_STORE_EXACT_PATHS = new Set([
  '/login',
  '/api/health',
  '/api/workspaces/settings',
  '/api/watchlist',
  '/api/workspaces/cookie'
]);

const STRICT_NO_STORE_PREFIXES = [
  '/api/auth/',
  '/api/internal/',
  '/api/watchlist/',
  '/api/workspaces/cookie/'
];

const BOOL_FORCE_REFRESH_KEYS = new Set([
  'refresh',
  'force',
  'force_refresh',
  'bypass_cache',
  'preview',
  'live'
]);

const PRESENCE_FORCE_REFRESH_KEYS = new Set(['_t', '_ts']);

function normalizePathname(rawUrl) {
  const raw = String(rawUrl || '/');
  const qIdx = raw.indexOf('?');
  const pathPart = qIdx === -1 ? raw : raw.slice(0, qIdx);
  const trimmed = pathPart.replace(/\/+$/, '') || '/';
  return trimmed.toLowerCase();
}

/**
 * Returns true if the request path is locked to Tier 2 `no-store` (sensitive/auth/health/vault).
 */
export function isStrictNoStorePath(request) {
  const pathLower = normalizePathname(request?.url);
  if (STRICT_NO_STORE_EXACT_PATHS.has(pathLower)) return true;
  for (const prefix of STRICT_NO_STORE_PREFIXES) {
    if (pathLower.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Returns true when an explicit force-refresh or cache-buster query param is present.
 */
export function hasForceRefreshQuery(request) {
  const rawUrl = String(request?.url || '');
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return false;
  const queryStr = rawUrl.slice(qIdx + 1);
  if (!queryStr) return false;
  const params = new URLSearchParams(queryStr);
  for (const [rawKey, rawVal] of params.entries()) {
    const key = rawKey.toLowerCase();
    if (PRESENCE_FORCE_REFRESH_KEYS.has(key)) return true;
    if (BOOL_FORCE_REFRESH_KEYS.has(key)) {
      const val = String(rawVal || '').trim().toLowerCase();
      if (val === 'true' || val === '1' || val === 'yes') return true;
    }
  }
  return false;
}

function computeWeakEtag(buf) {
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  return `W/"${hash}"`;
}

function extractOpaqueTag(rawToken) {
  const trimmed = String(rawToken || '').trim();
  if (!trimmed) return null;
  const withoutWeak = trimmed.replace(/^W\//i, '').trim();
  if (withoutWeak.length >= 2 && withoutWeak.startsWith('"') && withoutWeak.endsWith('"')) {
    return withoutWeak;
  }
  return null;
}

/**
 * RFC 9110 §13.1.2 weak entity-tag comparison for `If-None-Match` headers.
 * Supports `*`, weak (`W/"..."`) and strong (`"..."`) tags, and comma-separated lists.
 */
export function matchesIfNoneMatch(ifNoneMatchHeader, targetEtag) {
  if (!ifNoneMatchHeader || !targetEtag) return false;
  const targetOpaque = extractOpaqueTag(targetEtag);
  if (!targetOpaque) return false;

  const raw = Array.isArray(ifNoneMatchHeader)
    ? ifNoneMatchHeader.join(',')
    : String(ifNoneMatchHeader);

  let inQuotes = false;
  let tokenStart = 0;
  for (let i = 0; i <= raw.length; i++) {
    const ch = i < raw.length ? raw[i] : ',';
    if (ch === '"' && (i === 0 || raw[i - 1] !== '\\')) {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ',' && !inQuotes) {
      const part = raw.slice(tokenStart, i).trim();
      tokenStart = i + 1;
      if (!part) continue;
      if (part === '*') return true;
      const candidateOpaque = extractOpaqueTag(part);
      if (candidateOpaque && candidateOpaque === targetOpaque) return true;
    }
  }
  return false;
}

function enforceTier2NoStore(reply, ccLower) {
  if (!ccLower.includes('no-store')) {
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
  }
  if (!reply.hasHeader('pragma')) {
    reply.header('Pragma', 'no-cache');
  }
}

function toPayloadBuffer(payload) {
  if (Buffer.isBuffer(payload)) return payload;
  if (typeof payload === 'string') return Buffer.from(payload, 'utf8');
  if (payload instanceof Uint8Array) {
    return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  return null;
}

/**
 * Registers the 3-tier conditional caching & Weak ETag `onSend` hook on Fastify.
 * MUST be registered before `registerCompressionHook(app)`.
 */
export function registerConditionalCacheHook(app) {
  // Ensure Fastify v5 auto-HEAD routes never re-attach stale Content-Length on 304 Not Modified
  app.addHook('onRoute', (routeOptions) => {
    const methods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method];
    if (!methods.some((m) => String(m).toUpperCase() === 'HEAD')) return;
    const prev = routeOptions.onSend;
    const prevList = Array.isArray(prev) ? prev : (prev ? [prev] : []);
    routeOptions.onSend = [
      ...prevList,
      (_request, reply, payload, done) => {
        if (reply.statusCode === 304) {
          reply.removeHeader('content-length');
          reply.removeHeader('content-encoding');
          done(null, null);
          return;
        }
        done(null, payload);
      }
    ];
  });

  app.addHook('onSend', async (request, reply, payload) => {
    const existingEtag = reply.getHeader('etag');
    const rawCc = reply.getHeader('cache-control');
    const ccStr = Array.isArray(rawCc) ? rawCc.join(', ') : String(rawCc || '');
    const ccLower = ccStr.toLowerCase();

    // Tier 1: Public / immutable / pre-tagged static assets pass through untouched
    if (existingEtag || /\bpublic\b|\bimmutable\b/.test(ccLower)) {
      return payload;
    }

    const method = String(request?.method || 'GET').toUpperCase();
    const status = reply.statusCode;

    if (method === 'OPTIONS' || status === 204 || status === 304) {
      return payload;
    }

    // Tier 2: Non-GET/HEAD, redirects, and all non-200 error responses stay strictly no-store
    if ((method !== 'GET' && method !== 'HEAD') || status !== 200) {
      enforceTier2NoStore(reply, ccLower);
      return payload;
    }

    // Tier 2: Sensitive/auth paths, explicit no-store, or force-refresh query params
    if (ccLower.includes('no-store') || isStrictNoStorePath(request) || hasForceRefreshQuery(request)) {
      enforceTier2NoStore(reply, ccLower);
      return payload;
    }

    // Fail-closed: Only responses explicitly marked `no-cache` (without `no-store`) enter Tier 3
    if (!ccLower.includes('no-cache')) {
      enforceTier2NoStore(reply, ccLower);
      return payload;
    }

    const contentType = String(reply.getHeader('content-type') || '');
    if (!isCompressibleContentType(contentType)) {
      return payload;
    }

    const rawBuf = toPayloadBuffer(payload);
    if (!rawBuf) return payload;

    const etag = computeWeakEtag(rawBuf);
    reply.header('ETag', etag);
    reply.header('Cache-Control', 'private, no-cache');
    reply.removeHeader('pragma');

    if (contentType.toLowerCase().includes('json')) {
      appendVaryHeader(reply, 'Cookie, x-workspace-id, Accept-Encoding');
    } else {
      appendVaryHeader(reply, 'Cookie, Accept-Encoding');
    }

    if (matchesIfNoneMatch(request?.headers?.['if-none-match'], etag)) {
      reply.code(304);
      reply.removeHeader('content-length');
      reply.removeHeader('content-encoding');
      return method === 'HEAD' ? '' : null;
    }

    return payload;
  });
}
