/**
 * Overnight Pre-Dispatch Collision Guard & Stage-0 Shard Cap (`src/modules/overnight/overnight-collision-guard.mjs`)
 *
 * Coordinates daytime Fastify workflow dispatches, post-crawl fan-outs, and Stage-0
 * shard planners against the canonical `trends_cache` (`overnight_state`) stage heartbeat:
 *   - Post-crawl fan-out while overnight is active -> HTTP 202 `DEFERRED_OVERNIGHT_ACTIVE` (`Retry-After`, 0 runners).
 *   - Full-workspace/global manual sweep colliding with active overnight stage -> HTTP 409 `OVERNIGHT_STAGE_ACTIVE`
 *     (`Retry-After`) unless `force: true`.
 *   - Scoped manual dispatches (single keyword/folder/batch/creator/cluster/pin) or `force: true` override ->
 *     allowed with `shard_cap = 4` (`MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT`).
 *   - Stage-0 planners: `triggerSource === 'overnight'` refreshes the 10-minute heartbeat; non-overnight
 *     triggers cap `maxShards <= 4` whenever an overnight heartbeat is active.
 */

import { jsonResponse } from '../../http/security-and-response.mjs';
import {
  OVERNIGHT_STATE_CACHE_KIND,
  OVERNIGHT_HEARTBEAT_TTL_MS,
  MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT,
  OVERNIGHT_STAGE_WORKFLOWS,
  readOvernightStageHeartbeat,
  writeOvernightStageHeartbeat
} from './overnight-state-store.mjs';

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

export async function evaluateOvernightCollision(
  sql,
  {
    workflowFile = null,
    workspaceId = null,
    isScoped = false,
    isFanout = false,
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

  if (isScoped) {
    return {
      action: 'allow',
      overnight_active: true,
      shard_cap: MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT,
      active_stage: hb.stage,
      active_workflow: activeWorkflow,
      retry_after_seconds: retryAfterSec
    };
  }

  const cleanWorkflow = normalizeWorkflowFile(workflowFile);
  const scopesOverlap = doesWorkspaceScopeOverlap(hb.workspace_scope, workspaceId);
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
    active_workflow: decision?.active_workflow || null,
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
