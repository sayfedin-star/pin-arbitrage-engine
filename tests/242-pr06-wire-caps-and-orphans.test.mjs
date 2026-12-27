/**
 * tests/242-pr06-wire-caps-and-orphans.test.mjs
 *
 * PR-06 W2A Behavioral Contract Suite (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. Verified 5-Route Orphan Purge (404/405) + Live Sibling Route Preservation
 *     (incl. `GET /api/boards/:boardId/sections`, `GET /api/folders/:id/keywords`,
 *     `POST/DELETE /api/folders/:id/tracked-pins*`, `PATCH/DELETE /api/workspaces/:id`).
 *  2. Clean Split of `src/lib/wire-budget.mjs` + `src/lib/wire-budget-compactors.mjs`
 *     (`0` re-export shims, canonical `parseBoundedPaginationInt` & `truncateText`).
 *  3. `GET /api/newborn/overview` `independentListPaths` Lockstep-Wipe Fix &
 *     `projectWireNewbornRun` Final Hard Byte-Cap Fallback (`GET /api/newborn/runs/:id`).
 *  4. Tier-1 `< 65 KiB` Wire Caps across all 5 uncapped routes + 3 `maxLimit: 500`
 *     paginated routes (`promoted`, `:keywordId/newborn`, `clusters`, `launchpad` GET+POST,
 *     `idea-intelligence`, `displaced`, `expansions`, `related-pins`) preserving `total` & schemas.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import * as wireBudgetMod from '../src/lib/wire-budget.mjs';
import * as compactorsMod from '../src/lib/wire-budget-compactors.mjs';
import * as campaignTrackingMod from '../src/modules/keywords/campaign-tracking-service.mjs';
import * as boardPinsHelpersMod from '../src/routes/creators-board-pins-helpers.mjs';
import { getNewbornOverview } from '../src/modules/newborn/queries.mjs';
import { projectWireNewbornRun } from '../src/modules/newborn/run-queue-wire.mjs';
import { invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { invalidateEdgeCache } from '../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../src/http/circuit-breaker-guard.mjs';
import { TWO_WORKSPACES_FIXTURE, createMockSql, makeWsHeaders, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const { WIRE_BUDGET_BYTES, measureUtf8JsonBytes, parseBoundedPaginationInt, truncateText, enforceArrayWireBudget } = wireBudgetMod;
const FAT = 'Z'.repeat(1600);

describe('242.1 — Verified 5-Route Orphan Purge & Live Route Preservation', () => {
  it('returns 404/405 for all 5 purged orphan routes while keeping live tracking, sections, keywords & workspace writes intact', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (/FROM workspaces\b/i.test(q)) return [TWO_WORKSPACES_FIXTURE[0]];
      if (/UPDATE workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1 Updated', slug: 'default', icon: 'briefcase', is_default: true }];
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) return [{ id: 10, workspace_id: 1, name: 'Live Camp', metadata: {} }];
      if (q.includes('FROM keyword_folder_items i') && q.includes('JOIN tracked_keywords tk')) return [{ id: 1, keyword: 'boho', pin_count: 5 }];
      if (q.includes('FROM folder_pinned_domains')) return [{ id: 1, folder_id: 10, domain: 'ok.example', notes: 'keep' }];
      if (q.includes('FROM competitor_boards') && q.includes('board_id')) return [{ id: 1, board_id: '987654321012345', competitor_id: 7, name: 'Board' }];
      if (q.includes('FROM competitor_board_sections')) return [{ section_id: 'sec_1', title: 'Sec 1', pin_count: 3 }];
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 0, resolved_total: 0, unresolved_total: 0 }];
      return [];
    });

    const app = await createPooledTestApp({ sql });
    try {
      const h = makeWsHeaders(1);
      // 1. All 5 purged orphan routes MUST NOT mount (404 when path gone, 405 when sibling write method exists)
      const orphanChecks = [
        ['/api/folders/10/tracked-pins', [405]],
        ['/api/folders/10/pinned-domains', [404]],
        ['/api/creators/boards/987654321012345/pins', [404]],
        ['/api/keywords/12/displaced', [404]],
        ['/api/workspaces/1', [405]]
      ];
      for (const [url, allowed] of orphanChecks) {
        const res = await app.inject({ method: 'GET', url, headers: h });
        assert.ok(allowed.includes(res.statusCode), `Purged GET ${url} expected ${allowed.join('/')}, got ${res.statusCode}`);
        assert.equal(res.json().success, false);
      }

      // 2. Live routes explicitly protected by constitution stay 100% functional
      const kwSlim = await app.inject({ method: 'GET', url: '/api/folders/10/keywords?fields=slim', headers: h });
      assert.equal(kwSlim.statusCode, 200);
      assert.equal(kwSlim.json().keywords.length, 1);

      const sections = await app.inject({ method: 'GET', url: '/api/boards/987654321012345/sections', headers: h });
      assert.notEqual(sections.statusCode, 404, 'Live GET /api/boards/:boardId/sections must remain mounted');
      assert.notEqual(sections.statusCode, 405, 'Live GET /api/boards/:boardId/sections must remain mounted');

      const domains = await app.inject({ method: 'GET', url: '/api/folders/10/domains', headers: h });
      assert.equal(domains.statusCode, 200);
      assert.equal(domains.json().domains.length, 1);

      const displaced = await app.inject({ method: 'GET', url: '/api/keywords/displaced?keyword_id=12', headers: h });
      assert.equal(displaced.statusCode, 200);

      const postTrack = await app.inject({ method: 'POST', url: '/api/folders/10/tracked-pins', headers: h, payload: JSON.stringify({ pin_ids: [] }) });
      assert.equal(postTrack.statusCode, 200, 'Live POST /api/folders/:id/tracked-pins must stay intact');

      const patchWs = await app.inject({ method: 'PATCH', url: '/api/workspaces/1', headers: h, payload: JSON.stringify({ name: 'WS1 Updated' }) });
      assert.equal(patchWs.statusCode, 200, 'Live PATCH /api/workspaces/:id must stay intact');
    } finally {
      await app.close();
    }

    // 3. Dead exports pruned cleanly with zero shims; live exports retained
    assert.equal('getCampaignTrackedPinsSummary' in campaignTrackingMod, false);
    assert.equal('handleCreatorBoardPinsRequest' in boardPinsHelpersMod, false);
    assert.equal(typeof boardPinsHelpersMod.resolveAllPinsPageAndOffset, 'function');
    assert.equal(typeof boardPinsHelpersMod.queryBoardPinKpis, 'function');
  });
});

describe('242.2 — Clean Split of wire-budget.mjs & wire-budget-compactors.mjs (0 Shims)', () => {
  it('exports canonical parseBoundedPaginationInt & truncateText from wire-budget.mjs with 0 forwarding compactor shims', () => {
    const moved = [
      'enforceCrossoverWireBudget', 'enforcePromotedAdsWireBudget', 'enforceCandidatesWireBudget',
      'enforceCampaignDomainsWireBudget', 'enforceTaxonomyRoomWireBudget'
    ];
    for (const fn of moved) {
      assert.equal(fn in wireBudgetMod, false, `wire-budget.mjs must not keep forwarding shim ${fn}`);
      assert.equal(typeof compactorsMod[fn], 'function', `wire-budget-compactors.mjs must export ${fn}`);
    }

    assert.equal(parseBoundedPaginationInt(null, { min: 1, max: 50, fallback: 25 }), 25);
    assert.equal(parseBoundedPaginationInt('   ', { min: 1, max: 50, fallback: 25 }), 25);
    assert.equal(parseBoundedPaginationInt('1e309', { min: 1, max: 50, fallback: 25 }), 25);
    assert.equal(parseBoundedPaginationInt('999999999999999999999', { min: 1, max: 50, fallback: 25 }), 50);
    assert.equal(parseBoundedPaginationInt('-5', { min: 0, max: 50, fallback: 0 }), 0);
    assert.equal(parseBoundedPaginationInt('12.9', { min: 1, max: 50, fallback: 25 }), 12);

    assert.equal(truncateText('short', 10), 'short');
    assert.equal(truncateText('hello world', 6), 'hello\u2026');
    assert.equal(truncateText('abcdef', 1), 'a');
    assert.equal(truncateText(null, 5), null);
  });
});

describe('242.3 — Overview Lockstep-Wipe Fix & projectWireNewbornRun Final Hard Byte-Cap Fallback', () => {
  it('independentListPaths trims non-empty sibling independently without wiping when the other array is empty', async () => {
    const bigItems = Array.from({ length: 60 }, (_, i) => ({ id: i, text: FAT }));
    const resA = enforceArrayWireBudget(
      { ok: true, empty_sibling: [], full_sibling: bigItems },
      { maxBytes: 12_000, independentListPaths: ['empty_sibling', 'full_sibling'] }
    );
    assert.ok(measureUtf8JsonBytes(resA) < 12_000);
    assert.deepEqual(resA.empty_sibling, []);
    assert.ok(resA.full_sibling.length > 0 && resA.full_sibling.length < 60, 'Empty sibling must never wipe full sibling');

    const resB = enforceArrayWireBudget(
      { ok: true, full_sibling: bigItems, empty_sibling: [] },
      { maxBytes: 12_000, independentListPaths: ['full_sibling', 'empty_sibling'] }
    );
    assert.ok(measureUtf8JsonBytes(resB) < 12_000);
    assert.ok(resB.full_sibling.length > 0 && resB.full_sibling.length < 60);

    // Real getNewbornOverview: empty crossover_highlights MUST NOT wipe 12 bloated recent_runs
    const runsSql = createMockSql((q) => {
      if (/FROM newborn_runs/i.test(q)) {
        return Array.from({ length: 12 }, (_, i) => ({
          id: 500 + i, workspace_id: 1, status: 'completed',
          seed_queries: Array.from({ length: 50 }, (_, j) => `kw_${j}_${'a'.repeat(80)}`),
          extra_blob: 'R'.repeat(8000),
          progress_detail: 'D'.repeat(2000)
        }));
      }
      if (/total_candidates/i.test(q)) return [{ total_candidates: 321, golden_pins_count: 42 }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_newborn_cadence_days: 10 }];
      return [];
    });
    const ovRuns = await getNewbornOverview(runsSql, {}, { workspaceId: 1, includeHighlights: true });
    assert.ok(measureUtf8JsonBytes(ovRuns) < WIRE_BUDGET_BYTES, 'Overview with bloated runs must stay < 65 KiB');
    assert.equal(ovRuns.counts.total_candidates, 321);
    assert.deepEqual(ovRuns.crossover_highlights, []);
    assert.ok(ovRuns.recent_runs.length > 0, 'Empty crossover_highlights must NOT wipe recent_runs');

    // Real getNewbornOverview: empty recent_runs MUST NOT wipe bloated crossover_highlights
    const hlSql = createMockSql((q) => {
      if (/FROM workspace_newborn_pins wnp/i.test(q) && /visual_annotations/i.test(q)) {
        return Array.from({ length: 15 }, (_, i) => ({
          pin_id: `9000000000${String(i).padStart(2, '0')}`,
          title: `Highlight Pin ${i}`,
          board_name: `Board ${i} ${'B'.repeat(400)}`,
          is_golden_pin: true, is_linkless: false, golden_score: 90, repin_count: 5000 - i, save_count: 1000,
          repin_per_day: 25,
          visual_annotations: Array.from({ length: 4 }, (_, j) => ({
            name: `tag_${i}_${j}_${'T'.repeat(500)}`,
            url: `https://www.pinterest.com/ideas/tag-${i}-${j}/${900000 + i * 10 + j}/`
          }))
        }));
      }
      if (/total_candidates/i.test(q)) return [{ total_candidates: 444, golden_pins_count: 15 }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_newborn_cadence_days: 10 }];
      return [];
    });
    const ovHl = await getNewbornOverview(hlSql, {}, { workspaceId: 1, includeHighlights: true });
    assert.ok(measureUtf8JsonBytes(ovHl) < WIRE_BUDGET_BYTES, 'Overview with bloated highlights must stay < 65 KiB');
    assert.equal(ovHl.counts.total_candidates, 444);
    assert.deepEqual(ovHl.recent_runs, []);
    assert.ok(ovHl.crossover_highlights.length > 0, 'Empty recent_runs must NOT wipe crossover_highlights');
  });

  it('enforces final hard byte-cap fallback in projectWireNewbornRun & GET /api/newborn/runs/:id', async () => {
    const giantRow = {
      id: 77, workspace_id: 1, run_type: 'discovery', status: 'completed', execution_mode: 'fleet',
      progress_stage: 'S'.repeat(20_000),
      progress_detail: 'P'.repeat(20_000),
      error_message: 'E'.repeat(20_000),
      surfaces_used: ['U'.repeat(40_000), 'search'],
      github_run_url: `https://github.com/org/repo/actions/runs/${'9'.repeat(20_000)}`,
      seed_queries: Array.from({ length: 400 }, (_, i) => `seed_${i}_${'k'.repeat(120)}`),
      unexpected_huge_column: 'X'.repeat(90_000),
      telemetry: { huge: 'Y'.repeat(50_000) }
    };
    const capped = projectWireNewbornRun(giantRow);
    assert.ok(measureUtf8JsonBytes(capped) < WIRE_BUDGET_BYTES, `Expected < 65 KiB, got ${measureUtf8JsonBytes(capped)} B`);
    assert.equal(capped.id, 77);
    assert.equal(capped.keywords_count, 400);
    assert.equal(capped.seed_queries_truncated, true);
    assert.equal(capped.wire_truncated, true);
    assert.equal('unexpected_huge_column' in capped, false);

    const tight = projectWireNewbornRun(giantRow, { maxBytes: 2048 });
    assert.ok(measureUtf8JsonBytes(tight) < 2048, `Expected < 2048 B, got ${measureUtf8JsonBytes(tight)} B`);

    const sql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (q.includes('FROM newborn_runs') && q.includes('WHERE id =')) return [giantRow];
      return [];
    });
    const app = await createPooledTestApp({ sql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/newborn/runs/77?refresh=1', headers: makeWsHeaders(1) });
      assert.equal(res.statusCode, 200);
      assert.ok(Buffer.byteLength(res.body, 'utf8') < WIRE_BUDGET_BYTES);
      assert.equal(res.json().run.id, 77);
      assert.equal(res.json().run.wire_truncated, true);
    } finally {
      await app.close();
    }
  });
});

describe('242.4 — Tier-1 < 65 KiB Wire Caps Across All 5 Uncapped + 3 Paginated (maxLimit:500) Routes', () => {
  it('caps GET /api/keywords/promoted, :keywordId/newborn, /displaced, /expansions & /pins/:pin_id/related-pins < 65 KiB preserving totals & schemas', async () => {
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();

    const promoRows = Array.from({ length: 120 }, (_, i) => ({
      workspace_id: 1, keyword_id: 12, creative_key: `ck_${i}`, ad_identity_key: `ak_${i}`,
      pin_id: `9000000001${String(i).padStart(4, '0')}`,
      title: `Promoted Ad ${i} ${FAT}`, advertiser_name: `Adv ${i} ${'A'.repeat(200)}`,
      domain: `ad-${i}.example.com`, clean_domain: `ad-${i}.example.com`,
      destination_url: `https://ad-${i}.example.com/item/${i}`,
      image_url: `https://i.pinimg.com/736x/aa/${i}.jpg`,
      is_active_latest: i < 80, ad_seen_count: 5, metadata: { blob: FAT }
    }));
    const kwNewbornRows = Array.from({ length: 120 }, (_, i) => ({
      workspace_id: 1, pin_id: `9000000002${String(i).padStart(4, '0')}`, stage: 'discovered',
      title: `Newborn ${i} ${FAT}`, description: FAT, board_name: `Board ${i} ${'B'.repeat(200)}`,
      save_count: 400 + i, repin_count: 80 + i, age_days: 5, daily_save_velocity: 12,
      visual_annotations: Array.from({ length: 12 }, (_, j) => `ann_${i}_${j}_${'v'.repeat(40)}`),
      discovered_surfaces: ['search', 'home_feed', 'ideas_feeds', 'fresh_boards', 'serp_dual_capture'],
      metadata: { blob: FAT }
    }));
    const displacedRows = Array.from({ length: 150 }, (_, i) => ({
      vault_kind: 'resolved', keyword_id: 12, pin_id: `9000000003${String(i).padStart(4, '0')}`,
      title: `Displaced ${i} ${FAT}`, domain: `disp-${i}.example.com`,
      destination_url: `https://disp-${i}.example.com/p/${i}`,
      image_url: `https://i.pinimg.com/736x/bb/${i}.jpg`,
      board_name: `DispBoard ${i} ${'D'.repeat(200)}`, seo_alt_text: FAT,
      last_known_rank: i + 1, save_count: 500 + i, daily_save_velocity: 6.5,
      annotations: Array.from({ length: 10 }, (_, j) => `tag_${i}_${j}_${'t'.repeat(30)}`),
      metadata: { blob: FAT }
    }));
    const expansionRows = Array.from({ length: 150 }, (_, i) => ({
      id: i + 1, workspace_id: 1, seed_term: `seed ${FAT.slice(0, 300)}`,
      expanded_term: `expanded ${i} ${FAT}`, display_label: `Label ${i} ${FAT}`,
      source_type: 'typeahead', routing_status: 'suggested', expansion_score: 90 - i * 0.1,
      metadata: { blob: FAT }
    }));
    const relatedNodes = Array.from({ length: 150 }, (_, i) => ({
      seed_pin_id: '900000000012', candidate_pin_id: `9000000004${String(i).padStart(4, '0')}`,
      title: `Related ${i} ${FAT}`, ocr_text: FAT, domain: `rel-${i}.example.com`,
      destination_url: `https://rel-${i}.example.com/r/${i}`,
      image_url: `https://i.pinimg.com/736x/cc/${i}.jpg`,
      save_count: 300 + i, repin_count: 50, daily_save_velocity: 8.5, age_days: 12,
      tracked_campaigns: Array.from({ length: 8 }, (_, j) => ({ folder_id: j + 1, name: `Camp ${j} ${'C'.repeat(80)}` }))
    }));

    const sql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords/i.test(q) && /WHERE id =/i.test(q)) return [{ id: 12, keyword: 'boho rug' }];
      if (/FROM keyword_serp_promoted_pins/i.test(q)) return promoRows;
      if (/PERCENTILE_CONT\(0\.5\)/i.test(q) && /agg_wnp/i.test(q)) {
        return [{ total: 120, win_all: 120, stage_discovered: 120, median_saves: 450, watchlisted_count: 0, promoted_count: 0 }];
      }
      if (/FROM paged_wnp wnp/i.test(q)) return kwNewbornRows;
      if (/COUNT\(\*\)::int AS total/i.test(q) && /displaced_union/i.test(q)) return [{ total: 150, resolved_total: 150, unresolved_total: 0 }];
      if (/'resolved'::text AS vault_kind/i.test(q)) return displacedRows;
      if (/FROM keyword_expansions/i.test(q)) return expansionRows;
      if (/FROM candidate_graph_nodes cgn/i.test(q) && /filtered_outgoing/i.test(q)) {
        return [{
          seed_count: 1, has_crawled: true, seed_status: 'crawled', ws_last_crawled_at: '2026-12-26T00:00:00.000Z',
          total_related_pins: 150, filtered_total: 150, live_fresh_30d_count: 90,
          linked_count: 150, linkless_count: 0, unique_domains_count: 150, tracked_count: 0,
          top_saves: 500, top_velocity: 8.5, nodes_json: relatedNodes, reverse_edges_json: []
        }];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, pin_graph_rules: { engine_mode: 'seo_pure' } }];
      return [];
    });

    const app = await createPooledTestApp({ sql });
    try {
      const h = makeWsHeaders(1);

      const rPromo = await app.inject({ method: 'GET', url: '/api/keywords/promoted?keyword_id=12&limit=250', headers: h });
      assert.equal(rPromo.statusCode, 200);
      assert.ok(Buffer.byteLength(rPromo.body, 'utf8') < WIRE_BUDGET_BYTES, 'GET /api/keywords/promoted must stay < 65 KiB');
      assert.deepEqual([rPromo.json().total, rPromo.json().active_count], [120, 80]);
      assert.ok(rPromo.json().promoted_pins.length > 0 && rPromo.json().promoted_pins.length < 120);

      const rNb = await app.inject({ method: 'GET', url: '/api/keywords/12/newborn?limit=500', headers: h });
      assert.equal(rNb.statusCode, 200);
      assert.ok(Buffer.byteLength(rNb.body, 'utf8') < WIRE_BUDGET_BYTES, 'GET /api/keywords/:keywordId/newborn must stay < 65 KiB');
      const bNb = rNb.json();
      assert.equal(bNb.total, 120);
      assert.equal(bNb.summary.total_pins, 120);
      assert.ok(bNb.pins.length > 0 && bNb.pins.length === bNb.items.length);

      const rDisp = await app.inject({ method: 'GET', url: '/api/keywords/displaced?keyword_id=12&limit=500&refresh=true', headers: h });
      assert.equal(rDisp.statusCode, 200);
      assert.ok(Buffer.byteLength(rDisp.body, 'utf8') < WIRE_BUDGET_BYTES, 'GET /api/keywords/displaced must stay < 65 KiB');
      const bDisp = rDisp.json();
      assert.deepEqual([bDisp.total, bDisp.all_total, bDisp.resolved_total, bDisp.limit], [150, 150, 150, 500]);
      assert.ok(bDisp.pins.length > 0 && bDisp.pins.length < 150);

      const rExp = await app.inject({ method: 'GET', url: '/api/keywords/expansions?limit=500', headers: h });
      assert.equal(rExp.statusCode, 200);
      assert.ok(Buffer.byteLength(rExp.body, 'utf8') < WIRE_BUDGET_BYTES, 'GET /api/keywords/expansions must stay < 65 KiB');
      const bExp = rExp.json();
      assert.equal(bExp.count, 150);
      assert.ok(bExp.expansions.length > 0 && bExp.expansions.length === bExp.items.length);

      const rRel = await app.inject({ method: 'GET', url: '/api/pins/900000000012/related-pins?limit=500', headers: h });
      assert.equal(rRel.statusCode, 200);
      assert.ok(Buffer.byteLength(rRel.body, 'utf8') < WIRE_BUDGET_BYTES, 'GET /api/pins/:pin_id/related-pins must stay < 65 KiB');
      const bRel = rRel.json();
      assert.equal(bRel.total_related_pins, 150);
      assert.equal(bRel.filtered_total, 150);
      assert.ok(bRel.nodes.length > 0 && bRel.nodes.length === bRel.related_pins.length);
    } finally {
      await app.close();
    }
  });

  it('caps GET /api/newborn/clusters, GET+POST /api/newborn/launchpad & GET /api/newborn/idea-intelligence < 65 KiB', async () => {
    resetPinterestCircuitBreakerForTest();
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();

    const bloatedClusters = Array.from({ length: 80 }, (_, i) => ({
      id: i + 1, workspace_id: 1, folder_id: null, seed_keyword: `cluster ${i} ${FAT}`,
      country: 'US', l1_interest: 'all', include_terms: FAT, exclude_terms: FAT,
      keyword_count: 300, enriched_count: 150, verified_count: 90, status: 'ready',
      metadata: { remaining_unenriched_count: 150, giant_dump: FAT }
    }));
    const bloatedTrends = Array.from({ length: 100 }, (_, i) => ({
      term: `trend ${i} ${FAT}`, keyword: `trend ${i} ${FAT}`,
      weekly_change: 45, monthly_change: 120, description: FAT,
      top_pins: Array.from({ length: 5 }, (_, j) => ({ id: `90000000${i}${j}`, title: FAT })),
      time_series: Array.from({ length: 52 }, (_, w) => ({ date: `2026-01-${w}`, normalized_value: w }))
    }));

    const sql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (q.includes('FROM newborn_keyword_clusters nkc')) return bloatedClusters;
      if (q.includes('FROM trends_cache') && vals.includes('launchpad_trends')) {
        return [{ payload: { trends: bloatedTrends, fetched_limit: 100, fetched_at: '2026-12-26T00:00:00.000Z' }, expires_at: '2099-01-01T00:00:00.000Z' }];
      }
      if (q.includes('FROM workspace_settings')) return [{ workspace_id: 1, guest_only_discovery: true }];
      return [];
    });

    const app = await createPooledTestApp({ sql });
    try {
      const h = makeWsHeaders(1);

      const rCl = await app.inject({ method: 'GET', url: '/api/newborn/clusters?limit=100&refresh=true', headers: h });
      assert.equal(rCl.statusCode, 200);
      assert.ok(Buffer.byteLength(rCl.body, 'utf8') < WIRE_BUDGET_BYTES, 'GET /api/newborn/clusters must stay < 65 KiB');
      assert.ok(rCl.json().clusters.length > 0);

      const rLpGet = await app.inject({ method: 'GET', url: '/api/newborn/launchpad?limit=100', headers: h });
      assert.equal(rLpGet.statusCode, 200);
      assert.ok(Buffer.byteLength(rLpGet.body, 'utf8') < WIRE_BUDGET_BYTES, 'GET /api/newborn/launchpad must stay < 65 KiB');
      assert.equal(rLpGet.json().cached_total, 100);
      assert.ok(rLpGet.json().trends.length > 0, 'Empty recent_seeds/popular_terms must NOT wipe launchpad trends');

      const hugeTrendsApiPayload = {
        trends: bloatedTrends.map((t, i) => ({
          term: `live trend ${i} ${'L'.repeat(900)}`,
          percent_change_weekly: 40, percent_change_monthly: 100,
          time_series: Array.from({ length: 40 }, (_, w) => ({ date: `2026-W${w}`, normalized_value: w }))
        }))
      };
      const hugeIdeaHtml = `<!doctype html><html><body><script id="__PWS_INITIAL_PROPS__" type="application/json">${JSON.stringify({
        initialReduxState: {
          resources: {
            InterestResource: {
              'k=1': {
                data: {
                  id: '912345678', name: 'Boho Decor', canonical_url: '/ideas/boho-decor/912345678/',
                  klp_search_count: 55000,
                  breadcrumbs: Array.from({ length: 10 }, (_, i) => ({ name: `Crumb ${i}`, url: `/ideas/c${i}/${i}/` })),
                  related_interests: Array.from({ length: 300 }, (_, i) => ({
                    id: String(800000 + i), name: `Related Interest ${i} ${'R'.repeat(250)}`, url: `/ideas/rel-${i}/${800000 + i}/`
                  }))
                }
              }
            }
          }
        }
      })}</script></body></html>`;

      await withMockedGlobalFetch(async (url) => {
        const u = String(url);
        if (u.includes('trends.pinterest.com')) return okJson(hugeTrendsApiPayload);
        if (u.includes('/ideas/')) return new Response(hugeIdeaHtml, { status: 200, headers: { 'content-type': 'text/html' } });
        return okJson({ resource_response: { data: { results: [] } } });
      }, async () => {
        const rLpPost = await app.inject({ method: 'POST', url: '/api/newborn/launchpad', headers: h, payload: JSON.stringify({ country: 'US', limit: 100 }) });
        assert.equal(rLpPost.statusCode, 200);
        assert.ok(Buffer.byteLength(rLpPost.body, 'utf8') < WIRE_BUDGET_BYTES, 'POST /api/newborn/launchpad must stay < 65 KiB');
        assert.ok(Array.isArray(rLpPost.json().trends));

        const rIdea = await app.inject({ method: 'GET', url: '/api/newborn/idea-intelligence?q=boho+decor&country=US', headers: h });
        assert.equal(rIdea.statusCode, 200);
        assert.ok(Buffer.byteLength(rIdea.body, 'utf8') < WIRE_BUDGET_BYTES, 'GET /api/newborn/idea-intelligence must stay < 65 KiB');
        assert.equal(rIdea.json().success, true);
      });

      // Direct compactor check for idea-intelligence with >100 KiB related_interests & empty ideas_pivots
      const rawIdea = {
        success: true, found: true, term: 'boho decor', internal_search_count: 55000,
        seo_breadcrumbs: ['Home Decor'],
        ideas_pivots: [],
        related_interests: Array.from({ length: 300 }, (_, i) => ({ id: String(800000 + i), name: `Rel ${i} ${'Q'.repeat(300)}`, url: `/ideas/r-${i}/${i}/`, metadata: { extra: FAT } }))
      };
      assert.ok(measureUtf8JsonBytes(rawIdea) > 100 * 1024);
      const cappedIdea = compactorsMod.enforceIdeaIntelligenceWireBudget(rawIdea);
      assert.ok(measureUtf8JsonBytes(cappedIdea) < WIRE_BUDGET_BYTES);
      assert.equal(cappedIdea.internal_search_count, 55000);
      assert.ok(cappedIdea.related_interests.length > 0, 'Empty ideas_pivots must NOT wipe related_interests');
    } finally {
      await app.close();
    }
  });

  it('preserves full_name on ideas_pivots and key on related_interests across shallow & deep Idea Page compaction (< 65 KiB)', () => {
    const shallowIdea = {
      success: true, found: true, term: 'boho bedroom', internal_search_count: 42000, seo_breadcrumbs: ['Home Decor'],
      ideas_pivots: [{ id: '700001', label: '', full_name: `boho bedroom pivot 0 ${'P'.repeat(140)}`, url: '/ideas/p0/700001/', metadata: { d: 'M'.repeat(70_000) } }],
      related_interests: [{ id: '800001', name: 'Boho Related 0', key: `interest_key_0_${'K'.repeat(140)}`, url: '/ideas/r0/800001/' }]
    };
    const shallowOut = compactorsMod.enforceIdeaIntelligenceWireBudget(shallowIdea);
    assert.ok(measureUtf8JsonBytes(shallowIdea) > WIRE_BUDGET_BYTES && measureUtf8JsonBytes(shallowOut) < WIRE_BUDGET_BYTES);
    assert.equal(shallowOut.ideas_pivots[0].full_name.length, 100);
    assert.equal(shallowOut.related_interests[0].key.length, 100);

    const deepIdea = {
      success: true, found: true, term: 'boho bedroom', internal_search_count: 42000, seo_breadcrumbs: ['Home Decor'],
      top_pins: Array.from({ length: 6 }, (_, i) => ({ id: String(900000 + i), blob: FAT })),
      ideas_pivots: Array.from({ length: 260 }, (_, i) => ({
        id: String(700000 + i), label: '', full_name: `boho bedroom pivot ${i}`,
        url: `/ideas/boho-bedroom-pivot-${i}/${700000 + i}/`, raw_blob: 'D'.repeat(220)
      })),
      related_interests: Array.from({ length: 260 }, (_, i) => ({
        id: String(800000 + i), name: `Boho Related ${i}`, key: `interest_key_${i}`,
        url: `/ideas/rel-${i}/${800000 + i}/`, raw_blob: 'R'.repeat(220)
      }))
    };
    assert.ok(measureUtf8JsonBytes(deepIdea) > WIRE_BUDGET_BYTES);
    const capped = compactorsMod.enforceIdeaIntelligenceWireBudget(deepIdea);
    assert.ok(measureUtf8JsonBytes(capped) < WIRE_BUDGET_BYTES, 'Deep-compacted Idea Page payload must stay < 65 KiB');
    assert.equal('top_pins' in capped, false, 'Deep compaction step must execute when shallow step remains >= 65 KiB');
    assert.ok(capped.ideas_pivots.length > 0 && capped.related_interests.length > 0);
    assert.ok(capped.ideas_pivots.every((p) => !('raw_blob' in p) && typeof p.full_name === 'string' && p.full_name.startsWith('boho bedroom pivot ')));
    assert.ok(capped.related_interests.every((r) => !('raw_blob' in r) && typeof r.key === 'string' && r.key.startsWith('interest_key_')));
  });
});
