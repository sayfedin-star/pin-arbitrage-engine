/**
 * src/routes/overnight-routes.mjs
 *
 * Layer-5 Machine-Authenticated Pure Newborn Overnight Tail Orchestrator (`POST /api/overnight/tail-drain/start`).
 * Coordinates strictly sequential off-peak Newborn draining across active workspaces:
 *   1. Checks `readOvernightStageHeartbeat(sql)`: if another overnight stage (`stage !== 'kickoff_tail'`)
 *      is active, yields immediately (`stage: 'yielded_to_next_night'`, `dispatched_count: 0`) and halts chaining.
 *   2. Launches deferred chained Newborn runs first, then due Newborn Re-Hunt chains (`trigger_source: 'overnight_tail'`).
 *   3. Clears the `kickoff_tail` heartbeat cleanly when 0 Newborn campaigns remain due.
 */

import { isFatalPgSqlError } from '../db/retry.mjs';
import { clampLimit, jsonResponse, redactSecrets } from '../http/security-and-response.mjs';
import { triggerDueNewbornRehunts } from '../modules/newborn/rehunt-scheduler.mjs';
import {
  OVERNIGHT_STAGE_WORKFLOWS,
  readOvernightStageHeartbeat,
  writeOvernightStageHeartbeat,
  clearOvernightStageHeartbeat
} from '../modules/overnight/overnight-state-store.mjs';
import { drainOvernightDeferredChainedNewbornRuns } from '../modules/fanout/chained-newborn-handoff.mjs';
import { guardMachineOnlyRoute, parseOptionalPositiveIntField } from './route-helpers.mjs';

const OVERNIGHT_TAIL_START_PATH = '/api/overnight/tail-drain/start';
const NO_STORE_HEADER = 'private, no-store, no-cache, must-revalidate';

function sanitizeErrorEntries(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return [];
  return errors.map((entry) => {
    if (!entry || typeof entry !== 'object') return redactSecrets(String(entry ?? ''));
    return {
      ...entry,
      ...(typeof entry.message === 'string' ? { message: redactSecrets(entry.message) } : {}),
      ...(typeof entry.error === 'string' ? { error: redactSecrets(entry.error) } : {})
    };
  });
}

function sanitizeStageResult(res) {
  if (!res || typeof res !== 'object') return res;
  if (!Array.isArray(res.errors) || res.errors.length === 0) return res;
  return { ...res, errors: sanitizeErrorEntries(res.errors) };
}

function countResultErrors(res) {
  if (!res || typeof res !== 'object') return 0;
  const declared = Math.max(0, Number(res.error_count || 0));
  const listed = Array.isArray(res.errors) ? res.errors.length : 0;
  return Math.max(declared, listed, res.ok === false ? 1 : 0);
}

function mergeScopedNewbornErrors(scopedRes, globalRes) {
  const scopedCount = countResultErrors(scopedRes);
  if (scopedCount === 0) return globalRes;
  const globalCount = countResultErrors(globalRes);
  const mergedErrors = [
    ...sanitizeErrorEntries(scopedRes?.errors),
    ...sanitizeErrorEntries(globalRes?.errors)
  ];
  return {
    ...(globalRes && typeof globalRes === 'object' ? globalRes : {}),
    ok: false,
    error_count: scopedCount + globalCount,
    errors: mergedErrors
  };
}

function mergeDeferredChainedIntoNewborn(nbRes, defRes) {
  const defDisp = Math.max(0, Number(defRes?.dispatched_count || 0));
  const defErrs = countResultErrors(defRes);
  if (!defRes || (!defRes.matched && defDisp === 0 && defErrs === 0)) return nbRes;
  const base = nbRes && typeof nbRes === 'object' ? nbRes : {};
  const defRuns = Array.isArray(defRes.runs) ? defRes.runs.filter((r) => r?.dispatched) : [];
  return {
    ...base,
    ok: base.ok !== false && defErrs === 0,
    dispatched_count: Math.max(0, Number(base.dispatched_count || 0)) + defDisp,
    error_count: countResultErrors(base) + defErrs,
    dispatched: [...(Array.isArray(base.dispatched) ? base.dispatched : []), ...defRuns],
    errors: [...sanitizeErrorEntries(base.errors), ...sanitizeErrorEntries(defRes.errors)],
    deferred_chained: defRes
  };
}

function resolveTailReason({ stage, newbornErrors }) {
  if (stage === 'yielded_to_next_night') return 'yielded_to_next_night';
  if (newbornErrors > 0) return 'newborn_dispatch_errors';
  if (stage === 'newborn_rehunt') return 'newborn_rehunt_dispatched';
  if (stage === 'newborn_rehunt_active') return 'newborn_rehunt_active';
  return 'no_due_work';
}

