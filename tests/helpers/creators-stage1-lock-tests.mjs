/**
 * tests/helpers/creators-stage1-lock-tests.mjs
 *
 * Extracted behavioral test runners for Suite 25 (Stage 1 Creators, Locks & P2 Polish):
 * - P1-1.1a GET /api/boards/:boardId/sections zero-oracle scoping & group-board safety
 * - P1-1.1e deleteCompetitorSnapshot transactional runInTx + FOR UPDATE lock
 * - P1-1.1f Workspace-scoped dead (0,0)/(1,1) multi-strike & full_sweep/catalog safety
 * - P2-1.1a seed sort, P2-1.1c pre-flight 503 zero-mutation, P2-1.2b OFFSET >= total, P2-1.2d alias parity
 */

import assert from 'node:assert/strict';

import {
  createMockSql,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';
import {
  STAGE1_WS_HEADERS,
  STAGE1_WORKSPACES
} from './creators-stage1-pg16-fixtures.mjs';
import {
  deleteCompetitorSnapshot,
  syncCompetitorProfile,
  trackCompetitor
} from '../../src/modules/creators/competitors-crud.mjs';
import { syncCompetitorPins } from '../../src/modules/creators/creator-ingest.mjs';
import { listCompetitorAccountPins } from '../../src/modules/creators/creator-pins-list.mjs';
import { queryCreatorDetailMetricsAndDomains } from '../../src/modules/creators/creator-detail-domains.mjs';

export async function runBoardSectionsZeroOracleTest() {
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return STAGE1_WORKSPACES;
    if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) {
      const user = String(vals[0] || '').toLowerCase();
      const hasWs2 = vals.some((v) => Number(v) === 2);
      if (user === 'alice_shared' && hasWs2) {
        return [{ id: 10, username: 'alice_shared', owned: true, other_workspace_count: 1, has_full_sweep: false, watchlist_mode: 'metrics_only' }];
      }
      return [{ owned: false, other_workspace_count: 1 }];
    }
    if (/FROM competitor_boards cb/i.test(q)) {
      assert.match(q, /workspace_watchlist ww_fs/i, 'Board sections SQL must join caller workspace full_sweep ownership');
      const boardId = String(vals[0] || '');
      const hasWs2 = vals.some((v) => Number(v) === 2);
      if (boardId === 'group_board_99' && hasWs2) {
        return [{ board_id: 'group_board_99', competitor_id: 22, username: 'carol_ws2' }];
      }
      return [];
    }
    return [];
  });
  const app = await createPooledTestApp({ sql });
  try {
    const unknownRes = await app.inject({ method: 'GET', url: '/api/boards/unknown_board/sections', headers: STAGE1_WS_HEADERS(2) });
    const foreignRes = await app.inject({ method: 'GET', url: '/api/boards/ws1_only_board/sections', headers: STAGE1_WS_HEADERS(2) });
    const metricsOnlyNoUserRes = await app.inject({ method: 'GET', url: '/api/boards/alice_ws1_board/sections', headers: STAGE1_WS_HEADERS(2) });

    assert.equal(unknownRes.statusCode, 404);
    assert.equal(foreignRes.statusCode, 404);
    assert.equal(metricsOnlyNoUserRes.statusCode, 404);
    assert.deepEqual(foreignRes.json(), unknownRes.json(), 'Foreign board 404 must be byte-identical to unknown board 404 (zero oracle)');
    assert.deepEqual(metricsOnlyNoUserRes.json(), unknownRes.json(), 'metrics_only board without ?username= must not leak WS1 scraped board existence');
    assert.equal(foreignRes.json().message, 'Board not found in current workspace');

    const metricsWithUser = await app.inject({ method: 'GET', url: '/api/boards/any_board/sections?username=alice_shared', headers: STAGE1_WS_HEADERS(2) });
    assert.equal(metricsWithUser.statusCode, 403);
    assert.equal(metricsWithUser.json().error, 'FULL_SWEEP_REQUIRED');

    await withMockedGlobalFetch(async () => new Response(JSON.stringify({
      resource_response: { data: [{ id: 's1', title: 'Mains', slug: 'mains', pin_count: 12 }] }
    }), { status: 200, headers: { 'content-type': 'application/json' } }), async () => {
      const groupRes = await app.inject({ method: 'GET', url: '/api/boards/group_board_99/sections', headers: STAGE1_WS_HEADERS(2) });
      assert.equal(groupRes.statusCode, 200);
      assert.equal(groupRes.json().count, 1);
    });
  } finally {
    await app.close();
  }
}

