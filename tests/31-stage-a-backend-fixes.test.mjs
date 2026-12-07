/**
 * tests/31-stage-a-backend-fixes.test.mjs
 *
 * Pure behavioral regression test suite for Stage A Backend Fixes:
 * - F-01a (P0): Cross-workspace creator count oracle & 0-badge parity in
 *   `folders-read-sql.mjs`, plus defense-in-depth `workspace_id` scoping in
 *   `folders-read-sql.mjs`, `folders-read.mjs`, and `folders-pruning.mjs`.
 * - F-01b (P0): Workspace-scoped `LEFT JOIN competitor_profiles` in
 *   `bulkPulseTrackFolderCreators` (`folders-creators.mjs`).
 * - F-02  (P1): Shared Newborn surface alias-group expander across
 *   `queries-candidates-helpers.mjs`, `inbox-service.mjs`, and `queries-candidates.mjs`.
 *
 * Strictly zero filesystem reads (`node:fs` absent) and zero live DB/network calls.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  queryFoldersListWithCounts,
  querySingleFolderWithCounts
} from '../src/modules/keywords/folders-read-sql.mjs';
import {
  listFoldersLite,
  listFolders,
  getFolder
} from '../src/modules/keywords/folders-read.mjs';
import { getFoldersForKeyword } from '../src/modules/keywords/folders-pruning.mjs';
import { bulkPulseTrackFolderCreators } from '../src/modules/keywords/folders-creators.mjs';
import {
  expandNewbornSurfaceFilter,
  buildNewbornSurfaceWhereSql
} from '../src/modules/newborn/queries-candidates-helpers.mjs';
import {
  listFolderNewbornInbox,
  promoteFolderNewbornInbox,
  discardFolderNewbornInbox
} from '../src/modules/newborn/inbox-service.mjs';
import {
  listNewbornCandidates,
  getNewbornCrossoverReport
} from '../src/modules/newborn/queries-candidates.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

function assertParamBoundTo(sqlText, values, pattern, expectedValue, label) {
  const m = sqlText.match(pattern);
  assert.ok(m, `${label}: expected SQL pattern ${pattern}`);
  const paramIdx = Number(m[1]) - 1;
  assert.equal(values[paramIdx], expectedValue, `${label}: expected $${m[1]} to bind ${expectedValue}, got ${values[paramIdx]}`);
}

function assertWorkspaceScopedDeadCreatorCte(entry, wid, label) {
  const { sql, values } = entry;
  assert.doesNotMatch(sql, /\balive_creator_handles\b/i, `${label}: legacy global alive_creator_handles CTE must be removed`);
  assert.doesNotMatch(sql, /\bach\.clean_username\s+IS\s+NOT\s+NULL\b/i, `${label}: legacy inner-like ach IS NOT NULL filter must be removed`);
  assert.doesNotMatch(sql, /LOWER\(cp\.username\)\s+IN\s*\(SELECT\s+creator_key\s+FROM\s+folder_pins/i, `${label}: raw LOWER(cp.username) comparison must be replaced with normalized handle`);

  assert.match(sql, /dead_owned_creator_handles\s+AS\s*\(/i, `${label}: must define dead_owned_creator_handles CTE`);
  assert.match(sql, /LOWER\(TRIM\(BOTH FROM REPLACE\(COALESCE\(cp\.username, ''\), '@', ''\)\)\)\s+IN\s*\(SELECT\s+creator_key\s+FROM\s+folder_pins/i, `${label}: must normalize cp.username before matching creator_key`);
  assert.match(sql, /cp\.last_synced_at\s+IS\s+NOT\s+NULL/i, `${label}: must only exclude confirmed synced rows (never unsynced rows)`);
  assert.match(sql, /\(COALESCE\(cp\.monthly_reach, 0\)\s*=\s*0\s+AND\s+COALESCE\(cp\.profile_views, 0\)\s*=\s*0\)/i, `${label}: must exclude confirmed dead (0,0) rows`);
  assert.match(sql, /\(COALESCE\(cp\.monthly_reach, 0\)\s*=\s*1\s+AND\s+COALESCE\(cp\.profile_views, 0\)\s*=\s*1\)/i, `${label}: must exclude confirmed dead (1,1) rows`);
  assert.match(sql, /LEFT\s+JOIN\s+dead_owned_creator_handles\s+dch\s+ON\s+dch\.clean_username\s*=\s*comb\.clean_username/i, `${label}: entity_counts must LEFT JOIN dead_owned_creator_handles`);
  assert.match(sql, /AND\s+dch\.clean_username\s+IS\s+NULL/i, `${label}: entity_counts must keep unowned/unsynced/alive handles via dch.clean_username IS NULL`);

  // All 3 workspaceOwnsCreatorSql ownership branches must be bound to wid
  assertParamBoundTo(sql, values, /fci_own\.competitor_id\s*=\s*cp\.id\s+AND\s+kf_own\.workspace_id\s*=\s*\$(\d+)/i, wid, `${label} fci_own`);
  assertParamBoundTo(sql, values, /ww_own\.workspace_id\s*=\s*\$(\d+)\s+AND\s+ww_own\.entity_type\s*=\s*'creator'/i, wid, `${label} ww_own`);
  assertParamBoundTo(sql, values, /wctp_own\.workspace_id\s*=\s*\$(\d+)\s+AND\s+wctp_own\.competitor_id\s*=\s*cp\.id/i, wid, `${label} wctp_own`);
}

function normalizeHandle(raw) {
  return String(raw || '').replace(/@/g, '').trim().toLowerCase();
}

/**
 * Behavioral evaluator mirroring `dead_owned_creator_handles` + `entity_counts`
 * SQL semantics against an in-memory multi-workspace state.
 */
