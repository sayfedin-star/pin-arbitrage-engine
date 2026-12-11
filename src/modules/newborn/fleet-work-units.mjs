/**
 * src/modules/newborn/fleet-work-units.mjs
 *
 * Pure, Deterministic Multi-Dimensional Fleet Work-Unit Planner (SSOT).
 *
 * Replaces single-dimensional (`1 Shard = 1 Keyword`) sharding so:
 * 1. Single-keyword multi-surface hunts (e.g. `stuffing recipes` with Search + Idea Page + Boards)
 *    fan out in parallel across surfaces and board slices (`board_slice_index / board_slice_total`).
 * 2. Multi-keyword hunts (`keywords.length >= requestedShards`) shard keywords cleanly while also
 *    distributing `seed_boards` and `seed_pin_ids` round-robin across all workers (no worker-0 bottleneck).
 * 3. `Scroll Related` (`runType === 'snowball'`) distributes `seed_pin_ids` across up to 20 parallel
 *    GitHub Actions Fleet runners.
 */

import { buildMultiDimensionalWorkerSlice } from './fleet-worker-slice.mjs';
import { normalizeSurfaceKey } from './settings-catalogs.mjs';
import {
  MAX_FLEET_SHARDS,
  isPlainObject,
  deepClonePlain,
  foldWorkspaceTargetsIntoFleetOverrides,
  resolveSurfaceActivity,
  resolveDynamicNewbornTargetShards,
  estimateNewbornPinWorkload,
  buildMultiDimensionalSurfaceUnits,
  buildSeedAssetUnits
} from './fleet-work-unit-builders.mjs';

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
 * for any Newborn Fleet run (`discovery`, `cluster`, `snowball`).
 */
