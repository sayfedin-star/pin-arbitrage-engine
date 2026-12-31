/**
 * scripts/lib/keyword-fleet-manifest.mjs
 *
 * Stage-0 Daily Pulse snapshot manifest (`trends_cache` `daily_pulse_manifest`),
 * soft wall-clock latch, and atomic transient/Phase-1A auth deferral counters (`<= 240 NL`, 0 SCCs).
 * Re-exports `evaluateAndDispatchDailyPulseResume` from `./keyword-fleet-resume.mjs`.
 */

import crypto from 'node:crypto';
import { jsonbParam } from '../../src/db/client.mjs';
import {
  normalizePositiveIntList as normalizePositiveIdList,
  dedupePositiveIdListPreserveOrder
} from '../../src/lib/validators.mjs';
import { parseJsonObject, toIsoOrNull } from '../../src/utils.mjs';
import { TRENDS_CACHE_KINDS } from '../../src/lib/trends-cache-kinds.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

export { evaluateAndDispatchDailyPulseResume } from './keyword-fleet-resume.mjs';

const DAILY_PULSE_MANIFEST_CACHE_KIND = TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST;

export function buildDailyPulseManifestKey({ mode = 'keyword_sweep', workspaceId = null, folderId = null, intakeBatchId = '' } = {}) {
  const scopeTag = folderId
    ? `f${folderId}`
    : (intakeBatchId ? `b${String(intakeBatchId).slice(0, 48)}` : (workspaceId !== null ? `w${workspaceId}` : 'all'));
  return `daily-pulse:${String(mode || 'keyword_sweep')}:${scopeTag}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`.slice(0, 255);
}

