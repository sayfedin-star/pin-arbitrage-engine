/**
 * tests/helpers/t41-phase16-verifier-regressions.mjs
 *
 * Targeted behavioral regression tests for the 3 edge cases surfaced by independent
 * adversarial verification (P1-1A, P1-3A, P2-4A):
 *  - P1-1A: UMP pre-hydration with `repin_count = NULL` still triggers `PinResource/get`
 *           rather than setting `is_hydrated = true` and disqualifying viral pins.
 *  - P1-3A: Multi-dimensional Fleet worker slices strip `discovery.enabled_surfaces` and
 *           alias keys so sibling surfaces stay isolated; `applyWorkspaceExtractionTargetsToSettings`
 *           and `normalizeNewbornSettings` preserve alias `enabled: false` alongside canonical props.
 *  - P2-4A: Settings client `clearZoneACookie()` updates `cookieZoneMode` from `data.zone_routing_mode`
 *           (staying `'pure_guest_discovery_override'` when `guest_only_discovery = true`).
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';

import { enrichAndScoreCandidates } from '../../src/modules/newborn/harvester-hydration.mjs';
import { applyWorkspaceExtractionTargetsToSettings } from '../../src/modules/newborn/harvester-db.mjs';
import { resolveEffectiveNewbornSettings } from '../../src/modules/newborn/settings.mjs';
import { normalizeNewbornSettings } from '../../src/modules/newborn/settings-defaults.mjs';
import { planNewbornFleetShards, resolveShardAssignmentForWorker, foldWorkspaceTargetsIntoFleetOverrides } from '../../src/modules/newborn/fleet-work-units.mjs';
import { getSettingsClientAppJs } from '../../src/ui/settings/settings-client-app.mjs';
import { createMockSql } from './mock-harness.mjs';

export async function runPhase16VerifierEdgeCaseTests() {
  // 1. P1-1A: UMP row has created_at_pinterest + visual_annotations + is_hydrated=true, but repin_count=NULL
  const candidateMap = new Map([
    ['750000000001', { pin_id: '750000000001', repin_count: null, save_count: 6400, is_hydrated: false, has_pidgets_repins: false, discovered_surfaces: ['pin_serp_capsules'] }]
  ]);
  const umpSql = createMockSql((q) => {
    if (q.includes('FROM universal_master_pins')) {
      return [{
        pin_id: '750000000001',
        created_at_pinterest: '2026-12-01T10:00:00.000Z',
        visual_annotations: ['boho lamp'],
        save_count: 6400,
        repin_count: null,
        is_hydrated: true,
        is_repin: false,
        root_age_verified: true,
        metadata: {}
      }];
    }
    return [];
  });
  let pinResourceFetches = 0;
  const state = { cancelledTriggered: false, hydrationRateLimitedGlobal: false, salvageTriggered: false, dbPreHydratedCount: 0 };
  await enrichAndScoreCandidates(['750000000001'], {
    sql: umpSql,
    wid: 1,
    settings: {
      qualification: { min_repin_count: 1500, min_save_count: 0, min_age_days: 0, max_age_days: 30 },
      discovery: { hydration: { enable_pidgets_pretriage: false } }
    },
    router: {
      async requestJson() {
        pinResourceFetches++;
        return {
          ok: true,
          status: 200,
          data: {
            resource_response: {
              data: {
                id: '750000000001',
                title: 'Viral Pin',
                repin_count: 4800,
                created_at: 'Mon, 01 Dec 2026 10:00:00 +0000',
                aggregated_pin_data: { aggregated_stats: { saves: 6400 } },
                images: { '736x': { url: 'https://i.pinimg.com/736x/a/b/c/750000000001.jpg' } }
              }
            }
          }
        };
      }
    },
    nowMs: Date.parse('2026-12-08T00:00:00Z'),
    resolveRootPin: false,
    isShardMode: false,
    candidateMap,
    matchedRepinPinIds: new Set(),
    attemptedHydrationPinIds: new Set(),
    rootPinCache: new Map(),
    funnel: { matched_repins: 0, board_repins_unwrapped: 0, hydrated: 0, db_pre_hydrated: 0 },
    ingestCandidate: (p) => { candidateMap.set(p.pin_id, { ...(candidateMap.get(p.pin_id) || {}), ...p }); },
    reportProgress: async () => {},
    state
  });
  assert.equal(pinResourceFetches, 1, 'P1-1A: UMP row with repin_count=NULL must still trigger PinResource/get hydration');
  assert.equal(state.dbPreHydratedCount, 0);
  assert.equal(candidateMap.get('750000000001').repin_count, 4800);

  // 2. P1-3A (a): Multi-dimensional shards isolate surfaces even when base override uses discovery.enabled_surfaces
  const wsTargets = {
    extraction_targets: {
      search: { enabled: true, target_pins: 200 },
      idea_page: { enabled: true, target_pins: 150 },
      boards: { enabled: false, max_boards_per_keyword: 2, target_pins_per_board: 50 }
    }
  };
  const plan = planNewbornFleetShards({
    keywords: ['boho bedroom', 'cozy living room'],
    requestedShards: 4,
    maxShards: 4,
    settingsOverrides: { discovery: { enabled_surfaces: ['pin_serp_capsules', 'ideas_feeds'] } },
    workspaceSettings: wsTargets
  });
  assert.equal(plan.strategy, 'multi_dimensional');
  const emptySql = createMockSql(() => []);
  const shardModes = [];
  for (let i = 0; i < 4; i++) {
    const slice = resolveShardAssignmentForWorker(plan, i, 4);
    assert.equal('enabled_surfaces' in (slice.workerSettingsOverrides?.discovery || {}), false);
    const { settings } = await resolveEffectiveNewbornSettings(emptySql, { overrides: slice.workerSettingsOverrides, workspaceId: 1, preloadedRow: null });
    applyWorkspaceExtractionTargetsToSettings(settings, wsTargets, slice.workerSettingsOverrides, { hasCustomProfile: false });
    shardModes.push({
      search: settings.discovery.surfaces.pin_serp_capsules.enabled,
      ideas: settings.discovery.surfaces.ideas_feeds.enabled
    });
  }
  assert.equal(shardModes.filter((m) => m.search && !m.ideas).length, 2, 'Exactly 2 shards must run search-only');
  assert.equal(shardModes.filter((m) => !m.search && m.ideas).length, 2, 'Exactly 2 shards must run ideas-only');

  // 3. P1-3A (b) + P2-4: Canonical target_pins + alias enabled=false stays disabled across direct AND Fleet planner
  const mixedOv = { discovery: { surfaces: { pin_serp_capsules: { target_pins: 100 }, search: { enabled: false } } } };
  const { settings: mixedSettings } = await resolveEffectiveNewbornSettings(emptySql, { overrides: mixedOv, workspaceId: 1, preloadedRow: null });
  applyWorkspaceExtractionTargetsToSettings(mixedSettings, wsTargets, mixedOv, { hasCustomProfile: false });
  assert.equal(mixedSettings.discovery.surfaces.pin_serp_capsules.enabled, false);
  assert.equal(mixedSettings.discovery.surfaces.pin_serp_capsules.target_pins, 100);
  const foldedMixed = foldWorkspaceTargetsIntoFleetOverrides(mixedOv, wsTargets);
  assert.equal(foldedMixed.discovery.surfaces.pin_serp_capsules.enabled, undefined);
  const mixedFleetPlan = planNewbornFleetShards({ keywords: ['boho lamp'], requestedShards: 4, settingsOverrides: mixedOv, workspaceSettings: wsTargets });
  assert.equal(mixedFleetPlan.activity.searchEnabled, false);
  assert.equal(mixedFleetPlan.units.some((u) => u.type === 'pin_serp_capsules'), false);

  // 4. P2-4A: Settings client clearZoneACookie() calls DELETE /api/workspaces/cookies and resets pool/health (0 dead hasCookie/cookieZoneMode)
  const deletedUrls = [];
  const sandbox = {
    window: {
      PAE: {
        createStudioBaseMethods: () => ({ confirmAction: async () => true }),
        confirm: async () => true,
        fetch: async (url, init) => {
          deletedUrls.push(`${init?.method || 'GET'} ${url}`);
          return {
            ok: true,
            json: async () => ({ success: true, has_cookie: false, cookie_health: 'missing', pool_size: 0, enabled_count: 0, healthy_count: 0, cooling_count: 0, expired_count: 0, deleted_count: 1 })
          };
        }
      }
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: { classList: { add: () => {}, remove: () => {} } } },
    fetch: async () => ({ ok: true, json: async () => ({}) })
  };
  vm.runInNewContext(getSettingsClientAppJs(), sandbox);
  const appState = (sandbox.window.settingsApp || sandbox.settingsApp)();
  assert.equal(appState.hasCookie, undefined, 'Dead hasCookie state must be retired');
  assert.equal(appState.cookieZoneMode, undefined, 'Dead cookieZoneMode state must be retired');
  appState.cookiePool = [{ id: 1, label: 'Primary', is_enabled: true, cookie_health: 'valid' }];
  appState.cookieHealth = 'valid';
  appState.notify = () => {};
  await appState.clearZoneACookie();
  assert.deepEqual(deletedUrls, ['DELETE /api/workspaces/cookies']);
  assert.deepEqual(Array.from(appState.cookiePool), []);
  assert.equal(appState.cookieHealth, 'missing');

  // 5. P1-3B (a): keyword_sharded keeps home_feed enabled ONLY on Shard 0 even with enabled_surfaces
  const kwShardedPlan = planNewbornFleetShards({
    keywords: ['k1', 'k2', 'k3', 'k4'],
    requestedShards: 4,
    maxShards: 4,
    settingsOverrides: { discovery: { enabled_surfaces: ['pin_serp_capsules', 'home_feed'] } },
    workspaceSettings: wsTargets
  });
  assert.equal(kwShardedPlan.strategy, 'keyword_sharded');
  const kwHomeFlags = [];
  for (let i = 0; i < 4; i++) {
    const sl = resolveShardAssignmentForWorker(kwShardedPlan, i, 4);
    const { settings } = await resolveEffectiveNewbornSettings(emptySql, { overrides: sl.workerSettingsOverrides, workspaceId: 1, preloadedRow: null });
    kwHomeFlags.push(settings.discovery.surfaces.home_feed.enabled);
  }
  assert.deepEqual(kwHomeFlags, [true, false, false, false]);

  // 6. P1-3B (b): keyword_full + home_feed fallback runs home_feed ONLY on the shard owning the home_feed unit
  const kfPlan = planNewbornFleetShards({
    keywords: ['k1'],
    requestedShards: 4,
    maxShards: 4,
    settingsOverrides: { discovery: { enabled_surfaces: ['home_feed'] } },
    workspaceSettings: wsTargets
  });
  const kfHomeFlags = [];
  for (let i = 0; i < kfPlan.effectiveShards; i++) {
    const sl = resolveShardAssignmentForWorker(kfPlan, i, kfPlan.effectiveShards);
    const { settings } = await resolveEffectiveNewbornSettings(emptySql, { overrides: sl.workerSettingsOverrides, workspaceId: 1, preloadedRow: null });
    kfHomeFlags.push(settings.discovery.surfaces.home_feed.enabled);
  }
  assert.equal(kfHomeFlags.filter(Boolean).length, 1, 'Exactly one shard must own home_feed');

  // 7. P2-1: normalizeNewbornSettings canonical precedence is independent of JS key insertion order
  const orderA = normalizeNewbornSettings({ discovery: { surfaces: { search: { target_pins: 111, enabled: false }, pin_serp_capsules: { target_pins: 222 } } } });
  const orderB = normalizeNewbornSettings({ discovery: { surfaces: { pin_serp_capsules: { target_pins: 222 }, search: { target_pins: 111, enabled: false } } } });
  assert.equal(orderA.discovery.surfaces.pin_serp_capsules.target_pins, 222);
  assert.equal(orderB.discovery.surfaces.pin_serp_capsules.target_pins, 222);
  assert.equal(orderA.discovery.surfaces.pin_serp_capsules.enabled, false);
  assert.equal(orderB.discovery.surfaces.pin_serp_capsules.enabled, false);

  // 8. P2-2: retired related_pins / related_pin_snowball shorthand never resurrects phantom snowball shards
  const relBoolPlan = planNewbornFleetShards({
    keywords: ['test'],
    requestedShards: 2,
    settingsOverrides: { discovery: { surfaces: { related_pins: true } } }
  });
  assert.equal(Boolean(relBoolPlan.activity.snowballEnabled), false);
  assert.equal(relBoolPlan.units.some((u) => u.type === 'snowball_slice'), false);

  // 9. P2-3: enabled_surfaces handles official aliases & hyphenated tokens ('home', 'home-feed', 'ideas')
  for (const tok of ['home', 'home-feed']) {
    const p = planNewbornFleetShards({
      keywords: ['k1', 'k2', 'k3', 'k4'],
      requestedShards: 4,
      maxShards: 4,
      settingsOverrides: { discovery: { enabled_surfaces: ['pin_serp_capsules', tok] } },
      workspaceSettings: wsTargets
    });
    assert.equal(p.activity.homeFeedEnabled, true, `enabled_surfaces token '${tok}' must enable homeFeedEnabled`);
    const flags = [];
    for (let i = 0; i < 4; i++) {
      const sl = resolveShardAssignmentForWorker(p, i, 4);
      const { settings } = await resolveEffectiveNewbornSettings(emptySql, { overrides: sl.workerSettingsOverrides, workspaceId: 1, preloadedRow: null });
      flags.push(settings.discovery.surfaces.home_feed.enabled);
    }
    assert.deepEqual(flags, [true, false, false, false], `Token '${tok}' must isolate home_feed strictly to Shard 0`);
  }
  const ideasAliasPlan = planNewbornFleetShards({
    keywords: ['k1'],
    requestedShards: 4,
    settingsOverrides: { discovery: { enabled_surfaces: ['pin_serp_capsules', 'ideas'] } },
    workspaceSettings: wsTargets
  });
  assert.equal(ideasAliasPlan.activity.ideasEnabled, true);
  assert.equal(ideasAliasPlan.units.some((u) => u.type === 'ideas_feeds'), true);
}
