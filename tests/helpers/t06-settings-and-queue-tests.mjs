/**
 * tests/helpers/t06-settings-and-queue-tests.mjs
 *
 * Extracted behavioral tests for Suite 06 Part 1:
 * Newborn settings, deadlock-free default surfaces, outlier_ratio scoring,
 * Idea Page uncapped pivots & Launchpad feed, run queue dedupe/drain/cancel,
 * non-Cartesian fleet sharding, and cluster builder helpers.
 */

import assert from 'node:assert/strict';

import {
  DEFAULT_NEWBORN_SETTINGS,
  normalizeNewbornSettings,
  evaluateAutomationSchedule,
  getNewbornSettings,
  stampAutomationRunTimestamp
} from '../../src/modules/newborn/settings.mjs';
import * as intelligenceMod from '../../src/modules/newborn/intelligence.mjs';
import {
  scoreNewbornCandidate
} from '../../src/modules/newborn/intelligence.mjs';
import {
  parseSmartHuntInput,
  mergeCandidatePinRecords
} from '../../src/modules/newborn/surface-normalizers.mjs';
import { extractPinAnnotationsDetailed } from '../../src/modules/newborn/surface-normalizers-helpers.mjs';
import {
  harvestGrowingTrendsSurface,
  resolveIdeaPageIntelligence
} from '../../src/modules/newborn/surface-trends.mjs';
import { applyWorkspaceExtractionTargetsToSettings } from '../../src/modules/newborn/harvester-db.mjs';
import { NewbornCookieRouter } from '../../src/modules/newborn/cookie-router.mjs';
import {
  getNewbornLaunchpadFeed,
  refreshNewbornLaunchpadFeed,
  getNewbornIdeaPageIntelligence
} from '../../src/modules/newborn/launchpad.mjs';
import {
  deepClonePlain,
  planNewbornFleetShards,
  resolveShardAssignmentForWorker
} from '../../src/modules/newborn/fleet-work-units.mjs';
import {
  inflightNewbornRuns,
  inMemoryRunProgressCache,
  activeRunAbortControllers,
  setInMemoryRunProgress,
  newbornBackgroundQueue,
  getInMemoryRunProgress,
  clearNewbornInflightRunsForTest,
  buildNewbornDedupeKey
} from '../../src/modules/newborn/run-queue-state.mjs';
import {
  cancelNewbornRun
} from '../../src/modules/newborn/run-queue.mjs';
import {
  normalizeClusterTerm,
  hasSeedSemanticOverlap,
  buildTypeaheadExpansionQueries,
  mergeClusterKeywordEntries,
  resolveInterestLookupTarget
} from '../../src/modules/newborn/cluster-builder-scoring.mjs';
import * as promotionsMod from '../../src/modules/newborn/promotions.mjs';
import {
  buildHuntOverridesFromBody,
  computeEstimatedPinBudget,
  resolveExecutionMode
} from '../../src/routes/newborn-helpers.mjs';
import { TEST_API_KEY, createMockSql, createMockFetchRouter } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export const RETIRED_TABLE_RE = /\b(newborn_candidates|newborn_rookie_accounts|newborn_daily_anchors|app_settings|keyword_guided_capsules|seed_guided_search_capsules)\b/i;
export const TWO_WS = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
  { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
];
export const GH_ENV = { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' };
export const wsHeaders = (wid = 2) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
export async function withApp(opts, fn) {
  const app = await createPooledTestApp(opts);
  try { return await fn(app); } finally { await app.close(); }
}

export async function runNewbornSettingsAndScoringTests() {
  // 1. Default surface states: Search, Idea Page, Boards, Related Pins ON; Home Feed OFF
  assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.hydration.auto_fetch_accounts, false);
  assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.pin_serp_capsules.enabled, true);
  assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.ideas_feeds.enabled, true);
  assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.fresh_boards.enabled, true);
  assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.board_more_ideas.enabled, true);
  assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.related_pin_snowball.enabled, false);
  assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.snowball.enabled, false);
  assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.home_feed.enabled, false);
  assert.equal('max_queries_per_run' in DEFAULT_NEWBORN_SETTINGS.discovery, false, 'Dead max_queries_per_run must be purged from defaults');
  assert.equal('max_pin_hydrations_per_run' in DEFAULT_NEWBORN_SETTINGS.discovery.hydration, false, 'Dead max_pin_hydrations_per_run must be purged from defaults');
  assert.equal('max_interests_per_run' in DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.ideas_feeds, false, 'Dead max_interests_per_run cap must be purged from ideas_feeds defaults');
  assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.fresh_boards.max_boards_per_keyword, 5);
  assert.equal('max_boards' in DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.fresh_boards, false);
  assert.equal('max_boards_to_expand' in DEFAULT_NEWBORN_SETTINGS.discovery.surfaces.fresh_boards, false);

  const strippedDead = normalizeNewbornSettings({
    discovery: {
      max_queries_per_run: 10,
      hydration: { max_pin_hydrations_per_run: 25 },
      surfaces: {
        ideas_feeds: { max_interests_per_run: 3 },
        fresh_boards: { max_boards_per_keyword: 99, max_boards: 2, max_boards_to_expand: 3 }
      }
    }
  });
  assert.equal('max_queries_per_run' in strippedDead.discovery, false);
  assert.equal('max_pin_hydrations_per_run' in strippedDead.discovery.hydration, false);
  assert.equal('max_interests_per_run' in strippedDead.discovery.surfaces.ideas_feeds, false);
  assert.equal(strippedDead.discovery.surfaces.fresh_boards.max_boards_per_keyword, 50);
  assert.equal(normalizeNewbornSettings({ discovery: { surfaces: { fresh_boards: { max_boards_per_keyword: 0 } } } }).discovery.surfaces.fresh_boards.max_boards_per_keyword, 1);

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

  const overridesRelatedImplicit = buildHuntOverridesFromBody({ paths: { related_pins: { target_pins: 250 } } });
  assert.equal(overridesRelatedImplicit.discovery.surfaces.related_pin_snowball.enabled, false);
  assert.equal(overridesRelatedImplicit.discovery.snowball.enabled, false);

  const overridesRelatedOn = buildHuntOverridesFromBody({ paths: { related_pins: { enabled: true, target_pins: 250 } } });
  assert.equal(overridesRelatedOn.discovery.surfaces.related_pin_snowball.enabled, true);
  assert.equal(overridesRelatedOn.discovery.snowball.enabled, true);

  const overridesUncapped = buildHuntOverridesFromBody({
    max_pin_hydrations_per_run: 50,
    filters: { max_pin_hydrations_per_run: 25 },
    paths: { boards: { enabled: true, max_boards_per_keyword: 12, max_boards: 2, target_pins_per_board: 100 } }
  });
  assert.equal(overridesUncapped.discovery?.hydration, undefined, 'Dead max_pin_hydrations_per_run must not be emitted by buildHuntOverridesFromBody');
  assert.equal(overridesUncapped.discovery.surfaces.fresh_boards.max_boards_per_keyword, 12);
  assert.equal('max_boards' in overridesUncapped.discovery.surfaces.fresh_boards, false);

  // 5. Settings derived from first-class workspace_settings columns (0 newborn_settings / app_settings queries)
  const settingsSql = createMockSql((q) => {
    if (q.includes('INSERT INTO workspace_settings')) {
      return [{ workspace_id: 2, last_discovery_run_at: '2026-05-01T12:00:00.000Z', last_watchlist_poll_at: null }];
    }
    if (q.includes('FROM workspace_settings')) {
      return [{
        max_pin_age_days: 14,
        min_repin_count: 35,
        pin_graph_rules: { auto_trigger_enabled: true },
        last_discovery_run_at: '2026-05-01T11:00:00.000Z',
        last_watchlist_poll_at: null
      }];
    }
    return [];
  });
  const loaded = await getNewbornSettings(settingsSql, { workspaceId: 2 });
  assert.equal(loaded.qualification.max_age_days, 14);
  assert.equal(loaded.qualification.min_repin_count, 35);
  assert.equal(loaded.discovery.snowball.enabled, true);
  assert.equal(loaded.automation.schedule.last_discovery_run_at, '2026-05-01T11:00:00.000Z');
  const stamped = await stampAutomationRunTimestamp(settingsSql, 'discovery', '2026-05-01T12:00:00Z', { workspaceId: 2 });
  assert.equal(stamped.last_discovery_run_at, '2026-05-01T12:00:00.000Z');
  assert.ok(settingsSql.calls.some((c) => /INSERT INTO workspace_settings/i.test(c.sql) && /last_discovery_run_at/i.test(c.sql) && c.values.includes(2)));
  assert.equal(settingsSql.calls.some((c) => /newborn_settings/i.test(c.sql)), false);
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
      boards: { enabled: true, max_boards_per_keyword: 8, target_pins_per_board: 100 },
      related_pins: { target_pins: 240 }
    }
  });
  assert.equal(withTargets.discovery.surfaces.pin_serp_capsules.target_pins, 600);
  assert.equal(withTargets.discovery.surfaces.fresh_boards.max_boards_per_keyword, 8);
  assert.equal(withTargets.discovery.surfaces.related_pin_snowball.target_pins, 240);
  assert.equal(withTargets.discovery.snowball.enabled, false, '[F-48] workspace defaults must not auto-enable snowball');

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
  const scored = scoreNewbornCandidate(lowFollowerPin, normalized, { nowMs });
  assert.equal(scored.outlier_ratio, 5, 'saves=250 / GREATEST(10, 50) must equal 5.0');
  assert.equal(scored.qualified, true);
  assert.ok(scored.golden_score > 0);

  const scoredNormal = scoreNewbornCandidate({ ...lowFollowerPin, effective_creator_followers: 200 }, normalized, { nowMs });
  assert.equal(scoredNormal.outlier_ratio, 1.25, 'saves=250 / GREATEST(200, 50) must equal 1.25');
}

