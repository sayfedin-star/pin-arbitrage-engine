/**
 * src/modules/newborn/fleet-work-units.mjs
 *
 * Pure, Deterministic Multi-Dimensional Fleet Work-Unit Planner & Worker Slice Builder (SSOT).
 *
 * 1. Single-keyword multi-surface hunts fan out in parallel across surfaces and board slices.
 * 2. Multi-keyword hunts (`keywords.length >= requestedShards`) shard keywords cleanly while
 *    distributing `seed_boards` round-robin across workers.
 * 3. Option B retires legacy `snowball_pins` / `related_pin_snowball` shard planning (0 phantom runners).
 */

import { isPlainObject } from '../../domain/normalizers.mjs';
import { applyCookieAwareShardCap } from '../workspaces/cookie-pool.mjs';
import {
  MAX_FLEET_SHARDS,
  deepClonePlain,
  foldWorkspaceTargetsIntoFleetOverrides,
  resolveSurfaceActivity,
  resolveDynamicNewbornTargetShards,
  estimateNewbornPinWorkload,
  buildMultiDimensionalSurfaceUnits,
  buildSeedAssetUnits
} from './fleet-work-unit-builders.mjs';
import {
  disableHomeFeedInOverrides,
  buildMultiDimensionalWorkerSlice
} from './fleet-worker-slice.mjs';

export { deepClonePlain, foldWorkspaceTargetsIntoFleetOverrides };

/**
 * Extracts pure `settingsOverrides` from a persisted `newborn_runs.config_snapshot`,
 * stripping transport/planning metadata keys (`seed_boards`, `seed_pin_ids`, `shard_plan`).
 */
export function extractSettingsOverridesFromSnapshot(snapshot) {
  if (!isPlainObject(snapshot)) return null;
  const {
    seed_boards: _sb,
    seed_pin_ids: _sp,
    shard_plan: _plan,
    settings_overrides: wrappedSnake,
    settingsOverrides: wrappedCamel,
    ...rootOverrides
  } = snapshot;
  if (isPlainObject(wrappedSnake)) return deepClonePlain(wrappedSnake);
  if (isPlainObject(wrappedCamel)) return deepClonePlain(wrappedCamel);
  return Object.keys(rootOverrides).length > 0 ? deepClonePlain(rootOverrides) : null;
}

/**
 * Plans deterministic multi-dimensional work units and optimal shard count (`effectiveShards`)
 * for any Newborn Fleet run (`discovery`, `scheduled_rehunt`, `auto_cycle`).
 */
export function planNewbornFleetShards({
  runType = 'discovery',
  keywords = [],
  seedBoards = [],
  settingsOverrides = null,
  workspaceSettings = null,
  cookiePoolSummary = null,
  requestedShards = null,
  maxShards = MAX_FLEET_SHARDS
} = {}) {
  const cleanRunType = String(runType || 'discovery').trim().toLowerCase() || 'discovery';
  const cleanKeywords = Array.from(new Set((Array.isArray(keywords) ? keywords : [keywords]).map((q) => String(q || '').trim().toLowerCase()).filter(Boolean)));
  const cleanBoards = Array.isArray(seedBoards) ? seedBoards.filter((b) => b && (b.board_id || b.clean_path || b.url)) : [];

  const maxCap = Math.max(1, Math.min(MAX_FLEET_SHARDS, Math.round(Number(maxShards) || MAX_FLEET_SHARDS)));
  const effectiveOverrides = foldWorkspaceTargetsIntoFleetOverrides(settingsOverrides, workspaceSettings);
  const activity = resolveSurfaceActivity(effectiveOverrides);
  const hasKeywordSurface = activity.searchEnabled || activity.ideasEnabled || activity.boardsEnabled;
  const hasAnySurface = hasKeywordSurface || activity.homeFeedEnabled || cleanBoards.length > 0;
  const hasExplicitRequested = requestedShards !== null && requestedShards !== undefined && requestedShards !== '' && Number.isFinite(Number(requestedShards)) && Number(requestedShards) > 0;
  const itemCount = Math.max(hasKeywordSurface ? cleanKeywords.length : 0, cleanBoards.length, activity.homeFeedEnabled ? 1 : 0);
  const estimatedPinWorkload = estimateNewbornPinWorkload({
    cleanKeywords,
    cleanBoards,
    activity,
    workspaceSettings,
    settingsOverrides: effectiveOverrides
  });
  const rawClampedRequested = hasExplicitRequested
    ? Math.max(1, Math.min(maxCap, Math.round(Number(requestedShards))))
    : resolveDynamicNewbornTargetShards({ itemCount, effectivePinWorkload: estimatedPinWorkload, maxCap });
  const clampedRequested = applyCookieAwareShardCap({
    plannedShards: rawClampedRequested,
    workspaceSettings,
    cookiePoolSummary,
    settingsOverrides: effectiveOverrides
  });

  const makePlan = (strategy, overrides = {}) => ({
    strategy,
    runType: cleanRunType,
    requestedShards: clampedRequested,
    effectiveShards: clampedRequested,
    units: [],
    keywords: [],
    seedBoards: [],
    seedPinIds: [],
    settingsOverrides: effectiveOverrides ? deepClonePlain(effectiveOverrides) : null,
    activity,
    ...overrides
  });

  // Zero-surface guard: never fall through to emitting `keyword_full` units or empty GHA runners
  if (!hasAnySurface) {
    return makePlan('empty', {
      effectiveShards: 0,
      units: [],
      keywords: cleanKeywords,
      seedBoards: cleanBoards,
      seedPinIds: []
    });
  }

  // Mode 1: Multi-keyword run where keywords already saturate requested shards
  if (hasKeywordSurface && cleanKeywords.length >= clampedRequested) {
    return makePlan('keyword_sharded', {
      units: cleanKeywords.map((keyword) => ({ type: 'keyword_full', keyword })),
      keywords: cleanKeywords,
      seedBoards: cleanBoards,
      seedPinIds: []
    });
  }

  // Mode 2: Keywords > 0 AND Keywords < requestedShards -> Multi-dimensional surface + board-slice fan-out
  if (cleanKeywords.length > 0) {
    const units = buildMultiDimensionalSurfaceUnits({ cleanKeywords, cleanBoards, activity, clampedRequested });
    return makePlan('multi_dimensional', {
      effectiveShards: units.length > 0 ? Math.max(1, Math.min(clampedRequested, units.length)) : 0,
      units,
      keywords: cleanKeywords,
      seedBoards: cleanBoards,
      seedPinIds: []
    });
  }

  // Mode 3: Board-only / Home-feed-only / Unseeded autonomous sweep
  if (cleanBoards.length > 0 || activity.homeFeedEnabled) {
    const units = buildSeedAssetUnits({ cleanBoards, activity });
    return makePlan('seed_assets', {
      effectiveShards: units.length > 0 ? Math.max(1, Math.min(clampedRequested, units.length)) : 0,
      units,
      seedBoards: cleanBoards,
      seedPinIds: []
    });
  }

  return makePlan('autonomous');
}

