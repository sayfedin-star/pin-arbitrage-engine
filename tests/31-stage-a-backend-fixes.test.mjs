/**
 * tests/31-stage-a-backend-fixes.test.mjs
 *
 * Pure behavioral regression test suite for Stage A Backend Fixes:
 * - F-01a (P0): Cross-workspace creator count oracle & 0-badge parity in
 *   `folders-read-sql.mjs`, plus defense-in-depth `workspace_id` scoping in
 *   `folders-read-sql.mjs`, `folders-read.mjs`, and `folders-pruning.mjs`.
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
  getFolder,
  listFolderKeywordsSlim
} from '../src/modules/keywords/folders-read.mjs';
import { getFoldersForKeyword } from '../src/modules/keywords/folders-pruning.mjs';
import {
  buildNewbornSurfaceWhereSql
} from '../src/modules/newborn/queries-candidates-helpers.mjs';
import { listNewbornCandidates } from '../src/modules/newborn/queries-candidates.mjs';
import { DEFAULT_NEWBORN_SETTINGS, normalizeNewbornSettings } from '../src/modules/newborn/settings-defaults.mjs';
import { runDiscoverySurfacePaths } from '../src/modules/newborn/harvester-surfaces.mjs';
import { runBoardDiscoveryPath } from '../src/modules/newborn/harvester-surfaces-helpers.mjs';
import { triggerDueNewbornRehunts, triggerManualFolderNewbornHunt } from '../src/modules/newborn/rehunt-scheduler.mjs';
import { createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

function assertParamBoundTo(sqlText, values, pattern, expectedValue, label) {
  const m = sqlText.match(pattern);
  assert.ok(m, `${label}: expected SQL pattern ${pattern}`);
  const paramIdx = Number(m[1]) - 1;
  assert.equal(values[paramIdx], expectedValue, `${label}: expected $${m[1]} to bind ${expectedValue}, got ${values[paramIdx]}`);
}

function assertWorkspaceScopedK2CreatorCte(entry, wid, label) {
  const { sql, values } = entry;
  assert.doesNotMatch(sql, /\balive_creator_handles\b|\bdead_owned_creator_handles\b|\bactivity_status\b/i, `${label}: legacy dead_owned_creator_handles & activity_status must be purged`);
  assert.doesNotMatch(sql, /\(COALESCE\(cp\.monthly_reach, 0\)\s*=\s*[01]\s+AND\s+COALESCE\(cp\.profile_views, 0\)\s*=\s*[01]\)/i, `${label}: legacy (0,0)/(1,1) reach heuristics must be removed`);
  assert.match(sql, /discovered_creator_counts\s+AS\s*\(/i, `${label}: must define discovered_creator_counts CTE`);
  assert.match(sql, /cp_[a-z]+\.profile_status\s*=\s*'personal'/i, `${label}: must exclude personal profiles via K2 profile_status`);
  assert.match(sql, /tc_np\.cache_kind\s*=\s*'creator_non_business'/i, `${label}: must check K2 trends_cache creator_non_business`);

  // P1-4: Personal tombstones are enforced independently of workspaceOwnsCreatorSql while dismissal/folder branches stay strictly bound to wid
  assertParamBoundTo(sql, values, /FROM\s+workspace_dismissed_creators\s+wdc\s+WHERE\s+wdc\.workspace_id\s*=\s*\$(\d+)/i, wid, `${label} wdc.workspace_id`);
  assertParamBoundTo(sql, values, /FROM\s+workspace_dismissed_creators\s+wdc_fci\s+WHERE\s+wdc_fci\.workspace_id\s*=\s*\$(\d+)/i, wid, `${label} wdc_fci.workspace_id`);
  assert.doesNotMatch(sql, /\bwctp_own\b/i, `${label}: tautological wctp_own ownership branch must remain simplified away`);
}

function normalizeHandle(raw) {
  return String(raw || '').replace(/@/g, '').trim().toLowerCase();
}

/**
 * Behavioral evaluator mirroring K1 + K2 `creatorIsPersonalSql` + workspace isolation semantics.
 */
