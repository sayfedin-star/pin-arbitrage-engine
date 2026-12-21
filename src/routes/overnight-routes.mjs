/**
 * src/routes/overnight-routes.mjs
 *
 * Layer-5 Machine-Authenticated Overnight Tail Orchestrator (`POST /api/overnight/tail-drain/start`).
 * Coordinates strictly sequential off-peak draining across active workspaces:
 *   1. Enforces configurable Morning Cutoff UTC (`DEFAULT_OVERNIGHT_TAIL_CUTOFF_UTC = '08:00'`,
 *      overridable via `env.OVERNIGHT_TAIL_CUTOFF_UTC`) before launching any workflow.
 *   2. Launches Newborn Re-Hunt Chain (`trigger_source: 'overnight_tail'`) FIRST.
 *   3. ONLY when 0 Newborn campaigns are due (or Newborn chain finished / hit cap with 0 active
 *      re-hunts remaining), hands off to Related Pins Drain (`seed-deep-dispatch.mjs`,
 *      `trigger_source: 'overnight_tail'`).
 */

import { isFatalPgSqlError } from '../db/retry.mjs';
import { clampLimit, jsonResponse, redactSecrets } from '../http/security-and-response.mjs';
import { invalidateWorkspaceMutation } from '../modules/workspaces/workspace-invalidation.mjs';
import {
  DEFAULT_OVERNIGHT_TAIL_CUTOFF_UTC,
  evaluateOvernightTailCutoff
} from '../modules/workspaces/context.mjs';
import { triggerDueNewbornRehunts } from '../modules/newborn/rehunt-scheduler.mjs';
import { drainStrandedCampaignGraphSeeds } from '../modules/related-pins/seed-deep-dispatch.mjs';
import { guardMachineOnlyRoute, parseOptionalPositiveIntField } from './route-helpers.mjs';

const OVERNIGHT_TAIL_START_PATH = '/api/overnight/tail-drain/start';
const NO_STORE_HEADER = 'private, no-store, no-cache, must-revalidate';

/**
 * Shared sequential Overnight Tail coordinator used by both:
 * - `POST /api/overnight/tail-drain/start` (Daily Pulse Stage 7)
 * - `POST /api/newborn/scheduled-rehunt/trigger?source=rehunt_chain` (Newborn Consolidate chain)
 */
