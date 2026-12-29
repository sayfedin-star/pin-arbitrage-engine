/**
 * tests/61-v6-phase1-velocity-ceiling-and-watchlist.test.mjs
 *
 * Wave 1.3 Slice B — Phase 1E Offline Behavioral Test Suite (< 450 LOC, zero node:fs):
 * 1. Two-Tier Velocity SSOT (6-surface isolation vs Creator Studio full_sweep opt-in)
 *    & `/pin/:id` 6-Query Lock with passive candidate fallback strictly on `/pin/:id`.
 * 2. `10,000,001` (`10M+`) ceiling spike suppression on BOTH latest & baseline endpoints
 *    across all 6 sites while preserving authentic `> 10M` creator deltas.
 * 3. All 7 Personal Watchlist Isolation Locks (API, service, SQL, SSR & Alpine VM).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildWorkspacePinAdmissionAnchorsCteSql, buildWorkspaceDailyVelocityLateralSql } from '../src/modules/workspaces/workspace-velocity-sql.mjs';
import { creatorHasFullSweepModeSql, buildCreatorPinVelocityGateCtesSql } from '../src/modules/creators/creator-velocity-anchor-sql.mjs';
import { buildDomainWorkspaceVelocityAnchorsFrag } from '../src/modules/domains/rollup-workspace-scope.mjs';
import { fetchUniversalPinDossier } from '../src/modules/pins/dossier-reader.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import { buildPinIngestVelocityCtesSql } from '../src/modules/pins/repository-daily-metrics.mjs';
import { calculateRollingGainsFromSnapshots } from '../src/lib/math-rolling-gains.mjs';
import { calculateDailyVelocity } from '../src/lib/math-scoring.mjs';
import { sanitizeDossierTrajectory } from '../src/lib/math-trajectory.mjs';
import {
  PINTEREST_CEILING_VALUE, normalizeCeilingMetric, sanitizeCeilingDelta,
  sanitizeStoredCeilingDelta, parseCleanMetric
} from '../src/core/pinterest/pin-metrics.mjs';
import { computeCompetitorProfileMetrics } from '../src/modules/creators/competitors-profile-sync-helpers.mjs';
import { healCreatorCeilings } from '../scripts/lib/creator-fleet-helpers.mjs';
import { assertFullSweepOrUpgrade } from '../src/routes/creators-dispatch-helpers.mjs';
import { trackCompetitor } from '../src/modules/creators/competitors-profile-sync.mjs';
import { enrollCreatorWorkspaceLink } from '../src/modules/creators/competitors-seeds-and-admin.mjs';
import { pruneDeadZeroOneCreators } from '../src/modules/creators/competitors-seeds-repo.mjs';
import { trackRelatedPinCandidatesBatch } from '../src/modules/pins/related-pin-tracker.mjs';
import { removeCampaignTrackedPin } from '../src/modules/keywords/campaign-tracking-dismiss.mjs';
import { pinDossierCache } from '../src/lib/cache-registry.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getDashboardHtml } from '../src/ui/dashboard/index.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

function makePinDossierSql({ passiveFallbackOnly = false } = {}) {
  return createMockSql((q) => {
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00Z' }];
    if (/WITH pin_row AS/i.test(q)) {
      return passiveFallbackOnly ? [] : [{
        pin_id: '100000000000777', title: 'Artisan Table', clean_domain: 'studio.example', is_linkless: false,
        destination_url: 'https://studio.example/table', image_url: 'https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg',
        save_count: 320, repin_count: 40, is_hydrated: true, visual_annotations: [], metadata: {}, taxonomy_cache_rows: []
      }];
    }
    if (/WITH ws_serp AS MATERIALIZED/i.test(q)) return [{ serp_json: [], campaigns_json: [], newborn_json: null }];
    if (/WITH matched_creator AS/i.test(q)) return [];
    if (/WITH ws_seeds AS/i.test(q)) {
      return [{
        seed_count: 0, has_crawled: false, nodes_json: [], reverse_edges_json: [],
        candidate_fallback_json: passiveFallbackOnly ? {
          candidate_pin_id: '100000000000888', seed_pin_id: '100000000000777', title: 'Passive Graph Candidate',
          domain: 'craft.example', destination_url: 'https://craft.example/item',
          image_url: 'https://i.pinimg.com/736x/11/22/33/112233.jpg', saves: 85, repins: 12, extracted_at: '2026-02-01T00:00:00Z'
        } : null
      }];
    }
    if (/FROM pins_daily_metrics/i.test(q)) return [];
    return [];
  });
}

describe('61. V6 Phase 1E — Two-Tier Velocity SSOT, 10M+ Ceiling Suppression & 7 Watchlist Isolation Locks', () => {
  it('1. enforces 6-surface Two-Tier Velocity SSOT, campaign full_sweep isolation, and /pin/:id <=6-query lock with passive candidate fallback', async () => {
    const sql = createMockSql();
    const defaultCte = buildWorkspacePinAdmissionAnchorsCteSql(sql, { wid: 3 }).text;
    assert.match(defaultCte, /keyword_serp_positions[\s\S]*workspace_newborn_pins[\s\S]*campaign_tracked_pins[\s\S]*workspace_watchlist[\s\S]*workspace_creator_tracked_pins/i);
    assert.equal(defaultCte.includes('keyword_serp_promoted_pins'), false, 'Promoted ads must be decoupled from organic pin velocity anchors');
    assert.equal(defaultCte.includes('folder_competitor_items'), false, 'Default unscoped studios must exclude campaign full_sweep creator boards');
    assert.equal(defaultCte.includes('candidate_graph_nodes'), false, 'Default studios must exclude passive candidate_graph_nodes');

    const domainCte = buildDomainWorkspaceVelocityAnchorsFrag({ wid: 3 }).strings.join('');
    assert.equal(domainCte.includes('folder_competitor_items'), false, 'Domains studio must exclude campaign full_sweep boards');
    assert.equal(domainCte.includes('competitor_board_pins'), false, 'Domains studio excludes unscoped watchlist full_sweep boards');

    const creatorGate = buildCreatorPinVelocityGateCtesSql(sql, { wid: 3, pinIdsCteName: 'direct_pins' }).text;
    assert.match(creatorGate, /folder_competitor_items fci_va[\s\S]*tracking_mode[\s\S]*'full_sweep'/i, 'Creator Studio opts in campaign full_sweep boards');
    assert.match(creatorHasFullSweepModeSql(sql, 3, 'cp').text, /workspace_watchlist[\s\S]*folder_competitor_items[\s\S]*full_sweep/i);

    const passiveCte = buildWorkspacePinAdmissionAnchorsCteSql(sql, { wid: 3, includePassiveDiscoveryFallback: true }).text;
    assert.match(passiveCte, /candidate_graph_nodes[\s\S]*workspace_creator_tracked_pins[\s\S]*competitor_board_pins/i);
    assert.equal(passiveCte.includes('competitor_seed_pins'), false);

    const latSql = buildWorkspaceDailyVelocityLateralSql(sql).text;
    assert.match(latSql, /is_day1_blocked[\s\S]*NOT ws_gate\.needs_ws_escalation[\s\S]*WHERE ws_gate\.needs_ws_escalation[\s\S]*ORDER BY pdm\.recorded_date DESC[\s\S]*LIMIT 2/i);

    // /pin/:id HTTP route & fetchUniversalPinDossier execute <= 6 collapsed dossier DB queries
    pinDossierCache.clear();
    const stdSql = makePinDossierSql({ passiveFallbackOnly: false });
    const app1 = await createPooledTestApp({ sql: stdSql });
    try {
      const res = await app1.inject({ method: 'GET', url: '/api/pins/100000000000777', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().pin_id, '100000000000777');
      const dossierCalls = stdSql.calls.filter((c) => !/FROM workspaces\b/i.test(c.sql));
      assert.ok(dossierCalls.length <= 6, `Expected <= 6 dossier DB queries on GET /api/pins/:id, got ${dossierCalls.length}`);
    } finally {
      await app1.close();
    }

    const directSql = makePinDossierSql({ passiveFallbackOnly: false });
    const directRes = await fetchUniversalPinDossier({ sql: directSql, pinId: '100000000000777', workspaceId: 1, bypassCache: true });
    assert.equal(directRes.success, true);
    assert.ok(directSql.calls.length <= 6, `Expected <= 6 DB queries in fetchUniversalPinDossier, got ${directSql.calls.length}`);

    // Passive candidate fallback works strictly on /pin/:id inside the same 6-query budget (0 extra 7th query)
    pinDossierCache.clear();
    const fbSql = makePinDossierSql({ passiveFallbackOnly: true });
    const fbDossier = await fetchUniversalPinDossier({ sql: fbSql, pinId: '100000000000888', workspaceId: 1, bypassCache: true });
    assert.equal(fbDossier.success, true);
    assert.equal(fbDossier.pin_id, '100000000000888');
    assert.equal(fbDossier.creative.title, 'Passive Graph Candidate');
    assert.ok(fbSql.calls.length <= 6, `Passive fallback dossier must stay <= 6 DB queries, got ${fbSql.calls.length}`);

    // Default loadPinRelatedPinsContext (non-/pin/:id callers) does NOT enable passive candidate fallback
    const nonDossierSql = makePinDossierSql({ passiveFallbackOnly: true });
    const relRes = await loadPinRelatedPinsContext(nonDossierSql, '100000000000888', { workspaceId: 1 });
    assert.equal(relRes.candidateFallbackRow, undefined, 'Non-dossier related context must not expose candidateFallbackRow');
    assert.equal(nonDossierSql.calls[0].values.includes(false), true);
  });

  it('2. suppresses 10,000,001 (10M+) ceiling spikes on BOTH latest & baseline endpoints across all 6 sites while preserving authentic >10M creator deltas', async () => {
    assert.equal(PINTEREST_CEILING_VALUE, 10_000_001);

    // Site 1: math-rolling-gains.mjs (saves, repins, rolling 7d window, mid-window ceiling)
    const rgLatest = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-03-01', save_count: 500, repin_count: 20, is_hydrated: true },
      { recorded_date: '2026-03-08', save_count: 10_000_001, repin_count: 10_000_001, is_hydrated: true }
    ]);
    assert.deepEqual([rgLatest.daily_save_velocity, rgLatest.delta_saves_24h, rgLatest.daily_repin_velocity, rgLatest.gains_7d], [0, 0, 0, 0]);
    assert.deepEqual(['gains_5d' in rgLatest, 'gains_10d' in rgLatest, 'gains_15d' in rgLatest], [false, false, false]);

    const rgBase = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-03-01', save_count: 10_000_001, repin_count: 10_000_001, is_hydrated: true },
      { recorded_date: '2026-03-08', save_count: 10_500_000, repin_count: 10_500_000, is_hydrated: true }
    ]);
    assert.deepEqual([rgBase.daily_save_velocity, rgBase.delta_saves_24h, rgBase.daily_repin_velocity, rgBase.gains_7d], [0, 0, 0, 0]);

    // Site 2: math-scoring.mjs
    assert.equal(calculateDailyVelocity({ currentSaves: 10_000_001, baselineSaves: 500, currentDate: '2026-03-02', baselineDate: '2026-03-01', prevIsHydrated: true }), 0);
    assert.equal(calculateDailyVelocity({ currentSaves: 10_500_000, baselineSaves: 10_000_001, currentDate: '2026-03-02', baselineDate: '2026-03-01', prevIsHydrated: true }), 0);
    assert.equal(calculateDailyVelocity({ currentSaves: 800, baselineSaves: 500, currentDate: '2026-03-02', baselineDate: '2026-03-01', prevIsHydrated: true }), 300);

    // Site 3: math-trajectory.mjs
    const traj = sanitizeDossierTrajectory({
      creative: { save_count: 10_500_000, daily_save_velocity: 499_999 },
      trajectory: {
        daily_rows: [
          { snapshot_date: '2026-03-01', save_count: 500, repin_count: 20, is_hydrated: true },
          { snapshot_date: '2026-03-02', save_count: 10_000_001, repin_count: 10_000_001, is_hydrated: true },
          { snapshot_date: '2026-03-03', save_count: 10_500_000, repin_count: 10_500_000, is_hydrated: true }
        ]
      }
    });
    const [day3, day2] = traj.trajectory.daily_rows;
    assert.deepEqual([day2.daily_save_velocity, day2.daily_repin_velocity, day3.daily_save_velocity, day3.daily_repin_velocity, traj.creative.daily_save_velocity], [0, 0, 0, 0, 0]);

    // Site 4: pin-metrics.mjs + competitors-profile-sync-helpers.mjs (authentic >10M delta preserved!)
    assert.equal(parseCleanMetric('10M+', 0, { preserveCeiling: true }), 10_000_001);
    assert.equal(normalizeCeilingMetric(10_000_001, 12_500_000), 12_500_000);
    assert.equal(sanitizeCeilingDelta(10_000_001, 500), 0);
    assert.equal(sanitizeCeilingDelta(10_500_000, 10_000_001), 0);
    assert.equal(sanitizeCeilingDelta(12_500_000, 12_000_000), 500_000, 'Authentic >10M creator delta must be preserved');
    assert.equal(sanitizeStoredCeilingDelta(10_000_001, 9_999_501), 0);
    assert.equal(sanitizeStoredCeilingDelta(10_500_000, 499_999), 0);
    assert.equal(sanitizeStoredCeilingDelta(12_500_000, 500_000), 500_000, 'Authentic stored >10M delta must be preserved');

    const authCreatorMetrics = computeCompetitorProfileMetrics({
      res: { monthly_reach: 12_500_000, profile_views: 15_200_000, total_pins: 900, total_boards: 20 },
      rawReach: 12_500_000, rawViews: 15_200_000, existingProfile: { monthly_reach: 12_000_000, profile_views: 15_000_000 },
      cleanUsername: 'mega_creator',
      prior24h: { monthly_reach: 12_000_000, profile_views: 15_000_000, total_pins: 895, total_boards: 20 },
      baseline7d: { monthly_reach: 10_000_001, profile_views: 14_000_000, total_pins: 850, total_boards: 20 }
    });
    assert.deepEqual([authCreatorMetrics.deltaReach24h, authCreatorMetrics.reachDelta7d, authCreatorMetrics.deltaViews24h], [500_000, 0, 200_000]);

    // Site 5: creator-fleet-helpers.mjs (`healCreatorCeilings`)
    const healSql = createMockSql(() => []);
    await healCreatorCeilings(healSql, { includeSnapshots: true });
    assert.equal(healSql.calls.length, 3);
    assert.match(healSql.calls[0].sql, /WITH locked AS[\s\S]*monthly_reach IN \(\$\d+, \$\d+\)[\s\S]*\(monthly_reach - delta_reach_24h\) IN \(\$\d+, \$\d+\)[\s\S]*\(monthly_reach - reach_delta_7d\) IN \(\$\d+, \$\d+\)[\s\S]*\(profile_views - delta_views_24h\) IN \(\$\d+, \$\d+\)[\s\S]*\(profile_views - views_delta_7d\) IN \(\$\d+, \$\d+\)[\s\S]*ORDER BY username ASC[\s\S]*FOR NO KEY UPDATE/i);
    assert.ok(healSql.calls[0].values.every((v) => v === 10_000_000 || v === 10_000_001), 'Exact {10000000, 10000001} clamp healing preserves authentic >10M deltas');
    assert.match(healSql.calls[1].sql, /chs\.monthly_reach IN \(\$1, \$2\)[\s\S]*cp\.monthly_reach > \$3[\s\S]*NOT EXISTS/i);

    // Site 6: Velocity SQL expressions across lateral SSOT, creator velocity gate, pin ingest & domain rolling deltas
    const sql = createMockSql();
    const latText = buildWorkspaceDailyVelocityLateralSql(sql).text;
    assert.match(latText, /ump_save_count >= 10000001[\s\S]*ump_save_count - COALESCE[\s\S]*>= 10000001[\s\S]*cur_saves >= 10000001[\s\S]*prev_saves >= 10000001/i);
    assert.match(latText, /ump_repin_count >= 10000001[\s\S]*cur_repins >= 10000001[\s\S]*prev_repins >= 10000001/i);
    const gateText = buildCreatorPinVelocityGateCtesSql(sql, { wid: 1 }).text;
    assert.match(gateText, /has_save_ceiling[\s\S]*has_repin_ceiling[\s\S]*cur_saves >= 10000001[\s\S]*prev_saves >= 10000001[\s\S]*LIMIT 2/i);
    const ingestText = buildPinIngestVelocityCtesSql(sql, []).text;
    assert.match(ingestText, /eb\.save_count >= 10000001 OR eb\.prev_save_count >= 10000001[\s\S]*eb\.safe_repin_count >= 10000001 OR eb\.prev_repin_count >= 10000001/i);
  });

  it('3. enforces Personal Watchlist Isolation Locks 1-5 (Campaign Full Sweep, add_to_watchlist defaults, Related Track 400, cross-WS dead prune & folder-scoped dismiss)', async () => {
    // Lock 1: Campaign Full Sweep mutates folder_competitor_items ONLY with 0 workspace_watchlist inserts
    const lock1CampSql = createMockSql(() => []);
    const upg1 = await assertFullSweepOrUpgrade(lock1CampSql, {
      owned: { id: 55, username: 'chef_camp', hasFullSweep: false, isWatchlisted: false },
      body: { folder_id: 7, upgrade_to_full_sweep: true },
      workspaceId: 1,
      crawlMode: 'sharded_boards'
    });
    assert.deepEqual([upg1.ok, upg1.upgradedCampaign, upg1.upgradedWatchlist], [true, true, false]);
    assert.equal(lock1CampSql.calls.some((c) => /workspace_watchlist/i.test(c.sql)), false, 'Lock 1: Campaign full_sweep must NOT write workspace_watchlist');
    assert.ok(lock1CampSql.calls.some((c) => /INSERT INTO folder_competitor_items[\s\S]*'full_sweep'/i.test(c.sql)));

    const lock1UnscopedSql = createMockSql(() => []);
    const upg2 = await assertFullSweepOrUpgrade(lock1UnscopedSql, {
      owned: { id: 56, username: 'chef_unwatched', hasFullSweep: false, isWatchlisted: false },
      body: { upgrade_to_full_sweep: true },
      workspaceId: 1,
      crawlMode: 'sharded_boards'
    });
    assert.deepEqual([upg2.ok, upg2.upgradedCampaign, upg2.upgradedWatchlist], [true, true, false]);
    assert.equal(lock1UnscopedSql.calls.some((c) => /workspace_watchlist/i.test(c.sql)), false, 'Lock 1: Unwatched creator upgrade must NOT insert workspace_watchlist');

    // Lock 2: add_to_watchlist strictly defaults to false across enrollCreatorWorkspaceLink, trackCompetitor & POST /api/creators
    const enrollSql = createMockSql(() => []);
    const enrollRes = await enrollCreatorWorkspaceLink(enrollSql, { workspaceId: 1, folderId: 7, username: 'chef_link', competitorId: 61 });
    assert.deepEqual([enrollRes.linkedWatchlist, enrollRes.linkedFolder], [false, true]);
    assert.equal(enrollSql.calls.some((c) => /workspace_watchlist/i.test(c.sql)), false, 'Lock 2: enrollCreatorWorkspaceLink defaults addToWatchlist=false');

    const trackSql = createMockSql((q) => (/INSERT INTO competitor_profiles/i.test(q) ? [{ id: 62, username: 'chef_track', display_name: 'Chef' }] : []));
    const trackRes = await trackCompetitor(trackSql, { username: 'chef_track', workspaceId: 1, folderId: 7 });
    assert.equal(trackRes.is_watchlisted, false);
    assert.equal(trackSql.calls.some((c) => /INSERT INTO workspace_watchlist/i.test(c.sql)), false, 'Lock 2: trackCompetitor defaults addToWatchlist=false');

    const postCreatorSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 7, workspace_id: 1, name: 'Fall' }];
      if (/INSERT INTO competitor_profiles/i.test(q)) return [{ id: 63, username: 'chef_api', display_name: 'Chef API' }];
      return [];
    });
    const postApp = await createPooledTestApp({ sql: postCreatorSql });
    try {
      const noScopeRes = await postApp.inject({
        method: 'POST', url: '/api/creators',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { username: 'chef_api' }
      });
      assert.equal(noScopeRes.statusCode, 400, 'Lock 2: POST /api/creators without folder_id must reject 400 when add_to_watchlist omitted');

      const campPostRes = await postApp.inject({
        method: 'POST', url: '/api/creators',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { username: 'chef_api', folder_id: 7 }
      });
      assert.equal(campPostRes.statusCode, 200);
      assert.equal(campPostRes.json().competitor.is_watchlisted, false);
      assert.equal(postCreatorSql.calls.some((c) => /INSERT INTO workspace_watchlist/i.test(c.sql)), false);
    } finally {
      await postApp.close();
    }

    // Lock 3: Related-Pin tracking rejects 400 when folder_id omitted and watchlist_only !== true (0 silent Watchlist fallback)
    const relTrackSql = createMockSql(() => []);
    await assert.rejects(
      () => trackRelatedPinCandidatesBatch({ sql: relTrackSql, seedPinId: '100000000000001', candidatePinIds: ['100000000000002'], workspaceId: 1 }),
      (e) => e.status === 400 && /folder_id[\s\S]*watchlist_only/i.test(e.message)
    );
    assert.equal(relTrackSql.calls.length, 0, 'Lock 3: Rejected related-pin track executes 0 SQL statements');

    const relApp = await createPooledTestApp({ sql: relTrackSql });
    try {
      const badTrackRes = await relApp.inject({
        method: 'POST', url: '/api/pins/100000000000001/related-pins/track',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { candidate_pin_id: '100000000000002' }
      });
      assert.equal(badTrackRes.statusCode, 400, 'Lock 3: Route must reject 400 without folder_id or watchlist_only=true');
      assert.equal(relTrackSql.calls.filter((c) => !/FROM workspaces\b/i.test(c.sql)).length, 0, 'Lock 3: Zero silent Watchlist/tracking SQL queries');
    } finally {
      await relApp.close();
    }

    const makeValidRelSql = () => createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 7, workspace_id: 1, name: 'Fall' }];
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00Z' }];
      if (/FROM candidate_graph_nodes/i.test(q)) return [{ seed_pin_id: '100000000000001', candidate_pin_id: '100000000000002', title: 'Cand', saves: 50, repins: 5 }];
      return [];
    });
    const relCampSql = makeValidRelSql();
    const relCampRes = await trackRelatedPinCandidatesBatch({
      sql: relCampSql, seedPinId: '100000000000001', candidatePinIds: ['100000000000002'],
      folderId: 7, workspaceId: 1, batchHydrateFn: async () => new Map()
    });
    assert.deepEqual([relCampRes.destination, relCampRes.is_watchlisted, relCampRes.folder_id], ['campaign', false, 7]);
    assert.equal(relCampSql.calls.some((c) => /INSERT INTO workspace_watchlist/i.test(c.sql)), false, 'Lock 3: Campaign track must not insert workspace_watchlist');
    const relWlSql = makeValidRelSql();
    const relWlRes = await trackRelatedPinCandidatesBatch({
      sql: relWlSql, seedPinId: '100000000000001', candidatePinIds: ['100000000000002'],
      watchlistOnly: true, workspaceId: 1, batchHydrateFn: async () => new Map()
    });
    assert.deepEqual([relWlRes.destination, relWlRes.is_watchlisted], ['watchlist', true]);
    assert.equal(relWlSql.calls.some((c) => /INSERT INTO workspace_watchlist/i.test(c.sql)), true);

    // Lock 4: pruneDeadZeroOneCreators protects a dead creator watchlisted in a DIFFERENT workspace
    const pruneSql = createMockSql((q) => (/FOR (?:NO KEY )?UPDATE/i.test(q) ? [{ id: 88, username: 'shared_dead_creator', is_watchlisted: true }] : []));
    const pruneRes = await pruneDeadZeroOneCreators(pruneSql, { competitorIds: [88], includeUnsynced: true, confirmedDead: true, workspaceId: 1 });
    assert.deepEqual([pruneRes.protected_ids, pruneRes.deleted_count, pruneRes.deleted_watchlist_count], [[88], 0, 0]);
    const lockSelectSql = pruneSql.calls[0].sql;
    const wlSub = lockSelectSql.slice(lockSelectSql.indexOf('FROM workspace_watchlist ww'), lockSelectSql.indexOf('AS is_watchlisted'));
    assert.equal(/ww\.workspace_id/i.test(wlSub), false, 'Lock 4: Cross-workspace watchlist protection must NOT filter ww.workspace_id');
    assert.equal(pruneSql.calls.some((c) => /^\s*DELETE\s+FROM/i.test(c.sql)), false, 'Lock 4: Protected dead creator must execute 0 DELETEs');
    assert.ok(pruneSql.calls.some((c) => /UPDATE competitor_profiles[\s\S]*dead_shell_reason/i.test(c.sql)));

    // Lock 5: removeCampaignTrackedPin deactivates campaign_tracked_pins + records campaign_dismissed_pins WITHOUT global stage='discarded'
    const dismissSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 7, workspace_id: 1, name: 'Fall' }];
      if (/UPDATE campaign_tracked_pins/i.test(q)) return [{ pin_id: '100000000000099', source_type: 'newborn' }];
      if (/UPDATE workspace_newborn_pins|INSERT INTO (?:public\.)?campaign_dismissed_pins/i.test(q)) return [{ pin_id: '100000000000099' }];
      return [];
    });
    const dismissRes = await removeCampaignTrackedPin(dismissSql, { folderId: 7, workspaceId: 1, pinId: '100000000000099' });
    assert.deepEqual([dismissRes.removed, dismissRes.folder_scoped_dismiss, dismissRes.discarded_newborn, dismissRes.dismissed_folder_id], [1, true, false, 7]);
    const dismissAllSql = dismissSql.calls.map((c) => c.sql).join('\n');
    assert.match(dismissAllSql, /UPDATE campaign_tracked_pins[\s\S]*SET is_active = FALSE/i);
    assert.match(dismissAllSql, /INSERT INTO (?:public\.)?campaign_dismissed_pins/i);
    assert.equal(/\bstage\s*=\s*'discarded'/i.test(dismissAllSql), false, 'Lock 5: Must never globally set stage = discarded');
    assert.equal(/workspace_watchlist/i.test(dismissAllSql), false, 'Lock 5: Must never touch workspace_watchlist');
  });

  it('4. enforces Personal Watchlist Isolation Locks 6 & 7 (unscoped DELETE /api/creators + Dashboard SSR/VM checkboxes)', async () => {
    // Lock 6: Unscoped DELETE /api/creators preserves workspace_watchlist unless remove_from_watchlist === true
    const makeDeleteSql = () => createMockSql((q) => {
      if (/WITH target AS/i.test(q)) return [{ id: 77, username: 'chef_del', owned: true, other_workspace_count: 0, is_watchlisted: true, watchlist_mode: 'metrics_only' }];
      if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 77, username: 'chef_del' }];
      if (/DELETE FROM workspace_watchlist/i.test(q)) return [{ id: 901 }];
      return [];
    });

    const preserveSql = makeDeleteSql();
    const appPreserve = await createPooledTestApp({ sql: preserveSql });
    try {
      const res = await appPreserve.inject({
        method: 'DELETE', url: '/api/creators?id=77',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { id: 77 }
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().removed_from_watchlist, false);
      assert.equal(preserveSql.calls.some((c) => /DELETE FROM workspace_watchlist/i.test(c.sql)), false, 'Lock 6: Default unscoped DELETE must preserve workspace_watchlist');
    } finally {
      await appPreserve.close();
    }

    const optInSql = makeDeleteSql();
    const appOptIn = await createPooledTestApp({ sql: optInSql });
    try {
      const res = await appOptIn.inject({
        method: 'DELETE', url: '/api/creators?id=77',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { id: 77, remove_from_watchlist: true }
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().removed_from_watchlist, true);
      assert.equal(optInSql.calls.some((c) => /DELETE FROM workspace_watchlist/i.test(c.sql)), true, 'Lock 6: Opt-in remove_from_watchlist=true must delete workspace_watchlist');
    } finally {
      await appOptIn.close();
    }

    // Lock 2 (UI) + Lock 7: Dashboard SSR + live Alpine VM checkboxes default to false & reset on open
    const dashHtml = getDashboardHtml();
    assert.ok(dashHtml.includes('Also remove from Personal Watchlist'), 'Lock 7: SSR must render Watchlist opt-in label');
    const rmCheckboxMatch = dashHtml.match(/<input[^>]*id="pae-remove-creator-watchlist"[^>]*>/i);
    assert.ok(rmCheckboxMatch, 'Lock 7: SSR must render #pae-remove-creator-watchlist checkbox');
    assert.match(rmCheckboxMatch[0], /x-model="removeCreatorAlsoFromWatchlist"/);
    assert.equal(/\bchecked\b/i.test(rmCheckboxMatch[0]), false, 'Lock 7: Remove-from-watchlist checkbox must be unchecked by default');

    const sentDeletes = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('dashboard').code,
      factoryExpr: 'dashboardApp()',
      pathname: '/creators',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        if (u.startsWith('/api/creators') && method === 'DELETE') {
          sentDeletes.push(opts.body ? JSON.parse(opts.body) : {});
          return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ success: true, competitors: [], overview: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    const vm = rig.appInstance;

    // Lock 2 UI state & modal reset
    assert.equal(vm.newCompetitorAddToWatchlist, false, 'Lock 2: Dashboard newCompetitorAddToWatchlist must default to false');
    vm.newCompetitorAddToWatchlist = true;
    vm.openAddCompetitorModal();
    assert.equal(vm.newCompetitorAddToWatchlist, false, 'Lock 2: openAddCompetitorModal must reset newCompetitorAddToWatchlist to false');

    // Lock 7 UI state, modal reset & DELETE wire payload
    assert.equal(vm.removeCreatorAlsoFromWatchlist, false, 'Lock 7: removeCreatorAlsoFromWatchlist must default to false');
    vm.removeCreatorAlsoFromWatchlist = true;
    vm.openRemoveCreatorModal({ key: '77', numericId: 77, username: 'chef_del' });
    assert.equal(vm.isRemoveCreatorModalOpen, true);
    assert.equal(vm.removeCreatorAlsoFromWatchlist, false, 'Lock 7: openRemoveCreatorModal must reset removeCreatorAlsoFromWatchlist to false');

    await vm.confirmRemoveCreator();
    assert.equal(sentDeletes.length, 1);
    assert.equal(sentDeletes[0].remove_from_watchlist, false, 'Lock 7: Default modal confirm must send remove_from_watchlist: false');

    vm.openRemoveCreatorModal({ key: '77', numericId: 77, username: 'chef_del' });
    vm.removeCreatorAlsoFromWatchlist = true;
    await vm.confirmRemoveCreator();
    assert.equal(sentDeletes.length, 2);
    assert.equal(sentDeletes[1].remove_from_watchlist, true, 'Lock 7: Checked modal confirm must send remove_from_watchlist: true');
    assert.equal(vm.removeCreatorAlsoFromWatchlist, false, 'Lock 7: Confirm resets checkbox back to false');
  });
});
