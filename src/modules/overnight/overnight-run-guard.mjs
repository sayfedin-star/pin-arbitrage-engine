/**
 * Canonical Same-UTC-Day Overnight Run Guard (`src/modules/overnight/overnight-run-guard.mjs`)
 *
 * Layer-4 SSOT atomic daily run guard backed by `public.trends_cache` (`cache_kind = 'overnight_state'`,
 * `country = 'US'`, `filter_key = 'run_guard:<YYYY-MM-DD>'`, 48h TTL). Automated runs dedup atomically;
 * manual runs never block and can opt-in (`claimDailyGuard: true` on `all` scope) to suppress duplicate cron runs.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseJsonObject } from '../../utils.mjs';

export const OVERNIGHT_STATE_CACHE_KIND = 'overnight_state';
export const STATE_COUNTRY = 'US';

const RUN_GUARD_PREFIX = 'run_guard:';
const RUN_GUARD_TTL_MS = 48 * 3_600_000;
const UTC_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const normalizeNowMs = (nowMs) => (Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now());
export const normOptStr = (val, maxLen = 128) => (val === null || val === undefined ? null : (String(val).trim().slice(0, maxLen) || null));
export const normScope = (scope) => String(scope ?? 'all').trim().slice(0, 64) || 'all';

export function normalizeUtcDate(utcDate, nowMs) {
  if (utcDate === null || utcDate === undefined || String(utcDate).trim() === '') return new Date(nowMs).toISOString().slice(0, 10);
  const raw = String(utcDate).trim();
  const candidate = raw.length >= 10 ? raw.slice(0, 10) : raw;
  if (!UTC_DATE_RE.test(candidate)) throw new RangeError(`Invalid utcDate (expected YYYY-MM-DD): ${raw.slice(0, 32)}`);
  return candidate;
}

const normalizeGuardScope = (scope) => {
  if (scope === undefined || scope === null) return 'all';
  const raw = String(scope).trim();
  return (!raw || raw.toLowerCase() === 'all') ? 'all' : 'scoped';
};

export async function claimOvernightDailyRunGuard(sql, {
  utcDate, githubRunId = null, triggerOrigin = 'github_schedule',
  workspaceScope = 'all', claimDailyGuard = false, nowMs = Date.now()
} = {}) {
  const effNowMs = normalizeNowMs(nowMs);
  const cleanUtcDate = normalizeUtcDate(utcDate, effNowMs);
  const cleanOrigin = String(triggerOrigin || 'github_schedule').trim().toLowerCase() || 'github_schedule';
  const cleanRunId = normOptStr(githubRunId, 128);
  const cleanScope = normalizeGuardScope(workspaceScope);

  if (cleanOrigin === 'manual') {
    if (claimDailyGuard !== true || cleanScope !== 'all' || typeof sql !== 'function') {
      return { claimed: true, already_ran: false, bypass_reason: 'manual', utc_date: cleanUtcDate, existing: null };
    }
    const filterKey = `${RUN_GUARD_PREFIX}${cleanUtcDate}`;
    const claimedAtIso = new Date(effNowMs).toISOString();
    const expiresAtIso = new Date(effNowMs + RUN_GUARD_TTL_MS).toISOString();
    const payload = {
      utc_date: cleanUtcDate, github_run_id: cleanRunId, trigger_origin: 'manual',
      workspace_scope: 'all', status: 'running', claimed_at: claimedAtIso, completed_at: null, manual_override: true
    };
    try {
      await sql`
        INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
        VALUES (${OVERNIGHT_STATE_CACHE_KIND}, ${STATE_COUNTRY}, ${filterKey}, ${jsonbParam(sql, payload)}, ${expiresAtIso}::timestamptz, ${claimedAtIso}::timestamptz)
        ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
          payload = CASE
            WHEN public.trends_cache.expires_at > ${claimedAtIso}::timestamptz
             AND jsonb_typeof(public.trends_cache.payload) = 'object'
            THEN (public.trends_cache.payload - 'completed_at' - 'failed_at')
                 || jsonb_build_object(
                      'previous_github_run_id', COALESCE(public.trends_cache.payload->>'github_run_id', ''),
                      'previous_trigger_origin', COALESCE(public.trends_cache.payload->>'trigger_origin', '')
                    )
                 || EXCLUDED.payload
            ELSE EXCLUDED.payload
          END,
          expires_at = EXCLUDED.expires_at,
          updated_at = EXCLUDED.updated_at
        RETURNING payload;
      `;
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      return { claimed: true, already_ran: false, bypass_reason: 'guard_error', guard_claimed: false, utc_date: cleanUtcDate, existing: null };
    }
    return { claimed: true, already_ran: false, bypass_reason: 'manual_claimed_guard', guard_claimed: true, utc_date: cleanUtcDate, existing: null };
  }

  if (typeof sql !== 'function') {
    return { claimed: true, already_ran: false, bypass_reason: 'db_unavailable', utc_date: cleanUtcDate, existing: null };
  }
  const filterKey = `${RUN_GUARD_PREFIX}${cleanUtcDate}`;
  const claimedAtIso = new Date(effNowMs).toISOString();
  const expiresAtIso = new Date(effNowMs + RUN_GUARD_TTL_MS).toISOString();
  const payload = {
    utc_date: cleanUtcDate, github_run_id: cleanRunId, trigger_origin: cleanOrigin,
    workspace_scope: normScope(workspaceScope), status: 'running', claimed_at: claimedAtIso, completed_at: null
  };
  try {
    const inserted = await sql`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES (${OVERNIGHT_STATE_CACHE_KIND}, ${STATE_COUNTRY}, ${filterKey}, ${jsonbParam(sql, payload)}, ${expiresAtIso}::timestamptz, ${claimedAtIso}::timestamptz)
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = EXCLUDED.updated_at
      WHERE public.trends_cache.expires_at <= ${claimedAtIso}::timestamptz
         OR COALESCE(public.trends_cache.payload->>'status', '') IN ('cancelled', 'preflight_failed')
      RETURNING payload;
    `;
    if (Array.isArray(inserted) && inserted.length > 0) {
      return { claimed: true, already_ran: false, utc_date: cleanUtcDate, existing: null };
    }
    const existingRows = await sql`
      SELECT payload, expires_at, updated_at FROM public.trends_cache
      WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND} AND country = ${STATE_COUNTRY} AND filter_key = ${filterKey}
      LIMIT 1;
    `;
    const existing = parseJsonObject(existingRows?.[0]?.payload, { fallback: null });
    const existingRunId = normOptStr(existing?.github_run_id, 128);
    if (cleanRunId && existingRunId && existingRunId === cleanRunId) {
      return { claimed: true, already_ran: false, utc_date: cleanUtcDate, existing };
    }
    return { claimed: false, already_ran: true, utc_date: cleanUtcDate, existing };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return { claimed: true, already_ran: false, bypass_reason: 'guard_error', utc_date: cleanUtcDate, existing: null };
  }
}

export async function markOvernightDailyRunCompleted(sql, {
  utcDate, githubRunId = null, status = 'completed', nowMs = Date.now()
} = {}) {
  const effNowMs = normalizeNowMs(nowMs);
  const cleanUtcDate = normalizeUtcDate(utcDate, effNowMs);
  const cleanRunId = normOptStr(githubRunId, 128);
  const cleanStatus = normOptStr(status, 64) || 'completed';
  const completedAtIso = new Date(effNowMs).toISOString();
  if (typeof sql !== 'function') {
    return { updated: false, utc_date: cleanUtcDate, status: cleanStatus, completed_at: completedAtIso, payload: null };
  }
  const filterKey = `${RUN_GUARD_PREFIX}${cleanUtcDate}`;
  const patch = { status: cleanStatus, completed_at: completedAtIso, updated_at: completedAtIso };
  try {
    const rows = cleanRunId
      ? await sql`
          UPDATE public.trends_cache SET payload = payload || ${jsonbParam(sql, patch)}, updated_at = ${completedAtIso}::timestamptz
          WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND} AND country = ${STATE_COUNTRY} AND filter_key = ${filterKey}
            AND (NULLIF(BTRIM(COALESCE(payload->>'github_run_id', '')), '') IS NULL OR payload->>'github_run_id' = ${cleanRunId})
          RETURNING payload;
        `
      : await sql`
          UPDATE public.trends_cache SET payload = payload || ${jsonbParam(sql, patch)}, updated_at = ${completedAtIso}::timestamptz
          WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND} AND country = ${STATE_COUNTRY} AND filter_key = ${filterKey}
          RETURNING payload;
        `;
    return {
      updated: Array.isArray(rows) && rows.length > 0, utc_date: cleanUtcDate, status: cleanStatus,
      completed_at: completedAtIso, payload: parseJsonObject(rows?.[0]?.payload, { fallback: null })
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return { updated: false, utc_date: cleanUtcDate, status: cleanStatus, completed_at: completedAtIso, payload: null };
  }
}
