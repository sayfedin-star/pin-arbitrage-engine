/**
 * src/modules/newborn/orchestrator-autocycle.mjs
 *
 * Schedule-driven autonomous Newborn cycle runner (`< 115 LOC`).
 * Invoked and re-exported cleanly by `src/modules/newborn/orchestrator.mjs` with zero cycles.
 */

import { redactSecrets } from '../../http/security-and-response.mjs';
import { buildRelatedPinsStatus, getWorkspaceSettings } from '../workspaces/context.mjs';
import { evaluateAutomationSchedule, resolveEffectiveNewbornSettings } from './settings.mjs';

/**
 * Evaluates the dynamic automation schedule (`evaluateAutomationSchedule`) and executes
 * due watchlist polling and/or multi-surface discovery via injected runners.
 */
export async function runNewbornAutoCycle(sql, options = {}, { pollWatchlist, runDiscovery } = {}) {
  const {
    nowMs = Date.now(),
    force = false,
    forceDiscovery = false,
    forceWatchlist = false,
    seedQueries = [],
    seedBoards = [],
    seedPinIds = [],
    folderId = null,
    workspaceId = null,
    existingRunId = null,
    settingsOverrides = null,
    routerOptions = {},
    enableRelatedPins = null,
    signal = null,
    onProgress = null,
    env = null,
    ctx = null
  } = options;

  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const [{ settings }, wsSettings] = await Promise.all([
    resolveEffectiveNewbornSettings(sql, { overrides: settingsOverrides, workspaceId: wid }),
    sql && typeof sql === 'function' ? getWorkspaceSettings(sql, wid) : Promise.resolve(null)
  ]);
  const schedule = evaluateAutomationSchedule(settings, new Date(nowMs));
  const numericRunId = existingRunId !== null && existingRunId !== undefined && Number(existingRunId) > 0 ? Number(existingRunId) : null;

  if (!force && !forceDiscovery && !forceWatchlist && !schedule.auto_track_enabled) {
    if (numericRunId !== null && sql && typeof sql === 'function') {
      await sql`
        UPDATE newborn_runs
        SET status = 'completed', progress_stage = 'completed',
            progress_detail = 'Skipped — Auto-Track automation is currently disabled.', progress_pct = 100, completed_at = NOW()
        WHERE id = ${numericRunId};
      `.catch((dbErr) => {
        console.error('[newborn/autocycle] Failed to finalize skipped newborn_runs:', redactSecrets(dbErr?.message || String(dbErr)));
        throw dbErr;
      });
    }
    return {
      ok: true,
      executed: false,
      reason: 'auto_track_disabled',
      schedule,
      related_pins_status: buildRelatedPinsStatus(wsSettings?.pin_graph_rules)
    };
  }

  const results = {
    ok: true,
    executed: false,
    schedule,
    watchlist_poll: null,
    discovery: null,
    related_pins_status: buildRelatedPinsStatus(wsSettings?.pin_graph_rules)
  };
  const runDisc = Boolean(force || forceDiscovery || schedule.discovery_due);
  const runWatch = Boolean(force || forceWatchlist || schedule.watchlist_poll_due);

  if (runWatch && !signal?.aborted) {
    results.watchlist_poll = await pollWatchlist(sql, {
      folderId, workspaceId: wid, existingRunId: !runDisc ? numericRunId : null,
      settingsOverrides, routerOptions, signal, onProgress: !runDisc ? onProgress : null, nowMs, env, ctx
    });
    results.executed = true;
  }

  if (runDisc && !signal?.aborted) {
    results.discovery = await runDiscovery(sql, {
      seedQueries, seedBoards, seedPinIds, folderId, workspaceId: wid, existingRunId: numericRunId,
      settingsOverrides, routerOptions, enableRelatedPins, runType: 'auto_cycle', signal, onProgress, nowMs, env, ctx
    });
    if (results.discovery?.related_pins_status) results.related_pins_status = results.discovery.related_pins_status;
    results.executed = true;
  }

  if (!results.executed) {
    results.reason = schedule.cooldown_active ? 'cooldown_active' : (!schedule.in_target_window ? 'outside_target_utc_window' : 'interval_not_elapsed');
    if (numericRunId !== null && sql && typeof sql === 'function') {
      await sql`
        UPDATE newborn_runs
        SET status = 'completed', progress_stage = 'completed',
            progress_detail = ${`Skipped (${results.reason}).`}, progress_pct = 100, completed_at = NOW()
        WHERE id = ${numericRunId};
      `.catch((dbErr) => {
        console.error('[newborn/autocycle] Failed to finalize skipped newborn_runs:', redactSecrets(dbErr?.message || String(dbErr)));
        throw dbErr;
      });
    }
  }
  return results;
}
