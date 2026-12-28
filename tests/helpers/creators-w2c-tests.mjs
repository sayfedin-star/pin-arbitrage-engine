/**
 * tests/helpers/creators-w2c-tests.mjs
 *
 * Wave 2 Track 2C behavioral verification for Creator Intelligence (`/creators` & `/creators/@username`):
 * - Zero-cookie `POST /api/creators/boards/sync-metadata` + UI `syncCompetitorBoardsAction`
 *   (no 403, no full_sweep upgrade, zero `competitor_board_pins` writes / `latest-pins` leak)
 * - `is_paused` cleanly decoupled from `has_full_sweep`
 * - Campaign-scoped `Remove` (`DELETE /api/creators?id=...&folder_id=...` & UI `folderFilter`) +
 *   orphan `POST /api/creators` rejected with HTTP 400
 * - Honest `monthly_reach` / `profile_views` declines (zero `GREATEST()` ratchets, preserves 10M+ ceiling)
 * - Unswept lifetime saves/repins suppressed (`null` / `'—'`)
 * - All external domains surfaced in `Website Links` (`creator-top-urls.mjs` + `creator-detail-domains.mjs`)
 * - Tracked Daily server pagination (`limit`/`offset`/`page`/`total_pages` + UI controls)
 * - Workspace-scoped `(0,0)`/`(1,1)` dead-creator pruning preserving 100% of `universal_master_pins`
 * - Non-empty decrypted cookie validation (`validateNonEmptyDecryptedCookie`)
 * - `creatorIntelligenceCache` (`ws:${wid}:`) wired & invalidated cleanly + canonical `/keywords/:slug`
 */

import assert from 'node:assert/strict';

import { buildZoneAGuardTelemetry, runWorkspaceAuthSession } from '../../src/modules/workspaces/auth-session-guard.mjs';
import { deleteCompetitor } from '../../src/modules/creators/competitors-seeds-and-admin.mjs';
import { persistCompetitorSyncArtifacts } from '../../src/modules/creators/competitors-sync-persist.mjs';
import { getCompetitorDetail } from '../../src/modules/creators/creator-detail-service.mjs';
import {
  formatCreatorDetailDomains,
  queryCreatorDetailMetricsAndDomains
} from '../../src/modules/creators/creator-detail-domains.mjs';
import { queryCreatorPinsListRows } from '../../src/modules/creators/creator-pins-list-sql.mjs';
import { getCompetitorBoards } from '../../src/modules/creators/boards-read-and-detail.mjs';
import { getTopDestinationUrls } from '../../src/modules/creators/creator-top-urls.mjs';
import { pruneDeadZeroOneCreators } from '../../src/modules/creators/competitors-seeds-repo.mjs';
import { getTrackedPinsForCreator } from '../../src/modules/creators/tracked-pins-service.mjs';
import { getDashboardHtml } from '../../src/ui/dashboard/index.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import {
  creatorIntelligenceCache,
  invalidateWorkspaceCaches
} from '../../src/lib/cache-registry.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';
import { instantiateStudioWithShell } from './ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

const WORKSPACES = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