export function planNewbornFleetShards({
  runType = 'discovery',
  keywords = [],
  seedBoards = [],
  seedPinIds = [],
  settingsOverrides = null,
  workspaceSettings = null,
  requestedShards = null,
  maxShards = MAX_FLEET_SHARDS
} = {}) {
  const cleanRunType = String(runType || 'discovery').trim().toLowerCase() || 'discovery';
  const cleanKeywords = Array.from(new Set((Array.isArray(keywords) ? keywords : [keywords]).map((q) => String(q || '').trim().toLowerCase()).filter(Boolean)));
  const cleanBoards = Array.isArray(seedBoards) ? seedBoards.filter((b) => b && (b.board_id || b.clean_path || b.url)) : [];
  const cleanPinIds = Array.from(new Set((Array.isArray(seedPinIds) ? seedPinIds : [seedPinIds]).map((id) => String(id || '').trim()).filter(Boolean)));

  const maxCap = Math.max(1, Math.min(MAX_FLEET_SHARDS, Math.round(Number(maxShards) || MAX_FLEET_SHARDS)));
  const effectiveOverrides = foldWorkspaceTargetsIntoFleetOverrides(settingsOverrides, workspaceSettings);
  const activity = resolveSurfaceActivity(effectiveOverrides);
  const hasExplicitRequested = requestedShards !== null && requestedShards !== undefined && requestedShards !== '' && Number.isFinite(Number(requestedShards)) && Number(requestedShards) > 0;
  const itemCount = Math.max(cleanKeywords.length, cleanBoards.length, cleanPinIds.length, activity.homeFeedEnabled ? 1 : 0);
  const estimatedPinWorkload = estimateNewbornPinWorkload({
    cleanKeywords,
    cleanBoards,
    cleanPinIds,
    activity,
    workspaceSettings,
    settingsOverrides: effectiveOverrides
  });
  const clampedRequested = hasExplicitRequested
    ? Math.max(1, Math.min(maxCap, Math.round(Number(requestedShards))))
    : resolveDynamicNewbornTargetShards({ itemCount, effectivePinWorkload: estimatedPinWorkload, maxCap });

  // Mode 1: Explicit Snowball run (or pin-only run with no keywords/boards/home_feed)
  if (cleanRunType === 'snowball' || (cleanKeywords.length === 0 && cleanBoards.length === 0 && !activity.homeFeedEnabled && cleanPinIds.length > 0)) {
    const units = [];
    if (cleanPinIds.length > 0) {
      const pinSlices = cleanPinIds.map(() => 1);
      let rem = Math.max(0, clampedRequested - cleanPinIds.length);
      let cur = 0;
      while (rem > 0) {
        pinSlices[cur % cleanPinIds.length] += 1;
        cur += 1;
        rem -= 1;
      }
      for (let i = 0; i < cleanPinIds.length; i++) {
        const total = pinSlices[i];
        for (let s = 0; s < total; s++) {
          units.push(total > 1
            ? { type: 'snowball_pin', pin_id: cleanPinIds[i], snowball_slice_index: s, snowball_slice_total: total }
            : { type: 'snowball_pin', pin_id: cleanPinIds[i] });
        }
      }
    }
    const effectiveShards = units.length > 0
      ? Math.max(1, Math.min(clampedRequested, units.length))
      : 1;
    return {
      strategy: 'snowball_pins',
      runType: 'snowball',
      requestedShards: clampedRequested,
      effectiveShards,
      units,
      keywords: [],
      seedBoards: [],
      seedPinIds: cleanPinIds,
      settingsOverrides: effectiveOverrides ? deepClonePlain(effectiveOverrides) : null,
      activity
    };
  }

  // Mode 2: Multi-keyword run where keywords already saturate requested shards
  if (cleanKeywords.length >= clampedRequested) {
    const units = cleanKeywords.map((keyword) => ({ type: 'keyword_full', keyword }));
    return {
      strategy: 'keyword_sharded',
      runType: cleanRunType,
      requestedShards: clampedRequested,
      effectiveShards: clampedRequested,
      units,
      keywords: cleanKeywords,
      seedBoards: cleanBoards,
      seedPinIds: cleanPinIds,
      settingsOverrides: effectiveOverrides ? deepClonePlain(effectiveOverrides) : null,
      activity
    };
  }

  // Mode 3: Keywords > 0 AND Keywords < requestedShards -> Multi-dimensional surface + board-slice fan-out
  if (cleanKeywords.length > 0) {
    const units = buildMultiDimensionalSurfaceUnits({
      cleanKeywords,
      cleanBoards,
      cleanPinIds,
      activity,
      clampedRequested
    });

    const effectiveShards = Math.max(1, Math.min(clampedRequested, Math.max(1, units.length)));
    return {
      strategy: 'multi_dimensional',
      runType: cleanRunType,
      requestedShards: clampedRequested,
      effectiveShards,
      units,
      keywords: cleanKeywords,
      seedBoards: cleanBoards,
      seedPinIds: cleanPinIds,
      settingsOverrides: effectiveOverrides ? deepClonePlain(effectiveOverrides) : null,
      activity
    };
  }

  // Mode 4: Board-only / Home-feed-only / Unseeded autonomous sweep
  if (cleanBoards.length > 0 || activity.homeFeedEnabled) {
    const units = buildSeedAssetUnits({ cleanBoards, cleanPinIds, activity, clampedRequested });
    const effectiveShards = Math.max(1, Math.min(clampedRequested, Math.max(1, units.length)));
    return {
      strategy: 'seed_assets',
      runType: cleanRunType,
      requestedShards: clampedRequested,
      effectiveShards,
      units,
      keywords: [],
      seedBoards: cleanBoards,
      seedPinIds: cleanPinIds,
      settingsOverrides: effectiveOverrides ? deepClonePlain(effectiveOverrides) : null,
      activity
    };
  }

  return {
    strategy: 'autonomous',
    runType: cleanRunType,
    requestedShards: clampedRequested,
    effectiveShards: clampedRequested,
    units: [],
    keywords: [],
    seedBoards: [],
    seedPinIds: [],
    settingsOverrides: effectiveOverrides ? deepClonePlain(effectiveOverrides) : null,
    activity
  };
}

/**
 * Resolves the exact workload slice (`myQueries`, `myBoards`, `myPinIds`, `snowballOnly`,
 * `workerSettingsOverrides`, `empty`) for a specific Fleet worker `(workerIndex, workerTotal)`.
 */