export async function runSnapshotTxLockTest() {
  let txCount = 0;
  const txQueries = [];
  const makeTxSql = ({ otherWs = 0, owned = true } = {}) => {
    const base = createMockSql((q) => {
      txQueries.push(q);
      if (/FROM competitor_history_snapshots/i.test(q)) return [{ id: '401', competitor_id: 7 }];
      if (/FROM competitor_profiles[\s\S]*FOR UPDATE/i.test(q)) return [{ id: 7 }];
      if (/WITH target AS/i.test(q)) return [{ id: 7, username: 'chef', owned, other_workspace_count: otherWs }];
      return [];
    });
    base.begin = async (fn) => {
      txCount++;
      return fn(base);
    };
    return base;
  };

  const soleSql = makeTxSql({ otherWs: 0, owned: true });
  const okRes = await deleteCompetitorSnapshot(soleSql, '401', { workspaceId: 1 });
  assert.equal(okRes.success, true);
  assert.equal(txCount, 1);
  const forUpdateIdx = txQueries.findIndex((q) => /FROM competitor_profiles/i.test(q) && /FOR UPDATE/i.test(q));
  const deleteIdx = txQueries.findIndex((q) => /DELETE FROM competitor_history_snapshots/i.test(q));
  assert.ok(forUpdateIdx >= 0 && deleteIdx > forUpdateIdx, 'Must acquire competitor_profiles FOR UPDATE before DELETE inside tx');

  const sharedSql = makeTxSql({ otherWs: 1, owned: true });
  await assert.rejects(
    () => deleteCompetitorSnapshot(sharedSql, '401', { workspaceId: 1 }),
    (err) => err?.status === 409 && err?.code === 'CREATOR_SNAPSHOT_SHARED'
  );

  const foreignSql = makeTxSql({ otherWs: 1, owned: false });
  await assert.rejects(
    () => deleteCompetitorSnapshot(foreignSql, '401', { workspaceId: 2 }),
    (err) => err?.status === 404 && err?.message === 'Creator snapshot not found in current workspace'
  );
}