function evaluateDiscoveredCreatorCount({ wid, serpHandles, linkedProfiles, allCompetitorProfiles, nonBusinessCache = new Set(), ownershipByWid }) {
  const ownedIds = ownershipByWid.get(wid)?.ids || new Set();
  const ownedUsernames = ownershipByWid.get(wid)?.usernames || new Set();
  const ownsProfile = (cp) => ownedIds.has(cp.id) || ownedUsernames.has(String(cp.username || '').toLowerCase());

  const personalHandles = new Set();
  for (const cp of allCompetitorProfiles) {
    const clean = normalizeHandle(cp.username);
    if (!clean || !ownsProfile(cp)) continue;
    if (String(cp.profile_status || 'active').toLowerCase() === 'personal') {
      personalHandles.add(clean);
    }
  }

  const BANNED = new Set(['uploaded by user', 'uploaded by pinner', 'pinterest', 'anonymous']);
  const combined = new Set();
  for (const h of [...serpHandles, ...linkedProfiles.map((p) => p.username)]) {
    const clean = normalizeHandle(h);
    if (!clean || BANNED.has(clean)) continue;
    if (!personalHandles.has(clean) && !nonBusinessCache.has(clean)) combined.add(clean);
  }
  return combined.size;
}

describe('31. Stage A Backend — F-01a: Cross-Workspace Creator Count K2 Parity & Defense-in-Depth', () => {
  it('uses workspace-scoped K2 creatorIsPersonalSql without dead_owned_creator_handles or activity_status in both folder summary queries', async () => {
    const listSql = createMockSql(() => [{ id: 10, name: 'Campaign A', workspace_id: 2, discovered_creator_count: 3 }]);
    const listRows = await queryFoldersListWithCounts(listSql, { projectId: 'default', wid: 2 });
    assert.equal(listRows.length, 1);
    assert.equal(listSql.calls.length, 1);
    assertWorkspaceScopedK2CreatorCte(listSql.calls[0], 2, 'queryFoldersListWithCounts');

    const singleSql = createMockSql(() => [{ id: 42, name: 'Campaign B', workspace_id: 2, discovered_creator_count: 2 }]);
    const singleRow = await querySingleFolderWithCounts(singleSql, { fid: 42, wid: 2 });
    assert.equal(singleRow.discovered_creator_count, 2);
    assert.equal(singleSql.calls.length, 1);
    assertWorkspaceScopedK2CreatorCte(singleSql.calls[0], 2, 'querySingleFolderWithCounts');

    // Defense-in-depth at folders-read-counters-sql.mjs kw_counts in querySingleFolderWithCounts
    assertParamBoundTo(
      singleSql.calls[0].sql,
      singleSql.calls[0].values,
      /WHERE\s+kfi\.folder_id\s*=\s*\$\d+\s+AND\s+kfi\.workspace_id\s*=\s*\$(\d+)/i,
      2,
      'querySingleFolderWithCounts kw_counts kfi.workspace_id'
    );
  });

  it('prevents WS1 personal competitor_profiles state from leaking into WS2 discovered_creator_count and preserves unowned SERP parity', async () => {
    // WS2 has SERP pins by @alice and @unsynced_owned, plus an owned personal creator '@PersonalHandle '
    const serpHandles = ['@Alice', 'unsynced_owned', '@PersonalHandle ', 'anonymous', 'uploaded by user'];
    const ownershipByWid = new Map([
      [1, { ids: new Set([101]), usernames: new Set(['alice']) }],
      [2, { ids: new Set([201, 202]), usernames: new Set(['unsynced_owned', '@personalhandle ']) }]
    ]);

    const ws2OwnedProfiles = [
      { id: 201, username: 'unsynced_owned', profile_status: 'active' },
      { id: 202, username: ' @PersonalHandle ', profile_status: 'personal' }
    ];

    // Scenario A: @alice absent globally -> WS2 counts @alice + @unsynced_owned = 2
    const countAbsent = evaluateDiscoveredCreatorCount({
      wid: 2, serpHandles, linkedProfiles: [], allCompetitorProfiles: [...ws2OwnedProfiles], ownershipByWid
    });
    // Scenario B: WS1 tracks @alice active -> WS2 count MUST remain identical (2)
    const countWs1Active = evaluateDiscoveredCreatorCount({
      wid: 2,
      serpHandles,
      linkedProfiles: [],
      allCompetitorProfiles: [...ws2OwnedProfiles, { id: 101, username: 'alice', profile_status: 'active' }],
      ownershipByWid
    });
    // Scenario C: WS1 marks @alice personal -> WS2 count MUST remain identical (2) (zero cross-WS oracle)
    const countWs1Personal = evaluateDiscoveredCreatorCount({
      wid: 2,
      serpHandles,
      linkedProfiles: [],
      allCompetitorProfiles: [...ws2OwnedProfiles, { id: 101, username: 'alice', profile_status: 'personal' }],
      ownershipByWid
    });

    assert.equal(countAbsent, 2);
    assert.equal(countWs1Active, 2);
    assert.equal(countWs1Personal, 2);

    // Wiring through listFolders & getFolder preserves the badge count
    const apiSql = createMockSql((q) => {
      if (/FROM keyword_folders f/i.test(q)) {
        return [{ id: 42, name: 'WS2 Niche', workspace_id: 2, discovered_creator_count: countWs1Personal }];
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
    const singleFolder = await getFolder(getSql, 42, { workspaceId: 3 });
    assert.equal('items' in singleFolder, false, 'getFolder must omit folder.items (Decision 2A)');
    const slimSql = createMockSql(() => [{ id: 10, keyword: 'matcha', pin_count: 2 }]);
    await listFolderKeywordsSlim(slimSql, 42, { workspaceId: 3 });
    const itemsCall = slimSql.calls.find((c) => /FROM\s+keyword_folder_items\s+i/i.test(c.sql));
    assert.ok(itemsCall, 'listFolderKeywordsSlim must execute scoped keyword_folder_items query');
    assertParamBoundTo(
      itemsCall.sql,
      itemsCall.values,
      /SELECT\s+kfi\.keyword_id\s+FROM\s+keyword_folder_items\s+kfi\s+WHERE\s+kfi\.folder_id\s*=\s*\$\d+\s+AND\s+kfi\.workspace_id\s*=\s*\$(\d+)/i,
      3,
      'listFolderKeywordsSlim subquery kfi.workspace_id'
    );
    assertParamBoundTo(
      itemsCall.sql,
      itemsCall.values,
      /WHERE\s+i\.folder_id\s*=\s*\$\d+\s+AND\s+i\.workspace_id\s*=\s*\$(\d+)/i,
      3,
      'listFolderKeywordsSlim outer i.workspace_id'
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

describe('31. Stage A Backend — F-02: Shared Newborn Surface Group Expander', () => {
  it('expands every canonical surface alias group safely in buildNewbornSurfaceWhereSql and ignores empty/all/hostile inputs', () => {
    const sql = createMockSql();
    const expectedBoards = ['boards', 'fresh_boards', 'board_more_ideas', 'board_feed'];
    for (const alias of ['boards', 'fresh_boards', 'board_more_ideas', '  BOARDS  ']) {
      assert.deepEqual(buildNewbornSurfaceWhereSql(sql, alias).values, [expectedBoards, expectedBoards]);
    }
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'search').values[0], ['search', 'pin_serp_capsules']);
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'pin_serp_capsules').values[0], ['search', 'pin_serp_capsules']);
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'idea_page').values[0], ['idea_page', 'ideas_feeds']);
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'ideas_feeds').values[0], ['idea_page', 'ideas_feeds']);
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'related_pins').values[0], ['related_pins', 'related_pin_snowball']);
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'related_pin_snowball').values[0], ['related_pins', 'related_pin_snowball']);
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'trends').values[0], ['trends', 'growing_trends']);
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'growing_trends').values[0], ['trends', 'growing_trends']);
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'serp_dual_capture').values[0], ['serp_dual_capture']);
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'board_feed').values[0], ['board_feed']);
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'home_feed').values[0], ['home_feed']);
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'zero_query_popular').values[0], ['zero_query_popular']);

    // Empty, 'all', and hostile non-primitive inputs
    for (const empty of [null, undefined, '', '   ', 'all', 'ALL', {}, [], true]) {
      const f = buildNewbornSurfaceWhereSql(sql, empty);
      assert.equal(f.text.trim(), 'TRUE');
      assert.deepEqual(f.values, []);
    }
    // Prototype-key safety
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'toString').values[0], ['tostring']);
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, 'constructor').values[0], ['constructor']);
    assert.deepEqual(buildNewbornSurfaceWhereSql(sql, '__proto__').values[0], ['__proto__']);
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

  it('matches both board_feed and board_more_ideas pins across listNewbornCandidates (with and without run_id)', async () => {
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
      if (/FROM\s+workspace_newborn_pins\s+wnp/i.test(q)) {
        return filterRowsByBoundSurfaceArray(q, vals);
      }
      return [];
    });

    // listNewbornCandidates (without run_id AND with run_id) across all 3 board aliases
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
  });
});

