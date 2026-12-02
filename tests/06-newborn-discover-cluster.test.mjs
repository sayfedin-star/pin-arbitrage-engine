/**
 * tests/06-newborn-discover-cluster.test.mjs
 *
 * Pure behavioral suite for Newborn Discovery settings, qualification scoring,
 * automation schedule evaluation, surface normalizers & snowball hop preservation,
 * run queue deduplication (canonical nested key ordering) & shutdown drain aborts,
 * non-Cartesian fleet sharding, strict composite-PK workspace_id isolation across
 * all `newborn_candidates` reads/writes (zero `newborn_daily_anchors`), V4 promotions
 * (`campaign_tracked_pins` & `workspace_watchlist`), and keyword cluster builder.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_NEWBORN_SETTINGS,
  normalizeNewbornSettings,
  evaluateAutomationSchedule,
  resolveEffectiveNewbornSettings
} from '../src/modules/newborn/settings.mjs';
import {
  computeCandidateMetrics,
  evaluateCandidateQualification,
  scoreNewbornCandidate
} from '../src/modules/newborn/intelligence.mjs';
import {
  extractPinAnnotationsDetailed,
  parseSmartHuntInput,
  mergeCandidatePinRecords
} from '../src/modules/newborn/surface-normalizers.mjs';
import {
  extractPinsFromRelatedModulesPayload
} from '../src/modules/newborn/surface-social-snowball.mjs';
import {
  resolveTrendsL1InterestId
} from '../src/modules/newborn/surface-trends.mjs';
import {
  applyWorkspaceExtractionTargetsToSettings,
  executeNewbornHarvestPipeline
} from '../src/modules/newborn/harvester.mjs';
import {
  NewbornCookieRouter
} from '../src/modules/newborn/cookie-router.mjs';
import {
  pretriageCandidatesWithPidgets
} from '../src/modules/newborn/surface-hydrators.mjs';
import {
  AimdConcurrencyController,
  globalPinterestCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController
} from '../src/core/pinterest/index.mjs';
import {
  normalizeCandidateForMasterIngest
} from '../src/modules/keywords/campaign-enrollment.mjs';
import {
  prepareBatchIngestionPayload
} from '../src/modules/pins/ingest-normalizer.mjs';
import {
  PinterestCircuitBreaker,
  globalPidgetsCircuitBreaker
} from '../src/core/pinterest/client.mjs';
import {
  LAUNCHPAD_CACHE_KEY,
  resolveLaunchpadCacheKey
} from '../src/modules/newborn/launchpad.mjs';
import {
  deepClonePlain,
  planNewbornFleetShards,
  resolveShardAssignmentForWorker
} from '../src/modules/newborn/fleet-work-units.mjs';
import {
  inflightNewbornRuns,
  inMemoryRunProgressCache,
  activeRunAbortControllers,
  setInMemoryRunProgress,
  NewbornRunQueue,
  newbornBackgroundQueue,
  getInMemoryRunProgress,
  clearNewbornInflightRunsForTest,
  buildNewbornDedupeKey,
  cancelNewbornRun
} from '../src/modules/newborn/run-queue.mjs';
import {
  normalizeClusterTerm,
  hasSeedSemanticOverlap,
  buildTypeaheadExpansionQueries,
  mergeClusterKeywordEntries,
  resolveInterestLookupTarget
} from '../src/modules/newborn/cluster-builder.mjs';
import {
  getNewbornOverview,
  listNewbornCandidates,
  getNewbornCandidateDossier,
  updateNewbornCandidateStage
} from '../src/modules/newborn/queries.mjs';
import {
  promoteNewbornCandidates
} from '../src/modules/newborn/promotions.mjs';
import {
  listFolders,
  getFolder,
  listFolderCreatorsWithDiscovery
} from '../src/modules/keywords/folders-crud.mjs';
import {
  deepMergePlain,
  buildHuntOverridesFromBody,
  computeEstimatedPinBudget,
  resolveExecutionMode
} from '../src/routes/newborn-helpers.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  createMockFetchRouter,
  makeTestApp
} from './helpers/mock-harness.mjs';

describe('06. Newborn Settings, Schedule Evaluation, Qualification & Surfaces', () => {
  it('enforces defaults, max_pin_age_days alias, exact automation schedule due/not-due evaluation, extraction targets, and candidate scoring', () => {
    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.hydration.auto_fetch_accounts, false);

    const normalized = normalizeNewbornSettings({
      qualification: { age_window_preset: '14d', min_repin_count: 25 }
    });
    assert.equal(normalized.qualification.max_age_days, 14);
    assert.equal(normalized.qualification.min_repin_count, 25);

    const aliasNorm = normalizeNewbornSettings({ qualification: { max_pin_age_days: 14 } });
    assert.equal(aliasNorm.qualification.max_age_days, 14);

    // Exact evaluateAutomationSchedule behavioral assertions (due vs not-due)
    const nowRef = new Date('2026-05-01T12:00:00Z');
    const dueSched = evaluateAutomationSchedule({
      automation: {
        auto_track_enabled: true,
        schedule: {
          interval_minutes: 180,
          cooldown_minutes: 30,
          target_window_utc: { start_hour: 0, end_hour: 23 },
          last_discovery_run_at: '2026-05-01T06:00:00Z'
        }
      }
    }, nowRef);
    assert.equal(dueSched.discovery_due, true, 'Stale last_discovery_run_at (6h ago vs 3h interval) must be due');
    assert.equal(dueSched.cooldown_active, false);

    const notDueSched = evaluateAutomationSchedule({
      automation: {
        auto_track_enabled: true,
        schedule: {
          interval_minutes: 180,
          cooldown_minutes: 30,
          target_window_utc: { start_hour: 0, end_hour: 23 },
          last_discovery_run_at: '2026-05-01T11:45:00Z'
        }
      }
    }, nowRef);
    assert.equal(notDueSched.discovery_due, false, 'Recent last_discovery_run_at (15m ago) must not be due');
    assert.equal(notDueSched.cooldown_active, true);

    const disabledSched = evaluateAutomationSchedule({
      automation: { auto_track_enabled: false }
    }, nowRef);
    assert.equal(disabledSched.discovery_due, false);

    const withTargets = applyWorkspaceExtractionTargetsToSettings(normalized, {
      extraction_targets: {
        search: { enabled: true, target_pins: 600 },
        boards: { enabled: true, max_boards: 8, target_pins_per_board: 100 }
      }
    });
    assert.equal(withTargets.discovery.surfaces.pin_serp_capsules.target_pins, 600);
    assert.equal(withTargets.discovery.surfaces.fresh_boards.max_boards_to_expand, 8);
    assert.equal(withTargets.discovery.surfaces.fresh_boards.target_pins_per_board, 100);

    const nowMs = Date.now();
    const candidate = {
      pin_id: '123456789012345678',
      created_at_pinterest: new Date(nowMs - 4 * 86400_000).toISOString(),
      repin_count: 140,
      save_count: 280,
      effective_creator_followers: 1800,
      is_linkless: true,
      upload_provenance: 'SHARE_EXTENSION_IOS',
      is_hydrated: true
    };
    const metrics = computeCandidateMetrics(candidate, nowMs);
    assert.ok(metrics.age_days > 3 && metrics.repin_per_day > 20);
    const evaluated = evaluateCandidateQualification(candidate, normalized, { nowMs });
    assert.equal(evaluated.qualified, true);
    const scored = scoreNewbornCandidate(candidate, normalized, { nowMs });
    assert.ok(scored.golden_score > 0);
  });

  it('parses smart hunt inputs, preserves snowball_hop >= 1, guards prototype pollution in deepMergePlain/deepClonePlain, and computes hunt budgets', () => {
    const parsed = parseSmartHuntInput('https://www.pinterest.com/ideas/fall-outfits/922334455/');
    assert.ok(parsed);

    const mergedHop = mergeCandidatePinRecords(
      { pin_id: '100', snowball_hop: 0, discovered_surfaces: ['pin_serp_capsules'] },
      { pin_id: '100', snowball_hop: 2, discovered_surfaces: ['related_pin_snowball'] }
    );
    assert.equal(mergedHop.snowball_hop, 2, 'Snowball hop >= 1 must not be clobbered to 0');

    const anns = extractPinAnnotationsDetailed({
      pin_join: {
        annotations_with_links: {
          'Fall Outfits': '/ideas/fall-outfits/922334455/',
          'Cozy Sweater': '/ideas/cozy-sweater/922334456/'
        }
      }
    });
    assert.equal(anns.length, 2);

    const snowballPins = extractPinsFromRelatedModulesPayload({
      data: [
        {
          type: 'pin',
          id: '998877665544332211',
          title: 'Snowball Pin',
          repin_count: 65,
          aggregated_pin_data: { aggregated_stats: { saves: 120 } }
        }
      ]
    });
    assert.equal(snowballPins.length, 1);
    assert.equal(resolveTrendsL1InterestId('home-decor'), resolveTrendsL1InterestId('home_decor'));

    assert.equal(LAUNCHPAD_CACHE_KEY, 'newborn_launchpad_cache');
    assert.equal(resolveLaunchpadCacheKey(2), 'newborn_launchpad_cache_ws_2');

    // Prototype pollution guards in deepMergePlain & deepClonePlain
    const pollutedPayload = JSON.parse('{"__proto__":{"pollutedMerge":true},"constructor":{"prototype":{"pollutedCtor":true}},"safe":{"ok":1}}');
    const merged = deepMergePlain({}, pollutedPayload);
    assert.equal(({}).pollutedMerge, undefined);
    assert.equal(({}).pollutedCtor, undefined);
    assert.equal(merged.safe.ok, 1);

    const cloned = deepClonePlain(pollutedPayload);
    assert.equal(Object.prototype.hasOwnProperty.call(cloned, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(cloned, 'constructor'), false);
    assert.equal(cloned.safe.ok, 1);

    const overrides = buildHuntOverridesFromBody({ max_age_days: 14, min_repins: 40 });
    assert.equal(overrides.qualification.max_age_days, 14);
    const budget = computeEstimatedPinBudget({}, 1);
    assert.ok(budget >= 0);
    const execMode = resolveExecutionMode({ requestedMode: 'auto', keywordsCount: 1, estimatedPins: budget });
    assert.ok(['direct', 'fleet'].includes(execMode.mode));
  });
});

describe('06. Newborn Run Queue, Non-Cartesian Fleet Sharding & Cluster Builder', () => {
  it('canonicalizes nested dedupe keys, aborts active runs on drain({ abortOnShutdown: true }), cancels queued runs, and distributes fleet shards without Cartesian duplication', async () => {
    clearNewbornInflightRunsForTest();
    assert.ok(inflightNewbornRuns instanceof Map);
    assert.ok(inMemoryRunProgressCache instanceof Map);
    assert.ok(activeRunAbortControllers instanceof Map);
    assert.ok(newbornBackgroundQueue instanceof NewbornRunQueue);

    const keySeed1 = buildNewbornDedupeKey('discovery', { workspaceId: 1, seedQueries: ['Boho', 'boho'] });
    const keySeed2 = buildNewbornDedupeKey('discovery', { workspaceId: 1, seedQueries: ['boho'] });
    assert.equal(keySeed1, keySeed2);

    const keyA = buildNewbornDedupeKey('discovery', { workspaceId: 1, settingsOverrides: { b: 2, a: { y: 1, x: 2 } } });
    const keyB = buildNewbornDedupeKey('discovery', { workspaceId: 1, settingsOverrides: { a: { x: 2, y: 1 }, b: 2 } });
    const keyC = buildNewbornDedupeKey('discovery', { workspaceId: 1, settingsOverrides: { a: { x: 2, y: 99 }, b: 2 } });
    assert.equal(keyA, keyB, 'Dedupe key must be invariant to nested settingsOverrides key order');
    assert.notEqual(keyA, keyC, 'Dedupe key must change when settingsOverrides values differ');

    // drain({ abortOnShutdown: true }) aborts active run AbortController
    const q = new NewbornRunQueue(1, 5);
    let aborted = false;
    const ac = new AbortController();
    ac.signal.addEventListener('abort', () => { aborted = true; });
    activeRunAbortControllers.set(9001, ac);
    let releaseTask;
    try {
      q.add(async () => new Promise((r) => { releaseTask = r; }), null, { runId: 9001 });
      const drainPromise = q.drain(40, { abortOnShutdown: true });
      setTimeout(() => releaseTask && releaseTask(), 15);
      await drainPromise;
      assert.equal(aborted, true, 'drain({ abortOnShutdown: true }) must abort active run AbortController');
    } finally {
      activeRunAbortControllers.delete(9001);
    }

    setInMemoryRunProgress(777, { id: 777, workspace_id: 2, status: 'queued', execution_mode: 'direct' });
    assert.equal(getInMemoryRunProgress(777).status, 'queued');

    const sql = createMockSql((query) => {
      if (query.includes('SELECT id, workspace_id, run_type')) {
        return [{ id: 777, workspace_id: 2, run_type: 'discovery', status: 'queued', execution_mode: 'direct' }];
      }
      return [];
    });
    const cancelled = await cancelNewbornRun(sql, 777, { workspaceId: 2 });
    assert.equal(cancelled.ok, true);
    assert.equal(getInMemoryRunProgress(777).status, 'cancelled');
    clearNewbornInflightRunsForTest();

    // Non-Cartesian multi-surface sharding
    const plan = planNewbornFleetShards({
      runType: 'discovery',
      keywords: ['pasta', 'soup'],
      requestedShards: 4,
      settingsOverrides: {
        discovery: {
          surfaces: {
            pin_serp_capsules: { enabled: true },
            ideas_feeds: { enabled: true },
            fresh_boards: { enabled: false },
            home_feed: { enabled: false },
            related_pin_snowball: { enabled: false }
          }
        }
      }
    });
    assert.ok(plan.effectiveShards >= 2);
    const assignments = Array.from({ length: plan.effectiveShards }, (_, idx) =>
      resolveShardAssignmentForWorker(plan, idx, plan.effectiveShards)
    );
    const allSerpAssigned = assignments.flatMap((a) => a.surfaceQueries.pin_serp_capsules);
    const allIdeasAssigned = assignments.flatMap((a) => a.surfaceQueries.ideas_feeds);
    assert.deepEqual(allSerpAssigned.sort(), ['pasta', 'soup'], 'Each SERP query must be assigned to exactly one worker');
    assert.deepEqual(allIdeasAssigned.sort(), ['pasta', 'soup'], 'Each Ideas query must be assigned to exactly one worker');

    assert.equal(normalizeClusterTerm('  Easy  Dinner  '), 'easy dinner');
    assert.equal(hasSeedSemanticOverlap('easy chicken dinner', 'chicken dinner'), true);
    assert.ok(buildTypeaheadExpansionQueries('chicken dinner').length >= 1);
    const mergedKw = mergeClusterKeywordEntries(
      [{ keyword: 'chicken dinner', search_volume: 1000 }],
      [{ keyword: 'chicken dinner', search_volume: 1200 }]
    );
    assert.equal(mergedKw.length, 1);
    assert.ok(resolveInterestLookupTarget('chicken dinner'));
  });
});

describe('06. Composite-PK Workspace Isolation & V4 Promotions (Zero newborn_daily_anchors)', () => {
  it('binds workspace_id=2 on EVERY newborn_candidates query across promotions, queries, folders, and pin delete, guards NaN inputs, and executes 0 newborn_daily_anchors queries', async () => {
    // NaN query input guard
    const queryVals = [];
    await listNewbornCandidates(createMockSql((q, vals) => {
      if (/FROM newborn_candidates/i.test(q)) queryVals.push(...vals);
      return [];
    }), { minGoldenScore: 'not-a-number', minRepins: 'NaN', maxAgeDays: 'bad' });
    assert.equal(queryVals.some((v) => typeof v === 'number' && Number.isNaN(v)), false, 'NaN must never be bound into SQL');

    const sql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (q.includes('AS owned') || q.includes('other_workspace_count')) {
        return [{ owned: true, other_workspace_count: 0 }];
      }
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
        return [{ id: 13, workspace_id: 2, name: 'WS2 Cranberry', metadata: {} }];
      }
      if (q.includes('FROM newborn_candidates') && q.includes('pin_id = ANY')) {
        return [{
          pin_id: '91000000000001',
          workspace_id: 2,
          title: 'WS2 Breakout Pin',
          save_count: 180,
          repin_count: 95,
          is_hydrated: true,
          seed_query: 'cranberry sauce',
          visual_annotations: [{ name: 'Cranberry Sauce' }]
        }];
      }
      if (q.includes('FROM newborn_candidates') && q.includes('pin_id =')) {
        return [{
          pin_id: '91000000000001',
          workspace_id: 2,
          title: 'WS2 Breakout Pin',
          stage: 'promoted',
          visual_annotations: []
        }];
      }
      if (q.includes('AS total_candidates')) {
        return [{ total_candidates: 4, golden_pins_count: 2, active_daily_anchors_count: 1 }];
      }
      if (q.includes('FROM campaign_tracked_pins ctp')) {
        return [{ pin_id: '91000000000001', folder_id: 13, is_active: true }];
      }
      if (q.includes('UPDATE newborn_candidates')) {
        return [{ pin_id: '91000000000001', stage: 'discarded' }];
      }
      if (q.includes('FROM keyword_folders f')) {
        return [{ id: 13, workspace_id: 2, name: 'WS2 Cranberry', metadata: {} }];
      }
      return [];
    });

    const eff = await resolveEffectiveNewbornSettings(sql, { workspaceId: 2 });
    assert.ok(eff.settings.discovery);

    // Folder-scoped promotion -> campaign_tracked_pins
    const folderPromo = await promoteNewbornCandidates(sql, {
      pinIds: ['91000000000001'],
      workspaceId: 2,
      destinations: { promote_to_daily_ssot: true, folder_id: 13 }
    });
    assert.equal(folderPromo.ok, true);
    assert.ok(sql.calls.some((c) => c.sql.includes('INSERT INTO campaign_tracked_pins') && c.sql.includes('workspace_id') && c.values.includes(2)));

    // Standalone promotion -> workspace_watchlist
    const standalonePromo = await promoteNewbornCandidates(sql, {
      pinIds: ['91000000000001'],
      workspaceId: 2,
      destinations: { promote_to_daily_ssot: true }
    });
    assert.equal(standalonePromo.ok, true);
    assert.ok(sql.calls.some((c) => c.sql.includes('INSERT INTO workspace_watchlist') && c.sql.includes('workspace_id') && c.values.includes(2)));

    // Overview, Dossier, Stage transition
    await getNewbornOverview(sql, {}, { workspaceId: 2, folderId: 13 });
    const dossier = await getNewbornCandidateDossier(sql, '91000000000001', { workspaceId: 2 });
    assert.equal(dossier.candidate.pin_id, '91000000000001');
    await updateNewbornCandidateStage(sql, ['91000000000001'], 'discarded', { workspaceId: 2 });

    // Folders CRUD newborn_candidates reads
    await listFolders(sql, { workspaceId: 2 });
    await getFolder(sql, 13, { workspaceId: 2 });
    await listFolderCreatorsWithDiscovery(sql, 13, { workspaceId: 2 });

    // DELETE /api/pins/:id via Fastify inject
    const app = makeTestApp({ sql });
    try {
      const delRes = await app.inject({
        method: 'DELETE',
        url: '/api/pins/91000000000001',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
      });
      assert.equal(delRes.statusCode, 200);
    } finally {
      await app.close();
    }

    // Zero runtime queries may reference retired newborn_daily_anchors
    const anchorHits = sql.calls.filter((c) => c.sql.toLowerCase().includes('newborn_daily_anchors'));
    assert.equal(anchorHits.length, 0, `Expected 0 newborn_daily_anchors queries, got ${anchorHits.length}`);

    // Every single query touching newborn_candidates MUST bind workspaceId=2
    const ncCalls = sql.calls.filter((c) => /\bnewborn_candidates\b/i.test(c.sql));
    assert.ok(ncCalls.length >= 8, `Expected >= 8 newborn_candidates queries, got ${ncCalls.length}`);
    assert.equal(
      ncCalls.every((c) => (
        c.sql.includes('WITH pin_workspaces AS')
          ? (c.sql.includes('BOOL_OR(wid =') && c.values.includes(2))
          : (/workspace_id\s*=/i.test(c.sql) && c.values.includes(2))
      )),
      true,
      'Every newborn_candidates query must filter by workspace_id = $param (or ownership CTE BOOL_OR(wid =)) and bind workspaceId=2'
    );
  });
});

describe('06. Harvester UMP Cache Hit, Vault Cookie Health & Pidgets 429 Retry-After', () => {
  it('reuses UMP cache (root_age_verified=true + 14d deep_dna_checked_at) with resolveRootPin=true making 0 redundant PinResource/get calls and refreshing counts via 50-pin Pidgets only', async () => {
    const nowMs = Date.parse('2026-11-20T12:00:00Z');
    const freshCreatedAt = new Date(nowMs - (4 * 86_400_000)).toISOString();
    const freshCheckedAt = new Date(nowMs - (2 * 86_400_000)).toISOString();

    const sql = createMockSql((q) => {
      if (q.includes('INSERT INTO newborn_runs')) {
        return [{ id: 501 }];
      }
      if (q.includes('FROM universal_master_pins') && q.includes('created_at_pinterest IS NOT NULL')) {
        return [
          {
            pin_id: '91000000000101',
            created_at_pinterest: freshCreatedAt,
            visual_annotations: ['Boho Lamp'],
            creation_method: 'ios_share_extension',
            upload_provenance: 'SHARE_EXTENSION_IOS',
            share_count: 10,
            comment_count: 4,
            reaction_count: 18,
            is_hydrated: true,
            is_repin: false,
            board_id: '550011223344',
            board_name: 'Boho Lighting',
            board_url: 'https://www.pinterest.com/boholamp1/boho-lighting/',
            root_pin_id: '91000000000101',
            root_age_verified: true,
            pinner_username: 'boholamp1',
            origin_creator_username: 'boholamp1',
            metadata: {}
          },
          {
            pin_id: '91000000000102',
            created_at_pinterest: freshCreatedAt,
            visual_annotations: [],
            creation_method: 'pinterest_platform',
            upload_provenance: 'PINNER_WEB',
            share_count: 5,
            comment_count: 2,
            reaction_count: 9,
            is_hydrated: true,
            is_repin: false,
            board_id: '550011223345',
            board_name: 'Cozy Lamps',
            board_url: 'https://www.pinterest.com/boholamp2/cozy-lamps/',
            root_pin_id: '91000000000102',
            root_age_verified: true,
            pinner_username: 'boholamp2',
            origin_creator_username: 'boholamp2',
            metadata: { deep_dna_checked_at: freshCheckedAt }
          }
        ];
      }
      return [];
    });

    const mockFetch = createMockFetchRouter([
      {
        match: /InterestResource\/get/i,
        json: { resource_response: { data: null } }
      },
      {
        match: /BaseSearchResource\/get/i,
        json: {
          resource_response: {
            data: {
              results: [
                { id: '91000000000101', title: 'Boho Lamp Annotated', repin_count: 140 },
                { id: '91000000000102', title: 'Boho Lamp Annotationless', repin_count: 110 }
              ]
            }
          }
        }
      },
      {
        match: /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i,
        json: {
          status: 'success',
          data: [
            {
              id: '91000000000101',
              title: 'Boho Lamp Annotated',
              repin_count: 165,
              aggregated_pin_data: { aggregated_stats: { saves: 320 } },
              pinner: { username: 'boholamp1', profile_url: '/boholamp1/', follower_count: 1200 },
              images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/lamp1.jpg' } }
            },
            {
              id: '91000000000102',
              title: 'Boho Lamp Annotationless',
              repin_count: 130,
              aggregated_pin_data: { aggregated_stats: { saves: 240 } },
              pinner: { username: 'boholamp2', profile_url: '/boholamp2/', follower_count: 900 },
              images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/lamp2.jpg' } }
            }
          ]
        }
      }
    ]);

    try {
      const result = await executeNewbornHarvestPipeline(sql, {
        seedQueries: ['boho lamp'],
        workspaceId: 2,
        nowMs,
        rawCookieOverride: '',
        routerOptions: {
          fetchImpl: mockFetch,
          dispatcher: null,
          discoveryBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 }),
          pidgetsBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 })
        },
        settingsOverrides: {
          qualification: {
            resolve_root_pin: true,
            max_age_days: 30,
            min_repin_count: 25,
            min_save_count: 0
          },
          discovery: {
            hydration: {
              enable_pidgets_pretriage: true,
              auto_fetch_accounts: false
            },
            snowball: { enabled: false, max_hops: 0 },
            surfaces: {
              pin_serp_capsules: { enabled: true, max_pages: 1, page_size: 25, target_pins: 10 },
              fresh_boards: { enabled: false },
              board_feed: { enabled: false },
              board_more_ideas: { enabled: false },
              ideas_feeds: { enabled: false },
              home_feed: { enabled: false },
              related_pin_snowball: { enabled: false },
              growing_trends: { enabled: false },
              zero_query_popular: { enabled: false }
            }
          },
          automation: { auto_track_enabled: false }
        }
      });

      assert.equal(result.ok, true);
      assert.equal(result.resolve_root_pin, true);

      const pidgetsCalls = mockFetch.requests.filter((r) => /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i.test(r.url));
      const pinResourceCalls = mockFetch.requests.filter((r) => /PinResource\/get/i.test(r.url));
      assert.equal(pidgetsCalls.length, 1, 'Harvester must refresh cached candidates via 50-pin Pidgets batch');
      assert.equal(
        pinResourceCalls.length,
        0,
        'UMP cache hit with root_age_verified=true and fresh 14-day deep_dna_checked_at must make 0 redundant PinResource/get calls'
      );
      assert.equal(result.funnel.hydrated_pins, 0);
      assert.equal(result.funnel.db_pre_hydrated, 2);

      const umpLookup = sql.calls.find((c) => c.sql.includes('FROM universal_master_pins') && c.sql.includes('root_age_verified'));
      assert.ok(umpLookup, 'Harvester must SELECT root_age_verified directly from universal_master_pins');

      const byId = new Map(result.candidates.map((c) => [c.pin_id, c]));
      assert.equal(byId.get('91000000000101')?.save_count, 320);
      assert.equal(byId.get('91000000000101')?.repin_count, 165);
      assert.equal(byId.get('91000000000102')?.save_count, 240);
      assert.equal(byId.get('91000000000102')?.repin_count, 130);
    } finally {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });

  it('persists workspace_settings cookie_health expired on 401 and 3 consecutive 412s without tripping breaker, transitions untested->valid on 200, and propagates Pidgets 429 + Retry-After', async () => {
    try {
      globalPidgetsCircuitBreaker.reset();

      // 1. HTTP 401 -> immediate cookie_health='expired' + cookie_checked_at=NOW() without tripping breaker
      const sql401 = createMockSql(() => []);
      const breaker401 = new PinterestCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 60_000 });
      const router401 = new NewbornCookieRouter({
        rawCookie: '_pinterest_sess=vaultTok401; csrftoken=csrf401; _auth=1',
        sql: sql401,
        workspaceId: 2,
        cookieSource: 'workspace:2',
        discoveryBreaker: breaker401,
        dispatcher: null,
        fetchImpl: async () => new Response('Unauthorized', { status: 401 })
      });

      const res401 = await router401.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', {
        endpointKey: 'related_modules'
      });
      assert.equal(res401.ok, false);
      assert.equal(res401.status, 401);
      assert.equal(breaker401.getState().state, 'CLOSED', 'HTTP 401 must NEVER trip IP-ban circuit breaker');
      assert.equal(breaker401.getState().consecutiveFailures, 0);
      const expiredUpdate401 = sql401.calls.find(
        (c) => /UPDATE\s+workspace_settings/i.test(c.sql) &&
          /cookie_health\s*=\s*'expired'/i.test(c.sql) &&
          /cookie_checked_at\s*=\s*NOW\(\)/i.test(c.sql) &&
          c.values.includes(2)
      );
      assert.ok(expiredUpdate401, 'HTTP 401 must persist cookie_health = expired + cookie_checked_at = NOW() for workspace 2');

      // 2. 3 consecutive HTTP 412s -> cookie_health='expired' on the 3rd without tripping breaker
      const sql412 = createMockSql(() => []);
      const breaker412 = new PinterestCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 60_000 });
      const router412 = new NewbornCookieRouter({
        rawCookie: '_pinterest_sess=vaultTok412; csrftoken=csrf412; _auth=1',
        sql: sql412,
        workspaceId: 3,
        cookieSource: 'workspace:3',
        discoveryBreaker: breaker412,
        dispatcher: null,
        fetchImpl: async () => new Response('Precondition Failed', { status: 412 })
      });

      const hasExpired412Update = () => sql412.calls.some(
        (c) => /UPDATE\s+workspace_settings/i.test(c.sql) &&
          /cookie_health\s*=\s*'expired'/i.test(c.sql) &&
          /cookie_checked_at\s*=\s*NOW\(\)/i.test(c.sql) &&
          c.values.includes(3)
      );

      await router412.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
      assert.equal(hasExpired412Update(), false, '1st 412 must not mark cookie expired yet');
      await router412.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
      assert.equal(hasExpired412Update(), false, '2nd 412 must not mark cookie expired yet');
      await router412.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
      assert.equal(hasExpired412Update(), true, '3rd consecutive 412 must persist cookie_health = expired + cookie_checked_at = NOW()');
      assert.equal(router412.authDegraded, true);
      assert.equal(breaker412.getState().state, 'CLOSED', '3 consecutive 412s must NEVER trip IP-ban circuit breaker');
      assert.equal(breaker412.getState().consecutiveFailures, 0);

      // 3. Verified 200 authenticated response -> transitions 'untested' -> 'valid' once per router instance
      const sqlValid = createMockSql(() => []);
      const routerValid = new NewbornCookieRouter({
        rawCookie: '_pinterest_sess=vaultTok200; csrftoken=csrf200; _auth=1',
        sql: sqlValid,
        workspaceId: 4,
        cookieSource: 'workspace:4',
        discoveryBreaker: new PinterestCircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 60_000 }),
        dispatcher: null,
        fetchImpl: async () => new Response(JSON.stringify({ resource_response: { data: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      });

      const okRes1 = await routerValid.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', {
        endpointKey: 'related_modules'
      });
      assert.equal(okRes1.ok, true);
      const okRes2 = await routerValid.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', {
        endpointKey: 'related_modules'
      });
      assert.equal(okRes2.ok, true);

      const validUpdates = sqlValid.calls.filter(
        (c) => /UPDATE\s+workspace_settings/i.test(c.sql) &&
          /cookie_health\s*=\s*'valid'/i.test(c.sql) &&
          /cookie_checked_at\s*=\s*NOW\(\)/i.test(c.sql) &&
          /cookie_health\s*=\s*'untested'/i.test(c.sql) &&
          c.values.includes(4)
      );
      assert.equal(validUpdates.length, 1, 'Verified 200 auth response must transition untested->valid exactly once per router instance');

      // 4. pretriageCandidatesWithPidgets propagates 429 + Retry-After to globalPidgetsCircuitBreaker without double-counting
      const realPidgetsRouter = new NewbornCookieRouter({
        rawCookie: '',
        pidgetsBreaker: globalPidgetsCircuitBreaker,
        dispatcher: null,
        fetchImpl: async () => new Response('Too Many Requests', {
          status: 429,
          headers: { 'retry-after': '60' }
        })
      });
      await pretriageCandidatesWithPidgets(['91000000000201'], realPidgetsRouter, { concurrency: 1 });
      assert.equal(
        globalPidgetsCircuitBreaker.getState().consecutiveFailures,
        1,
        'Real router + pretriageCandidatesWithPidgets must record 429 once without double-counting'
      );

      // Drive remaining failures via mocked router (breakerRecorded: false) with Retry-After: '75' to trip globalPidgetsCircuitBreaker
      const mockUnrecordedRouter = {
        requestJson: async () => ({
          ok: false,
          status: 429,
          retryAfter: '75',
          breakerRecorded: false,
          data: null
        })
      };
      for (let i = 0; i < 5 && globalPidgetsCircuitBreaker.getState().state !== 'OPEN'; i++) {
        await pretriageCandidatesWithPidgets([`9100000000021${i}`], mockUnrecordedRouter, { concurrency: 1 });
      }
      assert.equal(
        globalPidgetsCircuitBreaker.getState().state,
        'OPEN',
        'pretriageCandidatesWithPidgets must propagate 429 to globalPidgetsCircuitBreaker'
      );
      assert.ok(
        globalPidgetsCircuitBreaker.getRemainingCooldownMs() > 50_000,
        `Retry-After: 75 must extend globalPidgetsCircuitBreaker cooldown past default 30s (got ${globalPidgetsCircuitBreaker.getRemainingCooldownMs()}ms)`
      );
    } finally {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });

  it('completes normalizeCandidateForMasterIngest -> UMP -> harvester (resolveRootPin=true) round-trip with 0 PinResource/get calls and enforces NewbornCookieRouter live AIMD gating', async () => {
    const nowMs = Date.parse('2026-11-20T12:00:00Z');
    const freshCreatedAt = new Date(nowMs - (3 * 86_400_000)).toISOString();
    const freshCheckedAt = new Date(nowMs - (2 * 86_400_000)).toISOString();

    try {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();

      // 1. Round-trip normalizeCandidateForMasterIngest -> prepareBatchIngestionPayload (UMP row) -> harvester (resolveRootPin=true)
      const normalized = normalizeCandidateForMasterIngest({
        pin_id: '91000000000301',
        title: 'Cozy Knit Mug',
        is_repin: false,
        created_at_pinterest: freshCreatedAt,
        save_count: 180,
        repin_count: 90,
        visual_annotations: [],
        upload_provenance: 'PINNER_WEB',
        is_linkless: true,
        pinner_username: 'knitmaker',
        origin_creator_username: 'knitmaker',
        board_id: '550099887766',
        board_name: 'Cozy Mugs',
        board_url: 'https://www.pinterest.com/knitmaker/cozy-mugs/',
        metadata: { deep_dna_checked_at: freshCheckedAt }
      });
      const prepared = prepareBatchIngestionPayload([normalized], { pillar: 'newborn' });
      assert.equal(prepared.rows.length, 1);
      const umpRow = prepared.rows[0];
      assert.equal(umpRow.root_age_verified, true, 'Original candidate normalized for UMP must persist root_age_verified=true');
      assert.equal(umpRow.metadata?.deep_dna_checked_at, freshCheckedAt, 'deep_dna_checked_at must survive normalizeCandidateForMasterIngest -> UMP');

      const sql = createMockSql((q) => {
        if (q.includes('INSERT INTO newborn_runs')) return [{ id: 602 }];
        if (q.includes('FROM universal_master_pins') && q.includes('created_at_pinterest IS NOT NULL')) {
          return [umpRow];
        }
        return [];
      });

      const mockFetch = createMockFetchRouter([
        { match: /InterestResource\/get/i, json: { resource_response: { data: null } } },
        {
          match: /BaseSearchResource\/get/i,
          json: {
            resource_response: {
              data: {
                results: [{ id: '91000000000301', title: 'Cozy Knit Mug', repin_count: 90 }]
              }
            }
          }
        },
        {
          match: /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i,
          json: {
            status: 'success',
            data: [
              {
                id: '91000000000301',
                title: 'Cozy Knit Mug',
                repin_count: 115,
                aggregated_pin_data: { aggregated_stats: { saves: 250 } },
                pinner: { username: 'knitmaker', profile_url: '/knitmaker/', follower_count: 850 },
                images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/mug.jpg' } }
              }
            ]
          }
        }
      ]);

      const harvestRes = await executeNewbornHarvestPipeline(sql, {
        seedQueries: ['cozy knit mug'],
        workspaceId: 2,
        nowMs,
        rawCookieOverride: '',
        routerOptions: {
          fetchImpl: mockFetch,
          dispatcher: null,
          discoveryBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 }),
          pidgetsBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 })
        },
        settingsOverrides: {
          qualification: {
            resolve_root_pin: true,
            max_age_days: 30,
            min_repin_count: 25,
            min_save_count: 0
          },
          discovery: {
            hydration: { enable_pidgets_pretriage: true, auto_fetch_accounts: false },
            snowball: { enabled: false, max_hops: 0 },
            surfaces: {
              pin_serp_capsules: { enabled: true, max_pages: 1, page_size: 25, target_pins: 10 },
              fresh_boards: { enabled: false },
              board_feed: { enabled: false },
              board_more_ideas: { enabled: false },
              ideas_feeds: { enabled: false },
              home_feed: { enabled: false },
              related_pin_snowball: { enabled: false },
              growing_trends: { enabled: false },
              zero_query_popular: { enabled: false }
            }
          },
          automation: { auto_track_enabled: false }
        }
      });

      assert.equal(harvestRes.ok, true);
      assert.equal(
        mockFetch.requests.filter((r) => /PinResource\/get/i.test(r.url)).length,
        0,
        'Promoted UMP row round-tripped back into harvester (resolveRootPin=true) must make 0 PinResource/get calls'
      );
      assert.equal(
        mockFetch.requests.filter((r) => /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i.test(r.url)).length,
        1
      );
      assert.equal(harvestRes.funnel.hydrated_pins, 0);
      assert.equal(harvestRes.funnel.db_pre_hydrated, 1);
      const harvestedPin = harvestRes.candidates.find((c) => c.pin_id === '91000000000301');
      assert.equal(harvestedPin?.save_count, 250);
      assert.equal(harvestedPin?.repin_count, 115);

      // 2. NewbornCookieRouter live AIMD concurrency gating (peakInFlight <= halved limit)
      const routerAimd = new AimdConcurrencyController();
      routerAimd.recordFailure('www.pinterest.com', 429);
      const limit = routerAimd.getLimit('www.pinterest.com');
      assert.equal(limit, 2);

      let inFlight = 0;
      let peakInFlight = 0;
      const gatedRouter = new NewbornCookieRouter({
        rawCookie: '',
        aimdController: routerAimd,
        discoveryBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 }),
        dispatcher: null,
        fetchImpl: async () => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 25));
          inFlight -= 1;
          return new Response(JSON.stringify({ resource_response: { data: { id: '91000000000301' } } }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
      });

      const results = await Promise.all(
        Array.from({ length: 6 }, () => gatedRouter.requestJson(
          'https://www.pinterest.com/resource/PinResource/get/?data=%7B%7D',
          { endpointKey: 'pin_resource' }
        ))
      );
      assert.equal(results.every((r) => r.ok === true), true);
      assert.ok(peakInFlight >= 1 && peakInFlight <= limit, `NewbornCookieRouter peakInFlight (${peakInFlight}) must not exceed AIMD limit (${limit})`);
      assert.equal(routerAimd.getSnapshot()['www.pinterest.com'].inFlight, 0);
    } finally {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });
});
