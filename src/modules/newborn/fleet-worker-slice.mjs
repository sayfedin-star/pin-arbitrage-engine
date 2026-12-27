/**
 * src/modules/newborn/fleet-worker-slice.mjs
 *
 * Internal per-worker surface & board-slice workload assignment helpers
 * extracted from `fleet-work-units.mjs`.
 */

import { isPlainObject } from '../../domain/normalizers.mjs';
import { CANONICAL_SURFACE_IDS, normalizeSurfaceKey } from './settings-catalogs.mjs';
import { deepClonePlain } from './fleet-work-unit-builders.mjs';

function trackSlice(bag, idx, total) {
  if (Number.isInteger(idx)) bag.indices.push(idx);
  if (Number(total) > bag.total) bag.total = Number(total);
}

function sortedUnique(arr) {
  return Array.from(new Set(arr)).sort((a, b) => a - b);
}

export function disableHomeFeedInOverrides(workerOverrides) {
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
export function buildMultiDimensionalWorkerSlice({ plan, myUnits, baseOverrides, activity }) {
  const querySet = new Set();
  const searchQuerySet = new Set();
  const ideasQuerySet = new Set();
  const boardQuerySet = new Set();
  const boardSlicesByQuery = {};
  const myBoards = [];
  const seenBoardKeys = new Set();
  let hasSearch = false;
  let hasIdeas = false;
  let hasBoardSlice = false;
  let hasFullKeyword = false;
  let hasHomeFeed = false;
  const boardSlices = { indices: [], total: 1 };
  const searchPageSlices = { indices: [], total: 1 };
  const ideasFeedSlices = { indices: [], total: 1 };
  const homeFeedSlices = { indices: [], total: 1 };
  const seedBoardPageSlices = { indices: [], total: 1 };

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
  const workerOverrides = deepClonePlain(baseOverrides);
  workerOverrides.discovery = isPlainObject(workerOverrides.discovery) ? workerOverrides.discovery : {};
  workerOverrides.discovery.surfaces = isPlainObject(workerOverrides.discovery.surfaces) ? workerOverrides.discovery.surfaces : {};
  const surf = workerOverrides.discovery.surfaces;

  if (!hasFullKeyword) {
    // Clear enabled_surfaces & alias keys so normalizeNewbornSettings / workspace target folding
    // strictly respect this shard's exact per-surface isolation (never re-enabling sibling surfaces).
    delete workerOverrides.discovery.enabled_surfaces;
    delete workerOverrides.discovery.snowball;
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
    ['seed_boards', seedBoardPageSlices]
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
    runType: plan.runType || 'discovery',
    myQueries,
    myBoards,
    myPinIds: [],
    surfaceQueries,
    assignedUnits: myUnits,
    workerSettingsOverrides: workerOverrides,
    units: myUnits,
    empty: false
  };
}