export async function runNewbornIdeaPageAndLaunchpadTests() {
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
  const seenTrendsUrls = [];
  const l1Router = new NewbornCookieRouter({
    rawCookie: '',
    dispatcher: null,
    fetchImpl: async (url) => {
      seenTrendsUrls.push(String(url));
      if (String(url).includes('latest_available_date')) return new Response(JSON.stringify({ latest_available_date: '2026-11-01' }), { status: 200 });
      return new Response(JSON.stringify({ trends: [] }), { status: 200 });
    }
  });
  await harvestGrowingTrendsSurface(l1Router, { l1Interest: 'home-decor', fetch90dForecast: false });
  await harvestGrowingTrendsSurface(l1Router, { l1Interest: 'home_decor', fetch90dForecast: false });
  const l1Urls = seenTrendsUrls.filter((u) => u.includes('l1interests=')).map((u) => new URL(u).searchParams.get('l1interests'));
  assert.equal(l1Urls.length, 2);
  assert.equal(l1Urls[0], l1Urls[1]);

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
    if (q.includes('FROM workspace_settings')) return [{ workspace_id: 2, pin_graph_rules: { auto_trigger_enabled: true } }];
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
  const merged = buildHuntOverridesFromBody({ settings_overrides: pollutedPayload });
  assert.equal(({}).pollutedMerge, undefined);
  assert.equal(({}).pollutedCtor, undefined);
  assert.equal(merged.safe.ok, 1);
  const cloned = deepClonePlain(pollutedPayload);
  assert.equal(Object.prototype.hasOwnProperty.call(cloned, '__proto__'), false);
  assert.equal(cloned.safe.ok, 1);

  const budget = computeEstimatedPinBudget({}, 1);
  assert.ok(budget >= 0);
  assert.ok(['direct', 'fleet'].includes(resolveExecutionMode({ requestedMode: 'auto', keywordsCount: 1, estimatedPins: budget }).mode));
}

