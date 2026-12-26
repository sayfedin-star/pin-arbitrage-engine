/**
 * Canonical SSOT Overnight State Store (`src/modules/overnight/overnight-state-store.mjs`)
 *
 * Persists overnight orchestrator state in `public.trends_cache` (`cache_kind = 'overnight_state'`,
 * `country = 'US'`) via typed `jsonbParam(sql, payload)` without adding SQL migrations or tables:
 *   - `active_stage`: 10m stage heartbeat (`OVERNIGHT_HEARTBEAT_TTL_MS`, clamped `[60s, 900s]`).
 *   - `run_guard:<YYYY-MM-DD>`: atomic same-UTC-day automated run guard (48h TTL).
 *   - `digest:<YYYY-MM-DD>`: persistent Stage 8 daily audit row for automated runs (35-day TTL).
 *   - `digest_manual:<YYYY-MM-DD>:<runIdOrTs>`: isolated manual digest audit row (35-day TTL).
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseJsonObject, toIsoOrNull, toTimestampMs } from '../../utils.mjs';

export const OVERNIGHT_STATE_CACHE_KIND = 'overnight_state';
export const OVERNIGHT_HEARTBEAT_TTL_MS = 600_000;
export const MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT = 4;

export const OVERNIGHT_STAGE_WORKFLOWS = Object.freeze({
  daily_pulse: 'keyword-intelligence-velocity.yml',
  creator_sync: 'crawler-pipeline.yml',
  taxonomy_harvester: 'taxonomy-harvester.yml',
  creator_profile_metrics: 'creator-profile-metrics.yml',
  domain_intelligence: 'domain-intelligence.yml',
  maintenance_retention: 'overnight-orchestrator.yml',
  kickoff_tail: 'overnight-orchestrator.yml',
  preflight: 'overnight-orchestrator.yml'
});

const STATE_COUNTRY = 'US';
const ACTIVE_STAGE_KEY = 'active_stage';
const RUN_GUARD_PREFIX = 'run_guard:';
const DIGEST_PREFIX = 'digest:';
const DIGEST_MANUAL_PREFIX = 'digest_manual:';
const MIN_HEARTBEAT_TTL_MS = 60_000;
const MAX_HEARTBEAT_TTL_MS = 900_000;
const RUN_GUARD_TTL_MS = 48 * 3_600_000;
const DEFAULT_DIGEST_TTL_DAYS = 35;
const UTC_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const normalizeNowMs = (nowMs) => {
  const n = Number(nowMs);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : Date.now();
};

const clampHeartbeatTtlMs = (ttlMs) => {
  const n = Number(ttlMs);
  const raw = Number.isFinite(n) ? Math.floor(n) : OVERNIGHT_HEARTBEAT_TTL_MS;
  return Math.max(MIN_HEARTBEAT_TTL_MS, Math.min(MAX_HEARTBEAT_TTL_MS, raw));
};

const normOptStr = (val, maxLen = 128) => {
  if (val === null || val === undefined) return null;
  const clean = String(val).trim().slice(0, maxLen);
  return clean || null;
};

const normStage = (stage) => (stage === null || stage === undefined ? '' : String(stage).trim().toLowerCase().slice(0, 64));
const normScope = (scope) => String(scope ?? 'all').trim().slice(0, 64) || 'all';

function normalizeUtcDate(utcDate, nowMs) {
  if (utcDate === null || utcDate === undefined || String(utcDate).trim() === '') {
    return new Date(nowMs).toISOString().slice(0, 10);
  }
  const raw = String(utcDate).trim();
  const candidate = raw.length >= 10 ? raw.slice(0, 10) : raw;
  if (!UTC_DATE_RE.test(candidate)) {
    throw new RangeError(`Invalid utcDate (expected YYYY-MM-DD): ${raw.slice(0, 32)}`);
  }
  return candidate;
}

export async function writeOvernightStageHeartbeat(sql, {
  stage, workflow = null, workspaceScope = 'all', githubRunId = null,
  startedAt = null, ttlMs = OVERNIGHT_HEARTBEAT_TTL_MS, nowMs = Date.now(),
  conditionalExpiresWithinMs = null
} = {}) {
  if (typeof sql !== 'function') return null;
  const cleanStage = normStage(stage);
  if (!cleanStage) return null;

  const effNowMs = normalizeNowMs(nowMs);
  const clampedTtlMs = clampHeartbeatTtlMs(ttlMs);
  const heartbeatAtIso = new Date(effNowMs).toISOString();
  const expiresAtIso = new Date(effNowMs + clampedTtlMs).toISOString();
  const payload = {
    active: true,
    stage: cleanStage,
    workflow: normOptStr(workflow, 128) || OVERNIGHT_STAGE_WORKFLOWS[cleanStage] || null,
    workspace_scope: normScope(workspaceScope),
    github_run_id: normOptStr(githubRunId, 128),
    started_at: toIsoOrNull(startedAt) || heartbeatAtIso,
    heartbeat_at: heartbeatAtIso,
    expires_at: expiresAtIso,
    ttl_ms: clampedTtlMs
  };
  const hasConditional = typeof conditionalExpiresWithinMs !== 'boolean'
    && conditionalExpiresWithinMs !== null && conditionalExpiresWithinMs !== undefined && conditionalExpiresWithinMs !== ''
    && Number.isFinite(Number(conditionalExpiresWithinMs)) && Number(conditionalExpiresWithinMs) > 0;
  const retryAfterSeconds = Math.max(1, Math.ceil(clampedTtlMs / 1000));

  try {
    if (hasConditional) {
      const clampedWindowMs = Math.max(1, Math.min(MAX_HEARTBEAT_TTL_MS, Math.floor(Number(conditionalExpiresWithinMs))));
      const thresholdIso = new Date(effNowMs + clampedWindowMs).toISOString();
      const rows = await sql`
        INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
        VALUES (${OVERNIGHT_STATE_CACHE_KIND}, ${STATE_COUNTRY}, ${ACTIVE_STAGE_KEY}, ${jsonbParam(sql, payload)}, ${expiresAtIso}::timestamptz, ${heartbeatAtIso}::timestamptz)
        ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
          payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = EXCLUDED.updated_at
        WHERE public.trends_cache.expires_at <= ${thresholdIso}::timestamptz
        RETURNING filter_key;
      `;
      const skippedFresh = !Array.isArray(rows) || rows.length === 0;
      return { ...payload, ...(skippedFresh ? { skipped_fresh: true } : {}), remaining_ms: clampedTtlMs, retry_after_seconds: retryAfterSeconds };
    }
    await sql`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES (${OVERNIGHT_STATE_CACHE_KIND}, ${STATE_COUNTRY}, ${ACTIVE_STAGE_KEY}, ${jsonbParam(sql, payload)}, ${expiresAtIso}::timestamptz, ${heartbeatAtIso}::timestamptz)
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = EXCLUDED.updated_at;
    `;
    return { ...payload, remaining_ms: clampedTtlMs, retry_after_seconds: retryAfterSeconds };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return null;
  }
}

export async function readOvernightStageHeartbeat(sql, { nowMs = Date.now() } = {}) {
  if (typeof sql !== 'function') return null;
  const effNowMs = normalizeNowMs(nowMs);
  const nowIso = new Date(effNowMs).toISOString();

  try {
    const rows = await sql`
      SELECT payload, expires_at, updated_at
      FROM public.trends_cache
      WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND}
        AND country = ${STATE_COUNTRY}
        AND filter_key = ${ACTIVE_STAGE_KEY}
        AND expires_at > ${nowIso}::timestamptz
      LIMIT 1;
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || typeof row !== 'object') return null;
    const payload = parseJsonObject(row.payload, { fallback: null });
    if (!payload || payload.active === false) return null;

    const stage = normStage(payload.stage);
    if (!stage) return null;
    const rowExpMs = toTimestampMs(row.expires_at);
    const payExpMs = toTimestampMs(payload.expires_at);
    const expiresAtMs = Number.isFinite(rowExpMs) ? rowExpMs : payExpMs;
    if (!Number.isFinite(expiresAtMs)) return null;

    const remainingMs = expiresAtMs - effNowMs;
    if (remainingMs <= 0) return null;
    const heartbeatAt = toIsoOrNull(payload.heartbeat_at) || toIsoOrNull(row.updated_at);
    return {
      active: true,
      stage,
      workflow: normOptStr(payload.workflow, 128) || OVERNIGHT_STAGE_WORKFLOWS[stage] || null,
      workspace_scope: normScope(payload.workspace_scope),
      github_run_id: normOptStr(payload.github_run_id, 128),
      started_at: toIsoOrNull(payload.started_at) || heartbeatAt,
      heartbeat_at: heartbeatAt,
      expires_at: new Date(expiresAtMs).toISOString(),
      remaining_ms: Math.floor(remainingMs),
      retry_after_seconds: Math.max(1, Math.ceil(remainingMs / 1000))
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return null;
  }
}

export async function clearOvernightStageHeartbeat(sql, {
  githubRunId = null, preserveActiveKickoffTail = false, onlyStage = null, nowMs = Date.now()
} = {}) {
  const cleanRunId = normOptStr(githubRunId, 128);
  const cleanOnlyStage = normStage(onlyStage) || null;
  const keepTail = Boolean(preserveActiveKickoffTail);
  if (typeof sql !== 'function') return { cleared: false, github_run_id: cleanRunId };
  const nowIso = new Date(normalizeNowMs(nowMs)).toISOString();

  try {
    const runIdClause = cleanRunId
      ? sql`AND (expires_at <= ${nowIso}::timestamptz OR NULLIF(BTRIM(COALESCE(payload->>'github_run_id', '')), '') IS NULL OR payload->>'github_run_id' = ${cleanRunId})`
      : sql``;
    const preserveClause = keepTail
      ? sql`AND NOT (payload->>'stage' = 'kickoff_tail' AND expires_at > ${nowIso}::timestamptz)`
      : sql``;
    const stageClause = cleanOnlyStage
      ? sql`AND payload->>'stage' = ${cleanOnlyStage}`
      : sql``;
    const rows = await sql`
      DELETE FROM public.trends_cache
      WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND}
        AND country = ${STATE_COUNTRY}
        AND filter_key = ${ACTIVE_STAGE_KEY}
        ${runIdClause}
        ${preserveClause}
        ${stageClause}
      RETURNING filter_key;
    `;
    return { cleared: Array.isArray(rows) && rows.length > 0, github_run_id: cleanRunId };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return { cleared: false, github_run_id: cleanRunId };
  }
}

export async function claimOvernightDailyRunGuard(sql, {
  utcDate, githubRunId = null, triggerOrigin = 'github_schedule',
  workspaceScope = 'all', nowMs = Date.now()
} = {}) {
  const effNowMs = normalizeNowMs(nowMs);
  const cleanUtcDate = normalizeUtcDate(utcDate, effNowMs);
  const cleanOrigin = String(triggerOrigin || 'github_schedule').trim().toLowerCase() || 'github_schedule';
  const cleanRunId = normOptStr(githubRunId, 128);

  if (cleanOrigin === 'manual') {
    return { claimed: true, already_ran: false, bypass_reason: 'manual', utc_date: cleanUtcDate, existing: null };
  }
  if (typeof sql !== 'function') {
    return { claimed: true, already_ran: false, bypass_reason: 'db_unavailable', utc_date: cleanUtcDate, existing: null };
  }

  const filterKey = `${RUN_GUARD_PREFIX}${cleanUtcDate}`;
  const claimedAtIso = new Date(effNowMs).toISOString();
  const expiresAtIso = new Date(effNowMs + RUN_GUARD_TTL_MS).toISOString();
  const payload = {
    utc_date: cleanUtcDate,
    github_run_id: cleanRunId,
    trigger_origin: cleanOrigin,
    workspace_scope: normScope(workspaceScope),
    status: 'running',
    claimed_at: claimedAtIso,
    completed_at: null
  };

  try {
    const inserted = await sql`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES (${OVERNIGHT_STATE_CACHE_KIND}, ${STATE_COUNTRY}, ${filterKey}, ${jsonbParam(sql, payload)}, ${expiresAtIso}::timestamptz, ${claimedAtIso}::timestamptz)
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = EXCLUDED.payload,
        expires_at = EXCLUDED.expires_at,
        updated_at = EXCLUDED.updated_at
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
          UPDATE public.trends_cache
          SET payload = payload || ${jsonbParam(sql, patch)}, updated_at = ${completedAtIso}::timestamptz
          WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND} AND country = ${STATE_COUNTRY} AND filter_key = ${filterKey}
            AND (NULLIF(BTRIM(COALESCE(payload->>'github_run_id', '')), '') IS NULL OR payload->>'github_run_id' = ${cleanRunId})
          RETURNING payload;
        `
      : await sql`
          UPDATE public.trends_cache
          SET payload = payload || ${jsonbParam(sql, patch)}, updated_at = ${completedAtIso}::timestamptz
          WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND} AND country = ${STATE_COUNTRY} AND filter_key = ${filterKey}
          RETURNING payload;
        `;
    return {
      updated: Array.isArray(rows) && rows.length > 0,
      utc_date: cleanUtcDate, status: cleanStatus, completed_at: completedAtIso,
      payload: parseJsonObject(rows?.[0]?.payload, { fallback: null })
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return { updated: false, utc_date: cleanUtcDate, status: cleanStatus, completed_at: completedAtIso, payload: null };
  }
}

export async function writeOvernightDigestRow(sql, {
  utcDate, githubRunId = null, triggerOrigin = null, payload, ttlDays = DEFAULT_DIGEST_TTL_DAYS, nowMs = Date.now()
} = {}) {
  if (typeof sql !== 'function') return null;
  const effNowMs = normalizeNowMs(nowMs);
  const cleanUtcDate = normalizeUtcDate(utcDate, effNowMs);
  const cleanRunId = normOptStr(githubRunId, 128);
  const rawDays = Number(ttlDays);
  const safeDays = Number.isFinite(rawDays) ? Math.max(1, Math.min(365, Math.floor(rawDays))) : DEFAULT_DIGEST_TTL_DAYS;
  const nowIso = new Date(effNowMs).toISOString();
  const expiresAtIso = new Date(effNowMs + safeDays * 86_400_000).toISOString();
  const baseObj = parseJsonObject(payload, { fallback: {} }) || {};
  const explicitOrigin = String(triggerOrigin ?? '').trim().toLowerCase();
  const payloadOrigin = String(baseObj.trigger_origin ?? '').trim().toLowerCase();
  const resolvedOrigin = explicitOrigin || payloadOrigin;
  const isManual = explicitOrigin === 'manual' || (!explicitOrigin && payloadOrigin === 'manual');
  const storedPayload = {
    ...baseObj,
    utc_date: cleanUtcDate,
    github_run_id: cleanRunId ?? normOptStr(baseObj.github_run_id, 128),
    ...(resolvedOrigin ? { trigger_origin: resolvedOrigin } : {}),
    persisted_at: nowIso
  };
  const manualSuffix = (cleanRunId || String(effNowMs)).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 96) || String(effNowMs);
  const filterKey = isManual ? `${DIGEST_MANUAL_PREFIX}${cleanUtcDate}:${manualSuffix}` : `${DIGEST_PREFIX}${cleanUtcDate}`;

  try {
    await sql`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES (${OVERNIGHT_STATE_CACHE_KIND}, ${STATE_COUNTRY}, ${filterKey}, ${jsonbParam(sql, storedPayload)}, ${expiresAtIso}::timestamptz, ${nowIso}::timestamptz)
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = EXCLUDED.updated_at;
    `;
    return {
      filter_key: filterKey, utc_date: cleanUtcDate, is_manual: isManual,
      expires_at: expiresAtIso, updated_at: nowIso, payload: storedPayload
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return null;
  }
}

export async function readLatestPreviousOvernightDigest(sql, { beforeUtcDate, excludeRunId = null } = {}) {
  if (typeof sql !== 'function') return null;
  const cleanBefore = normalizeUtcDate(beforeUtcDate, Date.now());
  const upperBoundKey = `${DIGEST_PREFIX}${cleanBefore}`;
  const cleanExclude = normOptStr(excludeRunId, 128);

  try {
    const rows = cleanExclude
      ? await sql`
          SELECT filter_key, payload, expires_at, updated_at FROM public.trends_cache
          WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND} AND country = ${STATE_COUNTRY}
            AND filter_key LIKE 'digest:%' AND filter_key < ${upperBoundKey}
            AND COALESCE(payload->>'github_run_id', '') <> ${cleanExclude}
          ORDER BY filter_key DESC LIMIT 1;
        `
      : await sql`
          SELECT filter_key, payload, expires_at, updated_at FROM public.trends_cache
          WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND} AND country = ${STATE_COUNTRY}
            AND filter_key LIKE 'digest:%' AND filter_key < ${upperBoundKey}
          ORDER BY filter_key DESC LIMIT 1;
        `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || typeof row !== 'object') return null;
    const payload = parseJsonObject(row.payload, { fallback: null });
    if (!payload) return null;

    const filterKey = normOptStr(row.filter_key, 255);
    if (filterKey && (!filterKey.startsWith(DIGEST_PREFIX) || filterKey >= upperBoundKey)) return null;
    const rowRunId = normOptStr(payload.github_run_id, 128);
    if (cleanExclude && rowRunId && rowRunId === cleanExclude) return null;

    const utcDate = (filterKey && filterKey.startsWith(DIGEST_PREFIX))
      ? filterKey.slice(DIGEST_PREFIX.length)
      : normOptStr(payload.utc_date, 32);
    return {
      filter_key: filterKey || (utcDate ? `${DIGEST_PREFIX}${utcDate}` : null),
      utc_date: utcDate,
      payload,
      updated_at: toIsoOrNull(row.updated_at) || toIsoOrNull(payload.persisted_at)
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return null;
  }
}
