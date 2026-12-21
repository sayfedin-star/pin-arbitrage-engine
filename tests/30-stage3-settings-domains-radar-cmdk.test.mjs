/**
 * tests/30-stage3-settings-domains-radar-cmdk.test.mjs
 *
 * Stage 3 Pure-Behavioral Verification Suite (Zero `node:fs` reads, Zero network, Zero DB):
 * 1. `/settings` V6 defaults (`default_serp_top_n = 25`, `auto_track_serp_creators = true`,
 *    `default_newborn_cadence_days = 10`, `related_pins.enabled = false`, `0` Named Rule Profiles UI)
 * 2. Domains Leaderboard & Dossier (`null` `pins_per_url` -> `'—'`, `catalog_only_pins` / `catalog_pins[]`,
 *    100% external website visibility)
 * 3. Pulse Radar (retired `/pulse` -> HTTP 404, canonical `/radar` & `/api/pulse/24h` -> HTTP 200,
 *    `10M+` ceiling, `daily_saves_velocity`, `overview.total_pins`, `degraded: true` banner, multi-section feed switcher)
 * 4. `Cmd+K` Global Search (`entities.pins[]`, `search_volume` with zero `avg_daily_velocity`,
 *    `10M+` ceiling, pins hint copy)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { renderCommandPaletteModalHtml } from '../src/ui/app-sidebar-palette-modal.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import {
  assertAlpineTemplateBindings,
  instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';

function okJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

describe('30. Stage 3 — /settings V6 Defaults & Persistence', () => {
  it('initializes V6 defaults (25, auto_track_serp_creators=true, cadence=10d, related_pins=false), hydrates strictly, and PATCHes all fields with 0 Named Rule Profiles UI', async () => {
    const html = getSettingsPageHtml();
    const byteLen = Buffer.byteLength(html, 'utf8');
    assert.ok(byteLen < 120 * 1024, `settings-ui HTML (${byteLen} B) must remain < 120 KiB`);
    assert.ok(html.includes('[10, 20, 25, 30, 50]'), '/settings must include 25 in SERP Top N preset buttons');
    assert.ok(html.includes('Default SERP Top N (5–50)') && html.includes('min="5" max="50"'), '/settings must enforce 5-50 SERP Top N UI ceiling');
    assert.equal(html.includes('5–100') || /\smax="100"/.test(html), false, '/settings must eliminate legacy 100 SERP Top N ceiling');
    assert.ok(html.includes('form.auto_track_serp_creators'), '/settings must render auto_track_serp_creators control');
    assert.ok(html.includes('form.default_newborn_cadence_days'), '/settings must render default_newborn_cadence_days selector');
    assert.equal(/newborn_rule_profiles|rule_profiles|\/api\/newborn\/rules|profile_id/i.test(html), false, '/settings must have 0 Named Rule Profiles UI');

    const cmdCode = getClientJsAsset('command-palette').code;
    const settingsCode = getClientJsAsset('settings').code;
    assert.equal(/newborn_rule_profiles|rule_profiles|\/api\/newborn\/rules/i.test(settingsCode), false, 'settings client JS must have 0 Named Rule Profiles references');

    const patchPayloads = [];
    let mockGetSettings = {};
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
          return okJson({ success: true, workspace_id: 1, settings: mockGetSettings });
        }
        if (u === '/api/workspaces/settings' && m === 'PATCH') {
          const body = JSON.parse(opts.body);
          patchPayloads.push(body);
          return okJson({ success: true, workspace_id: 1, settings: body });
        }
        if (u === '/api/workspaces/cookies') {
          return okJson({ success: true, cookies: [], pool_size: 0, enabled_count: 0, healthy_count: 0, cooling_count: 0, expired_count: 0, has_cookie: false, cookie_health: 'missing' });
        }
        if (u === '/api/workspaces/storage') {
          return okJson({ success: true, workspace_id: 1, disk: { available: false, mount_path: null, alert_level: 'unknown' } });
        }
        return okJson({ success: true, workspaces: [{ id: 1, name: 'Default', is_default: true }] });
      }
    });

    const app = rig.appInstance;

    // Initial V6 defaults before any API call (asserted prior to Alpine click-expression audit)
    assert.equal(app.deleteWorkspace, undefined, 'Dead deleteWorkspace alias must be purged');
    assert.equal(app.form.default_serp_top_n, 25);
    assert.equal(app.form.auto_track_serp_creators, true);
    assert.equal(app.form.default_newborn_cadence_days, 10);
    assert.equal('related_pins' in app.form.extraction_targets, false);
    assert.equal('auto_trigger_enabled' in app.form.pin_graph_rules, false);
    assert.equal(app.form.formatNewbornCadence ? app.form.formatNewbornCadence(0) : app.formatNewbornCadence(0), 'Once only');
    assert.equal(app.formatNewbornCadence(10), 'Every 10d');

    // Audit Alpine directives against a fresh clone so synthetic loop proxies never mutate test state
    const auditRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode,
      studioCode: settingsCode,
      factoryExpr: 'window.settingsApp()',
      pathname: '/settings'
    });
    assertAlpineTemplateBindings({
      html,
      appInstance: auditRig.appInstance,
      win: auditRig.win,
      doc: auditRig.doc,
      storage: auditRig.storage,
      extraScopes: [auditRig.wsSwitcherApp, auditRig.cmdPaletteApp],
      label: 'settings-ui (stage3)'
    });

    // Empty settings object must NOT fail-open related_pins or regress defaults
    mockGetSettings = { extraction_targets: {} };
    await app.loadAll();
    assert.equal(app.form.default_serp_top_n, 25);
    assert.equal(app.form.auto_track_serp_creators, true);
    assert.equal(app.form.default_newborn_cadence_days, 10);
    assert.equal('related_pins' in app.form.extraction_targets, false);
    assert.equal('auto_trigger_enabled' in app.form.pin_graph_rules, false);

    // Explicit hydration of false, 0 (Once), and pin_graph_rules.linkless_only: true
    mockGetSettings = {
      default_serp_top_n: 30,
      auto_track_serp_creators: false,
      default_newborn_cadence_days: 0,
      extraction_targets: { related_pins: { target_pins: 400 }, search: { enabled: true, target_pins: 400 } },
      pin_graph_rules: { linkless_only: true }
    };
    await app.loadAll();
    assert.equal(app.form.default_serp_top_n, 30);
    assert.equal(app.form.auto_track_serp_creators, false);
    assert.equal(app.form.default_newborn_cadence_days, 0);
    assert.equal('related_pins' in app.form.extraction_targets, false);
    assert.equal(app.form.extraction_targets.search.target_pins, 400);
    assert.equal(app.form.pin_graph_rules.linkless_only, true);

    // Mutate and PATCH /api/workspaces/settings
    app.form.default_serp_top_n = 25;
    app.form.auto_track_serp_creators = true;
    app.form.default_newborn_cadence_days = 14;
    app.form.pin_graph_rules.linkless_only = false;
    await app.saveSettings();
    assert.equal(patchPayloads.length, 1);
    assert.equal(patchPayloads[0].default_serp_top_n, 25);
    assert.equal(patchPayloads[0].auto_track_serp_creators, true);
    assert.equal(patchPayloads[0].default_newborn_cadence_days, 14);
    assert.equal(patchPayloads[0].pin_graph_rules.linkless_only, false);
    assert.equal('related_pins' in patchPayloads[0].extraction_targets, false);

    // saveSettings() blocks out-of-bounds/empty values client-side (0 PATCHes) without mutating user input
    app.form.default_serp_top_n = 100;
    await app.saveSettings();
    assert.equal(patchPayloads.length, 1);
    assert.match(app.errorMessage, /Default SERP Top N/i);
    assert.equal(app.form.default_serp_top_n, 100);
    app.form.default_serp_top_n = 2;
    await app.saveSettings();
    assert.equal(patchPayloads.length, 1);
    assert.equal(app.form.default_serp_top_n, 2);
    app._hydrateSettingsForm({ default_serp_top_n: 100 });
    assert.equal(app.form.default_serp_top_n, 50);
  });
});

describe('30. Stage 3 — Domains null pins_per_url, Discovery-Only Cleanup & External Visibility', () => {
  it('renders em-dash on null pins_per_url across leaderboard, overview, and Dossier, omits retired Catalog Only/Presets/Attack Plan controls, and preserves 100% external visibility', () => {
    const html = getDomainsPageHtml();
    const dossierHtml = getDomainsPageHtml('uploaded by user');
    const byteLen = Buffer.byteLength(html, 'utf8');
    assert.ok(byteLen < 240 * 1024, `domains-ui HTML (${byteLen} B) must remain < 240 KiB`);

    assert.ok(html.includes('Uploaded by user — no organic linked URLs'), 'Leaderboard & Dossier must include accessible title for null pins_per_url');
    assert.equal(html.includes("d.pins_per_url == null ? 'Linkless'"), false, 'Leaderboard pins_per_url cell must not render Linkless');
    assert.equal(html.includes("(dossierData?.summary?.pins_per_url || 0) + 'x'"), false, 'Dossier KPI #3 must not render 0x on null pins_per_url');
    assert.equal(html.includes("(overview.avg_pins_per_url || 1.0) + 'x'"), false, 'Leaderboard overview must not fallback to 1.0x');
    assert.equal(html.includes('Catalog Only'), false, 'Retired Catalog Only UI controls must be removed');
    assert.equal(html.includes('All Presets'), false, 'Retired All Presets bar must be removed');
    assert.equal(html.includes('Attack Plan'), false, 'Retired Attack Plan button/modal must be removed');

    const cmdCode = getClientJsAsset('command-palette').code;
    const csvCalls = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode,
      studioCode: getClientJsAsset('domains').code,
      factoryExpr: 'domainsApp()',
      pathname: '/domains'
    });
    rig.win.PAE.downloadCsv = (filename, rows, opts) => {
      csvCalls.push({ filename, rows, opts });
    };
    const app = rig.appInstance;

    // Overview default & null pins_per_url formatting (asserted prior to Alpine audit)
    assert.equal(app.overview.avg_pins_per_url, null);
    assert.equal(app.formatPinsPerUrl(null, 'x'), '—');
    assert.equal(app.formatPinsPerUrl(undefined, 'x / URL'), '—');
    assert.equal(app.formatPinsPerUrl(0, 'x'), '—');
    assert.equal(app.formatPinsPerUrl(2.4, 'x / URL'), '2.4x / URL');

    const domAuditRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode,
      studioCode: getClientJsAsset('domains').code,
      factoryExpr: 'domainsApp()',
      pathname: '/domains'
    });
    assertAlpineTemplateBindings({
      html,
      appInstance: domAuditRig.appInstance,
      win: domAuditRig.win,
      doc: domAuditRig.doc,
      storage: domAuditRig.storage,
      extraScopes: [domAuditRig.wsSwitcherApp, domAuditRig.cmdPaletteApp],
      label: 'domains-ui (stage3)'
    });
    assertAlpineTemplateBindings({
      html: dossierHtml,
      appInstance: domAuditRig.appInstance,
      win: domAuditRig.win,
      doc: domAuditRig.doc,
      storage: domAuditRig.storage,
      extraScopes: [domAuditRig.wsSwitcherApp, domAuditRig.cmdPaletteApp],
      label: 'domains-ui dossier (stage3)'
    });

    // CSV export omits retired catalog_only_pins and external sites remain 100% visible
    app.domains = [
      { domain: 'youtube.com', total_pins: 18, pins_per_url: 2.25 },
      { domain: 'amazon.com', total_pins: 12, pins_per_url: 1.5 },
      { domain: 'etsy.com', total_pins: 9, pins_per_url: 3.0 },
      { domain: 'tiktok.com', total_pins: 7, pins_per_url: 1.4 },
      { domain: 'amzn.to', total_pins: 4, pins_per_url: 2.0 },
      { domain: 'uploaded by user', total_pins: 25, pins_per_url: null }
    ];
    app.domainTypeFilter = 'external';
    assert.deepEqual(
      Array.from(app.visibleDomains(), (d) => d.domain),
      ['youtube.com', 'amazon.com', 'etsy.com', 'tiktok.com', 'amzn.to']
    );
    app.domainTypeFilter = 'all';
    app.downloadDomainsCsv();
    assert.equal(csvCalls.length, 1);
    assert.equal(csvCalls[0].opts.headers.includes('catalog_only_pins'), false, 'CSV export must omit retired catalog_only_pins column');

    // Dossier hub filter: 'all' shows SERP + displaced + discovered unranked pins; 'active' & 'displaced' isolate cleanly
    app.dossierData = {
      summary: { total_pins: 3, active_pins_count: 1, displaced_total_count: 1, pins_per_url: null },
      ranked_pins: [
        { pin_id: '101', title: 'Active Pin', best_rank: 3, is_displaced: false, saves: 500 },
        { pin_id: '102', title: 'Vault Pin', best_rank: null, is_displaced: true, saves: 300 },
        { pin_id: '103', title: 'Tracked Newborn Pin', best_rank: null, is_displaced: false, saves: 700 }
      ]
    };
    app.dossierStatusFilter = 'all';
    assert.deepEqual(Array.from(app.filteredDossierPins(), (p) => p.pin_id), ['103', '101', '102']);
    app.dossierStatusFilter = 'active';
    assert.deepEqual(Array.from(app.filteredDossierPins(), (p) => p.pin_id), ['101']);
    app.dossierStatusFilter = 'displaced';
    assert.deepEqual(Array.from(app.filteredDossierPins(), (p) => p.pin_id), ['102']);
  });
});

describe('30. Stage 3 — Pulse Radar Canonical /radar (Retired /pulse -> 404), 10M+ Ceiling, Degraded Banner & Single-Call Rising Pins Studio', () => {
  it('returns 404 on retired /pulse while serving 200 on /radar & /api/pulse/24h, keeps radar-ui compact (< 120 KiB), restricts windows to 24h/3d, fires 1 initial API call, enforces save-only gains + Dual-SERP badges + canonical keyword links, and switches feed views', async () => {
    const html = getRadarPageHtml('pulse', '42');
    const byteLen = Buffer.byteLength(html, 'utf8');
    assert.ok(byteLen < 120 * 1024, `radar-ui HTML (${byteLen} B) must remain compact (< 120 KiB, ceiling 300 KiB)`);
    assert.ok(html.includes('Degraded Pulse Telemetry'), 'Radar HTML must include degraded-telemetry banner');
    assert.ok(html.includes('Breakout Pins') && html.includes('Fresh Rockets') && html.includes('Vault Surges'));
    assert.ok(html.includes('formatPinCreationMethod(p)') && !html.includes('formatCreationMethodLabel'), 'Radar must bind formatPinCreationMethod(p)');
    assert.equal(html.includes('Creator Breakouts'), false, 'Retired 4th Creator Breakouts tab must be removed from /radar');
    assert.equal(html.includes('Creator Hub'), false, 'Duplicate Creator Hub tab must be deleted from /radar');
    assert.equal(html.includes('Domain Radar'), false, 'Duplicate Domain Radar tab must be deleted from /radar');
    assert.equal(html.includes('>Blueprint<') || html.includes('>Open<'), false, 'Blueprint/Open buttons must be removed from /radar');
    for (const retiredWin of ["'5d'", "'7d'", "'10d'", "'15d'", "'30d'"]) {
      assert.equal(html.includes(retiredWin), false, `Retired window ${retiredWin} must not exist in /radar HTML`);
    }

    const httpApp = makeTestApp({ sql: createMockSql(() => []) });
    try {
      const pulseRes = await httpApp.inject({ method: 'GET', url: '/pulse', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(pulseRes.statusCode, 404, 'Retired SSR alias GET /pulse must return HTTP 404');
      assert.match(String(pulseRes.headers['cache-control'] || ''), /no-store/i);

      const radarRes = await httpApp.inject({ method: 'GET', url: '/radar', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(radarRes.statusCode, 200, 'Canonical GET /radar must return HTTP 200');
      assert.match(String(radarRes.headers['content-type'] || ''), /text\/html/i);
      assert.match(radarRes.body, /\/assets\/js\/radar\.js\?v=/);

      const pulseApiRes = await httpApp.inject({ method: 'GET', url: '/api/pulse/24h', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(pulseApiRes.statusCode, 200, 'Canonical GET /api/pulse/24h must remain HTTP 200');
    } finally {
      await httpApp.close();
    }

    let pulseMockPayload = {
      success: true,
      degraded: true,
      kpis: { total_active_serp_pins: 240, total_24h_saves_velocity: 880, pins_gaining_24h_count: 35 },
      breakout_pins: [
        {
          pin_id: '501',
          title: 'Breakout Tart',
          clean_domain: 'bake.example',
          domain: 'bake.example',
          save_count: 900,
          daily_save_velocity: 45,
          delta_saves_24h: 45,
          delta_repins_24h: 999,
          rank_position: 3,
          guest_rank_position: 7,
          keywords: [{ keyword_id: 11, keyword_text: 'Sourdough Tart Recipes', keyword_slug: 'sourdough-tart-recipes', rank_position: 3, guest_rank_position: 7 }]
        },
        {
          pin_id: '504',
          title: 'Day One Pin',
          clean_domain: 'uploaded by user',
          domain: 'uploaded by user',
          save_count: 250,
          daily_save_velocity: null,
          delta_saves_24h: null,
          delta_repins_24h: 400,
          is_day1_blocked: true
        }
      ],
      fresh_rocket_pins: [{ pin_id: '502', title: 'Fresh Rocket Pie', clean_domain: 'fresh.example', domain: 'fresh.example', save_count: 320, daily_save_velocity: 60, delta_saves_24h: 60, pin_age_days: 5, is_fresh_14d: true }],
      vault_surge_pins: [{ pin_id: '503', title: 'Vault Surge Cake', clean_domain: 'vault.example', domain: 'vault.example', save_count: 1500, daily_save_velocity: 28, delta_saves_24h: 28, is_vault_surge: true }]
    };

    const fetchedUrls = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('radar').code,
      factoryExpr: 'window.radarApp()',
      pathname: '/radar',
      pageData: { initialTab: 'pulse', folderId: '' },
      fetchImpl: async (url) => {
        const u = String(url);
        fetchedUrls.push(u);
        if (u.startsWith('/api/pulse/24h') || u.startsWith('/api/pulse/3d')) return okJson(pulseMockPayload);
        return okJson({ success: false, error: 'UNEXPECTED_FETCH' }, 500);
      }
    });
    const app = rig.appInstance;
    const radarAuditRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('radar').code,
      factoryExpr: 'window.radarApp()',
      pathname: '/radar',
      pageData: { initialTab: 'pulse', folderId: '' }
    });
    assertAlpineTemplateBindings({
      html,
      appInstance: radarAuditRig.appInstance,
      win: radarAuditRig.win,
      doc: radarAuditRig.doc,
      storage: radarAuditRig.storage,
      extraScopes: [radarAuditRig.wsSwitcherApp, radarAuditRig.cmdPaletteApp],
      label: 'radar-ui (stage3)'
    });

    // Strictly 1 initial API call on init() (/api/pulse/24h) — zero /api/creators or /api/domains fetches
    await app.init();
    assert.equal(fetchedUrls.length, 1, 'Radar init() must fire strictly 1 initial API call');
    assert.match(fetchedUrls[0], /^\/api\/pulse\/24h/);
    assert.equal(app.isPulseDegraded, true);
    assert.equal(app.errorMessage, '');

    // Track 7 exact 10M+ sentinel (10M & 10M+1 -> 10M+, >10M+1 -> true compact), save-only gain (no repin mixing), Day 1 null guard, Dual-SERP badges, canonical keyword href
    assert.equal(app.fmtNum(10000001), '10M+');
    assert.equal(app.fmtNum(10000000), '10M+');
    assert.equal(app.fmtNum(18500000), '18.5M');
    assert.equal(app.fmtNum(60154441), '60.2M');
    assert.equal(app.pinGain({ delta_saves_24h: 0, delta_repins_24h: 500, daily_save_velocity: 0 }), 0);
    assert.equal(app.pinGain({ delta_saves_24h: null, daily_save_velocity: null, delta_repins_24h: 500, is_day1_blocked: true }), null);
    assert.equal(app.pinGainLabel({ delta_saves_24h: null, daily_save_velocity: null, is_day1_blocked: true }), 'Day 1');
    assert.equal(app.pinAuthRank(pulseMockPayload.breakout_pins[0]), 3);
    assert.equal(app.pinGuestRank(pulseMockPayload.breakout_pins[0]), 7);
    assert.equal(app.pinKeywordHref(pulseMockPayload.breakout_pins[0]), '/keywords/sourdough-tart-recipes');
    assert.deepEqual([app.pinRankLabel, app.pinRankNum, app.pinVaultRankLabel, app.formatCreationMethodLabel], [undefined, undefined, undefined, undefined]);
    assert.deepEqual(Array.from(app.filteredActivePulsePins, (p) => p.pin_id), ['501', '504']);

    // Multi-section feed switching & strict 24h / 3d window clamping
    app.setPulseFeedView('fresh_rockets');
    assert.deepEqual(Array.from(app.filteredActivePulsePins, (p) => p.pin_id), ['502']);
    app.setPulseFeedView('vault_surges');
    assert.deepEqual(Array.from(app.filteredActivePulsePins, (p) => p.pin_id), ['503']);
    app.setPulseFeedView('creator_breakouts');
    assert.equal(app.pulseFeedView, 'breakouts', 'Retired creator_breakouts view must clamp to breakouts');

    await app.setTimeframe('30d');
    assert.equal(app.timeframe, '24h', 'Unsupported timeframes must fall back to 24h');
    await app.setTimeframe('3d');
    assert.equal(app.timeframe, '3d');
    assert.match(fetchedUrls[fetchedUrls.length - 1], /^\/api\/pulse\/3d/);

    // success: false sets errorMessage cleanly
    pulseMockPayload = { success: false, error: 'PULSE_TIMEOUT', message: 'Pulse query timed out' };
    await app.loadPulse();
    assert.equal(app.errorMessage, 'Pulse query timed out');
    assert.equal(app.isPulseDegraded, false);
  });
});

describe('30. Stage 3 — Cmd+K Global Search (entities.pins[], search_volume, 10M+ Ceiling & Hint Copy)', () => {
  it('replaces retired avg_daily_velocity with search_volume, enforces 10M+ ceiling, renders entities.pins[], and updates 1-char hint copy', async () => {
    const modalHtml = renderCommandPaletteModalHtml();
    assert.ok(
      modalHtml.includes('keywords, pins, creators, campaigns &amp; domains'),
      'Cmd+K 1-char hint must include pins'
    );

    const cmdCode = getClientJsAsset('command-palette').code;
    assert.equal(cmdCode.includes('avg_daily_velocity'), false, 'Cmd+K bundle must contain 0 occurrences of retired avg_daily_velocity');

    let mockPayload = {
      success: true,
      entities: {
        keywords: [
          { id: 1, keyword: 'sourdough bread', category: 'Food', search_volume: 24500, active_pin_count: 25, is_active: true, url: '/keywords/sourdough-bread' },
          { id: 2, keyword: 'autumn porch', category: 'Home', search_volume: null, active_pin_count: 12, is_active: true, url: '/keywords/autumn-porch' },
          { id: 3, keyword: 'dinner ideas', category: 'Food', search_volume: 10000001, active_pin_count: 50, is_active: true, url: '/keywords/dinner-ideas' }
        ],
        creators: [
          { id: 7, username: 'mega_creator', display_name: 'Mega Creator', monthly_reach: 10000001, total_pins: 1200, url: '/creators/@mega_creator' }
        ],
        folders: [{ id: 4, name: 'Fall Recipes', description: 'Seasonal', keyword_count: 8, url: '/campaigns/4' }],
        domains: [{ domain: 'sourdough.example', total_pins: 15, total_saves: 4500, ad_network: 'mediavine', age_years: 2.3, url: '/domains/sourdough.example' }],
        pins: [{ pin_id: '900111222333', title: 'Crispy Sourdough Loaf', domain: 'sourdough.example', save_count: 850, daily_save_velocity: 34, url: '/pin/900111222333' }]
      }
    };

    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode,
      studioCode: 'window.__noopCmdStage3 = () => ({});',
      factoryExpr: 'window.__noopCmdStage3()',
      pathname: '/radar',
      fetchImpl: async () => okJson(mockPayload)
    });

    const palette = rig.cmdPaletteApp;
    palette.cmdQuery = 'sourdough';
    palette._cmdSeq = 1;
    await palette.fetchCmdSuggestions('sourdough', 1);

    const sections = palette.groupedCmdSections;
    const kwSec = sections.find((s) => s.key === 'keywords');
    assert.ok(kwSec && kwSec.items.length === 3);
    assert.equal(kwSec.items[0].subtitle, 'Food · 24.5K vol');
    assert.equal(kwSec.items[1].subtitle, 'Home · —');
    assert.equal(kwSec.items[2].subtitle, 'Food · 10M+ vol');

    const crSec = sections.find((s) => s.key === 'creators');
    assert.ok(crSec && crSec.items.length === 1);
    assert.equal(crSec.items[0].metric, '10M+ audience');

    const pinSec = sections.find((s) => s.key === 'pins');
    assert.ok(pinSec && pinSec.items.length === 1);
    assert.equal(pinSec.items[0].title, 'Crispy Sourdough Loaf');
    assert.equal(pinSec.items[0].metric, '+34/d');
    assert.equal(pinSec.items[0].url, '/pin/900111222333');

    // Legacy `results` fallback preserves search_volume (zero avg_daily_velocity)
    mockPayload = {
      success: true,
      results: [{ id: 9, keyword: 'pasta bake', search_volume: 8200, active_pin_count: 18, url: '/keywords/pasta-bake' }]
    };
    palette.clearCmdCache();
    palette.cmdQuery = 'pasta';
    palette._cmdSeq = 2;
    await palette.fetchCmdSuggestions('pasta', 2);
    const legacyKw = palette.groupedCmdSections.find((s) => s.key === 'keywords');
    assert.ok(legacyKw && legacyKw.items.length === 1);
    assert.equal(legacyKw.items[0].subtitle, 'General · 8.2K vol');
  });
});