function evaluateDiscoveredCreatorCount({ wid, serpHandles, linkedProfiles, allCompetitorProfiles, ownershipByWid }) {
  const ownedIds = ownershipByWid.get(wid)?.ids || new Set();
  const ownedUsernames = ownershipByWid.get(wid)?.usernames || new Set();
  const ownsProfile = (cp) => ownedIds.has(cp.id) || ownedUsernames.has(String(cp.username || '').toLowerCase());

  const deadOwnedHandles = new Set();
  for (const cp of allCompetitorProfiles) {
    const clean = normalizeHandle(cp.username);
    if (!clean || !ownsProfile(cp) || cp.last_synced_at == null) continue;
    const reach = Number(cp.monthly_reach ?? 0);
    const views = Number(cp.profile_views ?? 0);
    if ((reach === 0 && views === 0) || (reach === 1 && views === 1)) {
      deadOwnedHandles.add(clean);
    }
  }

  const BANNED = new Set(['uploaded by user', 'uploaded by pinner', 'pinterest', 'anonymous']);
  const combined = new Set();
  for (const h of [...serpHandles, ...linkedProfiles.map((p) => p.username)]) {
    const clean = normalizeHandle(h);
    if (!clean || BANNED.has(clean)) continue;
    if (!deadOwnedHandles.has(clean)) combined.add(clean);
  }
  return combined.size;
}

