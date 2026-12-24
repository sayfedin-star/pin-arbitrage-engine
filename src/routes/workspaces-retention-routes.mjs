/**
 * src/routes/workspaces-retention-routes.mjs
 *
 * Layer-5 Workspace Storage Telemetry & Manual Opt-In Retention Pruner Routes (`<= 115 NL`, 0 SCCs):
 * - `GET /api/workspaces/storage`: live host disk capacity (including monitored `mount_path`),
 *   alert levels (`ok` / `warning` >= 70% / `critical` >= 85%), and PostgreSQL DB + top-5 table sizes.
 * - `POST /api/workspaces/retention/prune`: strictly workspace-scoped manual dry-run preview or execution
 *   (`WS1 === WSN`, Class B + exclusively-owned Class C, reusing canonical `scripts/lib/retention-pruner.mjs`).
 * - `POST /api/workspaces/retention/clear-promoted`: workspace-scoped batched promoted-ads reclamation,
 *   synchronous `folder_summary_stats` reset, workspace cache invalidation, and non-blocking post-commit VACUUM.
 */

import { runTelemetryRetentionPruner } from '../../scripts/lib/retention-pruner.mjs';
import { collectDiskTelemetry } from '../lib/disk-telemetry.mjs';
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
const CLEAR_PROMOTED_BATCH_SIZE = 25_000;
const CLEAR_PROMOTED_MAX_BATCHES = 40;
const CLEAR_PROMOTED_TIME_BUDGET_MS = 20_000;
const CLEAR_PROMOTED_VACUUM_WAIT_MS = 3_000;

function parseDeletedBatchCount(rows) {
  if (Array.isArray(rows)) {
    if (rows.length > 0 && rows[0] && typeof rows[0] === 'object' && 'deleted_count' in rows[0]) {
      return Math.max(0, Number(rows[0].deleted_count) || 0);
    }
    return rows.length;
  }
  return Math.max(0, Number(rows) || 0);
}

async function runBoundedPostCommitVacuum(sql, waitMs = CLEAR_PROMOTED_VACUUM_WAIT_MS) {
  const rawSql = sql.noRetry || sql;
  let timer = null;
  const vacuumPromise = (async () => {
    try {
      await rawSql`VACUUM (ANALYZE) public.keyword_serp_promoted_pins;`;
      return 'completed';
    } catch (err) {
      console.warn('[workspaces-retention-routes] Post-clear VACUUM (ANALYZE) warning:', err?.message || String(err));
      return 'warning';
    }
  })();
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve('deferred'), waitMs);
    if (typeof timer?.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([vacuumPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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

export function registerWorkspaceRetentionRoutes(app) {
  let pruneInFlight = false;
  const clearPromotedInFlight = new Set();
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

  // GET /api/workspaces/storage — live host disk telemetry & PG top-5 tables
  app.get('/api/workspaces/storage', buildOkResponseSchema(WORKSPACE_STORAGE_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    const disk = await collectDiskTelemetry({ sql, env });
    return jsonResponse({
      success: true,
      workspace_id: numericWid,
      disk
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

    if (pruneInFlight) {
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

    pruneInFlight = true;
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
        if (lastPruneCompletedAt.size >= MAX_COOLDOWN_TRACKED_KEYS) {
          const oldestKey = lastPruneCompletedAt.keys().next().value;
          if (oldestKey !== undefined) lastPruneCompletedAt.delete(oldestKey);
        }
        lastPruneCompletedAt.set(cooldownKey, Date.now());
      }
    } finally {
      pruneInFlight = false;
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

  // POST /api/workspaces/retention/clear-promoted — workspace-scoped batched promoted-ads reclamation (`WS1 === WSN`)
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

    if (clearPromotedInFlight.has(numericWid)) {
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

    clearPromotedInFlight.add(numericWid);
    let deletedCount = 0;
    let batches = 0;
    let budgetExhausted = false;
    let folderStatsReset = 0;
    try {
      const deadlineMs = Date.now() + CLEAR_PROMOTED_TIME_BUDGET_MS;
      while (batches < CLEAR_PROMOTED_MAX_BATCHES) {
        if (Date.now() >= deadlineMs) {
          budgetExhausted = true;
          break;
        }
        const delRows = await sql`
          WITH deleted AS (
            DELETE FROM keyword_serp_promoted_pins
            WHERE ctid IN (
              SELECT ctid
              FROM keyword_serp_promoted_pins
              WHERE workspace_id = ${numericWid}
              LIMIT ${CLEAR_PROMOTED_BATCH_SIZE}
            )
            RETURNING 1
          )
          SELECT COUNT(*)::int AS deleted_count FROM deleted;
        `;
        const chunkDeleted = parseDeletedBatchCount(delRows);
        deletedCount += chunkDeleted;
        batches += 1;
        if (chunkDeleted < CLEAR_PROMOTED_BATCH_SIZE) break;
        if (batches >= CLEAR_PROMOTED_MAX_BATCHES) budgetExhausted = true;
      }

      if (budgetExhausted) {
        await sql`
          UPDATE folder_summary_stats
          SET dirty_version = dirty_version + 1,
              refreshed_at = NOW()
          WHERE workspace_id = ${numericWid};
        `;
      } else {
        const fssRows = await sql`
          UPDATE folder_summary_stats
          SET promoted_ads_count = 0,
              dirty_version = dirty_version + 1,
              refreshed_at = NOW()
          WHERE workspace_id = ${numericWid}
          RETURNING folder_id;
        `;
        folderStatsReset = Array.isArray(fssRows) ? fssRows.length : 0;

        if (cooldownMs > 0) {
          if (lastCompletedAt.size >= MAX_COOLDOWN_TRACKED_KEYS) {
            const oldestKey = lastCompletedAt.keys().next().value;
            if (oldestKey !== undefined) lastCompletedAt.delete(oldestKey);
          }
          lastCompletedAt.set(cooldownKey, Date.now());
        }
      }
    } finally {
      clearPromotedInFlight.delete(numericWid);
    }

    invalidateWorkspaceCaches(numericWid);
    await invalidateWorkspaceEdgeCache(numericWid).catch(() => {});

    const vacuumStatus = deletedCount > 0 ? await runBoundedPostCommitVacuum(sql) : 'skipped';

    return jsonResponse({
      success: true,
      workspace_id: numericWid,
      deleted_count: deletedCount,
      batches,
      budget_exhausted: budgetExhausted,
      folder_stats_reset: folderStatsReset,
      vacuum_status: vacuumStatus
    }, 200, -1);
  });
}
