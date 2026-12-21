/**
 * tests/38-settings-ceilings-1500-and-watchlist-toggles.test.mjs
 *
 * Pure-Behavioral Verification Suite (Zero `node:fs` reads, Zero network, Zero DB):
 * 1. Empirical Pinterest ceiling helper hints, HTML `max` attrs & backend clamps (`EXTRACTION_TARGET_BOUNDS`).
 * 2. Canonical `1500` `min_repin_count` / `pin_graph_rules.min_repins` defaults across store, Newborn, keywords & UI.
 * 3. Dual independent Workspace Watchlist toggles (`watchlist_daily_metrics_enabled`, `watchlist_full_sweep_enabled`)
 *    end-to-end across `/settings` Alpine UI, Fastify `hot-responses.mjs` wire schemas, validation & WS1/WS2 isolation.
 * 4. Fleet & Crawler enforcement across all 4 toggle states (`ON/ON`, `ON/OFF`, `OFF/ON`, `OFF/OFF`),
 *    active Campaign preservation, and strict multi-workspace isolation.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_WORKSPACE_SETTINGS, EXTRACTION_TARGET_BOUNDS, normalizePinGraphRules, getWorkspaceSettings } from '../src/modules/workspaces/context.mjs';
import { normalizeExtractionTargets } from '../src/modules/workspaces/settings-helpers.mjs';
import { getAppSettings } from '../src/modules/keywords/settings.mjs';
import { DEFAULT_NEWBORN_SETTINGS, normalizeNewbornSettings } from '../src/modules/newborn/settings-defaults.mjs';
import { applyWorkspaceExtractionTargetsToSettings } from '../src/modules/newborn/harvester-db.mjs';
import { buildHuntOverridesFromBody } from '../src/routes/newborn-helpers.mjs';
import { buildWorkspaceExternalDomainsCteSql } from '../src/modules/domains/enrichment-scope-sql.mjs';
import { getDatabaseEnrichmentStats } from '../src/modules/domains/whois-age-service.mjs';
import { getDatabaseMonetizationStats } from '../src/modules/domains/ad-network-service.mjs';
import { isWatchlistFullSweepDue, loadWatchlistCreatorContext, stampWatchlistCreatorSweep, runPhase1BWatchlistFullSweep, fetchTrackedCreatorPinsForWorker } from '../scripts/creator-velocity-crawler.mjs';
import { runModeACreatorSweep } from '../scripts/lib/creator-velocity-phase1b.mjs';
import { queryActiveCreatorsForDispatch, queryDispatchTelemetryCounts } from '../scripts/lib/creator-fleet-helpers.mjs';
import { fetchWatchlistPinsForWorker } from '../scripts/lib/keyword-velocity-pools.mjs';
import { fetchStandaloneVelocityCounts } from '../scripts/lib/keyword-fleet-dispatch-folder-queries.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('38. Empirical Ceilings, 1500 Defaults & Dual Independent Watchlist Toggles', () => {
  it('renders 6 empirical ceiling hints & aligned max caps on /settings and clamps fantasy backend targets', () => {
    const html = getSettingsPageHtml();
    assert.ok(Buffer.byteLength(html, 'utf8') < 120 * 1024, '/settings HTML must stay < 120 KiB');
    assert.ok(html.includes('Default SERP Top N (5–50)') && html.includes('min="5" max="50"') && !/\smax="100"/.test(html));

    // Verify all 5 empirical ceiling helper sub-labels & aligned HTML max attributes (ext-related retired per Option A)
    for (const [id, expectedMax, snippet] of [
      ['ext-search-hint', 'max="1000"', 'Auth ~820/query'],
      ['ext-boards-hint', 'max="50"', 'Zero-cookie (cap 50)'],
      ['ext-board-pins-hint', 'max="400"', 'Auth ~360'],
      ['ext-ideas-hint', 'max="1000"', 'Auth ~560/topic'],
      ['ext-home-hint', 'max="2000"', 'Auth 1,900+ scroll']
    ]) {
      assert.ok(html.includes(`id="${id}"`), `Missing empirical hint element #${id}`);
      assert.ok(html.includes(`aria-describedby="${id}"`), `Missing aria-describedby="${id}"`);
      assert.ok(html.includes(expectedMax), `Missing aligned ${expectedMax} cap in /settings`);
      assert.ok(html.includes(snippet), `Missing empirical ceiling copy "${snippet}"`);
    }
    assert.equal(html.includes('id="ext-related-hint"'), false, 'Retired Card 1 ext-related-hint must be absent');
    assert.equal(html.includes('Enable Related Pins extraction'), false, 'Retired extraction_targets.related_pins.enabled checkbox must be absent');

    assert.deepEqual(EXTRACTION_TARGET_BOUNDS, {
      search: { min: 10, max: 1000 },
      boards_max_boards_per_keyword: { min: 1, max: 50 },
      boards_pins_per_board: { min: 10, max: 400 },
      idea_page: { min: 10, max: 1000 },
      home_feed: { min: 10, max: 2000 }
    });

    // Fantasy values clamp strictly to empirical bounds; legacy related_pins is silently stripped
    const clamped = normalizeExtractionTargets({
      search: { target_pins: 99999 },
      boards: { max_boards_per_keyword: 5000, target_pins_per_board: 9000 },
      idea_page: { target_pins: 12000 },
      related_pins: { target_pins: 50000 },
      home_feed: { enabled: true, target_pins: 50000 }
    });
    assert.equal(clamped.search.target_pins, 1000);
    assert.equal(clamped.boards.max_boards_per_keyword, 50);
    assert.equal(clamped.boards.target_pins_per_board, 400);
    assert.equal(clamped.idea_page.target_pins, 1000);
    assert.equal('related_pins' in clamped, false);
    assert.equal(clamped.home_feed.target_pins, 2000);

    const defaults = normalizeExtractionTargets({});
    assert.equal(defaults.search.target_pins, 500);
    assert.equal(defaults.boards.max_boards_per_keyword, 5);
    assert.equal(defaults.boards.target_pins_per_board, 100);
    assert.equal(defaults.idea_page.target_pins, 250);
    assert.equal('related_pins' in defaults, false);
    assert.equal(defaults.home_feed.target_pins, 250);

    // Newborn normalizer + workspace extraction projection + direct hunt overrides respect identical caps
    const nbNorm = normalizeNewbornSettings({
      discovery: {
        surfaces: {
          pin_serp_capsules: { target_pins: 9999 },
          fresh_boards: { max_boards_per_keyword: 999, target_pins_per_board: 9999 },
          board_feed: { target_pins_per_board: 9999 },
          board_more_ideas: { target_pins_per_board: 9999 },
          ideas_feeds: { target_pins: 9999 },
          related_pin_snowball: { target_pins: 9999 },
          home_feed: { target_pins: 9999 }
        }
      }
    });
    assert.equal(nbNorm.discovery.surfaces.pin_serp_capsules.target_pins, 1000);
    assert.equal(nbNorm.discovery.surfaces.fresh_boards.max_boards_per_keyword, 50);
    assert.equal(nbNorm.discovery.surfaces.fresh_boards.target_pins_per_board, 400);
    assert.equal(nbNorm.discovery.surfaces.board_feed.target_pins_per_board, 400);
    assert.equal(nbNorm.discovery.surfaces.board_more_ideas.target_pins_per_board, 400);
    assert.equal(nbNorm.discovery.surfaces.ideas_feeds.target_pins, 1000);
    assert.equal('related_pin_snowball' in nbNorm.discovery.surfaces, false);
    assert.equal(nbNorm.discovery.surfaces.home_feed.target_pins, 2000);

    const projected = applyWorkspaceExtractionTargetsToSettings(
      structuredClone(DEFAULT_NEWBORN_SETTINGS),
      { extraction_targets: clamped }
    );
    assert.equal(projected.discovery.surfaces.pin_serp_capsules.target_pins, 1000);
    assert.equal(projected.discovery.surfaces.fresh_boards.max_boards_per_keyword, 50);
    assert.equal(projected.discovery.surfaces.board_more_ideas.target_pins_per_board, 400);
    assert.equal(projected.discovery.surfaces.ideas_feeds.target_pins, 1000);

    const huntOv = buildHuntOverridesFromBody({
      paths: {
        search: { enabled: true, target_pins: 99999 },
        boards: { enabled: true, max_boards_per_keyword: 999, target_pins_per_board: 99999 },
        idea_page: { enabled: true, target_pins: 99999 },
        home_feed: { enabled: true, target_pins: 99999 },
        related_pins: { enabled: true, target_pins: 99999 }
      }
    });
    assert.equal(huntOv.discovery.surfaces.pin_serp_capsules.target_pins, 1000);
    assert.equal(huntOv.discovery.surfaces.fresh_boards.max_boards_per_keyword, 50);
    assert.equal(huntOv.discovery.surfaces.fresh_boards.target_pins_per_board, 400);
    assert.equal(huntOv.discovery.surfaces.ideas_feeds.target_pins, 1000);
    assert.equal(huntOv.discovery.surfaces.home_feed.target_pins, 2000);
    assert.equal('related_pin_snowball' in huntOv.discovery.surfaces, false);
  });

  it('enforces canonical 1500 min_repin defaults across workspace, Newborn, keywords & /settings UI', async () => {
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.min_repin_count, 1500);
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules.min_repins, 1500);
    assert.equal(DEFAULT_NEWBORN_SETTINGS.qualification.min_repin_count, 1500);
    assert.equal(normalizePinGraphRules({}).min_repins, 1500);
    assert.equal(normalizeNewbornSettings({}).qualification.min_repin_count, 1500);

    const emptySql = createMockSql(() => []);
    const wsFallback = await getWorkspaceSettings(emptySql, 1);
    assert.equal(wsFallback.min_repin_count, 1500);
    assert.equal(wsFallback.pin_graph_rules.min_repins, 1500);
    assert.equal(wsFallback.watchlist_daily_metrics_enabled, true);
    assert.equal(wsFallback.watchlist_full_sweep_enabled, true);

    const kwFallback = await getAppSettings(emptySql, { workspaceId: 1 });
    assert.equal(kwFallback.min_repin_count, 1500);
    assert.equal(kwFallback.pin_graph_rules.min_repins, 1500);
  });

  it('wires both independent Watchlist toggles through /settings UI, Alpine VM & Fastify hot-responses (4 states + WS1/WS2 isolation)', async () => {
    const html = getSettingsPageHtml();
    assert.ok(html.includes('Workspace Watchlist Automation'));
    assert.ok(html.includes('Daily Metrics Polling'));
    assert.ok(html.includes('Periodic Full-Sweep'));
    assert.ok(html.includes('form.watchlist_daily_metrics_enabled'));
    assert.ok(html.includes('form.watchlist_full_sweep_enabled'));
    assert.ok(html.includes(':disabled="!form.watchlist_full_sweep_enabled"'));

    // Alpine VM: defaults to 1500/1500 & ON/ON, preserves saved interval while Periodic Full-Sweep is OFF
    const cmdCode = getClientJsAsset('command-palette').code;
    const settingsCode = getClientJsAsset('settings').code;
    const patchLog = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode,
      studioCode: settingsCode,
      factoryExpr: 'window.settingsApp()',
      pathname: '/settings',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const m = String(opts.method || 'GET').toUpperCase();
        if (u === '/api/workspaces/settings' && m === 'GET') {
          return okJson({
            success: true,
            workspace_id: 1,
            settings: {
              min_repin_count: 1500,
              watchlist_daily_metrics_enabled: true,
              watchlist_full_sweep_enabled: false,
              watchlist_sweep_interval_days: 21,
              pin_graph_rules: { min_repins: 1500 }
            }
          });
        }
        if (u === '/api/workspaces/settings' && m === 'PATCH') {
          const body = JSON.parse(opts.body);
          patchLog.push(body);
          return okJson({ success: true, workspace_id: 1, settings: body });
        }
        return okJson({ success: true, workspaces: [{ id: 1, name: 'Default', is_default: true }] });
      }
    });

    const vm = rig.appInstance;
    assert.equal(vm.deleteWorkspace, undefined, 'Dead deleteWorkspace alias must stay purged');
    assert.equal(vm.form.min_repin_count, 1500);
    assert.equal(vm.form.pin_graph_rules.min_repins, 1500);
    assert.equal(vm.form.watchlist_daily_metrics_enabled, true);
    assert.equal(vm.form.watchlist_full_sweep_enabled, true);
    assertAlpineTemplateBindings({
      html,
      appInstance: instantiateStudioWithShell({
        shellCode: PAE_SHELL_TEXT,
        cmdCode,
        studioCode: settingsCode,
        factoryExpr: 'window.settingsApp()',
        pathname: '/settings'
      }).appInstance,
      win: rig.win,
      doc: rig.doc,
      storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
      label: 'settings-ui (dual-watchlist)'
    });

    await vm.loadAll();
    assert.equal(vm.form.watchlist_daily_metrics_enabled, true);
    assert.equal(vm.form.watchlist_full_sweep_enabled, false);
    assert.equal(vm.form.watchlist_sweep_interval_days, 21, 'Saved interval must be preserved when Full-Sweep is OFF');

    vm.form.watchlist_daily_metrics_enabled = false;
    vm.form.watchlist_full_sweep_enabled = true;
    vm.form.default_serp_top_n = 50;
    await vm.saveSettings();
    assert.equal(patchLog.length, 1);
    assert.equal(patchLog[0].default_serp_top_n, 50);
    assert.equal(patchLog[0].watchlist_daily_metrics_enabled, false);
    assert.equal(patchLog[0].watchlist_full_sweep_enabled, true);
    assert.equal(patchLog[0].watchlist_sweep_interval_days, 21);

    // Out-of-bounds value is blocked client-side (0 PATCHes, no silent clamp mutation)
    vm.form.default_serp_top_n = 100;
    await vm.saveSettings();
    assert.equal(patchLog.length, 1);
    assert.match(vm.errorMessage, /Default SERP Top N/i);
    assert.equal(vm.form.default_serp_top_n, 100);

    // cookieRes.ok === false must set cookieError and preserve prior cookieHealth (no silent reset to missing)
    const errRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode, studioCode: settingsCode, factoryExpr: 'window.settingsApp()', pathname: '/settings',
      fetchImpl: async (url) => (String(url) === '/api/workspaces/cookies'
        ? okJson({ success: false, error: 'COOKIE_VAULT_UNAVAILABLE' }, 500)
        : okJson({ success: true, workspace_id: 1, settings: { default_serp_top_n: 25 }, workspaces: [{ id: 1, name: 'Default', is_default: true }] }))
    });
    assert.equal(errRig.appInstance.hasCookie, undefined, 'Dead hasCookie state must be removed');
    errRig.appInstance.cookieHealth = 'valid';
    await errRig.appInstance.loadAll(true);
    assert.equal(errRig.appInstance.cookieHealth, 'valid');
    assert.ok(errRig.appInstance.cookieError.includes('COOKIE_VAULT_UNAVAILABLE'));

    // Fastify API + hot-responses wire schema across all 4 states + WS1/WS2 isolation + 400 validation
    const wsState = { 1: { daily: true, full: true, interval: 7 }, 2: { daily: true, full: true, interval: 14 } };
    const makeRow = (wid, st, extra = {}) => ({
      ...DEFAULT_WORKSPACE_SETTINGS,
      workspace_id: wid,
      watchlist_daily_metrics_enabled: st.daily,
      watchlist_full_sweep_enabled: st.full,
      watchlist_sweep_interval_days: st.interval,
      has_cookie: false,
      cookie_health: 'missing',
      cookie_checked_at: null,
      cookie_last_error: null,
      updated_at: '2026-12-08T00:00:00.000Z',
      ...extra
    });
    const apiSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'WS1', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
          { id: 2, name: 'WS2', slug: 'ws2', icon: 'flame', is_default: false, campaign_count: 1 }
        ];
      }
      if (q.includes('INSERT INTO workspace_settings')) {
        const wid = Number(vals[0]);
        wsState[wid] = { daily: Boolean(vals[7]), full: Boolean(vals[8]), interval: Number(vals[9]) };
        return [makeRow(wid, wsState[wid], { max_pin_age_days: vals[1], min_repin_count: vals[2], min_save_count: vals[3], default_serp_top_n: vals[4], auto_track_serp_creators: vals[5], default_newborn_cadence_days: vals[6] })];
      }
      if (q.includes('FROM workspace_settings')) {
        const wid = Number(vals[0] || 1);
        return [makeRow(wid, wsState[wid] || wsState[1])];
      }
      return [];
    });

    const app = makeTestApp({ sql: apiSql });
    try {
      for (const [daily, full] of [[true, true], [true, false], [false, true], [false, false]]) {
        const pRes = await app.inject({
          method: 'PATCH',
          url: '/api/workspaces/settings',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
          payload: { watchlist_daily_metrics_enabled: daily, watchlist_full_sweep_enabled: full }
        });
        assert.equal(pRes.statusCode, 200);
        const pb = pRes.json();
        assert.equal('watchlist_daily_metrics_enabled' in pb, false, 'Option A1 lean payload omits duplicated top-level keys');
        assert.equal('watchlist_full_sweep_enabled' in pb, false, 'Option A1 lean payload omits duplicated top-level keys');
        assert.equal(pb.settings.watchlist_daily_metrics_enabled, daily);
        assert.equal(pb.settings.watchlist_full_sweep_enabled, full);

        const gRes = await app.inject({
          method: 'GET',
          url: '/api/workspaces/settings',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
        });
        assert.equal(gRes.statusCode, 200);
        assert.equal(gRes.json().settings.watchlist_daily_metrics_enabled, daily);
        assert.equal(gRes.json().settings.watchlist_full_sweep_enabled, full);
      }

      // WS1=OFF/OFF must NEVER mutate WS2 (still ON/ON with 14d interval)
      const ws2Get = await app.inject({
        method: 'GET',
        url: '/api/workspaces/settings',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
      });
      assert.equal(ws2Get.statusCode, 200);
      assert.equal(ws2Get.json().settings.watchlist_daily_metrics_enabled, true);
      assert.equal(ws2Get.json().settings.watchlist_full_sweep_enabled, true);
      assert.equal(ws2Get.json().settings.watchlist_sweep_interval_days, 14);

      // Non-boolean values rejected with HTTP 400
      const badDaily = await app.inject({
        method: 'PATCH',
        url: '/api/workspaces/settings',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { watchlist_daily_metrics_enabled: 'yes' }
      });
      assert.equal(badDaily.statusCode, 400);
      const badFull = await app.inject({
        method: 'PATCH',
        url: '/api/workspaces/settings',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { watchlist_full_sweep_enabled: 1 }
      });
      assert.equal(badFull.statusCode, 400);
    } finally {
      await app.close();
    }
  });

  it('enforces all 4 Watchlist toggle states in Fleet/Crawlers, preserves active Campaigns & isolates WS1 vs WS2', async () => {
    const nowMs = Date.parse('2026-12-08T12:00:00Z');
    assert.equal(
      isWatchlistFullSweepDue({ sweep_mode: 'full_sweep', is_paused: false, watchlist_full_sweep_enabled: false, last_swept_at: null }, nowMs),
      false,
      'isWatchlistFullSweepDue must return false when watchlist_full_sweep_enabled is false'
    );
    assert.equal(
      isWatchlistFullSweepDue({ sweep_mode: 'full_sweep', is_paused: false, watchlist_daily_metrics_enabled: false, watchlist_full_sweep_enabled: true, last_swept_at: null }, nowMs),
      true,
      'OFF/ON must still allow due Phase 1B full sweep independently of daily metrics toggle'
    );

    // 6 creators proving all 4 toggle states + Campaign preservation + WS1 vs WS2 multi-workspace isolation
    const mockFleetSql = createMockSql((q) => {
      if (q.includes('FROM public.workspace_watchlist ww') && q.includes('SELECT')) {
        return [
          { username: 'creator_on_on', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: false, watchlist_daily_metrics_enabled: true, watchlist_full_sweep_enabled: true, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 7 },
          { username: 'creator_on_off', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: false, watchlist_daily_metrics_enabled: true, watchlist_full_sweep_enabled: false, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 7 },
          { username: 'creator_off_on', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: false, watchlist_daily_metrics_enabled: false, watchlist_full_sweep_enabled: true, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 7 },
          { username: 'creator_off_off', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: false, watchlist_daily_metrics_enabled: false, watchlist_full_sweep_enabled: false, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 7 },
          { username: 'creator_in_campaign', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: false, watchlist_daily_metrics_enabled: false, watchlist_full_sweep_enabled: false, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 7 },
          { username: 'creator_paused_campaign', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: false, watchlist_daily_metrics_enabled: false, watchlist_full_sweep_enabled: false, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 7 },
          { username: 'creator_shared_ws', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: false, watchlist_daily_metrics_enabled: false, watchlist_full_sweep_enabled: false, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 7 },
          { username: 'creator_shared_ws', workspace_id: 2, sweep_mode: 'full_sweep', is_paused: false, watchlist_daily_metrics_enabled: true, watchlist_full_sweep_enabled: true, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 14 }
        ];
      }
      if (q.includes('FROM folder_competitor_items fci')) {
        return [
          { username: 'creator_in_campaign', folder_workspace_id: 1, has_active_campaign: true },
          { username: 'creator_paused_campaign', folder_workspace_id: 1, has_active_campaign: false }
        ];
      }
      return [];
    });

    const accounts = [
      { id: 1, username: 'creator_on_on' },
      { id: 2, username: 'creator_on_off' },
      { id: 3, username: 'creator_off_on' },
      { id: 4, username: 'creator_off_off' },
      { id: 5, username: 'creator_in_campaign' },
      { id: 6, username: 'creator_shared_ws' },
      { id: 7, username: 'creator_paused_campaign' }
    ];

    const phase1aRan = [];
    const phase1bRan = [];
    await runModeACreatorSweep(mockFleetSql, accounts, { crawlMode: 'creator_sweep' }, {
      loadWatchlistCreatorContextFn: (s, opts) => loadWatchlistCreatorContext(s, { ...opts, nowMs }),
      runPhase1ABatchPulseFn: async (_s, accs) => {
        phase1aRan.push(...accs.map((a) => a.username));
        return { deadIds: new Set(), syncedCount: accs.length };
      },
      runPhase1BWatchlistFullSweepFn: (s, accs, ctx, opts) => runPhase1BWatchlistFullSweep(s, accs, ctx, {
        ...opts,
        nowMs,
        syncFullCreatorCatalogFn: async (_sql, _id, username) => {
          phase1bRan.push(username);
          return { ok: true, boards_crawled: 1, boards_found: 1, board_pins_ingested: 10, created_pins_ingested: 5, errors: [] };
        },
        stampWatchlistCreatorSweepFn: async (sqlArg, st) => stampWatchlistCreatorSweep(sqlArg, st)
      }),
      runPhase2TrackedPinsHydrationFn: async () => ({ sliceCount: 0, refreshedCount: 0, pidgetsHitCount: 0, syncedCount: 0 })
    });

    // Phase 1A Daily Metrics: ON/ON, ON/OFF, Campaign-preserved, and WS2-enabled shared creator run; OFF/ON & OFF/OFF skip!
    assert.deepEqual(
      phase1aRan.sort(),
      ['creator_in_campaign', 'creator_on_off', 'creator_on_on', 'creator_shared_ws'],
      'Phase 1A must skip OFF/ON and OFF/OFF watchlist-only creators while preserving Campaigns and WS2-enabled creators'
    );
    // Phase 1B Periodic Full-Sweep: ON/ON, OFF/ON (independent!), and WS2-enabled shared creator run; ON/OFF & OFF/OFF skip!
    assert.deepEqual(
      phase1bRan.sort(),
      ['creator_off_on', 'creator_on_on', 'creator_shared_ws'],
      'Phase 1B must run for ON/ON, OFF/ON, and WS2-enabled shared creator, skipping ON/OFF and OFF/OFF'
    );

    // Verify all fleet/crawler/enrichment SQL queries embed the exact toggle guards & preserve bare ww.is_paused = FALSE
    const sqlSpy = createMockSql(() => []);
    await stampWatchlistCreatorSweep(sqlSpy, { username: 'creator_on_on', workspaceId: 1 });
    await queryActiveCreatorsForDispatch(sqlSpy, { workspaceId: 1 });
    await queryDispatchTelemetryCounts(sqlSpy, { workspaceId: 1 });
    await fetchTrackedCreatorPinsForWorker(sqlSpy, { workerIndex: 0, workerTotal: 20, workspaceId: 1 });
    await fetchWatchlistPinsForWorker(sqlSpy, { workerIndex: 0, workerTotal: 20, workspaceId: 1 });
    await fetchStandaloneVelocityCounts(sqlSpy, 1);

    const allSql = sqlSpy.calls.map((c) => c.sql).join('\n---\n');
    assert.ok(allSql.includes('watchlist_daily_metrics_enabled'), 'Fleet SQL must gate on watchlist_daily_metrics_enabled');
    assert.ok(allSql.includes('watchlist_full_sweep_enabled'), 'Fleet SQL must gate on watchlist_full_sweep_enabled');

    // Every single due full-sweep SQL query must preserve bare ww.is_paused = FALSE for idx_ww_creator_sweep_due
    const sweepSqlCalls = sqlSpy.calls.filter((c) => c.sql.includes("ww.sweep_mode = 'full_sweep'"));
    assert.ok(sweepSqlCalls.length >= 2);
    for (const c of sweepSqlCalls) {
      assert.ok(c.sql.includes('ww.is_paused = FALSE'), 'Due full-sweep query must preserve bare ww.is_paused = FALSE');
    }

    // Domain enrichment CTE & stats bypass rollup when Watchlist polling is restricted (P1 & P2)
    const restrictedWhoisSql = createMockSql((q) => (
      q.includes('FROM domain_intelligence_rollup')
        ? [{ total_domains: 9, unchecked_domains: 4, has_watchlist_restriction: true }]
        : [{ total_domains: 2, checked_domains: 1, resolved_domains: 1, failed_domains: 0, unchecked_domains: 1, percent_complete: 50 }]
    ));
    const wsStats = await getDatabaseEnrichmentStats(restrictedWhoisSql, { workspaceId: 1 });
    assert.equal(wsStats.total_domains, 2, 'Workspace enrichment stats must bypass rollup when Watchlist restricted');
    const wsEnrichSql = restrictedWhoisSql.calls[1].sql;
    assert.equal(wsEnrichSql.includes('FROM domain_intelligence_rollup'), false, 'Workspace enrichment CTE must not union unguarded rollup');
    assert.ok(wsEnrichSql.includes('COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE'));
    assert.ok(wsEnrichSql.includes('COALESCE(ws_dm.watchlist_daily_metrics_enabled, TRUE) = FALSE'));
    assert.ok(wsEnrichSql.includes('FROM campaign_tracked_pins ctp'));

    const restrictedAdsSql = createMockSql((q) => (
      q.includes('FROM distinct_rollup')
        ? [{ total_domains: 9, total_checked: 3, has_watchlist_restriction: true }]
        : [{ total_domains: 3, total_checked: 2 }]
    ));
    const globalAds = await getDatabaseMonetizationStats(restrictedAdsSql, { workspaceId: null });
    assert.equal(globalAds.total_domains, 3, 'Global monetization stats must bypass rollup when any workspace restricts Watchlist');
    const globalEnrichSql = restrictedAdsSql.calls[1].sql;
    assert.ok(globalEnrichSql.includes('COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE'));
    assert.ok(globalEnrichSql.includes('COALESCE(ws_dm.watchlist_daily_metrics_enabled, TRUE) = FALSE'));
    assert.ok(buildWorkspaceExternalDomainsCteSql(1).strings.join('').includes('ws_pin_universe'));
  });
});