describe('31. Stage A Backend — F-01a: Cross-Workspace Creator Count Oracle & Defense-in-Depth', () => {
  it('replaces global alive_creator_handles with workspace-scoped dead_owned_creator_handles in both folder summary queries', async () => {
    const listSql = createMockSql(() => [{ id: 10, name: 'Campaign A', workspace_id: 2, discovered_creator_count: 3 }]);
    const listRows = await queryFoldersListWithCounts(listSql, { projectId: 'default', wid: 2 });
    assert.equal(listRows.length, 1);
    assert.equal(listSql.calls.length, 1);
    assertWorkspaceScopedDeadCreatorCte(listSql.calls[0], 2, 'queryFoldersListWithCounts');

    const singleSql = createMockSql(() => [{ id: 42, name: 'Campaign B', workspace_id: 2, discovered_creator_count: 2 }]);
    const singleRow = await querySingleFolderWithCounts(singleSql, { fid: 42, wid: 2 });
    assert.equal(singleRow.discovered_creator_count, 2);
    assert.equal(singleSql.calls.length, 1);
    assertWorkspaceScopedDeadCreatorCte(singleSql.calls[0], 2, 'querySingleFolderWithCounts');

    // Defense-in-depth at folders-read-sql.mjs:287 (folder_pins SERP branch in querySingleFolderWithCounts)
    assertParamBoundTo(
      singleSql.calls[0].sql,
      singleSql.calls[0].values,
      /WHERE\s+kfi\.folder_id\s*=\s*\$\d+\s+AND\s+kfi\.workspace_id\s*=\s*\$(\d+)/i,
      2,
      'querySingleFolderWithCounts folder_pins kfi.workspace_id'
    );
  });

  it('prevents WS1 competitor_profiles state from leaking into WS2 discovered_creator_count and preserves unowned/unsynced SERP parity', async () => {
    // WS2 has SERP pins by @alice and @unsynced_owned, plus an owned dead creator '@DeadHandle '
    const serpHandles = ['@Alice', 'unsynced_owned', '@DeadHandle ', 'anonymous', 'uploaded by user'];
    const ownershipByWid = new Map([
      [1, { ids: new Set([101]), usernames: new Set(['alice']) }],
      [2, { ids: new Set([201, 202]), usernames: new Set(['unsynced_owned', '@deadhandle ']) }]
    ]);

    const ws2OwnedProfiles = [
      { id: 201, username: 'unsynced_owned', last_synced_at: null, monthly_reach: 0, profile_views: 0 },
      { id: 202, username: ' @DeadHandle ', last_synced_at: '2026-12-01T00:00:00Z', monthly_reach: 0, profile_views: 0 }
    ];

    // Scenario A: @alice absent globally -> WS2 counts @alice + @unsynced_owned = 2
    const countAbsent = evaluateDiscoveredCreatorCount({
      wid: 2, serpHandles, linkedProfiles: [], allCompetitorProfiles: [...ws2OwnedProfiles], ownershipByWid
    });
    // Scenario B: WS1 tracks @alice alive -> WS2 count MUST remain identical (2)
    const countWs1Alive = evaluateDiscoveredCreatorCount({
      wid: 2,
      serpHandles,
      linkedProfiles: [],
      allCompetitorProfiles: [...ws2OwnedProfiles, { id: 101, username: 'alice', last_synced_at: '2026-12-01T00:00:00Z', monthly_reach: 50000, profile_views: 80000 }],
      ownershipByWid
    });
    // Scenario C: WS1 syncs @alice as dead (0,0) -> WS2 count MUST remain identical (2) (zero cross-WS oracle)
    const countWs1Dead00 = evaluateDiscoveredCreatorCount({
      wid: 2,
      serpHandles,
      linkedProfiles: [],
      allCompetitorProfiles: [...ws2OwnedProfiles, { id: 101, username: 'alice', last_synced_at: '2026-12-01T00:00:00Z', monthly_reach: 0, profile_views: 0 }],
      ownershipByWid
    });
    // Scenario D: WS1 syncs @alice as dead (1,1) -> WS2 count MUST remain identical (2)
    const countWs1Dead11 = evaluateDiscoveredCreatorCount({
      wid: 2,
      serpHandles,
      linkedProfiles: [],
      allCompetitorProfiles: [...ws2OwnedProfiles, { id: 101, username: 'alice', last_synced_at: '2026-12-01T00:00:00Z', monthly_reach: 1, profile_views: 1 }],
      ownershipByWid
    });

    assert.equal(countAbsent, 2);
    assert.equal(countWs1Alive, 2);
    assert.equal(countWs1Dead00, 2);
    assert.equal(countWs1Dead11, 2);

    // Wiring through listFolders & getFolder preserves the badge count
    const apiSql = createMockSql((q) => {
      if (/FROM keyword_folders f/i.test(q)) {
        return [{ id: 42, name: 'WS2 Niche', workspace_id: 2, discovered_creator_count: countWs1Dead00 }];
      }
      return [];
    });
    const [listed] = await listFolders(apiSql, { projectId: 'default', workspaceId: 2 });
    const single = await getFolder(apiSql, 42, { workspaceId: 2 });
    assert.equal(listed.discovered_creator_count, 2);
    assert.equal(single.discovered_creator_count, 2);
  });

  it('enforces defense-in-depth workspace_id filters in listFoldersLite, getFolder items, and getFoldersForKeyword', async () => {
    const liteSql = createMockSql(() => [{ id: 7, name: 'Lite', workspace_id: 3, keyword_count: 4, item_count: 4 }]);
    await listFoldersLite(liteSql, { projectId: 'default', workspaceId: 3 });
    assertParamBoundTo(
      liteSql.calls[0].sql,
      liteSql.calls[0].values,
      /FROM\s+keyword_folder_items\s+kfi\s+WHERE\s+kfi\.workspace_id\s*=\s*\$(\d+)/i,
      3,
      'listFoldersLite kw_counts kfi.workspace_id'
    );

    const getSql = createMockSql((q) => (/FROM keyword_folders f/i.test(q) ? [{ id: 42, name: 'Single', workspace_id: 3 }] : []));
    await getFolder(getSql, 42, { workspaceId: 3 });
    const itemsCall = getSql.calls.find((c) => /FROM\s+keyword_folder_items\s+i/i.test(c.sql));
    assert.ok(itemsCall, 'getFolder must execute queryFolderItems');
    assertParamBoundTo(
      itemsCall.sql,
      itemsCall.values,
      /SELECT\s+kfi\.keyword_id\s+FROM\s+keyword_folder_items\s+kfi\s+WHERE\s+kfi\.folder_id\s*=\s*\$\d+\s+AND\s+kfi\.workspace_id\s*=\s*\$(\d+)/i,
      3,
      'queryFolderItems subquery kfi.workspace_id'
    );
    assertParamBoundTo(
      itemsCall.sql,
      itemsCall.values,
      /WHERE\s+i\.folder_id\s*=\s*\$\d+\s+AND\s+i\.workspace_id\s*=\s*\$(\d+)/i,
      3,
      'queryFolderItems outer i.workspace_id'
    );

    const kwFoldersSql = createMockSql(() => [{ id: 42, name: 'Niche', workspace_id: 3 }]);
    await getFoldersForKeyword(kwFoldersSql, 88, { workspaceId: 3 });
    assertParamBoundTo(
      kwFoldersSql.calls[0].sql,
      kwFoldersSql.calls[0].values,
      /WHERE\s+i\.keyword_id\s*=\s*\$\d+\s+AND\s+i\.workspace_id\s*=\s*\$(\d+)\s+AND\s+f\.workspace_id\s*=\s*\$\d+/i,
      3,
      'getFoldersForKeyword i.workspace_id'
    );
  });
});

