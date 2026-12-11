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

import {
  buildMultiDimensionalWorkerSlice,
  buildNormalizedEnabledSurfaceSet,
  mergeSurfaceOverrideProps
} from './fleet-worker-slice.mjs';
import { normalizeSurfaceKey } from './settings-catalogs.mjs';

const MAX_FLEET_SHARDS = 20;

const FORBIDDEN_CLONE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function deepClonePlain(val) {
  if (Array.isArray(val)) return val.map(deepClonePlain);
  if (isPlainObject(val)) {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (FORBIDDEN_CLONE_KEYS.has(k)) continue;
      out[k] = deepClonePlain(v);
    }
    return out;
  }
  return val;
}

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
 * Pure SSOT helper that folds `workspace_settings.extraction_targets` (plus `guest_only_discovery`
 * and `pin_graph_rules.engine_mode`) into `settingsOverrides` for any surface/option not explicitly
 * overridden by the caller or `enabled_surfaces` list.
 * Guarantees identical surface planning across direct runs, Fleet run creation, dispatch, and workers.
 */
export function foldWorkspaceTargetsIntoFleetOverrides(settingsOverrides = null, workspaceSettings = null) {
  const base = isPlainObject(settingsOverrides) ? deepClonePlain(settingsOverrides) : {};
  if (!isPlainObject(workspaceSettings)) {
    return Object.keys(base).length > 0 ? base : null;
  }

  const targets = isPlainObject(workspaceSettings.extraction_targets) ? workspaceSettings.extraction_targets : null;
  const hasWsGuest = typeof workspaceSettings.guest_only_discovery === 'boolean';
  const wsEngineMode = workspaceSettings.pin_graph_rules?.engine_mode;
  if (!targets && !hasWsGuest && !wsEngineMode) {
    return Object.keys(base).length > 0 ? base : null;
  }

  base.discovery = isPlainObject(base.discovery) ? base.discovery : {};
  base.discovery.surfaces = isPlainObject(base.discovery.surfaces) ? base.discovery.surfaces : {};
  const surf = base.discovery.surfaces;
  const ovEnabledList = buildNormalizedEnabledSurfaceSet(base.discovery.enabled_surfaces);

  if (hasWsGuest && base.discovery.guest_only_discovery === undefined) {
    base.discovery.guest_only_discovery = workspaceSettings.guest_only_discovery;
  }
  if (wsEngineMode && base.discovery.related_engine_mode === undefined && base.discovery.engine_mode === undefined) {
    base.discovery.related_engine_mode = String(wsEngineMode).trim().toLowerCase();
  }

  if (targets) {
    const foldSimple = (surfaceKey, targetKey, aliasKey = null) => {
      const t = isPlainObject(targets[targetKey]) ? targets[targetKey] : null;
      if (!t || typeof t.enabled !== 'boolean') return;
      const mergedOv = mergeSurfaceOverrideProps(surf, surfaceKey, aliasKey);
      if (!ovEnabledList && typeof mergedOv?.enabled !== 'boolean') {
        const existing = typeof surf[surfaceKey] === 'boolean'
          ? { enabled: surf[surfaceKey] }
          : (isPlainObject(surf[surfaceKey]) ? surf[surfaceKey] : {});
        surf[surfaceKey] = { ...existing, enabled: t.enabled };
      }
    };

    foldSimple('pin_serp_capsules', 'search', 'search');
    foldSimple('ideas_feeds', 'idea_page', 'idea_page');
    foldSimple('home_feed', 'home_feed', null);

    const tBoards = isPlainObject(targets.boards) ? targets.boards : null;
    if (tBoards) {
      for (const bKey of ['fresh_boards', 'board_more_ideas']) {
        const mergedBoard = mergeSurfaceOverrideProps(surf, bKey, 'boards');
        const existing = typeof surf[bKey] === 'boolean'
          ? { enabled: surf[bKey] }
          : (isPlainObject(surf[bKey]) ? surf[bKey] : {});
        const nextObj = { ...existing };
        let mutated = false;
        if (typeof tBoards.enabled === 'boolean' && !ovEnabledList && typeof mergedBoard?.enabled !== 'boolean') {
          nextObj.enabled = tBoards.enabled;
          mutated = true;
        }
        if (bKey === 'fresh_boards' && mergedBoard?.max_boards_to_expand === undefined && mergedBoard?.max_boards === undefined) {
          const mb = Number(tBoards.max_boards);
          if (Number.isFinite(mb) && mb > 0) {
            nextObj.max_boards_to_expand = Math.max(1, Math.min(50, Math.round(mb)));
            mutated = true;
          }
        }
        if (mutated) surf[bKey] = nextObj;
      }
    }
  }

  return base;
}

