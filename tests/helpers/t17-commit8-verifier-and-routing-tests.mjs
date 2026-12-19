/**
 * tests/helpers/t17-commit8-verifier-and-routing-tests.mjs
 *
 * Behavioral regression tests for Commit #8:
 *   - P0-2 / P0-3: Live Read-Only Verifier (`runLiveReadOnlyVerification`) via real `app.inject()`
 *     on BOTH a 100% empty fresh V5 database AND a populated multi-workspace V5 database,
 *     plus empty-DB Stage 0 fleet dispatch for `keyword-fleet` and `creator-fleet`.
 *   - P0-4: Direct `/@handle`, `/creators/:username`, `/:username/:boardSlug`, and `'serp_<handle>'`
 *     UI client routing end-to-end against real Fastify `/api/creators/*` routes -> 0 `400 BAD_REQUEST`.
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import {
  runLiveReadOnlyVerification,
  evaluateCreatorsPayload,
  evaluateDomainsPayload
} from '../../scripts/verify-live-readonly.mjs';
import { invalidateEdgeCache } from '../../src/http/security-and-response.mjs';
import { invalidateWorkspaceCaches } from '../../src/lib/cache-registry.mjs';
import { runCreatorFleetDispatch } from '../../scripts/creator-fleet.mjs';
import { runKeywordFleetDispatch } from '../../scripts/lib/keyword-fleet-dispatch.mjs';
import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import {
  TEST_API_KEY,
  TEST_ENCRYPTION_KEY_HEX,
  createMockSql
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';
import { instantiateStudioWithShell } from './ui-shell-alpine-audit.mjs';

function makeInjectFetch(app, { defaultApiKey = '', record = null } = {}) {
  return async (urlInput, init = {}) => {
    const rawUrl = String(urlInput || '');
    const parsed = new URL(rawUrl, 'http://127.0.0.1:3000');
    const pathWithQuery = parsed.pathname + parsed.search;
    const method = String(init.method || 'GET').toUpperCase();
    const headers = {};
    if (init.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers)) {
        if (v !== undefined && v !== null) headers[k.toLowerCase()] = String(v);
      }
    }
    if (defaultApiKey && !headers['x-api-key']) {
      headers['x-api-key'] = defaultApiKey;
    }
    const injectOpts = { method, url: pathWithQuery, headers };
    if (init.body !== undefined && init.body !== null) {
      injectOpts.payload = typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
    }
    const res = await app.inject(injectOpts);
    if (record) {
      record.push({
        method,
        url: pathWithQuery,
        status: res.statusCode,
        body: init.body ? (typeof init.body === 'string' ? init.body : JSON.stringify(init.body)) : null
      });
    }
    const resHeaders = new Headers();
    for (const [k, v] of Object.entries(res.headers || {})) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        for (const item of v) resHeaders.append(k, String(item));
      } else {
        resHeaders.set(k, String(v));
      }
    }
    return {
      ok: res.statusCode >= 200 && res.statusCode < 300,
      status: res.statusCode,
      headers: resHeaders,
      text: async () => res.body,
      json: async () => res.json()
    };
  };
}

function makeEmptyV5DbSql() {
  return createMockSql((q) => {
    if (/^\s*SELECT\s+1\b/i.test(q)) return [{ alive: 1 }];
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, folders_count: 0, watchlist_count: 0 }];
    }
    if (q.includes('FROM workspaces') && q.includes('WHERE id =')) {
      return [];
    }
    if (q.includes('FROM workspace_settings')) {
      return [{
        workspace_id: 1,
        min_repin_count: 5,
        default_serp_top_n: 20,
        default_country: 'US',
        watchlist_sweep_interval_days: 7,
        extraction_targets: { boards: { max_boards_per_keyword: 5, enabled: true } },
        pin_graph_rules: { min_repins: 200, max_pages: 20, auto_trigger_enabled: true },
        has_cookie: false,
        cookie_health: 'missing',
        cookie_checked_at: null,
        cookie_last_error: null,
        pinterest_cookie_enc: null
      }];
    }
    if (q.includes('FROM workspace_watchlist')) {
      return [];
    }
    if (q.includes('COUNT(*)') || q.includes('AS total')) {
      return [{ total: 0, total_domains: 0, cnt: 0, count: 0, tracked_profiles: 0, pins_tracked: 0, combined_reach: 0, total_impressions: 0 }];
    }
    return [];
  });
}

function makePopulatedV5DbSql() {
  return createMockSql((q, vals) => {
    const reqWid = Number(vals.find((v) => v === 1 || v === 2) || 1);
    if (/^\s*SELECT\s+1\b/i.test(q)) return [{ alive: 1 }];
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, folders_count: 1, watchlist_count: 1 },
        { id: 2, name: 'Second Workspace', slug: 'second-ws', icon: 'flame', is_default: false, folders_count: 0, watchlist_count: 0 }
      ];
    }
    if (q.includes('FROM workspaces') && q.includes('WHERE id =')) {
      const wid = Number(vals[0]);
      if (wid === 1) return [{ id: 1, name: 'Default Workspace', slug: 'default', is_default: true }];
      if (wid === 2) return [{ id: 2, name: 'Second Workspace', slug: 'second-ws', is_default: false }];
      return [];
    }
    if (q.includes('FROM workspace_settings')) {
      return [{
        workspace_id: reqWid,
        min_repin_count: 5,
        default_serp_top_n: 20,
        default_country: 'US',
        watchlist_sweep_interval_days: 7,
        extraction_targets: { boards: { max_boards_per_keyword: 5, enabled: true } },
        pin_graph_rules: { min_repins: 200, max_pages: 20, auto_trigger_enabled: true },
        has_cookie: false,
        cookie_health: 'missing',
        cookie_checked_at: null,
        cookie_last_error: null,
        pinterest_cookie_enc: null
      }];
    }
    if (q.includes('AS allowed') && q.includes('universal_master_pins')) {
      return [{ allowed: reqWid === 1 }];
    }
    if (q.includes('FROM visible_links')) {
      return reqWid === 1 && vals.includes('1098245059167667976')
        ? [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }]
        : [{ owned: false, anchor_ts: null }];
    }
    if (q.includes('FROM universal_master_pins') && vals.includes('1098245059167667976')) {
      return [{
        pin_id: '1098245059167667976', title: 'High Protein Dinner Bowl', description: 'Easy dinner bowl',
        domain: 'proteinchef.com', clean_domain: 'proteinchef.com', destination_url: 'https://proteinchef.com/bowl',
        is_linkless: false, is_repin: false, is_hydrated: true, is_deleted: false,
        creator_username: 'chef_monroe', pinner_username: 'chef_monroe',
        save_count: 180, repin_count: 40, daily_save_velocity: 12.5,
        visual_annotations: ['High Protein', 'Dinner Bowl', 'Meal Prep'], metadata: {}
      }];
    }
    if (q.includes('domain_intelligence_rollup') && !q.includes('FROM workspace_watchlist')) {
      if (q.includes('AS checked_domains') || q.includes('AS total_checked')) {
        return reqWid === 1
          ? [{ total_domains: 1, checked_domains: 1, total_checked: 1, resolved_domains: 1, failed_domains: 0, unchecked_domains: 0, percent_complete: 100, has_watchlist_restriction: false }]
          : [{ total_domains: 0, checked_domains: 0, total_checked: 0, resolved_domains: 0, failed_domains: 0, unchecked_domains: 0, percent_complete: 0, has_watchlist_restriction: false }];
      }
      if (reqWid !== 1 || q.includes("AND LOWER(r.domain) = 'uploaded by user'")) return [];
      return [{
        domain: 'proteinchef.com', clean_domain: 'proteinchef.com',
        total_pins: 14, unique_urls: 7, pins_per_url: 2.0, active_serp_pins: 6, top3_pins: 2, top10_pins: 4,
        rank_11_50_pins: 2, displaced_pins: 0, visibility_score: 85, total_saves: 4500, avg_saves: 321, total_repins: 400,
        daily_saves_velocity: 18.4, avg_velocity: 18.4, accounts_count: 1, sample_accounts: ['chef_monroe'],
        age_status: 'resolved', ad_network: 'mediavine', ads_txt_status: 'verified',
        total_filtered_domains: 1, external_ranked_domains: 1, global_top10_slots: 4, top5_global_slots: 4,
        baby_giants_count: 1, multi_account_domains_count: 0, global_avg_multiplier: 2.0
      }];
    }
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      const fid = Number(vals[0]);
      const wid = Number(vals[1] ?? 1);
      if (fid === 7 && wid === 1) {
        return [{ id: 7, workspace_id: 1, name: 'Q4 Protein Meals', metadata: {}, taxonomy_terms_count: 0, domain_count: 1, pinned_domain_count: 1, newborn_inbox_count: 0, pin_graph_seeds_count: 0 }];
      }
      return [];
    }
    if (q.includes('FROM keyword_folders')) {
      return reqWid === 1
        ? [{ id: 7, workspace_id: 1, name: 'Q4 Protein Meals', description: '', color: '#334155', metadata: {}, keyword_count: 2, taxonomy_terms_count: 0, domain_count: 1, pinned_domain_count: 1, newborn_inbox_count: 0, pin_graph_seeds_count: 0 }]
        : [];
    }
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      return reqWid === 1 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
    }
    if (q.includes('WITH paged_keywords AS')) {
      return reqWid === 1 ? [{ id: 23, keyword: 'christmas cookies', category: 'Food', active_pin_count: 42, is_active: true }] : [];
    }
    if (q.includes('FROM tracked_keywords tk') && q.includes('WHERE tk.id =')) {
      return [{ keyword_id: 23, term: 'christmas cookies', canonical_keyword: 'christmas cookies', slug: 'christmas-cookies' }];
    }
    if (q.includes('FROM workspace_newborn_pins')) {
      if (reqWid === 2) return [];
      return [{
        workspace_id: 1, folder_id: 7, pin_id: '1098245059167667976', stage: 'discovered',
        save_count: 180, repin_count: 40, daily_save_velocity: 12.5, title: 'High Protein Dinner Bowl', domain: 'proteinchef.com'
      }];
    }
    if (q.includes('FROM workspace_watchlist')) {
      if (reqWid !== 1) return [];
      if (q.includes('GROUP BY entity_type')) return [{ entity_type: 'creator', cnt: 1 }];
      return [{
        id: 1, workspace_id: 1, entity_type: 'creator', entity_key: 'chef_monroe', sweep_mode: 'full_sweep',
        is_paused: false, notes: '', created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
        competitor_id: 42, creator_display_name: 'Chef Monroe', creator_monthly_reach: 150000, creator_total_pins: 420, creator_total_boards: 8
      }];
    }
    if (q.includes('FROM competitor_profiles')) {
      if (reqWid !== 1) return [];
      if (q.includes('COUNT(') && !q.includes('username')) {
        return [{ total: 1, tracked_profiles: 1, pins_tracked: 420, combined_reach: 150000, total_impressions: 320000 }];
      }
      return [{
        id: 42, username: 'chef_monroe', display_name: 'Chef Monroe', monthly_reach: 150000,
        profile_views: 320000, total_pins: 420, total_boards: 8, follower_count: 14000, is_active: true
      }];
    }
    if (q.includes('COUNT(*)') || q.includes('AS total')) {
      return reqWid === 1 ? [{ total: 1, total_domains: 1, cnt: 1, count: 1 }] : [{ total: 0, total_domains: 0, cnt: 0, count: 0 }];
    }
    return [];
  });
}

export async function runLiveVerifierEmptyAndPopulatedTests() {
  // 1. Pure evaluator empty-DB & fail-closed checks
  assert.equal(evaluateCreatorsPayload({
    success: true,
    overview: { pins_tracked: 0, combined_reach: 0, total_impressions: 0 },
    competitors: []
  }).pass, true, 'Empty fresh V5 DB creators payload must pass');
  assert.equal(evaluateCreatorsPayload({ success: false, overview: {}, competitors: [] }).pass, false);
  assert.equal(evaluateCreatorsPayload({ success: true, overview: {}, competitors: null }).pass, false);
  assert.equal(evaluateCreatorsPayload({ success: true, overview: { pins_tracked: Number.NaN }, competitors: [] }).pass, false);

  assert.equal(evaluateDomainsPayload({ success: true, domains: [] }).pass, true, 'Empty fresh V5 DB domains payload must pass');
  assert.equal(evaluateDomainsPayload({ success: true, domains: [{ domain: 'new.example', avg_velocity: null }] }).pass, true, 'Honest NULL domain velocity must pass');
  assert.equal(evaluateDomainsPayload({ success: false, domains: [] }).pass, false);
  assert.equal(evaluateDomainsPayload({ success: true, domains: null }).pass, false);

  // 2. Live verifier against 100% EMPTY fresh V5 DB via app.inject()
  invalidateWorkspaceCaches();
  await invalidateEdgeCache();
  const emptyApp = await createPooledTestApp({ sql: makeEmptyV5DbSql(), env: { APP_COMMIT_SHA: 'abcdef1234567' } });
  try {
    const emptyReport = await runLiveReadOnlyVerification(
      { APP_PUBLIC_URL: 'http://127.0.0.1:3000', API_SECRET_KEY: TEST_API_KEY },
      { fetchImpl: makeInjectFetch(emptyApp) }
    );
    const failedEmpty = emptyReport.checks.filter((c) => !c.pass);
    assert.equal(emptyReport.allPassed, true, `Empty V5 DB verifier failed checks: ${JSON.stringify(failedEmpty)}`);
    assert.ok(emptyReport.checks.some((c) => c.name.includes('/vendor/*') && c.pass));
    assert.ok(emptyReport.checks.some((c) => c.name.includes('GET /campaigns HTML') && c.pass));
    assert.ok(emptyReport.checks.some((c) => c.name.includes('retired SSR aliases') && c.pass));
    assert.ok(emptyReport.checks.some((c) => c.name.includes('?scope=newborn') && c.pass));
    assert.ok(emptyReport.checks.some((c) => c.name.includes('GET /creators HTML') && c.pass));
    assert.ok(emptyReport.checks.some((c) => c.name.includes('Empty Fresh DB WS1') && c.pass));
  } finally {
    await emptyApp.close();
  }

  // 3. Live verifier against POPULATED multi-workspace V5 DB via app.inject()
  invalidateWorkspaceCaches();
  await invalidateEdgeCache();
  const popApp = await createPooledTestApp({ sql: makePopulatedV5DbSql(), env: { APP_COMMIT_SHA: 'abcdef1234567' } });
  try {
    const popReport = await runLiveReadOnlyVerification(
      { APP_PUBLIC_URL: 'http://127.0.0.1:3000', API_SECRET_KEY: TEST_API_KEY },
      { fetchImpl: makeInjectFetch(popApp) }
    );
    const failedPop = popReport.checks.filter((c) => !c.pass);
    assert.equal(popReport.allPassed, true, `Populated V5 DB verifier failed checks: ${JSON.stringify(failedPop)}`);
    assert.ok(popReport.checks.some((c) => c.name.includes('GET /campaigns/7 HTML') && c.pass));
    assert.ok(popReport.checks.some((c) => c.name.includes('GET /campaigns/7/discover HTML') && c.pass));
    assert.ok(popReport.checks.some((c) => c.name.includes('GET /api/keywords/23/taxonomy') && c.pass));
    assert.ok(popReport.checks.some((c) => c.name.includes('Cross-WS -> 404') && c.pass));
  } finally {
    await popApp.close();
  }

  // 4. Empty fresh V5 DB Stage 0 fleet dispatch exits cleanly with taskCount=0 & matrixTasks=[]
  const emptyDispatchSql = createMockSql((q) => {
    if (q.includes('COUNT(')) return [{ active_tracked_pins: 0, active_watchlist_creators: 0, paused_watchlist_creators: 0, full_sweep_due_creators: 0, cnt: 0, wl_pins: 0, nb_pins: 0 }];
    return [];
  });
  const emptyCreatorDispatch = await runCreatorFleetDispatch({
    sql: emptyDispatchSql,
    env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: 'all' },
    pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
  });
  assert.equal(emptyCreatorDispatch.taskCount, 0);
  assert.deepEqual(emptyCreatorDispatch.matrixTasks, []);

  const emptyKeywordDispatch = await runKeywordFleetDispatch({
    sql: emptyDispatchSql,
    env: { TARGET_KEYWORD: 'all', WORKSPACE_ID: 'all', COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
  });
  assert.equal(emptyKeywordDispatch.taskCount, 0);
  assert.deepEqual(emptyKeywordDispatch.matrixTasks, []);
}

export async function runCreatorTargetRoutingRegressionTests() {
  const creatorRow = {
    id: 42,
    username: 'chef_monroe',
    display_name: 'Chef Monroe',
    monthly_reach: 150000,
    profile_views: 320000,
    total_pins: 420,
    total_boards: 2,
    follower_count: 14000,
    is_active: true,
    website_url: 'https://proteinchef.com',
    website_domain: 'proteinchef.com',
    metadata: {}
  };
  const boardRow = {
    board_id: 'brd_9001',
    competitor_id: 42,
    name: 'Quick Dinners',
    url: '/chef_monroe/quick-dinners/',
    pin_count: 120,
    follower_count: 500,
    metadata: {}
  };

  const sql = createMockSql((q) => {
    if (q.includes('FROM workspaces') && q.includes('WHERE id =')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', is_default: true }];
    }
    if (q.includes('FROM workspace_watchlist')) {
      if (q.includes('GROUP BY entity_type')) {
        return [{ entity_type: 'creator', cnt: 1 }];
      }
      return [{
        id: 1,
        workspace_id: 1,
        entity_type: 'creator',
        entity_key: 'chef_monroe',
        sweep_mode: 'full_sweep',
        is_paused: false,
        notes: '',
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        competitor_id: 42,
        creator_display_name: 'Chef Monroe',
        creator_monthly_reach: 150000,
        creator_total_pins: 420,
        creator_total_boards: 8
      }];
    }
    if (q.includes('FROM competitor_profiles')) {
      return [creatorRow];
    }
    if (q.includes('FROM competitor_boards')) {
      return [boardRow];
    }
    if (q.includes('FROM workspace_creator_tracked_pins')) {
      return [{ pin_id: '1098245059167667976', competitor_id: 42, workspace_id: 1, is_active: true, enrolled_count: 1 }];
    }
    if (q.includes('FROM competitor_board_pins') || q.includes('FROM universal_master_pins')) {
      return [{
        pin_id: '1098245059167667976',
        title: 'Quick Protein Bowl',
        save_count: 420,
        repin_count: 85,
        domain: 'proteinchef.com',
        clean_slug: '/quick-protein-bowl',
        board_name: 'Quick Dinners',
        total_saves: 420,
        pin_count: 3,
        total_count: 1
      }];
    }
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return [{ id: 7, workspace_id: 1, name: 'Q4 Meals', metadata: {} }];
    }
    if (q.includes('COUNT(')) return [{ total: 1, count: 1 }];
    return [];
  });

  const app = await createPooledTestApp({ sql });
  const recorded = [];
  const bridgedFetch = makeInjectFetch(app, { defaultApiKey: TEST_API_KEY, record: recorded });
  const cmdCode = getClientJsAsset('command-palette').code;
  const dashCode = getClientJsAsset('dashboard').code;

  try {
    // 1. Direct /@chef_monroe navigation -> GET /api/creators/detail + tabs with ZERO 400 errors
    const rigDirect = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode,
      studioCode: dashCode,
      factoryExpr: 'dashboardApp()',
      pathname: '/@chef_monroe',
      fetchImpl: bridgedFetch
    });
    rigDirect.win.scrollTo = () => {};
    const d1 = rigDirect.appInstance;
    assert.equal(d1.getNumericCreatorId({ id: 'serp_chef_monroe' }), null);
    assert.equal(d1.getNumericCreatorId({ id: 'chef_monroe' }), null);
    assert.equal(d1.getNumericCreatorId({ id: 0 }), null);
    assert.equal(d1.getNumericCreatorId({ id: '42' }), 42);
    assert.equal(d1.getNumericCreatorId({ competitor_id: 42, id: 'serp_chef_monroe' }), 42);

    await d1.openCreatorByHandle('chef_monroe', 'overview', false);
    await d1.fetchCreatorTopUrls();
    await d1.toggleUrlPinsPreview({ clean_slug: '/quick-protein-bowl', domain: 'proteinchef.com' });
    await d1.fetchCreatorBoards(d1.activeCreator, true);

    // 2. /creators/chef_monroe/boards & /@chef_monroe/quick-dinners board deep-link
    await d1.openCreatorByHandle('chef_monroe', 'boards', false);
    await d1.openBoardPage({ name: 'Quick Dinners' }, { username: 'chef_monroe' }, false);

    // 3. Synthetic SERP creator `{ id: 'serp_chef_monroe', username: 'chef_monroe' }` across all creator endpoints
    const serpCreator = { id: 'serp_chef_monroe', username: 'chef_monroe', display_name: 'Chef Monroe' };
    d1.activeCreator = { ...serpCreator };
    await d1.fetchCreatorTopUrls();
    d1.expandedUrlSlug = '';
    await d1.toggleUrlPinsPreview({ clean_slug: '/quick-protein-bowl', domain: 'proteinchef.com' });
    await d1.fetchCreatorBoards(serpCreator, true);
    await d1.fetchCreatorAllPins();
    await d1.fetchCreatorTrackedPins();
    d1.confirmAction = async () => true;
    await d1.syncCompetitorBoardsAction(serpCreator);
    await d1.dispatchCreatorCrawlScope('metrics_only', { creator: serpCreator });
    d1.selectedCreatorPinIds = ['1098245059167667976'];
    await d1.bulkTrackCreatorPins();
    await d1.toggleSingleTrackedPin({ pin_id: '1098245059167667976', is_tracked: false });
    await d1.removeTrackedPins(['1098245059167667976']);
    await d1.assignCreatorToFolder('serp_chef_monroe', 7);

    const creatorCalls = recorded.filter((r) => r.url.startsWith('/api/creators/'));
    assert.ok(creatorCalls.length >= 10, `Expected >= 10 creator API calls, saw ${creatorCalls.length}`);
    const bad400s = recorded.filter((r) => r.status === 400);
    assert.deepEqual(bad400s, [], `Creator routing must produce ZERO 400 BAD_REQUEST responses, got: ${JSON.stringify(bad400s)}`);
    for (const call of creatorCalls) {
      assert.equal(/[?&](?:id|competitor_id)=(?:serp_|chef_monroe)/i.test(call.url), false, `Non-numeric creator id leaked in URL: ${call.url}`);
      if (call.body) {
        assert.equal(/"(?:id|competitor_id)"\s*:\s*"(?:serp_|chef_monroe)/i.test(call.body), false, `Non-numeric creator id leaked in body: ${call.body}`);
      }
    }
  } finally {
    await app.close();
  }
}
