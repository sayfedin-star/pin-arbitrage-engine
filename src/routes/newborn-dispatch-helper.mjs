/**
 * src/routes/newborn-dispatch-helper.mjs
 *
 * Shared Fleet / Direct Newborn Hunt Dispatch Execution Helper (`< 160 LOC`).
 * Pure helper leaf imported by `src/routes/newborn-runs-routes.mjs`.
 */

import { buildRelatedPinsStatus, getWorkspaceSettingsBundle } from '../modules/workspaces/context.mjs';
import { sanitizeNewbornRunRow } from '../modules/newborn/queries.mjs';
import { enqueueNewbornRun, createFleetBackedNewbornRun } from '../modules/newborn/run-queue.mjs';
import { validateNewbornPreflightSurfaces } from '../modules/newborn/rehunt-scheduler.mjs';
import { jsonResponse, checkPinterestCircuitBreaker } from '../http/security-and-response.mjs';
import {
  resolveExecutionMode,
  sendDirectModeCircuitBreaker,
  assertOptionalSettingsPlainObject
} from './newborn-helpers.mjs';

const buildRouterOpts = (env) => ({ env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) });
const sanitizeDispatchPayload = (res) => (res && typeof res === 'object' && res.run ? { ...res, run: sanitizeNewbornRunRow(res.run) } : res);

export function normalizeDiscoverKeywordsField(raw) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    return raw.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);
  }
  return [raw];
}

export async function dispatchHuntExecution({
  sql, workspaceId, env, ctx, reply, body,
  runType, keywordsCount, estimatedPins, defaultShards,
  fleetOpts, directOpts, fleetErrorMsg, extraFields = {}
}) {
  assertOptionalSettingsPlainObject(body);
  const bundle = sql
    ? await getWorkspaceSettingsBundle(sql, workspaceId, { includeNewborn: true, includeCookieEnc: true, env })
    : null;
  const wsSettings = bundle?.wsSettings || null;
  const relatedPinsStatus = buildRelatedPinsStatus(wsSettings?.pin_graph_rules);

  const isSnowball = runType === 'snowball';
  const baseOverrides = fleetOpts?.settingsOverrides ?? directOpts?.settingsOverrides ?? null;
  const preflight = await validateNewbornPreflightSurfaces(sql, {
    workspaceId,
    env,
    settingsOverrides: baseOverrides,
    isSnowball,
    wsSettings,
    resolvedCookie: bundle?.resolvedCookie || null,
    preloadedRow: bundle ? bundle.newbornSettings : undefined
  });
  if (!preflight.ok) {
    return jsonResponse({
      success: false,
      error: preflight.error,
      message: preflight.message,
      guest_dead_surfaces: preflight.guest_dead_surfaces || []
    }, preflight.status || 400, -1);
  }
  const effectiveFleetOpts = fleetOpts ? { ...fleetOpts, settingsOverrides: preflight.sanitized_overrides, wsSettings } : fleetOpts;
  const effectiveDirectOpts = directOpts
    ? {
        ...directOpts,
        settingsOverrides: preflight.sanitized_overrides,
        wsSettings,
        resolvedCookie: bundle?.resolvedCookie || null,
        preloadedRow: bundle ? bundle.newbornSettings : undefined
      }
    : directOpts;
  const preflightMeta = preflight.warnings.length > 0
    ? { preflight_warnings: preflight.warnings, stripped_surfaces: preflight.stripped_surfaces }
    : {};

  const computedEstimatedPins = typeof estimatedPins === 'function' ? estimatedPins(wsSettings) : estimatedPins;
  const explicitRequestedMode = body?.execution_mode ?? null;
  const effectiveRequestedMode = explicitRequestedMode || wsSettings?.execution_mode || 'fleet';
  const modeDecision = resolveExecutionMode({ requestedMode: effectiveRequestedMode, keywordsCount, estimatedPins: computedEstimatedPins, env });
  if (modeDecision.error) {
    return jsonResponse({ success: false, error: modeDecision.error, message: modeDecision.message }, modeDecision.status || 400, -1);
  }
  const folderId = body?.folder_id ?? null;

  if (modeDecision.mode === 'fleet') {
    const parsedShards = (typeof body?.shards === 'number' || typeof body?.shards === 'string') ? Number(body.shards) : NaN;
    const requestedShards = Number.isFinite(parsedShards) && parsedShards > 0
      ? Math.min(20, Math.max(1, parsedShards))
      : Math.min(20, Math.max(1, defaultShards));
    const fleetRes = await createFleetBackedNewbornRun(sql, { runType, folderId, workspaceId, shards: requestedShards, env, ...effectiveFleetOpts });
    if (!fleetRes.ok) {
      return jsonResponse({ success: false, error: fleetRes.error || 'DISPATCH_FAILED', message: fleetRes.message || fleetErrorMsg }, fleetRes.status || 502, -1);
    }
    return jsonResponse({
      success: true,
      estimated_pins: computedEstimatedPins,
      related_pins_status: fleetRes.related_pins_status || relatedPinsStatus,
      ...preflightMeta,
      ...extraFields,
      ...sanitizeDispatchPayload(fleetRes)
    }, 202, -1);
  }

  const cb = await checkPinterestCircuitBreaker(env);
  if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);

  const queued = await enqueueNewbornRun(sql, {
    runType, folderId, workspaceId, enableRelatedPins: false,
    routerOptions: buildRouterOpts(env), env, ctx, ...effectiveDirectOpts
  });
  return jsonResponse({
    success: true,
    estimated_pins: computedEstimatedPins,
    related_pins_status: queued.related_pins_status || relatedPinsStatus,
    ...preflightMeta,
    ...extraFields,
    ...sanitizeDispatchPayload(queued)
  }, 202, -1);
}