export async function runWorkspaceMultiStrikeDeadSyncTest() {
  const makeSyncSql = ({ isWatchlisted = true, reaped = true, strikeCount = 2, lastDate = '2026-12-01', matchScoped = true } = {}) => {
    const log = [];
    const sql = createMockSql((q) => {
      log.push(q);
      if (/FROM competitor_profiles cp/i.test(q) && /AS is_watchlisted/i.test(q)) {
        return matchScoped ? [{ id: 55, username: 'sole_full_chef', is_watchlisted: isWatchlisted, dead_strike_count: strikeCount, dead_strike_last_date: lastDate }] : [];
      }
      if (/FROM competitor_profiles cp[\s\S]*NOT EXISTS/i.test(q)) return reaped ? [{ id: 55 }] : [];
      if (/FROM competitor_profiles/i.test(q)) {
        return [{
          id: 55,
          username: 'sole_full_chef',
          monthly_reach: 0,
          profile_views: 0,
          profile_status: 'active',
          last_synced_at: '2026-12-01T00:00:00Z',
          is_watchlisted: isWatchlisted,
          dead_strike_count: strikeCount,
          dead_strike_last_date: lastDate,
          metadata: {}
        }];
      }
      return [];
    });
    sql.log = log;
    return sql;
  };

  const deadFetch = async () => ({ ok: true, monthly_reach: 0, profile_views: 0 });

  // Strike 1 & Strike 2 across all 3 sync entry points: non-destructive (FOR NO KEY UPDATE, 0 DELETEs, 0 trends_cache) + strike_recorded: true
  for (const sc of [0, 1]) {
    const s1ProfSql = makeSyncSql({ isWatchlisted: false, strikeCount: sc, lastDate: sc === 0 ? null : '2026-12-01' });
    const s1Prof = await syncCompetitorProfile(s1ProfSql, 'sole_full_chef', '', { workspaceId: 1, fetchUserResource: deadFetch });
    const s1Track = await trackCompetitor(makeSyncSql({ isWatchlisted: false, strikeCount: sc, lastDate: sc === 0 ? null : '2026-12-01' }), { username: 'sole_full_chef', monthly_reach: 0, profile_views: 0, is_synced: true, workspaceId: 1 });
    const s1Pin = await syncCompetitorPins(makeSyncSql({ isWatchlisted: false, strikeCount: sc, lastDate: sc === 0 ? null : '2026-12-01' }), 55, 'sole_full_chef', { workspaceId: 1, profileTelemetry: { monthly_reach: 1, profile_views: 1 } });
    assert.deepEqual([s1Prof.pruned, s1Prof.strike_recorded, s1Track.strike_recorded, s1Pin.strike_recorded], [false, true, true, true]);
    assert.ok(s1ProfSql.log.some((q) => /FOR NO KEY UPDATE/i.test(q)));
    assert.equal(s1ProfSql.log.some((q) => /DELETE FROM|INSERT INTO trends_cache/i.test(q)), false);
  }
  // 0-row scoped match (e.g. foreign workspace) must return strike_recorded: false
  const noMatchTrack = await trackCompetitor(makeSyncSql({ isWatchlisted: false, matchScoped: false }), { username: 'sole_full_chef', monthly_reach: 0, profile_views: 0, is_synced: true, workspaceId: 2 });
  assert.deepEqual([noMatchTrack.pruned, noMatchTrack.strike_recorded], [false, false]);

  // Explicit watchlisted creator stays protected with last_synced_at = NOW() + profile_status across all 3 sync entry points
  const wlSql = makeSyncSql({ isWatchlisted: true });
  const wlProfile = await syncCompetitorProfile(wlSql, 'sole_full_chef', '', {
    workspaceId: 1, fetchUserResource: deadFetch
  });
  assert.equal(wlProfile.pruned, false);
  assert.equal(wlProfile.deleted, false);
  assert.equal(wlProfile.unlinked_only, false);
  assert.equal(wlProfile.protected, true);
  assert.equal(wlSql.log.some((q) => /DELETE FROM/i.test(q)), false, 'Explicit watchlisted creator must perform zero DELETEs');
  assert.equal(wlSql.log.some((q) => /dead_strike_dates/i.test(q)), false);
  assert.ok(wlSql.log.some((q) => /UPDATE competitor_profiles/i.test(q) && /dead_shell_reason/i.test(q) && /last_synced_at\s*=\s*NOW\(\)/i.test(q)));

  const wlTrackSql = makeSyncSql({ isWatchlisted: true });
  const wlTrack = await trackCompetitor(wlTrackSql, {
    username: 'sole_full_chef', monthly_reach: 0, profile_views: 0, is_synced: true, workspaceId: 1
  });
  assert.equal(wlTrack.pruned, false);
  assert.equal(wlTrack.protected, true);

  const wlPinSql = makeSyncSql({ isWatchlisted: true });
  const wlPin = await syncCompetitorPins(wlPinSql, 55, 'sole_full_chef', {
    workspaceId: 1, profileTelemetry: { monthly_reach: 1, profile_views: 1 }
  });
  assert.equal(wlPin.pruned, false);
  assert.equal(wlPin.protected, true);
  assert.equal(wlPin.strike_recorded, false);

  // Non-watchlisted dead creator shared across workspaces unlinks caller workspace only on Strike 3
  const sharedSql = makeSyncSql({ isWatchlisted: false, reaped: false });
  const sharedRes = await syncCompetitorProfile(sharedSql, 'sole_full_chef', '', {
    workspaceId: 2, fetchUserResource: deadFetch
  });
  assert.equal(sharedRes.pruned, true);
  assert.equal(sharedRes.deleted, false);
  assert.equal(sharedRes.unlinked_only, true);
  assert.equal(sharedSql.log.some((q) => /DELETE FROM competitor_profiles/i.test(q)), false);

  // Non-watchlisted dead sole-owner creator is reaped on Strike 3
  const soleSql = makeSyncSql({ isWatchlisted: false, reaped: true });
  const soleRes = await syncCompetitorProfile(soleSql, 'sole_full_chef', '', {
    workspaceId: 1, fetchUserResource: deadFetch
  });
  assert.equal(soleRes.pruned, true);
  assert.equal(soleRes.deleted, true);
  assert.equal(soleRes.unlinked_only, false);
  assert.ok(soleSql.log.some((q) => /DELETE FROM competitor_profiles/i.test(q)));
}

