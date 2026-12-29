/**
 * tests/helpers/t18-phase-a-remediation-tests.mjs
 *
 * Pure behavioral regression tests closing all 4 Phase A forensic audit defects:
 * 1. W1 dead-account gate in `syncCompetitorPins` (workspace-scoped unlink + multi-strike global protection)
 * 2. Cross-tenant `ump.creator_username` visibility enforcement even when `hasFullSweep === true` + `ksp` ownership parity
 * 3. Sparse post-anchor `gains_7d` span gating (`MAX - MIN >= W`) + crossover `repinWindowRows` newborn anchor alignment
 * 4. `keyword_serp_promoted_pins` unlink & sole-owner purge in `deletePinAtomicallyInWorkspace`
 */

import assert from 'node:assert/strict';

import { createMockSql } from './mock-harness.mjs';
import { syncCompetitorPins } from '../../src/modules/creators/creator-ingest.mjs';
import { getCompetitorDetail } from '../../src/modules/creators/creator-detail-service.mjs';
import { listCompetitorAccountPins } from '../../src/modules/creators/creator-pins-list.mjs';
import { getTopDestinationUrls } from '../../src/modules/creators/creator-top-urls.mjs';
import { getTopDestinationUrlPins } from '../../src/modules/creators/creator-top-url-pins.mjs';
import { bulkEnrollTrackedPins } from '../../src/modules/creators/tracked-pins-service.mjs';
import { listCreatorTrackedPins } from '../../src/modules/creators/tracked-pins-repo.mjs';
import { calculateFolderCrossover } from '../../src/modules/keywords/folders-crossover.mjs';
import { workspaceOwnsVisiblePinSql } from '../../src/modules/workspaces/pin-admission-sql.mjs';
import { buildUnifiedDossier } from '../../src/modules/pins/dossier-builder.mjs';
import { deletePinAtomicallyInWorkspace } from '../../src/routes/pins-helpers.mjs';

export async function runPhaseARemediationW1SyncPinsTests() {
  // 1A. Global fleet syncCompetitorPins (no workspaceId) on explicit watchlisted creator must protect & stamp last_synced_at + profile_status
  const globalDeleted = [];
  const statusUpdates = [];
  const globalSql = createMockSql((q, vals) => {
    if (/FROM competitor_profiles cp/i.test(q) && /AS is_watchlisted/i.test(q)) {
      return [{ id: 101, username: 'protected_wl', is_watchlisted: true }];
    }
    if (/FROM competitor_profiles/i.test(q)) {
      return [{ id: 101, username: 'protected_wl', monthly_reach: 0, profile_views: 0, last_synced_at: new Date().toISOString(), metadata: {} }];
    }
    if (/UPDATE competitor_profiles AS cp/i.test(q) && /dead_shell_reason/i.test(q)) {
      assert.match(q, /last_synced_at\s*=\s*NOW\(\)/i);
      statusUpdates.push({ reason: vals[0], ids: vals[1] });
      return [];
    }
    if (/DELETE FROM competitor_profiles/i.test(q)) {
      globalDeleted.push(vals[0]);
      return [];
    }
    return [];
  });

  const fleetRes = await syncCompetitorPins(globalSql, 101, 'protected_wl', {
    profileTelemetry: { monthly_reach: 0, profile_views: 0 }
  });
  assert.equal(fleetRes.ok, true);
  assert.equal(fleetRes.deleted, false, 'Global fleet syncCompetitorPins must NOT purge explicit watchlisted creator');
  assert.equal(fleetRes.protected, true);
  assert.equal(fleetRes.strike_recorded, false);
  assert.equal(globalDeleted.length, 0);
  assert.equal(statusUpdates.length, 1);
  assert.equal(statusUpdates[0].reason, 'inactive');

  // 1A-bis. Strike 1 in syncCompetitorPins records strike_recorded: true with FOR NO KEY UPDATE and 0 deletes/cache writes
  const strike1Sql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) {
      return [{ id: 102, username: 'strike1_chef', monthly_reach: 0, profile_views: 0, last_synced_at: new Date().toISOString(), is_watchlisted: false, dead_strike_count: 0, dead_strike_last_date: null, metadata: {} }];
    }
    return [];
  });
  const strike1Res = await syncCompetitorPins(strike1Sql, 102, 'strike1_chef', { workspaceId: 2 });
  assert.deepEqual([strike1Res.ok, strike1Res.pruned, strike1Res.deleted, strike1Res.protected, strike1Res.strike_recorded], [true, false, false, false, true]);
  assert.ok(strike1Sql.calls.some((c) => /FOR NO KEY UPDATE/i.test(c.sql)));
  assert.equal(strike1Sql.calls.some((c) => /DELETE FROM|INSERT INTO trends_cache/i.test(c.sql)), false);

  // 1B. Workspace-scoped syncCompetitorPins (workspaceId: 2) on non-watchlisted shared creator unlinks WS2 only on Strike 3 (0 global deletes)
  let ws2Unlinked = false;
  let sharedGlobalPurged = false;
  const wsSql = createMockSql((q) => {
    if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) {
      return [{ id: 101, username: 'shared_chef', owned: true, other_workspace_count: 1, has_full_sweep: true }];
    }
    if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
    if (/SELECT cp\.id[\s\S]*FROM competitor_profiles cp[\s\S]*NOT EXISTS/i.test(q)) {
      return []; // Still owned by WS1 -> must NOT purge
    }
    if (/DELETE FROM competitor_profiles/i.test(q)) {
      sharedGlobalPurged = true;
      return [];
    }
    if (/FROM competitor_profiles/i.test(q)) {
      return [{ id: 101, username: 'shared_chef', monthly_reach: 1, profile_views: 1, last_synced_at: new Date().toISOString(), is_watchlisted: false, dead_strike_count: 2, dead_strike_last_date: '2026-12-01', metadata: {} }];
    }
    if (/DELETE FROM folder_competitor_items/i.test(q)) {
      ws2Unlinked = true;
      return [];
    }
    return [];
  });

  const wsRes = await syncCompetitorPins(wsSql, 101, 'shared_chef', { workspaceId: 2 });
  assert.equal(wsRes.ok, true);
  assert.equal(wsRes.pruned, true);
  assert.equal(wsRes.deleted, false);
  assert.equal(wsRes.unlinked_only, true);
  assert.equal(ws2Unlinked, true);
  assert.equal(sharedGlobalPurged, false, 'Shared creator must survive workspace-scoped syncCompetitorPins dead gate');
}

