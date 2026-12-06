/**
 * Persistent PostgreSQL TTL-Backed Visual Lens Cache Service
 *
 * Pure Architecture: Persistent PostgreSQL storage (`pin_visual_search_cache` table, 7-day TTL)
 *
 * Features:
 * - Fast persistent indexed reads from Unified PostgreSQL
 * - 7-day automatic TTL expiration
 * - Zero loss on server restarts
 * - In-flight promise deduplication to coalesce simultaneous requests
 */

import { jsonbParam } from '../../db/client.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';

const inflightRequests = new Map();
const seedPinMemoryCache = new Map();
const MAX_SEED_PIN_CACHE = 500;

function resolveVisualWorkspaceId(optionsOrEnv = null) {
  if (typeof optionsOrEnv === 'number' || typeof optionsOrEnv === 'string') {
    return parsePositiveWorkspaceId(optionsOrEnv) || DEFAULT_WORKSPACE_ID;
  }
  return parsePositiveWorkspaceId(optionsOrEnv?.workspaceId ?? optionsOrEnv?.workspace_id) || DEFAULT_WORKSPACE_ID;
}

function makeVisualCacheKey(workspaceId, cleanPin) {
  return `ws:${workspaceId}:${cleanPin}`;
}

function rememberSeedPin(cacheKey, seedPin, ttlDays = 7) {
  if (!cacheKey || !seedPin || typeof seedPin !== 'object') return;
  const expiresAt = Date.now() + Math.max(1, Number(ttlDays) || 7) * 86_400_000;
  seedPinMemoryCache.delete(cacheKey);
  seedPinMemoryCache.set(cacheKey, { seedPin, expiresAt });
  while (seedPinMemoryCache.size > MAX_SEED_PIN_CACHE) {
    const oldest = seedPinMemoryCache.keys().next().value;
    if (oldest === undefined) break;
    seedPinMemoryCache.delete(oldest);
  }
}

function recallSeedPin(cacheKey) {
  const entry = seedPinMemoryCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    seedPinMemoryCache.delete(cacheKey);
    return null;
  }
  return entry.seedPin;
}

export async function getCachedVisualSearchMatches(sql, pinId, optionsOrEnv = null) {
  const cleanPin = String(pinId || '').trim();
  if (!cleanPin) return null;
  const wid = resolveVisualWorkspaceId(optionsOrEnv);
  const cacheKey = makeVisualCacheKey(wid, cleanPin);

  // Pure PostgreSQL `pin_visual_search_cache` storage (composite PK: workspace_id, pin_id)
  if (!sql) return null;
  try {
    const [row] = await sql`
      SELECT matches, created_at, expires_at
      FROM pin_visual_search_cache
      WHERE workspace_id = ${wid}
        AND pin_id = ${cleanPin}
        AND expires_at > NOW()
      LIMIT 1;
    `;

    if (row && Array.isArray(row.matches) && row.matches.length > 0) {
      return {
        cached: true,
        source: 'postgres_hub',
        matches: row.matches,
        seed_pin: recallSeedPin(cacheKey),
        cached_at: row.created_at,
        expires_at: row.expires_at
      };
    }
  } catch (err) {
    console.warn(`[visual-lens-cache] Cache lookup error for ws=${wid} pin=${cleanPin}:`, err.message);
  }

  return null;
}

/**
 * Purge Expired Visual Search Cache Records
 * Executes opportunistically (2% probability on write) or via scheduled pulse
 */
export async function purgeExpiredVisualCache(sql, batchLimit = 500) {
  if (!sql) return 0;
  try {
    const res = await sql`
      WITH expired_rows AS (
        SELECT workspace_id, pin_id
        FROM pin_visual_search_cache
        WHERE expires_at <= NOW()
        ORDER BY workspace_id ASC, pin_id ASC
        LIMIT ${batchLimit}
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM pin_visual_search_cache pvsc
      USING expired_rows er
      WHERE pvsc.workspace_id = er.workspace_id
        AND pvsc.pin_id = er.pin_id
      RETURNING pvsc.pin_id;
    `;
    return res.length;
  } catch (err) {
    console.warn(`[visual-lens-cache] Eviction purge warning:`, err.message);
    return 0;
  }
}