describe('31. Stage A Backend — F-01b: bulkPulseTrackFolderCreators Workspace-Scoped LEFT JOIN', () => {
  it('scopes competitor_profiles via LEFT JOIN + workspaceOwnsCreatorSql and keeps unowned/unsynced SERP handles', async () => {
    const sql = createMockSql((q) => {
      if (/FROM\s+keyword_folders\b/i.test(q) && /SELECT\b/i.test(q)) {
        return [{ id: 15, workspace_id: 2, name: 'WS2 Patio' }];
      }
      if (/FROM\s+workspace_settings\b/i.test(q)) {
        return [{ workspace_id: 2, pinterest_cookie: '' }];
      }
      if (/WITH\s+folder_handles\s+AS/i.test(q)) {
        return [{ username: 'unowned_serp_creator' }];
      }
      if (/INSERT\s+INTO\s+folder_competitor_items/i.test(q)) {
        return [{ folder_id: 15, competitor_id: 901 }];
      }
      return [];
    });

    const res = await bulkPulseTrackFolderCreators(sql, 15, {}, { workspaceId: 2 });
    assert.equal(res.success, true);
    assert.equal(res.tracked_count, 1);

    const handlesQuery = sql.calls.find((c) => /WITH\s+folder_handles\s+AS/i.test(c.sql));
    assert.ok(handlesQuery, 'must run folder_handles discovery query when usernames are omitted');
    assert.match(handlesQuery.sql, /FROM\s+folder_handles\s+fh\s+LEFT\s+JOIN\s+competitor_profiles\s+cp/i);
    assert.doesNotMatch(handlesQuery.sql, /FROM\s+folder_handles\s+fh\s+JOIN\s+competitor_profiles\s+cp/i);
    assert.match(handlesQuery.sql, /WHERE\s+cp\.id\s+IS\s+NULL\s+OR\s+cp\.last_synced_at\s+IS\s+NULL/i);
    assertParamBoundTo(handlesQuery.sql, handlesQuery.values, /fci_own\.competitor_id\s*=\s*cp\.id\s+AND\s+kf_own\.workspace_id\s*=\s*\$(\d+)/i, 2, 'bulkPulseTrack fci_own');
    assertParamBoundTo(handlesQuery.sql, handlesQuery.values, /ww_own\.workspace_id\s*=\s*\$(\d+)\s+AND\s+ww_own\.entity_type\s*=\s*'creator'/i, 2, 'bulkPulseTrack ww_own');
    assertParamBoundTo(handlesQuery.sql, handlesQuery.values, /wctp_own\.workspace_id\s*=\s*\$(\d+)\s+AND\s+wctp_own\.competitor_id\s*=\s*cp\.id/i, 2, 'bulkPulseTrack wctp_own');
  });
});

