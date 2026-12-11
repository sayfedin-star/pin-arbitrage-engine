/**
 * src/modules/newborn/fleet-work-unit-builders.mjs
 *
 * Pure workspace-target folding, surface activity resolution, workload estimation,
 * and surface work-unit builders extracted from `src/modules/newborn/fleet-work-units.mjs`.
 */

import {
  buildNormalizedEnabledSurfaceSet,
  mergeSurfaceOverrideProps
} from './fleet-worker-slice.mjs';

export const MAX_FLEET_SHARDS = 20;

const FORBIDDEN_CLONE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainObject(val) {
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

export function resolveSurfaceActivity(settingsOverrides = null, workspaceSettings = null) {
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

export function resolveDynamicNewbornTargetShards({ itemCount, effectivePinWorkload, maxCap }) {
  if (itemCount <= 1 && effectivePinWorkload <= 10) return 1;
  if (itemCount >= MAX_FLEET_SHARDS || effectivePinWorkload > 100) return maxCap;
  const fromItems = itemCount > 1 ? Math.ceil(itemCount) : 1;
  const fromWorkload = effectivePinWorkload > 10 ? (Math.ceil((effectivePinWorkload - 10) / 5) + 1) : 1;
  return Math.max(1, Math.min(maxCap, Math.max(2, Math.min(MAX_FLEET_SHARDS - 1, Math.max(fromItems, fromWorkload)))));
}

export function estimateNewbornPinWorkload({
  cleanKeywords,
  cleanBoards,
  cleanPinIds,
  activity,
  workspaceSettings,
  settingsOverrides = null
}) {
  const targets = isPlainObject(workspaceSettings?.extraction_targets) ? workspaceSettings.extraction_targets : {};
  const surfaces = isPlainObject(settingsOverrides?.discovery?.surfaces) ? settingsOverrides.discovery.surfaces : {};
  const posNum = (...vals) => {
    for (const v of vals) {
      if (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0) {
        return Number(v);
      }
    }
    return 0;
  };
  const ovSearch = mergeSurfaceOverrideProps(surfaces, 'pin_serp_capsules', 'search');
  const ovIdeas = mergeSurfaceOverrideProps(surfaces, 'ideas_feeds', 'idea_page');
  const ovBoards = mergeSurfaceOverrideProps(surfaces, 'fresh_boards', 'boards');
  const ovMoreIdeas = mergeSurfaceOverrideProps(surfaces, 'board_more_ideas', 'boards');
  const ovHome = mergeSurfaceOverrideProps(surfaces, 'home_feed', null);
  const ovRel = mergeSurfaceOverrideProps(surfaces, 'related_pin_snowball', 'related_pins');

  const searchPins = activity.searchEnabled ? posNum(ovSearch?.target_pins, targets.search?.target_pins, 150) : 0;
  const ideaPins = activity.ideasEnabled ? posNum(ovIdeas?.target_pins, targets.idea_page?.target_pins, 150) : 0;
  const perBoardPins = posNum(ovBoards?.target_pins_per_board, ovMoreIdeas?.target_pins_per_board, targets.boards?.target_pins_per_board, 50);
  const boardsPins = activity.boardsEnabled ? (activity.maxBoards * perBoardPins) : 0;
  const homePins = activity.homeFeedEnabled ? posNum(ovHome?.target_pins, targets.home_feed?.target_pins, 150) : 0;
  const relPerSeed = posNum(ovRel?.target_pins, targets.related_pins?.target_pins, 150);
  const perKeywordPins = searchPins + ideaPins + boardsPins + (activity.snowballEnabled && cleanPinIds.length === 0 ? relPerSeed : 0);
  return (cleanKeywords.length * perKeywordPins) + (cleanBoards.length * perBoardPins) + homePins + (cleanPinIds.length * relPerSeed);
}

export function buildMultiDimensionalSurfaceUnits({ cleanKeywords, cleanBoards, cleanPinIds, activity, clampedRequested }) {
  const units = [];
  const hasKeywordSurface = activity.searchEnabled || activity.ideasEnabled || activity.boardsEnabled;
  const kwCount = cleanKeywords.length;
  const searchCounts = new Array(kwCount).fill(activity.searchEnabled ? 1 : 0);
  const ideasCounts = new Array(kwCount).fill(activity.ideasEnabled ? 1 : 0);
  const boardCounts = new Array(kwCount).fill(activity.boardsEnabled ? 1 : 0);
  const snowballKwCounts = new Array(kwCount).fill(
    hasKeywordSurface && activity.snowballEnabled && cleanPinIds.length === 0 ? 1 : 0
  );
  let homeFeedSlices = activity.homeFeedEnabled ? 1 : 0;
  const seedBoardSlices = cleanBoards.map(() => 1);
  const snowballPinSlices = cleanPinIds.map(() => 1);

  const countAllocated = () => {
    let total = homeFeedSlices;
    for (let i = 0; i < kwCount; i++) {
      const kwSum = searchCounts[i] + ideasCounts[i] + boardCounts[i] + snowballKwCounts[i];
      total += kwSum > 0 ? kwSum : 1;
    }
    for (const c of seedBoardSlices) total += c;
    for (const c of snowballPinSlices) total += c;
    return total;
  };

  // Phase 1: Expand per-keyword board slices up to maxBoards while slots remain
  if (activity.boardsEnabled && kwCount > 0) {
    let remaining = Math.max(0, clampedRequested - countAllocated());
    while (remaining > 0) {
      let progressed = false;
      for (let i = 0; i < kwCount && remaining > 0; i++) {
        if (boardCounts[i] < activity.maxBoards) {
          boardCounts[i] += 1;
          remaining -= 1;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
  }

  // Phase 2: Deterministically sub-slice enabled surfaces across remaining slots up to clampedRequested (e.g. 20)
  // Never sub-slice home_feed in keyword_full fallback (when no keyword surface is enabled)
  if (hasKeywordSurface) {
    const expandableBuckets = [];
    if (activity.searchEnabled) expandableBuckets.push('search');
    if (activity.ideasEnabled) expandableBuckets.push('ideas');
    if (activity.boardsEnabled) expandableBuckets.push('boards');
    if (activity.homeFeedEnabled) expandableBuckets.push('home_feed');
    if (cleanBoards.length > 0) expandableBuckets.push('seed_boards');
    if (cleanPinIds.length > 0) expandableBuckets.push('snowball_pins');
    else if (activity.snowballEnabled) expandableBuckets.push('snowball_kw');

    let remaining = Math.max(0, clampedRequested - countAllocated());
    const cursors = { search: 0, ideas: 0, boards: 0, seed_boards: 0, snowball_pins: 0, snowball_kw: 0 };
    while (remaining > 0 && expandableBuckets.length > 0) {
      let progressed = false;
      for (const bucket of expandableBuckets) {
        if (remaining <= 0) break;
        if (bucket === 'search' && kwCount > 0) {
          searchCounts[cursors.search % kwCount] += 1;
          cursors.search += 1;
          remaining -= 1;
          progressed = true;
        } else if (bucket === 'ideas' && kwCount > 0) {
          ideasCounts[cursors.ideas % kwCount] += 1;
          cursors.ideas += 1;
          remaining -= 1;
          progressed = true;
        } else if (bucket === 'boards' && kwCount > 0) {
          boardCounts[cursors.boards % kwCount] += 1;
          cursors.boards += 1;
          remaining -= 1;
          progressed = true;
        } else if (bucket === 'home_feed') {
          homeFeedSlices += 1;
          remaining -= 1;
          progressed = true;
        } else if (bucket === 'seed_boards' && seedBoardSlices.length > 0) {
          seedBoardSlices[cursors.seed_boards % seedBoardSlices.length] += 1;
          cursors.seed_boards += 1;
          remaining -= 1;
          progressed = true;
        } else if (bucket === 'snowball_pins' && snowballPinSlices.length > 0) {
          snowballPinSlices[cursors.snowball_pins % snowballPinSlices.length] += 1;
          cursors.snowball_pins += 1;
          remaining -= 1;
          progressed = true;
        } else if (bucket === 'snowball_kw' && kwCount > 0) {
          snowballKwCounts[cursors.snowball_kw % kwCount] += 1;
          cursors.snowball_kw += 1;
          remaining -= 1;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
  }

  for (let i = 0; i < kwCount; i++) {
    const keyword = cleanKeywords[i];
    if (activity.searchEnabled && searchCounts[i] > 0) {
      for (let s = 0; s < searchCounts[i]; s++) {
        units.push(searchCounts[i] > 1
          ? { type: 'pin_serp_capsules', keyword, page_slice_index: s, page_slice_total: searchCounts[i] }
          : { type: 'pin_serp_capsules', keyword });
      }
    }
    if (activity.ideasEnabled && ideasCounts[i] > 0) {
      for (let s = 0; s < ideasCounts[i]; s++) {
        units.push(ideasCounts[i] > 1
          ? { type: 'ideas_feeds', keyword, feed_slice_index: s, feed_slice_total: ideasCounts[i] }
          : { type: 'ideas_feeds', keyword });
      }
    }
    if (activity.boardsEnabled && boardCounts[i] > 0) {
      for (let sliceIdx = 0; sliceIdx < boardCounts[i]; sliceIdx++) {
        units.push({
          type: 'query_boards_slice',
          keyword,
          board_slice_index: sliceIdx,
          board_slice_total: boardCounts[i]
        });
      }
    }
    if (snowballKwCounts[i] > 0) {
      for (let s = 0; s < snowballKwCounts[i]; s++) {
        units.push(snowballKwCounts[i] > 1
          ? { type: 'snowball_slice', keyword, snowball_slice_index: s, snowball_slice_total: snowballKwCounts[i] }
          : { type: 'snowball_slice', keyword });
      }
    }
    if (!hasKeywordSurface) {
      units.push({ type: 'keyword_full', keyword });
    }
  }

  for (let s = 0; s < homeFeedSlices; s++) {
    units.push(homeFeedSlices > 1
      ? { type: 'home_feed', home_slice_index: s, home_slice_total: homeFeedSlices }
      : { type: 'home_feed' });
  }
  for (let i = 0; i < cleanBoards.length; i++) {
    const board = cleanBoards[i];
    const totalSlices = seedBoardSlices[i];
    for (let s = 0; s < totalSlices; s++) {
      units.push(totalSlices > 1
        ? { type: 'seed_board', board, board_page_slice_index: s, board_page_slice_total: totalSlices }
        : { type: 'seed_board', board });
    }
  }
  for (let i = 0; i < cleanPinIds.length; i++) {
    const pinId = cleanPinIds[i];
    const totalSlices = snowballPinSlices[i];
    for (let s = 0; s < totalSlices; s++) {
      units.push(totalSlices > 1
        ? { type: 'snowball_pin', pin_id: pinId, snowball_slice_index: s, snowball_slice_total: totalSlices }
        : { type: 'snowball_pin', pin_id: pinId });
    }
  }

  return units;
}

export function buildSeedAssetUnits({ cleanBoards, cleanPinIds, activity, clampedRequested = 1 }) {
  const boardSlices = cleanBoards.map(() => 1);
  let homeSlices = activity.homeFeedEnabled ? 1 : 0;
  const pinSlices = cleanPinIds.map(() => 1);
  const target = Math.max(1, Number(clampedRequested) || 1);
  const totalAllocated = () => boardSlices.reduce((a, b) => a + b, 0) + homeSlices + pinSlices.reduce((a, b) => a + b, 0);

  let remaining = Math.max(0, target - totalAllocated());
  let bCur = 0;
  let pCur = 0;
  while (remaining > 0) {
    let progressed = false;
    if (boardSlices.length > 0 && remaining > 0) {
      boardSlices[bCur % boardSlices.length] += 1;
      bCur += 1;
      remaining -= 1;
      progressed = true;
    }
    if (activity.homeFeedEnabled && remaining > 0) {
      homeSlices += 1;
      remaining -= 1;
      progressed = true;
    }
    if (pinSlices.length > 0 && remaining > 0) {
      pinSlices[pCur % pinSlices.length] += 1;
      pCur += 1;
      remaining -= 1;
      progressed = true;
    }
    if (!progressed) break;
  }

  const units = [];
  for (let i = 0; i < cleanBoards.length; i++) {
    const total = boardSlices[i];
    for (let s = 0; s < total; s++) {
      units.push(total > 1
        ? { type: 'seed_board', board: cleanBoards[i], board_page_slice_index: s, board_page_slice_total: total }
        : { type: 'seed_board', board: cleanBoards[i] });
    }
  }
  for (let s = 0; s < homeSlices; s++) {
    units.push(homeSlices > 1
      ? { type: 'home_feed', home_slice_index: s, home_slice_total: homeSlices }
      : { type: 'home_feed' });
  }
  for (let i = 0; i < cleanPinIds.length; i++) {
    const total = pinSlices[i];
    for (let s = 0; s < total; s++) {
      units.push(total > 1
        ? { type: 'snowball_pin', pin_id: cleanPinIds[i], snowball_slice_index: s, snowball_slice_total: total }
        : { type: 'snowball_pin', pin_id: cleanPinIds[i] });
    }
  }
  return units;
}