export async function runNewbornQueueShardsAndClusterTests() {
  clearNewbornInflightRunsForTest();
  assert.ok(inflightNewbornRuns instanceof Map);
  assert.ok(inMemoryRunProgressCache instanceof Map);
  assert.ok(activeRunAbortControllers instanceof Map);
  assert.equal(typeof newbornBackgroundQueue?.add, 'function');
  assert.equal(typeof newbornBackgroundQueue?.drain, 'function');

  assert.equal(
    buildNewbornDedupeKey('discovery', { workspaceId: 1, seedQueries: ['Boho', 'boho'] }),
    buildNewbornDedupeKey('discovery', { workspaceId: 1, seedQueries: ['boho'] })
  );
  const keyA = buildNewbornDedupeKey('discovery', { workspaceId: 1, settingsOverrides: { b: 2, a: { y: 1, x: 2 } } });
  const keyB = buildNewbornDedupeKey('discovery', { workspaceId: 1, settingsOverrides: { a: { x: 2, y: 1 }, b: 2 } });
  const keyC = buildNewbornDedupeKey('discovery', { workspaceId: 1, settingsOverrides: { a: { x: 2, y: 99 }, b: 2 } });
  assert.equal(keyA, keyB);
  assert.notEqual(keyA, keyC);

  const q = new newbornBackgroundQueue.constructor(1, 5);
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
}