function buildTailDrainOutcome({
  stage,
  source,
  triggerSource,
  dryRun,
  checkedAt,
  globalHandoff = false,
  activeStage = null,
  newborn
}) {
  const cleanNewborn = sanitizeStageResult(newborn);
  const nbDispatched = Math.max(0, Number(cleanNewborn?.dispatched_count || 0));
  const nbErrors = countResultErrors(cleanNewborn);
  const ok = nbErrors === 0 && cleanNewborn?.ok !== false;
  return {
    ok,
    stage,
    reason: resolveTailReason({ stage, newbornErrors: nbErrors }),
    source,
    trigger_source: triggerSource,
    dry_run: Boolean(dryRun),
    checked_at: checkedAt,
    dispatched_count: nbDispatched,
    error_count: nbErrors,
    ...(activeStage ? { active_overnight_stage: activeStage } : {}),
    ...(globalHandoff ? { global_handoff: true } : {}),
    newborn: cleanNewborn
  };
}

/**
 * Shared sequential Pure Newborn Overnight Tail coordinator used by both:
 * - `POST /api/overnight/tail-drain/start` (Daily Pulse Stage 7)
 * - `POST /api/newborn/scheduled-rehunt/trigger?source=rehunt_chain` (Newborn Consolidate chain)
 */
export async function runOvernightTailDrain(sql, {
  env = null,
  workspaceId = null,
  globalHandoff = false,
  source = 'overnight_tail',
  triggerSource = 'overnight_tail',
  githubRunId = null,
  dryRun = false,
  limit = 25,
  nowMs = Date.now()
} = {}) {
  const cleanSource = String(source || 'overnight_tail').trim().slice(0, 64) || 'overnight_tail';
  const cleanTrigger = ['manual', 'scheduled_rehunt', 'overnight_tail'].includes(String(triggerSource || '').trim())
    ? String(triggerSource).trim()
    : 'overnight_tail';
  const cleanRunId = (githubRunId !== null && githubRunId !== undefined && String(githubRunId).trim())
    ? String(githubRunId).trim().slice(0, 128)
    : null;
  const checkedAt = new Date(nowMs).toISOString();
  const maybeRefreshTailHeartbeat = async (scopeWorkspaceId) => {
    if (dryRun || cleanTrigger !== 'overnight_tail') return;
    await writeOvernightStageHeartbeat(sql, {
      stage: 'kickoff_tail',
      workflow: OVERNIGHT_STAGE_WORKFLOWS.kickoff_tail,
      workspaceScope: scopeWorkspaceId !== null && scopeWorkspaceId !== undefined ? String(scopeWorkspaceId) : 'all',
      githubRunId: cleanRunId,
      nowMs
    });
  };
  const maybeClearTailHeartbeat = async () => {
    if (dryRun || cleanTrigger !== 'overnight_tail') return;
    await clearOvernightStageHeartbeat(sql, { onlyStage: 'kickoff_tail', nowMs });
  };

  const activeHeartbeat = await readOvernightStageHeartbeat(sql, { nowMs });
  const sameRunUpstreamHandoff = Boolean(
    activeHeartbeat &&
    cleanSource === 'overnight_tail' &&
    cleanRunId &&
    activeHeartbeat.github_run_id &&
    activeHeartbeat.github_run_id === cleanRunId
  );
  if (activeHeartbeat && activeHeartbeat.stage && activeHeartbeat.stage !== 'kickoff_tail' && !sameRunUpstreamHandoff) {
    return buildTailDrainOutcome({
      stage: 'yielded_to_next_night',
      source: cleanSource,
      triggerSource: cleanTrigger,
      dryRun,
      checkedAt,
      globalHandoff,
      activeStage: activeHeartbeat.stage,
      newborn: {
        ok: true, source: cleanSource, trigger_source: cleanTrigger,
        reason: 'yielded_to_next_night', active_overnight_stage: activeHeartbeat.stage,
        active_rehunt_workspaces: [], reaped_stale_runs: 0, due_folders_found: 0,
        dispatched_count: 0, skipped_count: 0, error_count: 0, dispatched: [], skipped: [], errors: []
      }
    });
  }

  const deferredChainedRes = await drainOvernightDeferredChainedNewbornRuns({
    sql, env, workspaceId: globalHandoff ? null : workspaceId, dryRun, triggerSource: cleanTrigger
  });
  if (!dryRun && Number(deferredChainedRes?.dispatched_count || 0) > 0) {
    await maybeRefreshTailHeartbeat(globalHandoff ? null : workspaceId);
    const deferredNewborn = mergeDeferredChainedIntoNewborn({
      ok: true, source: cleanSource, trigger_source: cleanTrigger,
      active_rehunt_workspaces: [], reaped_stale_runs: 0, due_folders_found: 0,
      dispatched_count: 0, skipped_count: 0, error_count: 0, dispatched: [], skipped: [], errors: []
    }, deferredChainedRes);
    return buildTailDrainOutcome({
      stage: 'newborn_rehunt', source: cleanSource, triggerSource: cleanTrigger, dryRun, checkedAt,
      globalHandoff, newborn: deferredNewborn
    });
  }

  const rawNewbornRes = await triggerDueNewbornRehunts(sql, {
    env,
    workspaceId,
    limit,
    dryRun,
    source: cleanSource,
    triggerSource: cleanTrigger,
    overnightScopeAll: workspaceId === null || globalHandoff === true,
    nowMs
  });
  const newbornRes = mergeDeferredChainedIntoNewborn(rawNewbornRes, deferredChainedRes);

  const activeWorkspaces = Array.isArray(newbornRes?.active_rehunt_workspaces)
    ? newbornRes.active_rehunt_workspaces
    : [];
  const newbornActive = workspaceId !== null
    ? activeWorkspaces.includes(workspaceId)
    : activeWorkspaces.length > 0;
  const newbornDispatched = Number(newbornRes?.dispatched_count || 0) > 0;

  if (newbornDispatched || newbornActive) {
    await maybeRefreshTailHeartbeat(globalHandoff ? null : workspaceId);
    return buildTailDrainOutcome({
      stage: newbornDispatched ? 'newborn_rehunt' : 'newborn_rehunt_active',
      source: cleanSource,
      triggerSource: cleanTrigger,
      dryRun,
      checkedAt,
      newborn: newbornRes
    });
  }

  let effectiveNewbornRes = newbornRes;
  if (globalHandoff && workspaceId !== null) {
    const rawGlobalNewbornRes = await triggerDueNewbornRehunts(sql, {
      env,
      workspaceId: null,
      limit,
      dryRun,
      source: cleanSource,
      triggerSource: cleanTrigger,
      overnightScopeAll: true,
      nowMs
    });
    const globalNewbornRes = mergeScopedNewbornErrors(newbornRes, rawGlobalNewbornRes);
    const globalActive = Array.isArray(globalNewbornRes?.active_rehunt_workspaces)
      && globalNewbornRes.active_rehunt_workspaces.length > 0;
    const globalDispatched = Number(globalNewbornRes?.dispatched_count || 0) > 0;
    if (globalDispatched || globalActive) {
      await maybeRefreshTailHeartbeat(null);
      return buildTailDrainOutcome({
        stage: globalDispatched ? 'newborn_rehunt' : 'newborn_rehunt_active',
        source: cleanSource,
        triggerSource: cleanTrigger,
        dryRun,
        checkedAt,
        globalHandoff: true,
        newborn: globalNewbornRes
      });
    }
    effectiveNewbornRes = globalNewbornRes;
  }

  const newbornErrors = countResultErrors(effectiveNewbornRes);
  const finalStage = newbornErrors > 0 ? 'newborn_rehunt' : 'idle';
  if (finalStage === 'idle') {
    await maybeClearTailHeartbeat();
  }

  return buildTailDrainOutcome({
    stage: finalStage,
    source: cleanSource,
    triggerSource: cleanTrigger,
    dryRun,
    checkedAt,
    globalHandoff,
    newborn: effectiveNewbornRes
  });
}

