/**
 * src/modules/workspaces/auth-lane-telemetry-sql.mjs
 *
 * Layer-3 4-Lane Daily Auth Attribution (`trends_cache`: `('auth_lane_daily', 'GL', 'ws:<wid>:<YYYY-MM-DD>')`, 35d TTL).
 * Enforces allowlist validation, `jsonbParam`, explicit `ARRAY[lane::text]`, non-null `COALESCE(delta::bigint, 0)`,
 * inner-`tx` safety (Gate G2), and fatal PG rethrow (Gate G6).
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';

const AUTH_LANE_DAILY_CACHE_KIND = 'auth_lane_daily';
const VALID_AUTH_LANE_SET = new Set(['stage1a_serp', 'folder_intake', 'newborn_hunt', 'related_pins']);

/** Validates an auth telemetry lane against the 4-lane allowlist, returning the canonical lane or `null`. */
export function normalizeAuthLane(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  return VALID_AUTH_LANE_SET.has(clean) ? clean : null;
}

function resolveAuthLaneUtcDate(utcDate, nowMs) {
  if (typeof utcDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(utcDate.trim())) {
    return utcDate.trim();
  }
  const ts = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * Atomically increments the single daily `trends_cache` attribution row
 * `('auth_lane_daily', 'GL', 'ws:' || wid || ':' || utcDate)` with a 35-day TTL.
 */
export async function incrementAuthLaneDailySql(db, workspaceId, {
  authLane = null,
  deltaSum = 0,
  utcDate = null,
  nowMs = Date.now()
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const safeLane = normalizeAuthLane(authLane);
  const rawDelta = Number(deltaSum);
  const safeDelta = Number.isFinite(rawDelta) && rawDelta > 0 ? Math.min(100_000_000, Math.round(rawDelta)) : 0;
  if (typeof db !== 'function' || !wid || !safeLane || safeDelta <= 0) return false;

  const dayStr = resolveAuthLaneUtcDate(utcDate, nowMs);
  const filterKey = `ws:${wid}:${dayStr}`;
  const initPayload = { [safeLane]: safeDelta };

  try {
    await db`
      INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES (
        ${AUTH_LANE_DAILY_CACHE_KIND},
        'GL',
        ${filterKey},
        ${jsonbParam(db, initPayload)},
        NOW() + INTERVAL '35 days',
        NOW()
      )
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = jsonb_set(
          CASE WHEN jsonb_typeof(trends_cache.payload) = 'object' THEN trends_cache.payload ELSE '{}'::jsonb END,
          ARRAY[${safeLane}::text],
          to_jsonb(
            (
              CASE
                WHEN (trends_cache.payload ->> ${safeLane}::text) ~ '^[0-9]{1,18}$'
                THEN (trends_cache.payload ->> ${safeLane}::text)::bigint
                ELSE 0::bigint
              END
            ) + COALESCE(${safeDelta}::bigint, 0::bigint)
          ),
          TRUE
        ),
        expires_at = GREATEST(trends_cache.expires_at, EXCLUDED.expires_at),
        updated_at = NOW();
    `;
    return true;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[auth-session-guard] Auth lane daily increment failed for ws=${wid} lane=${safeLane}:`, redactSecrets(err?.message || String(err)));
    return false;
  }
}