export async function saveDailyPulseManifestSnapshot(sql, {
  key = '',
  mode = 'keyword_sweep',
  workspaceId = null,
  folderId = null,
  intakeBatchId = '',
  serpKeywordIds = [],
  velocityKeywordIds = [],
  expansionKeywordIds = [],
  targetUtcDate = null,
  triggerSource = null,
  scopeKey = null,
  githubRunId = null,
  runStartedAt = null,
  env = null
} = {}) {
  const cleanKey = String(key || '').trim().slice(0, 255);
  if (typeof sql !== 'function' || !cleanKey) return '';
  const cleanTargetUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(targetUtcDate || '').trim())
    ? String(targetUtcDate).trim()
    : null;
  const cleanTriggerSource = String(triggerSource || '').trim().toLowerCase().slice(0, 64) || null;
  const cleanScopeKey = String(scopeKey || '').trim().slice(0, 128) || null;
  const rawRunId = githubRunId ?? env?.GITHUB_RUN_ID ?? null;
  const cleanRunId = (rawRunId !== null && rawRunId !== undefined && typeof rawRunId !== 'boolean' && String(rawRunId).trim())
    ? String(rawRunId).trim().slice(0, 64)
    : null;
  const createdAt = new Date().toISOString();
  const cleanRunStartedAt = toIsoOrNull(runStartedAt ?? env?.RUN_STARTED_AT) || createdAt;
  const payload = {
    version: 1,
    mode: String(mode || 'keyword_sweep'),
    workspace_id: toPositiveIntOrNull(workspaceId),
    folder_id: toPositiveIntOrNull(folderId),
    intake_batch_id: String(intakeBatchId || '').trim(),
    serp_keyword_ids: dedupePositiveIdListPreserveOrder(serpKeywordIds),
    velocity_keyword_ids: normalizePositiveIdList(velocityKeywordIds),
    expansion_keyword_ids: normalizePositiveIdList(expansionKeywordIds),
    ...(cleanTargetUtcDate ? { target_utc_date: cleanTargetUtcDate } : {}),
    ...(cleanTriggerSource ? { trigger_source: cleanTriggerSource } : {}),
    ...(cleanScopeKey ? { scope_key: cleanScopeKey } : {}),
    ...(cleanRunId ? { github_run_id: cleanRunId } : {}),
    transient_deferred_count: 0,
    run_started_at: cleanRunStartedAt,
    created_at: createdAt
  };
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (${DAILY_PULSE_MANIFEST_CACHE_KIND}, 'GL', ${cleanKey}, ${jsonbParam(sql, payload)}, NOW() + INTERVAL '24 hours', NOW())
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = EXCLUDED.payload,
      expires_at = EXCLUDED.expires_at,
      updated_at = NOW();
  `;
  return cleanKey;
}

export async function loadDailyPulseManifestSnapshot(sql, manifestKey = '') {
  const cleanKey = String(manifestKey || '').trim().slice(0, 255);
  if (typeof sql !== 'function' || !cleanKey) return null;
  const rows = await sql`
    SELECT payload
    FROM trends_cache
    WHERE cache_kind = ${DAILY_PULSE_MANIFEST_CACHE_KIND}
      AND country = 'GL'
      AND filter_key = ${cleanKey}
      AND expires_at > NOW()
    LIMIT 1;
  `;
  const payload = parseJsonObject(rows?.[0]?.payload, { fallback: null });
  if (!payload) return null;
  const rawDeferred = Number(payload.transient_deferred_count);
  const rawPhase1aAuthDeferred = Number(payload.phase1a_auth_deferred_count);
  const cleanTargetUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(payload.target_utc_date || '').trim())
    ? String(payload.target_utc_date).trim()
    : null;
  return {
    mode: String(payload.mode || 'keyword_sweep'),
    workspaceId: toPositiveIntOrNull(payload.workspace_id),
    folderId: toPositiveIntOrNull(payload.folder_id),
    intakeBatchId: String(payload.intake_batch_id || '').trim(),
    serpKeywordIds: dedupePositiveIdListPreserveOrder(payload.serp_keyword_ids),
    velocityKeywordIds: normalizePositiveIdList(payload.velocity_keyword_ids),
    expansionKeywordIds: normalizePositiveIdList(payload.expansion_keyword_ids),
    targetUtcDate: cleanTargetUtcDate,
    triggerSource: String(payload.trigger_source || '').trim().toLowerCase() || null,
    scopeKey: String(payload.scope_key || '').trim() || null,
    githubRunId: payload.github_run_id ? (String(payload.github_run_id).trim() || null) : null,
    runStartedAt: toIsoOrNull(payload.run_started_at || payload.created_at),
    softWallClockHit: Boolean(payload.soft_wall_clock_hit === true),
    phase1aSoftWallClockHit: Boolean(payload.phase1a_soft_wall_clock_hit === true),
    phase1aAuthDeferredCount: Number.isFinite(rawPhase1aAuthDeferred) && rawPhase1aAuthDeferred > 0 ? Math.trunc(rawPhase1aAuthDeferred) : 0,
    transientDeferredCount: Number.isFinite(rawDeferred) && rawDeferred > 0 ? Math.trunc(rawDeferred) : 0
  };
}

function toSafeNowIso(nowMs) {
  if (nowMs === null || nowMs === undefined || nowMs === '' || typeof nowMs === 'boolean') {
    return new Date().toISOString();
  }
  const parsed = Number(nowMs);
  const d = Number.isFinite(parsed) ? new Date(parsed) : new Date();
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date().toISOString();
}

function parseWorkerIdx(workerIndex) {
  return workerIndex !== null && workerIndex !== undefined && Number.isFinite(Number(workerIndex))
    ? Math.max(0, Math.trunc(Number(workerIndex))) : null;
}

export async function recordDailyPulsePhase1ASoftWallClockHit(sql, {
  manifestKey = '', workerIndex = null, completedCount = 0, assignedCount = 0, nowMs = Date.now()
} = {}) {
  const cleanKey = String(manifestKey || '').trim().slice(0, 255);
  if (typeof sql !== 'function' || !cleanKey) return false;
  const patch = {
    phase1a_soft_wall_clock_hit: true,
    phase1a_soft_wall_clock_worker: parseWorkerIdx(workerIndex),
    phase1a_soft_wall_clock_completed: Math.max(0, Math.trunc(Number(completedCount) || 0)),
    phase1a_soft_wall_clock_assigned: Math.max(0, Math.trunc(Number(assignedCount) || 0)),
    phase1a_soft_wall_clock_at: toSafeNowIso(nowMs)
  };
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (${DAILY_PULSE_MANIFEST_CACHE_KIND}, 'GL', ${cleanKey}, ${jsonbParam(sql, patch)}, NOW() + INTERVAL '24 hours', NOW())
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = (CASE WHEN jsonb_typeof(trends_cache.payload) = 'object' THEN trends_cache.payload ELSE '{}'::jsonb END) || EXCLUDED.payload,
      updated_at = NOW();`;
  return true;
}