export async function runOvernightTailDrain(sql, {
  env = null,
  workspaceId = null,
  globalHandoff = false,
  source = 'overnight_tail',
  triggerSource = 'overnight_tail',
  dryRun = false,
  limit = 25,
  staleMinutes = 0,
  nowMs = Date.now()
} = {}) {
  const cleanSource = String(source || 'overnight_tail').trim().slice(0, 64) || 'overnight_tail';
  const cleanTrigger = ['manual', 'scheduled_rehunt', 'overnight_tail'].includes(String(triggerSource || '').trim())
    ? String(triggerSource).trim()
    : 'overnight_tail';
  const cutoff = evaluateOvernightTailCutoff({ env: env || process.env, nowMs, cutoffUtc: null });
  const checkedAt = new Date(nowMs).toISOString();

  if (cutoff.past_cutoff) {
    return {
      ok: true,
      stage: 'cutoff_reached',
      source: cleanSource,
      trigger_source: cleanTrigger,
      dry_run: Boolean(dryRun),
      checked_at: checkedAt,
      cutoff_reached: true,
      cutoff_utc: cutoff.cutoff_utc || DEFAULT_OVERNIGHT_TAIL_CUTOFF_UTC,
      current_utc: cutoff.current_utc,
      handoff_to_related_pins: false,
      newborn: {
        ok: true,
        source: cleanSource,
        trigger_source: cleanTrigger,
        cutoff_reached: true,
        cutoff_utc: cutoff.cutoff_utc,
        current_utc: cutoff.current_utc,
        reason: 'morning_cutoff_reached',
        active_rehunt_workspaces: [],
        reaped_stale_runs: 0,
        due_folders_found: 0,
        dispatched_count: 0,
        skipped_count: 0,
        error_count: 0,
        dispatched: [],
        skipped: [],
        errors: []
      },
      related_pins: {
        source: 'overnight_tail',
        trigger_source: 'overnight_tail',
        cutoff_reached: true,
        cutoff_utc: cutoff.cutoff_utc,
        current_utc: cutoff.current_utc,
        reason: 'morning_cutoff_reached',
        scanned_workspaces: 0,
        dispatched_count: 0,
        skipped_count: 0,
        error_count: 0,
        dispatched: [],
        skipped: [],
        errors: []
      }
    };
  }

  const newbornRes = await triggerDueNewbornRehunts(sql, {
    env,
    workspaceId,
    limit,
    dryRun,
    source: cleanSource,
    triggerSource: cleanTrigger,
    overnightScopeAll: workspaceId === null || globalHandoff === true,
    enforceCutoff: true,
    nowMs
  });

  const activeWorkspaces = Array.isArray(newbornRes?.active_rehunt_workspaces)
    ? newbornRes.active_rehunt_workspaces
    : [];
  const newbornActive = workspaceId !== null
    ? activeWorkspaces.includes(workspaceId)
    : activeWorkspaces.length > 0;
  const newbornDispatched = Number(newbornRes?.dispatched_count || 0) > 0;

  const buildDeferredRelated = (reason) => ({
    deferred: true,
    reason,
    scanned_workspaces: 0,
    dispatched_count: 0,
    skipped_count: 0,
    error_count: 0,
    dispatched: [],
    skipped: [],
    errors: []
  });

  if (newbornDispatched || newbornActive) {
    return {
      ok: Boolean(newbornRes?.ok !== false),
      stage: newbornDispatched ? 'newborn_rehunt' : 'newborn_rehunt_active',
      source: cleanSource,
      trigger_source: cleanTrigger,
      dry_run: Boolean(dryRun),
      checked_at: checkedAt,
      cutoff_reached: false,
      cutoff_utc: cutoff.cutoff_utc,
      current_utc: cutoff.current_utc,
      handoff_to_related_pins: false,
      newborn: newbornRes,
      related_pins: buildDeferredRelated(newbornDispatched ? 'newborn_rehunt_dispatched' : 'newborn_rehunt_active')
    };
  }

  let effectiveNewbornRes = newbornRes;
  let drainWorkspaceId = workspaceId;
  if (globalHandoff && workspaceId !== null) {
    const globalNewbornRes = await triggerDueNewbornRehunts(sql, {
      env,
      workspaceId: null,
      limit,
      dryRun,
      source: cleanSource,
      triggerSource: cleanTrigger,
      overnightScopeAll: true,
      enforceCutoff: true,
      nowMs
    });
    const globalActive = Array.isArray(globalNewbornRes?.active_rehunt_workspaces)
      && globalNewbornRes.active_rehunt_workspaces.length > 0;
    const globalDispatched = Number(globalNewbornRes?.dispatched_count || 0) > 0;
    if (globalDispatched || globalActive) {
      return {
        ok: Boolean(globalNewbornRes?.ok !== false),
        stage: globalDispatched ? 'newborn_rehunt' : 'newborn_rehunt_active',
        source: cleanSource,
        trigger_source: cleanTrigger,
        dry_run: Boolean(dryRun),
        checked_at: checkedAt,
        cutoff_reached: false,
        cutoff_utc: cutoff.cutoff_utc,
        current_utc: cutoff.current_utc,
        handoff_to_related_pins: false,
        global_handoff: true,
        newborn: globalNewbornRes,
        related_pins: buildDeferredRelated(globalDispatched ? 'newborn_rehunt_dispatched' : 'newborn_rehunt_active')
      };
    }
    effectiveNewbornRes = globalNewbornRes;
    drainWorkspaceId = null;
  }

  const relatedRes = await drainStrandedCampaignGraphSeeds(sql, {
    workspaceId: drainWorkspaceId,
    dryRun,
    staleMinutes,
    limitPerWorkspace: limit,
    source: 'overnight_tail',
    triggerSource: 'overnight_tail',
    enforceCutoff: true,
    nowMs,
    env
  });

  if (!dryRun && Number(relatedRes?.dispatched_count || 0) > 0) {
    invalidateWorkspaceMutation(drainWorkspaceId || null, { scopes: ['watchlist', 'pins', 'folders'] });
  }

  return {
    ok: Boolean(effectiveNewbornRes?.ok !== false) && Number(relatedRes?.error_count || 0) === 0,
    stage: Number(relatedRes?.dispatched_count || 0) > 0 ? 'related_pins_drain' : 'idle',
    source: cleanSource,
    trigger_source: cleanTrigger,
    dry_run: Boolean(dryRun),
    checked_at: checkedAt,
    cutoff_reached: Boolean(relatedRes?.cutoff_reached),
    cutoff_utc: cutoff.cutoff_utc,
    current_utc: cutoff.current_utc,
    handoff_to_related_pins: true,
    ...(globalHandoff ? { global_handoff: true } : {}),
    newborn: effectiveNewbornRes,
    related_pins: relatedRes
  };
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
    const dryRun = body?.dry_run === true || body?.dryRun === true;
    const limit = clampLimit(body?.limit, 25, 100);
    const staleMinutes = body?.stale_minutes ?? body?.staleMinutes ?? 0;

    try {
      const result = await runOvernightTailDrain(sql, {
        env,
        workspaceId: wsCheck.value,
        source,
        triggerSource,
        dryRun,
        limit,
        staleMinutes
      });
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