export function resolveShardAssignmentForWorker(plan, workerIndex = 0, workerTotal = null) {
  const effectiveTotal = Math.max(1, Number(workerTotal) || Number(plan?.effectiveShards) || 1);
  const effectiveIndex = Math.max(0, Math.min(effectiveTotal - 1, Number(workerIndex) || 0));
  const baseOverrides = plan?.settingsOverrides ? deepClonePlain(plan.settingsOverrides) : {};
  const activity = plan?.activity || resolveSurfaceActivity(baseOverrides);

  // 1. Snowball strategy
  if (plan?.strategy === 'snowball_pins') {
    const allUnits = Array.isArray(plan.units) && plan.units.length > 0
      ? plan.units
      : (Array.isArray(plan.seedPinIds) ? plan.seedPinIds.map((pin_id) => ({ type: 'snowball_pin', pin_id })) : []);
    const myUnits = allUnits.filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    const myPinIds = Array.from(new Set(myUnits.map((u) => u?.pin_id).filter(Boolean)));
    const empty = allUnits.length > 0 && myUnits.length === 0;
    const workerOverrides = deepClonePlain(baseOverrides);
    const snowIndices = myUnits.map((u) => u?.snowball_slice_index).filter(Number.isInteger);
    const snowTotal = myUnits.reduce((m, u) => Math.max(m, Number(u?.snowball_slice_total) || 1), 1);
    if (snowTotal > 1) {
      workerOverrides.discovery = isPlainObject(workerOverrides.discovery) ? workerOverrides.discovery : {};
      workerOverrides.discovery.snowball = {
        ...(isPlainObject(workerOverrides.discovery.snowball) ? workerOverrides.discovery.snowball : {}),
        enabled: true,
        slice_index: snowIndices[0] ?? 0,
        slice_indices: Array.from(new Set(snowIndices)).sort((a, b) => a - b),
        slice_total: snowTotal
      };
    }
    return {
      strategy: 'snowball_pins',
      runType: 'snowball',
      snowballOnly: true,
      myQueries: [],
      myBoards: [],
      myPinIds,
      workerSettingsOverrides: Object.keys(workerOverrides).length > 0 ? workerOverrides : null,
      units: myUnits,
      empty
    };
  }

  // 2. Keyword-sharded strategy (keywords >= shards): round-robin across keywords, boards, and pins
  if (plan?.strategy === 'keyword_sharded') {
    const myQueries = (plan.keywords || []).filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    const myBoards = (plan.seedBoards || []).filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    const myPinIds = (plan.seedPinIds || []).filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    const workerOverrides = deepClonePlain(baseOverrides);
    if (activity.homeFeedEnabled && effectiveIndex > 0) {
      workerOverrides.discovery = isPlainObject(workerOverrides.discovery) ? workerOverrides.discovery : {};
      workerOverrides.discovery.surfaces = isPlainObject(workerOverrides.discovery.surfaces) ? workerOverrides.discovery.surfaces : {};
      if (Array.isArray(workerOverrides.discovery.enabled_surfaces)) {
        workerOverrides.discovery.enabled_surfaces = workerOverrides.discovery.enabled_surfaces.filter(
          (s) => normalizeSurfaceKey(s) !== 'home_feed'
        );
      }
      workerOverrides.discovery.surfaces.home_feed = {
        ...(isPlainObject(workerOverrides.discovery.surfaces.home_feed) ? workerOverrides.discovery.surfaces.home_feed : {}),
        enabled: false
      };
    }
    const empty = myQueries.length === 0 && myBoards.length === 0 && myPinIds.length === 0 && !(activity.homeFeedEnabled && effectiveIndex === 0);
    return {
      strategy: 'keyword_sharded',
      runType: plan.runType || 'discovery',
      snowballOnly: false,
      myQueries,
      myBoards,
      myPinIds,
      workerSettingsOverrides: Object.keys(workerOverrides).length > 0 ? workerOverrides : null,
      units: myQueries.map((keyword) => ({ type: 'keyword_full', keyword })),
      empty
    };
  }

  // 3. Multi-dimensional & seed_assets strategies
  if (plan?.strategy === 'multi_dimensional' || plan?.strategy === 'seed_assets') {
    const allUnits = Array.isArray(plan.units) ? plan.units : [];
    const myUnits = allUnits.filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    if (myUnits.length === 0) {
      return {
        strategy: plan.strategy,
        runType: plan.runType || 'discovery',
        snowballOnly: false,
        myQueries: [],
        myBoards: [],
        myPinIds: [],
        workerSettingsOverrides: null,
        units: [],
        empty: true
      };
    }

    return buildMultiDimensionalWorkerSlice({ plan, myUnits, baseOverrides, activity, deepClonePlain });
  }

  // 4. Autonomous sweep fallback
  return {
    strategy: 'autonomous',
    runType: plan?.runType || 'discovery',
    snowballOnly: false,
    myQueries: [],
    myBoards: [],
    myPinIds: [],
    workerSettingsOverrides: Object.keys(baseOverrides).length > 0 ? baseOverrides : null,
    units: [],
    empty: false
  };
}
