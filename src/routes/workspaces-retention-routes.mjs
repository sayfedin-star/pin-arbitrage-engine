/**
 * src/routes/workspaces-retention-routes.mjs
 *
 * Layer-5 Workspace Storage Telemetry & Manual Opt-In Retention Pruner Routes (`<= 418 NL`, 0 SCCs):
 * - `GET /api/workspaces/storage`: live host disk capacity (including monitored `mount_path`),
 *   alert levels (`ok` / `warning` >= 70% / `critical` >= 85%), PostgreSQL DB + top-5 table sizes
 *   (including TOAST & dead tuples), and workspace-scoped residual promoted-ads telemetry.
 * - `POST /api/workspaces/retention/prune`: strictly workspace-scoped manual dry-run preview or execution
 *   (`WS1 === WSN`, Class A/B/C) guarded by unified per-workspace in-process + PG16 advisory locks.
 * - `POST /api/workspaces/retention/clear-promoted`: workspace-scoped PK-indexed promoted-ads reclamation,
 *   synchronous `folder_summary_stats` reset, workspace cache invalidation, and non-blocking TRUNCATE/VACUUM.
 */

import { runTelemetryRetentionPruner } from '../modules/system/retention-pruner.mjs';
import {
  acquireRetentionLock,
  isRetentionBusyInProcess
} from '../modules/system/retention-locks.mjs';
import {
  readWorkspacePromotedAdsTelemetry,
  reclaimWorkspacePromotedAds
} from '../modules/system/promoted-reclamation.mjs';
import { collectDiskTelemetry } from '../db/disk-telemetry.mjs';
import { parseStrictFiniteNumber } from '../lib/validators.mjs';
import { invalidateWorkspaceCaches } from '../lib/cache-registry.mjs';
import { jsonResponse, invalidateWorkspaceEdgeCache } from '../http/security-and-response.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId
} from '../modules/workspaces/context.mjs';
import { hasOwn, isPlainObj } from './route-helpers.mjs';
import {
  WORKSPACE_STORAGE_200_SCHEMA,
  WORKSPACE_RETENTION_PRUNE_200_SCHEMA,
  WORKSPACE_RETENTION_CLEAR_PROMOTED_200_SCHEMA
} from './schemas/hot-responses.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';

const NO_STORE_HEADER = 'private, no-store, no-cache, must-revalidate';
const DEFAULT_PRUNE_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_TRACKED_KEYS = 256;

function resolvePruneCooldownMs(env) {
  const raw = env?.PAE_RETENTION_PRUNE_COOLDOWN_MS ?? process.env.PAE_RETENTION_PRUNE_COOLDOWN_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_PRUNE_COOLDOWN_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.min(300_000, Math.trunc(parsed)) : DEFAULT_PRUNE_COOLDOWN_MS;
}

function parsePruneRequestBody(body) {
  if (!isPlainObj(body)) {
    return { error: 'Request body must be a JSON object.' };
  }
  let dryRun = true;
  if (hasOwn(body, 'dry_run') && body.dry_run !== undefined) {
    if (typeof body.dry_run !== 'boolean') {
      return { error: 'dry_run must be a boolean.' };
    }
    dryRun = body.dry_run;
  }
  let retentionDays = null;
  if (hasOwn(body, 'retention_days') && body.retention_days !== undefined) {
    const raw = body.retention_days;
    const parsed = (raw === null || raw === '' || typeof raw === 'boolean') ? null : parseStrictFiniteNumber(raw);
    if (parsed === null || !Number.isInteger(parsed) || parsed < 30 || parsed > 3650) {
      return { error: 'Invalid retention_days. Expected integer between 30 and 3650.' };
    }
    retentionDays = parsed;
  }
  return { dryRun, retentionDays };
}

function recordCooldownStamp(map, key, nowMs) {
  if (map.size >= MAX_COOLDOWN_TRACKED_KEYS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, nowMs);
}

