/**
 * src/routes/workspaces-retention-routes.mjs
 *
 * Layer-5 Workspace Storage Telemetry & Manual Opt-In Retention Pruner Routes (`<= 120 NL`, 0 SCCs):
 * - `GET /api/workspaces/storage`: live disk capacity, alert levels (`ok` / `warning` >= 70% / `critical` >= 85%),
 *   PostgreSQL DB + top-5 table sizes, and active workspace retention policy.
 * - `POST /api/workspaces/retention/prune`: strictly workspace-scoped manual dry-run preview or execution
 *   (`WS1 === WSN`, Class B + exclusively-owned Class C, reusing canonical `scripts/lib/retention-pruner.mjs`).
 */

import { runTelemetryRetentionPruner } from '../../scripts/lib/retention-pruner.mjs';
import { collectDiskTelemetry } from '../lib/disk-telemetry.mjs';
import { parseStrictFiniteNumber } from '../lib/validators.mjs';
import { invalidateWorkspaceCaches } from '../lib/cache-registry.mjs';
import { jsonResponse, invalidateWorkspaceEdgeCache } from '../http/security-and-response.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  getWorkspaceSettings
} from '../modules/workspaces/context.mjs';
import { isPlainObj } from './route-helpers.mjs';
import {
  WORKSPACE_STORAGE_200_SCHEMA,
  WORKSPACE_RETENTION_PRUNE_200_SCHEMA
} from './schemas/hot-responses.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';

const NO_STORE_HEADER = 'private, no-store, no-cache, must-revalidate';

function parsePruneRequestBody(body) {
  if (!isPlainObj(body)) {
    return { error: 'Request body must be a JSON object.' };
  }
  let dryRun = true;
  if (body.dry_run !== undefined) {
    if (typeof body.dry_run !== 'boolean') {
      return { error: 'dry_run must be a boolean.' };
    }
    dryRun = body.dry_run;
  }
  let retentionDays = null;
  if (body.retention_days !== undefined && body.retention_days !== null) {
    const raw = body.retention_days;
    const parsed = (raw === '' || typeof raw === 'boolean') ? null : parseStrictFiniteNumber(raw);
    if (parsed === null || !Number.isInteger(parsed) || parsed < 30 || parsed > 3650) {
      return { error: 'Invalid retention_days. Expected integer between 30 and 3650.' };
    }
    retentionDays = parsed;
  }
  return { dryRun, retentionDays };
}

export function registerWorkspaceRetentionRoutes(app) {
  // GET /api/workspaces/storage — live host disk telemetry, PG top-5 tables & workspace retention policy
  app.get('/api/workspaces/storage', buildOkResponseSchema(WORKSPACE_STORAGE_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    const [disk, wsSettings] = await Promise.all([
      collectDiskTelemetry({ sql, env }),
      getWorkspaceSettings(sql, numericWid)
    ]);
    return jsonResponse({
      success: true,
      workspace_id: numericWid,
      retention: {
        retention_enabled: Boolean(wsSettings?.retention_enabled === true),
        retention_days: Number(wsSettings?.retention_days ?? 95),
        newborn_max_daily_campaigns: Number(wsSettings?.newborn_max_daily_campaigns ?? 5)
      },
      disk
    }, 200, -1);
  });

  // POST /api/workspaces/retention/prune — workspace-scoped dry-run preview or manual prune (`WS1 === WSN`)
  app.post('/api/workspaces/retention/prune', buildOkResponseSchema(WORKSPACE_RETENTION_PRUNE_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    const rawBody = await request.json().catch(() => null);
    const parsed = parsePruneRequestBody(rawBody === null ? {} : rawBody);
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

    const result = await runTelemetryRetentionPruner(sql, {
      workspaceId: numericWid,
      dryRun: parsed.dryRun,
      ...(parsed.retentionDays !== null ? { retentionDays: parsed.retentionDays } : {}),
      timeBudgetMs: 20_000
    });

    if (!result.dry_run && Number(result.totals?.total || 0) > 0) {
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
      totals: result.totals
    }, 200, -1);
  });
}
