/**
 * src/modules/newborn/fleet-worker-slice.mjs
 *
 * Pure multi-dimensional & seed-assets worker slice builder (`< 155 LOC`).
 * Used by `src/modules/newborn/fleet-work-units.mjs`.
 */

function isPlainObj(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Builds the exact per-worker surface & board-slice workload assignment for
 * `multi_dimensional` and `seed_assets` Fleet shard plans.
 */
export function buildMultiDimensionalWorkerSlice({ plan, myUnits, baseOverrides, activity, deepClonePlain }) {
  const querySet = new Set();
  const searchQuerySet = new Set();
  const ideasQuerySet = new Set();
  const boardQuerySet = new Set();
  const boardSlicesByQuery = {};
  const myBoards = [];
  const myPinIds = [];
  let hasSearch = false;
  let hasIdeas = false;
  let hasBoardSlice = false;
  let hasFullKeyword = false;
  let hasHomeFeed = false;
  const boardSliceIndices = [];
  let boardSliceTotal = 1;

  for (const u of myUnits) {
    if (u.type === 'pin_serp_capsules') {
      hasSearch = true;
      if (u.keyword) {
        querySet.add(u.keyword);
        searchQuerySet.add(u.keyword);
      }
    } else if (u.type === 'ideas_feeds') {
      hasIdeas = true;
      if (u.keyword) {
        querySet.add(u.keyword);
        ideasQuerySet.add(u.keyword);
      }
    } else if (u.type === 'query_boards_slice') {
      hasBoardSlice = true;
      if (u.keyword) {
        querySet.add(u.keyword);
        boardQuerySet.add(u.keyword);
        if (!boardSlicesByQuery[u.keyword]) {
          boardSlicesByQuery[u.keyword] = { indices: [], total: 1 };
        }
        if (Number.isInteger(u.board_slice_index)) {
          boardSlicesByQuery[u.keyword].indices.push(u.board_slice_index);
        }
        if (Number(u.board_slice_total) > boardSlicesByQuery[u.keyword].total) {
          boardSlicesByQuery[u.keyword].total = Number(u.board_slice_total);
        }
      }
      if (Number.isInteger(u.board_slice_index)) boardSliceIndices.push(u.board_slice_index);
      if (Number(u.board_slice_total) > boardSliceTotal) boardSliceTotal = Number(u.board_slice_total);
    } else if (u.type === 'keyword_full') {
      hasFullKeyword = true;
      if (u.keyword) {
        querySet.add(u.keyword);
        if (activity.searchEnabled) searchQuerySet.add(u.keyword);
        if (activity.ideasEnabled) ideasQuerySet.add(u.keyword);
        if (activity.boardsEnabled) boardQuerySet.add(u.keyword);
      }
    } else if (u.type === 'seed_board' && u.board) {
      myBoards.push(u.board);
    } else if (u.type === 'home_feed') {
      hasHomeFeed = true;
    } else if (u.type === 'snowball_pin' && u.pin_id) {
      myPinIds.push(u.pin_id);
    }
  }

  for (const kw of Object.keys(boardSlicesByQuery)) {
    boardSlicesByQuery[kw].indices = Array.from(new Set(boardSlicesByQuery[kw].indices)).sort((a, b) => a - b);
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
  workerOverrides.discovery = isPlainObj(workerOverrides.discovery) ? workerOverrides.discovery : {};
  workerOverrides.discovery.surfaces = isPlainObj(workerOverrides.discovery.surfaces) ? workerOverrides.discovery.surfaces : {};
  const surf = workerOverrides.discovery.surfaces;

  if (!hasFullKeyword) {
    const hasAnyBoardWork = hasBoardSlice || myBoards.length > 0;
    surf.pin_serp_capsules = { ...(isPlainObj(surf.pin_serp_capsules) ? surf.pin_serp_capsules : {}), enabled: hasSearch };
    surf.ideas_feeds = { ...(isPlainObj(surf.ideas_feeds) ? surf.ideas_feeds : {}), enabled: hasIdeas };
    surf.fresh_boards = { ...(isPlainObj(surf.fresh_boards) ? surf.fresh_boards : {}), enabled: hasBoardSlice };
    surf.board_more_ideas = {
      ...(isPlainObj(surf.board_more_ideas) ? surf.board_more_ideas : {}),
      enabled: hasAnyBoardWork ? activity.boardMoreIdeasEnabled : false
    };
    surf.board_feed = {
      ...(isPlainObj(surf.board_feed) ? surf.board_feed : {}),
      enabled: hasAnyBoardWork ? activity.boardFeedEnabled : false
    };
    surf.home_feed = { ...(isPlainObj(surf.home_feed) ? surf.home_feed : {}), enabled: hasHomeFeed };
    if (myPinIds.length > 0) {
      surf.related_pin_snowball = { ...(isPlainObj(surf.related_pin_snowball) ? surf.related_pin_snowball : {}), enabled: true };
      workerOverrides.discovery.snowball = {
        ...(isPlainObj(workerOverrides.discovery.snowball) ? workerOverrides.discovery.snowball : {}),
        enabled: true
      };
    } else if (!hasSearch && !hasIdeas && !hasAnyBoardWork) {
      surf.related_pin_snowball = { ...(isPlainObj(surf.related_pin_snowball) ? surf.related_pin_snowball : {}), enabled: false };
      workerOverrides.discovery.snowball = {
        ...(isPlainObj(workerOverrides.discovery.snowball) ? workerOverrides.discovery.snowball : {}),
        enabled: false,
        max_hops: 0
      };
    }
    workerOverrides.discovery.surface_queries = surfaceQueries;
    if (activity.searchEnabled && hasIdeas && Array.isArray(plan?.keywords) && plan.keywords.length > 0) {
      workerOverrides.discovery.covered_search_queries = [...plan.keywords];
    }
  }

  if (hasBoardSlice && boardSliceTotal > 1) {
    const sortedSlices = Array.from(new Set(boardSliceIndices)).sort((a, b) => a - b);
    workerOverrides.discovery.board_slice_total = boardSliceTotal;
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
