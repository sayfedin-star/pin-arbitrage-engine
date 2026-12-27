/**
 * tests/46-phase4-s2a-newborn-inbox-parity.test.mjs
 *
 * Pure behavioral & SQL-contract regression suite for PAE V6 Phase 4 Session 2A Workstream 2:
 * 1. Multi-pivot root-seed write attribution (`harvester.mjs`, `harvester-surfaces.mjs`,
 *    `harvester-db.mjs`, `run-queue.mjs`, `scripts/lib/newborn-fleet-worker.mjs`)
 * 2. Indexed read recovery for stored multi-pivot / cluster runs (`keyword-newborn-service.mjs`)
 * 3. Campaign Workspace header `newborn_inbox_count` & `promoted_ads_count` on BOTH list & single
 *    folder loads + discovery-only `domain_count` (`folders-read-sql.mjs` + `campaign-workspace-header.mjs`)
 * 4. Campaign-keyword `folder_id IS NULL` Newborn Inbox count / list / promote / discard parity
 *    (`folders-read-sql.mjs`, `inbox-service.mjs`, `inbox-sql-helpers.mjs`, `promotions.mjs`)
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { executeNewbornHarvestPipeline } from '../src/modules/newborn/harvester-pipeline.mjs';
import { upsertStagedCandidatesBatch } from '../src/modules/newborn/harvester-db.mjs';
import { listKeywordNewbornPins } from '../src/modules/newborn/keyword-newborn-service.mjs';
import { buildFolderNewbornOwnershipSql } from '../src/modules/newborn/provenance-sql-helpers.mjs';
import { promoteNewbornCandidates } from '../src/modules/newborn/promotions.mjs';
import { getNewbornOverview } from '../src/modules/newborn/queries.mjs';
import { removeCampaignTrackedPin } from '../src/modules/keywords/campaign-tracking-service.mjs';
import {
  queryFoldersListWithCounts,
  querySingleFolderWithCounts
} from '../src/modules/keywords/folders-read-sql.mjs';
import { renderCampaignWorkspaceHeader } from '../src/ui/campaign-workspace-header.mjs';
import { runNewbornFleetWorker } from '../scripts/lib/newborn-fleet-worker.mjs';
import { globalPinterestCircuitBreaker, globalPidgetsCircuitBreaker } from '../src/core/pinterest/client.mjs';
import { TEST_API_KEY, createMockSql, createMockFetchRouter, makeTestApp } from './helpers/mock-harness.mjs';

const WORKSPACES = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 2 }
];
const WS_HEADERS = (wid = 2) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const unwrapJsonb = (val) => {
  const raw = val && typeof val === 'object' && 'value' in val ? val.value : val;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
};
const decodeAttr = (raw) => String(raw || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const makeBreakers = () => {
  globalPinterestCircuitBreaker.reset();
  globalPidgetsCircuitBreaker.reset();
  return {
    discoveryBreaker: globalPinterestCircuitBreaker,
    pidgetsBreaker: globalPidgetsCircuitBreaker
  };
};

function evalHeaderBadge(html, suffix, scope) {
  const m = html.match(new RegExp(`href="/campaigns/13${suffix}"[\\s\\S]*?x-text="([^"]+)"`));
  assert.ok(m, `Expected x-text badge for /campaigns/13${suffix}`);
  const expr = decodeAttr(m[1]);
  const proxy = new Proxy(scope, {
    has: (t, p) => p in t || p in globalThis,
    get: (t, p) => (p in t ? t[p] : globalThis[p])
  });
  return String(new Function('s', `with (s) { return (${expr}); }`)(proxy));
}

describe('46. Phase 4 S2A — Multi-Pivot Root-Seed Attribution (Write Path)', () => {
  it('stamps root source_keyword_id, metadata.root_seed_query & metadata.pivot_query while preserving nrc.seed_query', async () => {
    let insertedWnp = null;
    let insertedNrc = null;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspace_keywords wk[\s\S]*UNION[\s\S]*FROM keyword_folder_items kfi/i.test(q)) {
        return [{ keyword_id: 42, lower_keyword: 'easy lunch ideas' }];
      }
      if (/INSERT INTO universal_master_pins/i.test(q)) return [{ pin_id: '91000000010001', is_insert: true }, { pin_id: '91000000010002', is_insert: true }];
      if (/INSERT INTO workspace_newborn_pins/i.test(q)) { insertedWnp = unwrapJsonb(vals[0]); return []; }
      if (/INSERT INTO newborn_run_candidates/i.test(q)) { insertedNrc = unwrapJsonb(vals[0]); return []; }
      return [];
    });

    const res = await upsertStagedCandidatesBatch(sql, [
      { pin_id: '91000000010001', seed_query: 'easy lunch ideas', title: 'Direct Winner', qualified: true },
      { pin_id: '91000000010002', seed_query: 'Easy Lunch Ideas For Work', title: 'Pivot Winner', qualified: true }
    ], { workspaceId: 2, folderId: null, runId: 11, rootSeedQuery: '  Easy Lunch Ideas  ' });

    assert.equal(res.upserted, 2);
    const w1 = insertedWnp.find((r) => r.pin_id === '91000000010001');
    const w2 = insertedWnp.find((r) => r.pin_id === '91000000010002');
    assert.deepEqual([w1.source_keyword_id, w2.source_keyword_id], [42, 42]);
    assert.deepEqual([w1.metadata.root_seed_query, w1.metadata.pivot_query], ['easy lunch ideas', undefined]);
    assert.deepEqual([w2.metadata.root_seed_query, w2.metadata.pivot_query], ['easy lunch ideas', 'Easy Lunch Ideas For Work']);

    const n2 = insertedNrc.find((r) => r.pin_id === '91000000010002');
    assert.equal(n2.seed_query, 'Easy Lunch Ideas For Work', 'nrc.seed_query must preserve expanded pivot query');
    assert.ok(n2.matched_queries.includes('easy lunch ideas') && n2.matched_queries.includes('easy lunch ideas for work'));
  });

  it('propagates root_seed_query across Search + Idea Page auto-pivots in executeNewbornHarvestPipeline (Hunt #11 scenario)', async () => {
    const nowMs = Date.parse('2026-12-08T12:00:00Z');
    const freshDate = new Date(nowMs - 3 * 86_400_000).toISOString();
    let insertedWnp = null;
    let insertedNrc = null;
    let insertedRunSeeds = null;

    const sql = createMockSql((q, vals) => {
      if (/INSERT INTO newborn_runs/i.test(q)) { insertedRunSeeds = unwrapJsonb(vals[4]); return [{ id: 11 }]; }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {}, updated_at: null }];
      if (/FROM universal_master_pins[\s\S]*created_at_pinterest IS NOT NULL/i.test(q)) {
        return ['91000000010001', '91000000010002'].map((pid, idx) => ({
          pin_id: pid, created_at_pinterest: freshDate, visual_annotations: ['Easy Lunch Ideas'],
          creation_method: 'pinterest_platform', upload_provenance: 'PINNER_WEB', is_hydrated: true,
          is_repin: false, root_pin_id: pid, root_age_verified: true,
          pinner_username: `chef${idx + 1}`, origin_creator_username: `chef${idx + 1}`, metadata: {}
        }));
      }
      if (/FROM workspace_keywords wk/i.test(q)) return [{ keyword_id: 42, lower_keyword: 'easy lunch ideas' }];
      if (/INSERT INTO universal_master_pins/i.test(q)) return [{ pin_id: '91000000010001', is_insert: true }, { pin_id: '91000000010002', is_insert: true }];
      if (/INSERT INTO workspace_newborn_pins/i.test(q)) { insertedWnp = unwrapJsonb(vals[0]); return []; }
      if (/INSERT INTO newborn_run_candidates/i.test(q)) { insertedNrc = unwrapJsonb(vals[0]); return []; }
      return [];
    });

    const mockFetch = createMockFetchRouter([
      {
        match: /InterestResource\/get/i,
        json: {
          resource_response: {
            data: {
              id: '900112233', key: 'easy lunch ideas', name: 'Easy Lunch Ideas', url_name: 'easy-lunch-ideas',
              internal_search_count: 120000, seo_related_interests: [],
              ideas_klp_pivots: [{ pivot_display_text: 'For Work', pivot_full_name: 'Easy lunch ideas for work', pivot_url: '/ideas/easy-lunch-ideas-for-work/900112234/' }]
            }
          }
        }
      },
      {
        match: (url) => /BaseSearchResource\/get/i.test(url) && decodeURIComponent(url).includes('"rs":"ipsf"'),
        json: { resource_response: { data: { results: [{ id: '91000000010002', title: 'Work Bento Lunch', repin_count: 85 }] }, bookmark: '-end-' } }
      },
      {
        match: /BaseSearchResource\/get/i,
        json: { resource_response: { data: { results: [{ id: '91000000010001', title: 'Quick Wrap Lunch', repin_count: 90 }] }, bookmark: '-end-' } }
      },
      {
        match: /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i,
        json: {
          status: 'success',
          data: [
            { id: '91000000010001', title: 'Quick Wrap Lunch', repin_count: 95, aggregated_pin_data: { aggregated_stats: { saves: 180 } }, pinner: { username: 'chef1', follower_count: 100 } },
            { id: '91000000010002', title: 'Work Bento Lunch', repin_count: 88, aggregated_pin_data: { aggregated_stats: { saves: 160 } }, pinner: { username: 'chef2', follower_count: 100 } }
          ]
        }
      }
    ]);

    const out = await executeNewbornHarvestPipeline(sql, {
      seedQueries: ['easy lunch ideas'], workspaceId: 2, folderId: null, nowMs, rawCookieOverride: '',
      routerOptions: { fetchImpl: mockFetch, dispatcher: null, ...makeBreakers() },
      settingsOverrides: {
        qualification: { resolve_root_pin: true, max_age_days: 30, min_repin_count: 20, min_save_count: 0 },
        discovery: {
          hydration: { enable_pidgets_pretriage: true, auto_fetch_accounts: false },
          snowball: { enabled: false, max_hops: 0 },
          surfaces: {
            pin_serp_capsules: { enabled: true, max_pages: 1, page_size: 25, target_pins: 10 },
            ideas_feeds: { enabled: true, max_pages: 1, target_pins: 25 },
            fresh_boards: { enabled: false }, board_feed: { enabled: false }, board_more_ideas: { enabled: false },
            home_feed: { enabled: false }, related_pin_snowball: { enabled: false }, growing_trends: { enabled: false }, zero_query_popular: { enabled: false }
          }
        },
        automation: { auto_track_enabled: false }
      }
    });

    assert.equal(out.ok, true);
    assert.deepEqual(insertedRunSeeds, ['easy lunch ideas']);
    assert.equal(insertedWnp.length, 2);
    const pivotWnp = insertedWnp.find((r) => r.pin_id === '91000000010002');
    assert.deepEqual([pivotWnp.source_keyword_id, pivotWnp.metadata.root_seed_query, pivotWnp.metadata.pivot_query], [42, 'easy lunch ideas', 'Easy lunch ideas for work']);
    assert.equal(insertedNrc.find((r) => r.pin_id === '91000000010002')?.seed_query, 'Easy lunch ideas for work');
  });

  it('propagates cluster root seed_keyword in Fleet db_run worker for multi-keyword cluster hunts', async () => {
    const nowMs = Date.parse('2026-12-08T12:00:00Z');
    const freshDate = new Date(nowMs - 2 * 86_400_000).toISOString();
    let insertedWnp = null;

    const sql = createMockSql((q, vals) => {
      if (/FROM newborn_runs[\s\S]*WHERE id =/i.test(q)) {
        return [{
          id: 77, run_type: 'discovery', workspace_id: 2, status: 'running', cancel_requested_at: null,
          selected_keywords: ['easy christmas cookies', 'grinch christmas cookies'],
          seed_queries: ['easy christmas cookies', 'grinch christmas cookies'],
          config_snapshot: {
            qualification: { resolve_root_pin: true, max_age_days: 30, min_repin_count: 10, min_save_count: 0 },
            discovery: {
              hydration: { enable_pidgets_pretriage: true, auto_fetch_accounts: false },
              surfaces: {
                pin_serp_capsules: { enabled: true, max_pages: 1, target_pins: 10 },
                ideas_feeds: { enabled: false }, fresh_boards: { enabled: false }, board_feed: { enabled: false },
                board_more_ideas: { enabled: false }, home_feed: { enabled: false }, related_pin_snowball: { enabled: false }
              }
            }
          },
          cluster_id: 501, folder_id: null, shards_total: 1
        }];
      }
      if (/SELECT seed_keyword FROM newborn_keyword_clusters/i.test(q)) return [{ seed_keyword: 'Christmas Cookies' }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {}, updated_at: null }];
      if (/FROM universal_master_pins[\s\S]*created_at_pinterest IS NOT NULL/i.test(q)) {
        return [{ pin_id: '92000000020001', created_at_pinterest: freshDate, visual_annotations: ['Christmas Cookies'], is_hydrated: true, is_repin: false, root_pin_id: '92000000020001', root_age_verified: true, pinner_username: 'baker1', origin_creator_username: 'baker1', metadata: {} }];
      }
      if (/FROM workspace_keywords wk/i.test(q)) return [{ keyword_id: 88, lower_keyword: 'christmas cookies' }];
      if (/INSERT INTO universal_master_pins/i.test(q)) return [{ pin_id: '92000000020001', is_insert: true }];
      if (/INSERT INTO workspace_newborn_pins/i.test(q)) { insertedWnp = unwrapJsonb(vals[0]); return []; }
      return [];
    });

    const mockFetch = createMockFetchRouter([
      { match: /InterestResource\/get/i, json: { resource_response: { data: null } } },
      { match: /BaseSearchResource\/get/i, json: { resource_response: { data: { results: [{ id: '92000000020001', title: 'Grinch Sugar Cookie', repin_count: 75 }] }, bookmark: '-end-' } } },
      { match: /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i, json: { status: 'success', data: [{ id: '92000000020001', title: 'Grinch Sugar Cookie', repin_count: 80, aggregated_pin_data: { aggregated_stats: { saves: 140 } }, pinner: { username: 'baker1', follower_count: 50 } }] } }
    ]);

    const res = await runNewbornFleetWorker({
      sql,
      parsedArgs: { mode: 'db_run', runId: 77, workerIndex: 0, workerTotal: 1, seedQueries: [], seedPinIds: [], seedBoards: [] },
      routerOptions: { fetchImpl: mockFetch, dispatcher: null, ...makeBreakers() },
      nowMs
    });

    assert.equal(res.ok, true);
    assert.deepEqual(
      [insertedWnp?.[0]?.source_keyword_id, insertedWnp?.[0]?.metadata?.root_seed_query, insertedWnp?.[0]?.metadata?.pivot_query],
      [88, 'christmas cookies', 'easy christmas cookies']
    );
  });

  it('dedupes shared boards intra-shard while preserving all matching root seed_queries in newborn_run_candidates.matched_queries', async () => {
    const nowMs = Date.parse('2026-12-19T12:00:00Z');
    const freshIso = new Date(nowMs - 2 * 86_400_000).toISOString();
    let insertedNrc = null;
    let boardFeedFetches = 0;

    const sql = createMockSql((q, vals) => {
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 81 }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {}, updated_at: null }];
      if (/FROM universal_master_pins[\s\S]*created_at_pinterest IS NOT NULL/i.test(q)) {
        return [{
          pin_id: '92000000099901', created_at_pinterest: freshIso, visual_annotations: ['Fall Soup'],
          creation_method: 'pinterest_platform', upload_provenance: 'PINNER_WEB', is_hydrated: true,
          is_repin: false, root_pin_id: '92000000099901', root_age_verified: true,
          pinner_username: 'chefshared', origin_creator_username: 'chefshared', metadata: {}
        }];
      }
      if (/INSERT INTO universal_master_pins/i.test(q)) return [{ pin_id: '92000000099901', is_insert: true }];
      if (/INSERT INTO newborn_run_candidates/i.test(q)) { insertedNrc = unwrapJsonb(vals[0]); return []; }
      return [];
    });

    const mockFetch = createMockFetchRouter([
      { match: /InterestResource\/get/i, json: { resource_response: { data: null } } },
      {
        match: (url) => /BaseSearchResource\/get/i.test(url) && decodeURIComponent(url).includes('"scope":"boards"'),
        json: {
          resource_response: {
            data: { results: [{ id: '700888', name: 'Fall Recipes Cozy Soup Board', url: '/chefshared/fall-recipes-cozy-soup/', board_order_modified_at: freshIso, pin_count: 50, follower_count: 400 }] },
            bookmark: '-end-'
          }
        }
      },
      {
        match: /BoardFeedResource\/get/i,
        handler: () => {
          boardFeedFetches++;
          return new Response(JSON.stringify({ resource_response: { data: [{ id: '92000000099901', title: 'Shared Board Soup', repin_count: 95 }], bookmark: '-end-' } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      },
      {
        match: /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i,
        json: { status: 'success', data: [{ id: '92000000099901', title: 'Shared Board Soup', repin_count: 95, aggregated_pin_data: { aggregated_stats: { saves: 220 } }, pinner: { username: 'chefshared', follower_count: 100 } }] }
      }
    ]);

    const out = await executeNewbornHarvestPipeline(sql, {
      seedQueries: ['fall recipes', 'cozy soup'], workspaceId: 2, folderId: null, nowMs, rawCookieOverride: '',
      routerOptions: { fetchImpl: mockFetch, dispatcher: null, ...makeBreakers() },
      settingsOverrides: {
        qualification: { resolve_root_pin: true, max_age_days: 30, min_repin_count: 20, min_save_count: 0 },
        discovery: {
          hydration: { enable_pidgets_pretriage: true, auto_fetch_accounts: false },
          snowball: { enabled: false, max_hops: 0 },
          surfaces: {
            pin_serp_capsules: { enabled: false }, ideas_feeds: { enabled: false },
            fresh_boards: { enabled: true, max_pages: 1, max_boards_per_keyword: 5 },
            board_feed: { enabled: true, max_pages: 1 }, board_more_ideas: { enabled: false },
            home_feed: { enabled: false }, related_pin_snowball: { enabled: false }, growing_trends: { enabled: false }, zero_query_popular: { enabled: false }
          }
        },
        automation: { auto_track_enabled: false }
      }
    });

    assert.equal(out.ok, true);
    assert.equal(boardFeedFetches, 1, 'Shared board 700888 must be fetched ONCE across both keywords in the shard');
    assert.equal(insertedNrc?.length, 1);
    assert.ok(insertedNrc[0].matched_queries.includes('fall recipes') && insertedNrc[0].matched_queries.includes('cozy soup'), 'Both matching root seed_queries must be preserved in matched_queries');
  });
});

describe('46. Phase 4 S2A — Keyword Newborn Indexed Read Recovery & Pagination Parity', () => {
  it('emits exact PG16 indexed 4-branch predicate (nkc.seed_keyword, jsonb_array_elements_text) across both list & aggregate queries', async () => {
    const sql = createMockSql((q) => {
      if (/WITH kw_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/SELECT id, keyword FROM tracked_keywords/i.test(q)) return [{ id: 42, keyword: 'Easy Lunch Ideas' }];
      if (/PERCENTILE_CONT\(0\.5\)/i.test(q)) {
        return [{
          total: 2, win_today: 2, win_yesterday: 0, win_7d: 2, win_all: 2,
          stage_discovered: 2, stage_watchlist: 0, stage_promoted: 0, stage_discarded: 0,
          median_saves: 170, median_repins: 91.5, median_age_days: 3.0, avg_daily_save_velocity: null,
          watchlisted_count: 0, promoted_count: 0
        }];
      }
      if (/FROM workspace_newborn_pins wnp/i.test(q) && /is_watchlisted/i.test(q)) {
        return [
          { workspace_id: 2, pin_id: '91000000010001', stage: 'discovered', seed_query: 'easy lunch ideas', source_keyword_id: 42, save_count: 180, repin_count: 95, visual_annotations: [], metadata: { root_seed_query: 'easy lunch ideas' }, is_watchlisted: false },
          { workspace_id: 2, pin_id: '91000000010002', stage: 'discovered', seed_query: 'easy lunch ideas for work', source_keyword_id: null, save_count: 160, repin_count: 88, visual_annotations: [], metadata: {}, is_watchlisted: false }
        ];
      }
      return [];
    });

    const out = await listKeywordNewbornPins(sql, { keywordId: 42, workspaceId: 2, window: 'all', stage: 'all', sort: 'recent', limit: 50, offset: 0 });
    assert.deepEqual([out.total, out.summary.total_pins, out.pins.length, out.items.length], [2, 2, 2, 2]);

    const wnpQueries = sql.calls.filter((c) => /FROM workspace_newborn_pins wnp/i.test(c.sql));
    assert.equal(wnpQueries.length, 2, 'Expected both list and aggregate queries');
    for (const qCall of wnpQueries) {
      assert.match(qCall.sql, /wnp\.metadata\s*\?\s*'root_seed_query'[\s\S]*wnp\.metadata->>'root_seed_query'/i);
      assert.match(qCall.sql, /FROM newborn_run_candidates nrc[\s\S]*JOIN newborn_runs nr ON nr\.id = nrc\.run_id AND nr\.workspace_id = nrc\.workspace_id[\s\S]*LEFT JOIN newborn_keyword_clusters nkc ON nkc\.id = nr\.cluster_id AND nkc\.workspace_id = nr\.workspace_id/i);
      assert.match(qCall.sql, /nrc\.workspace_id = \$\d+\s+AND nrc\.pin_id = wnp\.pin_id/i);
      assert.match(qCall.sql, /nkc\.seed_keyword/i, 'Must use exact PG16 column nkc.seed_keyword');
      assert.doesNotMatch(qCall.sql, /\bnkc\.seed_query\b/i, 'Invalid column nkc.seed_query must never appear');
      assert.match(qCall.sql, /jsonb_array_elements_text[\s\S]*nr\.seed_queries/i);
      assert.match(qCall.sql, /jsonb_array_elements_text[\s\S]*nr\.selected_keywords/i);
      assert.match(qCall.sql, /NOT \(wnp\.metadata \? 'root_seed_query'\)[\s\S]*wnp\.metadata->>'root_seed_query'/i, 'Multi-seed fallback must block mismatched root_seed_query');
      assert.match(qCall.sql, /NOT EXISTS \([\s\S]*nrc\.matched_queries[\s\S]*AS mq_o\(val\)[\s\S]*sq_m/i, 'Multi-seed fallback must reject candidates matching another run seed');
      assert.match(qCall.sql, /POSITION\([\s\S]*IN LOWER\(BTRIM\(nrc\.seed_query\)\)\) > 0/i, 'Multi-seed fallback must require keyword substring match on pivot seed_query');
      assert.ok(qCall.values.includes('easy lunch ideas'));
    }
  });
});

describe('46. Phase 4 S2A — Campaign Header Counts, Discovery-Only Domains & folder_id IS NULL Inbox Parity', () => {
  it('computes newborn_inbox_count & promoted_ads_count on BOTH list and single folder loads, purges catalog branch, and wires header badges', async () => {
    const fSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES;
      if (/FROM keyword_folders f/i.test(q)) {
        return [{
          id: 13, workspace_id: 2, name: 'Lunch Cluster', description: 'Easy lunches', project_id: 'default',
          keyword_count: 3, creator_count: 1, pinned_domain_count: 0, domain_count: 5,
          pin_count: 12, unique_pins_count: 12, total_unique_pins: 12,
          active_pins_count: 10, vault_pins_count: 1, tracked_only_pins_count: 1, discovered_creator_count: 2,
          newborn_inbox_count: 7, promoted_ads_count: 4, keywords_preview: [{ id: 42, keyword: 'easy lunch ideas' }]
        }];
      }
      return [];
    });

    await queryFoldersListWithCounts(fSql, { projectId: 'default', wid: 2 });
    await querySingleFolderWithCounts(fSql, { fid: 13, wid: 2 });
    assert.equal(fSql.calls.length, 2);

    for (const call of fSql.calls) {
      assert.match(call.sql, /COUNT\(\*\)\s+FILTER\s*\(WHERE is_newborn_inbox\)::int AS newborn_inbox_count/i);
      assert.match(call.sql, /\(wnp_inb\.pin_id IS NOT NULL AND \(ump\.pin_status = 'live'\)\)\s+AS is_newborn_inbox/i);
      assert.match(call.sql, /wnp_inb\.folder_id = dfp\.folder_id[\s\S]*wnp_inb\.stage = 'discovered'[\s\S]*campaign_dismissed_pins/i);
      assert.match(call.sql, /promoted_counts AS \([\s\S]*COUNT\(DISTINCT[\s\S]*?\)::int AS promoted_ads_count/i);
      assert.doesNotMatch(call.sql, /\binbox_counts\s+AS\s*\(|\bdead_owned_creator_handles\b/i, 'standalone inbox_counts & dead_owned_creator_handles CTEs must be purged');
      assert.match(call.sql, /LEFT JOIN promoted_counts pc_ads ON pc_ads\.folder_id = f\.id/i);
      assert.match(call.sql, /COALESCE\(cs\.newborn_inbox_count, 0\)::int AS newborn_inbox_count/i);
      assert.match(call.sql, /COALESCE\(pc_ads\.promoted_ads_count, 0\)::int AS promoted_ads_count/i);
      assert.doesNotMatch(call.sql, /competitor_board_pins/i, 'folder_pin_sources must exclude catalog competitor_board_pins');
      assert.doesNotMatch(call.sql, /'catalog' AS item_source/i, 'folder_pin_sources must be strictly discovery-only');
      assert.doesNotMatch(call.sql, /\bnkc_prov\.seed_query\b/i);
      assert.match(call.sql, /\bnkc_cs\.seed_keyword\b/i);
    }

    const app = makeTestApp({ sql: fSql });
    try {
      const listRes = await app.inject({ method: 'GET', url: '/api/folders', headers: WS_HEADERS(2) });
      assert.equal(listRes.statusCode, 200);
      const listedFolder = listRes.json().folders[0];
      assert.deepEqual([listedFolder.newborn_inbox_count, listedFolder.promoted_ads_count], [7, 4]);

      for (const room of ['keywords', 'creators', 'domains']) {
        const headerHtml = renderCampaignWorkspaceHeader({ activeRoom: room, folderId: '13', folder: listedFolder });
        assert.equal(headerHtml.includes('/campaigns/13/inbox'), false, `[${room}] V6 header must retire standalone /inbox tab`);
        assert.equal(evalHeaderBadge(headerHtml, '', { activeFolder: listedFolder }), '12', `[${room}] header must show list-loaded overview unique pin count`);
        assert.equal(evalHeaderBadge(headerHtml, '/promoted-ads', { activeFolder: listedFolder }), '4', `[${room}] header must show list-loaded promoted ads count`);
      }
    } finally {
      await app.close();
    }
  });

  it('enforces folder_id IS NULL campaign-keyword parity across provenance SQL, Campaign dismiss memory, and promotions.mjs', async () => {
    const nullFolderPin = {
      workspace_id: 2, pin_id: '93000000030001', stage: 'discovered', qualified: true, folder_id: null,
      source_keyword_id: 42, first_surface: 'ideas_feeds', discovered_surfaces: ['ideas_feeds'],
      seed_query: 'easy lunch ideas for work', golden_score: 84, is_golden_pin: true,
      title: 'Bento Box Lunch', save_count: 220, repin_count: 110, is_hydrated: true,
      origin_creator_username: 'lunchmaker', pinner_username: 'lunchmaker',
      visual_annotations: ['Easy Lunch Ideas'],
      metadata: { root_seed_query: 'easy lunch ideas', pivot_query: 'easy lunch ideas for work' }
    };

    const sql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 13, workspace_id: 2, name: 'Lunch Cluster', metadata: {} }];
      if (/FROM workspace_newborn_pins wnp/i.test(q)) return [nullFolderPin];
      if (/UPDATE campaign_tracked_pins/i.test(q)) return [];
      if (/INSERT INTO public\.campaign_dismissed_pins/i.test(q) && /RETURNING/i.test(q)) return [{ pin_id: nullFolderPin.pin_id }];
      if (/FROM public\.competitor_profiles/i.test(q)) return [];
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 42, keyword: 'easy lunch ideas' }];
      return [];
    });

    const ownProbeSql = createMockSql(() => []);
    await ownProbeSql`SELECT 1 FROM workspace_newborn_pins wnp WHERE ${buildFolderNewbornOwnershipSql(ownProbeSql, 2, 13)}`;
    const ownSql = ownProbeSql.calls[0].sql;
    assert.match(ownSql, /wnp\.folder_id = \$\d+\s+OR \(\s*wnp\.folder_id IS NULL\s+AND EXISTS/i);
    assert.match(ownSql, /wnp\.metadata\s*\?\s*'root_seed_query'/i);
    assert.match(ownSql, /NOT \(wnp\.metadata \? 'root_seed_query'\)/i);
    assert.match(ownSql, /nrc_prov\.matched_queries[\s\S]*AS mq_o\(val\)/i);
    assert.match(ownSql, /POSITION\([\s\S]*IN LOWER\(BTRIM\(nrc_prov\.seed_query\)\)\) > 0/i);
    assert.match(ownSql, /nrc_prov\.workspace_id = \$\d+\s+AND nrc_prov\.pin_id = wnp\.pin_id/i);
    assert.match(ownSql, /nkc_prov\.seed_keyword/i);

    sql.calls.length = 0;
    const dismissed = await removeCampaignTrackedPin(sql, { workspaceId: 2, folderId: 13, pinId: nullFolderPin.pin_id });
    assert.deepEqual([dismissed.removed, dismissed.folder_scoped_dismiss, dismissed.discarded_newborn, dismissed.preserved_folder_id], [1, true, false, 13]);
    const cdpInsert = sql.calls.find((c) => /INSERT INTO public\.campaign_dismissed_pins/i.test(c.sql));
    assert.ok(cdpInsert, 'Campaign dismiss must persist folder-scoped campaign_dismissed_pins for folder_id IS NULL newborn pin');
    assert.match(cdpInsert.sql, /workspace_newborn_pins wnp/i);
    assert.equal(sql.calls.some((c) => /UPDATE workspace_newborn_pins|dismissed_folder_ids|stage\s*=\s*'discarded'/i.test(c.sql)), false, 'Lock 5: Campaign dismiss must NOT set dismissed_folder_ids or global stage=discarded');
    assert.equal(sql.calls.some((c) => /workspace_watchlist/i.test(c.sql)), false, 'Dismissing must never touch workspace_watchlist');

    sql.calls.length = 0;
    const directPromo = await promoteNewbornCandidates(sql, {
      pinIds: [nullFolderPin.pin_id], workspaceId: 2, destinations: { promote_to_daily_ssot: true, folder_id: 13 }
    });
    assert.equal(directPromo.ok, true);
    assert.match(sql.calls.find((c) => /UPDATE workspace_newborn_pins/i.test(c.sql)).sql, /folder_id = COALESCE\(folder_id, \$\d+\)/i);
    assert.ok(sql.calls.some((c) => /DELETE FROM public\.campaign_dismissed_pins/i.test(c.sql)), 'Folder-scoped promotion must clear campaign_dismissed_pins');
    const linkedKwCall = sql.calls.find((c) => /INSERT INTO tracked_keywords/i.test(c.sql));
    assert.ok(linkedKwCall && JSON.stringify(linkedKwCall.values).includes('easy lunch ideas'));
    assert.equal(JSON.stringify(linkedKwCall.values).includes('for work'), false, 'Campaign promotion must link root_seed_query rather than pivot');

    const ovSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES;
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_newborn_cadence_days: 10 }];
      if (/FROM workspace_cookie_pool/i.test(q)) return [];
      if (/AS total_candidates/i.test(q)) return [{ total_candidates: 2, discovered_count: 2 }];
      return [];
    });
    await getNewbornOverview(ovSql, {}, { workspaceId: 2, folderId: 13, includeHighlights: true, skipOwnershipCheck: true, includeCookieEnc: false });
    const statsCall = ovSql.calls.find((c) => /AS total_candidates/i.test(c.sql));
    const topCall = ovSql.calls.find((c) => /COALESCE\(wnp\.discovery_board_name/i.test(c.sql));
    assert.match(statsCall?.sql || '', /ump\.pin_status = 'live'/i, 'getNewbornOverview stats must enforce live pin_status');
    assert.match(topCall?.sql || '', /ump\.pin_status = 'live'/i, 'getNewbornOverview highlights must enforce live pin_status');
  });
});
