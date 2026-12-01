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

const inflightRequests = new Map();
const seedPinMemoryCache = new Map();
const MAX_SEED_PIN_CACHE = 500;

function rememberSeedPin(cleanPin, seedPin, ttlDays = 7) {
  if (!cleanPin || !seedPin || typeof seedPin !== 'object') return;
  const expiresAt = Date.now() + Math.max(1, Number(ttlDays) || 7) * 86_400_000;
  seedPinMemoryCache.delete(cleanPin);
  seedPinMemoryCache.set(cleanPin, { seedPin, expiresAt });
  while (seedPinMemoryCache.size > MAX_SEED_PIN_CACHE) {
    const oldest = seedPinMemoryCache.keys().next().value;
    if (oldest === undefined) break;
    seedPinMemoryCache.delete(oldest);
  }
}

function recallSeedPin(cleanPin) {
  const entry = seedPinMemoryCache.get(cleanPin);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    seedPinMemoryCache.delete(cleanPin);
    return null;
  }
  return entry.seedPin;
}

export async function getCachedVisualSearchMatches(sql, pinId, _env = null) {
  const cleanPin = String(pinId || '').trim();
  if (!cleanPin) return null;

  // Pure PostgreSQL `pin_visual_search_cache` storage
  if (!sql) return null;
  try {
    const [row] = await sql`
      SELECT matches, created_at, expires_at
      FROM pin_visual_search_cache
      WHERE pin_id = ${cleanPin}
        AND expires_at > NOW()
      LIMIT 1;
    `;

    if (row && Array.isArray(row.matches) && row.matches.length > 0) {
      return {
        cached: true,
        source: 'postgres_hub',
        matches: row.matches,
        seed_pin: recallSeedPin(cleanPin),
        cached_at: row.created_at,
        expires_at: row.expires_at
      };
    }
  } catch (err) {
    console.warn(`[visual-lens-cache] Cache lookup error for pin ${cleanPin}:`, err.message);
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
        SELECT pin_id
        FROM pin_visual_search_cache
        WHERE expires_at <= NOW()
        ORDER BY pin_id ASC
        LIMIT ${batchLimit}
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM pin_visual_search_cache
      WHERE pin_id IN (SELECT pin_id FROM expired_rows)
      RETURNING pin_id;
    `;
    return res.length;
  } catch (err) {
    console.warn(`[visual-lens-cache] Eviction purge warning:`, err.message);
    return 0;
  }
}

export async function setCachedVisualSearchMatches(sql, pinId, matches, ttlDays = 7, _env = null, seedPin = null) {
  const cleanPin = String(pinId || '').trim();
  if (!cleanPin || !Array.isArray(matches) || matches.length === 0) return false;
  if (seedPin && typeof seedPin === 'object') {
    rememberSeedPin(cleanPin, seedPin, ttlDays);
  }

  // Write to Postgres
  if (!sql) return true;
  try {
    await sql`
      INSERT INTO pin_visual_search_cache (pin_id, matches, created_at, expires_at)
      VALUES (
        ${cleanPin},
        ${jsonbParam(sql, matches)},
        NOW(),
        NOW() + (${ttlDays} || ' days')::interval
      )
      ON CONFLICT (pin_id) DO UPDATE SET
        matches = CASE 
          WHEN jsonb_typeof(EXCLUDED.matches) = 'array' AND jsonb_array_length(EXCLUDED.matches) > 0 
          THEN EXCLUDED.matches 
          ELSE pin_visual_search_cache.matches 
        END,
        created_at = NOW(),
        expires_at = NOW() + (${ttlDays} || ' days')::interval;
    `;

    // Opportunistic cleanup: 2% probability on write
    if (Math.random() < 0.02) {
      purgeExpiredVisualCache(sql).catch((err) => {
        console.warn(`[visual-lens-cache] Opportunistic purge error:`, err.message);
      });
    }

    return true;
  } catch (err) {
    console.warn(`[visual-lens-cache] Cache write error for pin ${cleanPin}:`, err.message);
    return false;
  }
}

/**
 * Coalesced fetch helper: checks persistent PostgreSQL cache, executes fetcher if miss, and writes back.
 */
export async function getOrFetchVisualSearchMatches(sql, pinId, fetcherFn, env = null) {
  const cleanPin = String(pinId || '').trim();
  if (!cleanPin) throw new Error('pinId is required');

  // 1. Check persistent PostgreSQL database cache
  const cached = await getCachedVisualSearchMatches(sql, cleanPin, env);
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

  // 2. Coalesce concurrent in-flight requests for the same pin
  if (inflightRequests.has(cleanPin)) {
    return await inflightRequests.get(cleanPin);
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
        await setCachedVisualSearchMatches(sql, cleanPin, result.matches, 7, env, result.seed_pin || null);
      }
      return result;
    })
    .finally(() => {
      if (inflightRequests.get(cleanPin) === fetchPromise) {
        inflightRequests.delete(cleanPin);
      }
    });

  inflightRequests.set(cleanPin, fetchPromise);
  return await fetchPromise;
}