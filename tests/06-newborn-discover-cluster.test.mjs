/**
 * tests/06-newborn-discover-cluster.test.mjs
 *
 * Pure behavioral suite for Phase 4A Newborn Discovery:
 * - Settings persisted in `workspace_settings.newborn_settings` (zero `app_settings`),
 *   deadlock-free default surfaces (Search/Idea/Boards/Related ON, Home Feed OFF),
 * - Scoring + `outlier_ratio = saves / GREATEST(follower_count, 50)` from Pidgets `pinner.{follower_count, pin_count}`,
 * - UMP-first persistence ordering (`ingestPinsBatch` -> `workspace_newborn_pins` -> `newborn_run_candidates`),
 * - Uncapped `ideas_pivots` & `related_interests`, `trends_cache`, `keyword_expansions` (`serp_capsule`, `seo_related_interest`, `ideas_pivot`),
 * - `related_pins_status` & `autoSeedQualifyingPinsForGraph` auto-trigger,
 * - Campaign-scoped `inbox-service.mjs` (`listFolderNewbornInbox`, `promoteFolderNewbornInbox`, `discardFolderNewbornInbox`),
 * - Complete removal of Rookie subsystem + `workspace_watchlist.sweep_mode` + `autoEnrollCreatorTrackedPinsBatch`,
 * - `NewbornCookieRouter` zero-cookie `x-csrftoken` stripping, vault cookie health, Pidgets 429 Retry-After, and AIMD gating,
 * - Composite-PK `workspace_id` isolation across `workspace_newborn_pins` (zero retired table queries).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_NEWBORN_SETTINGS,
  normalizeNewbornSettings,
  evaluateAutomationSchedule,
  getNewbornSettings,
  updateNewbornSettings,
  resolveEffectiveNewbornSettings
} from '../src/modules/newborn/settings.mjs';
import * as intelligenceMod from '../src/modules/newborn/intelligence.mjs';
import {
  computeCandidateMetrics,
  evaluateCandidateQualification,
  scoreNewbornCandidate
} from '../src/modules/newborn/intelligence.mjs';
import {
  extractPinAnnotationsDetailed,
  parseSmartHuntInput,
  mergeCandidatePinRecords,
  normalizeSurfaceCandidatePin,
  formatPinterestBoardUrl
} from '../src/modules/newborn/surface-normalizers.mjs';
import { extractPinsFromRelatedModulesPayload } from '../src/modules/newborn/surface-social-snowball.mjs';
import {
  resolveTrendsL1InterestId,
  resolveIdeaPageIntelligence
} from '../src/modules/newborn/surface-trends.mjs';
import {
  applyWorkspaceExtractionTargetsToSettings,
  executeNewbornHarvestPipeline
} from '../src/modules/newborn/harvester.mjs';
import { NewbornCookieRouter } from '../src/modules/newborn/cookie-router.mjs';
import {
  pretriageCandidatesWithPidgets,
  hydrateUserZeroCookie
} from '../src/modules/newborn/surface-hydrators.mjs';
import {
  runNewbornDiscovery,
  pollNewbornWatchlist
} from '../src/modules/newborn/orchestrator.mjs';
import {
  isNewbornCampaignBlocked,
  runNewbornFleetDispatch
} from '../scripts/lib/newborn-fleet-dispatch.mjs';
import {
  ACTIVE_NEWBORN_CAMPAIGN_FILTER_SQL,
  isCampaignFolderMetadataPaused,
  isNewbornFolderPaused
} from '../src/lib/sql-guards.mjs';
import {
  AimdConcurrencyController,
  globalPinterestCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController
} from '../src/core/pinterest/index.mjs';
import { normalizeCandidateForMasterIngest } from '../src/modules/keywords/campaign-enrollment.mjs';
import { prepareBatchIngestionPayload } from '../src/modules/pins/ingest-normalizer.mjs';
import {
  PinterestCircuitBreaker,
  globalPidgetsCircuitBreaker
} from '../src/core/pinterest/client.mjs';
import {
  LAUNCHPAD_CACHE_KEY,
  resolveLaunchpadCacheKey,
  getNewbornLaunchpadFeed,
  refreshNewbornLaunchpadFeed,
  getNewbornIdeaPageIntelligence,
  fetchNewbornCandidateAccounts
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
  cancelNewbornRun,
  enqueueNewbornRun,
  createFleetBackedNewbornRun
} from '../src/modules/newborn/run-queue.mjs';
import {
  normalizeClusterTerm,
  hasSeedSemanticOverlap,
  buildTypeaheadExpansionQueries,
  mergeClusterKeywordEntries,
  resolveInterestLookupTarget,
  listNewbornKeywordClusters,
  getNewbornKeywordClusterById
} from '../src/modules/newborn/cluster-builder.mjs';
import { buildNewbornCrossoverMatrix } from '../src/modules/newborn/intelligence-crossover.mjs';
import { sanitizeNewbornWireMetadata } from '../src/modules/newborn/surface-normalizers-helpers.mjs';
import {
  getNewbornOverview,
  listNewbornCandidates,
  getNewbornCandidateDossier,
  updateNewbornCandidateStage
} from '../src/modules/newborn/queries.mjs';
import * as promotionsMod from '../src/modules/newborn/promotions.mjs';
import { promoteNewbornCandidates } from '../src/modules/newborn/promotions.mjs';
import {
  listFolderNewbornInbox,
  promoteFolderNewbornInbox,
  discardFolderNewbornInbox
} from '../src/modules/newborn/inbox-service.mjs';
import {
  listFolders,
  getFolder,
  listFolderCreatorsWithDiscovery
} from '../src/modules/keywords/folders-crud.mjs';
import {
  deepMergePlain,
  buildHuntOverridesFromBody,
  computeEstimatedPinBudget,
  resolveExecutionMode,
  assertNewbornFolderEnabled
} from '../src/routes/newborn-helpers.mjs';
import { assertClusterInWorkspace } from '../src/modules/newborn/run-queue-state.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  createMockFetchRouter,
  makeTestApp,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const RETIRED_TABLE_RE = /\b(newborn_candidates|newborn_rookie_accounts|newborn_daily_anchors|app_settings|keyword_guided_capsules|seed_guided_search_capsules)\b/i;

describe('06. Newborn Settings, Surface Deadlock Fix, Qualification & Outlier Ratio', () => {
  it('enforces deadlock-free default surfaces, workspace_settings persistence, schedule evaluation, outlier_ratio formula, and rookie removal', async () => {
    // 1. Default surface states: Search, Idea Page, Boards, Related Pins ON; Home Feed OFF
    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.hydration.auto_fetch_accounts, false);
    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.pin_serp_capsules.enabled, true);
    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.ideas_feeds.enabled, true);
    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.fresh_boards.enabled, true);
    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.board_more_ideas.enabled, true);
    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.related_pin_snowball.enabled, true);
    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.snowball.enabled, true);
    assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.home_feed.enabled, false);

    // 2. Rookie subsystem symbols completely removed
    assert.equal('promoteNewbornRookies' in promotionsMod, false);
    assert.equal('scoreRookieCreator' in intelligenceMod, false);
    assert.equal('evaluateRookieAutoRules' in intelligenceMod, false);
    assert.equal(DEFAULT_NEWBORN_SETTINGS.automation.rookie_promotion_rules, undefined);

    // 3. Synchronized related_pin_snowball <-> snowball (zero deadlock)
    const syncedOn = normalizeNewbornSettings({ discovery: { surfaces: { related_pins: { enabled: true } } } });
    assert.equal(syncedOn.discovery.surfaces.related_pin_snowball.enabled, true);
    assert.equal(syncedOn.discovery.snowball.enabled, true);
    assert.ok(syncedOn.discovery.snowball.max_hops >= 1);

    const syncedOff = normalizeNewbornSettings({ discovery: { surfaces: { related_pins: { enabled: false } } } });
    assert.equal(syncedOff.discovery.surfaces.related_pin_snowball.enabled, false);
    assert.equal(syncedOff.discovery.snowball.enabled, false);

    // 4. buildHuntOverridesFromBody must NEVER deadlock related_pin_snowball / snowball off when omitted
    const overridesOmitted = buildHuntOverridesFromBody({ max_age_days: 14, min_repins: 40 });
    assert.equal(overridesOmitted.qualification.max_age_days, 14);
    assert.equal(overridesOmitted.discovery?.snowball?.enabled, undefined);
    assert.equal(overridesOmitted.discovery?.surfaces?.related_pin_snowball?.enabled, undefined);

    const overridesRelatedOn = buildHuntOverridesFromBody({ paths: { related_pins: { target_pins: 250 } } });
    assert.equal(overridesRelatedOn.discovery.surfaces.related_pin_snowball.enabled, true);
    assert.equal(overridesRelatedOn.discovery.snowball.enabled, true);

    // 5. Settings persisted in workspace_settings.newborn_settings (0 app_settings queries)
    const settingsSql = createMockSql((q) => {
      if (q.includes('newborn_settings') && q.includes('FROM workspace_settings')) {
        return [{ newborn_settings: { qualification: { max_age_days: 14, min_repin_count: 35 } } }];
      }
      return [];
    });
    const loaded = await getNewbornSettings(settingsSql, { workspaceId: 2 });
    assert.equal(loaded.qualification.max_age_days, 14);
    assert.equal(loaded.qualification.min_repin_count, 35);
    await updateNewbornSettings(settingsSql, { qualification: { max_age_days: 21 } }, { workspaceId: 2 });
    assert.ok(settingsSql.calls.some((c) => /INSERT INTO workspace_settings/i.test(c.sql) && c.values.includes(2)));
    assert.equal(settingsSql.calls.some((c) => RETIRED_TABLE_RE.test(c.sql)), false);

    // 6. Schedule due/not-due evaluation
    const normalized = normalizeNewbornSettings({ qualification: { age_window_preset: '14d', min_repin_count: 25 } });
    assert.equal(normalized.qualification.max_age_days, 14);
    assert.equal(normalizeNewbornSettings({ qualification: { max_pin_age_days: 14 } }).qualification.max_age_days, 14);

    const nowRef = new Date('2026-05-01T12:00:00Z');
    const dueSched = evaluateAutomationSchedule({
      automation: {
        auto_track_enabled: true,
        schedule: { interval_minutes: 180, cooldown_minutes: 30, target_window_utc: { start_hour: 0, end_hour: 23 }, last_discovery_run_at: '2026-05-01T06:00:00Z' }
      }
    }, nowRef);
    assert.equal(dueSched.discovery_due, true);
    assert.equal(dueSched.cooldown_active, false);

    const notDueSched = evaluateAutomationSchedule({
      automation: {
        auto_track_enabled: true,
        schedule: { interval_minutes: 180, cooldown_minutes: 30, target_window_utc: { start_hour: 0, end_hour: 23 }, last_discovery_run_at: '2026-05-01T11:45:00Z' }
      }
    }, nowRef);
    assert.equal(notDueSched.discovery_due, false);
    assert.equal(notDueSched.cooldown_active, true);
    assert.equal(evaluateAutomationSchedule({ automation: { auto_track_enabled: false } }, nowRef).discovery_due, false);

    // 7. Extraction targets + outlier_ratio = saves / GREATEST(follower_count, 50)
    const withTargets = applyWorkspaceExtractionTargetsToSettings(normalized, {
      extraction_targets: {
        search: { enabled: true, target_pins: 600 },
        boards: { enabled: true, max_boards: 8, target_pins_per_board: 100 },
        related_pins: { enabled: true, target_pins: 240 }
      }
    });
    assert.equal(withTargets.discovery.surfaces.pin_serp_capsules.target_pins, 600);
    assert.equal(withTargets.discovery.surfaces.fresh_boards.max_boards_to_expand, 8);
    assert.equal(withTargets.discovery.surfaces.related_pin_snowball.target_pins, 240);
    assert.equal(withTargets.discovery.snowball.enabled, true);

    const nowMs = Date.now();
    const lowFollowerPin = {
      pin_id: '123456789012345678',
      created_at_pinterest: new Date(nowMs - 4 * 86400_000).toISOString(),
      repin_count: 140,
      save_count: 250,
      effective_creator_followers: 10,
      is_linkless: true,
      upload_provenance: 'SHARE_EXTENSION_IOS',
      is_hydrated: true
    };
    const mFloor = computeCandidateMetrics(lowFollowerPin, nowMs);
    assert.equal(mFloor.outlier_ratio, 5, 'saves=250 / GREATEST(10, 50) must equal 5.0');

    const mNormal = computeCandidateMetrics({ ...lowFollowerPin, effective_creator_followers: 200 }, nowMs);
    assert.equal(mNormal.outlier_ratio, 1.25, 'saves=250 / GREATEST(200, 50) must equal 1.25');

    const evaluated = evaluateCandidateQualification(lowFollowerPin, normalized, { nowMs });
    assert.equal(evaluated.qualified, true);
    const scored = scoreNewbornCandidate(lowFollowerPin, normalized, { nowMs });
    assert.ok(scored.golden_score > 0);
    assert.equal(scored.outlier_ratio, 5);
  });

  it('parses smart hunt inputs, preserves snowball_hop >= 1, guards prototype pollution, and extracts uncapped Idea Page pivots & related interests', async () => {
    assert.ok(parseSmartHuntInput('https://www.pinterest.com/ideas/fall-outfits/922334455/'));

    const mergedHop = mergeCandidatePinRecords(
      { pin_id: '100', snowball_hop: 0, discovered_surfaces: ['pin_serp_capsules'] },
      { pin_id: '100', snowball_hop: 2, discovered_surfaces: ['related_pin_snowball'] }
    );
    assert.equal(mergedHop.snowball_hop, 2);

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
      data: [{ type: 'pin', id: '998877665544332211', title: 'Snowball Pin', repin_count: 65, aggregated_pin_data: { aggregated_stats: { saves: 120 } } }]
    });
    assert.equal(snowballPins.length, 1);
    assert.equal(resolveTrendsL1InterestId('home-decor'), resolveTrendsL1InterestId('home_decor'));
    assert.equal(LAUNCHPAD_CACHE_KEY, 'newborn_launchpad_cache');
    assert.equal(resolveLaunchpadCacheKey(2), 'newborn_launchpad_cache_ws_2');

    // Uncapped related_interests (16 items > 12) & ideas_pivots (14 items > 8) + keyword_expansions persistence
    const manyRelated = Array.from({ length: 16 }, (_, i) => ({
      name: `Cozy Room ${i + 1}`,
      key: `cozy room ${i + 1}`,
      id: String(9000001 + i),
      url: `/ideas/cozy-room-${i + 1}/${9000001 + i}/`
    }));
    const manyPivots = Array.from({ length: 14 }, (_, i) => ({
      pivot_display_text: `Style ${i + 1}`,
      pivot_full_name: `Cozy Room Style ${i + 1}`,
      pivot_url: `/ideas/cozy-room-style-${i + 1}/${9100001 + i}/`
    }));
    const ideaFetch = createMockFetchRouter([
      {
        match: /InterestResource\/get/i,
        json: {
          resource_response: {
            data: {
              id: '922334455',
              key: 'cozy room',
              url_name: 'cozy-room',
              internal_search_count: 85000,
              seo_related_interests: manyRelated,
              ideas_klp_pivots: manyPivots
            }
          }
        }
      },
      { match: /trends\.pinterest\.com\/prefix_match/i, json: [] }
    ]);
    const ideaRouter = new NewbornCookieRouter({ rawCookie: '', fetchImpl: ideaFetch, dispatcher: null });
    const ideaRes = await resolveIdeaPageIntelligence('cozy room', { router: ideaRouter, country: 'US' });
    assert.equal(ideaRes.found, true);
    assert.equal(ideaRes.related_interests.length, 16, 'seo_related_interests must be completely uncapped (no .slice(0, 8) / .slice(0, 12))');
    assert.equal(ideaRes.ideas_pivots.length, 14, 'ideas_pivots must be completely uncapped');

    const expSql = createMockSql(() => []);
    const ideaSvcRes = await getNewbornIdeaPageIntelligence('cozy room', {
      country: 'US',
      sql: expSql,
      workspaceId: 2,
      routerOptions: { fetchImpl: ideaFetch, dispatcher: null }
    });
    assert.equal(ideaSvcRes.related_interests.length, 16);
    assert.ok(expSql.calls.some((c) => /INSERT INTO keyword_expansions/i.test(c.sql)), 'Idea Page expansions must persist into keyword_expansions');

    // Launchpad uses trends_cache + workspace_newborn_pins (zero app_settings / newborn_candidates)
    const lpSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspace_settings')) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: { auto_trigger_enabled: true } }];
      if (q.includes('FROM trends_cache') && vals.includes('launchpad_trends')) {
        return [{ payload: { trends: [{ term: 'cozy room' }], fetched_limit: 100, fetched_at: '2026-11-20T00:00:00Z' } }];
      }
      return [];
    });
    const lpFeed = await getNewbornLaunchpadFeed(lpSql, { workspaceId: 2 });
    assert.equal(lpFeed.trends.length, 1);
    assert.ok(lpFeed.related_pins_status, 'Launchpad feed must include related_pins_status');
    const lpRefresh = await refreshNewbornLaunchpadFeed(lpSql, {
      workspaceId: 2,
      harvestTrendsFn: async () => ({ ok: true, trends: [{ term: 'warm kitchen', weekly_change: 40 }] }),
      harvestZeroQueryFn: async () => ({ ok: true, popular_terms: ['autumn decor'], ideas_for_you_terms: [] })
    });
    assert.equal(lpRefresh.ok, true);
    assert.ok(lpRefresh.related_pins_status);
    assert.ok(lpSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql)));
    assert.equal(lpSql.calls.some((c) => RETIRED_TABLE_RE.test(c.sql)), false);

    // Prototype pollution guards
    const pollutedPayload = JSON.parse('{"__proto__":{"pollutedMerge":true},"constructor":{"prototype":{"pollutedCtor":true}},"safe":{"ok":1}}');
    const merged = deepMergePlain({}, pollutedPayload);
    assert.equal(({}).pollutedMerge, undefined);
    assert.equal(({}).pollutedCtor, undefined);
    assert.equal(merged.safe.ok, 1);
    const cloned = deepClonePlain(pollutedPayload);
    assert.equal(Object.prototype.hasOwnProperty.call(cloned, '__proto__'), false);
    assert.equal(cloned.safe.ok, 1);

    const budget = computeEstimatedPinBudget({}, 1);
    assert.ok(budget >= 0);
    assert.ok(['direct', 'fleet'].includes(resolveExecutionMode({ requestedMode: 'auto', keywordsCount: 1, estimatedPins: budget }).mode));
  });
});

describe('06. Newborn Run Queue, Non-Cartesian Fleet Sharding & Cluster Builder', () => {
  it('canonicalizes nested dedupe keys, aborts active runs on drain, cancels queued runs, and shards without Cartesian duplication', async () => {
    clearNewbornInflightRunsForTest();
    assert.ok(inflightNewbornRuns instanceof Map);
    assert.ok(inMemoryRunProgressCache instanceof Map);
    assert.ok(activeRunAbortControllers instanceof Map);
    assert.ok(newbornBackgroundQueue instanceof NewbornRunQueue);

    assert.equal(
      buildNewbornDedupeKey('discovery', { workspaceId: 1, seedQueries: ['Boho', 'boho'] }),
      buildNewbornDedupeKey('discovery', { workspaceId: 1, seedQueries: ['boho'] })
    );
    const keyA = buildNewbornDedupeKey('discovery', { workspaceId: 1, settingsOverrides: { b: 2, a: { y: 1, x: 2 } } });
    const keyB = buildNewbornDedupeKey('discovery', { workspaceId: 1, settingsOverrides: { a: { x: 2, y: 1 }, b: 2 } });
    const keyC = buildNewbornDedupeKey('discovery', { workspaceId: 1, settingsOverrides: { a: { x: 2, y: 99 }, b: 2 } });
    assert.equal(keyA, keyB);
    assert.notEqual(keyA, keyC);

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
      assert.equal(aborted, true);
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

    const plan = planNewbornFleetShards({
      runType: 'discovery',
      keywords: ['pasta', 'soup'],
      requestedShards: 4,
      settingsOverrides: {
        discovery: {
          surfaces: { pin_serp_capsules: { enabled: true }, ideas_feeds: { enabled: true }, fresh_boards: { enabled: false }, home_feed: { enabled: false }, related_pin_snowball: { enabled: false } }
        }
      }
    });
    assert.ok(plan.effectiveShards >= 2);
    const assignments = Array.from({ length: plan.effectiveShards }, (_, idx) => resolveShardAssignmentForWorker(plan, idx, plan.effectiveShards));
    assert.deepEqual(assignments.flatMap((a) => a.surfaceQueries.pin_serp_capsules).sort(), ['pasta', 'soup']);
    assert.deepEqual(assignments.flatMap((a) => a.surfaceQueries.ideas_feeds).sort(), ['pasta', 'soup']);

    assert.equal(normalizeClusterTerm('  Easy  Dinner  '), 'easy dinner');
    assert.equal(hasSeedSemanticOverlap('easy chicken dinner', 'chicken dinner'), true);
    assert.ok(buildTypeaheadExpansionQueries('chicken dinner').length >= 1);
    assert.equal(mergeClusterKeywordEntries([{ keyword: 'chicken dinner', volume: 1000 }, { keyword: 'chicken dinner', volume: 1200 }]).length, 1);
    assert.ok(resolveInterestLookupTarget({ keyword: 'chicken dinner' }).slug);
  });
});

describe('06. Workspace Isolation, Promotions, Campaign Inbox & Route Contracts', () => {
  it('binds workspace_id=2 on EVERY workspace_newborn_pins query, enforces sweep_mode & autoEnrollCreatorTrackedPinsBatch, tests inbox-service, and executes 0 retired table queries', async () => {
    const queryVals = [];
    await listNewbornCandidates(createMockSql((q, vals) => {
      if (/FROM workspace_newborn_pins/i.test(q)) queryVals.push(...vals);
      return [];
    }), { min_golden_score: 'not-a-number', min_repins: 'NaN', max_age_days: 'bad' });
    assert.equal(queryVals.some((v) => typeof v === 'number' && Number.isNaN(v)), false);

    const sql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (q.includes('FROM workspace_settings')) {
        return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: { auto_trigger_enabled: true } }];
      }
      if (q.includes('AS owned') || q.includes('other_workspace_count')) {
        return [{ owned: true, other_workspace_count: 0 }];
      }
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
        return [{ id: 13, workspace_id: 2, name: 'WS2 Cranberry', metadata: {} }];
      }
      if (q.includes('FROM public.competitor_profiles')) {
        return [{ id: 42, username_lower: 'cranberrychef' }];
      }
      if (q.includes('INSERT INTO public.workspace_creator_tracked_pins')) {
        return [{ competitor_id: 42, pin_id: '91000000000001' }];
      }
      if (q.includes('FROM workspace_newborn_pins') && (q.includes('pin_id = ANY') || q.includes('wnp.folder_id ='))) {
        if (q.includes('COUNT(*)::int AS total')) return [{ total: 1 }];
        if (q.includes('AS discovered')) return [{ discovered: 1, watchlist: 0, promoted: 0, discarded: 0 }];
        return [{
          pin_id: '91000000000001',
          workspace_id: 2,
          folder_id: 13,
          stage: 'discovered',
          title: 'WS2 Breakout Pin &amp; Guide',
          save_count: 180,
          repin_count: 95,
          is_hydrated: true,
          seed_query: 'cranberry sauce',
          origin_creator_username: 'cranberrychef',
          pinner_username: 'cranberrychef',
          visual_annotations: [{ name: 'Cranberry Sauce' }],
          metadata: {}
        }];
      }
      if (q.includes('FROM workspace_newborn_pins') && q.includes('pin_id =')) {
        return [{
          pin_id: '91000000000001',
          workspace_id: 2,
          title: 'WS2 Breakout Pin',
          stage: 'promoted',
          visual_annotations: [],
          metadata: {}
        }];
      }
      if (q.includes('AS total_candidates')) {
        return [{ total_candidates: 4, golden_pins_count: 2, active_daily_anchors_count: 1 }];
      }
      if (q.includes('FROM campaign_tracked_pins ctp')) {
        return [{ pin_id: '91000000000001', folder_id: 13, is_active: true }];
      }
      if (q.includes('UPDATE workspace_newborn_pins')) {
        return [{ pin_id: '91000000000001', stage: 'discarded' }];
      }
      if (q.includes('FROM keyword_folders f')) {
        return [{ id: 13, workspace_id: 2, name: 'WS2 Cranberry', metadata: {} }];
      }
      return [];
    });

    const eff = await resolveEffectiveNewbornSettings(sql, { workspaceId: 2 });
    assert.ok(eff.settings.discovery);

    // 1. Folder-scoped promotion -> campaign_tracked_pins + autoEnrollCreatorTrackedPinsBatch
    const folderPromo = await promoteNewbornCandidates(sql, {
      pinIds: ['91000000000001'],
      workspaceId: 2,
      destinations: { promote_to_daily_ssot: true, folder_id: 13 }
    });
    assert.equal(folderPromo.ok, true);
    assert.equal(folderPromo.creator_tracked_count, 1);
    assert.ok(sql.calls.some((c) => c.sql.includes('INSERT INTO campaign_tracked_pins') && c.values.includes(2)));
    assert.ok(sql.calls.some((c) => c.sql.includes('INSERT INTO public.workspace_creator_tracked_pins') && c.values.includes('auto_newborn')));

    // 2. Standalone promotion -> workspace_watchlist with sweep_mode = 'metrics_only' (ZERO creator_tracking_mode)
    const standalonePromo = await promoteNewbornCandidates(sql, {
      pinIds: ['91000000000001'],
      workspaceId: 2,
      destinations: { promote_to_daily_ssot: true }
    });
    assert.equal(standalonePromo.ok, true);
    const wlInsert = sql.calls.find((c) => c.sql.includes('INSERT INTO workspace_watchlist'));
    assert.ok(wlInsert && wlInsert.sql.includes('sweep_mode') && !wlInsert.sql.includes('creator_tracking_mode'));

    // 3. Campaign-Scoped Inbox Service: list, promote (ids + filter), discard
    const inboxList = await listFolderNewbornInbox(sql, { workspaceId: 2, folderId: 13, stage: 'discovered', minSaves: 50 });
    assert.equal(inboxList.ok, true);
    assert.equal(inboxList.items.length, 1);
    assert.equal(inboxList.items[0].title, 'WS2 Breakout Pin & Guide');

    const inboxPromIds = await promoteFolderNewbornInbox(sql, { workspaceId: 2, folderId: 13, mode: 'ids', pinIds: ['91000000000001'] });
    assert.equal(inboxPromIds.ok, true);
    assert.equal(inboxPromIds.promoted_count, 1);
    assert.equal(inboxPromIds.creator_tracked_count, 1);

    const inboxPromFilter = await promoteFolderNewbornInbox(sql, { workspaceId: 2, folderId: 13, mode: 'filter', filters: { stage: 'discovered', minSaves: 100 } });
    assert.equal(inboxPromFilter.ok, true);
    assert.equal(inboxPromFilter.promoted_count, 1);

    const inboxDiscard = await discardFolderNewbornInbox(sql, { workspaceId: 2, folderId: 13, mode: 'ids', pinIds: ['91000000000001'] });
    assert.equal(inboxDiscard.ok, true);
    assert.equal(inboxDiscard.discarded_count, 1);
    assert.ok(sql.calls.some((c) => c.sql.includes('UPDATE campaign_tracked_pins') && c.sql.includes('is_active = FALSE')));

    // 4. Overview, Dossier, Stage transition, Folders CRUD
    const overview = await getNewbornOverview(sql, {}, { workspaceId: 2, folderId: 13 });
    assert.ok(overview.related_pins_status);
    assert.equal(overview.counts.rookie_accounts_count, undefined);
    const dossier = await getNewbornCandidateDossier(sql, '91000000000001', { workspaceId: 2 });
    assert.equal(dossier.candidate.pin_id, '91000000000001');
    await updateNewbornCandidateStage(sql, ['91000000000001'], 'discarded', { workspaceId: 2 });
    await listFolders(sql, { workspaceId: 2 });
    await getFolder(sql, 13, { workspaceId: 2 });
    await listFolderCreatorsWithDiscovery(sql, 13, { workspaceId: 2 });

    // 5. Routes: GET /api/newborn/settings, POST /api/newborn/promote rejects rookie-only payload, DELETE /api/pins/:id
    const app = makeTestApp({ sql });
    try {
      const settingsRes = await app.inject({
        method: 'GET',
        url: '/api/newborn/settings',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
      });
      assert.equal(settingsRes.statusCode, 200);
      const settingsJson = settingsRes.json();
      assert.equal(settingsJson.success, true);
      assert.ok(settingsJson.related_pins_status);

      const rookiePromoteRes = await app.inject({
        method: 'POST',
        url: '/api/newborn/promote',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ usernames: ['alice'] })
      });
      assert.equal(rookiePromoteRes.statusCode, 400, 'Rookie-only promote payload must be rejected with 400');

      const delRes = await app.inject({
        method: 'DELETE',
        url: '/api/pins/91000000000001',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
      });
      assert.equal(delRes.statusCode, 200);
    } finally {
      await app.close();
    }

    // 6. ZERO retired table queries across entire run
    const retiredHits = sql.calls.filter((c) => RETIRED_TABLE_RE.test(c.sql));
    assert.equal(retiredHits.length, 0, `Expected 0 retired table queries, got: ${retiredHits.map((h) => h.sql.slice(0, 80)).join(' | ')}`);

    // 7. Every query touching workspace_newborn_pins MUST bind workspaceId=2
    const wnpCalls = sql.calls.filter((c) => /\bworkspace_newborn_pins\b/i.test(c.sql));
    assert.ok(wnpCalls.length >= 10, `Expected >= 10 workspace_newborn_pins queries, got ${wnpCalls.length}`);
    assert.equal(
      wnpCalls.every((c) => (
        c.sql.includes('WITH pin_workspaces AS')
          ? (c.sql.includes('BOOL_OR(wid =') && c.values.includes(2))
          : (/workspace_id\s*=/i.test(c.sql) && c.values.includes(2))
      )),
      true,
      'Every workspace_newborn_pins query must filter by workspace_id and bind workspaceId=2'
    );
  });
});

describe('06. Harvester UMP-First Ordering, Auto-Trigger, Ranked Guides, Cookie Router & Pidgets', () => {
  it('enforces UMP-first ordering (ingestPinsBatch BEFORE workspace_newborn_pins BEFORE newborn_run_candidates), persists rankedGuides, triggers autoSeedQualifyingPinsForGraph, and computes outlier_ratio from Pidgets pinner', async () => {
    const nowMs = Date.parse('2026-11-20T12:00:00Z');
    const freshCreatedAt = new Date(nowMs - (4 * 86_400_000)).toISOString();
    const freshCheckedAt = new Date(nowMs - (2 * 86_400_000)).toISOString();

    const sql = createMockSql((q) => {
      if (q.includes('INSERT INTO newborn_runs')) return [{ id: 501 }];
      if (q.includes('FROM workspace_settings')) {
        return [{
          workspace_id: 2,
          newborn_settings: {},
          pin_graph_rules: { auto_trigger_enabled: true, min_saves: 50, min_repins: 20, max_age_days: 30, reuse_ttl_days: 14, max_seeds_per_trigger: 10 },
          updated_at: null
        }];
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
      { match: /InterestResource\/get/i, json: { resource_response: { data: null } } },
      {
        match: /BaseSearchResource\/get/i,
        json: {
          resource_response: {
            rankedGuides: [{ term: 'bedroom', display: 'Bedroom', score: 0.9 }],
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
              aggregated_pin_data: { aggregated_stats: { saves: 300 } },
              pinner: { username: 'boholamp1', profile_url: '/boholamp1/', follower_count: 100, pin_count: 42 },
              images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/lamp1.jpg' } }
            },
            {
              id: '91000000000102',
              title: 'Boho Lamp Annotationless',
              repin_count: 130,
              aggregated_pin_data: { aggregated_stats: { saves: 250 } },
              pinner: { username: 'boholamp2', profile_url: '/boholamp2/', follower_count: 20, pin_count: 18 },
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
        folderId: 13,
        enableRelatedPins: true,
        nowMs,
        rawCookieOverride: '',
        routerOptions: {
          fetchImpl: mockFetch,
          dispatcher: null,
          discoveryBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 }),
          pidgetsBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 })
        },
        settingsOverrides: {
          qualification: { resolve_root_pin: true, max_age_days: 30, min_repin_count: 25, min_save_count: 0 },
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

      assert.equal(result.ok, true);
      assert.equal(result.resolve_root_pin, true);
      assert.ok(result.related_pins_status, 'Harvester must return related_pins_status');
      assert.equal(result.related_pins_auto_seed.triggered, true, 'Qualifying pins must trigger autoSeedQualifyingPinsForGraph');
      assert.equal(mockFetch.requests.filter((r) => /PinResource\/get/i.test(r.url)).length, 0);
      assert.equal(result.funnel.db_pre_hydrated, 2);

      // Verify exact UMP-first ordering invariant: UMP -> workspace_newborn_pins -> newborn_run_candidates
      const umpIdx = sql.calls.findIndex((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
      const wnpIdx = sql.calls.findIndex((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql));
      const nrcIdx = sql.calls.findIndex((c) => /INSERT INTO newborn_run_candidates/i.test(c.sql));
      assert.ok(umpIdx >= 0 && wnpIdx > umpIdx && nrcIdx > wnpIdx, `Expected UMP (${umpIdx}) < workspace_newborn_pins (${wnpIdx}) < newborn_run_candidates (${nrcIdx})`);

      // Verify BaseSearchResource rankedGuides persisted into keyword_expansions
      assert.ok(sql.calls.some((c) => /INSERT INTO keyword_expansions/i.test(c.sql)), 'Harvester must persist BaseSearchResource rankedGuides to keyword_expansions');

      // Verify Related Pins auto-seed wrote into cluster_seeds / campaign_pin_graph_seeds
      assert.ok(sql.calls.some((c) => /INSERT INTO (cluster_seeds|campaign_pin_graph_seeds)/i.test(c.sql)), 'Auto-trigger must persist qualifying graph seeds');

      // Verify Pidgets pinner.{follower_count, pin_count} & outlier_ratio = saves / GREATEST(follower_count, 50)
      const byId = new Map(result.candidates.map((c) => [c.pin_id, c]));
      assert.equal(byId.get('91000000000101')?.outlier_ratio, 3, '300 / GREATEST(100, 50) = 3');
      assert.equal(byId.get('91000000000101')?.pinner_pin_count, 42);
      assert.equal(byId.get('91000000000102')?.outlier_ratio, 5, '250 / GREATEST(20, 50) = 5');
      assert.equal(byId.get('91000000000102')?.pinner_pin_count, 18);

      // Zero retired table queries
      assert.equal(sql.calls.some((c) => RETIRED_TABLE_RE.test(c.sql)), false);
    } finally {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });

  it('strips x-csrftoken & cookie on ZERO_COOKIE endpoints, persists vault cookie health on 401/412/200, propagates Pidgets 429 Retry-After, and enforces live AIMD gating', async () => {
    try {
      globalPidgetsCircuitBreaker.reset();
      globalPinterestCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();

      // 1. NewbornCookieRouter strips both cookie and x-csrftoken on ZERO_COOKIE endpoints
      const seenHeaders = [];
      const zcRouter = new NewbornCookieRouter({
        rawCookie: '_pinterest_sess=secretSess; csrftoken=secretCsrf; _auth=1',
        dispatcher: null,
        fetchImpl: async (url, init = {}) => {
          seenHeaders.push({ url: String(url), headers: init.headers || {} });
          return new Response(JSON.stringify({ resource_response: { data: [] } }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
      });
      const zeroCookieEndpoints = [
        ['https://www.pinterest.com/resource/UserActivityPinsResource/get/?data=%7B%7D', 'user_activity_pins'],
        ['https://www.pinterest.com/resource/BoardsResource/get/?data=%7B%7D', 'boards_resource'],
        ['https://www.pinterest.com/resource/BoardFeedResource/get/?data=%7B%7D', 'board_feed'],
        ['https://www.pinterest.com/resource/BoardSectionsResource/get/?data=%7B%7D', 'board_sections'],
        ['https://www.pinterest.com/resource/AdvancedTypeaheadResource/get/?data=%7B%7D', 'typeahead']
      ];
      for (const [url, endpointKey] of zeroCookieEndpoints) {
        await zcRouter.requestJson(url, { endpointKey, extraHeaders: { 'X-CSRFToken': 'leaked', Cookie: 'leaked=1' } });
      }
      assert.equal(seenHeaders.length, zeroCookieEndpoints.length);
      for (const req of seenHeaders) {
        const lowerKeys = Object.keys(req.headers).map((k) => k.toLowerCase());
        assert.equal(lowerKeys.includes('cookie'), false, `ZERO_COOKIE endpoint ${req.url} must strip Cookie header`);
        assert.equal(lowerKeys.includes('x-csrftoken'), false, `ZERO_COOKIE endpoint ${req.url} must strip X-CSRFToken header`);
      }

      // 2. HTTP 401 -> immediate cookie_health='expired' without tripping breaker
      const sql401 = createMockSql(() => []);
      const breaker401 = new PinterestCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 60_000 });
      const router401 = new NewbornCookieRouter({
        rawCookie: '_pinterest_sess=vaultTok401; csrftoken=csrf401; _auth=1',
        sql: sql401, workspaceId: 2, cookieSource: 'workspace:2', discoveryBreaker: breaker401, dispatcher: null,
        fetchImpl: async () => new Response('Unauthorized', { status: 401 })
      });
      const res401 = await router401.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
      assert.equal(res401.status, 401);
      assert.equal(breaker401.getState().state, 'CLOSED');
      assert.ok(sql401.calls.some((c) => /UPDATE\s+workspace_settings/i.test(c.sql) && /cookie_health\s*=\s*'expired'/i.test(c.sql) && c.values.includes(2)));

      // 3. 3 consecutive 412s -> expired on 3rd without tripping breaker
      const sql412 = createMockSql(() => []);
      const breaker412 = new PinterestCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 60_000 });
      const router412 = new NewbornCookieRouter({
        rawCookie: '_pinterest_sess=vaultTok412; csrftoken=csrf412; _auth=1',
        sql: sql412, workspaceId: 3, cookieSource: 'workspace:3', discoveryBreaker: breaker412, dispatcher: null,
        fetchImpl: async () => new Response('Precondition Failed', { status: 412 })
      });
      const hasExpired412 = () => sql412.calls.some((c) => /UPDATE\s+workspace_settings/i.test(c.sql) && /cookie_health\s*=\s*'expired'/i.test(c.sql) && c.values.includes(3));
      await router412.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
      assert.equal(hasExpired412(), false);
      await router412.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
      assert.equal(hasExpired412(), false);
      await router412.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
      assert.equal(hasExpired412(), true);
      assert.equal(breaker412.getState().state, 'CLOSED');

      // 4. Verified 200 auth -> untested->valid once
      const sqlValid = createMockSql(() => []);
      const routerValid = new NewbornCookieRouter({
        rawCookie: '_pinterest_sess=vaultTok200; csrftoken=csrf200; _auth=1',
        sql: sqlValid, workspaceId: 4, cookieSource: 'workspace:4',
        discoveryBreaker: new PinterestCircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 60_000 }),
        dispatcher: null,
        fetchImpl: async () => new Response(JSON.stringify({ resource_response: { data: [] } }), { status: 200, headers: { 'content-type': 'application/json' } })
      });
      await routerValid.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
      await routerValid.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
      assert.equal(sqlValid.calls.filter((c) => /cookie_health\s*=\s*'valid'/i.test(c.sql) && c.values.includes(4)).length, 1);

      // 5. Pidgets 429 + Retry-After propagation
      const realPidgetsRouter = new NewbornCookieRouter({
        rawCookie: '', pidgetsBreaker: globalPidgetsCircuitBreaker, dispatcher: null,
        fetchImpl: async () => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '60' } })
      });
      await pretriageCandidatesWithPidgets(['91000000000201'], realPidgetsRouter, { concurrency: 1 });
      assert.equal(globalPidgetsCircuitBreaker.getState().consecutiveFailures, 1);
      const mockUnrecordedRouter = {
        requestJson: async () => ({ ok: false, status: 429, retryAfter: '75', breakerRecorded: false, data: null })
      };
      for (let i = 0; i < 5 && globalPidgetsCircuitBreaker.getState().state !== 'OPEN'; i++) {
        await pretriageCandidatesWithPidgets([`9100000000021${i}`], mockUnrecordedRouter, { concurrency: 1 });
      }
      assert.equal(globalPidgetsCircuitBreaker.getState().state, 'OPEN');
      assert.ok(globalPidgetsCircuitBreaker.getRemainingCooldownMs() > 50_000);
      globalPidgetsCircuitBreaker.reset();
      globalPinterestCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();

      // 6. normalizeCandidateForMasterIngest -> UMP -> live AIMD concurrency gating
      const nowMs = Date.parse('2026-11-20T12:00:00Z');
      const normalized = normalizeCandidateForMasterIngest({
        pin_id: '91000000000301', title: 'Cozy Knit Mug', is_repin: false,
        created_at_pinterest: new Date(nowMs - (3 * 86_400_000)).toISOString(),
        save_count: 180, repin_count: 90, visual_annotations: [], upload_provenance: 'PINNER_WEB', is_linkless: true,
        metadata: { deep_dna_checked_at: new Date(nowMs - (2 * 86_400_000)).toISOString() }
      });
      const prepared = prepareBatchIngestionPayload([normalized], { pillar: 'newborn' });
      assert.equal(prepared.rows[0].root_age_verified, true);

      const routerAimd = new AimdConcurrencyController();
      routerAimd.recordFailure('www.pinterest.com', 429);
      const limit = routerAimd.getLimit('www.pinterest.com');
      assert.equal(limit, 2);

      let inFlight = 0;
      let peakInFlight = 0;
      const gatedRouter = new NewbornCookieRouter({
        rawCookie: '', aimdController: routerAimd,
        discoveryBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 }),
        dispatcher: null,
        fetchImpl: async () => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 20));
          inFlight -= 1;
          return new Response(JSON.stringify({ resource_response: { data: { id: '91000000000301' } } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      });
      const results = await Promise.all(
        Array.from({ length: 6 }, () => gatedRouter.requestJson('https://www.pinterest.com/resource/PinResource/get/?data=%7B%7D', { endpointKey: 'pin_resource' }))
      );
      assert.equal(results.every((r) => r.ok === true), true);
      assert.ok(peakInFlight >= 1 && peakInFlight <= limit);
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

describe('06. Phase 4A.1 Forensic Remediation (Newborn XSS URLs, Newborn Campaign Switch Gates, Fail-Closed Fleet Dispatch)', () => {
  it('P0-2: rejects entity-encoded javascript:/data: URLs post-decode and decodes HTML entities across normalizers, hydrators, inbox, and queries', async () => {
    const xssUrl = '&#106;avascript:alert(1)';
    const dataUrl = '&#100;ata:text/html,<script>alert(1)</script>';

    // 1. formatPinterestBoardUrl rejects entity-encoded javascript:/data: schemes and preserves safe URLs
    assert.equal(formatPinterestBoardUrl(xssUrl), null, 'formatPinterestBoardUrl must reject entity-encoded javascript: URL');
    assert.equal(formatPinterestBoardUrl(dataUrl), null, 'formatPinterestBoardUrl must reject entity-encoded data: URL');
    assert.equal(formatPinterestBoardUrl('https://www.pinterest.com/chef/cozy-pasta/'), 'https://www.pinterest.com/chef/cozy-pasta/');
    assert.equal(formatPinterestBoardUrl('/chef/cozy-pasta'), 'https://www.pinterest.com/chef/cozy-pasta/');

    // 2. normalizeSurfaceCandidatePin strips entity-encoded javascript: link and decodes entities
    const normPin = normalizeSurfaceCandidatePin({
      id: '940000000001',
      title: 'Boho &amp; Brass&#174;',
      description: 'Warm &amp; Cozy',
      link: xssUrl,
      board: { name: 'Lamps &amp; Lighting', url: xssUrl }
    }, { surface: 'pin_serp_capsules', seedQuery: 'boho lamp' });
    assert.ok(normPin);
    assert.equal(normPin.destination_url, null, 'normalizeSurfaceCandidatePin must drop post-decode XSS destination_url');
    assert.equal(normPin.board_url, null, 'normalizeSurfaceCandidatePin must drop post-decode XSS board_url');
    assert.equal(normPin.title, 'Boho & Brass®');

    // 3. pretriageCandidatesWithPidgets & hydrateUserZeroCookie strip XSS URLs and decode HTML text
    const mockHydratorRouter = {
      requestJson: async (url) => {
        if (String(url).includes('pidgets')) {
          return {
            ok: true,
            status: 200,
            data: {
              data: [
                {
                  id: '940000000002',
                  title: 'Sourdough &amp; Rye&#174;',
                  description: 'Tangy &amp; Crusty',
                  link: xssUrl,
                  repin_count: 45,
                  aggregated_pin_data: { aggregated_stats: { saves: 190 } },
                  pinner: { username: 'baker_one', full_name: 'Baker &amp; Mill&#174;', follower_count: 100, pin_count: 25 },
                  board: { name: 'Bread &amp; Rolls', url: xssUrl }
                }
              ]
            }
          };
        }
        return {
          ok: true,
          status: 200,
          data: {
            resource_response: {
              data: {
                username: 'baker_one',
                full_name: 'Baker &amp; Mill&#174;',
                website_url: xssUrl,
                follower_count: 100,
                profile_reach: 12000,
                profile_views: 15000,
                pin_count: 25,
                board_count: 5
              }
            }
          }
        };
      }
    };

    const pidgetsMap = await pretriageCandidatesWithPidgets(['940000000002'], mockHydratorRouter, { concurrency: 1 });
    const pidgetRec = pidgetsMap.get('940000000002');
    assert.ok(pidgetRec);
    assert.equal(pidgetRec.destination_url, null, 'Pidgets hydrator must drop post-decode XSS link');
    assert.equal(pidgetRec.board_url, null);
    assert.equal(pidgetRec.title, 'Sourdough & Rye®');
    assert.equal(pidgetRec.pinner_full_name, 'Baker & Mill®');
    assert.equal(pidgetRec.board_name, 'Bread & Rolls');

    const userRes = await hydrateUserZeroCookie('baker_one', mockHydratorRouter);
    assert.equal(userRes.ok, true);
    assert.equal(userRes.user.website_url, null, 'hydrateUserZeroCookie must drop post-decode XSS website_url');
    assert.equal(userRes.user.display_name, 'Baker & Mill®');

    // 4. listFolderNewbornInbox & listNewbornCandidates sanitize destination_url post-decode on read
    const readSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 13, name: 'Test Folder', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
      }
      if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 1 }];
      if (/FROM workspace_newborn_pins/i.test(q)) {
        return [{
          workspace_id: 2,
          pin_id: '940000000003',
          folder_id: 13,
          stage: 'discovered',
          qualified: true,
          destination_url: xssUrl,
          title: 'Safe Pin',
          save_count: 120,
          repin_count: 55,
          golden_score: 82,
          is_golden_pin: true,
          first_surface: 'pin_serp_capsules',
          discovered_surfaces: ['pin_serp_capsules'],
          metadata: {}
        }];
      }
      return [];
    });

    const inboxOut = await listFolderNewbornInbox(readSql, { workspaceId: 2, folderId: 13 });
    assert.equal(inboxOut.items.length, 1);
    assert.equal(inboxOut.items[0].destination_url, null, 'Inbox read mapper must reject post-decode XSS destination_url');

    const listOut = await listNewbornCandidates(readSql, { workspaceId: 2, stage: 'all' });
    assert.equal(listOut.candidates.length, 1);
    assert.equal(listOut.candidates[0].destination_url, null, 'listNewbornCandidates read mapper must reject post-decode XSS destination_url');
  });

  it('P1-3 & P2-7: blocks newborn_crawl_enabled=false across enqueueNewbornRun, createFleetBackedNewbornRun & pollNewbornWatchlist, gates watchlist SQL, and fails closed in fleet dispatch', async () => {
    const disabledFolderSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{
          id: 55,
          name: 'Newborn Disabled Campaign',
          workspace_id: 2,
          serp_top_n: 20,
          serp_crawl_enabled: true,
          newborn_crawl_enabled: false,
          velocity_tracking_enabled: true,
          pin_graph_rules: {},
          metadata: {}
        }];
      }
      if (/FROM workspace_settings/i.test(q)) {
        return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {} }];
      }
      return [];
    });

    // 1. enqueueNewbornRun throws 409 CAMPAIGN_NEWBORN_CRAWL_DISABLED
    await assert.rejects(
      () => enqueueNewbornRun(disabledFolderSql, {
        workspaceId: 2,
        folderId: 55,
        seedQueries: ['boho lamp']
      }),
      (err) => err?.status === 409 && err?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED'
    );

    // 2. createFleetBackedNewbornRun throws 409 CAMPAIGN_NEWBORN_CRAWL_DISABLED
    await assert.rejects(
      () => createFleetBackedNewbornRun(disabledFolderSql, {
        workspaceId: 2,
        folderId: 55,
        seedQueries: ['boho lamp'],
        env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'owner/repo' }
      }),
      (err) => err?.status === 409 && err?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED'
    );

    // 3. runNewbornDiscovery & pollNewbornWatchlist throw 409 for explicit disabled folderId with 0 Pinterest HTTP fetches
    let unexpectedFetches = 0;
    await assert.rejects(
      () => runNewbornDiscovery(disabledFolderSql, {
        workspaceId: 2,
        folderId: 55,
        seedQueries: ['boho lamp'],
        rawCookieOverride: '',
        routerOptions: {
          fetchImpl: async () => {
            unexpectedFetches += 1;
            return new Response('{}', { status: 200 });
          }
        }
      }),
      (err) => err?.status === 409 && err?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED'
    );
    assert.equal(unexpectedFetches, 0, 'runNewbornDiscovery must throw 409 before issuing any Pinterest HTTP calls');

    await assert.rejects(
      () => pollNewbornWatchlist(disabledFolderSql, {
        workspaceId: 2,
        folderId: 55,
        rawCookieOverride: ''
      }),
      (err) => err?.status === 409 && err?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED'
    );

    // 4. pollNewbornWatchlist without folderId gates SQL with activeNewbornCampaignFilterSql (newborn_crawl_enabled)
    const activeWatchSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {} }];
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 601 }];
      return [];
    });
    await pollNewbornWatchlist(activeWatchSql, { workspaceId: 2, rawCookieOverride: '' });
    const wlQuery = activeWatchSql.calls.find((c) => /FROM workspace_newborn_pins wnp/i.test(c.sql) && /wnp\.stage\s*=\s*'watchlist'/i.test(c.sql));
    assert.ok(wlQuery, 'Expected watchlist poll SELECT query');
    assert.ok(/LEFT JOIN keyword_folders kf/i.test(wlQuery.sql), 'Watchlist poll must LEFT JOIN keyword_folders kf');
    assert.ok(/wnp\.folder_id IS NULL OR/i.test(wlQuery.sql), 'Watchlist poll must preserve unfoldered pins while gating foldered ones');
    assert.ok(activeWatchSql.calls.some((c) => /newborn_crawl_enabled/i.test(c.sql)), 'Watchlist poll must filter active campaigns via activeNewbornCampaignFilterSql');

    // 5. P2-7: isNewbornCampaignBlocked and runNewbornFleetDispatch fail closed on DB error (no silent .catch swallowing)
    const failingDbSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) throw new Error('simulated DB connection lost');
      return [];
    });
    await assert.rejects(
      () => isNewbornCampaignBlocked(failingDbSql, 55),
      /simulated DB connection lost/
    );

    const watchlistCountFailSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {} }];
      if (/FROM workspace_newborn_pins wnp/i.test(q)) throw new Error('watchlist count query failed');
      return [];
    });
    await assert.rejects(
      () => runNewbornFleetDispatch({
        sql: watchlistCountFailSql,
        parsedArgs: { targetMode: 'watchlist_poll', force: true, workspaceId: 2 },
        env: {}
      }),
      /watchlist count query failed/
    );
  });
});

describe('06. Phase 4A.2 Surgical Closure (Zero-Egress Fleet Default, auto-run Fleet Dispatch & Cluster Folder 409 Gate)', () => {
  it('P1-2 & P2-3: enforces 503 GITHUB_TOKEN_MISSING without downgrade on resolveExecutionMode / discover / auto-run, dispatches auto-run via GHA fleet, and blocks cluster/hunt tied to disabled folder with 409', async () => {
    // 1. resolveExecutionMode defaults to 'fleet' and NEVER downgrades 'auto' or default to 'direct' when token missing
    const noTokDefault = resolveExecutionMode({});
    assert.equal(noTokDefault.mode, 'fleet');
    assert.equal(noTokDefault.status, 503);
    assert.equal(noTokDefault.error, 'GITHUB_TOKEN_MISSING');

    const noTokAuto = resolveExecutionMode({ requestedMode: 'auto', keywordsCount: 1, estimatedPins: 100, env: {} });
    assert.equal(noTokAuto.mode, 'fleet');
    assert.equal(noTokAuto.status, 503);
    assert.equal(noTokAuto.error, 'GITHUB_TOKEN_MISSING');

    const explicitDirect = resolveExecutionMode({ requestedMode: 'direct', env: {} });
    assert.equal(explicitDirect.mode, 'direct');
    assert.equal(explicitDirect.error, undefined);

    const patAuto = resolveExecutionMode({ requestedMode: 'auto', env: { GITHUB_PAT: 'pat_tok' } });
    assert.equal(patAuto.mode, 'fleet');
    assert.equal(patAuto.hasGitHubToken, true);

    // 2. assertClusterInWorkspace selects folder_id
    const clusterStateSql = createMockSql(() => [{ id: 77, workspace_id: 2, folder_id: 55 }]);
    const clusterMeta = await assertClusterInWorkspace(clusterStateSql, 77, 2);
    assert.equal(clusterMeta.folder_id, 55);
    assert.ok(/SELECT\s+id,\s*workspace_id,\s*folder_id\s+FROM\s+newborn_keyword_clusters/i.test(clusterStateSql.calls[0].sql));

    // 3. HTTP routes: POST /api/newborn/discover & POST /api/newborn/auto-run fail closed 503 without GITHUB_TOKEN (0 fetches)
    const routeSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) {
        return [
          { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'fleet', newborn_settings: {}, pin_graph_rules: {} }];
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 888, workspace_id: 2, status: 'queued', execution_mode: 'fleet' }];
      if (/FROM newborn_keyword_clusters/i.test(q)) {
        return [{ id: 77, workspace_id: 2, folder_id: 55, seed_keyword: 'boho lamp', keywords: [] }];
      }
      if (/FROM keyword_folders/i.test(q)) {
        return [{
          id: 55, name: 'Newborn Disabled Folder', workspace_id: 2,
          serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: false, velocity_tracking_enabled: true,
          pin_graph_rules: {}, metadata: {}
        }];
      }
      return [];
    });

    const appNoToken = makeTestApp({ sql: routeSql, env: {} });
    let outboundWithoutToken = 0;
    try {
      await withMockedGlobalFetch(
        async () => {
          outboundWithoutToken += 1;
          return new Response('{}', { status: 200 });
        },
        async () => {
          const disc503 = await appNoToken.inject({
            method: 'POST',
            url: '/api/newborn/discover',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ seed_queries: ['boho lamp'] })
          });
          assert.equal(disc503.statusCode, 503);
          assert.equal(disc503.json().error, 'GITHUB_TOKEN_MISSING');

          const auto503 = await appNoToken.inject({
            method: 'POST',
            url: '/api/newborn/auto-run',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ seed_queries: ['boho lamp'] })
          });
          assert.equal(auto503.statusCode, 503);
          assert.equal(auto503.json().error, 'GITHUB_TOKEN_MISSING');
        }
      );
      assert.equal(outboundWithoutToken, 0, 'Must perform 0 outbound HTTP calls when GITHUB_TOKEN is missing');
    } finally {
      await appNoToken.close();
    }

    // 4. With GITHUB_TOKEN: POST /api/newborn/auto-run dispatches newborn-hunter.yml (202, fleet, 0 Pinterest calls),
    //    AND POST /api/newborn/cluster/hunt with cluster_id=77 (omitting folder_id) inherits cluster.folder_id=55 and returns 409!
    const appWithToken = makeTestApp({
      sql: routeSql,
      env: { GITHUB_TOKEN: 'ghp_test_tok', GITHUB_REPOSITORY: 'owner/repo' }
    });
    const dispatchedUrls = [];
    try {
      await withMockedGlobalFetch(
        async (url) => {
          dispatchedUrls.push(String(url));
          return new Response(null, { status: 204 });
        },
        async () => {
          const auto202 = await appWithToken.inject({
            method: 'POST',
            url: '/api/newborn/auto-run',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ seed_queries: ['boho lamp'] })
          });
          assert.equal(auto202.statusCode, 202);
          const autoJson = auto202.json();
          assert.equal(autoJson.execution_mode, 'fleet');
          assert.equal(autoJson.workflow, 'newborn-hunter.yml');
          assert.equal(dispatchedUrls.length, 1);
          assert.ok(dispatchedUrls[0].includes('newborn-hunter.yml'));

          const clusterHunt409 = await appWithToken.inject({
            method: 'POST',
            url: '/api/newborn/cluster/hunt',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ cluster_id: 77, keywords: ['boho lamp'] })
          });
          assert.equal(clusterHunt409.statusCode, 409, `Expected 409 for cluster tied to disabled folder, got ${clusterHunt409.statusCode}: ${clusterHunt409.body}`);
          assert.equal(clusterHunt409.json().error, 'CAMPAIGN_NEWBORN_CRAWL_DISABLED');
          assert.equal(dispatchedUrls.length, 1, 'Blocked cluster/hunt must NOT dispatch GHA or Pinterest HTTP requests');
        }
      );
    } finally {
      await appWithToken.close();
    }
  });
});

describe('06. Phase 4A.3 Closure (Newborn Folder 409 Before Token/Payload Checks, Cluster Folder Inheritance, Stage 0 Cluster Block & Mode 400 Validation)', () => {
  it('P2-1 & P2-3: enforces 409 CAMPAIGN_NEWBORN_CRAWL_DISABLED upfront across all Newborn routes, run-queue, fleet-dispatch & Stage 0, plus mode 400 validation', async () => {
    const disabledClusterSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) {
        return [
          { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'fleet', newborn_settings: {}, pin_graph_rules: {} }];
      if (/FROM newborn_runs/i.test(q)) return [{ id: 901, workspace_id: 2, folder_id: 55, cluster_id: 77, status: 'queued', run_type: 'discovery', selected_keywords: ['boho lamp'], seed_queries: ['boho lamp'], config_snapshot: {}, shards_total: 1 }];
      if (/FROM newborn_keyword_clusters/i.test(q)) {
        return [{ id: 77, workspace_id: 2, folder_id: 55, seed_keyword: 'boho lamp', keywords: [{ keyword: 'boho lamp' }] }];
      }
      if (/is_active_newborn/i.test(q)) return [{ id: 55, is_active_newborn: false }];
      if (/FROM keyword_folders/i.test(q)) {
        return [{
          id: 55, name: 'Disabled Newborn', workspace_id: 2,
          serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: false, velocity_tracking_enabled: true,
          pin_graph_rules: {}, metadata: {}
        }];
      }
      return [];
    });

    // 1. assertNewbornFolderEnabled throws 409 directly
    await assert.rejects(
      () => assertNewbornFolderEnabled(disabledClusterSql, 55, 2),
      (err) => err?.status === 409 && err?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED'
    );

    // 2. Even WITHOUT GITHUB_TOKEN and WITHOUT body.keywords, routes return 409 upfront (BEFORE 400/503), and invalid mode on /fleet-dispatch returns 400
    const noTokApp = makeTestApp({ sql: disabledClusterSql, env: {} });
    let outboundDials = 0;
    try {
      await withMockedGlobalFetch(
        async () => {
          outboundDials += 1;
          return new Response(null, { status: 204 });
        },
        async () => {
          const bareCluster409 = await noTokApp.inject({
            method: 'POST', url: '/api/newborn/cluster/hunt',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ cluster_id: 77 })
          });
          assert.equal(bareCluster409.statusCode, 409);
          assert.equal(bareCluster409.json().error, 'CAMPAIGN_NEWBORN_CRAWL_DISABLED');

          const disc409 = await noTokApp.inject({
            method: 'POST', url: '/api/newborn/discover',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ folder_id: 55, seed_queries: ['boho lamp'] })
          });
          assert.equal(disc409.statusCode, 409);

          const snow409 = await noTokApp.inject({
            method: 'POST', url: '/api/newborn/snowball',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ folder_id: 55, seed_pin_ids: ['123456789012'] })
          });
          assert.equal(snow409.statusCode, 409);

          const auto409 = await noTokApp.inject({
            method: 'POST', url: '/api/newborn/auto-run',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ folder_id: 55 })
          });
          assert.equal(auto409.statusCode, 409);

          const fdFolder409 = await noTokApp.inject({
            method: 'POST', url: '/api/newborn/fleet-dispatch',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ folder_id: 55, mode: 'discovery' })
          });
          assert.equal(fdFolder409.statusCode, 409);

          const fdRun409 = await noTokApp.inject({
            method: 'POST', url: '/api/newborn/fleet-dispatch',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ run_id: 901, mode: 'db_run' })
          });
          assert.equal(fdRun409.statusCode, 409);

          const fdCluster409 = await noTokApp.inject({
            method: 'POST', url: '/api/newborn/fleet-dispatch',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ cluster_id: 77, mode: 'discovery' })
          });
          assert.equal(fdCluster409.statusCode, 409);

          const fdBadMode400 = await noTokApp.inject({
            method: 'POST', url: '/api/newborn/fleet-dispatch',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ mode: 'bogus_mode' })
          });
          assert.equal(fdBadMode400.statusCode, 400);
          assert.equal(fdBadMode400.json().error, 'BAD_REQUEST');
        }
      );
      assert.equal(outboundDials, 0, 'Blocked / invalid Newborn routes must make 0 outbound HTTP calls');
    } finally {
      await noTokApp.close();
    }

    // 3. Bare cluster/hunt { cluster_id } on enabled folder falls back to clusterRow.keywords and dispatches fleet 202
    const enabledClusterSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) {
        return [
          { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'fleet', newborn_settings: {}, pin_graph_rules: {} }];
      if (/FROM newborn_keyword_clusters/i.test(q)) {
        return [{ id: 78, workspace_id: 2, folder_id: 56, seed_keyword: 'boho lamp', keywords: [{ keyword: 'boho lamp' }, { keyword: 'rattan lamp' }] }];
      }
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 56, name: 'Enabled Newborn', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
      }
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 902, workspace_id: 2, folder_id: 56, status: 'queued', execution_mode: 'fleet' }];
      return [];
    });
    const enabledApp = makeTestApp({ sql: enabledClusterSql, env: { GITHUB_PAT: 'pat_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      const okBareCluster = await withMockedGlobalFetch(
        async () => new Response(null, { status: 204 }),
        () => enabledApp.inject({
          method: 'POST', url: '/api/newborn/cluster/hunt',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ cluster_id: 78 })
        })
      );
      assert.equal(okBareCluster.statusCode, 202);
      assert.equal(okBareCluster.json().selected_keywords_count, 2);
    } finally {
      await enabledApp.close();
    }

    // 4. enqueueNewbornRun & createFleetBackedNewbornRun derive effectiveFolderId from clusterRow.folder_id (409 when disabled, stored on newborn_runs when enabled)
    await assert.rejects(
      () => enqueueNewbornRun(disabledClusterSql, { workspaceId: 2, clusterId: 77, seedQueries: ['boho lamp'] }),
      (err) => err?.status === 409 && err?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED'
    );
    await assert.rejects(
      () => createFleetBackedNewbornRun(disabledClusterSql, { workspaceId: 2, clusterId: 77, seedQueries: ['boho lamp'], env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } }),
      (err) => err?.status === 409 && err?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED'
    );
    const fleetCreated = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => createFleetBackedNewbornRun(enabledClusterSql, { workspaceId: 2, clusterId: 78, seedQueries: ['boho lamp'], env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } })
    );
    assert.equal(fleetCreated.ok, true);
    const insertRunCall = enabledClusterSql.calls.find((c) => /INSERT INTO newborn_runs/i.test(c.sql));
    assert.ok(insertRunCall && insertRunCall.values.includes(56), 'createFleetBackedNewbornRun must persist clusterRow.folder_id in newborn_runs.folder_id');

    // 5. Stage 0 runNewbornFleetDispatch blocks resolvedClusterId tied to disabled folder (both db_run and non-db_run)
    const stage0BlockedDisc = await runNewbornFleetDispatch({
      sql: disabledClusterSql,
      parsedArgs: { targetMode: 'discovery', clusterId: 77, seedQueries: ['boho lamp'], force: true, workspaceId: 2 },
      env: {}
    });
    assert.equal(stage0BlockedDisc.skipReason, 'folder_paused_or_blocked');
    assert.equal(stage0BlockedDisc.taskCount, 0);

    const dbRunNoFolderSql = createMockSql((q) => {
      if (/FROM newborn_runs/i.test(q)) return [{ id: 905, workspace_id: 2, folder_id: null, cluster_id: 77, status: 'queued', run_type: 'discovery', selected_keywords: ['boho lamp'], config_snapshot: {}, shards_total: 1 }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {} }];
      if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 0 }];
      if (/FROM newborn_keyword_clusters/i.test(q)) return [{ folder_id: 55 }];
      if (/is_active_newborn/i.test(q)) return [{ id: 55, is_active_newborn: false }];
      return [];
    });
    const stage0BlockedDbRun = await runNewbornFleetDispatch({
      sql: dbRunNoFolderSql,
      parsedArgs: { targetMode: 'db_run', runId: 905, force: true, workspaceId: 2 },
      env: {}
    });
    assert.equal(stage0BlockedDbRun.skipReason, 'folder_paused_or_blocked');
    assert.equal(stage0BlockedDbRun.taskCount, 0);
    const cancelUpdate = dbRunNoFolderSql.calls.find(
      (c) => /UPDATE newborn_runs/i.test(c.sql) && /status\s*=\s*'cancelled'/i.test(c.sql)
    );
    assert.ok(cancelUpdate, 'Stage 0 db_run skip on paused/blocked folder must cancel the queued newborn_runs row');
    assert.ok(cancelUpdate.values.includes(905), 'Cancel UPDATE must target resolvedRunId 905');
  });

  it('blocks metadata-paused Newborn folders (status paused/archived, pause_crawlers, block_fleet, pause_newborn) with 409 FOLDER_CRAWLING_PAUSED, 0 DB inserts, 0 outbound dials, and cancels pre-queued Stage 0 db_run rows', async () => {
    const filterSql = ACTIVE_NEWBORN_CAMPAIGN_FILTER_SQL('kf');
    assert.match(filterSql, /pause_newborn/i);
    assert.match(filterSql, /pause_crawlers/i);
    assert.match(filterSql, /block_fleet/i);
    assert.match(filterSql, /newborn_crawl_enabled/i);

    assert.equal(isCampaignFolderMetadataPaused({ status: 'active' }), false);
    assert.equal(isCampaignFolderMetadataPaused('{"pause_crawlers":true}'), true);
    assert.equal(isCampaignFolderMetadataPaused({ pause_newborn: true }), false);
    assert.equal(isNewbornFolderPaused({ newborn_crawl_enabled: true, metadata: '{"pause_newborn":true}' }), true);
    assert.equal(isNewbornFolderPaused({ newborn_crawl_enabled: true, metadata: { status: 'active' } }), false);
    assert.equal(isNewbornFolderPaused({ newborn_crawl_enabled: false, metadata: {} }), true);

    const pausedMetadatas = [
      { status: 'paused' },
      { status: 'archived' },
      { pause_crawlers: true },
      { block_fleet: true },
      { pause_newborn: true }
    ];

    for (const meta of pausedMetadatas) {
      assert.equal(
        isCampaignFolderMetadataPaused(meta),
        !meta.pause_newborn,
        `Unexpected campaign-wide metadata pause result for ${JSON.stringify(meta)}`
      );
      assert.equal(isNewbornFolderPaused({ newborn_crawl_enabled: true, metadata: meta }), true);

      const pausedSql = createMockSql((q) => {
        if (/FROM keyword_folders/i.test(q)) {
          return [{
            id: 61,
            name: 'Paused Meta Folder',
            workspace_id: 2,
            serp_top_n: 20,
            serp_crawl_enabled: true,
            newborn_crawl_enabled: true,
            velocity_tracking_enabled: true,
            pin_graph_rules: {},
            metadata: meta
          }];
        }
        return [];
      });

      await assert.rejects(
        () => assertNewbornFolderEnabled(pausedSql, 61, 2),
        (err) => err?.status === 409 && err?.code === 'FOLDER_CRAWLING_PAUSED'
      );
      await assert.rejects(
        () => enqueueNewbornRun(pausedSql, { workspaceId: 2, folderId: 61, seedQueries: ['boho lamp'] }),
        (err) => err?.status === 409 && err?.code === 'FOLDER_CRAWLING_PAUSED'
      );

      let dials = 0;
      await withMockedGlobalFetch(
        async () => {
          dials++;
          return new Response(null, { status: 204 });
        },
        async () => {
          await assert.rejects(
            () => createFleetBackedNewbornRun(pausedSql, {
              workspaceId: 2,
              folderId: 61,
              seedQueries: ['boho lamp'],
              env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' }
            }),
            (err) => err?.status === 409 && err?.code === 'FOLDER_CRAWLING_PAUSED'
          );
        }
      );
      assert.equal(dials, 0, 'Metadata-paused fleet run must make 0 outbound HTTP dials');
      assert.equal(
        pausedSql.calls.some((c) => /INSERT INTO newborn_runs/i.test(c.sql)),
        false,
        `Metadata-paused folder (${JSON.stringify(meta)}) must insert 0 newborn_runs rows`
      );
    }

    // Route-level 409 verification across Newborn HTTP endpoints for metadata pause_newborn: true
    const routeSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) {
        return [
          { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'fleet', newborn_settings: {}, pin_graph_rules: {} }];
      if (/FROM newborn_keyword_clusters/i.test(q)) {
        return [{ id: 88, workspace_id: 2, folder_id: 61, seed_keyword: 'boho lamp', keywords: [{ keyword: 'boho lamp' }] }];
      }
      if (/FROM keyword_folders/i.test(q)) {
        return [{
          id: 61,
          name: 'Paused Newborn',
          workspace_id: 2,
          serp_top_n: 20,
          serp_crawl_enabled: true,
          newborn_crawl_enabled: true,
          velocity_tracking_enabled: true,
          pin_graph_rules: {},
          metadata: { pause_newborn: true }
        }];
      }
      return [];
    });

    const app = makeTestApp({ sql: routeSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      let routeDials = 0;
      await withMockedGlobalFetch(
        async () => {
          routeDials++;
          return new Response(null, { status: 204 });
        },
        async () => {
          const headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };
          const cases = [
            ['/api/newborn/discover', { folder_id: 61, seed_queries: ['boho lamp'] }],
            ['/api/newborn/snowball', { folder_id: 61, seed_pin_ids: ['123456789012'] }],
            ['/api/newborn/auto-run', { folder_id: 61 }],
            ['/api/newborn/cluster/hunt', { cluster_id: 88 }],
            ['/api/newborn/fleet-dispatch', { folder_id: 61, mode: 'discovery' }]
          ];
          for (const [url, body] of cases) {
            const res = await app.inject({ method: 'POST', url, headers, payload: JSON.stringify(body) });
            assert.equal(res.statusCode, 409, `${url} must return 409 when folder metadata has pause_newborn: true`);
          }
        }
      );
      assert.equal(routeDials, 0, 'Metadata-paused routes must make 0 outbound HTTP calls');
      assert.equal(routeSql.calls.some((c) => /INSERT INTO newborn_runs/i.test(c.sql)), false);
    } finally {
      await app.close();
    }
  });

  it('Phase 4A.5 P2-2: sanitizes javascript:, &#106;avascript:, and control-char URLs across GET /api/newborn/candidates, /api/newborn/candidates/:pin_id, and folder inbox while preserving valid https://i.pinimg.com and /chef/board/ URLs', async () => {
    const validImg = 'https://i.pinimg.com/736x/aa/bb/cc/safe-newborn.jpg';
    const validAvatar = 'https://i.pinimg.com/280x280_RS/aa/bb/chef.jpg';

    assert.equal(formatPinterestBoardUrl('java&#x09;script:alert(1)'), null);
    assert.equal(formatPinterestBoardUrl('/chef/board/'), 'https://www.pinterest.com/chef/board/');
    const extractedAnns = extractPinAnnotationsDetailed({
      annotations_with_links: [
        { name: 'Bad Tag', url: 'javascript:alert(1)' },
        { name: 'Safe Tag', url: '/ideas/safe-tag/9876543/' }
      ]
    });
    assert.equal(extractedAnns.find((a) => a.name === 'Bad Tag').url, null);
    assert.equal(extractedAnns.find((a) => a.name === 'Safe Tag').url, '/ideas/safe-tag/9876543/');

    const poisonedRow = {
      workspace_id: 1,
      pin_id: '888111222333444',
      stage: 'discovered',
      title: 'Poison &amp; Newborn',
      description: 'Desc &amp; Text',
      alt_text: 'Cozy &amp; Bright',
      image_url: '&#106;avascript:alert(1)',
      destination_url: 'java&#x09;script:alert(2)',
      board_url: 'javascript:alert(3)',
      discovery_board_url: 'java&#x09;script:alert(4)',
      pin_board_url: '&#106;avascript:alert(5)',
      visual_annotations: [
        { name: 'Tag &amp; Bad', url: 'javascript:alert(6)' },
        { name: 'Tag Safe', url: '/ideas/tag-safe/123456/' }
      ],
      metadata: {
        image_url: 'javascript:alert(7)',
        avatar_url: '&#106;avascript:alert(8)',
        pinner_avatar_url: 'java&#x09;script:alert(9)',
        destination_url: 'javascript:alert(10)',
        board_url: '&#106;avascript:alert(11)',
        board_cover_url: 'javascript:alert(12)',
        board_thumbnail_url: '&#106;avascript:alert(13)',
        video_url: 'java&#x09;script:alert(14)',
        utm_link: 'javascript:alert(15)',
        tracked_link: '&#106;avascript:alert(16)',
        canonical_pin_url: 'javascript:alert(17)',
        seo_canonical_url: '&#106;avascript:alert(18)',
        profile_url: 'javascript:alert(19)',
        url: 'vbscript:msgbox(1)',
        pinner: { image_small_url: 'javascript:alert(20)' },
        domain_official_user: { avatar_url: '&#106;avascript:alert(21)', profile_url: 'javascript:alert(22)' },
        annotations_with_links: [
          { name: 'Meta Ann', url: 'javascript:alert(23)', link: 'vbscript:msgbox(2)' },
          { name: 'Good Meta Ann', url: '/ideas/good-meta/555555/' }
        ],
        rich_metadata: { url: 'javascript:alert(24)', favicon_link: '&#106;avascript:alert(25)', image_url: validImg },
        seo_related_interests: [
          { name: 'Bad Rel', url: 'javascript:alert(26)', image_url: 'data:text/html,xss' },
          { name: 'Good Rel', url: '/ideas/good-rel/666666/', image_url: validImg }
        ],
        canonical_pin: { entity_id: '123456789012', url: 'javascript:alert(27)' }
      }
    };
    const safeRow = {
      workspace_id: 1,
      pin_id: '888111222333555',
      stage: 'discovered',
      title: 'Safe Newborn',
      alt_text: 'Clean Alt',
      image_url: validImg,
      destination_url: 'https://example.com/ok',
      board_url: '/chef/dinner-recipes/',
      discovery_board_url: '/chef/dinner-recipes/',
      pin_board_url: '/chef/dinner-recipes/',
      visual_annotations: [{ name: 'Safe', url: '/ideas/safe/999999/' }],
      metadata: {
        image_url: validImg,
        avatar_url: validAvatar,
        board_url: '/chef/dinner-recipes/',
        board_cover_url: validImg
      }
    };

    const candSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 12, name: 'Inbox Folder', workspace_id: 1, metadata: {} }];
      }
      if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 2 }];
      if (/FILTER \(WHERE stage = 'discovered'\)/i.test(q)) {
        return [{ discovered: 2, watchlist: 0, promoted: 0, discarded: 0 }];
      }
      if (/FROM workspace_newborn_pins wnp/i.test(q) && /wnp\.pin_id =/i.test(q)) {
        return [poisonedRow];
      }
      if (/FROM workspace_newborn_pins wnp/i.test(q)) {
        return [poisonedRow, safeRow];
      }
      return [];
    });

    const app = makeTestApp({ sql: candSql });
    try {
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/newborn/candidates',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(listRes.statusCode, 200);
      const listBody = listRes.json();
      assert.equal(/javascript:|&#106;|vbscript:|data:text\/html/i.test(JSON.stringify(listBody)), false, 'GET /api/newborn/candidates must contain 0 dangerous URL schemes');
      assert.equal(listBody.candidates[0].image_url, null);
      assert.equal(listBody.candidates[0].alt_text, 'Cozy & Bright');
      assert.equal(listBody.candidates[0].destination_url, null);
      assert.equal(listBody.candidates[0].metadata.image_url, undefined);
      assert.equal(listBody.candidates[0].metadata.avatar_url, undefined);
      assert.equal(listBody.candidates[0].metadata.pinner_avatar_url, undefined);
      assert.equal(listBody.candidates[0].metadata.board_url, undefined);
      assert.equal(listBody.candidates[0].metadata.board_cover_url, undefined);
      assert.equal(listBody.candidates[0].metadata.board_thumbnail_url, undefined);
      assert.equal(listBody.candidates[0].metadata.annotations_with_links[0].url, undefined);
      assert.equal(listBody.candidates[0].metadata.annotations_with_links[1].url, '/ideas/good-meta/555555/');
      assert.equal(listBody.candidates[0].metadata.rich_metadata.image_url, validImg);
      assert.equal(listBody.candidates[0].visual_annotations[0].url, undefined);
      assert.equal(listBody.candidates[0].visual_annotations[1].url, '/ideas/tag-safe/123456/');
      assert.equal(listBody.candidates[1].image_url, validImg);
      assert.equal(listBody.candidates[1].board_url, 'https://www.pinterest.com/chef/dinner-recipes/');
      assert.equal(listBody.candidates[1].metadata.board_url, '/chef/dinner-recipes/');
      assert.equal(listBody.candidates[1].metadata.board_cover_url, validImg);
      assert.equal(listBody.candidates[1].metadata.avatar_url, validAvatar);

      const detailRes = await app.inject({
        method: 'GET',
        url: '/api/newborn/candidates/888111222333444',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(detailRes.statusCode, 200);
      const detailBody = detailRes.json();
      assert.equal(/javascript:|&#106;|vbscript:|data:text\/html/i.test(JSON.stringify(detailBody)), false, 'GET /api/newborn/candidates/:pin_id must contain 0 dangerous URL schemes');
      assert.equal(detailBody.candidate.image_url, null);
      assert.equal(detailBody.candidate.alt_text, 'Cozy & Bright');
    } finally {
      await app.close();
    }

    const inboxRes = await listFolderNewbornInbox(candSql, { workspaceId: 1, folderId: 12 });
    assert.equal(/javascript:|&#106;|vbscript:|data:text\/html/i.test(JSON.stringify(inboxRes)), false, 'listFolderNewbornInbox must contain 0 dangerous URL schemes');
    assert.equal(inboxRes.items[0].image_url, null);
    assert.equal(inboxRes.items[0].metadata.board_cover_url, undefined);
    assert.equal(inboxRes.items[1].image_url, validImg);
    assert.equal(inboxRes.items[1].metadata.board_url, '/chef/dinner-recipes/');

    // fetchNewbornCandidateAccounts sanitizes visual_annotations, avatar_url, and website_url
    const acctSql = createMockSql((q) => {
      if (/FROM workspace_newborn_pins wnp/i.test(q)) {
        return [{
          workspace_id: 1,
          pin_id: '888111222333777',
          stage: 'discovered',
          is_hydrated: true,
          pinner_username: 'acct_chef',
          title: 'Acct &amp; Pin',
          board_name: 'Acct &amp; Board',
          image_url: validImg,
          visual_annotations: [
            { name: 'Bad Ann', url: 'javascript:alert(1)', link: 'vbscript:msgbox(1)' },
            { name: 'Good Ann', url: '/ideas/good-ann/777777/' }
          ],
          metadata: {}
        }];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, newborn_settings: {} }];
      return [];
    });
    const acctRes = await fetchNewbornCandidateAccounts(acctSql, ['888111222333777'], {
      workspaceId: 1,
      routerOptions: {
        fetchImpl: async () => new Response(JSON.stringify({
          resource_response: {
            data: {
              username: 'acct_chef',
              full_name: 'Acct &amp; Chef',
              image_xlarge_url: '&#106;avascript:alert(1)',
              website_url: 'javascript:alert(2)',
              follower_count: 1000,
              monthly_views: 50000,
              pin_count: 120
            }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
    });
    assert.equal(acctRes.ok, true);
    assert.equal(/javascript:|&#106;|vbscript:|data:text\/html/i.test(JSON.stringify(acctRes)), false, 'fetchNewbornCandidateAccounts must contain 0 dangerous URL schemes');
    assert.equal(acctRes.results[0].avatar_url, null);
    assert.equal(acctRes.results[0].website_url, null);
    assert.equal(acctRes.results[0].visual_annotations[0].url, undefined);
    assert.equal(acctRes.results[0].visual_annotations[0].link, undefined);
    assert.equal(acctRes.results[0].visual_annotations[1].url, '/ideas/good-ann/777777/');
  });

  it('Phase 4A.6: enforces canonical // protocol-relative allowlist, sanitizes Newborn clusters/crossover/launchpad/intraday_checkpoints, and returns 400 on folder-less WS2 promote', async () => {
    const validImg = 'https://i.pinimg.com/736x/aa/bb/safe.jpg';

    // 1. Protocol-relative allowlist, recursive *_url/*_link/*_href, malformed JSON fallback & intraday_checkpoints recursion
    assert.equal(formatPinterestBoardUrl('//evil.example.com/chef/board/'), null);
    assert.equal(formatPinterestBoardUrl('//pinterest.co.evil.io/chef/board/'), null);
    assert.equal(formatPinterestBoardUrl('//www.pinterest.com/chef/board/'), 'https://www.pinterest.com/chef/board/');
    assert.deepEqual(sanitizeNewbornWireMetadata('{invalid-json-javascript:alert(1)'), {});
    const nbMeta = sanitizeNewbornWireMetadata({
      board_url: '//evil.example.com/board',
      idea_url: '//www.pinterest.com/ideas/boho/12345/',
      thumbnail_url: '&#106;avascript:alert(1)',
      promo_href: 'vbscript:msgbox(1)',
      cdn_image_url: '//i.pinimg.com/736x/ok.jpg',
      intraday_checkpoints: [{ recorded_at: '2026-11-28', metadata: { image_url: '&#106;avascript:alert(1)', thumbnail_url: '&#x6a;avascript:alert(1)', board_url: '/chef/ok/' } }]
    });
    assert.equal(nbMeta.board_url, undefined);
    assert.equal(nbMeta.idea_url, 'https://www.pinterest.com/ideas/boho/12345/');
    assert.equal(nbMeta.thumbnail_url, undefined);
    assert.equal(nbMeta.promo_href, undefined);
    assert.equal(nbMeta.cdn_image_url, 'https://i.pinimg.com/736x/ok.jpg');
    assert.equal(nbMeta.intraday_checkpoints[0].metadata.image_url, undefined);
    assert.equal(nbMeta.intraday_checkpoints[0].metadata.thumbnail_url, undefined);
    assert.equal(nbMeta.intraday_checkpoints[0].metadata.board_url, '/chef/ok/');

    // 2. Clusters read sanitizer (listNewbornKeywordClusters + getNewbornKeywordClusterById)
    const clusterSql = createMockSql(() => [{
      id: 44,
      workspace_id: 1,
      seed_keyword: 'boho lamp',
      metadata: { image_url: 'javascript:alert(1)', idea_url: '//evil.example.com/x' },
      idea_page: { idea_url: '&#106;avascript:alert(2)', image_url: validImg },
      keywords: [
        { keyword: 'boho lamp', idea_url: 'javascript:alert(3)', image_url: 'java&#x09;script:alert(4)' },
        { keyword: 'rattan lamp', idea_url: '/ideas/rattan-lamp/987654/', image_url: validImg }
      ],
      discovered_accounts: [
        { username: 'bad', profile_url: 'javascript:alert(5)', avatar_url: '&#106;avascript:alert(6)', website_url: 'data:text/html,x' },
        { username: 'ok', profile_url: '/ok/', avatar_url: validImg, website_url: 'https://example.com' }
      ]
    }]);
    const listClusters = await listNewbornKeywordClusters(clusterSql, { workspaceId: 1 });
    const singleCluster = await getNewbornKeywordClusterById(clusterSql, 44, { workspaceId: 1 });
    assert.equal(/javascript:|&#106;|evil\.example|data:text\/html/i.test(JSON.stringify(listClusters)), false);
    assert.equal(/javascript:|&#106;|evil\.example|data:text\/html/i.test(JSON.stringify(singleCluster)), false);
    assert.equal(singleCluster.idea_page.image_url, validImg);
    assert.equal(singleCluster.keywords[1].idea_url, '/ideas/rattan-lamp/987654/');
    assert.equal(singleCluster.discovered_accounts[1].avatar_url, validImg);

    // 3. Crossover matrix idea_url sanitizer
    const matrix = buildNewbornCrossoverMatrix([
      {
        pin_id: '900000000001',
        board_name: 'Boho Living',
        visual_annotations: [
          { name: 'Bad Xss Tag', url: 'javascript:alert(1)' },
          { name: 'Evil Proto Tag', url: '//evil.example.com/ideas/foo/12345/' },
          { name: 'Safe Idea Tag', url: '/ideas/boho-living/912345/' }
        ]
      }
    ]);
    assert.equal(matrix.find((m) => m.term === 'bad xss tag').idea_url, null);
    assert.equal(matrix.find((m) => m.term === 'evil proto tag').idea_url, null);
    assert.equal(matrix.find((m) => m.term === 'safe idea tag').idea_url, 'https://www.pinterest.com/ideas/boho-living/912345/');

    // 4. Launchpad cached trends sanitizer
    const launchSql = createMockSql((q) => {
      if (/FROM trends_cache/i.test(q)) {
        return [{
          payload: {
            trends: [{
              term: 'autumn decor',
              image_url: '&#106;avascript:alert(1)',
              idea_url: 'javascript:alert(2)',
              popular_pins: [
                { pin_id: '900000000002', image_url: 'java&#x09;script:alert(3)', destination_url: 'javascript:alert(4)' },
                { pin_id: '900000000003', image_url: validImg, destination_url: 'https://example.com/autumn' }
              ]
            }],
            fetched_limit: 50
          },
          expires_at: new Date(Date.now() + 3600_000).toISOString()
        }];
      }
      return [];
    });
    const lpFeed = await getNewbornLaunchpadFeed(launchSql, { workspaceId: 1 });
    assert.equal(/javascript:|&#106;/i.test(JSON.stringify(lpFeed)), false);
    assert.equal(lpFeed.trends[0].image_url, undefined);
    assert.equal(lpFeed.trends[0].popular_pins[0].image_url, undefined);
    assert.equal(lpFeed.trends[0].popular_pins[1].image_url, validImg);

    // 5. Folder-less WS2 POST /api/newborn/promote with keyword promotion returns 400 BAD_REQUEST (not 500)
    const ws2NoFolderSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) {
        return [
          { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'WS2 Empty', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/FROM workspace_newborn_pins wnp/i.test(q)) {
        return [{
          workspace_id: 2,
          pin_id: '900000000010',
          stage: 'discovered',
          seed_query: 'ws2 orphan keyword',
          title: 'WS2 Pin',
          visual_annotations: ['ws2 orphan keyword'],
          metadata: {}
        }];
      }
      if (/FROM keyword_folders/i.test(q)) return [];
      return [];
    });
    const promoteApp = makeTestApp({ sql: ws2NoFolderSql });
    try {
      const res = await promoteApp.inject({
        method: 'POST',
        url: '/api/newborn/promote',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({
          pin_ids: ['900000000010'],
          promote_top_annotation_as_keyword: true,
          keyword: 'ws2 orphan keyword'
        })
      });
      assert.equal(res.statusCode, 400, 'Folder-less WS2 promote with keyword must return 400 BAD_REQUEST');
      assert.equal(res.json().error, 'BAD_REQUEST');
    } finally {
      await promoteApp.close();
    }
  });
});