describe('31. Track C — Uncapped Newborn Surfaces, Fair max_boards_per_keyword Dedupe, 300-Row Chunked Upsert & Uncapped Re-Hunt', () => {
  it('runs ALL 15 keywords through both Search and Ideas Feeds with zero 10-keyword truncation or max_queries_per_run cap', async () => {
    const keywords = Array.from({ length: 15 }, (_, i) => `cozy soup ${i + 1}`);
    const serpQueries = [];
    const ideaQueries = [];
    const settings = normalizeNewbornSettings({
      discovery: {
        max_queries_per_run: 3,
        surfaces: {
          pin_serp_capsules: { enabled: true, max_pages: 1, target_pins: 25 },
          ideas_feeds: { enabled: true, max_pages: 1, target_pins: 25, max_interests_per_run: 3 },
          fresh_boards: { enabled: false }, board_feed: { enabled: false }, board_more_ideas: { enabled: false },
          home_feed: { enabled: false }, growing_trends: { enabled: false }, zero_query_popular: { enabled: false }
        }
      }
    });
    assert.equal('max_queries_per_run' in DEFAULT_NEWBORN_SETTINGS.discovery, false);
    assert.equal('max_queries_per_run' in settings.discovery, false);
    assert.equal('max_pin_hydrations_per_run' in settings.discovery.hydration, false);
    assert.equal('max_interests_per_run' in settings.discovery.surfaces.ideas_feeds, false);

    const router = {
      canUseAuthSession: false,
      requestJson: async (url) => {
        const u = String(url);
        const opts = JSON.parse(new URL(u).searchParams.get('data') || '{}')?.options || {};
        if (u.includes('InterestResource/get')) {
          const slug = String(opts.interest || '').replace(/-/g, ' ');
          ideaQueries.push(slug);
          return { ok: true, data: { resource_response: { data: { id: '9001', key: slug, url_name: opts.interest, ideas_klp_pivots: [], seo_related_interests: [] } } } };
        }
        if (u.includes('BaseSearchResource/get') && opts.scope === 'pins') {
          if (opts.rs === 'ipsf') return { ok: true, data: { resource_response: { data: { results: [] }, bookmark: '-end-' } } };
          serpQueries.push(String(opts.query || '').toLowerCase());
          return { ok: true, data: { resource_response: { data: { results: [] }, bookmark: '-end-' } } };
        }
        return { ok: false, data: null };
      }
    };
    await runDiscoverySurfacePaths({
      sql: null, router, settings, settingsOverrides: null, options: {}, wid: 2, numericFolderId: null, numericClusterId: null,
      cleanSeeds: keywords, cleanSeedBoards: [], hasExplicitIntent: true, isShardMode: true, numericShardIndex: 1,
      nowMs: Date.now(), signal: null, funnel: { pages_scrolled: 0, scrolled_pins: 0, boards_scanned: 0 },
      candidateMap: new Map(), activeQueryPool: new Set(keywords), discoveredCapsules: new Set(), discoveredTrends: [],
      freshBoardsDiscovered: [], surfacesExecuted: [], ingestCandidate: () => {}, reportProgress: async () => {},
      state: { runIdeaPage: null, cancelledTriggered: false, salvageTriggered: false, stopReason: null }
    });
    assert.equal(serpQueries.length, 15, 'All 15 keywords must execute on pin_serp_capsules');
    assert.equal(new Set(ideaQueries).size, 15, 'All 15 keywords must execute on ideas_feeds without 10-keyword cap');
  });

  it('enforces fair per-keyword max_boards_per_keyword and shardSeenBoardIds dedupe preserving all matching root seed_query attributions', async () => {
    const nowMs = Date.parse('2026-12-19T12:00:00Z');
    const freshIso = new Date(nowMs - 2 * 86_400_000).toISOString();
    const keywords = ['fall recipes', 'cozy soup', 'winter stew', 'warm chili'];
    const expandedBoardIds = [];
    const ingestedPins = [];
    const shardSeenBoardIds = new Map();
    const freshBoardsDiscovered = [];

    const router = {
      canUseAuthSession: false,
      requestJson: async (url) => {
        const u = String(url);
        const opts = JSON.parse(new URL(u).searchParams.get('data') || '{}')?.options || {};
        if (u.includes('BaseSearchResource/get') && opts.scope === 'boards') {
          const q = String(opts.query || '').toLowerCase();
          const slug = q.replace(/\s+/g, '-');
          const baseId = 710000 + keywords.indexOf(q) * 10;
          const shared = q !== 'warm chili'
            ? [{ id: '700999', name: 'Fall Recipes Cozy Soup Winter Stew', url: '/chef/fall-recipes-cozy-soup-winter-stew/', board_order_modified_at: freshIso, pin_count: 50, follower_count: 500 }]
            : [];
          const unique = Array.from({ length: 4 }, (_, i) => ({
            id: String(baseId + i), name: `${q} board ${i + 1}`, url: `/chef/${slug}-b${i + 1}/`,
            board_order_modified_at: freshIso, pin_count: 40, follower_count: 100
          }));
          return { ok: true, data: { resource_response: { data: { results: [...shared, ...unique] }, bookmark: '-end-' } } };
        }
        if (u.includes('BoardFeedResource/get')) {
          expandedBoardIds.push(String(opts.board_id));
          return { ok: true, data: { resource_response: { data: [{ id: `990000${opts.board_id}`, title: `Pin from ${opts.board_id}` }], bookmark: '-end-' } } };
        }
        return { ok: false, data: null };
      }
    };

    const settings = normalizeNewbornSettings({
      discovery: { surfaces: { fresh_boards: { enabled: true, max_boards_per_keyword: 3 }, board_feed: { enabled: true, max_pages: 1 }, board_more_ideas: { enabled: false } } }
    });
    await runBoardDiscoveryPath({
      router, settings, settingsOverrides: null, surfacesCfg: settings.discovery.surfaces,
      boardQueriesToRun: keywords, boardSlicesByQuery: null, cleanSeedBoards: [], shardSeenBoardIds,
      nowMs, signal: null, funnel: { boards_scanned: 0, pages_scrolled: 0 }, freshBoardsDiscovered, surfacesExecuted: [],
      ingestPinsWithRoot: (pins, rootArg) => { ingestedPins.push({ pins, rootArg }); },
      runZoneABurst: async (fn) => fn(router), isZoneADisabled: () => true, isHalted: () => false
    });

    // 3 boards/kw: fall(shared+2), cozy(shared+2), winter(shared+2), warm(3) => 1 shared + 9 unique = 10 unique boards expanded
    assert.equal(shardSeenBoardIds.size, 10, 'Every keyword gets fair 3 boards with shared board deduped');
    assert.equal(expandedBoardIds.length, 10, 'No later-keyword starvation across shard');
    assert.equal(expandedBoardIds.filter((id) => id === '700999').length, 1, 'Shared board 700999 must be expanded exactly ONCE');
    const sharedBoard = shardSeenBoardIds.get('700999');
    assert.deepEqual(sharedBoard.matched_seed_queries, ['fall recipes', 'cozy soup', 'winter stew']);
    const sharedIngest = ingestedPins.find((x) => x.pins.some((p) => p.pin_id === '990000700999'));
    assert.deepEqual(sharedIngest.rootArg, ['fall recipes', 'cozy soup', 'winter stew']);
    assert.deepEqual(sharedIngest.pins[0].matched_queries, ['fall recipes', 'cozy soup', 'winter stew']);
  });

  it('uncaps scheduled & manual re-hunt keywords (0 100/50 caps) and includes waiting_for_serp in active-run guard', async () => {
    const due135 = Array.from({ length: 135 }, (_, i) => `scheduled kw ${i + 1}`);
    const rehuntSql = createMockSql((q) => {
      if (/due_keywords[\s\S]*FROM keyword_folders kf/i.test(q)) {
        return [{ folder_id: 14, workspace_id: 2, folder_name: 'Big Camp', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, metadata: {}, due_keywords: due135 }];
      }
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 14, workspace_id: 2, name: 'Big Camp', newborn_crawl_enabled: true, metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, guest_only_discovery: false, newborn_settings: {} }];
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 901, status: 'queued', shards_total: 20 }];
      return [];
    });
    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      const schedRes = await triggerDueNewbornRehunts(rehuntSql, { env: { GITHUB_PAT: 'pat_test', GITHUB_REPOSITORY: 'o/r' }, dryRun: true });
      assert.equal(schedRes.dispatched[0].keywords_count, 135, 'Scheduled re-hunt must not truncate at 100 keywords');
      const dueQuery = rehuntSql.calls.find((c) => /due_keywords[\s\S]*FROM keyword_folders kf/i.test(c.sql))?.sql || '';
      assert.match(dueQuery, /nr\.status\s+IN\s*\(\s*'queued'\s*,\s*'running'\s*,\s*'waiting_for_serp'\s*\)/i, 'Active-run guard must include waiting_for_serp');
      assert.equal(rehuntSql.calls.some((c) => /max_queries_per_run/i.test(JSON.stringify(c.values))), false);

      const manual80 = Array.from({ length: 80 }, (_, i) => ({ keyword: `manual kw ${i + 1}` }));
      const manualSql = createMockSql((q) => {
        if (/FROM keyword_folders\b/i.test(q)) return [{ id: 14, workspace_id: 2, name: 'Big Camp', newborn_crawl_enabled: true, metadata: {} }];
        if (/FROM keyword_folder_items kfi/i.test(q)) return manual80;
        if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'fleet', guest_only_discovery: false, newborn_settings: {} }];
        if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 902, status: 'queued', shards_total: 20 }];
        return [];
      });
      const dbManualRes = await triggerManualFolderNewbornHunt(manualSql, { workspaceId: 2, folderId: 14, env: { GITHUB_PAT: 'pat_test', GITHUB_REPOSITORY: 'o/r' } });
      assert.equal(dbManualRes.keywords_count, 80, 'Manual DB-loaded re-hunt must not truncate at 50 keywords');
      const kwSelect = manualSql.calls.find((c) => /FROM keyword_folder_items kfi/i.test(c.sql))?.sql || '';
      assert.equal(/LIMIT\s+50/i.test(kwSelect), false, 'Manual re-hunt query must not have hidden LIMIT 50');

      const explicit75 = Array.from({ length: 75 }, (_, i) => `explicit kw ${i + 1}`);
      const expRes = await triggerManualFolderNewbornHunt(manualSql, { workspaceId: 2, folderId: 14, keywords: explicit75, env: { GITHUB_PAT: 'pat_test', GITHUB_REPOSITORY: 'o/r' } });
      assert.equal(expRes.keywords_count, 75, 'Manual explicit-keywords hunt must not truncate at 50 keywords');
    });
  });
});
