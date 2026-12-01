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
  applyWorkspaceExtractionTargetsToSettings
} from '../src/modules/newborn/harvester.mjs';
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
  listNewbornDailyAnchors,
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
import { handlePinsRoutes } from '../src/routes/pins.mjs';
import { buildCanonicalCacheKey } from '../src/http/security-and-response.mjs';
import {
  deepMergePlain,
  buildHuntOverridesFromBody,
  computeEstimatedPinBudget,
  resolveExecutionMode
} from '../src/routes/newborn.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

function makeJsonResponse(payload, status = 200) {
  return { status, payload };
}

function makeMethodNotAllowed(allowed = 'GET, OPTIONS') {
  return { status: 405, payload: { error: 'METHOD_NOT_ALLOWED', allowed } };
}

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

    // Overview, Dossier, Daily Anchors, Stage transition
    await getNewbornOverview(sql, {}, { workspaceId: 2, folderId: 13 });
    const dossier = await getNewbornCandidateDossier(sql, '91000000000001', { workspaceId: 2 });
    assert.equal(dossier.candidate.pin_id, '91000000000001');
    const anchors = await listNewbornDailyAnchors(sql, { workspaceId: 2, folderId: 13, activeOnly: true });
    assert.equal(anchors.length, 1);
    await updateNewbornCandidateStage(sql, ['91000000000001'], 'discarded', { workspaceId: 2 });

    // Folders CRUD newborn_candidates reads
    await listFolders(sql, { workspaceId: 2 });
    await getFolder(sql, 13, { workspaceId: 2 });
    await listFolderCreatorsWithDiscovery(sql, 13, { workspaceId: 2 });

    // DELETE /api/pins/:id
    const delRes = await handlePinsRoutes({
      pathname: '/api/pins/91000000000001',
      method: 'DELETE',
      request: {},
      searchParams: new URLSearchParams(),
      env: {},
      ctx: null,
      sql,
      workspaceId: 2,
      isValidPinId: (id) => /^\d{6,30}$/.test(String(id || '')),
      jsonResponse: makeJsonResponse,
      methodNotAllowedResponse: makeMethodNotAllowed,
      invalidateEdgeCache: async () => {},
      buildCanonicalCacheKey,
      redactSecrets: (s) => s
    });
    assert.equal(delRes.status, 200);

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