export function registerWorkspaceRetentionRoutes(app) {
  const cooldownMapBySql = new WeakMap();
  const getCooldownMap = (sqlRef) => {
    const key = sqlRef.noRetry || sqlRef;
    let map = cooldownMapBySql.get(key);
    if (!map) {
      map = new Map();
      cooldownMapBySql.set(key, map);
    }
    return map;
  };

  // GET /api/workspaces/storage — live host disk telemetry, PG top-5 tables & workspace promoted-ads residual signal
  app.get('/api/workspaces/storage', buildOkResponseSchema(WORKSPACE_STORAGE_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    const [disk, promotedAds] = await Promise.all([
      collectDiskTelemetry({ sql, env }),
      readWorkspacePromotedAdsTelemetry(sql, numericWid)
    ]);
    return jsonResponse({
      success: true,
      workspace_id: numericWid,
      disk: { ...disk, promoted_ads: promotedAds }
    }, 200, -1);
  });

  // POST /api/workspaces/retention/prune — workspace-scoped dry-run preview or manual prune (`WS1 === WSN`)
  app.post('/api/workspaces/retention/prune', buildOkResponseSchema(WORKSPACE_RETENTION_PRUNE_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

    let rawBody;
    try {
      rawBody = typeof request.json === 'function' ? await request.json() : (request.body ?? {});
    } catch (_) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Malformed JSON request body.' }, 400, -1);
    }

    const parsed = parsePruneRequestBody(rawBody);
    if (parsed.error) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: parsed.error }, 400, -1);
    }
    if (!sql || typeof sql !== 'function') {
      return jsonResponse({
        success: false,
        error: 'DB_UNAVAILABLE',
        message: 'Database connection unavailable.'
      }, 503, -1);
    }

    const scopeKey = sql.noRetry || sql;
    if (isRetentionBusyInProcess(scopeKey, numericWid)) {
      return jsonResponse({
        success: false,
        error: 'PRUNE_IN_PROGRESS',
        code: 'PRUNE_IN_PROGRESS',
        message: 'A telemetry retention prune is already running. Retry once the active run completes.'
      }, 409, -1, { 'Retry-After': '5' });
    }

    const cooldownMs = resolvePruneCooldownMs(env);
    const cooldownKey = `${numericWid}:${parsed.dryRun ? 'dry' : 'live'}`;
    const lastPruneCompletedAt = getCooldownMap(sql);
    if (cooldownMs > 0) {
      const lastDoneAt = lastPruneCompletedAt.get(cooldownKey);
      if (lastDoneAt !== undefined) {
        const elapsedMs = Date.now() - lastDoneAt;
        if (elapsedMs < cooldownMs) {
          const retryAfterSec = Math.max(1, Math.ceil((cooldownMs - elapsedMs) / 1000));
          return jsonResponse({
            success: false,
            error: 'PRUNE_COOLDOWN_ACTIVE',
            code: 'PRUNE_COOLDOWN_ACTIVE',
            retry_after_seconds: retryAfterSec,
            message: `Retention prune cooldown active for workspace ${numericWid}. Retry in ${retryAfterSec}s.`
          }, 429, -1, { 'Retry-After': String(retryAfterSec) });
        }
        lastPruneCompletedAt.delete(cooldownKey);
      }
    }

    const lock = await acquireRetentionLock(sql, { workspaceId: numericWid, scopeKey });
    if (!lock.acquired) {
      return jsonResponse({
        success: false,
        error: 'PRUNE_IN_PROGRESS',
        code: 'PRUNE_IN_PROGRESS',
        message: 'A telemetry retention prune is already running. Retry once the active run completes.'
      }, 409, -1, { 'Retry-After': '5' });
    }

    let result;
    try {
      result = await runTelemetryRetentionPruner(sql, {
        workspaceId: numericWid,
        dryRun: parsed.dryRun,
        ...(parsed.retentionDays !== null ? { retentionDays: parsed.retentionDays } : {}),
        timeBudgetMs: 20_000,
        concurrency: 1
      });
      if (cooldownMs > 0) {
        recordCooldownStamp(lastPruneCompletedAt, cooldownKey, Date.now());
      }
    } finally {
      await lock.release();
    }

    if (!result.dry_run && (Number(result.totals?.total || 0) > 0 || Number(result.totals?.nullified || 0) > 0)) {
      invalidateWorkspaceCaches(numericWid);
      await invalidateWorkspaceEdgeCache(numericWid).catch(() => {});
    }

    return jsonResponse({
      success: true,
      workspace_id: numericWid,
      mode: result.mode,
      dry_run: result.dry_run,
      retention_days: result.retention_days,
      budget_exhausted: Boolean(result.budget_exhausted),
      classes: result.classes,
      ...(result.nullified ? { nullified: result.nullified } : {}),
      totals: result.totals
    }, 200, -1);
  });

  // POST /api/workspaces/retention/clear-promoted — workspace-scoped PK-indexed promoted-ads reclamation (`WS1 === WSN`)
  app.post('/api/workspaces/retention/clear-promoted', buildOkResponseSchema(WORKSPACE_RETENTION_CLEAR_PROMOTED_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

    if (!sql || typeof sql !== 'function') {
      return jsonResponse({
        success: false,
        error: 'DB_UNAVAILABLE',
        message: 'Database connection unavailable.'
      }, 503, -1);
    }

    const scopeKey = sql.noRetry || sql;
    if (isRetentionBusyInProcess(scopeKey, numericWid)) {
      return jsonResponse({
        success: false,
        error: 'CLEAR_PROMOTED_IN_PROGRESS',
        code: 'CLEAR_PROMOTED_IN_PROGRESS',
        message: `Promoted ads reclamation is already running for workspace ${numericWid}. Retry once the active run completes.`
      }, 409, -1, { 'Retry-After': '5' });
    }

    const cooldownMs = resolvePruneCooldownMs(env);
    const cooldownKey = `clear-promoted:${numericWid}`;
    const lastCompletedAt = getCooldownMap(sql);
    if (cooldownMs > 0) {
      const lastDoneAt = lastCompletedAt.get(cooldownKey);
      if (lastDoneAt !== undefined) {
        const elapsedMs = Date.now() - lastDoneAt;
        if (elapsedMs < cooldownMs) {
          const retryAfterSec = Math.max(1, Math.ceil((cooldownMs - elapsedMs) / 1000));
          return jsonResponse({
            success: false,
            error: 'CLEAR_PROMOTED_COOLDOWN_ACTIVE',
            code: 'CLEAR_PROMOTED_COOLDOWN_ACTIVE',
            retry_after_seconds: retryAfterSec,
            message: `Promoted ads clear cooldown active for workspace ${numericWid}. Retry in ${retryAfterSec}s.`
          }, 429, -1, { 'Retry-After': String(retryAfterSec) });
        }
        lastCompletedAt.delete(cooldownKey);
      }
    }

    const lock = await acquireRetentionLock(sql, { workspaceId: numericWid, scopeKey });
    if (!lock.acquired) {
      return jsonResponse({
        success: false,
        error: 'CLEAR_PROMOTED_IN_PROGRESS',
        code: 'CLEAR_PROMOTED_IN_PROGRESS',
        message: `Promoted ads reclamation is already running for workspace ${numericWid}. Retry once the active run completes.`
      }, 409, -1, { 'Retry-After': '5' });
    }

    let reclaimRes;
    try {
      reclaimRes = await reclaimWorkspacePromotedAds(sql, numericWid);
      if (!reclaimRes.budgetExhausted && cooldownMs > 0) {
        recordCooldownStamp(lastCompletedAt, cooldownKey, Date.now());
      }
    } finally {
      await lock.release();
    }

    invalidateWorkspaceCaches(numericWid);
    await invalidateWorkspaceEdgeCache(numericWid).catch(() => {});

    return jsonResponse({
      success: true,
      workspace_id: numericWid,
      deleted_count: reclaimRes.deletedCount,
      batches: reclaimRes.batches,
      budget_exhausted: reclaimRes.budgetExhausted,
      folder_stats_reset: reclaimRes.folderStatsReset,
      reclamation_mode: reclaimRes.reclamation_mode,
      vacuum_status: reclaimRes.vacuum_status
    }, 200, -1);
  });
}
