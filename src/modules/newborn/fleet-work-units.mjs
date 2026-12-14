/**
 * src/modules/newborn/fleet-work-units.mjs
 *
 * Pure, Deterministic Multi-Dimensional Fleet Work-Unit Planner & Worker Slice Builder (SSOT).
 *
 * 1. Single-keyword multi-surface hunts fan out in parallel across surfaces and board slices.
 * 2. Multi-keyword hunts (`keywords.length >= requestedShards`) shard keywords cleanly while
 *    distributing `seed_boards` and `seed_pin_ids` round-robin across all workers.
 * 3. `Scroll Related` (`runType === 'snowball'`) distributes `seed_pin_ids` across up to 20 runners.
 */

import { CANONICAL_SURFACE_IDS, normalizeSurfaceKey } from './settings-catalogs.mjs';
import {
  MAX_FLEET_SHARDS,
  isPlainObject,
  deepClonePlain,
  pushSlicedUnits,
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

  // Mode 1: Explicit Snowball run (or pin-only run with no keywords/boards/home_feed)
  if (cleanRunType === 'snowball' || (cleanKeywords.length === 0 && cleanBoards.length === 0 && !activity.homeFeedEnabled && cleanPinIds.length > 0)) {
    const units = [];
    if (cleanPinIds.length > 0) {
      const pinSlices = cleanPinIds.map(() => 1);
      for (let cur = 0, rem = Math.max(0, clampedRequested - cleanPinIds.length); rem > 0; cur++, rem--) {
        pinSlices[cur % cleanPinIds.length] += 1;
      }
      for (let i = 0; i < cleanPinIds.length; i++) {
        pushSlicedUnits(units, pinSlices[i], { type: 'snowball_pin', pin_id: cleanPinIds[i] }, 'snowball_slice_index', 'snowball_slice_total');
      }
    }
    return makePlan('snowball_pins', {
      runType: 'snowball',
      effectiveShards: units.length > 0 ? Math.max(1, Math.min(clampedRequested, units.length)) : 1,
      units,
      seedPinIds: cleanPinIds
    });
  }

  // Mode 2: Multi-keyword run where keywords already saturate requested shards
  if (cleanKeywords.length >= clampedRequested) {
    return makePlan('keyword_sharded', {
      units: cleanKeywords.map((keyword) => ({ type: 'keyword_full', keyword })),
      keywords: cleanKeywords,
      seedBoards: cleanBoards,
      seedPinIds: cleanPinIds
    });
  }

  // Mode 3: Keywords > 0 AND Keywords < requestedShards -> Multi-dimensional surface + board-slice fan-out
  if (cleanKeywords.length > 0) {
    const units = buildMultiDimensionalSurfaceUnits({ cleanKeywords, cleanBoards, cleanPinIds, activity, clampedRequested });
    return makePlan('multi_dimensional', {
      effectiveShards: Math.max(1, Math.min(clampedRequested, Math.max(1, units.length))),
      units,
      keywords: cleanKeywords,
      seedBoards: cleanBoards,
      seedPinIds: cleanPinIds
    });
  }

  // Mode 4: Board-only / Home-feed-only / Unseeded autonomous sweep
  if (cleanBoards.length > 0 || activity.homeFeedEnabled) {
    const units = buildSeedAssetUnits({ cleanBoards, cleanPinIds, activity, clampedRequested });
    return makePlan('seed_assets', {
      effectiveShards: Math.max(1, Math.min(clampedRequested, Math.max(1, units.length))),
      units,
      seedBoards: cleanBoards,
      seedPinIds: cleanPinIds
    });
  }

  return makePlan('autonomous');
}

function trackSlice(bag, idx, total) {
  if (Number.isInteger(idx)) bag.indices.push(idx);
  if (Number(total) > bag.total) bag.total = Number(total);
}

function sortedUnique(arr) {
  return Array.from(new Set(arr)).sort((a, b) => a - b);
}