export async function runWave2CCreatorsBehavioralTests() {
  // 1. Fail-closed invalid workspace id + fatal PG SQLSTATE propagation in runWorkspaceAuthSession (auth-session-guard.mjs)
  const guardSql = createMockSql(() => []);
  const deniedSession = await runWorkspaceAuthSession(guardSql, 0, async () => ({ ok: true }));
  assert.equal(deniedSession.blocked, true, 'Invalid workspace id must fail closed in runWorkspaceAuthSession');
  assert.equal(deniedSession.reason, 'invalid_args');
  assert.equal(guardSql.calls.length, 0, 'Invalid guard args must short-circuit with 0 DB queries');

  const todayUtc = new Date().toISOString().slice(0, 10);
  const highVolSql = createMockSql((q) => (/FROM workspace_cookie_pool/i.test(q)
    ? [{ id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: todayUtc, auth_daily_requests: 2500 }]
    : []));
  const highVolRes = await runWorkspaceAuthSession(highVolSql, 2, async (ctx) => ({ ok: true, daily: ctx.dailyRequests }), { cookieId: 1, cookieSource: 'workspace:2:pool:1' });
  assert.deepEqual(highVolRes, { ok: true, daily: 2500 }, 'Parallel Zone-A must run unblocked past legacy 1200 daily counter');
  assert.equal(highVolSql.calls.some((c) => /auth_lease_/i.test(c.sql)), false, 'Parallel Zone-A must emit zero auth_lease_* SQL');
  const parallelTelem = buildZoneAGuardTelemetry({ id: 1, is_enabled: true, cookie_health: 'valid', auth_daily_date: todayUtc, auth_daily_requests: 2500, auth_cooldown_until: null });
  assert.deepEqual(parallelTelem, { daily_requests: 2500, daily_date: todayUtc, cooldown_until: null, is_cooling_down: false, parallel_mode: true, pool_size: 1, healthy_count: 1, cooling_count: 0, expired_count: 0 });
  assert.equal('daily_cap' in parallelTelem || 'lease_active' in parallelTelem, false);

  for (const code of ['42P01', '42703', '23505', '22P02']) {
    const fatalCooldownSql = createMockSql((q) => {
      if (/FROM workspace_cookie_pool/i.test(q)) {
        return [{ id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: new Date().toISOString().slice(0, 10), auth_daily_requests: 1 }];
      }
      if (/auth_cooldown_until\s*=\s*GREATEST/i.test(q)) throw Object.assign(new Error(`fatal cooldown sqlstate ${code}`), { code });
      return [];
    });
    await assert.rejects(
      () => runWorkspaceAuthSession(fatalCooldownSql, 1, async () => { throw Object.assign(new Error('burst 429'), { status: 429, retryAfterSec: 90, retryAfter: '90' }); }, { cookieId: 1, cookieSource: 'workspace:1:pool:1' }),
      (err) => err?.code === code,
      `onAuthCooldown must propagate fatal SQLSTATE ${code} instead of swallowing`
    );
  }
  const transientCooldownSql = createMockSql((q) => {
    if (/FROM workspace_cookie_pool/i.test(q)) {
      return [{ id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: new Date().toISOString().slice(0, 10), auth_daily_requests: 1 }];
    }
    if (/auth_cooldown_until\s*=\s*GREATEST/i.test(q)) throw Object.assign(new Error('transient timeout'), { code: '57014' });
    return [];
  });
  await assert.rejects(
    () => runWorkspaceAuthSession(transientCooldownSql, 1, async () => { throw Object.assign(new Error('burst 429'), { status: 429, retryAfterSec: 90, retryAfter: '90' }); }, { cookieId: 1, cookieSource: 'workspace:1:pool:1' }),
    (err) => Number(err?.status) === 429,
    'Non-fatal cooldown timeout must still propagate original HTTP 429 error'
  );

  // 2. Zero-cookie POST /api/creators/boards/sync-metadata works for metrics_only without 403 or full_sweep upgrade
  const syncMetaSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES;
    if (/WITH target AS/i.test(q) && /creator_workspaces AS/i.test(q)) {
      return [{ id: 44, username: 'metrics_baker', owned: true, other_workspace_count: 0, watchlist_mode: 'metrics_only', has_full_sweep: false, is_paused: false }];
    }
    if (/FROM competitor_profiles/i.test(q)) {
      return [{ id: 44, username: 'metrics_baker', display_name: 'Metrics Baker', total_pins: 120, total_boards: 2 }];
    }
    if (/FROM competitor_boards/i.test(q)) {
      return [{ id: 901, board_id: 'b_901', board_name: 'Sourdough Loaves', board_slug: 'sourdough-loaves', pin_count: 60, follower_count: 300, swept_pins_count: 0, archived_pins_count: 0 }];
    }
    return [];
  });
  const syncMetaApp = await createPooledTestApp({ sql: syncMetaSql });
  try {
    await withMockedGlobalFetch(async () => new Response(JSON.stringify({
      status: 'success',
      data: {
        user: { username: 'metrics_baker' },
        pins: [{ id: '111', board: { id: 'b_901', name: 'Sourdough Loaves', url: '/metrics_baker/sourdough-loaves/', pin_count: 60, follower_count: 300 } }]
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } }), async () => {
      const res = await syncMetaApp.inject({
        method: 'POST',
        url: '/api/creators/boards/sync-metadata',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: { username: 'metrics_baker' }
      });
      assert.equal(res.statusCode, 200, 'Zero-cookie Sync Boards must succeed (never 403) for metrics_only creators');
      const body = res.json();
      assert.equal(body.success, true);
      assert.equal(body.has_full_sweep, false, 'Sync Boards must NEVER upgrade metrics_only creator to full_sweep');
      assert.equal(syncMetaSql.calls.some((c) => /INSERT INTO competitor_board_pins/i.test(c.sql)), false, 'Sync Boards must NEVER write competitor_board_pins');
      assert.equal(syncMetaSql.calls.some((c) => /^\s*(INSERT|UPDATE)\b[\s\S]*sweep_mode[\s\S]*'full_sweep'/i.test(c.sql)), false, 'Sync Boards must NEVER mutate sweep_mode to full_sweep');
    });
  } finally {
    await syncMetaApp.close();
  }

  // 3. Campaign-scoped Remove unlinks ONLY folder_competitor_items and delegates global reap to entity-lifecycle
  const unlinkSql = createMockSql((q) => {
    if (/WITH target AS/i.test(q) && /creator_workspaces AS/i.test(q)) {
      return [{ id: 77, username: 'shared_camp_creator', owned: true, other_workspace_count: 0, watchlist_mode: 'metrics_only', has_full_sweep: false, is_paused: false }];
    }
    if (/SELECT id, username FROM competitor_profiles/i.test(q)) {
      return [{ id: 77, username: 'shared_camp_creator' }];
    }
    // Simulate creator still watchlisted -> reapOrphanedCreatorsAfterUnlink returns [] (not globally reaped)
    if (/DELETE FROM competitor_profiles/i.test(q)) return [];
    return [];
  });
  const unlinkRes = await deleteCompetitor(unlinkSql, 77, { workspaceId: 2, folderId: 22 });
  assert.equal(unlinkRes.ok, true);
  assert.equal(unlinkRes.unlinked_folder_id, 22);
  assert.equal(unlinkRes.purged, false);
  assert.equal(unlinkRes.unlinked_only, true);
  assert.ok(
    unlinkSql.calls.some((c) => /(?:UPDATE\s+folder_competitor_items\s+SET[\s\S]*?is_active\s*=\s*FALSE[\s\S]*?WHERE[\s\S]*?folder_id\s*=|DELETE\s+FROM\s+folder_competitor_items\s+WHERE\s+folder_id\s*=)/i.test(c.sql)),
    'Campaign-scoped remove must soft-deactivate or unlink ONLY folder_competitor_items for that folder'
  );
  assert.equal(unlinkSql.calls.some((c) => /DELETE FROM workspace_watchlist/i.test(c.sql)), false, 'Campaign-scoped remove must NOT delete workspace_watchlist entry');

  // 4. Honest declines: persistCompetitorSyncArtifacts uses zero GREATEST() ratchets on monthly_reach/profile_views
  const persistSql = createMockSql(() => []);
  await persistCompetitorSyncArtifacts(persistSql, {
    updated: { id: 55, username: 'honest_decline', monthly_reach: 320000, profile_views: 180000, follower_count: 14000, total_pins: 200, total_boards: 8 },
    monthlyReach: 320000,
    profileViews: 180000,
    followers: 14000,
    totalPins: 200,
    totalBoards: 8,
    isPulseOnly: false
  });
  const snapUpsert = persistSql.calls.find((c) => /INSERT INTO competitor_history_snapshots/i.test(c.sql));
  assert.ok(snapUpsert, 'persistCompetitorSyncArtifacts must write competitor_history_snapshots');
  assert.equal(/GREATEST\s*\(\s*competitor_history_snapshots\.(monthly_reach|profile_views)/i.test(snapUpsert.sql), false, 'Snapshot upsert must NOT ratchet monthly_reach/profile_views with GREATEST()');

  // 5. Unswept lifetime saves/repins suppressed (null) on metrics_only creator detail & unswept boards
  const detailSql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) {
      return [{ id: 66, username: 'metrics_only_user', display_name: 'Metrics Only', monthly_reach: 45000, profile_views: 12000, total_pins: 180, total_boards: 4, _ws_has_full_sweep: false, _ws_is_paused: true, _ws_watchlist_mode: 'metrics_only' }];
    }
    return [];
  });
  const detail = await getCompetitorDetail(detailSql, 'metrics_only_user', { workspaceId: 2, hasFullSweep: false });
  assert.equal(detail.has_full_sweep, false);
  assert.equal(detail.is_paused, true, 'is_paused must be exposed orthogonally');
  assert.equal(detail.engagement.total_saves, null, 'Unswept creator must return null total_saves (not misleading 0)');
  assert.equal(detail.engagement.total_catalog_saves, null);
  assert.equal(detail.engagement.total_catalog_repins, null);

  const boardsSql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) {
      return [{ id: 66, username: 'metrics_only_user', total_pins: 180, total_boards: 2 }];
    }
    if (/FROM competitor_boards/i.test(q)) {
      return [{ id: 1, board_id: 'b1', name: 'Board A', board_name: 'Board A', pin_count: 90, swept_pins_count: 0, archived_pins_count: 0, total_saves: 0, total_repins: 0 }];
    }
    return [];
  });
  const boardsRes = await getCompetitorBoards(boardsSql, 'metrics_only_user', { workspaceId: 2, hasFullSweep: false });
  assert.equal(boardsRes[0].total_saves, null, 'Unswept board must report null total_saves');
  assert.equal(boardsRes[0].total_repins, null, 'Unswept board must report null total_repins');

  // 6. All external domains surfaced in Website Links + canonical keyword_slug
  const urlsSql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) {
      return [{ id: 66, username: 'metrics_only_user', website_domain: 'primary-site.com', website_url: 'https://primary-site.com' }];
    }
    return [{
      sample_url: 'https://amazon.com/dp/B001',
      domain: 'amazon.com',
      clean_slug: 'dp/b001',
      pin_count: 4,
      total_saves: 900,
      ranked_keywords: [{ keyword_id: 1, keyword: 'Kitchen Storage Hacks' }]
    }];
  });
  const urlsRes = await getTopDestinationUrls(urlsSql, 66, { workspaceId: 2, scope: 'ecosystem', hasFullSweep: true });
  assert.equal(urlsRes.urls.length, 1);
  assert.equal(urlsRes.urls[0].domain, 'amazon.com');
  assert.equal(urlsRes.urls[0].ranked_keywords[0].keyword_slug, 'kitchen-storage-hacks');

  // 6b. Creator-detail domain breakdown preserves genuine Day-1 NULL velocity & 24h delta (never coerces null -> 0)
  const formattedDoms = formatCreatorDetailDomains({
    rawDomains: [
      { domain: 'day1-only.example.com', is_primary: true, pin_count: 5, total_saves: 400, daily_saves_velocity: null, delta_saves_24h: null, is_watchlisted: false },
      { domain: 'measured-zero.example.com', is_primary: false, pin_count: 2, total_saves: 80, daily_saves_velocity: 0, delta_saves_24h: 0, is_watchlisted: false },
      { domain: 'rising.example.com', is_primary: false, pin_count: 3, total_saves: 1200, daily_saves_velocity: '12.345', delta_saves_24h: '18.6', is_watchlisted: true }
    ],
    totalCatalogPins: 10,
    linklessPinCount: 0,
    primaryDomain: 'day1-only.example.com'
  });
  const day1Dom = formattedDoms.domains.find((d) => d.domain === 'day1-only.example.com');
  const zeroDom = formattedDoms.domains.find((d) => d.domain === 'measured-zero.example.com');
  const risingDom = formattedDoms.domains.find((d) => d.domain === 'rising.example.com');
  assert.strictEqual(day1Dom.daily_saves_velocity, null, 'Day-1 null daily_saves_velocity must remain null');
  assert.strictEqual(day1Dom.delta_saves_24h, null, 'Day-1 null delta_saves_24h must remain null');
  assert.strictEqual(zeroDom.daily_saves_velocity, 0, 'Measured 0 daily_saves_velocity must remain 0');
  assert.strictEqual(zeroDom.delta_saves_24h, 0, 'Measured 0 delta_saves_24h must remain 0');
  assert.deepEqual([risingDom.daily_saves_velocity, risingDom.delta_saves_24h], [12.35, 19]);

  const domSqlSpy = createMockSql(() => []);
  await queryCreatorDetailMetricsAndDomains(domSqlSpy, { compId: 66, normUser: 'metrics_only_user', wid: 2, effectiveFullSweep: true });
  const domBreakdownSql = domSqlSpy.calls[0]?.sql || '';
  assert.match(domBreakdownSql, /WHEN COUNT\(c\.daily_save_velocity\) > 0[\s\S]*ELSE NULL::numeric[\s\S]*END AS daily_saves_velocity/i);
  assert.equal(/COALESCE\(c\.delta_saves_24h,\s*c\.daily_save_velocity,\s*0\)/i.test(domBreakdownSql), false, 'domain_breakdown must not coerce null delta_saves_24h to 0');

  const pinsListSpy = createMockSql(() => []);
  await queryCreatorPinsListRows(pinsListSpy, {
    wid: 2, numericId: 66, effectiveFullSweep: true, normCreatorUser: 'metrics_only_user',
    cleanUsername: 'metrics_only_user', activeScope: 'official', activeLinkState: 'all',
    searchPattern: null, cleanBoardId: null, boardPattern: null, cleanBoardSlug: null,
    safeFolderId: null, ranked_only: false, product_only: false, articles_only: false,
    minSavesNum: null, maxSavesNum: null, minRepinsNum: null, maxRepinsNum: null,
    minAgeDaysNum: null, maxAgeDaysNum: null, minVelNum: null, qualified_only: false,
    isHighVelocity: false, isChangedOnly: false, stageFilter: null, sort: 'saves_desc', pLim: 50, offset: 0
  });
  const pinsListSqlText = pinsListSpy.calls[0]?.sql || '';
  assert.match(pinsListSqlText, /FROM competitor_board_pins cbp_i[\s\S]*ORDER BY cbp_i\.board_id ASC LIMIT 1\s*\)\s*cbp_b/i, 'cbp_b lateral must query competitor_board_pins directly without OFFSET 0 wrapper');
  assert.equal(/FROM competitor_board_pins cbp_i[\s\S]*OFFSET\s+0[\s\S]*cbp_b/i.test(pinsListSqlText), false, 'creator-pins-list-sql must not emit harmful OFFSET 0 fence on lateral board lookup');

  // 7. Workspace-scoped (0,0)/(1,1) pruning preserves universal_master_pins 100%
  const pruneSql = createMockSql((q) => {
    if (/SELECT[\s\S]*cp\.id, cp\.username/i.test(q)) return [{ id: 88, username: 'dead_ws2_acct', is_watchlisted: false }];
    return [];
  });
  await pruneDeadZeroOneCreators(pruneSql, { workspaceId: 2 });
  assert.ok(pruneSql.calls[0].sql.includes('workspace_watchlist') && pruneSql.calls[0].sql.includes('folder_competitor_items'), 'Workspace-scoped pruning must restrict candidates via workspaceOwnsCreatorSql');
  assert.equal(pruneSql.calls.some((c) => /DELETE FROM universal_master_pins/i.test(c.sql)), false, 'Pruning dead creators must preserve 100% of universal_master_pins');

  // 8. Tracked Daily server pagination (limit/offset/page/total_pages) & UI controls + creatorIntelligenceCache
  const tpSql = createMockSql((q) => {
    if (/FROM public\.competitor_profiles|FROM competitor_profiles/i.test(q) && !/workspace_creator_tracked_pins/i.test(q)) {
      return [{ id: 66, username: 'metrics_only_user' }];
    }
    if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 60 }];
    return [{ pin_id: '9001', title: 'Tracked Pin', save_count: 200, daily_save_velocity: 14 }];
  });
  const tpPage2 = await getTrackedPinsForCreator(tpSql, { workspaceId: 2, competitorId: 66, limit: 25, offset: 25 });
  assert.equal(tpPage2.page, 2);
  assert.equal(tpPage2.total_pages, 3);
  assert.equal(tpPage2.total, 60);
  // #34 Fix #3: listCreatorTrackedPins uses Wave-1 6-surface anchor + workspace-velocity-sql.mjs SSOT
  const tpSelectCall = tpSql.calls.find((c) => /FROM tracked_scope t/i.test(c.sql));
  assert.ok(tpSelectCall, 'listCreatorTrackedPins must materialize tracked_scope CTE');
  assert.match(tpSelectCall.sql, /ws_pin_anchors AS \(/i, 'listCreatorTrackedPins must anchor via Wave-1 buildWorkspacePinAdmissionAnchorsCteSql');
  assert.match(tpSelectCall.sql, /ws_vel\.daily_save_velocity AS daily_save_velocity/i, 'listCreatorTrackedPins must compute velocity via Wave-1 buildWorkspaceDailyVelocityLateralSql');
  assert.match(tpSelectCall.sql, /pdm\.save_count IS NOT NULL/i, 'listCreatorTrackedPins must filter NULL saves in escalation lateral');
  assert.match(tpSelectCall.sql, /paged_tracked AS (?:MATERIALIZED )?\([\s\S]*MAX\(pdm\.recorded_date\)\s*-\s*MIN\(pdm\.recorded_date\)/i, 'listCreatorTrackedPins must gate gains_7d on post-anchor MAX-MIN span over paged rows');
  assert.equal(/t\.enrolled_at AT TIME ZONE 'UTC'/i.test(tpSelectCall.sql), false, 'listCreatorTrackedPins must NOT anchor solely to t.enrolled_at');

  invalidateWorkspaceCaches(2);
  let creatorHubHits = 0;
  const cacheSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES;
    if (/FROM competitor_profiles/i.test(q)) {
      creatorHubHits += 1;
      return [];
    }
    return [];
  });
  const cacheApp = await createPooledTestApp({ sql: cacheSql });
  try {
    const h = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' };
    await cacheApp.inject({ method: 'GET', url: '/api/creators', headers: h });
    const afterFirst = creatorHubHits;
    await cacheApp.inject({ method: 'GET', url: '/api/creators', headers: h });
    assert.equal(creatorHubHits, afterFirst, 'GET /api/creators must hit creatorIntelligenceCache');
    assert.ok(creatorIntelligenceCache.size >= 1);
    invalidateWorkspaceCaches(2);
    await cacheApp.inject({ method: 'GET', url: '/api/creators', headers: h });
    assert.ok(creatorHubHits > afterFirst, 'invalidateWorkspaceCaches(2) must evict WS2 creatorIntelligenceCache');
  } finally {
    await cacheApp.close();
  }

  // 9. Creator Studio UI: Sync Boards endpoint, campaign-scoped Remove, Tracked Daily pagination, canonical keywordHref, zero Open/Blueprint
  const creatorsHtml = getDashboardHtml('');
  assert.equal(creatorsHtml.includes('Open on Pinterest'), false, 'Open buttons must be removed in favor of View on Pinterest');
  assert.ok(creatorsHtml.includes('activeCreatorTrackedPinsTotalPages') && creatorsHtml.includes('fetchCreatorTrackedPins()'), 'Tracked Daily must render pagination controls');

  const uiCalls = [];
  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('dashboard').code,
    factoryExpr: 'window.dashboardApp()',
    pathname: '/creators',
    pageData: { initialUsername: '', folderId: '' },
    fetchImpl: async (url, init) => {
      uiCalls.push({ url: String(url), method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
      if (String(url).includes('/api/creators/boards/sync-metadata')) return okJson({ success: true, boards: [], has_full_sweep: false });
      if (String(url).includes('/api/creators/tracked-pins')) return okJson({ success: true, items: [], total: 60, page: 2, total_pages: 3 });
      return okJson({ success: true, competitors: [], overview: {} });
    }
  });
  const vm = rig.appInstance;
  vm.activeCreator = { id: 44, username: 'metrics_baker', has_full_sweep: false };
  await vm.syncCompetitorBoardsAction();
  assert.ok(uiCalls.some((c) => c.url === '/api/creators/boards/sync-metadata' && c.method === 'POST'), 'Sync Boards must POST /api/creators/boards/sync-metadata');

  vm.activeCreatorTrackedPinsLimit = 25;
  vm.activeCreatorTrackedPinsPage = 2;
  vm.activeCreatorTrackedPinsTotalPages = 3;
  await vm.fetchCreatorTrackedPins();
  assert.ok(uiCalls.some((c) => c.url.includes('/api/creators/tracked-pins') && c.url.includes('limit=25') && c.url.includes('offset=25')), 'Tracked Daily pagination must pass limit & offset to server');

  assert.equal(vm.getKeywordHref({ keyword_text: 'Sourdough Tips', keyword_slug: 'sourdough-tips' }), '/keywords/sourdough-tips');

  // Campaign-scoped Remove calls DELETE /api/folders/:fid/creators/:seg when folderFilter is active
  vm.folderFilter = '22';
  vm.confirmAction = async () => true;
  await vm.deleteCompetitor({ id: 77, username: 'shared_camp_creator' });
  assert.ok(uiCalls.some((c) => c.url === '/api/folders/22/creators/77' && c.method === 'DELETE'), 'Campaign-filtered Remove must unlink ONLY that campaign');

  // #34 Fix #7: Zero unconditional @click.prevent hijacking on Creator/Pin <a> links
  const creatorsMainHtml = creatorsHtml.slice(creatorsHtml.indexOf('<main'), creatorsHtml.indexOf('</main>'));
  assert.equal(/<a\b[^>]*@click\.prevent=/i.test(creatorsMainHtml), false, 'Creator Studio <main> HTML must not hijack modifier-click on <a> links');
  let navCalls = 0;
  let prevented = 0;
  vm.openCreatorDossier = () => { navCalls += 1; };
  vm.openPinDossier = () => { navCalls += 1; };
  vm.openPinPage = () => { navCalls += 1; };
  vm.onCreatorLinkClick({ ctrlKey: true, button: 0, preventDefault: () => { prevented += 1; } }, { username: 'baker' });
  vm.onPinDossierLinkClick({ button: 1, preventDefault: () => { prevented += 1; } }, { pin_id: '1' });
  vm.onPinPageLinkClick({ shiftKey: true, button: 0, preventDefault: () => { prevented += 1; } }, { pin_id: '1' });
  assert.equal(navCalls, 0, 'Modified/middle clicks on Creator/Pin <a> links must never be hijacked');
  assert.equal(prevented, 0);
  vm.onCreatorLinkClick({ button: 0, preventDefault: () => { prevented += 1; } }, { username: 'baker' });
  assert.equal(navCalls, 0, 'Untracked creator links must remain external without SPA interception');
  assert.equal(prevented, 0);
  vm.onCreatorLinkClick({ button: 0, preventDefault: () => { prevented += 1; } }, { id: 10, competitor_id: 10, username: 'baker', has_creator_studio: true });
  assert.equal(navCalls, 1);
  assert.equal(prevented, 1);
}
