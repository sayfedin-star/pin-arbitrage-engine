/**
 * Overnight Pre-Dispatch Collision Guard & Stage-0 Shard Cap (`src/modules/overnight/overnight-collision-guard.mjs`)
 *
 * Coordinates daytime Fastify workflow dispatches, post-crawl fan-outs, and Stage-0
 * shard planners against the canonical `trends_cache` (`overnight_state`) stage heartbeat:
 *   - Post-crawl fan-out while overnight is active -> HTTP 202 `DEFERRED_OVERNIGHT_ACTIVE` (`Retry-After`, 0 runners).
 *   - Manual Zone-A dispatch during overnight `daily_pulse` / `kickoff_tail` -> HTTP 409 `OVERNIGHT_ZONE_A_ACTIVE`
 *     ONLY when `enabled_count > 0 && healthy_count <= 1` (never blocks Pure Guest `K = 0` or `guest_only_discovery` on guest-capable workflows).
 *   - Full-workspace/global manual sweep colliding with active overnight stage -> HTTP 409 `OVERNIGHT_STAGE_ACTIVE`
 *     (`Retry-After`) unless `force: true`.
 *   - Scoped manual dispatches or `force: true` override -> allowed with `shard_cap = 2` (`MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT`, `16 + 2 + 2 <= 20`).
 *   - Stage-0 planners: `triggerSource === 'overnight'` refreshes the 15-minute heartbeat; non-overnight
 *     triggers cap `maxShards <= 2` whenever an overnight heartbeat is active.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { jsonResponse } from '../../http/security-and-response.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/settings-helpers.mjs';
import { getWorkspaceCookiePoolSummary } from '../workspaces/cookie-pool.mjs';
import {
  OVERNIGHT_STATE_CACHE_KIND,
  OVERNIGHT_HEARTBEAT_TTL_MS,
  MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT,
  OVERNIGHT_STAGE_WORKFLOWS,
  readOvernightStageHeartbeat,
  writeOvernightStageHeartbeat
} from './overnight-state-store.mjs';

const OVERNIGHT_ZONE_A_STAGES = new Set(['daily_pulse', 'kickoff_tail']);
const ZONE_A_MANUAL_WORKFLOWS = new Set([
  'daily_pulse', 'keyword-intelligence-velocity.yml',
  'newborn', 'newborn-hunter.yml',
  'related_pins', 'related-pins-crawler.yml',
  'cookie_probe', 'cookie-probe.yml'
]);
const GUEST_CAPABLE_ZONE_A_WORKFLOWS = new Set([
  'daily_pulse', 'keyword-intelligence-velocity.yml',
  'newborn', 'newborn-hunter.yml',
  'related_pins', 'related-pins-crawler.yml'
]);

function normalizeWorkflowFile(workflowFile) {
  const clean = String(workflowFile || '').trim();
  return clean || null;
}

function normalizeScopeToken(workspaceId) {
  if (workspaceId === null || workspaceId === undefined) return 'all';
  const clean = String(workspaceId).trim().toLowerCase();
  return clean || 'all';
}

function doesWorkspaceScopeOverlap(heartbeatScope, requestedWorkspaceId) {
  const hbScope = normalizeScopeToken(heartbeatScope);
  const reqScope = normalizeScopeToken(requestedWorkspaceId);
  return hbScope === 'all' || reqScope === 'all' || hbScope === reqScope;
}

async function resolveZoneACookieConflictState(sql, {
  workspaceId, isGuestCapable, explicitGuestOnly, cookiePoolSummary, nowMs
}) {
  if (isGuestCapable && explicitGuestOnly) return null;
  if (
    cookiePoolSummary && typeof cookiePoolSummary === 'object' &&
    cookiePoolSummary.enabled_count !== undefined && cookiePoolSummary.healthy_count !== undefined
  ) {
    const guestOnly = Boolean(explicitGuestOnly || cookiePoolSummary.guest_only_discovery === true);
    if (isGuestCapable && guestOnly) return null;
    const enabledCount = Math.max(0, Math.floor(Number(cookiePoolSummary.enabled_count) || 0));
    const healthyCount = Math.max(0, Math.floor(Number(cookiePoolSummary.healthy_count) || 0));
    return (enabledCount > 0 && healthyCount <= 1) ? { enabledCount, healthyCount } : null;
  }
  if (typeof sql !== 'function') return null;

  const parsedWid = parsePositiveWorkspaceId(workspaceId);
  if (parsedWid) {
    try {
      const summary = await getWorkspaceCookiePoolSummary(sql, parsedWid, { includeCookieEnc: false, nowMs });
      const guestOnly = Boolean(explicitGuestOnly || summary?.guest_only_discovery === true);
      if (isGuestCapable && guestOnly) return null;
      const enabledCount = Math.max(0, Math.floor(Number(summary?.enabled_count) || 0));
      const healthyCount = Math.max(0, Math.floor(Number(summary?.healthy_count) || 0));
      return (enabledCount > 0 && healthyCount <= 1) ? { enabledCount, healthyCount } : null;
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      return null;
    }
  }

  try {
    const nowIso = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()).toISOString();
    const rows = await sql`
      SELECT
        wcp.workspace_id,
        COUNT(*) FILTER (WHERE wcp.is_enabled IS NOT FALSE)::int AS enabled_count,
        COUNT(*) FILTER (
          WHERE wcp.is_enabled IS NOT FALSE
            AND LOWER(COALESCE(wcp.cookie_health, 'untested')) IN ('valid', 'untested')
            AND (wcp.auth_cooldown_until IS NULL OR wcp.auth_cooldown_until <= ${nowIso}::timestamptz)
        )::int AS healthy_count,
        COALESCE(ws.guest_only_discovery, FALSE) AS guest_only_discovery
      FROM workspace_cookie_pool wcp
      LEFT JOIN workspace_settings ws ON ws.workspace_id = wcp.workspace_id
      GROUP BY wcp.workspace_id, ws.guest_only_discovery;
    `;
    for (const row of (Array.isArray(rows) ? rows : [])) {
      if (isGuestCapable && row?.guest_only_discovery === true) continue;
      const enabledCount = Math.max(0, Math.floor(Number(row?.enabled_count) || 0));
      const healthyCount = Math.max(0, Math.floor(Number(row?.healthy_count) || 0));
      if (enabledCount > 0 && healthyCount <= 1) return { enabledCount, healthyCount };
    }
    return null;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return null;
  }
}

export async function evaluateOvernightCollision(
  sql,
  {
    workflow = null,
    workflowFile = null,
    triggerSource = 'manual',
    workspaceId = null,
    isScoped = false,
    isFanout = false,
    isZoneA = undefined,
    requestedShards = null,
    guestOnlyDiscovery = undefined,
    guest_only_discovery = undefined,
    cookiePoolSummary = null,
    workspaceSettings = null,
    force = false,
    blockAllOvernightStages = false,
    nowMs = Date.now()
  } = {}
) {
  const hb = await readOvernightStageHeartbeat(sql, { nowMs });
  if (!hb) {
    return {
      action: 'allow',
      overnight_active: false,
      shard_cap: null,
      active_stage: null,
      active_workflow: null
    };
  }

  const activeWorkflow = hb.workflow || OVERNIGHT_STAGE_WORKFLOWS[hb.stage] || null;
  const retryAfterSec = Math.max(1, Number(hb.retry_after_seconds) || 60);

  if (isFanout) {
    return {
      action: 'defer',
      http_status: 202,
      code: 'DEFERRED_OVERNIGHT_ACTIVE',
      overnight_active: true,
      active_stage: hb.stage,
      active_workflow: activeWorkflow,
      retry_after_seconds: retryAfterSec,
      message: `Post-crawl fan-out deferred while overnight stage "${hb.stage}" is active. Retry after ${retryAfterSec}s.`
    };
  }

  const scopesOverlap = doesWorkspaceScopeOverlap(hb.workspace_scope, workspaceId);
  const cleanWorkflow = normalizeWorkflowFile(workflowFile);
  const normWf = String(workflow || '').trim().toLowerCase();
  const normWfFile = String(cleanWorkflow || '').trim().toLowerCase();
  const cleanTrigger = String(triggerSource || 'manual').trim().toLowerCase();
  const isOvernightTrigger = cleanTrigger === 'overnight' || cleanTrigger === 'overnight_tail';
  const effectiveIsZoneA = isZoneA === true
    || (isZoneA !== false && (ZONE_A_MANUAL_WORKFLOWS.has(normWf) || ZONE_A_MANUAL_WORKFLOWS.has(normWfFile)));

  if (!isOvernightTrigger && !force && effectiveIsZoneA && OVERNIGHT_ZONE_A_STAGES.has(hb.stage) && scopesOverlap) {
    const isCookieProbe = normWf === 'cookie_probe' || normWfFile === 'cookie-probe.yml';
    const isGuestCapable = !isCookieProbe && (
      GUEST_CAPABLE_ZONE_A_WORKFLOWS.has(normWf) || GUEST_CAPABLE_ZONE_A_WORKFLOWS.has(normWfFile)
    );
    const explicitGuestOnly = Boolean(
      guestOnlyDiscovery === true || guest_only_discovery === true || workspaceSettings?.guest_only_discovery === true
    );
    const conflict = await resolveZoneACookieConflictState(sql, {
      workspaceId, isGuestCapable, explicitGuestOnly, cookiePoolSummary, nowMs
    });
    if (conflict) {
      return {
        action: 'block',
        http_status: 409,
        code: 'OVERNIGHT_ZONE_A_ACTIVE',
        overnight_active: true,
        active_stage: hb.stage,
        active_overnight_stage: hb.stage,
        active_workflow: activeWorkflow,
        healthy_cookie_count: conflict.healthyCount,
        enabled_cookie_count: conflict.enabledCount,
        retry_after_seconds: retryAfterSec,
        message: `Overnight Zone-A stage "${hb.stage}" is active and workspace has ${conflict.healthyCount} healthy / ${conflict.enabledCount} enabled session cookie(s). Retry after ${retryAfterSec}s.`
      };
    }
  }

  const parsedReqShards = Number(requestedShards);
  const effectiveReqCap = Number.isInteger(parsedReqShards) && parsedReqShards > 0
    ? Math.min(parsedReqShards, MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT)
    : null;

  if (isScoped) {
    return {
      action: 'allow',
      overnight_active: true,
      shard_cap: MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT,
      ...(effectiveReqCap !== null ? { effective_shards: effectiveReqCap } : {}),
      active_stage: hb.stage,
      active_workflow: activeWorkflow,
      retry_after_seconds: retryAfterSec
    };
  }

  const stageMatches = Boolean(blockAllOvernightStages)
    || (Boolean(cleanWorkflow) && activeWorkflow === cleanWorkflow)
    || hb.stage === 'preflight';

  if (scopesOverlap && stageMatches && !force) {
    return {
      action: 'block',
      http_status: 409,
      code: 'OVERNIGHT_STAGE_ACTIVE',
      overnight_active: true,
      active_stage: hb.stage,
      active_workflow: activeWorkflow,
      retry_after_seconds: retryAfterSec,
      message: `Overnight stage "${hb.stage}" (${activeWorkflow || 'overnight-orchestrator.yml'}) is active. Retry after ${retryAfterSec}s or pass force=true to override.`
    };
  }

  return {
    action: 'allow',
    overnight_active: true,
    shard_cap: MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT,
    ...(effectiveReqCap !== null ? { effective_shards: effectiveReqCap } : {}),
    active_stage: hb.stage,
    active_workflow: activeWorkflow,
    retry_after_seconds: retryAfterSec,
    overnight_override: Boolean(force)
  };
}

function buildOvernightBlockResponse(decision, reply = null) {
  const retryAfterSec = Math.max(1, Number(decision?.retry_after_seconds) || 60);
  const status = Number(decision?.http_status) || 409;
  const code = decision?.code || 'OVERNIGHT_STAGE_ACTIVE';
  return jsonResponse({
    success: false,
    error: code,
    code,
    overnight_active: true,
    active_stage: decision?.active_stage || null,
    ...(decision?.active_overnight_stage ? { active_overnight_stage: decision.active_overnight_stage } : {}),
    active_workflow: decision?.active_workflow || null,
    ...(decision?.healthy_cookie_count !== undefined ? { healthy_cookie_count: decision.healthy_cookie_count } : {}),
    ...(decision?.enabled_cookie_count !== undefined ? { enabled_cookie_count: decision.enabled_cookie_count } : {}),
    retry_after_seconds: retryAfterSec,
    message: decision?.message || `Overnight stage is active. Retry after ${retryAfterSec}s.`
  }, status, -1, { 'Retry-After': String(retryAfterSec) }, reply);
}

export async function applyOvernightCollisionGuard(sql, opts = {}, reply = null) {
  const decision = await evaluateOvernightCollision(sql, opts);
  if (decision.action === 'block') {
    return {
      blocked: true,
      decision,
      response: buildOvernightBlockResponse(decision, reply)
    };
  }
  return {
    blocked: false,
    decision,
    response: null
  };
}

export async function syncStage0OvernightHeartbeatOrCap(
  sql,
  {
    stage,
    workflowFile = null,
    triggerSource = '',
    workspaceScope = 'all',
    githubRunId = null,
    baseMaxShards = 20,
    ttlMs = OVERNIGHT_HEARTBEAT_TTL_MS,
    nowMs = Date.now()
  } = {}
) {
  const safeBase = Math.max(1, Math.floor(Number(baseMaxShards) || 1));
  const cleanTrigger = String(triggerSource || '').trim().toLowerCase();
  const cleanStage = String(stage || '').trim().toLowerCase();
  const resolvedWorkflow = normalizeWorkflowFile(workflowFile) || OVERNIGHT_STAGE_WORKFLOWS[cleanStage] || null;

  if (cleanTrigger === 'overnight_tail') {
    return {
      maxShards: safeBase,
      capped: false,
      overnightActive: false,
      activeStage: null,
      exempt: true,
      stateKind: OVERNIGHT_STATE_CACHE_KIND
    };
  }

  if (cleanTrigger === 'overnight') {
    const hb = await writeOvernightStageHeartbeat(sql, {
      stage: cleanStage,
      workflow: resolvedWorkflow,
      workspaceScope: workspaceScope === null || workspaceScope === undefined ? 'all' : String(workspaceScope),
      githubRunId,
      ttlMs,
      nowMs
    });
    return {
      maxShards: safeBase,
      capped: false,
      overnightActive: true,
      activeStage: hb?.stage || cleanStage || null,
      stateKind: OVERNIGHT_STATE_CACHE_KIND
    };
  }

  const hb = await readOvernightStageHeartbeat(sql, { nowMs });
  if (hb) {
    return {
      maxShards: Math.min(safeBase, MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT),
      capped: true,
      overnightActive: true,
      activeStage: hb.stage,
      stateKind: OVERNIGHT_STATE_CACHE_KIND
    };
  }

  return {
    maxShards: safeBase,
    capped: false,
    overnightActive: false,
    activeStage: null,
    stateKind: OVERNIGHT_STATE_CACHE_KIND
  };
}
