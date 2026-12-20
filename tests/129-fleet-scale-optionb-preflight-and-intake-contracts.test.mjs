/**
 * tests/129-fleet-scale-optionb-preflight-and-intake-contracts.test.mjs
 *
 * V6 Master Remediation Regression Suite 2 (`<= 450 NL`, 0 node:fs, 0 external network):
 * 1. Option B surface retirement + silent legacy `extraction_targets.related_pins` strip,
 *    P0-3 Mode 3 dynamic shards (`1kw -> 7`, `3kw -> 20`), P1-5 `board_more_ideas` `+ 2` headroom & 2-empty-page exit.
 * 2. P0-4 4-kw chunked checkpointing (`executeHarvestChunks`), chunk-0 gating, cross-chunk dedupe,
 *    `500`-item SQL batching, and `150m` soft wall-clock budget -> shard `partial_timeout` -> `newborn_runs.status = 'partial'`.
 * 3. P1-7 `< 65 KiB` wire caps at 500 keywords across intake + discover + runs + overview.
 * 4. P1-9/P1-11 pre-TX 0-surface `400 NO_DISCOVERY_SURFACES_ENABLED` + strict boolean parsing,
 *    P1-10 `409 FOLDER_NAME_EXISTS` preserving `existing_folder`, P1-13 `guest_only_discovery` & Tier-2B `workspaceId`,
 *    P2-5 override-only `serp_top_n`, P2-6 `capsule_mode` precedence, and KW-2/KW-4/KW-7/01:17 UTC schedule.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { SURFACES_CATALOG } from '../src/modules/newborn/settings-catalogs.mjs';
import { DEFAULT_NEWBORN_SETTINGS, normalizeNewbornSettings } from '../src/modules/newborn/settings-defaults.mjs';
import { DEFAULT_WORKSPACE_SETTINGS, normalizeExtractionTargets } from '../src/modules/workspaces/settings-helpers.mjs';
import { buildHuntOverridesFromBody } from '../src/routes/newborn-hunt-overrides.mjs';
import { planNewbornFleetShards } from '../src/modules/newborn/fleet-work-units.mjs';
import { foldWorkspaceTargetsIntoFleetOverrides } from '../src/modules/newborn/fleet-work-unit-builders.mjs';
import { validateNewbornPreflightSurfaces } from '../src/modules/newborn/preflight-surfaces.mjs';
import { projectWireNewbornRun } from '../src/modules/newborn/run-queue-wire.mjs';
import { harvestBoardMoreIdeasSurface } from '../src/modules/newborn/surface-boards.mjs';
import { executeHarvestChunks } from '../src/modules/newborn/harvester-chunk-executor.mjs';
import { filterKnownAndDiscardedCandidates } from '../src/modules/newborn/harvester-db.mjs';
import { runDiscoverySurfacePaths } from '../src/modules/newborn/harvester-surfaces.mjs';
import { consolidateNewbornDbRun } from '../scripts/lib/newborn-fleet-consolidate-helpers.mjs';
import { buildIntakeSurfaceOverrides } from '../src/modules/keywords/intake-helpers.mjs';
import { prepareModularKeywordIntake } from '../src/modules/keywords/intake-prepare.mjs';
import { formatIntakeWireResponse } from '../src/modules/keywords/intake-wire.mjs';
import { tripPinterestCircuitBreaker } from '../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../src/http/circuit-breaker-guard.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const AUTH_HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const GH_ENV = { GITHUB_TOKEN: 'ghp_test_129', GITHUB_REPOSITORY: 'owner/repo' };

describe('129.1 — Option B Retirement, P0-3 Mode 3 Shards & P1-5 Board More Ideas Headroom/Early Exit', () => {
  it('retires related_pin_snowball/related_pins, scales Mode 3 dynamically (1kw->7, 3kw->20) & enforces +2 board headroom + 2 empty-page exit', async () => {
    assert.equal(SURFACES_CATALOG.some((s) => s.id === 'related_pin_snowball'), false);
    assert.equal('related_pin_snowball' in DEFAULT_NEWBORN_SETTINGS.discovery.surfaces, false);
    assert.equal('snowball' in DEFAULT_NEWBORN_SETTINGS.discovery, false);
    assert.equal('related_pins' in DEFAULT_WORKSPACE_SETTINGS.extraction_targets, false);
    const stripped = normalizeExtractionTargets({ related_pins: { enabled: true, target_pins: 500 }, search: { enabled: true, target_pins: 400 } });
    assert.deepEqual(['related_pins' in stripped, stripped.search.target_pins], [false, 400]);

    const p1 = planNewbornFleetShards({ keywords: ['ceramic mug'] });
    const p3 = planNewbornFleetShards({ keywords: ['ceramic mug', 'oak shelf', 'linen curtain'] });
    assert.deepEqual([p1.strategy, p1.effectiveShards, p1.units.some((u) => u.type === 'snowball_slice')], ['multi_dimensional', 7, false]);
    assert.deepEqual([p3.strategy, p3.effectiveShards], ['multi_dimensional', 20]);

    // P1-5: default_max_pages = 6 (Math.ceil(100/25) + 2) & aligned buildHuntOverridesFromBody
    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.board_more_ideas.max_pages, 6);
    const ov = buildHuntOverridesFromBody({ paths: { boards: { enabled: true, target_pins_per_board: 100 } } });
    assert.equal(ov.discovery.surfaces.board_more_ideas.max_pages, 6);

    // harvestBoardMoreIdeasSurface breaks early after 2 consecutive empty/duplicate pages
    let pageCalls = 0;
    const dupRouter = {
      canUseAuthSession: true,
      requestJson: async () => {
        pageCalls += 1;
        const pins = pageCalls === 1
          ? [{ id: '910000000001', title: 'Fresh Idea 1', type: 'pin' }]
          : [{ id: '910000000001', title: 'Fresh Idea 1', type: 'pin' }];
        return { ok: true, data: { resource_response: { data: pins, bookmark: `bm_${pageCalls}` } } };
      }
    };
    const boardRes = await harvestBoardMoreIdeasSurface(dupRouter, {
      id: 'b_901', url: '/chef/cozy/', owner_username: 'chef', name: 'Cozy'
    }, { targetPins: 100, pageSize: 25 });
    assert.deepEqual([boardRes.ok, boardRes.pins.length, boardRes.pages_fetched, pageCalls], [true, 1, 3, 3]);
  });
});

describe('129.2 — P0-4 4-kw Chunked Checkpointing, 500-Item SQL Batching & 150m Soft Wall-Clock Budget', () => {
  it('chunks 6 keywords (4+2), gates chunk-0 boards/home_feed, dedupes cross-chunk winners, batches SQL by 500 & rolls partial_timeout -> partial', async () => {
    const nowMs = Date.parse('2026-12-20T12:00:00Z');
    const freshCreated = new Date(nowMs - 3 * 86_400_000).toISOString();
    const seenSearch = [];
    let homeFeedCalls = 0;
    let seedBoardCalls = 0;
    const upsertedPinBatches = [];

    const chunkRouter = {
      canUseAuthSession: true,
      cookieSource: 'workspace:1',
      requestJson: async (url) => {
        const u = String(url);
        if (u.includes('UserHomefeedResource')) { homeFeedCalls += 1; return { ok: true, data: { resource_response: { data: [], bookmark: '-end-' } } }; }
        if (u.includes('BoardContentRecommendationResource') || u.includes('BoardFeedResource')) {
          seedBoardCalls += 1;
          return { ok: true, data: { resource_response: { data: [{ id: '920000000099', type: 'pin', title: 'Board Pin' }], bookmark: '-end-' } } };
        }
        if (u.includes('BaseSearchResource/get')) {
          const q = JSON.parse(new URL(u).searchParams.get('data') || '{}')?.options?.query || '';
          seenSearch.push(q);
          // Shared winning pin 920000000001 across both chunk 0 and chunk 1 + unique per chunk
          const uniqueId = q.endsWith('5') ? '920000000002' : '920000000001';
          return {
            ok: true,
            data: {
              resource_response: {
                data: {
                  results: [
                    { id: '920000000001', type: 'pin', title: 'Shared Winner', created_at: freshCreated, repin_count: 5000, aggregated_pin_data: { aggregated_stats: { saves: 9000 } }, images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/01.jpg' } } },
                    { id: uniqueId, type: 'pin', title: `Pin ${q}`, created_at: freshCreated, repin_count: 4000, aggregated_pin_data: { aggregated_stats: { saves: 7000 } }, images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/02.jpg' } } }
                  ]
                },
                bookmark: '-end-'
              }
            }
          };
        }
        if (u.includes('v3/pins/info')) {
          return { ok: true, data: { data: [{ id: '920000000001', repin_count: 5000, created_at: freshCreated }, { id: '920000000002', repin_count: 4000, created_at: freshCreated }] } };
        }
        if (u.includes('PinResource/get')) {
          const pid = JSON.parse(new URL(u).searchParams.get('data') || '{}')?.options?.id || '920000000001';
          const repins = pid === '920000000099' ? 5 : 5000;
          return { ok: true, data: { resource_response: { data: { id: pid, title: 'Hydrated Winner', created_at: freshCreated, repin_count: repins, aggregated_pin_data: { aggregated_stats: { saves: repins * 2 } }, visual_annotations: ['Decor'] } } } };
        }
        return { ok: true, data: { resource_response: { data: [] } } };
      }
    };

    const claimedBoards = new Set();
    const chunkSql = createMockSql((q, vals) => {
      if (/INSERT INTO newborn_run_work_items/i.test(q)) {
        const raw = vals.map((v) => { const u = v?.value ?? v; return Array.isArray(u) ? u : (typeof u === 'string' && u.startsWith('[') ? JSON.parse(u) : null); }).find(Array.isArray) || [];
        return raw.reduce((acc, row) => { const k = String(row?.item_key || ''); if (k && !claimedBoards.has(k)) { claimedBoards.add(k); acc.push({ item_key: k }); } return acc; }, []);
      }
      if (/INSERT INTO workspace_newborn_pins/i.test(q)) {
        const arr = vals.map((v) => (v && typeof v === 'object' && 'value' in v ? v.value : v)).find(Array.isArray) || [];
        upsertedPinBatches.push(arr.map((r) => r.pin_id));
        return arr.map((r) => ({ pin_id: r.pin_id, was_inserted: true }));
      }
      return [];
    });

    const settings = normalizeNewbornSettings({
      qualification: { max_age_days: 30, min_repin_count: 100, min_save_count: 0, resolve_root_pin: false },
      discovery: {
        surfaces: {
          pin_serp_capsules: { enabled: true, max_pages: 1, target_pins: 25 },
          ideas_feeds: { enabled: false },
          fresh_boards: { enabled: false },
          board_feed: { enabled: false },
          board_more_ideas: { enabled: true, max_pages: 1 },
          home_feed: { enabled: true, max_pages: 1, target_pins: 25 }
        }
      }
    });
    const seeds6 = ['kw1', 'kw2', 'kw3', 'kw4', 'kw5', 'kw6'];
    const state = { runIdeaPage: null, cancelledTriggered: false, salvageTriggered: false, budgetExceeded: false, partialTimeout: false, stopReason: null, dbPreHydratedCount: 0, dismissedSkippedCount: 0, alreadyKnownSkippedCount: 0 };
    const execRes = await executeHarvestChunks({
      sql: chunkSql, router: chunkRouter, settings, wsSettings: {}, settingsOverrides: null, options: {},
      wid: 1, runRowId: 501, numericFolderId: null, numericClusterId: null, numericSourceKeywordId: null,
      resolvedRootSeedQuery: 'kw1', runType: 'discovery', leaseMode: 'none', leaseOptions: {},
      cleanSeeds: seeds6, cleanSeedBoards: [{ id: 'sb1', url: '/chef/sb1/', owner_username: 'chef', name: 'SB1' }],
      hasExplicitIntent: true, resolveRootPin: false, isShardMode: true, numericShardIndex: 0,
      nowMs, signal: null, emptyAnnotationRetryEnabled: false, emptyAnnotationRetryDays: 7,
      chunkSize: 4, deadlineMs: nowMs + 600_000, wallClockNow: () => nowMs,
      funnel: { pages_scrolled: 0, scrolled_pins: 0, boards_scanned: 0, matched_repins: 0, verified_winners: 0, db_pre_hydrated: 0, hydrated_pins: 0, dismissed_skipped: 0, already_known_skipped: 0 },
      state, surfacesExecuted: [], surfaceDiagnostics: {}, discoveredCapsules: new Set(), discoveredTrends: [],
      freshBoardsDiscovered: [], reportProgress: async () => {}, onAutoPromotePins: null
    });

    assert.deepEqual([execRes.persistedSummary.chunksTotal, execRes.persistedSummary.chunksExecuted, execRes.persistedSummary.keywordsCompleted], [2, 2, 6]);
    assert.equal(homeFeedCalls, 1, 'home_feed must execute strictly on chunkIndex === 0');
    assert.equal(seedBoardCalls, 1, 'explicit cleanSeedBoards must execute strictly on chunkIndex === 0');
    assert.equal(execRes.persistedSummary.qualifiedCount, 2, 'Cross-chunk duplicate winner pin_id 920000000001 must deduplicate');
    assert.equal(upsertedPinBatches.length, 2, 'Each chunk checkpoints winners immediately to PG16');

    // Soft wall-clock budget stops before chunk 1 with partialTimeout=true & stopReason='worker_wall_clock_budget'
    let tick = nowMs;
    const budgetState = { runIdeaPage: null, cancelledTriggered: false, salvageTriggered: false, budgetExceeded: false, partialTimeout: false, stopReason: null, dbPreHydratedCount: 0, dismissedSkippedCount: 0, alreadyKnownSkippedCount: 0 };
    const budgetRes = await executeHarvestChunks({
      sql: chunkSql, router: chunkRouter, settings, wsSettings: {}, settingsOverrides: null, options: {},
      wid: 1, runRowId: 502, numericFolderId: null, numericClusterId: null, numericSourceKeywordId: null,
      resolvedRootSeedQuery: 'kw1', runType: 'discovery', leaseMode: 'none', leaseOptions: {},
      cleanSeeds: seeds6, cleanSeedBoards: [], hasExplicitIntent: true, resolveRootPin: false,
      isShardMode: true, numericShardIndex: 0, nowMs, signal: null, emptyAnnotationRetryEnabled: false,
      emptyAnnotationRetryDays: 7, chunkSize: 4, deadlineMs: nowMs + 50, wallClockNow: () => { tick += 30; return tick; },
      funnel: { pages_scrolled: 0, scrolled_pins: 0, boards_scanned: 0, matched_repins: 0, verified_winners: 0, db_pre_hydrated: 0, hydrated_pins: 0, dismissed_skipped: 0, already_known_skipped: 0 },
      state: budgetState, surfacesExecuted: [], surfaceDiagnostics: {}, discoveredCapsules: new Set(), discoveredTrends: [],
      freshBoardsDiscovered: [], reportProgress: async () => {}, onAutoPromotePins: null
    });
    assert.deepEqual([budgetState.partialTimeout, budgetState.stopReason, budgetRes.persistedSummary.chunksExecuted < 2], [true, 'worker_wall_clock_budget', true]);

    // 500-item SQL chunking verified on 620 candidate pin IDs
    const batchSizes = [];
    const batchSql = createMockSql((q, vals) => {
      const arr = vals.find(Array.isArray);
      if (arr) batchSizes.push(arr.length);
      return [];
    });
    const ids620 = Array.from({ length: 620 }, (_, i) => String(930000000001 + i));
    await filterKnownAndDiscardedCandidates(batchSql, { pinIds: ids620, workspaceId: 1, folderId: null, candidateMap: new Map(ids620.map((id) => [id, { pin_id: id }])) });
    assert.deepEqual(batchSizes, [500, 120], 'Large SQL pin arrays must chunk strictly at 500 items per query');

    // Stage-2 consolidate rolls shard partial_timeout -> newborn_runs.status = 'partial' (Zero-DDL chk_nr_status safe)
    let updatedRunStatus = null;
    let updatedTelemetry = null;
    const consSql = createMockSql((q, vals) => {
      if (/FROM newborn_runs/i.test(q)) {
        return [{
          id: 502, workspace_id: 1, folder_id: null, run_type: 'discovery', status: 'harvesting',
          shards_total: 2, shards_completed: 2, shards_failed: 0, surfaces_used: ['pin_serp_capsules'],
          telemetry: {
            shards: {
              '0': { status: 'completed', scrolled_pins: 50, keywords_completed: 4, keywords_remaining: 0 },
              '1': { status: 'partial_timeout', stop_reason: 'worker_wall_clock_budget', scrolled_pins: 30, keywords_completed: 2, keywords_remaining: 2 }
            }
          }
        }];
      }
      if (/FROM newborn_run_candidates/i.test(q)) return [{ verified_winners: 4, golden_pins_count: 1, rookie_creators_count: 0, db_net_new_pins: 4 }];
      if (/UPDATE newborn_runs/i.test(q)) {
        updatedRunStatus = vals[0];
        const rawT = vals[8]?.value ?? vals[8];
        updatedTelemetry = typeof rawT === 'string' ? JSON.parse(rawT) : rawT;
        return [];
      }
      return [];
    });
    const consolidated = await consolidateNewbornDbRun(consSql, { runId: 502, requestedWid: 1, nowMs });
    assert.deepEqual([consolidated.consolidatedRun?.status, updatedRunStatus, updatedTelemetry?.stop_reason, updatedTelemetry?.partial_timeout_shards], ['partial', 'partial', 'worker_wall_clock_budget', 1]);
  });
});

describe('129.3 — P1-7 < 65 KiB Wire Caps at 500 Keywords Across Intake, Discover, Runs & Overview', () => {
  it('enforces < 65 KiB on intake wire projection (preserving 500 internal registeredKeywords) and newborn run/overview routes', async () => {
    const kws500 = Array.from({ length: 500 }, (_, i) => ({
      id: 1001 + i,
      keyword: `minimalist autumn living room decor trend ${String(i + 1).padStart(3, '0')}`,
      canonical_keyword: `minimalist-autumn-living-room-decor-trend-${String(i + 1).padStart(3, '0')}`,
      category: 'Home Decor',
      target_pin_count: 25
    }));
    const rawRun500 = {
      id: 909, workspace_id: 1, status: 'queued', execution_mode: 'fleet', shards_total: 20,
      seed_queries: kws500.map((k) => k.keyword),
      selected_keywords: kws500.map((k) => k.keyword),
      config_snapshot: { huge_pad: 'x'.repeat(25000), discovery: { surfaces: { pin_serp_capsules: { enabled: true } } } },
      telemetry: { shards: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [String(i), { log: 'y'.repeat(1500) }])), stop_reason: null }
    };

    const projectedRun = projectWireNewbornRun(rawRun500);
    const runBytes = Buffer.byteLength(JSON.stringify(projectedRun), 'utf8');
    assert.ok(runBytes < 65 * 1024, `projectWireNewbornRun exceeded 65 KiB: ${runBytes} B`);
    assert.deepEqual([
      'selected_keywords' in projectedRun,
      'config_snapshot' in projectedRun,
      'shards' in (projectedRun.telemetry || {}),
      projectedRun.seed_queries.length,
      projectedRun.keywords_count,
      projectedRun.seed_queries_truncated
    ], [false, false, false, 20, 500, true]);

    const wireIntake = formatIntakeWireResponse({
      success: true, workspace_id: 1, folder_id: 10, keywords: kws500,
      serp_results: [{ dispatched: true, execution_mode: 'fleet', keywords: kws500.map((k) => k.keyword) }],
      newborn_run: { queued: true, run: rawRun500 }
    }, { registeredKeywords: kws500 });
    const intakeBytes = Buffer.byteLength(JSON.stringify(wireIntake), 'utf8');
    assert.ok(intakeBytes < 65 * 1024, `formatIntakeWireResponse at 500 kw exceeded 65 KiB: ${intakeBytes} B`);
    assert.deepEqual([wireIntake.keywords_count, wireIntake.keyword_ids.length, wireIntake.registeredKeywords.length, wireIntake.serp_results[0].keywords_count, 'keywords' in wireIntake.serp_results[0]], [500, 500, 500, 500, false]);

    // HTTP routes GET /api/newborn/runs, GET /api/newborn/overview & POST /api/newborn/discover (< 65 KiB at 500 kw)
    const runs500Sql = createMockSql((q) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }];
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, execution_mode: 'fleet', extraction_targets: {}, pin_graph_rules: {} }];
      if (/INSERT INTO newborn_runs/i.test(q)) return [rawRun500];
      if (/FROM newborn_runs/i.test(q)) return [rawRun500, { ...rawRun500, id: 910 }];
      return [];
    });
    const app = await createPooledTestApp({ sql: runs500Sql, env: GH_ENV });
    try {
      const rRuns = await app.inject({ method: 'GET', url: '/api/newborn/runs', headers: AUTH_HDR });
      const rOv = await app.inject({ method: 'GET', url: '/api/newborn/overview', headers: AUTH_HDR });
      assert.equal(rRuns.statusCode, 200);
      assert.equal(rOv.statusCode, 200);
      assert.ok(Buffer.byteLength(rRuns.body, 'utf8') < 65 * 1024);
      assert.ok(Buffer.byteLength(rOv.body, 'utf8') < 65 * 1024);
      await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
        const rDisc = await app.inject({
          method: 'POST', url: '/api/newborn/discover', headers: AUTH_HDR,
          payload: JSON.stringify({ seed_keywords: kws500.map((k) => k.keyword), capsule_mode: 'raw_capsule' })
        });
        assert.equal(rDisc.statusCode, 202, rDisc.body);
        assert.ok(Buffer.byteLength(rDisc.body, 'utf8') < 65 * 1024);
      });
    } finally {
      await app.close();
    }
  });
});

describe('129.4 — P1-9/P1-11 Pre-TX 0-Surface 400, P1-10 409, P1-13/P2-5/P2-6 & KW-2/KW-4/01:17 UTC', () => {
  it('parses strict booleans, blocks 0-surface pre-TX, returns 409 FOLDER_NAME_EXISTS, honors guest_only/capsule_mode/topN & KW-2/KW-4/01:17 UTC', async () => {
    // P1-11: strict boolean parsing + no omitted-key synthesis
    const parsedSurf = buildIntakeSurfaceOverrides({ search: 'false', idea_page: '0', boards: false, home_feed: 'off' });
    assert.deepEqual(parsedSurf, {
      pin_serp_capsules: { enabled: false },
      ideas_feeds: { enabled: false },
      fresh_boards: { enabled: false },
      board_more_ideas: { enabled: false },
      board_feed: { enabled: false },
      home_feed: { enabled: false }
    });
    const partialSurf = buildIntakeSurfaceOverrides({ home_feed: true });
    assert.deepEqual(Object.keys(partialSurf), ['home_feed']);

    // validateNewbornPreflightSurfaces rejects 0 surfaces in BOTH auth & guest modes
    for (const hasAuth of [true, false]) {
      const pf = await validateNewbornPreflightSurfaces(null, {
        workspaceId: 1,
        wsSettings: { cookie_health: hasAuth ? 'valid' : 'missing', guest_only_discovery: !hasAuth },
        resolvedCookie: { rawCookie: hasAuth ? '_pinterest_sess=abc; _auth=1' : '', source: hasAuth ? 'ws' : 'none' },
        settingsOverrides: { discovery: { surfaces: parsedSurf } },
        preloadedRow: null
      });
      assert.deepEqual([pf.ok, pf.status, pf.error], [false, 400, 'NO_DISCOVERY_SURFACES_ENABLED']);
    }

    // P1-13: foldWorkspaceTargetsIntoFleetOverrides does NOT freeze implicit guest_only_discovery=false into config_snapshot
    const foldedImplicit = foldWorkspaceTargetsIntoFleetOverrides(null, { guest_only_discovery: false });
    assert.equal(foldedImplicit?.discovery?.guest_only_discovery, undefined);
    const foldedCeiling = foldWorkspaceTargetsIntoFleetOverrides(null, { guest_only_discovery: true });
    assert.equal(foldedCeiling?.discovery?.guest_only_discovery, true);
    const foldedExplicit = foldWorkspaceTargetsIntoFleetOverrides({ discovery: { guest_only_discovery: true } }, { guest_only_discovery: false });
    assert.equal(foldedExplicit?.discovery?.guest_only_discovery, true);

    // P2-5: prepareModularKeywordIntake sets kfiOverrideSerpTopN=null when matching default, non-null on override
    const prepSql = createMockSql((q) => {
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'Existing Camp', serp_top_n: 25, serp_crawl_enabled: true, newborn_crawl_enabled: true, metadata: {} }];
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, execution_mode: 'fleet', extraction_targets: {}, pin_graph_rules: {} }];
      return [];
    });
    const prepInherit = await prepareModularKeywordIntake(prepSql, { workspaceId: 1, folder_id: 10, keywords: ['linen sofa'], serp_top_n: 25, run_serp: false, run_newborn: false, run_expansion: false });
    const prepOverride = await prepareModularKeywordIntake(prepSql, { workspaceId: 1, folder_id: 10, keywords: ['linen sofa'], serp_top_n: 40, run_serp: false, run_newborn: false, run_expansion: false });
    assert.deepEqual([prepInherit.kfiOverrideSerpTopN, prepOverride.kfiOverrideSerpTopN], [null, 40]);

    // P2-6 + P1-13: harvester-surfaces honors settingsOverrides.discovery.capsule_mode over wsSettings + forwards workspaceId to Tier-2B
    const capturedExpTerms = [];
    const surfSql = createMockSql((q, vals) => {
      if (/INSERT INTO keyword_expansions/i.test(q)) {
        for (const v of vals) {
          const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
          capturedExpTerms.push(typeof raw === 'string' ? raw : JSON.stringify(raw));
        }
      }
      return [];
    });
    const surfRouter = {
      canUseAuthSession: false,
      requestJson: async (url) => {
        if (String(url).includes('BaseSearchResource/get')) {
          return {
            ok: true,
            data: {
              resource_response: {
                data: {
                  guides: [{ term: 'velvet', display: 'Velvet' }],
                  results: [{ id: 'e1_guest_token', type: 'pin', title: 'Guest Pin', image_signature: 'abcdef0123456789abcdef0123456789', images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/abcdef0123456789abcdef0123456789.jpg' } } }]
                },
                bookmark: '-end-'
              }
            }
          };
        }
        return { ok: true, data: {} };
      }
    };
    const surfSettings = normalizeNewbornSettings({ discovery: { surfaces: { pin_serp_capsules: { enabled: true, max_pages: 1 }, ideas_feeds: { enabled: false }, fresh_boards: { enabled: false }, board_feed: { enabled: false }, board_more_ideas: { enabled: false }, home_feed: { enabled: false } } } });
    await runDiscoverySurfacePaths({
      sql: surfSql, router: surfRouter, settings: surfSettings, wsSettings: { default_capsule_mode: 'smart_compound' },
      settingsOverrides: { discovery: { capsule_mode: 'raw_capsule' } }, options: {}, wid: 7, numericFolderId: null,
      numericClusterId: null, cleanSeeds: ['sofa'], cleanSeedBoards: [], hasExplicitIntent: true, isShardMode: true,
      numericShardIndex: 0, nowMs: Date.now(), signal: null,
      funnel: { pages_scrolled: 0, scrolled_pins: 0, boards_scanned: 0 }, candidateMap: new Map(), activeQueryPool: new Set(['sofa']),
      discoveredCapsules: new Set(), discoveredTrends: [], freshBoardsDiscovered: [], surfacesExecuted: [],
      ingestCandidate: () => {}, reportProgress: async () => {}, state: { runIdeaPage: null, cancelledTriggered: false, salvageTriggered: false, stopReason: null }
    });
    assert.ok(capturedExpTerms.some((s) => s.includes('velvet') && !s.includes('sofa velvet')), 'P2-6: settingsOverrides.discovery.capsule_mode=raw_capsule must override wsSettings smart_compound');
    assert.ok(surfSql.calls.some((c) => /workspace_id/i.test(c.sql) && c.values.includes(7)), 'P1-13: Tier-2B guest lookup must receive workspaceId=7');

    // HTTP Routes: Pre-TX 0-surface 400 (0 writes), 409 FOLDER_NAME_EXISTS with existing_folder across intake/folders/promote, KW-2 CB & KW-4 direct-mode 409
    let folderInserts = 0;
    let kwInserts = 0;
    const routeSql = createMockSql((q, vals) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }];
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, execution_mode: 'direct', extraction_targets: {}, pin_graph_rules: {} }];
      if (/pg_advisory_xact_lock/i.test(q) || (/FROM keyword_folders\b/i.test(q) && /LOWER\(BTRIM\(name\)\)/i.test(q))) {
        return [{ id: 44, name: 'Autumn Decor', workspace_id: 1 }];
      }
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 45, name: 'Other Camp', workspace_id: 1, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {} }];
      if (/FROM workspace_newborn_pins/i.test(q)) return [{ workspace_id: 1, pin_id: '900000000011', stage: 'discovered', title: 'Pin', metadata: {} }];
      if (/INSERT INTO keyword_folders/i.test(q)) { folderInserts += 1; return [{ id: 99, name: vals[0] }]; }
      if (/INSERT INTO tracked_keywords/i.test(q)) { kwInserts += 1; return [{ id: 99, keyword: 'x' }]; }
      return [];
    });
    const app = await createPooledTestApp({ sql: routeSql, env: GH_ENV });
    try {
      const rZeroSurf = await app.inject({
        method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR,
        payload: JSON.stringify({ keywords: ['linen sofa'], folder_id: 45, run_newborn: true, surfaces: { search: false, idea_page: false, boards: false, home_feed: false } })
      });
      assert.deepEqual([rZeroSurf.statusCode, rZeroSurf.json().error, folderInserts, kwInserts], [400, 'NO_DISCOVERY_SURFACES_ENABLED', 0, 0]);

      const rIntake409 = await app.inject({
        method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR,
        payload: JSON.stringify({ keywords: ['linen sofa'], create_folder: { name: 'autumn decor' }, strict_create: true })
      });
      const rFolderCreate409 = await app.inject({
        method: 'POST', url: '/api/folders', headers: AUTH_HDR,
        payload: JSON.stringify({ name: 'autumn decor' })
      });
      const rFolderRename409 = await app.inject({
        method: 'PATCH', url: '/api/folders/45', headers: AUTH_HDR,
        payload: JSON.stringify({ name: 'autumn decor' })
      });
      const rPromote409 = await app.inject({
        method: 'POST', url: '/api/newborn/promote', headers: AUTH_HDR,
        payload: JSON.stringify({ pin_ids: ['900000000011'], new_folder_name: 'autumn decor', strict_create: true })
      });
      for (const [label, res] of [['intake', rIntake409], ['POST /folders', rFolderCreate409], ['PATCH /folders', rFolderRename409], ['promote', rPromote409]]) {
        assert.equal(res.statusCode, 409, `${label} must return 409, got ${res.statusCode}: ${res.body}`);
        const b = res.json();
        assert.deepEqual([b.code, b.existing_folder?.id, b.existing_folder?.name], ['FOLDER_NAME_EXISTS', 44, 'Autumn Decor'], `${label} must preserve existing_folder`);
      }

      // KW-4: /dispatch-workflow honors workspace execution_mode='direct' (409) & empty campaign (400)
      const rDirect409 = await app.inject({
        method: 'POST', url: '/api/keywords/dispatch-workflow', headers: AUTH_HDR,
        payload: JSON.stringify({ folder_id: 45 })
      });
      assert.deepEqual([rDirect409.statusCode, rDirect409.json().code], [409, 'DIRECT_EXECUTION_MODE_ACTIVE']);
      const rEmpty400 = await app.inject({
        method: 'POST', url: '/api/keywords/dispatch-workflow', headers: AUTH_HDR,
        payload: JSON.stringify({ folder_id: 45, execution_mode: 'fleet' })
      });
      assert.deepEqual([rEmpty400.statusCode, rEmpty400.json().code], [400, 'EMPTY_CAMPAIGN']);

      // KW-2: CB gating on /typeahead, /trends, /related-interests
      resetPinterestCircuitBreakerForTest();
      await tripPinterestCircuitBreaker({}, 'kw2_test', 60, 'www');
      await tripPinterestCircuitBreaker({}, 'kw2_test', 60, 'trends');
      assert.equal((await app.inject({ method: 'GET', url: '/api/keywords/typeahead?q=linen', headers: AUTH_HDR })).statusCode, 429);
      assert.equal((await app.inject({ method: 'GET', url: '/api/keywords/trends?term=linen', headers: AUTH_HDR })).statusCode, 429);
      assert.equal((await app.inject({ method: 'GET', url: '/api/keywords/related-interests?q=linen', headers: AUTH_HDR })).statusCode, 429);
    } finally {
      resetPinterestCircuitBreakerForTest();
      await app.close();
    }

    // KW-5: 01:17 UTC schedule countdown in keywords studio VM
    const kwRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('keywords').code,
      factoryExpr: 'keywordStudio()',
      pathname: '/keywords'
    });
    assert.match(kwRig.appInstance.nightlySyncCountdown, /^Next cycle 01:17 UTC \(in \d+h \d+m\)$/);
  });
});