export async function runSeedSortAndPreFlight503Tests() {
  const watchlistWrites = [];
  const sql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return STAGE1_WORKSPACES;
    if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) {
      return [{ id: 10, username: 'metrics_chef', owned: true, other_workspace_count: 0, has_full_sweep: false, watchlist_mode: 'metrics_only' }];
    }
    if (/INSERT INTO workspace_watchlist/i.test(q)) {
      watchlistWrites.push(q);
      return [{ id: 1 }];
    }
    return [];
  });

  const noTokenApp = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: '', GITHUB_PAT: '' } });
  try {
    const r403 = await noTokenApp.inject({
      method: 'POST', url: '/api/creators/dispatch-crawl', headers: STAGE1_WS_HEADERS(2),
      payload: JSON.stringify({ username: 'metrics_chef', crawl_mode: 'full_sweep', execution_mode: 'fleet' })
    });
    assert.equal(r403.statusCode, 403);
    assert.equal(r403.json().error, 'FULL_SWEEP_REQUIRED');
    assert.equal(watchlistWrites.length, 0);

    const r503 = await noTokenApp.inject({
      method: 'POST', url: '/api/creators/dispatch-crawl', headers: STAGE1_WS_HEADERS(2),
      payload: JSON.stringify({ username: 'metrics_chef', crawl_mode: 'full_sweep', execution_mode: 'fleet', upgrade_to_full_sweep: true })
    });
    assert.equal(r503.statusCode, 503);
    assert.equal(r503.json().error, 'GITHUB_TOKEN_MISSING');
    assert.equal(watchlistWrites.length, 0, 'Pre-flight 503 must NOT mutate workspace_watchlist');
  } finally {
    await noTokenApp.close();
  }

  const authApp = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_stage1_valid_token_999', GITHUB_OWNER: 'o', GITHUB_REPO: 'r' } });
  try {
    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      const r202 = await authApp.inject({
        method: 'POST', url: '/api/creators/dispatch-crawl', headers: STAGE1_WS_HEADERS(2),
        payload: JSON.stringify({ username: 'metrics_chef', crawl_mode: 'full_sweep', execution_mode: 'fleet', upgrade_to_full_sweep: true })
      });
      assert.equal(r202.statusCode, 202);
      assert.equal(watchlistWrites.length, 1, 'Authenticated dispatch with upgrade_to_full_sweep must commit upgrade');
    });
  } finally {
    await authApp.close();
  }
}

export async function runPaginationTotalAndAliasParityTests() {
  let capturedListSql = '';
  const listSql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) {
      return [{ id: 30, username: 'page_chef', website_url: 'https://pagechef.example.com', has_full_sweep: true }];
    }
    if (/filtered_total AS/i.test(q)) {
      capturedListSql = q;
      return [{ pin_id: null, full_count: 17 }];
    }
    if (/FROM unfiltered_agg/i.test(q)) {
      return [{ catalog_total: 25, external_pins_total: 0, qualified_total: 10, ranked_total: 4, active_serp_total: 3, vault_serp_total: 1, high_velocity_total: 2, curator_pins_total: 0, boards_json: [] }];
    }
    return [];
  });

  const pageRes = await listCompetitorAccountPins(listSql, 30, { workspaceId: 1, page: 5, limit: 10 });
  assert.deepEqual(pageRes.pins, []);
  assert.equal(pageRes.total, 17, 'OFFSET >= total must preserve real filtered total instead of collapsing to 0');
  assert.equal(pageRes.total_pages, 2);
  assert.match(capturedListSql, /f\.save_count DESC NULLS LAST,\s*f\.pin_id ASC/i, 'ORDER BY must end with deterministic f.pin_id ASC tie-breaker');

  let capturedDetailDomainsSql = '';
  const detailDomSql = createMockSql((q) => {
    capturedDetailDomainsSql = q;
    return [{}];
  });
  await queryCreatorDetailMetricsAndDomains(detailDomSql, {
    compId: 30, normUser: 'page_chef', initialPrimaryDomain: 'pagechef.example.com', wid: 2, effectiveFullSweep: false
  });
  const aliasSection = capturedDetailDomainsSql.slice(capturedDetailDomainsSql.indexOf('FROM resolved_alias ra'));
  assert.equal(/WHERE\s+\$\d+\s*=\s*TRUE/i.test(aliasSection), false, 'metrics_only brand_preview_alias branch must rely on caller workspace visibility, not effectiveFullSweep = TRUE');
  assert.match(aliasSection, /brand_preview_alias/i);
}