/**
 * Resolves the exact workload slice (`myQueries`, `myBoards`, `myPinIds`,
 * `workerSettingsOverrides`, `empty`) for a specific Fleet worker `(workerIndex, workerTotal)`.
 */
export function resolveShardAssignmentForWorker(plan, workerIndex = 0, workerTotal = null) {
  const effectiveTotal = Math.max(1, Number(workerTotal) || Number(plan?.effectiveShards) || 1);
  const effectiveIndex = Math.max(0, Math.min(effectiveTotal - 1, Number(workerIndex) || 0));
  const baseOverrides = plan?.settingsOverrides ? deepClonePlain(plan.settingsOverrides) : {};
  const activity = plan?.activity || resolveSurfaceActivity(baseOverrides);

  const makeAssignment = (strategy, overrides = {}) => ({
    strategy,
    runType: plan?.runType || 'discovery',
    myQueries: [],
    myBoards: [],
    myPinIds: [],
    workerSettingsOverrides: null,
    units: [],
    empty: false,
    ...overrides
  });

  if (plan?.strategy === 'empty' || Number(plan?.effectiveShards) === 0) {
    return makeAssignment(plan?.strategy || 'empty', { empty: true });
  }

  // 1. Keyword-sharded strategy (keywords >= shards): round-robin across keywords and boards
  if (plan?.strategy === 'keyword_sharded') {
    const myQueries = (plan.keywords || []).filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    const myBoards = (plan.seedBoards || []).filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    const workerOverrides = deepClonePlain(baseOverrides);
    if (activity.homeFeedEnabled && effectiveIndex > 0) disableHomeFeedInOverrides(workerOverrides);
    if (activity.searchEnabled && activity.ideasEnabled && Array.isArray(plan?.keywords) && plan.keywords.length > 0) {
      workerOverrides.discovery = isPlainObject(workerOverrides.discovery) ? workerOverrides.discovery : {};
      workerOverrides.discovery.covered_search_queries = [...plan.keywords];
    }
    return makeAssignment('keyword_sharded', {
      myQueries,
      myBoards,
      myPinIds: [],
      workerSettingsOverrides: Object.keys(workerOverrides).length > 0 ? workerOverrides : null,
      units: myQueries.map((keyword) => ({ type: 'keyword_full', keyword })),
      empty: myQueries.length === 0 && myBoards.length === 0 && !(activity.homeFeedEnabled && effectiveIndex === 0)
    });
  }

  // 2. Multi-dimensional & seed_assets strategies
  if (plan?.strategy === 'multi_dimensional' || plan?.strategy === 'seed_assets') {
    const allUnits = Array.isArray(plan.units) ? plan.units : [];
    const myUnits = allUnits.filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    if (myUnits.length === 0) return makeAssignment(plan.strategy, { empty: true });
    return buildMultiDimensionalWorkerSlice({ plan, myUnits, baseOverrides, activity });
  }

  // 3. Autonomous sweep fallback
  return makeAssignment('autonomous', {
    workerSettingsOverrides: Object.keys(baseOverrides).length > 0 ? baseOverrides : null
  });
}
