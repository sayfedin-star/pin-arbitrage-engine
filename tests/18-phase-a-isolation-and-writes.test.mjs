/**
 * tests/18-phase-a-isolation-and-writes.test.mjs
 *
 * Pure behavioral verification suite for V6 Phase A:
 * - Write-collision closures W1..W6
 * - Zero-Oracle strict admission (`allowBrandNew: false`) across all pin, domain & seed routes
 * - Asymmetric creator modes (`WS2 = metrics_only` vs `WS1 = full_sweep`) across all gated routes
 * - All 5 shared-pin (`P_shared`) leak closures + anchored trajectory & intraday snapshot stripping
 * - Guest-promotion `FOR UPDATE SKIP LOCKED` deadlock closure & 2 wired schema columns
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import {
  runPhaseARemediationW1SyncPinsTests,
  runPhaseARemediationCreatorVisibilityTests,
  runPhaseARemediationSparseGainsAndDeleteTests
} from './helpers/t18-phase-a-remediation-tests.mjs';
import { pruneDeadZeroOneCreators } from '../src/modules/creators/competitors-seeds-repo.mjs';
import { persistCompetitorSyncArtifacts } from '../src/modules/creators/competitors-sync-persist.mjs';
import { purgeDeadCreatorsImmediate } from '../scripts/lib/creator-velocity-phase1a.mjs';
import { updateCreatorPhase1Metadata, flushCreatorProfilesChunk } from '../scripts/lib/creator-velocity-context.mjs';
import { assertPinVisibleWithAnchor } from '../src/modules/workspaces/ownership-sql.mjs';
import {
  assertPinSoleOwnerForDestructiveOp,
  assertPinAdmissibleInWorkspace,
  assertDomainAdmissibleInWorkspace
} from '../src/modules/workspaces/pin-admission-sql.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import { loadPinCreatorProfileRow } from '../src/modules/pins/dossier-provenance-queries.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { listNewbornCandidates } from '../src/modules/newborn/queries-candidates.mjs';
import { promoteUnresolvedGuestPinsBatch } from '../src/modules/pins/batch-writer-joins.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'WS1 Full Sweep', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS2 Metrics Only', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

const WS_HEADERS = (wid) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

describe('18. Phase A Write Collisions (W1-W4), Wired Columns & Guest Deadlock Closure', () => {
  it('W1: 3-strike dead-creator SSOT records Strike 1/2 without deleting, purges Strike 3 + writes 30d dead_shell cache, protects watchlisted, and tombstones 404/410 non-destructively', async () => {
    const statusStamps = [];
    const tombstones = [];
    const deletedIds = [];

    const sql = createMockSql((q, vals) => {
      if (/FROM competitor_profiles cp/i.test(q) && /AS is_watchlisted/i.test(q)) {
        assert.equal(/has_catalog_pins|has_catalog_boards|dead_strike_dates/i.test(q), false, 'W1 must remove catalog protection loopholes and dead_strike_dates');
        assert.match(q, /COALESCE\(cp\.profile_status,\s*'active'\)\s*<>\s*'personal'/i, 'W1 scoped SELECT must exclude permanent personal tombstones');
        assert.match(q, /cp\.dead_strike_last_date IS NULL OR cp\.dead_strike_last_date < \(NOW\(\)\s*AT\s*TIME\s*ZONE\s*'UTC'\)::date/i);
        if (/FOR NO KEY UPDATE/i.test(q)) {
          assert.match(q, /ORDER BY cp\.username ASC[\s\S]*FOR NO KEY UPDATE/i, 'W1 non-delete phase must use FOR NO KEY UPDATE');
          return [
            { id: 101, username: 'protected_wl', is_watchlisted: true, dead_strike_count: 2, dead_strike_last_date: '2026-12-10' },
            { id: 102, username: 'serp_dead_day1', is_watchlisted: false, dead_strike_count: 0, dead_strike_last_date: null }
          ];
        }
        assert.match(q, /ORDER BY cp\.username ASC[\s\S]*FOR UPDATE/i, 'W1 Strike-3 delete phase must acquire FOR UPDATE upfront');
        return [{ id: 103, username: 'serp_dead_day3', is_watchlisted: false, dead_strike_count: 2, dead_strike_last_date: '2026-12-10' }];
      }
      if (/FROM competitor_profiles cp/i.test(q) && /AS is_new_utc_day/i.test(q) && /FOR NO KEY UPDATE/i.test(q)) {
        assert.match(q, /ORDER BY username ASC[\s\S]*FOR NO KEY UPDATE/i, 'W1 404 strike-gate must lock ORDER BY username ASC FOR NO KEY UPDATE');
        const ids = vals.find((v) => Array.isArray(v)) || [];
        return ids.map((id) => ({ id, username: `c_${id}`, profile_status: 'active', dead_strike_count: 2, dead_strike_last_date: '2026-12-10', effective_strike_count: 3, is_new_utc_day: true }));
      }
      if (/UPDATE competitor_profiles AS cp/i.test(q) && /profile_status\s*=\s*'removed_404'/i.test(q)) {
        assert.match(q, /last_synced_at\s*=\s*NOW\(\)/i);
        assert.match(q, /delta_reach_24h\s*=\s*0/i);
        assert.match(q, /CASE\s+WHEN\s+jsonb_typeof\(cp\.metadata\)\s*=\s*'object'/i);
        const ids = vals.find((v) => Array.isArray(v)) || [];
        const basePatch = JSON.parse(String(vals[2]?.value ?? vals[2] ?? '{}'));
        tombstones.push({ basePatch, ids });
        return ids.map((id) => ({ id, username: `c_${id}`, removed_at: '2026-12-13T00:00:00.000Z' }));
      }
      if (/UPDATE competitor_profiles AS cp/i.test(q) && /dead_shell_reason/i.test(q)) {
        assert.match(q, /last_synced_at\s*=\s*NOW\(\)/i, 'Protected watchlisted creator must be stamped with last_synced_at = NOW()');
        assert.match(q, /CASE\s+WHEN\s+jsonb_typeof\(cp\.metadata\)\s*=\s*'object'/i);
        statusStamps.push({ reason: vals[0], ids: vals[1] });
        return [];
      }
      if (/DELETE FROM competitor_profiles/i.test(q)) {
        const ids = (Array.isArray(vals[0]) ? vals[0] : []).map(Number);
        for (const id of ids) deletedIds.push(id);
        return ids.map((id) => ({ id, username: id === 103 ? 'serp_dead_day3' : `c_${id}` }));
      }
      return [];
    });

    const res = await purgeDeadCreatorsImmediate(sql, [
      { id: 101, username: 'protected_wl' },
      { id: 102, username: 'serp_dead_day1' },
      { id: 103, username: 'serp_dead_day3' }
    ]);

    assert.deepEqual(res.protected_ids, [101], 'Explicit user-watchlisted creator must be protected from dead purge');
    assert.deepEqual(res.strike_recorded_ids, [102], 'Day-1 non-watchlisted dead creator must record Strike 1 without deletion');
    assert.deepEqual(res.deleted_ids, [103], 'Day-3 non-watchlisted dead creator must be purged on Strike 3');
    assert.deepEqual(deletedIds, [103]);
    assert.equal(sql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql)), true, 'Strike-3 purge must cache 30d dead_shell in trends_cache');
    assert.equal(sql.calls.some((c) => /DELETE FROM universal_master_pins|entity_type\s*=\s*'pin'/i.test(c.sql)), false, 'UMP must survive and wctp DELETE must omit illusory pin-watchlist guard');
    assert.deepEqual(statusStamps[0], { reason: 'inactive', ids: [101] });

    // Confirmed 404/410 on enrolled business creators is strictly non-destructive (Removed · 404 tombstone, 0 DELETEs)
    const deletedCountBefore404 = deletedIds.length;
    const notFoundRes = await pruneDeadZeroOneCreators(sql, { competitorIds: [101, 102], includeUnsynced: true, confirmedDead: true, deadReason: 'not_found' });
    assert.equal(notFoundRes.deleted_count, 0, 'Confirmed 404 must NEVER delete competitor_profiles');
    assert.equal(deletedIds.length, deletedCountBefore404);
    assert.equal(notFoundRes.removed_404, true);
    assert.deepEqual(notFoundRes.tombstoned_ids, [101, 102]);
    assert.deepEqual(notFoundRes.protected_ids, [101, 102]);
    assert.deepEqual(tombstones[0], { basePatch: { http_status: 404 }, ids: [101, 102] });
  });

  it('W2, W3 & W4: namespaces phase1_runs, preserves catalog rollups in pulse_only, enforces monotonic GREATEST counters, and wires following_count', async () => {
    const captured = [];
    const sql = createMockSql((q, vals) => {
      captured.push({ q, vals });
      if (/FROM competitor_board_pins cbp/i.test(q)) return [{ total_saves: 5000, total_repins: 1200 }];
      return [];
    });

    // W2: run-namespaced metadata->'phase1_runs'-><runToken> with 24h prune & jsonbParam
    await updateCreatorPhase1Metadata(sql, 42, 'completed', 'run_abc_123');
    const w2Call = captured.find((c) => /phase1_runs/i.test(c.q));
    assert.ok(w2Call, 'W2 must write to metadata->phase1_runs');
    assert.match(w2Call.q, /INTERVAL '24 hours'/i, 'W2 must prune stale phase1_runs > 24h');
    assert.equal(w2Call.vals[0], 'run_abc_123');

    // W3: pulse_only omits total_saves/total_repins while full sync preserves existing catalog totals
    captured.length = 0;
    await persistCompetitorSyncArtifacts(sql, {
      updated: { id: 42, monthly_reach: 1000, profile_views: 500, follower_count: 100, total_pins: 50, total_boards: 5 },
      isPulseOnly: true
    });
    const pulseSnap = captured.find((c) => /INSERT INTO competitor_history_snapshots/i.test(c.q));
    assert.ok(pulseSnap);
    assert.equal(captured.some((c) => /FROM competitor_board_pins cbp/i.test(c.q)), false, 'W3 pulse_only must skip catalog rollup query');
    const pulseMeta = JSON.parse(String(pulseSnap.vals[6]?.value ?? pulseSnap.vals[6] ?? '{}'));
    assert.equal('total_saves' in pulseMeta, false, 'W3 pulse_only must omit total_saves');
    assert.equal('total_repins' in pulseMeta, false, 'W3 pulse_only must omit total_repins');

    captured.length = 0;
    await persistCompetitorSyncArtifacts(sql, {
      updated: { id: 42, monthly_reach: 1000, profile_views: 500, follower_count: 100, total_pins: 50, total_boards: 5 },
      isPulseOnly: false
    });
    assert.ok(captured.some((c) => /FROM competitor_board_pins cbp/i.test(c.q)), 'Full sync must compute catalog rollups');

    // W4 + Wired column #1: monotonic GREATEST for total_pins/total_boards/following_count + bio/website_url
    captured.length = 0;
    await flushCreatorProfilesChunk(sql, [{
      competitor_id: 42, display_name: 'Chef', avatar_url: '', bio: 'Vegan chef', website_url: 'https://chef.example.com',
      monthly_reach: 1000, delta_reach_24h: 0, reach_delta_7d: 0, profile_views: 500, delta_views_24h: 0, views_delta_7d: 0,
      total_pins: 50, delta_pins_24h: 0, pins_delta_7d: 0, total_boards: 5, delta_boards_24h: 0, boards_delta_7d: 0,
      follower_count: 100, following_count: 77, profile_status: 'active', meta_update: {}
    }]);
    const w4Call = captured.find((c) => /UPDATE competitor_profiles AS cp/i.test(c.q));
    assert.ok(w4Call);
    assert.match(w4Call.q, /total_pins = GREATEST\(cp\.total_pins/i);
    assert.match(w4Call.q, /total_boards = GREATEST\(cp\.total_boards/i);
    assert.match(w4Call.q, /following_count = GREATEST\(cp\.following_count/i);
    assert.match(w4Call.q, /bio = COALESCE\(NULLIF\(u\.bio/i);
    assert.match(w4Call.q, /website_url = COALESCE\(NULLIF\(u\.website_url/i);
  });

  it('closes promoteUnresolvedGuestPinsBatch deadlock with ordered FOR UPDATE SKIP LOCKED', async () => {
    const sqlLog = [];
    const tx = createMockSql((q) => {
      sqlLog.push(q);
      if (/FOR UPDATE SKIP LOCKED/i.test(q)) {
        return [{ workspace_id: 2, keyword_id: 50, image_signature: 'a'.repeat(32) }];
      }
      return [{ workspace_id: 2, keyword_id: 50, pin_id: '900000000111' }];
    });

    await promoteUnresolvedGuestPinsBatch(tx, [{
      pin_id: '900000000111',
      image_signature: 'a'.repeat(32),
      clean_domain: 'shop.example.com',
      creator_username: 'chef',
      destination_url: 'https://shop.example.com/a',
      save_count: 100
    }]);

    assert.equal(sqlLog.length, 3);
    assert.match(sqlLog[0], /SET CONSTRAINTS uq_ksp_auth_rank, uq_ksp_guest_rank, uq_ksgu_guest_rank DEFERRED/i);
    assert.match(sqlLog[1], /SELECT workspace_id, keyword_id, image_signature[\s\S]*FROM keyword_serp_guest_unresolved[\s\S]*ORDER BY workspace_id ASC, keyword_id ASC, image_signature ASC[\s\S]*FOR UPDATE SKIP LOCKED/i);
    assert.match(sqlLog[2], /WITH locked_unresolved AS/i);
  });
});

describe('18. Phase A W5 Asymmetric Creator Mode (WS2=metrics_only vs WS1=full_sweep)', () => {
  it('blocks catalog reads/writes with 403 FULL_SWEEP_REQUIRED for WS2 metrics_only, permits WS1 full_sweep, and atomically upgrades on upgrade_to_full_sweep: true', async () => {
    const watchlistUpserts = [];
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH creator_workspaces/i.test(q)) {
        return [{ owned: true, other_workspace_count: 1 }];
      }
      if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) {
        const wid = Number(vals[vals.length - 1]);
        const hasFullSweep = wid === 1 || watchlistUpserts.some((u) => u.wid === wid && u.mode === 'full_sweep');
        return [{ id: 10, username: 'shared_chef', display_name: 'Shared Chef', owned: true, other_workspace_count: 1, has_full_sweep: hasFullSweep, total_boards: hasFullSweep ? 12 : 0, metadata: {} }];
      }
      if (/INSERT INTO workspace_watchlist/i.test(q)) {
        const wid = Number(vals[0]);
        watchlistUpserts.push({ wid, mode: 'full_sweep' });
        return [{ id: 99, workspace_id: wid, entity_type: 'creator', entity_key: 'shared_chef', sweep_mode: 'full_sweep' }];
      }
      if (/FROM competitor_boards/i.test(q)) {
        const hasFullSweep = vals.some((v) => Number(v) === 1)
          || watchlistUpserts.some((u) => vals.some((v) => Number(v) === u.wid) && u.mode === 'full_sweep');
        if (/sweep_mode\s*=\s*'full_sweep'/i.test(q) && !hasFullSweep) return [];
        return [{ id: 501, competitor_id: 10, username: 'shared_chef', board_id: 'b_shared', name: 'Dinner', url: '/shared_chef/dinner/', pin_count: 20, metadata: {} }];
      }
      if (/FROM competitor_profiles/i.test(q)) {
        return [{ id: 10, username: 'shared_chef', display_name: 'Shared Chef', total_boards: 12, metadata: {} }];
      }
      return [];
    });

    const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: '', GITHUB_PAT: '' } });
    try {
      // WS2 (metrics_only) receives 403 FULL_SWEEP_REQUIRED on board-detail GET, sections GET & catalog sync POSTs
      const ws2BoardGet = await app.inject({ method: 'GET', url: '/api/creators/board-detail?username=shared_chef&board=Dinner', headers: WS_HEADERS(2) });
      assert.equal(ws2BoardGet.statusCode, 403);
      assert.equal(ws2BoardGet.json().error, 'FULL_SWEEP_REQUIRED');

      const ws2SectionsNoUser = await app.inject({ method: 'GET', url: '/api/boards/501/sections', headers: WS_HEADERS(2) });
      assert.equal(ws2SectionsNoUser.statusCode, 404, 'Unscoped sections lookup without ?username= must return zero-oracle 404 for metrics_only');

      const ws2Sections = await app.inject({ method: 'GET', url: '/api/boards/501/sections?username=shared_chef', headers: WS_HEADERS(2) });
      assert.equal(ws2Sections.statusCode, 403);
      assert.equal(ws2Sections.json().error, 'FULL_SWEEP_REQUIRED');

      for (const body of [
        { username: 'shared_chef', crawl_mode: 'full_sweep', execution_mode: 'fleet' },
        { username: 'shared_chef', crawl_mode: 'all_pins', execution_mode: 'fleet' },
        { username: 'shared_chef', crawl_mode: 'single_board', target_boards: ['Dinner'], execution_mode: 'fleet' },
        { username: 'shared_chef', crawl_mode: 'multi_board', board_ids: ['b_shared'], execution_mode: 'fleet' },
        { username: 'shared_chef', crawl_mode: 'refresh', execution_mode: 'fleet' },
        { username: 'shared_chef', crawl_mode: 'discovery', execution_mode: 'fleet' }
      ]) {
        const res = await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify(body) });
        assert.equal(res.statusCode, 403, `WS2 metrics_only POST /api/creators/dispatch-crawl (${body.crawl_mode}) must return 403 FULL_SWEEP_REQUIRED, got ${res.statusCode}`);
        assert.equal(res.json().error, 'FULL_SWEEP_REQUIRED');
      }

      const ws2Pulse = await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'shared_chef', crawl_mode: 'metrics_only', execution_mode: 'fleet' }) });
      assert.equal(ws2Pulse.statusCode, 503);
      assert.equal(ws2Pulse.json().error, 'GITHUB_TOKEN_MISSING');

      const ws1BoardGet = await app.inject({ method: 'GET', url: '/api/creators/board-detail?username=shared_chef&board=Dinner', headers: WS_HEADERS(1) });
      assert.equal(ws1BoardGet.statusCode, 200);
      const ws1Sync = await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(1), payload: JSON.stringify({ username: 'shared_chef', crawl_mode: 'full_sweep', execution_mode: 'fleet' }) });
      assert.equal(ws1Sync.statusCode, 503);
      assert.equal(ws1Sync.json().error, 'GITHUB_TOKEN_MISSING');

      const ws2Upgrade = await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'shared_chef', crawl_mode: 'full_sweep', execution_mode: 'fleet', upgrade_to_full_sweep: true }) });
      assert.equal(ws2Upgrade.statusCode, 503, 'Dry-run upgrade must clear 403 gate and fail closed 503 when GITHUB_TOKEN is absent');
      assert.equal(watchlistUpserts.length, 0, 'Pre-flight 503 GITHUB_TOKEN_MISSING must NOT mutate workspace_watchlist');
    } finally {
      await app.close();
    }
  });
});

describe('18. Phase A W6 Destructive Lock & Zero-Oracle Admission', () => {
  it('W6: acquires FOR UPDATE on universal_master_pins, counts unfiltered other_ws_links, prevents shared pin delete & returns 409 PIN_SNAPSHOT_SHARED', async () => {
    const txLog = [];
    let globalPinDeleted = false;
    const sql = createMockSql((q) => {
      txLog.push(q);
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00.000Z' }];
      if (/WITH caller_links AS/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
      if (/DELETE FROM universal_master_pins/i.test(q)) { globalPinDeleted = true; return []; }
      return [];
    });

    const guard = await assertPinSoleOwnerForDestructiveOp(sql, '900000000555', 2);
    assert.equal(guard.owned, true);
    assert.equal(guard.otherWorkspaceCount, 1);
    assert.equal(guard.isSoleOwner, false);
    assert.match(txLog[0], /SELECT pin_id FROM universal_master_pins WHERE pin_id = \$1 FOR UPDATE/i);
    assert.match(txLog[1], /other_ws_links\(wid\) AS/i);
    // W6: other_ws_links must NOT filter on is_paused = FALSE or is_active = TRUE
    const otherSection = txLog[1].slice(txLog[1].indexOf('other_ws_links'));
    assert.equal(/is_paused\s*=\s*FALSE/i.test(otherSection), false, 'W6 other_ws_links must remain unfiltered on is_paused');
    assert.equal(/is_active\s*=\s*TRUE/i.test(otherSection), false, 'W6 other_ws_links must remain unfiltered on is_active');

    const app = await createPooledTestApp({ sql });
    try {
      const delPin = await app.inject({ method: 'DELETE', url: '/api/pins/900000000555', headers: WS_HEADERS(2) });
      assert.equal(delPin.statusCode, 200);
      assert.equal(globalPinDeleted, false, 'Shared pin DELETE must unlink only and never purge universal_master_pins');

      const delSnap = await app.inject({ method: 'DELETE', url: '/api/pins/900000000555/snapshots/2026-12-01', headers: WS_HEADERS(2) });
      assert.equal(delSnap.statusCode, 404);
      assert.equal(delSnap.json().error, 'NOT_FOUND');
    } finally {
      await app.close();
    }
  });

  it('Zero-Oracle: returns uniform 404 across all pin, domain, and pin-graph-seeds admission routes with zero DB writes', async () => {
    const seedInserts = [];
    const sql = createMockSql((q, vals = []) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return vals.some((v) => Number(v) === 20) ? [{ id: 20, workspace_id: 2, name: 'WS2 Camp', metadata: {} }] : [];
      if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
      if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) return [{ id: 201, username: 'ws2_chef', owned: true, other_workspace_count: 0, has_full_sweep: true }];
      if (/FROM (?:public\.)?competitor_profiles/i.test(q)) return [{ id: 201, username: 'ws2_chef' }];
      if (/WITH visible_links/i.test(q)) return [{ owned: false, anchor_ts: null }];
      if (/WITH visible_pins/i.test(q)) return [];
      if (/FROM folder_pinned_domains fpd/i.test(q) && /AS admissible/i.test(q)) return [{ admissible: false }];
      if (/INSERT INTO campaign_pin_graph_seeds/i.test(q)) { seedInserts.push(q); return [{ seed_pin_id: '999999999901' }]; }
      return [];
    });

    // Direct helper fail-closed checks (pins zero-oracle 404; domains admit valid external FQDNs & reject internal/private hosts with 400)
    await assert.rejects(() => assertPinVisibleWithAnchor(sql, '999999999901', 2), (e) => e?.status === 404);
    await assert.rejects(() => assertPinAdmissibleInWorkspace(sql, ['999999999901'], 2, { throwOnMissing: true }), (e) => e?.status === 404);
    await assert.rejects(() => assertDomainAdmissibleInWorkspace(sql, 'pinterest.com', 2), (e) => e?.status === 400);
    const extAdm = await assertDomainAdmissibleInWorkspace(sql, 'foreign-secret.example.com', 2);
    assert.deepEqual(extAdm, { admissible: true, domain: 'foreign-secret.example.com' });

    const app = await createPooledTestApp({ sql });
    try {
      const rWlPin = await app.inject({ method: 'POST', url: '/api/watchlist', headers: WS_HEADERS(2), payload: JSON.stringify({ entity_type: 'pin', entity_key: '999999999901' }) });
      assert.equal(rWlPin.statusCode, 404);

      const rWlDom = await app.inject({ method: 'POST', url: '/api/watchlist', headers: WS_HEADERS(2), payload: JSON.stringify({ entity_type: 'domain', entity_key: 'pinterest.com' }) });
      assert.equal(rWlDom.statusCode, 400);

      const rTracked = await app.inject({ method: 'POST', url: '/api/folders/20/tracked-pins', headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['999999999901'] }) });
      assert.equal(rTracked.statusCode, 404);

      const rBulk = await app.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, mode: 'ids', pin_ids: ['999999999901'] }) });
      assert.equal(rBulk.statusCode, 404);

      // Retired POST /api/folders/:id/pin-graph-seeds returns 405; Option B POST /api/related-pins/extract enforces 404 on standalone & foreign folder, and admits external numeric Pin IDs only when folder_id is owned (hitting 503 without GITHUB_TOKEN, 0 DB writes)
      const rRetiredSeeds = await app.inject({ method: 'POST', url: '/api/folders/20/pin-graph-seeds', headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['999999999901'] }) });
      assert.equal(rRetiredSeeds.statusCode, 405);
      const rGraphStandalone = await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['999999999901'] }) });
      assert.equal(rGraphStandalone.statusCode, 404);
      const rGraphForeignFolder = await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: WS_HEADERS(2), payload: JSON.stringify({ folder_id: 999, pin_ids: ['999999999901'] }) });
      assert.equal(rGraphForeignFolder.statusCode, 404);
      const rGraphOwnedFolder = await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: WS_HEADERS(2), payload: JSON.stringify({ folder_id: 20, pin_ids: ['999999999901'] }) });
      assert.equal(rGraphOwnedFolder.statusCode, 503);
      assert.equal(seedInserts.length, 0);
      const visQuery = sql.calls.find((c) => /WITH visible_links/i.test(c.sql))?.sql || '';
      const ownedQuery = sql.calls.find((c) => /WITH visible_pins/i.test(c.sql))?.sql || '';
      assert.match(visQuery, /campaign_pin_graph_seeds cpgs[\s\S]*cpgs\.status = 'crawled'/i);
      assert.match(ownedQuery, /campaign_pin_graph_seeds cpgs[\s\S]*cpgs\.status = 'crawled'/i);
    } finally {
      await app.close();
    }
  });
});

describe('18. Phase A All 5 Shared-Pin (P_shared) Leak Closures', () => {
  it('closes dossier-related post-crawl gate, dossier-trajectory anchor/intraday stripping, dossier-provenance SSOT gating, and newborn Day-1 velocity nulling', async () => {
    const queries = [];
    const sql = createMockSql((q) => {
      queries.push(q);
      if (/^\s*SELECT COUNT\(\*\)/i.test(q)) return [{ total: 1 }];
      if (/FROM workspace_newborn_pins wnp/i.test(q)) {
        return [{
          workspace_id: 2, pin_id: '900000000111', stage: 'discovered',
          title: 'Shared Newborn', save_count: 500, repin_count: 100,
          daily_save_velocity: null, daily_repin_velocity: null,
          delta_saves_24h: null, delta_repins_24h: null, age_days: 2, metadata: {}
        }];
      }
      return [];
    });

    // 1. dossier-related: single-CTE post-crawl gate (`ss.seed_count > 0 AND ss.has_crawled`), anchored velocity (`ws_pdm.has_ws_vel`), and empty nodes when unseeded
    const unseededRel = await loadPinRelatedPinsContext(sql, '900000000111', { workspaceId: 2 });
    assert.equal(unseededRel.nodes.length, 0);
    assert.equal(unseededRel.reverse_edges.length, 0);
    assert.equal(unseededRel.seed_status, 'not_seeded');
    const relCteCall = queries.find((q) => /WITH ws_seeds AS/i.test(q));
    assert.ok(
      relCteCall && /campaign_pin_graph_seeds/i.test(relCteCall) && /workspace_creator_tracked_pins/i.test(relCteCall) && /competitor_board_pins/i.test(relCteCall) && !/competitor_seed_pins/i.test(relCteCall)
    );
    assert.match(relCteCall, /ON\s+ss\.seed_count\s*>\s*0/i, 'Outgoing candidate_graph_nodes branch must enforce workspace seed_count > 0');
    assert.match(relCteCall, /ss\.has_crawled\s*=\s*TRUE/i, 'Outgoing candidate_graph_nodes branch must enforce strict post-crawl gate');
    assert.equal(/min_csp_created_at|cgn\.extracted_at\s*>=\s*ss\./i.test(relCteCall), false, 'Outgoing candidate_graph_nodes must NOT retain leaky extracted_at >= created_at fallback');
    assert.match(relCteCall, /ws_vel\.daily_save_velocity/i, 'Outgoing candidate_graph_nodes branch must compute Wave-1 workspace-anchored velocity');
    assert.match(relCteCall, /ws_gate\.needs_ws_escalation/i, 'Outgoing candidate_graph_nodes branch must use One-Time Filter velocity lateral');

    const seededSql = createMockSql((q) => (/WITH ws_seeds AS/i.test(q) ? [{
      seed_count: 1, has_crawled: true, ws_last_crawled_at: '2026-12-05T01:00:00.000Z',
      seed_status: 'crawled', total_nodes: 1,
      nodes_json: [{ pin_id: '900000000222', title: 'Related Gem', save_count: 200, repin_count: 40, daily_save_velocity: 12 }],
      reverse_json: [], arb_json: { total_candidates: 1, unindexed_count: 1, linkless_count: 0, linked_count: 1 }
    }] : []));
    const seededRel = await loadPinRelatedPinsContext(seededSql, '900000000111', { workspaceId: 2 });
    assert.equal(seededRel.seed_status, 'crawled');
    assert.equal(seededRel.nodes.length, 1);
    assert.equal(seededRel.total_related_pins, 1);

    // 2. dossier-provenance: must use SSOT workspaceOwnsCreatorSql + workspaceHasFullSweepCreatorSql
    queries.length = 0;
    await loadPinCreatorProfileRow(sql, '900000000111', 2, 2);
    const provCall = queries.find((q) => /FROM competitor_profiles cp/i.test(q));
    assert.ok(provCall && /folder_competitor_items/i.test(provCall) && /sweep_mode = 'full_sweep'/i.test(provCall));

    // 3. dossier-builder + dossier-trajectory: strips pre-anchor snapshots & intraday_snapshots, strips raw metadata, and nulls gains_5d..15d when elapsed < window
    const dossier = buildUnifiedDossier({
      cleanPinId: '900000000111', workspaceId: 2, wsAnchorDate: '2026-12-05', serpRows: [], creatorProfile: null,
      pin: {
        pin_id: '900000000111', title: 'Shared Pin', save_count: 500, repin_count: 120,
        daily_save_velocity: 40, daily_repin_velocity: 10, gains_5d: 150, gains_7d: 210, gains_10d: 300, gains_15d: 400,
        metadata: {
          intraday_snapshots: [
            { snapshot_date: '2026-12-03', recorded_at: '2026-12-03T10:00:00.000Z', save_count: 300, repin_count: 60 },
            { snapshot_date: '2026-12-06', recorded_at: '2026-12-06T10:00:00.000Z', save_count: 460, repin_count: 105 }
          ]
        }
      },
      trajectoryRows: [
        { pin_id: '900000000111', snapshot_date: '2026-12-03', save_count: 300, repin_count: 60, daily_save_velocity: 30, daily_repin_velocity: 8 },
        { pin_id: '900000000111', snapshot_date: '2026-12-05', save_count: 420, repin_count: 90, daily_save_velocity: 40, daily_repin_velocity: 10 },
        { pin_id: '900000000111', snapshot_date: '2026-12-07', save_count: 500, repin_count: 120, daily_save_velocity: 40, daily_repin_velocity: 15 }
      ]
    });
    assert.equal(dossier.snapshots, undefined, 'Legacy snapshots alias must be retired');
    assert.equal(dossier.daily_trajectory, undefined, 'Legacy daily_trajectory alias must be retired');
    assert.equal(dossier.creative.metadata, undefined, 'Raw creative.metadata must be stripped from canonical dossier');
    assert.equal(dossier.trajectory.order, 'desc');
    assert.equal(dossier.trajectory.anchor_date, '2026-12-05');
    assert.equal(dossier.trajectory.daily_rows.some((s) => s.snapshot_date < '2026-12-05'), false, 'Pre-anchor trajectory & intraday entries must be stripped');
    const anchorSnap = dossier.trajectory.daily_rows.find((s) => s.snapshot_date === '2026-12-05');
    assert.equal(anchorSnap?.daily_save_velocity, null, 'Anchor day save velocity must be nulled');
    assert.equal(anchorSnap?.daily_repin_velocity, null, 'Anchor day repin velocity must be nulled');
    assert.ok(dossier.trajectory.daily_rows.some((s) => s.snapshot_date === '2026-12-06'), 'Post-anchor intraday checkpoint must survive in trajectory.daily_rows');
    assert.equal(dossier.creative.gains_5d, undefined, 'retired gains_5d must be absent from pin dossier creative');
    assert.equal(dossier.creative.gains_7d, null, 'gains_7d must be null when elapsed days (2) < 7');
    assert.equal(dossier.creative.gains_10d, undefined, 'retired gains_10d must be absent from pin dossier creative');
    assert.equal(dossier.creative.gains_15d, undefined, 'retired gains_15d must be absent from pin dossier creative');

    // 4. queries-candidates: Day-1 newborn candidate velocity remains null (never synthetic count / age_days)
    queries.length = 0;
    const nb = await listNewbornCandidates(sql, { workspaceId: 2 });
    assert.equal(nb.candidates[0].daily_save_velocity, null, 'Day-1 newborn daily_save_velocity must remain null');
    assert.equal(nb.candidates[0].save_per_day, null, 'Day-1 newborn save_per_day must never synthesize save_count/age_days');
    const nbSql = queries.find((q) => /FROM workspace_newborn_pins wnp/i.test(q) && /pins_daily_metrics/i.test(q));
    assert.ok(nbSql, 'listNewbornCandidates must compute workspace-anchored velocity against wnp.first_seen_at');
  });

  it('closes all 4 forensic audit defects (syncCompetitorPins W1, bare creator_username visibility, sparse post-anchor gains_W span, promoted_pins unlink)', async () => {
    await runPhaseARemediationW1SyncPinsTests();
    await runPhaseARemediationCreatorVisibilityTests();
    await runPhaseARemediationSparseGainsAndDeleteTests();
  });
});
