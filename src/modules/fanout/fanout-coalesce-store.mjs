/**
 * Persistent Fan-Out Coalesce Store (`src/modules/fanout/fanout-coalesce-store.mjs`)
 *
 * Persists per-(workspace, prong) 120s coalesce stamps in PG16 `trends_cache`
 * (`cache_kind = 'fanout_coalesce'`, OID 3802 `jsonbParam`) so burst suppression
 * survives VPS restarts without adding schema tables or runtime dependencies.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseJsonObject } from '../../utils.mjs';

const FANOUT_COALESCE_CACHE_KIND = 'fanout_coalesce';

export async function readPersistedFanoutCoalesceMs(sql, coverKeys = []) {
  if (typeof sql !== 'function') return null;
  const cleanKeys = Array.from(new Set(
    (Array.isArray(coverKeys) ? coverKeys : [])
      .map((k) => String(k || '').trim().slice(0, 255))
      .filter(Boolean)
  ));
  if (cleanKeys.length === 0) return null;
  try {
    const rows = await sql`
      SELECT filter_key, payload
      FROM trends_cache
      WHERE cache_kind = ${FANOUT_COALESCE_CACHE_KIND}
        AND country = 'GL'
        AND filter_key = ANY(${cleanKeys}::text[])
        AND expires_at > NOW();
    `;
    let latestMs = null;
    let matchedKey = null;
    for (const row of (Array.isArray(rows) ? rows : [])) {
      const payload = parseJsonObject(row?.payload, { fallback: null });
      const ts = Number(payload?.stamped_at_ms);
      if (Number.isFinite(ts) && ts > 0 && (latestMs === null || ts > latestMs)) {
        latestMs = ts;
        matchedKey = String(row?.filter_key || '');
      }
    }
    return latestMs !== null ? { stampedAtMs: latestMs, key: matchedKey } : null;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return null;
  }
}

export async function writePersistedFanoutCoalesceMs(sql, scopeKey, stampedAtMs, windowMs) {
  if (typeof sql !== 'function') return false;
  const cleanKey = String(scopeKey || '').trim().slice(0, 255);
  const ts = Number(stampedAtMs);
  const ttlSec = Math.max(1, Math.ceil(Number(windowMs || 0) / 1000));
  if (!cleanKey || !Number.isFinite(ts) || ts <= 0 || Number(windowMs || 0) <= 0) return false;
  const payload = {
    scope_key: cleanKey,
    stamped_at_ms: ts,
    window_ms: Number(windowMs),
    updated_at: new Date(ts).toISOString()
  };
  try {
    await sql`
      INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES (
        ${FANOUT_COALESCE_CACHE_KIND},
        'GL',
        ${cleanKey},
        ${jsonbParam(sql, payload)},
        NOW() + MAKE_INTERVAL(secs => ${ttlSec}),
        NOW()
      )
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = EXCLUDED.payload,
        expires_at = EXCLUDED.expires_at,
        updated_at = NOW();
    `;
    return true;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return false;
  }
}
