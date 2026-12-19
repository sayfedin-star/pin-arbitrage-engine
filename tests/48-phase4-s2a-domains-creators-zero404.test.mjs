/**
 * tests/48-phase4-s2a-domains-creators-zero404.test.mjs
 *
 * Phase 4 Session 2A Workstream 4 Behavioral Regression Suite (`< 445 LOC`):
 * 1. Discovery-only Domain Intelligence (0 `competitor_board_pins`), stale rollup pruning + 0-pin watchlisted/pinned UNION, URL normalization
 * 2. Full deletion of `All Presets` / `Target Domains`, `Attack Plan` (`/api/domains/blueprint` -> 404), `Catalog Only` controls, & frozen `+ Watchlisted` icon fix
 * 3. Creator Studio `Total Catalog Saves` & `Total Catalog Repins` KPIs + schema serialization
 * 4. Platform-wide Zero-404 navigation across Creator Studio (`has_domain_dossier`, `has_dossier`), Watchlist (`pin_has_dossier`), and `Cmd+K`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildDomainAggregationCtes } from '../src/modules/domains/rollup-sql-builders.mjs';
import {
  listDomainsIntelligenceFast,
  refreshDomainIntelligenceRollup
} from '../src/modules/domains/rollup-leaderboard-service.mjs';
import { execComposedSql } from '../src/lib/sql-fragments.mjs';
import { getDomainDeepDossier } from '../src/modules/domains/dossier-blueprint-service.mjs';
import {
  buildWorkspaceExternalDomainsCteSql,
  queryDomainsWithDossierSet
} from '../src/modules/domains/enrichment-scope-sql.mjs';
import {
  queryIsDomainAllowedInWorkspace
} from '../src/routes/domains-helpers.mjs';
import { querySinglePassBreakoutRadar } from '../src/modules/pulse/pulse-single-pass-sql.mjs';
import {
  queryAutocompleteDomains,
  queryAutocompletePins
} from '../src/modules/search/autocomplete-queries.mjs';
import { getCompetitorDetail } from '../src/modules/creators/creator-detail-service.mjs';
import { listCompetitors } from '../src/modules/creators/competitors-crud.mjs';
import { getTopDestinationUrls } from '../src/modules/creators/creator-top-urls.mjs';
import { getTopDestinationUrlPins } from '../src/modules/creators/creator-top-url-pins.mjs';
import { listFolderCreators } from '../src/modules/keywords/folders-creators.mjs';
import { listFolderCreatorsWithDiscovery } from '../src/modules/keywords/folders-creators-discovery.mjs';
import { listWatchlist } from '../src/modules/workspaces/watchlist-service.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { getDashboardHtml } from '../src/ui/dashboard/index.mjs';
import { getWatchlistPageHtml } from '../src/ui/watchlist/index.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell, assertAlpineTemplateBindings } from './helpers/ui-shell-alpine-audit.mjs';

const WS_HEADERS = (wid) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid) });

function flattenSqlFrag(frag) {
  let sqlText = '';
  let flatVals = [];
  execComposedSql((strings, ...values) => {
    sqlText = strings.join('?');
    flatVals = values;
    return [];
  }, ['', ''], frag);
  return { sqlText, flatVals };
}

describe('48.1 Discovery-Only Domain Intelligence, Stale Rollup Pruning & URL Normalization', () => {
  it('purges competitor_board_pins across all domain/pulse/autocomplete queries while keeping watchlisted/pinned 0-pin domains', async () => {
    // 1. Rollup scope (workspace-wide + folder-scoped) & aggregation CTEs
    for (const opts of [
      { workspaceId: 2, fId: null, kId: null, referenceTime: '2026-05-01T00:00:00Z', forRollupRefresh: false },
      { workspaceId: 2, fId: 7, kId: null, referenceTime: '2026-05-01T00:00:00Z', forRollupRefresh: false },
      { workspaceId: 2, fId: null, kId: 12, referenceTime: '2026-05-01T00:00:00Z', forRollupRefresh: false },
      { workspaceId: 2, fId: null, kId: null, referenceTime: '2026-05-01T00:00:00Z', forRollupRefresh: true }
    ]) {
      const { sqlText } = flattenSqlFrag(buildDomainAggregationCtes(opts));
      assert.equal(/\bcompetitor_board_pins\b/i.test(sqlText), false, `CTE (fId=${opts.fId}, refresh=${opts.forRollupRefresh}) must exclude competitor_board_pins`);
      assert.equal(/\bis_catalog_pin\b/i.test(sqlText), false, `P0-1: CTE (fId=${opts.fId}, kId=${opts.kId}) must never reference removed is_catalog_pin column`);
      if (opts.kId === null) {
        assert.match(sqlText, /UNION ALL[\s\S]*0::int AS total_pins/i, 'Workspace/folder read & rollup refresh CTEs must UNION 0-pin explicit watchlisted/pinned domains');
      } else {
        assert.equal(/0::int AS total_pins/i.test(sqlText), false, 'Keyword-scoped CTE must NOT UNION 0-pin explicit rows');
      }
    }

    // 2. Enrichment scope CTEs (workspace + global)
    for (const wid of [2, null]) {
      const { sqlText } = flattenSqlFrag(buildWorkspaceExternalDomainsCteSql(wid));
      assert.equal(/\bcompetitor_board_pins\b/i.test(sqlText), false, `Enrichment scope (wid=${wid}) must exclude competitor_board_pins`);
    }

    // 3. Dossier master queries (workspace-wide + folder-scoped)
    for (const opts of [{ workspaceId: 2, fastPath: true }, { workspaceId: 2, folderId: 7, fastPath: true }]) {
      const dSql = createMockSql(() => []);
      await getDomainDeepDossier(dSql, 'athleticlift.com', opts);
      for (const call of dSql.calls) {
        assert.equal(/\bcompetitor_board_pins\b/i.test(call.sql), false, 'Domain Dossier must never query competitor_board_pins');
      }
    }

    // 4. domains-helpers membership probe (0 competitor_board_pins, retains watchlist & pinned domains)
    const allowSql = createMockSql(() => [{ domain: 'athleticlift.com' }]);
    await queryIsDomainAllowedInWorkspace(allowSql, 2, 'https://www.AthleticLift.com/plans?ref=1');
    for (const call of allowSql.calls) {
      assert.equal(/\bcompetitor_board_pins\b/i.test(call.sql), false, 'domains-helpers must exclude competitor_board_pins');
    }
    const probeCall = allowSql.calls.find((c) => /FROM eligible_domains/i.test(c.sql));
    assert.ok(probeCall && probeCall.values.some((v) => Array.isArray(v) && v.includes('athleticlift.com')), 'Membership probe must normalize full URL to bare host');
    assert.ok(probeCall.sql.includes('workspace_watchlist') && probeCall.sql.includes('folder_pinned_domains'));

    // 5. Pulse Radar & Autocomplete Domains
    const pulseSql = createMockSql(() => [{ active_domains_24h: 0 }]);
    await querySinglePassBreakoutRadar(pulseSql, { wid: 2, folderIdNum: null, windowParam: '24h' });
    const pulseSelect = pulseSql.calls.find((c) => !/SET LOCAL jit/i.test(c.sql));
    assert.ok(pulseSelect && pulseSelect.sql.includes('base_serp_and_tracked'), 'Pulse single-pass radar must define base_serp_and_tracked CTE');
    assert.equal(/\bcompetitor_board_pins\b/i.test(pulseSelect.sql), false, 'Pulse radar must exclude competitor_board_pins');

    const acSql = createMockSql(() => []);
    await queryAutocompleteDomains(acSql, { wid: 2, norm: { raw: 'ath', matchPattern: '%ath%', prefixPattern: 'ath%' }, lim: 5 });
    assert.equal(/\bcompetitor_board_pins\b/i.test(acSql.calls[0].sql), false, 'Autocomplete domains must exclude competitor_board_pins');

    // 6. Stale rollup pruning removes watchlist/pinned exemptions from `pruned` CTE while fast-path UNIONs 0-pin watchlisted domains
    const rollupSql = createMockSql((q) => (q.includes('INSERT INTO domain_intelligence_rollup') ? [{ domain: 'discovered.com' }] : []));
    await refreshDomainIntelligenceRollup(rollupSql, { workspaceId: 2 });
    const pruneCall = rollupSql.calls.find((c) => c.sql.includes('DELETE FROM domain_intelligence_rollup'));
    assert.ok(pruneCall, 'Must execute pruned CTE');
    const prunedSlice = pruneCall.sql.slice(pruneCall.sql.indexOf('pruned AS ('));
    assert.equal(prunedSlice.includes('folder_pinned_domains'), false, 'pruned CTE must NOT exempt stale folder_pinned_domains rows');
    assert.equal(prunedSlice.includes('workspace_watchlist'), false, 'pruned CTE must NOT exempt stale workspace_watchlist rows');

    const fastSql = createMockSql(() => [{ domain: 'athleticlift.com', total_pins: 0, total_filtered_domains: 1 }]);
    const fastRes = await listDomainsIntelligenceFast(fastSql, { workspaceId: 2, limit: 25, allowBackgroundRefresh: false });
    assert.equal(fastRes.domains[0].domain, 'athleticlift.com');
    assert.equal(fastRes.domains[0].total_pins, 0);
    assert.match(fastSql.calls[0].sql, /UNION ALL[\s\S]*0::int AS total_pins[\s\S]*workspace_watchlist ww/i);
    assert.equal(fastSql.calls.some((c) => /\bcompetitor_board_pins\b/i.test(c.sql)), false);
  });

  it('normalizes full URLs on GET /api/domains/dossier, returns 200 for watchlisted 0-pin domains, 404 for un-watchlisted, and 404 on retired /api/domains/blueprint', async () => {
    const sql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [{ id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }];
      }
      if (/\bAS allowed\b/i.test(q)) {
        return [{ allowed: vals.includes('watchlisted-zero.com') }];
      }
      if (/FROM eligible_domains/i.test(q)) {
        const cands = vals.find((v) => Array.isArray(v)) || [];
        return cands.includes('watchlisted-zero.com') ? [{ domain: 'watchlisted-zero.com' }] : [];
      }
      if (/FROM keyword_folders/i.test(q)) return [{ id: 7, workspace_id: 2 }];
      if (/FROM folder_pinned_domains/i.test(q)) return [{ dom: 'pinned-zero.com' }];
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      const watchRes = await app.inject({
        method: 'GET',
        url: '/api/domains/dossier?domain=' + encodeURIComponent('https://www.watchlisted-zero.com/guide?ref=pin'),
        headers: WS_HEADERS(2)
      });
      assert.equal(watchRes.statusCode, 200, 'Watchlisted 0-pin domain via full URL must return 200 OK');
      assert.equal(watchRes.json().domain, 'watchlisted-zero.com');
      assert.equal(watchRes.json().summary.total_pins, 0);

      const pinnedRes = await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=pinned-zero.com&folder_id=7', headers: WS_HEADERS(2) });
      assert.equal(pinnedRes.statusCode, 200, 'P1-4: 0-pin folder-pinned domain must return 200 OK in folder scope');
      const unpinnedRes = await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=unpinned-zero.com&folder_id=7', headers: WS_HEADERS(2) });
      assert.equal(unpinnedRes.statusCode, 404, 'P1-4: Unpinned 0-pin domain must still return 404 in folder scope');

      const unwatchRes = await app.inject({
        method: 'GET',
        url: '/api/domains/dossier?domain=' + encodeURIComponent('https://athleticlift.com'),
        headers: WS_HEADERS(2)
      });
      assert.equal(unwatchRes.statusCode, 404, 'Un-watchlisted un-discovered creator domain must return 404');

      const bpRes = await app.inject({
        method: 'GET',
        url: '/api/domains/blueprint?domain=watchlisted-zero.com',
        headers: WS_HEADERS(2)
      });
      assert.equal(bpRes.statusCode, 404, 'Retired GET /api/domains/blueprint must return 404');
    } finally {
      await app.close();
    }
  });
});

describe('48.2 Domains UI Deletions, Frozen + Watchlisted Icon Fix & ?search= Hydration', () => {
  it('deletes All Presets, Target Domains, Attack Plan, Catalog Only, fixes all :data-lucide bugs, and normalizes URLs & ?search= hydration', async () => {
    const domHtml = getDomainsPageHtml('https://www.athleticlift.com/articles/top?x=1');
    assert.ok(domHtml.includes("domainsApp('athleticlift.com')"), 'SSR must normalize full URL initialDomain to bare host');
    for (const forbidden of ['All Presets', 'Target Domains', 'Attack Plan', 'Catalog Only', 'setPreset', 'activePreset', 'openBlueprintModal', 'isBlueprintModalOpen', ':data-lucide=']) {
      assert.equal(domHtml.includes(forbidden), false, `Domains HTML must not contain "${forbidden}"`);
    }
    assert.equal(getDashboardHtml().includes(':data-lucide='), false, 'Creator Studio HTML must contain 0 dynamic :data-lucide bindings');
    assert.equal(getWatchlistPageHtml().includes(':data-lucide='), false, 'Watchlist HTML must contain 0 dynamic :data-lucide bindings');

    const domCode = getClientJsAsset('domains').code;
    for (const deadSym of ['setPreset', 'activePreset', 'openBlueprintModal', '/api/domains/blueprint']) {
      assert.equal(domCode.includes(deadSym), false, `Domains client JS must not contain "${deadSym}"`);
    }

    const requestedUrls = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: domCode,
      factoryExpr: 'domainsApp()',
      pathname: '/domains',
      search: '?search=athleticlift.com',
      fetchImpl: async (url) => {
        requestedUrls.push(String(url));
        return { ok: true, status: 200, json: async () => ({ success: true, domains: [], overview: {}, items: [], folders: [] }) };
      }
    });
    const app = rig.appInstance;
    app.$watch = () => {};
    app.$nextTick = (fn) => { if (typeof fn === 'function') fn(); };
    rig.win.location.search = '?search=athleticlift.com';
    app.init();
    assert.equal(app.searchQuery, 'athleticlift.com', 'init() must hydrate ?search= into searchQuery');
    assert.ok(requestedUrls.some((u) => u.includes('/api/domains?') && u.includes('search=athleticlift.com')));

    await app.openDossier('https://www.AthleticLift.com/post?a=1', false);
    assert.equal(app.dossierDomain, 'athleticlift.com', 'openDossier must normalize full URL to bare hostname');
    assert.ok(requestedUrls.some((u) => u.includes('/api/domains/dossier?domain=athleticlift.com')));
  });
});

describe('48.3 Creator Studio Total Catalog Saves & Repins KPIs + Zero-404 APIs', () => {
  it('exposes total_catalog_saves, total_catalog_repins, has_official_domain_dossier & has_domain_dossier across Creator APIs and renders KPIs cleanly', async () => {
    const detailSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles WHERE username =')) {
        return [{ id: 19, username: 'athleticlift', display_name: 'Athletic Lift', website_url: 'https://athleticlift.com', total_pins: 1131, _ws_has_full_sweep: true, _ws_watchlist_mode: 'full_sweep' }];
      }
      if (q.includes('AS domains_json')) {
        return [{
          resolved_primary_domain: 'athleticlift.com',
          total_catalog_pins: 1131,
          total_saves: 48200,
          total_repins: 12950,
          total_shares: 340,
          official_urls_count: 85,
          domains_json: [
            { domain: 'athleticlift.com', is_primary: true, pin_count: 1131, total_saves: 48200, daily_saves_velocity: 12.5, is_watchlisted: false },
            { domain: 'discovered-partner.com', is_primary: false, pin_count: 5, total_saves: 900, daily_saves_velocity: 2.0, is_watchlisted: false }
          ]
        }];
      }
      if (q.includes('WITH candidates AS')) {
        return [{ domain: 'discovered-partner.com' }];
      }
      return [];
    });

    const detail = await getCompetitorDetail(detailSql, 'athleticlift', { workspaceId: 2 });
    assert.equal(detail.engagement.total_repins, 12950);
    assert.equal(detail.engagement.total_catalog_saves, 48200);
    assert.equal(detail.engagement.total_catalog_repins, 12950);
    assert.equal(detail.profile.has_official_domain_dossier, false, 'Un-watchlisted un-discovered creator official domain must report false');
    assert.equal(detail.domains.find((d) => d.domain === 'athleticlift.com').has_domain_dossier, false);
    assert.equal(detail.domains.find((d) => d.domain === 'discovered-partner.com').has_domain_dossier, true);

    // Ensure queryDomainsWithDossierSet never references competitor_board_pins
    const dossierProbeCall = detailSql.calls.find((c) => c.sql.includes('WITH candidates AS'));
    assert.ok(dossierProbeCall);
    assert.equal(/\bcompetitor_board_pins\b/i.test(dossierProbeCall.sql), false);

    // Verify listCompetitors, listFolderCreators, listFolderCreatorsWithDiscovery, getTopDestinationUrls, getTopDestinationUrlPins
    const listSql = createMockSql((q) => {
      if (q.includes('WITH candidates AS')) return [{ domain: 'discovered.com' }];
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) return [{ id: 5, workspace_id: 2, name: 'Camp', metadata: {} }];
      if (q.includes('FROM competitor_profiles') && !q.includes('FROM competitor_profiles cp')) {
        return [{ id: 1, username: 'c_one', website_url: 'https://athleticlift.com', has_full_sweep: true }];
      }
      if (q.includes('FROM competitor_profiles cp') || q.includes('FROM folder_competitor_items fci') || q.includes('FROM folder_creators_serp fcs')) {
        return [
          { id: 1, competitor_id: 1, username: 'c_one', website_url: 'https://discovered.com', monthly_reach: 1000, profile_views: 5000, has_full_sweep: true },
          { id: 2, competitor_id: 2, username: 'c_two', website_url: 'https://athleticlift.com', monthly_reach: 1000, profile_views: 5000, has_full_sweep: true }
        ];
      }
      if (q.includes('FROM paged_urls pu')) {
        return [
          { clean_slug: '/workout', sample_url: 'https://athleticlift.com/workout', domain: 'athleticlift.com', pin_count: 10, total_saves: 400, total_repins: 90, is_domain_watchlisted: false, total_count: 2 },
          { clean_slug: '/guide', sample_url: 'https://discovered.com/guide', domain: 'discovered.com', pin_count: 2, total_saves: 120, total_repins: 10, is_domain_watchlisted: false, total_count: 2 }
        ];
      }
      if (q.includes('FROM gated_paged p')) {
        return [{ pin_id: '900111222333', title: 'Driving Pin', save_count: 100, total_count: 1 }];
      }
      return [];
    });

    const listed = await listCompetitors(listSql, { workspaceId: 2 });
    assert.equal(listed.find((c) => c.username === 'c_one').has_domain_dossier, true);
    assert.equal(listed.find((c) => c.username === 'c_two').has_domain_dossier, false);

    const fListed = await listFolderCreators(listSql, 5, { workspaceId: 2 });
    assert.equal(fListed.find((c) => c.username === 'c_one').has_domain_dossier, true);
    assert.equal(fListed.find((c) => c.username === 'c_two').has_domain_dossier, false);

    const fDisc = await listFolderCreatorsWithDiscovery(listSql, 5, { workspaceId: 2 });
    assert.equal(fDisc.creators.find((c) => c.username === 'c_one').has_domain_dossier, true);
    assert.equal(fDisc.creators.find((c) => c.username === 'c_two').has_domain_dossier, false);

    const topUrls = await getTopDestinationUrls(listSql, 1, { workspaceId: 2 });
    assert.equal(topUrls.urls.find((u) => u.domain === 'athleticlift.com').has_domain_dossier, false);
    assert.equal(topUrls.urls.find((u) => u.domain === 'discovered.com').has_domain_dossier, true);

    const urlPins = await getTopDestinationUrlPins(listSql, 1, { workspaceId: 2, slug: '/workout' });
    assert.equal(urlPins.pins[0].has_dossier, true);

    const directSet = await queryDomainsWithDossierSet(listSql, 2, ['https://www.discovered.com/x', 'athleticlift.com']);
    assert.equal(directSet.has('discovered.com'), true);
    assert.equal(directSet.has('athleticlift.com'), false);

    // Creator Studio HTML renders both KPIs and passes Alpine audit
    const dashHtml = getDashboardHtml();
    assert.ok(dashHtml.includes('Total Catalog Saves') && dashHtml.includes('Total Catalog Repins'));
    const dashRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('dashboard').code,
      factoryExpr: 'dashboardApp()',
      pathname: '/creators'
    });
    assertAlpineTemplateBindings({
      html: dashHtml,
      appInstance: dashRig.appInstance,
      win: dashRig.win,
      doc: dashRig.doc,
      storage: dashRig.storage,
      extraScopes: [dashRig.wsSwitcherApp, dashRig.cmdPaletteApp],
      label: 'dashboard-ui (phase4-s2a)'
    });

    // Creator Studio client zero-404 gating + P1-5 hydration & post-DELETE 404 prevention
    const dashApp = dashRig.appInstance;
    dashApp.activeCreatorDetail = {
      profile: { website_domain: 'athleticlift.com', is_official_domain_watchlisted: false, has_official_domain_dossier: false },
      domains: [{ domain: 'athleticlift.com', pin_count: 1131, is_watchlisted: false, has_domain_dossier: false }]
    };
    assert.equal(dashApp.hasOfficialDomainInStudio(), false, 'Un-watchlisted full-sweep domain must NOT link to /domains/athleticlift.com');
    dashApp._hydrateDomainWatchlistFromDetail({ profile: { website_domain: 'athleticlift.com', is_official_domain_watchlisted: true, has_official_domain_dossier: true }, domains: [{ domain: 'athleticlift.com', is_watchlisted: true, has_domain_dossier: true }] });
    assert.equal(dashApp.isDomainWatchlisted('athleticlift.com'), true, 'P1-5: official domain watchlist status must hydrate from creator detail');
    assert.equal(dashApp.hasOfficialDomainInStudio(), true, 'Watchlisting domain immediately unlocks Domain Studio link');
    dashApp.activeCreatorDetail.profile.has_official_domain_dossier = true;
    dashApp.activeCreatorDetail.domains[0].has_domain_dossier = true;
    dashRig.win.safeApiFetch = async () => new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    await dashApp.toggleDomainWatchlist('athleticlift.com');
    assert.equal(dashApp.isDomainWatchlisted('athleticlift.com'), false);
    assert.equal(dashApp.hasOfficialDomainInStudio(), false, 'P1-5: un-watchlisting 0-discovery-pin domain must clear stale /domains/:domain 404 link');
    assert.equal(dashApp.activeCreatorDetail.domains[0].has_domain_dossier, false);

    // Pin zero-404 gating in dashboard-client-router
    const opened = [];
    dashRig.win.open = (u, target, rel) => { opened.push({ u, target, rel }); };
    assert.equal(dashApp.getPinActionHref({ pin_id: '123456789012', has_dossier: true }), '/pin/123456789012');
    assert.equal(dashApp.getPinActionHref({ pin_id: '123456789012', has_dossier: false }), 'https://www.pinterest.com/pin/123456789012/');
    await dashApp.openPinPage({ pin_id: '123456789012', has_dossier: false });
    assert.equal(opened.length, 1);
    assert.equal(opened[0].u, 'https://www.pinterest.com/pin/123456789012/');
  });
});

describe('48.4 Watchlist & Cmd+K Zero-404 Navigation', () => {
  it('stamps has_dossier on Watchlist pins, gates Watchlist HTML links, and prevents blind Cmd+K /pin & /domains jumps', async () => {
    const wlSql = createMockSql((q) => {
      if (q.includes('pin_has_dossier')) {
        return [
          { id: 1, workspace_id: 2, entity_type: 'pin', entity_key: '111111111111', pin_has_dossier: true, pin_title: 'In DB', pin_related_count: 4, last_swept_at: '2026-05-01T00:00:00Z' },
          { id: 2, workspace_id: 2, entity_type: 'pin', entity_key: '222222222222', pin_has_dossier: false, pin_title: null, pin_related_count: 2, last_swept_at: '2026-05-01T00:00:00Z' },
          { id: 3, workspace_id: 2, entity_type: 'domain', entity_key: 'athleticlift.com' }
        ];
      }
      if (q.includes('GROUP BY entity_type')) {
        return [{ entity_type: 'pin', cnt: 2 }, { entity_type: 'domain', cnt: 1 }];
      }
      return [];
    });
    const wl = await listWatchlist(wlSql, { workspaceId: 2 });
    assert.equal(wl.items.find((i) => i.entity_key === '111111111111').has_dossier, true);
    assert.equal(wl.items.find((i) => i.entity_key === '222222222222').has_dossier, false);
    assert.equal(wl.items.find((i) => i.entity_key === 'athleticlift.com').has_domain_dossier, true);

    const wlHtml = getWatchlistPageHtml();
    assert.ok(wlHtml.includes('watchlistPinHref(item)') && wlHtml.includes('watchlistPinIsExternal(item)'), 'Watchlist UI must gate /pin/:id links via watchlistPinHref / watchlistPinIsExternal');
    const wlRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('watchlist').code,
      factoryExpr: 'window.watchlistApp()',
      pathname: '/watchlist'
    });
    assert.equal(wlRig.appInstance.watchlistPinHref({ entity_key: '111111111111', has_dossier: true }), '/pin/111111111111');
    assert.equal(wlRig.appInstance.watchlistPinHref({ entity_key: '222222222222', has_dossier: false }), 'https://www.pinterest.com/pin/222222222222/');
    assert.equal(wlRig.appInstance.watchlistPinIsExternal({ entity_key: '222222222222', has_dossier: false }), true);

    // Autocomplete pins exact numeric match SQL verification
    const pinAcSql = createMockSql(() => []);
    await queryAutocompletePins(pinAcSql, { wid: 2, norm: { raw: '1098245059167667976', matchPattern: '%1098245059167667976%', prefixPattern: '1098245059167667976%' }, lim: 5 });
    assert.ok(pinAcSql.calls[0].sql.includes('ump.pin_id =') && pinAcSql.calls[0].values.includes('1098245059167667976'));

    // Cmd+K zero-404 navigation for unmatched & matched Pin IDs and Hostnames
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: 'window.__noopCmd48 = () => ({});',
      factoryExpr: 'window.__noopCmd48()',
      pathname: '/radar'
    });
    const openedExternal = [];
    rig.win.open = (u, target, rel) => { openedExternal.push({ u, target, rel }); };
    const pal = rig.cmdPaletteApp;

    // Unmatched 18-digit pin -> external Pinterest URL (NEVER /pin/:id)
    pal.cmdQuery = '999888777666555444';
    pal.cmdResults = { keywords: [], creators: [], folders: [], domains: [], pins: [] };
    const unmatchedPinSec = pal.groupedCmdSections.find((s) => s.key === 'direct');
    assert.equal(unmatchedPinSec.items[0].url, 'https://www.pinterest.com/pin/999888777666555444/');
    pal.cmdActiveIndex = 0;
    pal.handleCmdSubmit();
    assert.equal(openedExternal.length, 1);
    assert.equal(openedExternal[0].u, 'https://www.pinterest.com/pin/999888777666555444/');

    // Matched 18-digit pin -> internal /pin/:id
    pal.cmdQuery = '1098245059167667976';
    pal.cmdResults = { keywords: [], creators: [], folders: [], domains: [], pins: [{ pin_id: '1098245059167667976', title: 'Owned', url: '/pin/1098245059167667976' }] };
    assert.equal(pal.groupedCmdSections.some((s) => s.key === 'direct'), false, 'Matched pin must not emit duplicate direct jump');
    assert.equal(pal.groupedCmdSections.find((s) => s.key === 'pins').items[0].url, '/pin/1098245059167667976');

    // Unmatched hostname -> /domains?search=<host> (NEVER /domains/<host>)
    pal.cmdQuery = 'https://www.athleticlift.com/guide';
    pal.cmdResults = { keywords: [], creators: [], folders: [], domains: [], pins: [] };
    const unmatchedDomSec = pal.groupedCmdSections.find((s) => s.key === 'direct');
    assert.equal(unmatchedDomSec.items[0].url, '/domains?search=athleticlift.com');
    pal.cmdActiveIndex = 0;
    pal.handleCmdSubmit();
    assert.equal(rig.win.location.href, '/domains?search=athleticlift.com');

    // Matched hostname -> /domains/<host>
    pal.cmdQuery = 'discovered.com';
    pal.cmdResults = { keywords: [], creators: [], folders: [], domains: [{ domain: 'discovered.com', total_pins: 4, total_saves: 500, url: '/domains/discovered.com' }], pins: [] };
    assert.equal(pal.groupedCmdSections.some((s) => s.key === 'direct'), false, 'Matched domain must not emit duplicate direct jump');
    assert.equal(pal.groupedCmdSections.find((s) => s.key === 'domains').items[0].url, '/domains/discovered.com');
  });
});
