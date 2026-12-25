/**
 * tests/28-stage2-campaigns-studio-ui.test.mjs
 *
 * Pure behavioral & SSR regression suite for Stage 2 Campaign Studio (`/campaigns/:id`) V5.1 UI:
 * 1. Promoted Ads tab beside Newborn Inbox (`GET /api/folders/:id/promoted-ads` + `/campaigns/:id/promoted-ads`)
 * 2. Newborn Inbox tab badge accuracy across `settings` / `crossover` / `promoted` / `inbox` + server filter params
 * 3. Newborn periodic re-hunt cadence selector (`Inherited`, `0=Once`, `7`, `10`, `14`, `30`d) + `25` Top-N default
 * 4. 3-state workspace-inherited `auto_track_serp_creators` override (`null | true | false`) via `PATCH /api/folders/:id`
 * 5. Manual `Hunt Newborn Now` trigger (`POST /api/folders/:id/newborn-hunt`) with `202`, `409`, and `503` handling
 * 6. Hard SSR byte budget `< 215 KiB` across all Campaign Studio SSR variants + Alpine directive & V5 hygiene audits.
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getCampaignFoldersPageHtml, getCampaignSettingsPageHtml } from '../src/ui/folders/index.mjs';
import { getFoldersSettingsViewHtml } from '../src/ui/folders/folders-settings-view.mjs';
import { BYTE_BUDGETS, byteLengthUtf8 } from '../scripts/lib/verify-live-evaluators.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { removeCampaignTrackedPin } from '../src/modules/workspaces/campaign-tracking-service.mjs';
import { assertAlpineTemplateBindings, assertPhase4BV5HtmlHygiene, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const makeJsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const decodeAttr = (raw) => String(raw || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

function evalHeaderBadgeExpr(html, tabHrefSuffix, appInstance) {
  const match = html.match(new RegExp(`href="/campaigns/42${tabHrefSuffix}"[\\s\\S]*?x-text="([^"]+)"`));
  assert.ok(match, `Expected header badge x-text inside tab href="/campaigns/42${tabHrefSuffix}"`);
  const expr = decodeAttr(match[1]);
  const proxy = new Proxy(appInstance, {
    has: (target, prop) => prop in target || prop in globalThis,
    get: (target, prop) => (prop in target ? target[prop] : globalThis[prop])
  });
  return String(new Function('scope', `with (scope) { return (${expr}); }`)(proxy));
}

function createCampaignRig({ room = 'crossover', pathname = '/campaigns/42', fetchImpl }) {
  return instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('folders').code,
    factoryExpr: `foldersApp('42', '${room}')`,
    pathname,
    fetchImpl
  });
}

describe('28. Stage 2 Campaign Studio — SSR Budget, Route Alias, Hygiene & Alpine Bindings', () => {
  it('stays strictly under 215 KiB across all 5 SSR variants, renders Promoted Ads beside Newborn Inbox, and serves /campaigns/:id/promoted-ads', async () => {
    const variants = [
      ['campaign-folders-ui (hub)', getCampaignFoldersPageHtml()],
      ['campaign-folders-ui (crossover)', getCampaignFoldersPageHtml('42', 'crossover')],
      ['campaign-folders-ui (taxonomy)', getCampaignFoldersPageHtml('42', 'taxonomy')],
      ['campaign-folders-ui (promoted)', getCampaignFoldersPageHtml('42', 'promoted')],
      ['campaign-folders-ui (settings)', getCampaignSettingsPageHtml('42')]
    ];

    assertPhase4BV5HtmlHygiene(variants);

    for (const [label, html] of variants) {
      const bytes = byteLengthUtf8(html);
      assert.ok(bytes < BYTE_BUDGETS.foldersHtmlMaxBytes, `${label} (${bytes} B) must remain < 215 KiB`);
      assert.equal(/[\u2713\u2714\u2705]/.test(html), false, `${label} must contain 0 literal checkmark glyphs`);
    }

    const overviewHtml = variants[1][1];
    const promotedHtml = variants[3][1];
    const settingsPageHtml = variants[4][1];
    const overviewTabIdx = promotedHtml.indexOf('href="/campaigns/42"');
    const promotedTabIdx = promotedHtml.indexOf('href="/campaigns/42/promoted-ads"');
    const keywordsTabIdx = promotedHtml.indexOf('href="/campaigns/42/keywords"');
    const taxonomyTabIdx = promotedHtml.indexOf('href="/campaigns/42/taxonomy"');
    assert.equal(promotedHtml.includes('href="/campaigns/42/inbox"'), false, 'Retired Newborn Inbox tab must be removed from Campaign header');
    assert.ok(overviewTabIdx > 0 && promotedTabIdx > overviewTabIdx && keywordsTabIdx > promotedTabIdx && taxonomyTabIdx > keywordsTabIdx,
      'Campaign header must order Overview -> Promoted Ads -> Keywords -> Taxonomy');
    assert.ok(promotedHtml.includes('#icon-megaphone'));
    assert.ok(promotedHtml.includes('Promoted Ads Archive'));
    assert.ok(promotedHtml.includes('ad.creative_key || ad.ad_identity_key'), 'Promoted Ads rows must key on creative_key || ad_identity_key');
    assert.ok(promotedHtml.includes('getPromotedMatchedKeywords(ad)'), 'Promoted Ads must render all ad.matched_keywords chips');
    assert.equal(promotedHtml.includes('Periodic Re-Hunt Cadence'), false, 'Kernel 3 separates Settings room from Overview/Promoted');
    assert.ok(settingsPageHtml.includes('Periodic Re-Hunt Cadence'));
    assert.equal(settingsPageHtml.includes('Auto-Track SERP Creators'), false, 'Pure 3-switch Campaign Settings removes duplicate Auto-Track SERP Creators override');
    assert.ok(promotedHtml.includes('Hunt Newborn Now'));
    assert.ok(settingsPageHtml.includes('Run Fleet Audit'));
    const settingsHtml = getFoldersSettingsViewHtml();
    assert.ok(settingsHtml.includes('max="50"') && settingsHtml.includes('Top 50'), 'Settings SERP Top-N slider must cap at 50');
    assert.equal(settingsHtml.includes('max="100"') || settingsHtml.includes('Top 100'), false, 'Settings must remove legacy Top 100 ceiling');
    assert.equal(settingsHtml.includes('Visual Taxonomy coverage ONLY'), false, 'Pure 3-switch Campaign Settings removes duplicate Taxonomy controls');
    assert.equal(overviewHtml.includes('tracked_only_pins_count') || promotedHtml.includes('tracked_only_pins_count') || settingsPageHtml.includes('tracked_only_pins_count'), false, '0 tracked_only_pins_count strings allowed in Campaign SSR');
    assert.equal(getClientJsAsset('folders').code.includes('tracked_only_pins_count'), false, '0 tracked_only_pins_count strings allowed in folders client bundle');
    assert.equal((promotedHtml.match(/triggerNewbornHuntNow\(/g) || []).length, 1, 'Duplicate Hunt Newborn Now button inside Settings must be removed');
    assert.equal(settingsHtml.includes('confirmDeleteFolder'), false, 'Duplicate Delete Campaign button inside Settings must be removed');
    assert.equal(settingsHtml.includes('triggerNewbornHuntNow'), false, 'Duplicate Hunt Newborn Now button inside Settings must be removed');
    assert.equal(settingsHtml.includes('activeFolder.items') || settingsHtml.includes('activeFolder?.items'), false, 'Room 5 Settings must consume lazy pruneKeywords instead of removed activeFolder.items');
    assert.ok(settingsHtml.includes('pruneKeywords'), 'Room 5 Settings must bind lazy slim pruneKeywords');
    assert.equal(promotedHtml.includes('copyPinBlueprint'), false, 'Blueprint button must be retired across Campaigns UI');
    assert.equal(promotedHtml.includes('syncTopNSerpPins'), false, 'Organic SERP Top-N cloning button must be retired');

    const rig = createCampaignRig({ room: 'promoted', pathname: '/campaigns/42/promoted-ads' });
    for (const [label, html] of variants.slice(1)) {
      assertAlpineTemplateBindings({ html, appInstance: rig.appInstance, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label });
    }
    const fastify = makeTestApp();
    try {
      for (const url of ['/campaigns/42/promoted-ads', '/campaigns/42/promoted']) {
        const res = await fastify.inject({ method: 'GET', url, headers: { 'x-api-key': TEST_API_KEY } });
        assert.equal(res.statusCode, 200, `GET ${url} must return 200`);
        assert.match(String(res.headers['content-type'] || ''), /text\/html/i);
        assert.ok(res.body.includes("foldersApp('42', 'promoted')") && res.body.includes('Promoted Ads Archive'));
      }
    } finally { await fastify.close(); }
  });
});

describe('28. Stage 2 Campaign Studio — Promoted Ads Tab & Safe Outbound Rendering', () => {
  it('fetches GET /api/folders/:id/promoted-ads, filters by search/domain/keyword/activeOnly, sorts, and blocks unsafe URLs', async () => {
    const calls = [];
    const promotedFixture = [
      {
        creative_key: 'pin:900100200300', keyword_id: 101, keyword: 'high protein dinner',
        matched_keywords: ['high protein dinner', 'keto bowl'],
        ad_identity_key: '900100200300', pin_id: '900100200300', has_dossier: true,
        last_auth_slot: 2, last_guest_slot: 4, best_slot: 2, ad_seen_count: 7, is_active_latest: true,
        advertiser_name: 'Acme Kitchen', promoter_username: 'acmekitchen', ad_match_reason: 'Promoted Ad',
        title: 'Protein Bowls', domain: 'acmekitchen.com', clean_domain: 'acmekitchen.com',
        destination_url: 'https://acmekitchen.com/bowls', image_url: 'https://i.pinimg.com/736x/aa/bb/cc/ad1.jpg',
        first_seen_at: '2026-12-01T00:00:00Z', last_seen_at: '2026-12-07T00:00:00Z'
      },
      {
        creative_key: 'sig:0123456789abcdef0123456789abcdef', keyword_id: 102, keyword: 'easy meal prep',
        matched_keywords: ['easy meal prep'],
        ad_identity_key: 'sig:0123456789abcdef0123456789abcdef', pin_id: null, has_dossier: false,
        last_auth_slot: null, last_guest_slot: 1, best_slot: 1, ad_seen_count: 2, is_active_latest: false,
        advertiser_name: 'PrepBox', promoter_username: 'prepbox', ad_match_reason: 'Sponsored Pin',
        title: 'Meal Prep Containers', domain: 'prepbox.io', clean_domain: 'prepbox.io',
        destination_url: 'javascript:alert(1)', image_url: 'javascript:alert(1)',
        first_seen_at: '2026-11-28T00:00:00Z', last_seen_at: '2026-12-02T00:00:00Z'
      }
    ];

    const rig = createCampaignRig({
      room: 'promoted-ads',
      pathname: '/campaigns/42/promoted-ads',
      fetchImpl: async (url) => {
        const u = String(url);
        calls.push(u);
        if (u.includes('/api/folders/42/promoted-ads')) {
          const activeOnly = u.includes('active_only=true');
          const list = activeOnly ? promotedFixture.filter((a) => a.is_active_latest) : promotedFixture;
          return makeJsonRes({
            success: true, folder_id: 42, total: list.length, active_count: 1,
            unique_advertisers: activeOnly ? 1 : 2, keywords_with_ads: activeOnly ? 1 : 2, promoted_pins: list
          });
        }
        if (u === '/api/folders/42') {
          return makeJsonRes({ success: true, folder: { id: 42, name: 'Protein Hub', newborn_inbox_count: 14, promoted_ads_count: 2 } });
        }
        if (u.includes('/api/folders?lite=true')) return makeJsonRes({ success: true, folders: [{ id: 42, name: 'Protein Hub' }] });
        return makeJsonRes({ success: true, settings: { default_serp_top_n: 25, default_newborn_cadence_days: 10, auto_track_serp_creators: true } });
      }
    });
    const app = rig.appInstance;
    app.$watch = () => {};

    assert.equal(app.currentRoom, 'promoted', 'promoted-ads alias must normalize to promoted');
    assert.equal(app.promotedAdsTotal, null, 'promotedAdsTotal must initialize to null until loaded');

    await app.init();
    assert.equal(calls.some((u) => u.includes('/api/folders/42/promoted-ads?page=1&page_size=10')), true);
    assert.equal(calls.some((u) => u.includes('limit=200')), false, 'Promoted Ads must retire LIMIT 200 cap');
    assert.equal(calls.some((u) => u.includes('/crossover')), false, 'Promoted room must not run heavy crossover fetch');
    assert.equal(app.promotedAdsTotal, 2);
    assert.equal(app.promotedAdsActiveCount, 1);
    assert.equal(app.promotedAdsUniqueAdvertisers, 2);
    assert.equal(app.promotedAdsKeywordsWithAds, 2);
    assert.deepEqual(Array.from(app.getPromotedDomainOptions()), ['acmekitchen.com', 'prepbox.io']);
    assert.deepEqual(Array.from(app.getPromotedKeywordOptions()), ['easy meal prep', 'high protein dinner', 'keto bowl']);
    assert.deepEqual(Array.from(app.getPromotedMatchedKeywords(promotedFixture[0])), ['high protein dinner', 'keto bowl']);
    assert.deepEqual([app.isPromotedDossier(promotedFixture[0]), app.getPromotedHref(promotedFixture[0])], [true, '/pin/900100200300?folder_id=42']);
    assert.deepEqual([app.isPromotedDossier({ has_dossier: false, pin_id: '900100200300' }), app.getPromotedHref({ has_dossier: false, pin_id: '900100200300' }), app.getPromotedHref(promotedFixture[1])], [false, 'https://www.pinterest.com/pin/900100200300/', '#']);

    app.promotedAdsFilter.keyword = 'keto bowl';
    assert.deepEqual(Array.from(app.getFilteredPromotedAds(), (a) => a.creative_key), ['pin:900100200300']);
    app.promotedAdsFilter.keyword = 'all';
    app.promotedAdsFilter.domain = 'acmekitchen.com';
    assert.deepEqual(Array.from(app.getFilteredPromotedAds(), (a) => a.ad_identity_key), ['900100200300']);
    app.promotedAdsFilter.domain = 'all';
    app.promotedAdsFilter.q = 'prepbox';
    assert.deepEqual(Array.from(app.getFilteredPromotedAds(), (a) => a.ad_identity_key), ['sig:0123456789abcdef0123456789abcdef']);

    app.promotedAdsFilter.q = '';
    app.promotedAdsFilter.sort = 'slot_asc';
    assert.equal(app.getFilteredPromotedAds()[0].best_slot, 1);

    app.promotedAdsFilter.activeOnly = true;
    await app.loadPromotedAds(true);
    assert.equal(calls.some((u) => u.includes('/api/folders/42/promoted-ads?page=1&page_size=10') && u.includes('active_only=true')), true);
    assert.equal(app.promotedAds.length, 1);
    assert.equal(app.promotedAdsTotal, 2, 'Toggling active_only must not overwrite overall promotedAdsTotal badge');

    assert.equal(app.safeUrl('https://acmekitchen.com/bowls'), 'https://acmekitchen.com/bowls');
    assert.equal(app.safeUrl('javascript:alert(1)'), '#');
    assert.equal(app.safeImg('javascript:alert(1)'), '');
  });
});

describe('28. Stage 2 Campaign Studio — Canonical ?scope=newborn Parity, Lightweight Badges & Atomic Dismiss', () => {
  it('honors canonical ?scope=newborn on Overview, uses lightweight taxonomy count (0 background /taxonomy fetch), and hides Remove on active organic SERP pins', async () => {
    const reqUrls = [];
    const sharedFetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      reqUrls.push(`${method} ${u}`);
      if (u === '/api/folders/42') return makeJsonRes({ success: true, folder: { id: 42, name: 'Campaign 42', promoted_ads_count: 6, taxonomy_terms_count: 145, pin_graph_seeds_count: 4 } });
      if (u.includes('/api/folders?lite=true')) return makeJsonRes({ success: true, folders: [{ id: 42, name: 'Campaign 42', pin_graph_seeds_count: 4 }] });
      if (u.includes('/api/folders/42/promoted-ads')) return makeJsonRes({ success: true, total: 6, active_count: 3, unique_advertisers: 2, keywords_with_ads: 2, promoted_pins: [] });
      if (u.includes('/crossover')) {
        return makeJsonRes({
          success: true,
          crossover: {
            _crossover_schema_v: 10,
            folder: { id: 42, name: 'Campaign 42', promoted_ads_count: 6, taxonomy_terms_count: 145, pin_graph_seeds_count: 4 },
            summary: { total_unique_pins: 10, pin_graph_seeds_count: 4 },
            pagination: { page: 1, page_size: 25, total: 10, total_filtered: 10, total_pages: 1, has_prev: false, has_next: false },
            all_pins: []
          }
        });
      }
      return makeJsonRes({ success: true, settings: { default_serp_top_n: 25, default_newborn_cadence_days: 10, auto_track_serp_creators: true } });
    };

    const overviewReqUrls = [];
    for (const [room, pathname] of [
      ['settings', '/campaigns/42/settings'],
      ['crossover', '/campaigns/42'],
      ['promoted', '/campaigns/42/promoted-ads']
    ]) {
      const startLen = reqUrls.length;
      const rig = createCampaignRig({ room, pathname, fetchImpl: sharedFetch });
      const app = rig.appInstance;
      app.$watch = () => {};
      await app.init();
      if (room === 'crossover') {
        overviewReqUrls.push(...reqUrls.slice(startLen));
        assert.equal(app.getPinGraphSeedsBadgeCount(), 4, 'Collapsed Pin Graph Seeds badge must display unified count before drawer opens');
      }
      await app.loadFolders();
      const html = getCampaignFoldersPageHtml('42', room);
      assert.equal(evalHeaderBadgeExpr(html, '/promoted-ads', app), '6', `[${room}] Promoted Ads badge must display 6`);
      assert.equal(evalHeaderBadgeExpr(html, '/taxonomy', app), '145', `[${room}] Taxonomy badge must display lightweight 145`);
    }
    assert.equal(overviewReqUrls.length, 1, `Campaign Overview boot must execute exactly 1 request (got ${JSON.stringify(overviewReqUrls)})`);
    assert.ok(overviewReqUrls[0].includes('/api/folders/42/crossover'), 'Single Overview boot request must be /crossover');
    assert.equal(overviewReqUrls.some((r) => r.includes('/keywords?fields=slim')), false, 'Overview boot must NOT fire lazy settings /keywords?fields=slim');
    assert.equal(reqUrls.some((r) => r.includes('/api/folders/42/keywords?fields=slim')), true, 'Settings room boot must lazily fetch /api/folders/:id/keywords?fields=slim');
    assert.equal(reqUrls.some((r) => r.includes('/api/folders/42/tracked-pins')), false, 'Overview boot must NOT fire eager /tracked-pins request');
    assert.equal(reqUrls.some((r) => r.includes('/api/folders/42/pin-graph-seeds')), false, 'Overview boot must NOT fire eager /pin-graph-seeds request');
    assert.equal(reqUrls.some((r) => r.includes('/api/folders/42/taxonomy')), false, 'Overview/Settings/Promoted boot must NEVER fire background /taxonomy request');

    const nbRig = createCampaignRig({ room: 'crossover', pathname: '/campaigns/42?scope=newborn', fetchImpl: sharedFetch });
    const nbApp = nbRig.appInstance;
    nbApp.$watch = () => {};
    await nbApp.init();
    assert.equal(nbApp.currentRoom, 'crossover');
    assert.equal(nbApp.scopeFilter, 'newborn_only', '?scope=newborn must activate newborn_only filter on Campaign Overview');

    const defaultOverviewRig = createCampaignRig({ room: 'crossover', pathname: '/campaigns/42', fetchImpl: sharedFetch });
    assert.equal(defaultOverviewRig.appInstance.currentRoom, 'crossover', 'Default Overview room must boot in crossover');
    assert.equal(defaultOverviewRig.appInstance.scopeFilter, 'all', 'Bare Overview without ?scope=newborn must default to all scope');

    assert.deepEqual([nbApp.canRemoveCampaignPin({ pin_id: '101', has_active_rank: true, is_tracked_pin: true, is_newborn_tracked: true }), nbApp.canRemoveCampaignPin({ pin_id: '102', has_active_rank: false, is_newborn_tracked: true }), nbApp.canRemoveCampaignPin({ pin_id: '103', has_active_rank: false, tracked_sources: ['related'] })], [false, true, true]);
    assert.deepEqual(Array.from(nbApp.getPinSurfaceBadges({ surfaces: ['active_serp', 'displaced_vault', 'newborn', 'related', 'tracked'] }), (b) => b.key), ['active_serp', 'displaced_vault', 'newborn', 'related', 'tracked']);
    assert.deepEqual([nbApp.isLinklessVacuumDomain('uploaded by user'), nbApp.isLinklessVacuumDomain('example.com'), nbApp.pageSize], [true, false, 10]);
    nbApp.pruneKeywords = [{ id: 1, keyword: 'keto bowl', pin_count: 14 }, { id: 2, keyword: 'meal prep', pin_count: 7 }];
    assert.deepEqual(Array.from(nbApp.getCampaignKeywordOptions(), (o) => ({ keyword: o.keyword, pin_count: o.pin_count })), [{ keyword: 'keto bowl', pin_count: 14 }, { keyword: 'meal prep', pin_count: 7 }]);
  });
});

describe('28. Stage 2 Campaign Studio — 10d Cadence Selector, Default 25 Top-N & auto_track_serp_creators', () => {
  it('defaults Top-N to 25, inherits workspace cadence & auto-track, and persists explicit overrides and resets via PATCH /api/folders/:id', async () => {
    const patches = [];
    const rig = createCampaignRig({
      room: 'settings',
      pathname: '/campaigns/42/settings',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        if (u === '/api/workspaces/settings') {
          return makeJsonRes({
            success: true,
            settings: {
              default_serp_top_n: 25, default_newborn_cadence_days: 10, auto_track_serp_creators: false,
              pin_graph_rules: { min_repins: 200, max_pages: 20 }
            }
          });
        }
        if (u === '/api/folders/42/keywords?fields=slim' && method === 'GET') {
          return makeJsonRes({ success: true, folder_id: 42, fields: 'slim', total: 2, keywords: [{ id: 101, keyword: 'keto dinner', pin_count: 18 }, { id: 102, keyword: 'protein bowls', pin_count: 9 }] });
        }
        if (u === '/api/folders/42' && method === 'GET') {
          return makeJsonRes({
            success: true,
            folder: {
              id: 42, name: 'Keto Dinner', description: 'Campaign', color: '#475569',
              serp_top_n: null, effective_serp_top_n: 25, serp_crawl_enabled: true,
              newborn_crawl_enabled: true, velocity_tracking_enabled: true,
              newborn_cadence_days: null, effective_newborn_cadence_days: 10,
              newborn_last_hunted_at: '2026-12-01T10:00:00Z', newborn_next_hunt_at: '2026-12-11T10:00:00Z',
              auto_track_serp_creators: null, newborn_inbox_count: 9, pin_graph_rules: {}
            }
          });
        }
        if (u === '/api/folders/42' && method === 'PATCH') {
          patches.push(body);
          return makeJsonRes({
            success: true,
            folder: {
              id: 42, ...body, effective_serp_top_n: body.serp_top_n ?? 25,
              effective_newborn_cadence_days: body.newborn_cadence_days ?? 10, newborn_inbox_count: 9, pin_graph_rules: {}
            }
          });
        }
        return makeJsonRes({ success: true, folders: [{ id: 42, name: 'Keto Dinner' }] });
      }
    });
    const app = rig.appInstance;
    app.$watch = () => {};

    assert.deepEqual([app.workspaceSettingsDefaults.default_serp_top_n, app.folderSettings.serp_top_n, app.workspaceSettingsDefaults.default_newborn_cadence_days], [25, 25, 10]);
    assert.deepEqual([app.trackedPinsSummary, app.trackedPinsSourceFilter, app.trackedPinsLoading, app.openTaxonomyPairsTab, app.sendCreatorToWatchlist, app.setAutoTrackSerpCreatorsMode], [undefined, undefined, undefined, undefined, undefined, undefined]);

    await app.init();
    assert.deepEqual(Array.from(app.pruneKeywords, (k) => ({ id: k.id, keyword: k.keyword, pin_count: k.pin_count })), [{ id: 101, keyword: 'keto dinner', pin_count: 18 }, { id: 102, keyword: 'protein bowls', pin_count: 9 }]);
    assert.equal(app.getEffectiveSerpTopN(), 25);
    assert.equal(app.isNewbornCadenceInherited(), true);
    assert.equal(app.getEffectiveNewbornCadenceDays(), 10);
    assert.equal(app.formatCadenceLabel(10), 'Every 10d');
    assert.equal(app.hasUnsavedSettingsChanges(), false);
    assert.notEqual(app.formatScheduleTimestamp(app.activeFolder.newborn_last_hunted_at), 'Never');

    app.folderSettings.newborn_cadence_mode = '0';
    assert.equal(app.isNewbornCadenceInherited(), false, 'Explicit 0 (Once) must not be treated as inherited');
    assert.equal(app.getEffectiveNewbornCadenceDays(), 0);
    assert.equal(app.formatCadenceLabel(0), 'Once only');
    assert.equal(app.hasUnsavedSettingsChanges(), true);

    await app.saveFolderSettings(false);
    assert.equal(patches[0].newborn_cadence_days, 0);
    assert.equal(patches[0].reset_newborn_cadence_days, false);
    assert.equal('auto_track_serp_creators' in patches[0], false);
    assert.equal(app.folderSettings.newborn_cadence_mode, '0', 'Re-sync after PATCH must preserve explicit 0');

    app.folderSettings.newborn_cadence_mode = '14';
    await app.saveFolderSettings(false);
    assert.equal(patches[1].newborn_cadence_days, 14);
    assert.equal(patches[1].reset_newborn_cadence_days, false);

    app.resetNewbornCadenceToWorkspace();
    assert.equal(app.isNewbornCadenceInherited(), true);
    await app.saveFolderSettings(false);
    assert.deepEqual([patches[2].newborn_cadence_days, patches[2].reset_newborn_cadence_days], [null, true]);

    app.serpTopNInherited = false;
    app.folderSettings.serp_top_n = 100;
    assert.equal(app.getEffectiveSerpTopN(), 50, 'Explicit serp_top_n > 50 must clamp to 50');
    await app.saveFolderSettings(false);
    assert.equal(patches[3].serp_top_n, 50, 'PATCH serp_top_n must clamp to 50');
  });
});

describe('28. Stage 2 Campaign Studio — Manual Hunt Newborn Now Trigger', () => {
  it('POSTs /api/folders/:id/newborn-hunt and handles 202 queued, 409 paused/disabled, and 503 missing automation credentials cleanly', async () => {
    let mode = '202';
    const postCalls = [];
    const toasts = [];
    const rig = createCampaignRig({
      room: 'crossover',
      pathname: '/campaigns/42?scope=newborn',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        if (u === '/api/folders/42/newborn-hunt' && method === 'POST') {
          postCalls.push({ url: u, method });
          if (mode === '202') return makeJsonRes({ success: true, ok: true, run_id: 901, folder_id: 42, keywords_count: 8 }, 202);
          if (mode === '409') {
            return makeJsonRes({ success: false, error: 'CAMPAIGN_NEWBORN_CRAWL_DISABLED', message: 'Newborn discovery crawling is disabled for campaign folder 42.' }, 409);
          }
          return makeJsonRes({ success: false, error: 'GITHUB_TOKEN_MISSING', message: 'Missing workflow credentials' }, 503);
        }
        if (u === '/api/folders/42') return makeJsonRes({ success: true, folder: { id: 42, name: 'Test', newborn_inbox_count: 5 } });
        return makeJsonRes({ success: true, total: 0, counts: { discovered: 5, watchlist: 0, promoted: 0, discarded: 0 }, items: [] });
      }
    });
    const app = rig.appInstance;
    app.showToast = (msg, type) => toasts.push({ msg, type });

    await app.triggerNewbornHuntNow();
    assert.equal(postCalls.length, 1);
    assert.equal(app.newbornHuntDispatching, false);
    assert.ok(toasts.some((t) => t.type === 'success' && /8 keyword\(s\)/.test(t.msg) && /Run #901/.test(t.msg)));

    toasts.length = 0;
    mode = '409';
    await app.triggerNewbornHuntNow();
    assert.equal(app.newbornHuntDispatching, false);
    assert.ok(toasts.some((t) => t.type === 'error' && /disabled/i.test(t.msg)));

    toasts.length = 0;
    mode = '503';
    await app.triggerNewbornHuntNow();
    assert.equal(app.newbornHuntDispatching, false);
    const err503 = toasts.find((t) => t.type === 'error');
    assert.ok(err503 && /automation credentials/i.test(err503.msg));
    assert.equal(/GITHUB_TOKEN/.test(err503.msg), false, 'User-facing toast must not leak raw env var names');
  });
});

describe('28. Stage 2 Campaign Studio — Atomic Tracked/Newborn Dismiss & Vault Summary Parity', () => {
  it('blocks unowned cross-tenant dismiss writes, persists folder-scoped campaign_dismissed_pins without global discard, and updates client vault/summary counts', async () => {
    const runDismiss = async ({ deactivatedRows = [], cdpRows = [], sourceType = null, pinId = '9000000001' }) => {
      const queries = [];
      const sql = createMockSql((q) => {
        queries.push(q);
        if (/FROM keyword_folders/i.test(q)) return [{ id: 42, workspace_id: 1, name: 'Test' }];
        if (/UPDATE campaign_tracked_pins/i.test(q)) return deactivatedRows;
        if (/INSERT INTO public\.campaign_dismissed_pins/i.test(q)) return cdpRows;
        return [];
      });
      return { res: await removeCampaignTrackedPin(sql, { folderId: 42, workspaceId: 1, pinId, sourceType }), queries };
    };
    const unowned = await runDismiss({ deactivatedRows: [], cdpRows: [], pinId: '9990001110' });
    assert.deepEqual([unowned.res.removed, unowned.res.discarded_newborn, unowned.res.folder_scoped_dismiss], [0, false, false]);
    assert.equal(unowned.queries.some((q) => /INSERT INTO workspace_newborn_pins|UPDATE workspace_newborn_pins|dismissed_folder_ids|workspace_watchlist|stage\s*=\s*'discarded'/i.test(q)), false);
    assert.ok(unowned.queries.some((q) => /INSERT INTO public\.campaign_dismissed_pins/i.test(q) && /workspace_newborn_pins wnp/i.test(q)));
    const rel = await runDismiss({ deactivatedRows: [{ pin_id: '9000000002', source_type: 'related' }], cdpRows: [{ pin_id: '9000000002' }], sourceType: 'related', pinId: '9000000002' });
    assert.deepEqual([rel.res.removed, rel.res.folder_scoped_dismiss, rel.res.discarded_newborn], [1, true, false]);
    assert.equal(rel.queries.some((q) => /INSERT INTO workspace_newborn_pins|UPDATE workspace_newborn_pins|dismissed_folder_ids|workspace_watchlist|stage\s*=\s*'discarded'/i.test(q)), false);
    const ownedNb = await runDismiss({ deactivatedRows: [], cdpRows: [{ pin_id: '9000000003' }], pinId: '9000000003' });
    assert.deepEqual([ownedNb.res.removed, ownedNb.res.folder_scoped_dismiss, ownedNb.res.discarded_newborn], [1, true, false]);
    assert.equal(ownedNb.queries.some((q) => /INSERT INTO workspace_newborn_pins|UPDATE workspace_newborn_pins|dismissed_folder_ids|stage\s*=\s*'discarded'/i.test(q)), false);
    const fetchedUrls = [];
    let deleteStep = 0;
    const mkVaultPin = () => ({ pin_id: '101', has_active_rank: false, has_vault_rank: true, is_tracked_pin: false, is_newborn_tracked: false, tracked_sources: [], provenance_sources: ['vault'], can_remove_tracked: false, overlap_count: 1 });
    const mkRelPin = () => ({ pin_id: '102', has_active_rank: false, has_vault_rank: false, is_tracked_pin: true, is_newborn_tracked: false, tracked_sources: ['related'], provenance_sources: ['related'], can_remove_tracked: true, overlap_count: 0 });
    const rig = createCampaignRig({
      room: 'crossover', pathname: '/campaigns/42',
      fetchImpl: async (url, opts = {}) => {
        const method = String(opts.method || 'GET').toUpperCase();
        fetchedUrls.push(`${method} ${url}`);
        if (method === 'DELETE') { deleteStep += 1; return makeJsonRes({ success: true, removed: 1, discarded_newborn: deleteStep === 1 }); }
        if (String(url).includes('/crossover')) {
          const allPins = deleteStep >= 2 ? [mkVaultPin()] : [mkVaultPin(), mkRelPin()];
          return makeJsonRes({
            success: true,
            crossover: {
              _crossover_schema_v: 10, all_pins: allPins,
              summary: { total_unique_pins: allPins.length, active_pins_count: 0, vault_pins_count: 1, newborn_pins_count: 0, related_pins_count: deleteStep >= 2 ? 0 : 1 },
              pagination: { page: 1, page_size: 10, total: allPins.length, total_filtered: allPins.length, total_pages: 1, has_prev: false, has_next: false }
            }
          });
        }
        return makeJsonRes({ success: true, items: [], total: 0 });
      }
    });
    const emittedEvents = [];
    rig.win.dispatchEvent = (ev) => emittedEvents.push(ev);
    const app = rig.appInstance;
    app.showToast = () => {};
    app.selectedStudioPinIds = ['101', '102'];
    app.crossoverData = { all_pins: [{ ...mkVaultPin(), is_tracked_pin: true, is_newborn_tracked: true, tracked_sources: ['newborn'], provenance_sources: ['vault', 'newborn'], can_remove_tracked: true }, mkRelPin()], summary: { total_unique_pins: 2, active_pins_count: 0, vault_pins_count: 1, newborn_pins_count: 1, related_pins_count: 1 } };
    await app.removeTrackedPin('101');
    assert.ok(fetchedUrls.some((u) => u.startsWith('GET /api/folders/42/crossover?')), 'removeTrackedPin must reload server-paginated /crossover');
    assert.deepEqual([Array.from(app.selectedStudioPinIds), app.crossoverData.all_pins.length], [['102'], 2]);
    const kept = app.crossoverData.all_pins.find((p) => p.pin_id === '101');
    assert.deepEqual([kept.is_tracked_pin, kept.is_newborn_tracked, kept.can_remove_tracked, Array.from(kept.tracked_sources), Array.from(kept.provenance_sources)], [false, false, false, [], ['vault']]);
    assert.deepEqual([app.crossoverData.summary.vault_pins_count, app.crossoverData.summary.newborn_pins_count, app.crossoverData.summary.related_pins_count], [1, 0, 1]);
    assert.ok(emittedEvents.some((e) => e.type === 'pae:campaign-counts-updated' && String(e.detail?.folder_id) === '42' && e.detail?.header_counts?.unique_pins_count === 2));
    await app.removeTrackedPin('102');
    assert.deepEqual([app.crossoverData.all_pins.length, app.crossoverData.summary.total_unique_pins, app.crossoverData.summary.related_pins_count, app.totalFilteredPins()], [1, 1, 0, 1]);
    assert.ok(emittedEvents.some((e) => e.type === 'pae:campaign-counts-updated' && String(e.detail?.folder_id) === '42' && e.detail?.header_counts?.unique_pins_count === 1));
  });
});