export async function runPhaseARemediationCreatorVisibilityTests() {
  const captured = [];
  const sql = createMockSql((q) => {
    captured.push(q);
    if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) {
      return [{ id: 10, username: 'shared_chef', display_name: 'Chef', website_url: 'https://chef.example.com', has_full_sweep: true, metadata: {} }];
    }
    if (/FROM (?:public\.)?competitor_profiles/i.test(q)) {
      return [{ id: 10, username: 'shared_chef', display_name: 'Chef', website_url: 'https://chef.example.com', has_full_sweep: true, metadata: {} }];
    }
    return [];
  });

  // 2A. workspaceOwnsVisiblePinSql includes workspace_keywords + keyword_folder_items parity on ksp
  const fragText = String(workspaceOwnsVisiblePinSql(null, 2, 'ump'));
  assert.match(fragText, /EXISTS \(SELECT 1 FROM workspace_keywords wk_v/i);
  assert.match(fragText, /EXISTS \(SELECT 1 FROM keyword_folder_items kfi_v WHERE kfi_v\.keyword_id = ksp_v\.keyword_id AND kfi_v\.workspace_id =/i);
  assert.match(fragText, /wctp_v\.is_active = TRUE/i);

  // 2B. All creator read surfaces & mode:'filter' require caller visibility unconditionally on bare ump.creator_username even when hasFullSweep === true
  await getCompetitorDetail(sql, 10, { workspaceId: 1, hasFullSweep: true });
  await listCompetitorAccountPins(sql, 10, { workspaceId: 1, hasFullSweep: true });
  await getTopDestinationUrls(sql, 10, { workspaceId: 1, hasFullSweep: true });
  await getTopDestinationUrlPins(sql, 10, { workspaceId: 1, slug: '/recipe', hasFullSweep: true });
  await bulkEnrollTrackedPins(sql, { workspaceId: 1, competitorId: 10, mode: 'filter' });

  const bareCreatorQueries = captured.filter((q) => /ump\.creator_username/i.test(q));
  assert.ok(bareCreatorQueries.length >= 6, 'Expected bare ump.creator_username queries across all creator read/filter services');
  for (const q of bareCreatorQueries) {
    assert.equal(/\(\s*\$\d+\s*=\s*TRUE\s+OR\s+\(\s*EXISTS\s*\(\s*SELECT 1 FROM keyword_serp_positions/i.test(q), false, `Bare ump.creator_username must NEVER bypass visibility when hasFullSweep=true: ${q.slice(0, 200)}`);
    assert.equal(/tc\.has_full_sweep\s*=\s*TRUE\s+OR\s+EXISTS/i.test(q), false, 'mode: filter bare ump.creator_username branch must NEVER allow tc.has_full_sweep=TRUE bypass');
  }
  const filterInsert = captured.find((q) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(q));
  assert.ok(filterInsert);
  assert.match(filterInsert, /EXISTS \(SELECT 1 FROM workspace_keywords wk/i, 'mode: filter ksp branch must check workspace_keywords / keyword_folder_items');
  assert.match(filterInsert, /EXISTS \(SELECT 1 FROM keyword_folder_items kfi WHERE kfi\.keyword_id = ksp\.keyword_id AND kfi\.workspace_id =/i);
}

export async function runPhaseARemediationSparseGainsAndDeleteTests() {
  // 3A. Sparse post-anchor dossier-builder check: WS2 anchored Dec 1, scrapes Nov 25 (pre-anchor), Dec 3 & Dec 6 -> span = 3d (< 7d) => gains_7d MUST be null!
  const sparseDossier = buildUnifiedDossier({
    cleanPinId: '900000000777',
    workspaceId: 2,
    wsAnchorDate: '2026-12-01',
    serpRows: [],
    creatorProfile: null,
    pin: { pin_id: '900000000777', title: 'Sparse Shared Pin', save_count: 10010, repin_count: 500, gains_7d: 9950, metadata: {} },
    trajectoryRows: [
      { pin_id: '900000000777', snapshot_date: '2026-11-25', save_count: 100, repin_count: 10 },
      { pin_id: '900000000777', snapshot_date: '2026-12-03', save_count: 10005, repin_count: 495 },
      { pin_id: '900000000777', snapshot_date: '2026-12-06', save_count: 10010, repin_count: 500 }
    ]
  });
  assert.equal(sparseDossier.creative.gains_7d, null, 'Sparse 3-day post-anchor span (Dec 3..Dec 6) must NOT leak pre-anchor Nov 25 gains_7d');
  assert.deepEqual(['gains_5d' in sparseDossier.creative, 'gains_10d' in sparseDossier.creative, 'gains_15d' in sparseDossier.creative], [false, false, false]);

  // 5-day post-anchor span (Dec 1..Dec 6) still nulls gains_7d, while 7-day span (Dec 1..Dec 8) exposes BIGINT gains_7d = 210
  const shortSpanDossier = buildUnifiedDossier({
    cleanPinId: '900000000777',
    workspaceId: 2,
    wsAnchorDate: '2026-12-01',
    serpRows: [],
    creatorProfile: null,
    pin: { pin_id: '900000000777', title: 'Five Day Span Pin', save_count: 650, repin_count: 100, gains_7d: 210, metadata: {} },
    trajectoryRows: [
      { pin_id: '900000000777', snapshot_date: '2026-12-01', save_count: 500, repin_count: 80 },
      { pin_id: '900000000777', snapshot_date: '2026-12-06', save_count: 650, repin_count: 100 }
    ]
  });
  assert.equal(shortSpanDossier.creative.gains_7d, null, '5-day post-anchor span must still null gains_7d');

  const fullSpanDossier = buildUnifiedDossier({
    cleanPinId: '900000000777',
    workspaceId: 2,
    wsAnchorDate: '2026-12-01',
    serpRows: [],
    creatorProfile: null,
    pin: { pin_id: '900000000777', title: 'Seven Day Span Pin', save_count: 710, repin_count: 110, gains_7d: 210, metadata: {} },
    trajectoryRows: [
      { pin_id: '900000000777', snapshot_date: '2026-12-01', save_count: 500, repin_count: 80 },
      { pin_id: '900000000777', snapshot_date: '2026-12-08', save_count: 710, repin_count: 110 }
    ]
  });
  assert.equal(fullSpanDossier.creative.gains_7d, 210, '7-day post-anchor span must expose BIGINT gains_7d');
  assert.deepEqual(['gains_5d' in fullSpanDossier.creative, 'gains_10d' in fullSpanDossier.creative, 'gains_15d' in fullSpanDossier.creative], [false, false, false]);

  // 3B. Verify SQL post-anchor span MAX(recorded_date) - MIN(recorded_date) in creator-tracked and folders-crossover (+ single 5-surface union & standalone newborn anchor alignment)
  const spanQueries = [];
  const spanSql = createMockSql((q) => {
    spanQueries.push(q);
    if (/FROM keyword_folders/i.test(q)) return [{ id: 20, workspace_id: 2, name: 'WS2', metadata: {} }];
    if (/FROM keyword_folder_items i/i.test(q)) return [{ id: 50, keyword: 'pasta', category: 'Food', target_pin_count: 25, metadata: {} }];
    if (/WITH membership_union AS MATERIALIZED/i.test(q)) {
      return [{ pin_id: '900000000777', ws_anchor_date: '2026-12-01', save_count: 500, repin_count: 50, rankings: [], surfaces: ['active_serp'], is_deleted: false }];
    }
    return [];
  });
  await listCreatorTrackedPins(spanSql, { workspaceId: 2, competitorId: 10 });
  await calculateFolderCrossover(spanSql, 20, { workspaceId: 2, refresh: true });

  const spanMatches = spanQueries.filter((q) => /MAX\(pdm\.recorded_date\)\s*-\s*MIN\(pdm\.recorded_date\)/i.test(q));
  assert.ok(spanMatches.length >= 2, 'All live SQL surfaces (creator-tracked, folders-crossover) must gate gains_W by MAX-MIN post-anchor span');
  const crossoverUnionQueries = spanQueries.filter((q) => /WITH membership_union AS MATERIALIZED/i.test(q));
  assert.equal(crossoverUnionQueries.length, 1, 'calculateFolderCrossover must execute the 5-surface union strictly ONCE');
  assert.match(crossoverUnionQueries[0], /FROM workspace_newborn_pins wnp/i, 'folders-crossover must use Kernel 1 newborn anchor branch');
  assert.match(crossoverUnionQueries[0], /FROM campaign_tracked_pins ctp/i, 'folders-crossover must include tracked pins branch');
  assert.match(crossoverUnionQueries[0], /ws_pin_anchors/i, 'folders-crossover must align anchor via ws_pin_anchors MIN(anchor_ts)');
  const precompWinQuery = spanQueries.find((q) => /WITH anchored_folder_pins AS MATERIALIZED/i.test(q) && /pin_baselines AS/i.test(q));
  assert.ok(precompWinQuery, 'folders-crossover repinWindowRows must feed precomputedPins directly into anchored_folder_pins');

  // 4. deletePinAtomicallyInWorkspace deletes keyword_serp_promoted_pins strictly workspace-scoped (never globally, preserving sibling WS promoted archives)
  const runDeleteProbe = async (otherWsCount) => {
    const log = [];
    const delSql = createMockSql((q) => {
      log.push(q);
      if (/WITH caller_links AS/i.test(q)) return [{ owned: true, other_workspace_count: otherWsCount }];
      return [];
    });
    const res = await deletePinAtomicallyInWorkspace(delSql, '900000000555', 2);
    return { res, log };
  };

  const sharedDel = await runDeleteProbe(1);
  assert.equal(sharedDel.res.isSoleOwner, false);
  assert.ok(sharedDel.log.some((q) => /DELETE FROM keyword_serp_promoted_pins WHERE workspace_id = \$1 AND pin_id = \$2/i.test(q)));
  assert.equal(sharedDel.log.some((q) => /DELETE FROM keyword_serp_promoted_pins WHERE pin_id = \$1/i.test(q)), false);

  const soleDel = await runDeleteProbe(0);
  assert.equal(soleDel.res.isSoleOwner, true);
  assert.ok(soleDel.log.some((q) => /DELETE FROM keyword_serp_promoted_pins WHERE workspace_id = \$1 AND pin_id = \$2/i.test(q)));
  assert.equal(soleDel.log.some((q) => /DELETE FROM keyword_serp_promoted_pins WHERE pin_id = \$1/i.test(q)), false);
}