function resolveSurfaceActivity(settingsOverrides = null, workspaceSettings = null) {
  const effectiveOverrides = foldWorkspaceTargetsIntoFleetOverrides(settingsOverrides, workspaceSettings);
  const surfaces = isPlainObject(effectiveOverrides?.discovery?.surfaces)
    ? effectiveOverrides.discovery.surfaces
    : {};
  const enabledList = buildNormalizedEnabledSurfaceSet(effectiveOverrides?.discovery?.enabled_surfaces);

  const isEnabledFlag = (primaryKey, aliasKey, defaultVal) => {
    const mergedOv = mergeSurfaceOverrideProps(surfaces, primaryKey, aliasKey);
    if (typeof mergedOv?.enabled === 'boolean') return mergedOv.enabled;
    if (enabledList) {
      return enabledList.has(primaryKey) || (aliasKey ? enabledList.has(aliasKey) : false);
    }
    return defaultVal;
  };

  // Defaults match SURFACES_CATALOG in src/modules/newborn/settings.mjs
  const searchEnabled = isEnabledFlag('pin_serp_capsules', 'search', true);
  const ideasEnabled = isEnabledFlag('ideas_feeds', 'idea_page', true);
  const freshBoardsEnabled = isEnabledFlag('fresh_boards', 'boards', true);
  const boardMoreIdeasEnabled = isEnabledFlag('board_more_ideas', 'boards', true);
  const boardFeedEnabled = isEnabledFlag('board_feed', null, false);
  const boardsEnabled = freshBoardsEnabled && (boardMoreIdeasEnabled || boardFeedEnabled);
  const homeFeedEnabled = isEnabledFlag('home_feed', null, false);
  const rawRelSurf = mergeSurfaceOverrideProps(surfaces, 'related_pin_snowball', 'related_pins')?.enabled;
  const rawSnowFlag = effectiveOverrides?.discovery?.snowball?.enabled;
  const snowballEnabled = rawRelSurf !== undefined
    ? rawRelSurf === true
    : (rawSnowFlag !== undefined
        ? rawSnowFlag === true
        : Boolean(enabledList && (enabledList.has('related_pin_snowball') || enabledList.has('related_pins'))));

  const rawMaxBoards = Number(
    surfaces.fresh_boards?.max_boards_to_expand
    ?? surfaces.fresh_boards?.max_boards
    ?? surfaces.boards?.max_boards
    ?? 10
  );
  const maxBoards = Number.isFinite(rawMaxBoards) && rawMaxBoards > 0
    ? Math.max(1, Math.min(50, Math.round(rawMaxBoards)))
    : 10;

  return {
    searchEnabled, ideasEnabled, freshBoardsEnabled, boardMoreIdeasEnabled,
    boardFeedEnabled, boardsEnabled, homeFeedEnabled, snowballEnabled, maxBoards
  };
}

function resolveDynamicNewbornTargetShards({ itemCount, effectivePinWorkload, maxCap }) {
  if (itemCount <= 1 && effectivePinWorkload <= 10) return 1;
  if (itemCount >= MAX_FLEET_SHARDS || effectivePinWorkload > 100) return maxCap;
  const fromItems = itemCount > 1 ? Math.ceil(itemCount) : 1;
  const fromWorkload = effectivePinWorkload > 10 ? (Math.ceil((effectivePinWorkload - 10) / 5) + 1) : 1;
  return Math.max(1, Math.min(maxCap, Math.max(2, Math.min(MAX_FLEET_SHARDS - 1, Math.max(fromItems, fromWorkload)))));
}