export async function recordDailyPulseSoftWallClockHit(sql, {
  manifestKey = '', workerIndex = null, remainingCount = 0, nowMs = Date.now()
} = {}) {
  const cleanKey = String(manifestKey || '').trim().slice(0, 255);
  if (typeof sql !== 'function' || !cleanKey) return false;
  const patch = {
    soft_wall_clock_hit: true,
    soft_wall_clock_worker: parseWorkerIdx(workerIndex),
    soft_wall_clock_remaining: Math.max(0, Math.trunc(Number(remainingCount) || 0)),
    soft_wall_clock_at: toSafeNowIso(nowMs)
  };
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (${DAILY_PULSE_MANIFEST_CACHE_KIND}, 'GL', ${cleanKey}, ${jsonbParam(sql, patch)}, NOW() + INTERVAL '24 hours', NOW())
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = (CASE WHEN jsonb_typeof(trends_cache.payload) = 'object' THEN trends_cache.payload ELSE '{}'::jsonb END) || EXCLUDED.payload,
      updated_at = NOW();`;
  return true;
}

export async function recordDailyPulseTransientDeferrals(sql, {
  manifestKey = '', workerIndex = null, deferredCount = 0, nowMs = Date.now()
} = {}) {
  const cleanKey = String(manifestKey || '').trim().slice(0, 255);
  const safeDelta = Math.min(100_000_000, Math.max(0, Math.trunc(Number(deferredCount) || 0)));
  if (typeof sql !== 'function' || !cleanKey || safeDelta <= 0) return false;
  const patch = {
    transient_deferred_count: safeDelta,
    transient_deferred_worker: parseWorkerIdx(workerIndex),
    transient_deferred_at: toSafeNowIso(nowMs)
  };
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (${DAILY_PULSE_MANIFEST_CACHE_KIND}, 'GL', ${cleanKey}, ${jsonbParam(sql, patch)}, NOW() + INTERVAL '24 hours', NOW())
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = (
        (CASE WHEN jsonb_typeof(trends_cache.payload) = 'object' THEN trends_cache.payload ELSE '{}'::jsonb END)
        || EXCLUDED.payload
        || jsonb_build_object(
          'transient_deferred_count',
          LEAST(999999999::bigint, (CASE WHEN (trends_cache.payload->>'transient_deferred_count') ~ '^[0-9]{1,9}$'
            THEN (trends_cache.payload->>'transient_deferred_count')::bigint ELSE 0::bigint END) + ${safeDelta}::bigint)::int
        )
      ), updated_at = NOW();`;
  return true;
}

export async function recordDailyPulsePhase1AAuthDeferrals(sql, {
  manifestKey = '', workerIndex = null, deferredCount = 0, nowMs = Date.now()
} = {}) {
  const cleanKey = String(manifestKey || '').trim().slice(0, 255);
  const safeDelta = Math.min(100_000_000, Math.max(0, Math.trunc(Number(deferredCount) || 0)));
  if (typeof sql !== 'function' || !cleanKey || safeDelta <= 0) return false;
  const patch = {
    phase1a_auth_deferred_count: safeDelta,
    phase1a_auth_deferred_worker: parseWorkerIdx(workerIndex),
    phase1a_auth_deferred_at: toSafeNowIso(nowMs)
  };
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (${DAILY_PULSE_MANIFEST_CACHE_KIND}, 'GL', ${cleanKey}, ${jsonbParam(sql, patch)}, NOW() + INTERVAL '24 hours', NOW())
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = (
        (CASE WHEN jsonb_typeof(trends_cache.payload) = 'object' THEN trends_cache.payload ELSE '{}'::jsonb END)
        || EXCLUDED.payload
        || jsonb_build_object(
          'phase1a_auth_deferred_count',
          LEAST(999999999::bigint, (CASE WHEN (trends_cache.payload->>'phase1a_auth_deferred_count') ~ '^[0-9]{1,9}$'
            THEN (trends_cache.payload->>'phase1a_auth_deferred_count')::bigint ELSE 0::bigint END) + ${safeDelta}::bigint)::int
        )
      ), updated_at = NOW();`;
  return true;
}
