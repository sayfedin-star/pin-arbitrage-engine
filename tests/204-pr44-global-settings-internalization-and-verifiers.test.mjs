/**
 * tests/204-pr44-global-settings-internalization-and-verifiers.test.mjs
 *
 * PR #44 Pillar 3 Behavioral Verification Suite (Zero `node:fs`, LF-only, `<= 490 NL`):
 * 1. Canonical `WORKSPACE_OPERATIONAL_DEFAULTS` SSOT values & deep freeze + W3<->W4 export contract
 * 2. Strict `GET` / `PATCH /api/workspaces/settings` wire surface (10 retired top-level + 3 retired
 *    `pin_graph_rules` keys absent on GET, rejected with HTTP 400 on PATCH) + DB JSONB preservation
 *    for `dismissed_creator_handles`, `taxonomy_refresh_days`, `taxonomy_scope_include_related`
 * 3. Card 8 (`Overnight Pipeline Stages` / `/api/system/settings`) 100% preserved untouched
 * 4. SSR bootstrap (`projectSettingsSlice`) + `/settings`, Discovery Studio & Keywords Studio VMs
 * 5. Backend & script consumers reading internalized operational constants cleanly (0 SQL wasted)
 * 6. Lockstep live verifier (`evaluateWorkspaceSettingsPayload`) rejecting EVERY retired micro-knob
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_WORKSPACE_SETTINGS,
  WORKSPACE_OPERATIONAL_DEFAULTS,
  VALID_TAXONOMY_REFRESH_DAYS,
  normalizeTaxonomyRefreshDays,
  normalizeWorkspacePinGraphRules
} from '../src/modules/workspaces/context.mjs';
import { projectSettingsSlice } from '../src/routes/ssr-bootstrap-slices.mjs';
import { resolveTaxonomyScopePolicy } from '../src/modules/fanout/taxonomy-due-policy.mjs';
import { resolveEffectiveCapsuleMode } from '../src/modules/keywords/serp-crawler-shard-ctx.mjs';
import { stageSerpNewbornDualCapture } from '../src/modules/keywords/serp-newborn-capture.mjs';
import { getAppSettings } from '../src/modules/keywords/settings.mjs';
import { triggerDueNewbornRehunts } from '../src/modules/newborn/rehunt-scheduler.mjs';
import { getNewbornSettings } from '../src/modules/newborn/settings.mjs';
import { mergeCampaignPinGraphRules } from '../src/modules/related-pins/rule-evaluator.mjs';
import { resolvePhase1BEmptyAnnotationRetryConfig } from '../scripts/lib/keyword-velocity-hydrate.mjs';
import { resolveSeedCrawlMaxPages } from '../scripts/lib/cluster-intel-campaign.mjs';
import { fetchDueWatchlistPinSeeds } from '../scripts/lib/cluster-intel-staging.mjs';
import { evaluateWorkspaceSettingsPayload } from '../scripts/lib/verify-live-evaluators.mjs';
import { evaluateBannedLegacyDomTokens } from '../scripts/lib/verify-live-v6-parity.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { getNewbornPageHtml } from '../src/ui/newborn/index.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const RETIRED_TOP_KEYS = [
  'min_save_count',
  'default_capsule_mode',
  'newborn_max_daily_campaigns',
  'extraction_targets',
  'watchlist_pins_related_limit',
  'taxonomy_annotation_cooldown_days',
  'taxonomy_unmapped_retry_days',
  'taxonomy_min_annotation_pins',
  'empty_annotation_retry_enabled',
  'empty_annotation_retry_days'
];
const RETIRED_PG_KEYS = ['match_mode', 'max_pages', 'seed_dedup_days'];
const KEPT_PG_KEYS = ['engine_mode', 'linkless_only', 'max_pin_age_days', 'min_repins', 'min_saves'];
const AUTH_HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('204. PR #44 — Global Settings Internalization, Wire Pruning & Lockstep Verifiers', () => {
  it('1. locks deeply frozen WORKSPACE_OPERATIONAL_DEFAULTS, 5-key wire pin_graph_rules & W3<->W4 taxonomy exports', () => {
    assert.deepEqual([...VALID_TAXONOMY_REFRESH_DAYS], [0, 7, 14, 30]);
    assert.equal(normalizeTaxonomyRefreshDays(14), 14);
    assert.equal(Object.isFrozen(WORKSPACE_OPERATIONAL_DEFAULTS), true);
    assert.equal(Object.isFrozen(WORKSPACE_OPERATIONAL_DEFAULTS.extraction_targets), true);
    assert.equal(Object.isFrozen(WORKSPACE_OPERATIONAL_DEFAULTS.extraction_targets.boards), true);
    assert.equal(Object.isFrozen(WORKSPACE_OPERATIONAL_DEFAULTS.pin_graph_rules), true);

    assert.deepEqual(WORKSPACE_OPERATIONAL_DEFAULTS, {
      min_save_count: 0,
      default_capsule_mode: 'smart_compound',
      newborn_max_daily_campaigns: 5,
      extraction_targets: {
        search: { enabled: true, target_pins: 800 },
        boards: { enabled: true, max_boards_per_keyword: 5, target_pins_per_board: 100 },
        idea_page: { enabled: true, target_pins: 250 },
        home_feed: { enabled: false, target_pins: 250 }
      },
      watchlist_pins_related_limit: 30,
      pin_graph_rules: { match_mode: 'all', max_pages: 20, seed_dedup_days: 14 },
      taxonomy_annotation_cooldown_days: 60,
      taxonomy_unmapped_retry_days: 30,
      taxonomy_min_annotation_pins: 1,
      empty_annotation_retry_enabled: true,
      empty_annotation_retry_days: 7
    });

    for (const k of RETIRED_TOP_KEYS) {
      assert.equal(k in DEFAULT_WORKSPACE_SETTINGS, false, `Retired top-level key '${k}' must not exist on DEFAULT_WORKSPACE_SETTINGS`);
    }
    assert.deepEqual(Object.keys(DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules).sort(), KEPT_PG_KEYS);
    assert.deepEqual(Object.keys(normalizeWorkspacePinGraphRules({ match_mode: 'any', max_pages: 99, seed_dedup_days: 7, min_saves: 250 })).sort(), KEPT_PG_KEYS);
  });

  it('2. strips retired keys on GET, rejects every retired key with HTTP 400 on PATCH, preserves DB JSONB handles & keeps Card 8 intact', async () => {
    const dbRow = {
      workspace_id: 1,
      max_pin_age_days: 30,
      min_repin_count: 1500,
      min_save_count: 250,
      default_serp_top_n: 25,
      auto_track_serp_creators: true,
      guest_only_discovery: false,
      default_newborn_cadence_days: 10,
      watchlist_daily_metrics_enabled: true,
      watchlist_full_sweep_enabled: true,
      watchlist_sweep_interval_days: 7,
      watchlist_pins_auto_related_enabled: false,
      watchlist_pins_related_limit: 45,
      auth_max_concurrent_shards_per_cookie: 4,
      newborn_max_daily_campaigns: 12,
      retention_enabled: false,
      retention_days: 95,
      extraction_targets: {
        search: { enabled: false, target_pins: 100 },
        boards: { enabled: true, max_boards_per_keyword: 9, target_pins_per_board: 80 },
        default_capsule_mode: 'raw_capsule',
        taxonomy_refresh_days: 14,
        taxonomy_scope_include_related: false,
        taxonomy_annotation_cooldown_days: 90,
        taxonomy_unmapped_retry_days: 60,
        taxonomy_min_annotation_pins: 3,
        empty_annotation_retry_enabled: false,
        empty_annotation_retry_days: 14,
        dismissed_creator_handles: ['spam_account_1', 'spam_account_2']
      },
      pin_graph_rules: {
        linkless_only: true,
        engine_mode: 'both',
        min_saves: 200,
        min_repins: 1800,
        max_pin_age_days: 45,
        match_mode: 'any',
        max_pages: 60,
        seed_dedup_days: 30
      },
      updated_at: '2026-12-20T00:00:00.000Z'
    };

    let lastInsertVals = null;
    const unwrapJson = (v) => {
      const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    };
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
      if (/FROM system_settings/i.test(q)) {
        return [{
          id: 1,
          overnight_stages: { stage2_creator_sync: true, stage3_taxonomy: true, stage4_creator_metrics: true, stage5_domain_intel: true },
          updated_at: '2026-12-20T00:00:00.000Z'
        }];
      }
      if (/INSERT INTO workspace_settings/i.test(q)) {
        lastInsertVals = vals;
        dbRow.max_pin_age_days = Number(vals[1]);
        dbRow.min_repin_count = Number(vals[2]);
        dbRow.min_save_count = Number(vals[3]);
        dbRow.default_serp_top_n = Number(vals[4]);
        dbRow.auto_track_serp_creators = Boolean(vals[5]);
        dbRow.default_newborn_cadence_days = Number(vals[6]);
        dbRow.watchlist_daily_metrics_enabled = Boolean(vals[7]);
        dbRow.watchlist_full_sweep_enabled = Boolean(vals[8]);
        dbRow.watchlist_sweep_interval_days = Number(vals[9]);
        dbRow.extraction_targets = unwrapJson(vals[10]);
        dbRow.pin_graph_rules = unwrapJson(vals[11]);
        dbRow.guest_only_discovery = Boolean(vals[12]);
        dbRow.watchlist_pins_auto_related_enabled = Boolean(vals[13]);
        dbRow.watchlist_pins_related_limit = Number(vals[14]);
        dbRow.auth_max_concurrent_shards_per_cookie = Number(vals[15]);
        dbRow.newborn_max_daily_campaigns = Number(vals[16]);
        dbRow.retention_enabled = Boolean(vals[17]);
        dbRow.retention_days = Number(vals[18]);
        return [{ ...dbRow }];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ ...dbRow }];
      return [];
    });

    const app = await createPooledTestApp({ sql });
    try {
      // GET strips EVERY retired key even from legacy pre-PR44 DB rows
      const gRes = await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: AUTH_HDR });
      assert.equal(gRes.statusCode, 200);
      const gBody = gRes.json();
      for (const k of RETIRED_TOP_KEYS) {
        assert.equal(k in gBody.settings, false, `GET must omit retired key '${k}'`);
      }
      assert.deepEqual(Object.keys(gBody.settings.pin_graph_rules).sort(), KEPT_PG_KEYS);
      assert.equal(gBody.settings.taxonomy_refresh_days, 14);
      assert.equal(gBody.settings.taxonomy_scope_include_related, false);

      // PATCH rejects EVERY retired top-level key and EVERY retired pin_graph_rules key with HTTP 400
      const retiredPatches = [
        { min_save_count: 0 },
        { default_capsule_mode: 'smart_compound' },
        { newborn_max_daily_campaigns: 5 },
        { extraction_targets: { search: { enabled: true, target_pins: 500 } } },
        { watchlist_pins_related_limit: 30 },
        { taxonomy_annotation_cooldown_days: 60 },
        { taxonomy_unmapped_retry_days: 30 },
        { taxonomy_min_annotation_pins: 1 },
        { empty_annotation_retry_enabled: true },
        { empty_annotation_retry_days: 7 },
        { pin_graph_rules: { match_mode: 'all' } },
        { pin_graph_rules: { max_pages: 20 } },
        { pin_graph_rules: { seed_dedup_days: 14 } }
      ];
      for (const bad of retiredPatches) {
        const res = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: AUTH_HDR, payload: bad });
        assert.equal(res.statusCode, 400, `Retired PATCH ${JSON.stringify(bad)} must return HTTP 400`);
      }

      // Valid PATCH preserves dismissed_creator_handles + taxonomy fields in DB JSONB, scrubs stale micro-knobs, binds internalized column defaults
      const pRes = await app.inject({
        method: 'PATCH',
        url: '/api/workspaces/settings',
        headers: AUTH_HDR,
        payload: { max_pin_age_days: 45, taxonomy_refresh_days: 30, pin_graph_rules: { min_saves: 250 } }
      });
      assert.equal(pRes.statusCode, 200, pRes.body);
      assert.ok(lastInsertVals);
      assert.deepEqual([dbRow.min_save_count, dbRow.watchlist_pins_related_limit, dbRow.newborn_max_daily_campaigns], [0, 30, 5]);
      assert.deepEqual(dbRow.extraction_targets, {
        dismissed_creator_handles: ['spam_account_1', 'spam_account_2'],
        taxonomy_refresh_days: 30,
        taxonomy_scope_include_related: false
      });
      assert.deepEqual(Object.keys(dbRow.pin_graph_rules).sort(), KEPT_PG_KEYS);
      assert.equal(dbRow.pin_graph_rules.min_saves, 250);
      assert.equal(dbRow.pin_graph_rules.linkless_only, true);

      // Card 8 (/api/system/settings) remains 100% intact
      const sysRes = await app.inject({ method: 'GET', url: '/api/system/settings', headers: AUTH_HDR });
      assert.equal(sysRes.statusCode, 200);
      assert.equal(sysRes.json().success, true);
      assert.equal(sysRes.json().overnight_stages.stage2_creator_sync, true);
      assert.equal(sysRes.json().overnight_stages.stage5_domain_intel, true);
    } finally {
      await app.close();
    }
  });

  it('3. verifies SSR bootstrap, /settings Cards 1–8 UI, Discovery per-run Pin Targets popover, Keywords & Watchlist clients', async () => {
    // SSR bootstrap omits all retired keys and passes 5-key pin_graph_rules
    const enriched = {
      workspace_id: 1,
      settings: {
        ...DEFAULT_WORKSPACE_SETTINGS,
        min_save_count: 99,
        extraction_targets: { search: { enabled: true, target_pins: 500 } },
        pin_graph_rules: { ...DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules, max_pages: 99 }
      }
    };
    const slice = projectSettingsSlice(enriched, { includeFullRules: true });
    for (const k of RETIRED_TOP_KEYS) assert.equal(k in slice.settings, false, `SSR bootstrap must omit '${k}'`);
    assert.deepEqual(Object.keys(slice.settings.pin_graph_rules).sort(), KEPT_PG_KEYS);

    // /settings HTML: pruned controls absent, Card 8 intact, zero extra fetch when SSR bootstrap present
    const settingsHtml = getSettingsPageHtml();
    for (const bannedId of [
      'set-min-saves', 'set-newborn-max-daily-campaigns', 'ext-search', 'ext-boards',
      'ext-board-pins', 'ext-ideas', 'ext-home', 'set-wl-pins-related-limit',
      'pg-match-mode', 'pg-max-pages', 'pg-dedup-days',
      'set-tax-annotation-cooldown', 'set-empty-ann-retry-enabled'
    ]) {
      assert.equal(settingsHtml.includes(`id="${bannedId}"`), false, `Retired control #${bannedId} must be absent from /settings`);
    }
    assert.ok(settingsHtml.includes('Overnight Pipeline Stages'), 'Card 8 must remain intact in /settings HTML');

    const settingsBoot = {
      v: 1,
      workspace_id: 1,
      slices: {
        workspace_settings: slice,
        workspaces: { success: true, active_workspace_id: 1, workspaces: [{ id: 1, name: 'Default', is_default: true }] }
      }
    };
    const settingsFetches = [];
    const setRig = instantiateStudioWithShell({
      shellCode: `window.__PAE_SSR_BOOTSTRAP__ = ${JSON.stringify(settingsBoot)};\n${PAE_SHELL_TEXT}`,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('settings').code,
      factoryExpr: 'window.settingsApp()',
      pathname: '/settings',
      fetchImpl: async (url) => {
        settingsFetches.push(String(url));
        if (String(url) === '/api/system/settings') {
          return okJson({
            success: true,
            overnight_stages: { stage2_creator_sync: true, stage3_taxonomy: true, stage4_creator_metrics: true, stage5_domain_intel: true }
          });
        }
        return okJson({ success: true, cookies: [], disk: { available: false } });
      }
    });
    await setRig.appInstance.loadAll(false);
    assert.equal(settingsFetches.includes('/api/workspaces/settings'), false, '/settings must accept pruned SSR bootstrap without refetching /api/workspaces/settings');
    assert.equal(settingsFetches.includes('/api/system/settings'), true, 'Card 8 loadSystemSettings() must still run');
    assertAlpineTemplateBindings({
      html: settingsHtml,
      appInstance: setRig.appInstance,
      win: setRig.win,
      doc: setRig.doc,
      storage: setRig.storage,
      extraScopes: [setRig.wsSwitcherApp, setRig.cmdPaletteApp],
      label: 'settings-pr44'
    });

    // Discovery Studio: per-run Pin Targets popover keeps inputs + Reset, zero Save Defaults / PATCH /api/workspaces/settings
    const nbHtml = getNewbornPageHtml();
    assert.ok(nbHtml.includes('Applies to this hunt only') && nbHtml.includes('resetPinTargetsToDefaults()'));
    assert.equal(nbHtml.includes('Save Defaults') || nbHtml.includes('savePinTargetsToWorkspaceSettings'), false);
    const nbBoot = { v: 1, workspace_id: 1, slices: { workspace_settings: slice } };
    const nbRig = instantiateStudioWithShell({
      shellCode: `window.__PAE_SSR_BOOTSTRAP__ = ${JSON.stringify(nbBoot)};\n${PAE_SHELL_TEXT}`,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: `${getClientJsAsset('catalogs').code}\n${getClientJsAsset('newborn').code}`,
      factoryExpr: "newbornStudioApp('', 'trends')",
      pathname: '/discover'
    });
    const nbVm = nbRig.appInstance;
    assert.equal(nbVm.savePinTargetsToWorkspaceSettings, undefined);
    assert.equal(nbVm.settingsDefaultsReadout().includes('Min Saves'), false);
    assert.match(nbVm.settingsDefaultsReadout(), /Age <= 30d · Min Re-pins 1500 · Top 25/);
    nbVm.huntPaths.search.target_pins = 900;
    nbVm.huntPaths.home_feed.enabled = true;
    nbVm.resetPinTargetsToDefaults();
    assert.deepEqual([nbVm.huntPaths.search.target_pins, nbVm.huntPaths.home_feed.enabled, nbVm.huntPaths.boards.max_boards_per_keyword], [800, false, 5]);

    // Keywords Studio: accepts pruned SSR bootstrap without extraction_targets
    const kwFetches = [];
    const kwRig = instantiateStudioWithShell({
      shellCode: `window.__PAE_SSR_BOOTSTRAP__ = ${JSON.stringify(nbBoot)};\n${PAE_SHELL_TEXT}`,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('keywords').code,
      factoryExpr: 'keywordStudio()',
      pathname: '/keywords',
      fetchImpl: async (url) => { kwFetches.push(String(url)); return okJson({ success: true, keywords: [], folders: [] }); }
    });
    assert.equal(kwRig.appInstance._fullSettingsLoaded, true);
    await kwRig.appInstance.fetchSettings({ requireFull: true });
    assert.equal(kwFetches.includes('/api/workspaces/settings'), false, 'Keywords Studio must accept pruned SSR bootstrap without refetching');
  });

  it('4. verifies backend & script consumers read internalized operational constants cleanly', async () => {
    // taxonomy-due-policy ignores legacy JSONB cooldown/retry micro-knobs, honors kept refreshDays & includeRelated
    const pol = resolveTaxonomyScopePolicy(
      {},
      { taxonomy_refresh_days: 14, taxonomy_scope_include_related: false, taxonomy_annotation_cooldown_days: 90, taxonomy_unmapped_retry_days: 90, taxonomy_min_annotation_pins: 5 }
    );
    assert.deepEqual(pol, {
      refreshDays: 14,
      annotationCooldownDays: 60,
      annMappedDays: 60,
      unmappedRetryDays: 30,
      minAnnotationPins: 1,
      includeRelated: false
    });

    // keyword-velocity-hydrate resolves 0-SQL internalized retry defaults
    let sqlCalls = 0;
    const retryCfg = await resolvePhase1BEmptyAnnotationRetryConfig(createMockSql(() => { sqlCalls++; return []; }), { workspaceId: 1 });
    assert.deepEqual(retryCfg, { emptyAnnotationRetryEnabled: true, emptyAnnotationRetryDays: 7 });
    assert.equal(sqlCalls, 0);

    // capsule mode honors explicit override, ignores legacy wsSettings.default_capsule_mode
    assert.equal(resolveEffectiveCapsuleMode(null, { default_capsule_mode: 'raw_capsule' }), 'smart_compound');
    assert.equal(resolveEffectiveCapsuleMode('raw_capsule'), 'raw_capsule');

    // mergeCampaignPinGraphRules sanitizes workspaceRules to 5 keys + internalized { all, 20, 14 }, while allowing folder/override rules
    const mergedWsOnly = mergeCampaignPinGraphRules({ min_saves: 300, match_mode: 'any', max_pages: 99, seed_dedup_days: 90 }, {}, {});
    assert.deepEqual([mergedWsOnly.min_saves, mergedWsOnly.match_mode, mergedWsOnly.max_pages, mergedWsOnly.seed_dedup_days], [300, 'all', 20, 14]);
    const mergedFolder = mergeCampaignPinGraphRules({ min_saves: 300 }, { match_mode: 'any', max_pages: 35, seed_dedup_days: 7 }, {});
    assert.deepEqual([mergedFolder.min_saves, mergedFolder.match_mode, mergedFolder.max_pages, mergedFolder.seed_dedup_days], [300, 'any', 35, 7]);

    // cluster-intel-campaign ignores retired workspacePinGraphRules.max_pages
    assert.equal(resolveSeedCrawlMaxPages({ workspace_pin_graph_rules: { max_pages: 99 } }, '', { max_pages: 88 }), 20);
    assert.equal(resolveSeedCrawlMaxPages({ pin_graph_rules: { max_pages: 45 } }, ''), 45);

    // keywords/settings & newborn/settings internalize min_save_count=0 and extraction_targets
    const kwSettings = await getAppSettings(createMockSql(() => []), { workspaceId: 1, wsSettings: { min_repin_count: 2000, min_save_count: 999 } });
    assert.equal(kwSettings.min_save_count, 0);
    const nbSettings = await getNewbornSettings(createMockSql(() => [{ max_pin_age_days: 20, min_repin_count: 1800, min_save_count: 999, guest_only_discovery: true, pin_graph_rules: { engine_mode: 'both' } }]), { workspaceId: 1 });
    assert.deepEqual([nbSettings.qualification.min_save_count, nbSettings.discovery.surfaces.pin_serp_capsules.target_pins, nbSettings.discovery.surfaces.fresh_boards.max_boards_per_keyword], [0, 800, 5]);

    // serp-newborn-capture ignores retired appSettings.min_save_count
    const capSql = createMockSql(() => [{ pin_id: '123456789012' }]);
    const capRes = await stageSerpNewbornDualCapture(capSql, {
      workspaceId: 1,
      pins: [{ pin_id: '123456789012', save_count: 5, repin_count: 2000, created_at_pinterest: new Date().toISOString() }],
      appSettings: { max_pin_age_days: 30, min_repin_count: 1500, min_save_count: 99999 }
    });
    assert.equal(capRes.staged_count, 1);

    // fetchDueWatchlistPinSeeds binds internalized 30-pin limit & 14-day dedup in SQL
    const wlSeedSql = createMockSql(() => []);
    await fetchDueWatchlistPinSeeds(wlSeedSql, { workspaceId: 1 });
    assert.equal(wlSeedSql.calls[0].sql.includes('ws.watchlist_pins_related_limit'), false);
    assert.equal(wlSeedSql.calls[0].sql.includes('seed_dedup_days'), false);
    assert.ok(wlSeedSql.calls[0].values.includes(30) && wlSeedSql.calls[0].values.includes(14));

    // rehunt-scheduler binds internalized newborn_max_daily_campaigns=5 and omits kf.metadata in SQL
    const rehuntSql = createMockSql(() => []);
    const rehuntRes = await triggerDueNewbornRehunts(rehuntSql, { dryRun: true, workspaceId: 1 });
    assert.equal(rehuntRes.ok, true);
    const dueSql = rehuntSql.calls.find((c) => c.sql.includes('due_candidates'));
    assert.ok(dueSql && !dueSql.sql.includes('ws.newborn_max_daily_campaigns') && !dueSql.sql.includes('kf.metadata') && dueSql.values.includes(5));

    // POST /api/watchlist/pins/scheduled-related/trigger ignores stale raw DB overrides & uses WORKSPACE_OPERATIONAL_DEFAULTS (30/14/20)
    const schedSql = createMockSql((q) => {
      if (/FROM workspace_settings\b/i.test(q)) {
        return [{ workspace_id: 1, watchlist_pins_auto_related_enabled: true, watchlist_pins_related_limit: 10, pin_graph_rules: { seed_dedup_days: 99, max_pages: 99 } }];
      }
      if (/FROM workspace_watchlist\b/i.test(q)) return [{ entity_key: '123456789012' }];
      return [];
    });
    const schedApp = await createPooledTestApp({ sql: schedSql });
    try {
      const sRes = await schedApp.inject({
        method: 'POST',
        url: '/api/watchlist/pins/scheduled-related/trigger',
        headers: { 'x-api-key': TEST_API_KEY },
        payload: { workspace_id: 1, dry_run: true }
      });
      assert.equal(sRes.statusCode, 200);
      const wsSel = schedSql.calls.find((c) => /FROM workspace_settings\b/i.test(c.sql));
      assert.ok(wsSel && !wsSel.sql.includes('watchlist_pins_related_limit') && !wsSel.sql.includes('pin_graph_rules'));
      const wlSel = schedSql.calls.find((c) => /FROM workspace_watchlist\b/i.test(c.sql));
      assert.ok(wlSel && wlSel.values.includes(14) && wlSel.values.includes(30), 'scheduled trigger must bind internalized dedupDays=14 and pinLimit=30');
    } finally {
      await schedApp.close();
    }
  });

  it('5. lockstep live verifier passes clean PR #44 payload and rejects EVERY retired micro-knob', () => {
    const cleanPayload = {
      success: true,
      workspace_id: 1,
      settings: {
        ...DEFAULT_WORKSPACE_SETTINGS,
        pin_graph_rules: { ...DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules }
      },
      zone_a_guard: { daily_requests: 12, daily_date: '2026-12-20', cooldown_until: null, is_cooling_down: false, parallel_mode: true }
    };
    const okEval = evaluateWorkspaceSettingsPayload(cleanPayload);
    assert.deepEqual([okEval.pass, okEval.hasRetiredKeys], [true, false]);

    for (const retiredKey of RETIRED_TOP_KEYS) {
      const bad = evaluateWorkspaceSettingsPayload({
        ...cleanPayload,
        settings: { ...cleanPayload.settings, [retiredKey]: 1 }
      });
      assert.deepEqual([bad.pass, bad.hasRetiredKeys], [false, true], `Verifier must reject retired key '${retiredKey}'`);
    }
    for (const retiredPgKey of RETIRED_PG_KEYS) {
      const bad = evaluateWorkspaceSettingsPayload({
        ...cleanPayload,
        settings: { ...cleanPayload.settings, pin_graph_rules: { ...cleanPayload.settings.pin_graph_rules, [retiredPgKey]: 'x' } }
      });
      assert.deepEqual([bad.pass, bad.hasRetiredKeys], [false, true], `Verifier must reject retired pin_graph_rules.${retiredPgKey}`);
    }
    for (const tok of ['surging_24h_count', 'breakout_baby_domains_count', 'vacuum_pins_count', 'super_pins_count', 'filteredPinsList', 'pinMatchesMatrixItem']) {
      const scan = evaluateBannedLegacyDomTokens(`<div>${tok}</div>`);
      assert.deepEqual([scan.pass, scan.foundTokens.includes(tok)], [false, true], `P2-2: BANNED_LEGACY_DOM_TOKENS must flag '${tok}'`);
    }
  });
});
