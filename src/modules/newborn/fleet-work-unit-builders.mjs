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

export function estimateNewbornPinWorkload({ cleanKeywords, cleanBoards, cleanPinIds, activity, workspaceSettings }) {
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

export function buildMultiDimensionalSurfaceUnits({ cleanKeywords, cleanBoards, cleanPinIds, activity, clampedRequested }) {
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

  return units;
}

export function buildSeedAssetUnits({ cleanBoards, cleanPinIds, activity }) {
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
  return units;
}