export async function overnightRoutesPlugin(app) {
  app.post(OVERNIGHT_TAIL_START_PATH, async (request, reply) => {
    reply.header('Cache-Control', NO_STORE_HEADER);
    const blocked = guardMachineOnlyRoute(request, OVERNIGHT_TAIL_START_PATH);
    if (blocked) return blocked;

    const { sql, env, searchParams } = request.paeApi;
    if (!sql || typeof sql !== 'function') {
      return jsonResponse({ success: false, error: 'DB_UNAVAILABLE', message: 'Database connection unavailable.' }, 503, -1);
    }

    const body = await request.json().catch(() => ({}));
    const rawWsInput = body?.workspace_id ?? body?.workspaceId ?? searchParams?.get('workspace_id') ?? null;
    const wsCheck = parseOptionalPositiveIntField(rawWsInput, 'workspace_id', { allowAll: true });
    if (!wsCheck.ok) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: wsCheck.message }, 400, -1);
    }

    const source = String(body?.source ?? searchParams?.get('source') ?? 'overnight_tail').trim().slice(0, 64) || 'overnight_tail';
    const triggerSource = String(body?.trigger_source ?? searchParams?.get('trigger_source') ?? 'overnight_tail').trim() || 'overnight_tail';
    const rawRunId = body?.github_run_id ?? body?.githubRunId ?? searchParams?.get('github_run_id') ?? null;
    const githubRunId = (rawRunId !== null && rawRunId !== undefined && String(rawRunId).trim())
      ? String(rawRunId).trim().slice(0, 128)
      : null;
    const dryRun = body?.dry_run === true || body?.dryRun === true;
    const limit = clampLimit(body?.limit, 25, 100);

    try {
      const result = await runOvernightTailDrain(sql, {
        env,
        workspaceId: wsCheck.value,
        source,
        triggerSource,
        githubRunId,
        dryRun,
        limit
      });
      const ok = result?.ok !== false;
      if (!ok) {
        return jsonResponse({
          success: false,
          error: 'OVERNIGHT_TAIL_DISPATCH_FAILED',
          message: `Overnight tail drain reported ${result.error_count || 1} dispatch error(s) in stage "${result.stage}".`,
          ...result
        }, 502, -1);
      }
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      return jsonResponse({
        success: false,
        error: err?.code || 'OVERNIGHT_TAIL_FAILED',
        message: redactSecrets(err?.message || 'Failed to launch overnight tail drain.')
      }, err?.status || 500, -1);
    }
  });
}