export async function setCachedVisualSearchMatches(sql, pinId, matches, ttlDays = 7, optionsOrEnv = null, seedPin = null) {
  const cleanPin = String(pinId || '').trim();
  if (!cleanPin || !Array.isArray(matches) || matches.length === 0) return false;
  const wid = resolveVisualWorkspaceId(optionsOrEnv);
  const cacheKey = makeVisualCacheKey(wid, cleanPin);
  if (seedPin && typeof seedPin === 'object') {
    rememberSeedPin(cacheKey, seedPin, ttlDays);
  }

  // Write to Postgres using strict parameterized make_interval
  if (!sql) return true;
  const safeDays = Math.max(1, Math.min(90, Math.round(Number(ttlDays) || 7)));
  try {
    await sql`
      INSERT INTO pin_visual_search_cache (workspace_id, pin_id, matches, created_at, expires_at)
      VALUES (
        ${wid},
        ${cleanPin},
        ${jsonbParam(sql, matches)},
        NOW(),
        NOW() + make_interval(days => ${safeDays}::int)
      )
      ON CONFLICT (workspace_id, pin_id) DO UPDATE SET
        matches = CASE
          WHEN jsonb_typeof(EXCLUDED.matches) = 'array' AND jsonb_array_length(EXCLUDED.matches) > 0
          THEN EXCLUDED.matches
          ELSE pin_visual_search_cache.matches
        END,
        created_at = NOW(),
        expires_at = NOW() + make_interval(days => ${safeDays}::int);
    `;

    // Opportunistic cleanup: 2% probability on write
    if (Math.random() < 0.02) {
      purgeExpiredVisualCache(sql).catch((err) => {
        console.warn(`[visual-lens-cache] Opportunistic purge error:`, err.message);
      });
    }

    return true;
  } catch (err) {
    console.warn(`[visual-lens-cache] Cache write error for ws=${wid} pin=${cleanPin}:`, err.message);
    return false;
  }
}

/**
 * Coalesced fetch helper: checks persistent PostgreSQL cache, executes fetcher if miss, and writes back.
 */
export async function getOrFetchVisualSearchMatches(sql, pinId, fetcherFn, optionsOrEnv = null) {
  const cleanPin = String(pinId || '').trim();
  if (!cleanPin) throw new Error('pinId is required');
  const wid = resolveVisualWorkspaceId(optionsOrEnv);
  const cacheKey = makeVisualCacheKey(wid, cleanPin);
  const wsOpts = { workspaceId: wid };

  // 1. Check persistent PostgreSQL database cache
  const cached = await getCachedVisualSearchMatches(sql, cleanPin, wsOpts);
  if (cached) {
    return {
      success: true,
      pin_id: cleanPin,
      matches: cached.matches,
      seed_pin: cached.seed_pin || null,
      cached: true,
      source: cached.source || 'cache',
      expires_at: cached.expires_at
    };
  }

  // 2. Coalesce concurrent in-flight requests for the same (workspace, pin)
  if (inflightRequests.has(cacheKey)) {
    return await inflightRequests.get(cacheKey);
  }

  // Safety bound against memory growth
  if (inflightRequests.size > 500) {
    const oldestKey = inflightRequests.keys().next().value;
    if (oldestKey) inflightRequests.delete(oldestKey);
  }

  const fetchPromise = Promise.resolve()
    .then(() => fetcherFn(cleanPin))
    .then(async (result) => {
      if (result?.success && Array.isArray(result.matches) && result.matches.length > 0) {
        await setCachedVisualSearchMatches(sql, cleanPin, result.matches, 7, wsOpts, result.seed_pin || null);
      }
      return result;
    })
    .finally(() => {
      if (inflightRequests.get(cacheKey) === fetchPromise) {
        inflightRequests.delete(cacheKey);
      }
    });

  inflightRequests.set(cacheKey, fetchPromise);
  return await fetchPromise;
}

export async function invalidateCachedVisualSearchMatches(sql, pinId, optionsOrEnv = null) {
  const cleanPin = String(pinId || '').trim();
  if (!cleanPin) return;
  const wid = resolveVisualWorkspaceId(optionsOrEnv);
  seedPinMemoryCache.delete(makeVisualCacheKey(wid, cleanPin));
  if (!sql || typeof sql !== 'function') return;
  await sql`
    DELETE FROM pin_visual_search_cache
    WHERE workspace_id = ${wid} AND pin_id = ${cleanPin};
  `.catch(() => {});
}