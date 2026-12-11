/**
 * src/modules/newborn/fleet-worker-slice.mjs
 *
 * Pure multi-dimensional & seed-assets worker slice builder (`< 155 LOC`).
 * Used by `src/modules/newborn/fleet-work-units.mjs`.
 */

import { CANONICAL_SURFACE_IDS, normalizeSurfaceKey } from './settings-catalogs.mjs';

function isPlainObj(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Normalizes `discovery.enabled_surfaces` tokens (case, whitespace, hyphens, and official aliases)
 * while retaining the cleaned raw token so umbrella aliases like `'boards'` match both board surfaces.
 */
export function buildNormalizedEnabledSurfaceSet(rawList) {
  if (!Array.isArray(rawList)) return null;
  const out = new Set();
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (clean) out.add(clean);
    const canon = normalizeSurfaceKey(clean);
    if (canon) out.add(canon);
  }
  return out;
}

/**
 * Deterministically merges all matching surface overrides (aliases first, canonical key last)
 * into a single plain object, normalizing boolean shorthands (`{ search: false }`).
 */
export function mergeSurfaceOverrideProps(surfObj, canonicalKey, extraAlias = null) {
  if (!isPlainObj(surfObj)) return null;
  const toObj = (v) => (typeof v === 'boolean' ? { enabled: v } : (isPlainObj(v) ? v : null));
  let merged = null;
  const applyVal = (v) => {
    const obj = toObj(v);
    if (obj) merged = merged ? { ...merged, ...obj } : { ...obj };
  };
  for (const [k, v] of Object.entries(surfObj)) {
    if (k === canonicalKey) continue;
    const clean = k.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (normalizeSurfaceKey(k) === canonicalKey || (extraAlias && clean === extraAlias)) {
      applyVal(v);
    }
  }
  if (surfObj[canonicalKey] !== undefined) applyVal(surfObj[canonicalKey]);
  return merged;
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
  const seenBoardKeys = new Set();
  const myPinIds = [];
  const seenPinIds = new Set();
  let hasSearch = false;
  let hasIdeas = false;
  let hasBoardSlice = false;
  let hasFullKeyword = false;
  let hasHomeFeed = false;
  let hasSnowballSlice = false;
  const boardSliceIndices = [];
  let boardSliceTotal = 1;
  const searchPageSlices = { indices: [], total: 1 };
  const ideasFeedSlices = { indices: [], total: 1 };
  const homeFeedSlices = { indices: [], total: 1 };
  const seedBoardPageSlices = { indices: [], total: 1 };
  const snowballSlices = { indices: [], total: 1 };

  for (const u of myUnits) {
    if (u.type === 'pin_serp_capsules') {
      hasSearch = true;
      if (u.keyword) {
        querySet.add(u.keyword);
        searchQuerySet.add(u.keyword);
      }
      if (Number.isInteger(u.page_slice_index)) searchPageSlices.indices.push(u.page_slice_index);
      if (Number(u.page_slice_total) > searchPageSlices.total) searchPageSlices.total = Number(u.page_slice_total);
    } else if (u.type === 'ideas_feeds') {
      hasIdeas = true;
      if (u.keyword) {
        querySet.add(u.keyword);
        ideasQuerySet.add(u.keyword);
      }
      if (Number.isInteger(u.feed_slice_index)) ideasFeedSlices.indices.push(u.feed_slice_index);
      if (Number(u.feed_slice_total) > ideasFeedSlices.total) ideasFeedSlices.total = Number(u.feed_slice_total);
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
      const bKey = String(u.board.board_id || u.board.clean_path || u.board.url || '').trim().toLowerCase();
      if (!bKey || !seenBoardKeys.has(bKey)) {
        if (bKey) seenBoardKeys.add(bKey);
        myBoards.push(u.board);
      }
      if (Number.isInteger(u.board_page_slice_index)) seedBoardPageSlices.indices.push(u.board_page_slice_index);
      if (Number(u.board_page_slice_total) > seedBoardPageSlices.total) seedBoardPageSlices.total = Number(u.board_page_slice_total);
    } else if (u.type === 'home_feed') {
      hasHomeFeed = true;
      if (Number.isInteger(u.home_slice_index)) homeFeedSlices.indices.push(u.home_slice_index);
      if (Number(u.home_slice_total) > homeFeedSlices.total) homeFeedSlices.total = Number(u.home_slice_total);
    } else if (u.type === 'snowball_pin' && u.pin_id) {
      hasSnowballSlice = true;
      if (!seenPinIds.has(u.pin_id)) {
        seenPinIds.add(u.pin_id);
        myPinIds.push(u.pin_id);
      }
      if (Number.isInteger(u.snowball_slice_index)) snowballSlices.indices.push(u.snowball_slice_index);
      if (Number(u.snowball_slice_total) > snowballSlices.total) snowballSlices.total = Number(u.snowball_slice_total);
    } else if (u.type === 'snowball_slice') {
      hasSnowballSlice = true;
      if (u.keyword) querySet.add(u.keyword);
      if (Number.isInteger(u.snowball_slice_index)) snowballSlices.indices.push(u.snowball_slice_index);
      if (Number(u.snowball_slice_total) > snowballSlices.total) snowballSlices.total = Number(u.snowball_slice_total);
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
    // Clear enabled_surfaces & alias keys so normalizeNewbornSettings / workspace target folding
    // strictly respect this shard's exact per-surface isolation (never re-enabling sibling surfaces).
    delete workerOverrides.discovery.enabled_surfaces;
    const mergeAlias = (canonKey, aliasKey) => {
      const a = isPlainObj(surf[aliasKey]) ? surf[aliasKey] : {};
      const c = isPlainObj(surf[canonKey]) ? surf[canonKey] : {};
      return { ...a, ...c };
    };
    const hasAnyBoardWork = hasBoardSlice || myBoards.length > 0;
    surf.pin_serp_capsules = { ...mergeAlias('pin_serp_capsules', 'search'), enabled: hasSearch };
    surf.ideas_feeds = { ...mergeAlias('ideas_feeds', 'idea_page'), enabled: hasIdeas };
    surf.fresh_boards = { ...mergeAlias('fresh_boards', 'boards'), enabled: hasBoardSlice };
    surf.board_more_ideas = {
      ...mergeAlias('board_more_ideas', 'boards'),
      enabled: hasAnyBoardWork ? activity.boardMoreIdeasEnabled : false
    };
    surf.board_feed = {
      ...(isPlainObj(surf.board_feed) ? surf.board_feed : {}),
      enabled: hasAnyBoardWork ? activity.boardFeedEnabled : false
    };
    surf.home_feed = { ...(isPlainObj(surf.home_feed) ? surf.home_feed : {}), enabled: hasHomeFeed };
    for (const k of Object.keys(surf)) {
      if (!CANONICAL_SURFACE_IDS.has(k)) delete surf[k];
    }
    if (myPinIds.length > 0 || hasSnowballSlice) {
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
  } else if (!hasHomeFeed && activity.homeFeedEnabled) {
    if (Array.isArray(workerOverrides.discovery.enabled_surfaces)) {
      workerOverrides.discovery.enabled_surfaces = workerOverrides.discovery.enabled_surfaces.filter(
        (s) => normalizeSurfaceKey(s) !== 'home_feed'
      );
    }
    surf.home_feed = { ...(isPlainObj(surf.home_feed) ? surf.home_feed : {}), enabled: false };
    for (const k of Object.keys(surf)) {
      if (k !== 'home_feed' && normalizeSurfaceKey(k) === 'home_feed') delete surf[k];
    }
  }

  const surfaceSlices = {};
  const recordSlice = (key, bag) => {
    if (bag.total > 1) {
      const sorted = Array.from(new Set(bag.indices)).sort((a, b) => a - b);
      surfaceSlices[key] = { index: sorted[0] ?? 0, indices: sorted, total: bag.total };
    }
  };
  recordSlice('pin_serp_capsules', searchPageSlices);
  recordSlice('ideas_feeds', ideasFeedSlices);
  recordSlice('home_feed', homeFeedSlices);
  recordSlice('seed_boards', seedBoardPageSlices);
  recordSlice('snowball', snowballSlices);
  if (Object.keys(surfaceSlices).length > 0) {
    workerOverrides.discovery.surface_slices = surfaceSlices;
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