function disableHomeFeedInOverrides(workerOverrides) {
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

/**
 * Builds the exact per-worker surface & board-slice workload assignment for
 * `multi_dimensional` and `seed_assets` Fleet shard plans.
 */
function buildMultiDimensionalWorkerSlice({ plan, myUnits, baseOverrides, activity }) {
  const querySet = new Set();
  const searchQuerySet = new Set();
  const ideasQuerySet = new Set();
  const boardQuerySet = new Set();
  const boardSlicesByQuery = {};
  const myBoards = [];
  const seenBoardKeys = new Set();
  const myPinIds = [];
  const seenPinIds = new Set();
  let hasSearch = false;
  let hasIdeas = false;
  let hasBoardSlice = false;
  let hasFullKeyword = false;
  let hasHomeFeed = false;
  let hasSnowballSlice = false;
  const boardSlices = { indices: [], total: 1 };
  const searchPageSlices = { indices: [], total: 1 };
  const ideasFeedSlices = { indices: [], total: 1 };
  const homeFeedSlices = { indices: [], total: 1 };
  const seedBoardPageSlices = { indices: [], total: 1 };
  const snowballSlices = { indices: [], total: 1 };

  for (const u of myUnits) {
    if (u.type === 'pin_serp_capsules') {
      hasSearch = true;
      if (u.keyword) { querySet.add(u.keyword); searchQuerySet.add(u.keyword); }
      trackSlice(searchPageSlices, u.page_slice_index, u.page_slice_total);
    } else if (u.type === 'ideas_feeds') {
      hasIdeas = true;
      if (u.keyword) { querySet.add(u.keyword); ideasQuerySet.add(u.keyword); }
      trackSlice(ideasFeedSlices, u.feed_slice_index, u.feed_slice_total);
    } else if (u.type === 'query_boards_slice') {
      hasBoardSlice = true;
      if (u.keyword) {
        querySet.add(u.keyword);
        boardQuerySet.add(u.keyword);
        boardSlicesByQuery[u.keyword] ??= { indices: [], total: 1 };
        trackSlice(boardSlicesByQuery[u.keyword], u.board_slice_index, u.board_slice_total);
      }
      trackSlice(boardSlices, u.board_slice_index, u.board_slice_total);
    } else if (u.type === 'keyword_full') {
      hasFullKeyword = true;
      if (u.keyword) {
        querySet.add(u.keyword);
        if (activity.searchEnabled) searchQuerySet.add(u.keyword);
        if (activity.ideasEnabled) ideasQuerySet.add(u.keyword);
        if (activity.boardsEnabled) boardQuerySet.add(u.keyword);
      }
    } else if (u.type === 'seed_board' && u.board) {
      const bKey = String(u.board.board_id || u.board.clean_path || u.board.url || '').trim().toLowerCase();
      if (!bKey || !seenBoardKeys.has(bKey)) {
        if (bKey) seenBoardKeys.add(bKey);
        myBoards.push(u.board);
      }
      trackSlice(seedBoardPageSlices, u.board_page_slice_index, u.board_page_slice_total);
    } else if (u.type === 'home_feed') {
      hasHomeFeed = true;
      trackSlice(homeFeedSlices, u.home_slice_index, u.home_slice_total);
    } else if (u.type === 'snowball_pin' && u.pin_id) {
      hasSnowballSlice = true;
      if (!seenPinIds.has(u.pin_id)) { seenPinIds.add(u.pin_id); myPinIds.push(u.pin_id); }
      trackSlice(snowballSlices, u.snowball_slice_index, u.snowball_slice_total);
    } else if (u.type === 'snowball_slice') {
      hasSnowballSlice = true;
      if (u.keyword) querySet.add(u.keyword);
      trackSlice(snowballSlices, u.snowball_slice_index, u.snowball_slice_total);
    }
  }

  for (const kw of Object.keys(boardSlicesByQuery)) {
    boardSlicesByQuery[kw].indices = sortedUnique(boardSlicesByQuery[kw].indices);
  }

  const myQueries = Array.from(querySet);
  const surfaceQueries = {
    pin_serp_capsules: Array.from(searchQuerySet),
    ideas_feeds: Array.from(ideasQuerySet),
    fresh_boards: Array.from(boardQuerySet),
    board_slices_by_query: boardSlicesByQuery
  };
  const hasOnlyPinUnits = myPinIds.length > 0 && myQueries.length === 0 && myBoards.length === 0 && !hasHomeFeed;
  const workerOverrides = deepClonePlain(baseOverrides);
  workerOverrides.discovery = isPlainObject(workerOverrides.discovery) ? workerOverrides.discovery : {};
  workerOverrides.discovery.surfaces = isPlainObject(workerOverrides.discovery.surfaces) ? workerOverrides.discovery.surfaces : {};
  const surf = workerOverrides.discovery.surfaces;

  if (!hasFullKeyword) {
    // Clear enabled_surfaces & alias keys so normalizeNewbornSettings / workspace target folding
    // strictly respect this shard's exact per-surface isolation (never re-enabling sibling surfaces).
    delete workerOverrides.discovery.enabled_surfaces;
    const mergeAlias = (canonKey, aliasKey) => ({
      ...(isPlainObject(surf[aliasKey]) ? surf[aliasKey] : {}),
      ...(isPlainObject(surf[canonKey]) ? surf[canonKey] : {})
    });
    const hasAnyBoardWork = hasBoardSlice || myBoards.length > 0;
    surf.pin_serp_capsules = { ...mergeAlias('pin_serp_capsules', 'search'), enabled: hasSearch };
    surf.ideas_feeds = { ...mergeAlias('ideas_feeds', 'idea_page'), enabled: hasIdeas };
    surf.fresh_boards = { ...mergeAlias('fresh_boards', 'boards'), enabled: hasBoardSlice };
    surf.board_more_ideas = { ...mergeAlias('board_more_ideas', 'boards'), enabled: hasAnyBoardWork ? activity.boardMoreIdeasEnabled : false };
    surf.board_feed = { ...(isPlainObject(surf.board_feed) ? surf.board_feed : {}), enabled: hasAnyBoardWork ? activity.boardFeedEnabled : false };
    surf.home_feed = { ...(isPlainObject(surf.home_feed) ? surf.home_feed : {}), enabled: hasHomeFeed };
    for (const k of Object.keys(surf)) {
      if (!CANONICAL_SURFACE_IDS.has(k)) delete surf[k];
    }
    if (myPinIds.length > 0 || hasSnowballSlice) {
      surf.related_pin_snowball = { ...(isPlainObject(surf.related_pin_snowball) ? surf.related_pin_snowball : {}), enabled: true };
      workerOverrides.discovery.snowball = { ...(isPlainObject(workerOverrides.discovery.snowball) ? workerOverrides.discovery.snowball : {}), enabled: true };
    } else if (!hasSearch && !hasIdeas && !hasAnyBoardWork) {
      surf.related_pin_snowball = { ...(isPlainObject(surf.related_pin_snowball) ? surf.related_pin_snowball : {}), enabled: false };
      workerOverrides.discovery.snowball = { ...(isPlainObject(workerOverrides.discovery.snowball) ? workerOverrides.discovery.snowball : {}), enabled: false, max_hops: 0 };
    }
    workerOverrides.discovery.surface_queries = surfaceQueries;
    if (activity.searchEnabled && hasIdeas && Array.isArray(plan?.keywords) && plan.keywords.length > 0) {
      workerOverrides.discovery.covered_search_queries = [...plan.keywords];
    }
  } else if (!hasHomeFeed && activity.homeFeedEnabled) {
    disableHomeFeedInOverrides(workerOverrides);
    for (const k of Object.keys(surf)) {
      if (k !== 'home_feed' && normalizeSurfaceKey(k) === 'home_feed') delete surf[k];
    }
  }

  const surfaceSlices = {};
  for (const [key, bag] of [
    ['pin_serp_capsules', searchPageSlices],
    ['ideas_feeds', ideasFeedSlices],
    ['home_feed', homeFeedSlices],
    ['seed_boards', seedBoardPageSlices],
    ['snowball', snowballSlices]
  ]) {
    if (bag.total > 1) {
      const sorted = sortedUnique(bag.indices);
      surfaceSlices[key] = { index: sorted[0] ?? 0, indices: sorted, total: bag.total };
    }
  }
  if (Object.keys(surfaceSlices).length > 0) workerOverrides.discovery.surface_slices = surfaceSlices;

  if (hasBoardSlice && boardSlices.total > 1) {
    const sortedSlices = sortedUnique(boardSlices.indices);
    workerOverrides.discovery.board_slice_total = boardSlices.total;
    workerOverrides.discovery.board_slice_index = sortedSlices[0] ?? 0;
    workerOverrides.discovery.board_slice_indices = sortedSlices;
  }

  return {
    strategy: plan.strategy,
    runType: hasOnlyPinUnits ? 'snowball' : (plan.runType || 'discovery'),
    snowballOnly: hasOnlyPinUnits,
    myQueries,
    myBoards,
    myPinIds,
    surfaceQueries,
    assignedUnits: myUnits,
    workerSettingsOverrides: workerOverrides,
    units: myUnits,
    empty: false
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

  const makeAssignment = (strategy, overrides = {}) => ({
    strategy,
    runType: plan?.runType || 'discovery',
    snowballOnly: false,
    myQueries: [],
    myBoards: [],
    myPinIds: [],
    workerSettingsOverrides: null,
    units: [],
    empty: false,
    ...overrides
  });

  // 1. Snowball strategy
  if (plan?.strategy === 'snowball_pins') {
    const allUnits = Array.isArray(plan.units) && plan.units.length > 0
      ? plan.units
      : (Array.isArray(plan.seedPinIds) ? plan.seedPinIds.map((pin_id) => ({ type: 'snowball_pin', pin_id })) : []);
    const myUnits = allUnits.filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    const myPinIds = Array.from(new Set(myUnits.map((u) => u?.pin_id).filter(Boolean)));
    const workerOverrides = deepClonePlain(baseOverrides);
    const snowIndices = myUnits.map((u) => u?.snowball_slice_index).filter(Number.isInteger);
    const snowTotal = myUnits.reduce((m, u) => Math.max(m, Number(u?.snowball_slice_total) || 1), 1);
    if (snowTotal > 1) {
      workerOverrides.discovery = isPlainObject(workerOverrides.discovery) ? workerOverrides.discovery : {};
      workerOverrides.discovery.snowball = {
        ...(isPlainObject(workerOverrides.discovery.snowball) ? workerOverrides.discovery.snowball : {}),
        enabled: true,
        slice_index: snowIndices[0] ?? 0,
        slice_indices: sortedUnique(snowIndices),
        slice_total: snowTotal
      };
    }
    return makeAssignment('snowball_pins', {
      runType: 'snowball',
      snowballOnly: true,
      myPinIds,
      workerSettingsOverrides: Object.keys(workerOverrides).length > 0 ? workerOverrides : null,
      units: myUnits,
      empty: allUnits.length > 0 && myUnits.length === 0
    });
  }

  // 2. Keyword-sharded strategy (keywords >= shards): round-robin across keywords, boards, and pins
  if (plan?.strategy === 'keyword_sharded') {
    const myQueries = (plan.keywords || []).filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    const myBoards = (plan.seedBoards || []).filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    const myPinIds = (plan.seedPinIds || []).filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    const workerOverrides = deepClonePlain(baseOverrides);
    if (activity.homeFeedEnabled && effectiveIndex > 0) disableHomeFeedInOverrides(workerOverrides);
    return makeAssignment('keyword_sharded', {
      myQueries,
      myBoards,
      myPinIds,
      workerSettingsOverrides: Object.keys(workerOverrides).length > 0 ? workerOverrides : null,
      units: myQueries.map((keyword) => ({ type: 'keyword_full', keyword })),
      empty: myQueries.length === 0 && myBoards.length === 0 && myPinIds.length === 0 && !(activity.homeFeedEnabled && effectiveIndex === 0)
    });
  }

  // 3. Multi-dimensional & seed_assets strategies
  if (plan?.strategy === 'multi_dimensional' || plan?.strategy === 'seed_assets') {
    const allUnits = Array.isArray(plan.units) ? plan.units : [];
    const myUnits = allUnits.filter((_, idx) => idx % effectiveTotal === effectiveIndex);
    if (myUnits.length === 0) return makeAssignment(plan.strategy, { empty: true });
    return buildMultiDimensionalWorkerSlice({ plan, myUnits, baseOverrides, activity });
  }

  // 4. Autonomous sweep fallback
  return makeAssignment('autonomous', {
    workerSettingsOverrides: Object.keys(baseOverrides).length > 0 ? baseOverrides : null
  });
}