function estimateNewbornPinWorkload({ cleanKeywords, cleanBoards, cleanPinIds, activity, workspaceSettings }) {
  const targets = isPlainObject(workspaceSettings?.extraction_targets) ? workspaceSettings.extraction_targets : {};
  const posNum = (v, fb) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : fb);
  const searchPins = activity.searchEnabled ? posNum(targets.search?.target_pins, 150) : 0;
  const ideaPins = activity.ideasEnabled ? posNum(targets.idea_page?.target_pins, 150) : 0;
  const perBoardPins = posNum(targets.boards?.target_pins_per_board, 50);
  const boardsPins = activity.boardsEnabled ? (activity.maxBoards * perBoardPins) : 0;
  const homePins = activity.homeFeedEnabled ? posNum(targets.home_feed?.target_pins, 150) : 0;
  const perKeywordPins = searchPins + ideaPins + boardsPins;
  return (cleanKeywords.length * perKeywordPins) + (cleanBoards.length * perBoardPins) + homePins + (cleanPinIds.length * 100);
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
  const estimatedPinWorkload = estimateNewbornPinWorkload({ cleanKeywords, cleanBoards, cleanPinIds, activity, workspaceSettings });
  const clampedRequested = hasExplicitRequested
    ? Math.max(1, Math.min(maxCap, Math.round(Number(requestedShards))))
    : resolveDynamicNewbornTargetShards({ itemCount, effectivePinWorkload: estimatedPinWorkload, maxCap });

  // Mode 1: Explicit Snowball run (or pin-only run with no keywords/boards/home_feed)
  if (cleanRunType === 'snowball' || (cleanKeywords.length === 0 && cleanBoards.length === 0 && !activity.homeFeedEnabled && cleanPinIds.length > 0)) {
    const units = cleanPinIds.map((pinId) => ({ type: 'snowball_pin', pin_id: pinId }));
    const effectiveShards = cleanPinIds.length > 0
      ? Math.max(1, Math.min(clampedRequested, cleanPinIds.length))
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
    const units = [];
    const fixedPerKeyword = (activity.searchEnabled ? 1 : 0) + (activity.ideasEnabled ? 1 : 0);
    const nonBoardUnitsCount =
      (cleanKeywords.length * fixedPerKeyword) +
      (activity.homeFeedEnabled ? 1 : 0) +
      cleanBoards.length +
      cleanPinIds.length;

    const remainingForBoards = Math.max(cleanKeywords.length, clampedRequested - nonBoardUnitsCount);
    const boardSlicesPerKeyword = activity.boardsEnabled
      ? Math.max(1, Math.min(activity.maxBoards, Math.floor(remainingForBoards / cleanKeywords.length) || 1))
      : 0;

    for (const keyword of cleanKeywords) {
      if (activity.searchEnabled) {
        units.push({ type: 'pin_serp_capsules', keyword });
      }
      if (activity.ideasEnabled) {
        units.push({ type: 'ideas_feeds', keyword });
      }
      if (activity.boardsEnabled && boardSlicesPerKeyword > 0) {
        for (let sliceIdx = 0; sliceIdx < boardSlicesPerKeyword; sliceIdx++) {
          units.push({
            type: 'query_boards_slice',
            keyword,
            board_slice_index: sliceIdx,
            board_slice_total: boardSlicesPerKeyword
          });
        }
      }
      // Fallback if operator disabled all 3 keyword surfaces: still keep 1 unit so keyword isn't dropped
      if (!activity.searchEnabled && !activity.ideasEnabled && !activity.boardsEnabled) {
        units.push({ type: 'keyword_full', keyword });
      }
    }

    if (activity.homeFeedEnabled) {
      units.push({ type: 'home_feed' });
    }
    for (const board of cleanBoards) {
      units.push({ type: 'seed_board', board });
    }
    for (const pinId of cleanPinIds) {
      units.push({ type: 'snowball_pin', pin_id: pinId });
    }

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
    const units = [];
    for (const board of cleanBoards) {
      units.push({ type: 'seed_board', board });
    }
    if (activity.homeFeedEnabled) {
      units.push({ type: 'home_feed' });
    }
    for (const pinId of cleanPinIds) {
      units.push({ type: 'snowball_pin', pin_id: pinId });
    }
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
    const allPinIds = Array.isArray(plan.seedPinIds) ? plan.seedPinIds : [];
    const myPinIds = allPinIds.filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    const empty = allPinIds.length > 0 && myPinIds.length === 0;
    return {
      strategy: 'snowball_pins',
      runType: 'snowball',
      snowballOnly: true,
      myQueries: [],
      myBoards: [],
      myPinIds,
      workerSettingsOverrides: Object.keys(baseOverrides).length > 0 ? baseOverrides : null,
      units: myPinIds.map((pin_id) => ({ type: 'snowball_pin', pin_id })),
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