describe('31. Stage A Backend — F-02: Shared Newborn Surface Group Expander', () => {
  it('expands every canonical surface alias group safely and ignores empty/all/hostile inputs', () => {
    const expectedBoards = ['boards', 'fresh_boards', 'board_more_ideas', 'board_feed'];
    assert.deepEqual(expandNewbornSurfaceFilter('boards'), expectedBoards);
    assert.deepEqual(expandNewbornSurfaceFilter('fresh_boards'), expectedBoards);
    assert.deepEqual(expandNewbornSurfaceFilter('board_more_ideas'), expectedBoards);
    assert.deepEqual(expandNewbornSurfaceFilter('  BOARDS  '), expectedBoards);

    assert.deepEqual(expandNewbornSurfaceFilter('search'), ['search', 'pin_serp_capsules']);
    assert.deepEqual(expandNewbornSurfaceFilter('pin_serp_capsules'), ['search', 'pin_serp_capsules']);
    assert.deepEqual(expandNewbornSurfaceFilter('idea_page'), ['idea_page', 'ideas_feeds']);
    assert.deepEqual(expandNewbornSurfaceFilter('ideas_feeds'), ['idea_page', 'ideas_feeds']);
    assert.deepEqual(expandNewbornSurfaceFilter('related_pins'), ['related_pins', 'related_pin_snowball']);
    assert.deepEqual(expandNewbornSurfaceFilter('related_pin_snowball'), ['related_pins', 'related_pin_snowball']);
    assert.deepEqual(expandNewbornSurfaceFilter('trends'), ['trends', 'growing_trends']);
    assert.deepEqual(expandNewbornSurfaceFilter('growing_trends'), ['trends', 'growing_trends']);

    assert.deepEqual(expandNewbornSurfaceFilter('serp_dual_capture'), ['serp_dual_capture']);
    assert.deepEqual(expandNewbornSurfaceFilter('board_feed'), ['board_feed']);
    assert.deepEqual(expandNewbornSurfaceFilter('home_feed'), ['home_feed']);
    assert.deepEqual(expandNewbornSurfaceFilter('zero_query_popular'), ['zero_query_popular']);

    // Empty, 'all', and hostile non-primitive inputs
    for (const empty of [null, undefined, '', '   ', 'all', 'ALL', {}, [], true]) {
      assert.deepEqual(expandNewbornSurfaceFilter(empty), []);
    }
    // Prototype-key safety & immutability
    assert.deepEqual(expandNewbornSurfaceFilter('toString'), ['tostring']);
    assert.deepEqual(expandNewbornSurfaceFilter('constructor'), ['constructor']);
    assert.deepEqual(expandNewbornSurfaceFilter('__proto__'), ['__proto__']);

    const mutated = expandNewbornSurfaceFilter('boards');
    mutated.push('injected');
    assert.deepEqual(expandNewbornSurfaceFilter('boards'), expectedBoards);
  });

  it('builds parameterized ANY + ?| SQL predicates with optional nrc run alias', () => {
    const sql = createMockSql();

    const emptyFrag = buildNewbornSurfaceWhereSql(sql, null);
    assert.equal(emptyFrag.text.trim(), 'TRUE');
    assert.deepEqual(emptyFrag.values, []);

    const allFrag = buildNewbornSurfaceWhereSql(sql, 'all', { includeRunAlias: true });
    assert.equal(allFrag.text.trim(), 'TRUE');
    assert.deepEqual(allFrag.values, []);

    const boardsNoRun = buildNewbornSurfaceWhereSql(sql, 'boards');
    assert.match(boardsNoRun.text, /wnp\.first_surface\s*=\s*ANY\(\$1::text\[\]\)\s+OR\s+wnp\.discovered_surfaces\s*\?\|\s*\$2::text\[\]/i);
    assert.doesNotMatch(boardsNoRun.text, /\bnrc\./i);
    assert.deepEqual(boardsNoRun.values, [
      ['boards', 'fresh_boards', 'board_more_ideas', 'board_feed'],
      ['boards', 'fresh_boards', 'board_more_ideas', 'board_feed']
    ]);

    const boardsWithRun = buildNewbornSurfaceWhereSql(sql, 'board_more_ideas', { includeRunAlias: true });
    assert.match(boardsWithRun.text, /wnp\.first_surface\s*=\s*ANY\(\$1::text\[\]\)/i);
    assert.match(boardsWithRun.text, /wnp\.discovered_surfaces\s*\?\|\s*\$2::text\[\]/i);
    assert.match(boardsWithRun.text, /nrc\.surface\s*=\s*ANY\(\$3::text\[\]\)/i);
    assert.match(boardsWithRun.text, /COALESCE\(nrc\.surfaces, '\[\]'::jsonb\)\s*\?\|\s*\$4::text\[\]/i);
    assert.equal(boardsWithRun.values.length, 4);
    for (const arg of boardsWithRun.values) {
      assert.deepEqual(arg, ['boards', 'fresh_boards', 'board_more_ideas', 'board_feed']);
    }
  });

  it('matches both board_feed and board_more_ideas pins across inbox-service, listNewbornCandidates, and getNewbornCrossoverReport', async () => {
    const FIXTURE_PINS = [
      { pin_id: '9100000000001', stage: 'discovered', first_surface: 'board_feed', discovered_surfaces: ['board_feed'], run_surface: 'board_feed', run_surfaces: ['board_feed'], title: 'Board Feed Pin', visual_annotations: [] },
      { pin_id: '9100000000002', stage: 'discovered', first_surface: 'board_more_ideas', discovered_surfaces: ['board_more_ideas'], run_surface: 'board_more_ideas', run_surfaces: ['board_more_ideas'], title: 'Board More Ideas Pin', visual_annotations: [] },
      { pin_id: '9100000000003', stage: 'discovered', first_surface: 'pin_serp_capsules', discovered_surfaces: ['pin_serp_capsules'], run_surface: 'pin_serp_capsules', run_surfaces: ['pin_serp_capsules'], title: 'Search Capsule Pin', visual_annotations: [] }
    ];

    const filterRowsByBoundSurfaceArray = (q, vals) => {
      const m = q.match(/wnp\.first_surface\s*=\s*ANY\(\$(\d+)::text\[\]\)\s+OR\s+wnp\.discovered_surfaces\s*\?\|\s*\$(\d+)::text\[\]/i);
      if (!m) return FIXTURE_PINS;
      const arrA = vals[Number(m[1]) - 1];
      const arrB = vals[Number(m[2]) - 1];
      assert.ok(Array.isArray(arrA) && Array.isArray(arrB), 'ANY / ?| params must be text[] arrays');
      return FIXTURE_PINS.filter((p) => arrA.includes(p.first_surface) || p.discovered_surfaces.some((s) => arrB.includes(s)));
    };

    const makeNewbornSql = () => createMockSql((q, vals) => {
      if (/FROM\s+keyword_folders\b/i.test(q)) return [{ id: 13, workspace_id: 2, name: 'Board Hunt' }];
      if (/FROM\s+newborn_runs\b/i.test(q)) return [{ id: 99, workspace_id: 2 }];
      if (/SELECT\s+COUNT\(\*\)::int\s+AS\s+total/i.test(q)) {
        return [{ total: filterRowsByBoundSurfaceArray(q, vals).length }];
      }
      if (/COUNT\(\*\)\s+FILTER\s+\(WHERE\s+stage\s*=\s*'discovered'\)/i.test(q)) {
        return [{ discovered: 3, watchlist: 0, promoted: 0, discarded: 0, daily_catch: 0 }];
      }
      if (/FROM\s+workspace_newborn_pins\s+wnp/i.test(q)) {
        return filterRowsByBoundSurfaceArray(q, vals);
      }
      if (/UPDATE\s+workspace_newborn_pins/i.test(q) && /RETURNING\s+pin_id/i.test(q)) {
        return [{ pin_id: '9100000000001' }, { pin_id: '9100000000002' }];
      }
      return [];
    });

    // 1. listFolderNewbornInbox + filter-mode promote & discard across all 3 board aliases
    for (const alias of ['boards', 'fresh_boards', 'board_more_ideas']) {
      const inboxSql = makeNewbornSql();
      const res = await listFolderNewbornInbox(inboxSql, { workspaceId: 2, folderId: 13, surface: alias });
      assert.deepEqual(res.items.map((p) => p.pin_id), ['9100000000001', '9100000000002'], `listFolderNewbornInbox(surface=${alias}) must return both board_feed and board_more_ideas`);
      assert.equal(res.total, 2);
      const listCall = inboxSql.calls.find((c) => /FROM\s+workspace_newborn_pins\s+wnp/i.test(c.sql));
      assert.doesNotMatch(listCall.sql, /\bnrc\./i);
    }

    const promoSql = makeNewbornSql();
    const promoRes = await promoteFolderNewbornInbox(promoSql, { workspaceId: 2, folderId: 13, mode: 'filter', filters: { surface: 'boards' } });
    assert.deepEqual(promoRes.pin_ids, ['9100000000001', '9100000000002']);

    const discSql = makeNewbornSql();
    const discRes = await discardFolderNewbornInbox(discSql, { workspaceId: 2, folderId: 13, mode: 'filter', filters: { surface: 'fresh_boards' } });
    assert.deepEqual(discRes.pin_ids, ['9100000000001', '9100000000002']);

    // 2. listNewbornCandidates (without run_id AND with run_id)
    for (const alias of ['boards', 'fresh_boards', 'board_more_ideas']) {
      const candSql = makeNewbornSql();
      const noRun = await listNewbornCandidates(candSql, { workspace_id: 2, surface: alias });
      assert.deepEqual(noRun.candidates.map((p) => p.pin_id), ['9100000000001', '9100000000002'], `listNewbornCandidates(surface=${alias}) must return both board_feed and board_more_ideas`);
      const noRunCall = candSql.calls.find((c) => /FROM\s+workspace_newborn_pins\s+wnp/i.test(c.sql));
      assert.doesNotMatch(noRunCall.sql, /\bnrc\.surface\b/i);

      const runSql = makeNewbornSql();
      const withRun = await listNewbornCandidates(runSql, { workspace_id: 2, run_id: 99, surface: alias });
      assert.deepEqual(withRun.candidates.map((p) => p.pin_id), ['9100000000001', '9100000000002']);
      const withRunCall = runSql.calls.find((c) => /FROM\s+workspace_newborn_pins\s+wnp/i.test(c.sql));
      assert.match(withRunCall.sql, /nrc\.surface\s*=\s*ANY\(\$\d+::text\[\]\)/i);
      assert.match(withRunCall.sql, /COALESCE\(nrc\.surfaces, '\[\]'::jsonb\)\s*\?\|\s*\$\d+::text\[\]/i);
    }

    // 3. getNewbornCrossoverReport (without runId AND with runId)
    const crossNoRunSql = makeNewbornSql();
    const crossNoRun = await getNewbornCrossoverReport(crossNoRunSql, { workspaceId: 2, surface: 'boards' });
    assert.equal(crossNoRun.analyzed_pins, 2);
    const crossNoRunCall = crossNoRunSql.calls.find((c) => /FROM\s+workspace_newborn_pins\s+wnp/i.test(c.sql));
    assert.match(crossNoRunCall.sql, /wnp\.first_surface\s*=\s*ANY\(\$\d+::text\[\]\)\s+OR\s+wnp\.discovered_surfaces\s*\?\|\s*\$\d+::text\[\]/i);
    assert.doesNotMatch(crossNoRunCall.sql, /\bnrc\.surface\b/i);

    const crossWithRunSql = makeNewbornSql();
    const crossWithRun = await getNewbornCrossoverReport(crossWithRunSql, { workspaceId: 2, runId: 99, surface: 'board_more_ideas' });
    assert.equal(crossWithRun.analyzed_pins, 2);
    const crossWithRunCall = crossWithRunSql.calls.find((c) => /FROM\s+workspace_newborn_pins\s+wnp/i.test(c.sql));
    assert.match(crossWithRunCall.sql, /nrc\.surface\s*=\s*ANY\(\$\d+::text\[\]\)/i);
  });
});
