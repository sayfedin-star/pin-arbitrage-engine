/**
 * tests/98-tracks236a-domains-overhaul.test.mjs
 *
 * Offline verification for WT2: Domains dark-mode canvas, Track 2 (5-col leaderboard,
 * loop retirement, elevated Export CSV, sample_accounts_meta diet, free-form numeric
 * thresholds + 400 validation), Track 3 (Dossier compaction, Refresh Facts, conditional
 * Pin to Campaign, Domain vs Owner watchlists, merged toolbar), Track 6a (test-isolated
 * fail-open self-healing rollup + 60s per-WS cooldown, direct RDAP map, bare<->www ads.txt),
 * and Live Verifier 5-column alignment. Zero `node:fs` reads; strictly < 460 LOC.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { DOMAINS_LIST_200_SCHEMA } from '../src/routes/schemas/domains-pulse-schema.mjs';
import { parseNumericThresholdFilters } from '../src/modules/domains/domain-velocity-sentinel.mjs';
import { buildModularFilterAndSortSql } from '../src/modules/domains/rollup-filter-format.mjs';
import { resolveDirectRdapEndpoint } from '../src/modules/domains/rdap-registry-map.mjs';
import { fetchAdsTxt } from '../src/modules/domains/ad-network-http.mjs';
import {
  resetRollupSelfHealCooldownForTest,
  maybeAutoDispatchDomainEnrichment
} from '../src/modules/domains/rollup-self-heal.mjs';
import { evaluateDomainsPageContract } from '../scripts/lib/verify-live-v6-evaluators.mjs';
import { invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const CMD_CODE = getClientJsAsset('command-palette').code;
const DOM_CODE = getClientJsAsset('domains').code;

const makeJsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

function flattenSqlFrag(frag) {
  let sqlText = '';
  const values = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.strings)) {
      for (let i = 0; i < node.strings.length; i++) {
        sqlText += node.strings[i];
        if (i < (node.values?.length || 0)) {
          const val = node.values[i];
          if (val && typeof val === 'object' && Array.isArray(val.strings)) walk(val);
          else { sqlText += '?'; values.push(val); }
        }
      }
    }
  };
  walk(frag);
  return { sqlText, values };
}

function makeDomainsRig({ factoryExpr = 'domainsApp()', pathname = '/domains', search = '', fetchImpl = null } = {}) {
  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: CMD_CODE,
    studioCode: DOM_CODE,
    factoryExpr,
    pathname,
    search,
    ...(fetchImpl ? { fetchImpl } : {})
  });
  rig.appInstance.$watch = () => {};
  rig.appInstance.$nextTick = (fn) => { if (typeof fn === 'function') fn(); };
  return rig;
}

describe('98.1 — Domains Body Canvas & Track 2 Pure 5-Column Leaderboard + Free-Form Numeric Thresholds', () => {
  it('restores explicit light/dark body canvas, pure 5-column table, elevated Export CSV, and retires all 4 browser polling loops', () => {
    const html = getDomainsPageHtml();
    const bodyTag = html.match(/<body\b[^>]*>/i)?.[0] || '';
    assert.ok(bodyTag.includes('bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100'));
    assert.equal(bodyTag.includes('pae-surface'), false, 'Domains body must not rely on pae-surface');

    const thead = html.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i)?.[1] || '';
    assert.equal((thead.match(/<th\b/gi) || []).length, 5);
    for (const label of ['# &amp; Domain', 'Ad Network', 'Pins &amp; Multiplier', 'SERP Distribution', 'Saves &amp; Total Daily Velocity']) {
      assert.ok(thead.includes(label), `Missing column header ${label}`);
    }
    assert.equal(html.includes('Creators &amp; Actions'), false);
    assert.equal(html.includes('actionsOpen'), false, 'Legacy Actions dropdown must be retired');
    assert.ok(html.includes('downloadDomainsCsv()') && html.includes('Export CSV'));
    assert.equal(evaluateDomainsPageContract(html).pass, true);
    assert.equal(evaluateDomainsPageContract(html).columnCount, 5);

    for (const deadLoop of [
      'batchEnrichVisible', 'batchEnrichAdsVisible', 'toggleGlobalEnrichment', 'startGlobalEnrichment',
      'fetchGlobalEnrichStatus', 'toggleGlobalAdsEnrichment', 'startGlobalAdsEnrichment', 'fetchGlobalAdsStatus'
    ]) {
      assert.equal(DOM_CODE.includes(deadLoop), false, `Retired polling symbol "${deadLoop}" must be absent from domains client JS`);
    }
    const rig = makeDomainsRig();
    assert.equal(rig.appInstance.batchEnrichVisible, undefined);
    assert.equal(rig.appInstance.toggleGlobalEnrichment, undefined);
    assert.equal(rig.appInstance.toggleGlobalAdsEnrichment, undefined);
    assert.equal(DOMAINS_LIST_200_SCHEMA.properties.domains.items.properties.sample_accounts_meta, undefined);
    assert.ok(DOMAINS_LIST_200_SCHEMA.properties.domains.items.properties.sample_accounts);
  });

  it('validates free-form min_saves/min_velocity (HTTP 400 on negative/malformed), display-parity ROUND(..., 1) SQL, distinct cache keys, and legacy preset compat', async () => {
    const p1 = parseNumericThresholdFilters({ minSaves: '1500', minVelocity: '12.5', strict: true });
    assert.deepEqual([p1.minSaves, p1.minVelocity], [1500, 12.5]);
    const p2 = parseNumericThresholdFilters({ minSaves: '0', minVelocity: '0', strict: true });
    assert.deepEqual([p2.minSaves, p2.minVelocity], [0, 0]);
    const p3 = parseNumericThresholdFilters({ savesFilter: 'ge_5k', velocityFilter: 'vel_20', strict: true });
    assert.deepEqual([p3.minSaves, p3.minVelocity], [5000, 20]);
    const p4 = parseNumericThresholdFilters({ savesFilter: 'vel_5', strict: true });
    assert.deepEqual([p4.minSaves, p4.minVelocity], [null, 5]);
    for (const bad of [{ minSaves: '-1' }, { minSaves: 'abc' }, { minSaves: '1e3' }, { minVelocity: '-0.5' }, { minVelocity: 'fast' }]) {
      assert.throws(() => parseNumericThresholdFilters({ ...bad, strict: true }), (e) => e.status === 400);
    }

    const { sqlText, values } = flattenSqlFrag(buildModularFilterAndSortSql({
      sourceCteName: 'rollup_src', minSaves: 1500, minVelocity: 12.5, logicMode: 'and', sortBy: 'velocity', limit: 50, offset: 0
    }));
    assert.match(sqlText, /ROUND\(COALESCE\(s\.daily_saves_velocity,\s*s\.avg_velocity\)::numeric,\s*1\)\s*>=\s*\?::numeric/i);
    assert.ok(values.includes(1500) && values.includes(12.5));

    let sqlHits = 0;
    const mockSql = createMockSql((q) => {
      if (q.includes('FROM domain_intelligence_rollup r')) {
        sqlHits++;
        return [{
          domain: 'freshbake.com', total_pins: 14, unique_urls: 5, pins_per_url: 2.8,
          active_serp_pins: 6, top3_pins: 2, top10_pins: 5, displaced_pins: 1, decay_rate_pct: 14.3,
          avg_rank: 4.5, visibility_score: 92, total_saves: 4200, daily_saves_velocity: 18.4, avg_velocity: 18.4,
          accounts_count: 2, sample_accounts: ['baker_one', 'baker_two'], ad_network: 'mediavine', ads_txt_status: 'resolved',
          total_filtered_domains: 1, external_ranked_domains: 1, global_top10_slots: 5, top5_global_slots: 5,
          baby_giants_count: 1, multi_account_domains_count: 1, global_avg_multiplier: 2.8, owner_cache_warm: true
        }];
      }
      return [];
    });

    invalidateWorkspaceCaches(1);
    const app = await createPooledTestApp({ sql: mockSql });
    try {
      for (const badUrl of ['/api/domains?min_saves=-5', '/api/domains?min_saves=abc', '/api/domains?min_velocity=-0.1', '/api/domains?min_velocity=xyz']) {
        const badRes = await app.inject({ method: 'GET', url: badUrl, headers: { 'x-api-key': TEST_API_KEY } });
        assert.equal(badRes.statusCode, 400, `${badUrl} must return 400`);
      }
      assert.equal(sqlHits, 0, 'Malformed numeric thresholds must reject before DB query');

      const r1 = await app.inject({ method: 'GET', url: '/api/domains?min_saves=100&min_velocity=5', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(r1.statusCode, 200);
      assert.equal(r1.json().domains[0].sample_accounts_meta, undefined, 'API must not serialize sample_accounts_meta');
      assert.deepEqual(r1.json().domains[0].sample_accounts, ['baker_one', 'baker_two']);
      const hitsAfterR1 = sqlHits;

      const r1Cached = await app.inject({ method: 'GET', url: '/api/domains?min_saves=100&min_velocity=5', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(r1Cached.statusCode, 200);
      assert.equal(sqlHits, hitsAfterR1, 'Identical threshold query should reuse cache');

      const r2 = await app.inject({ method: 'GET', url: '/api/domains?min_saves=500&min_velocity=5', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(r2.statusCode, 200);
      assert.ok(sqlHits > hitsAfterR1, 'Distinct min_saves must produce distinct server cache key');
      const hitsAfterR2 = sqlHits;

      const r3 = await app.inject({ method: 'GET', url: '/api/domains?min_saves=500&min_velocity=15.5', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(r3.statusCode, 200);
      assert.ok(sqlHits > hitsAfterR2, 'Distinct min_velocity must produce distinct server cache key');
    } finally {
      await app.close();
    }

    // Client VM numeric threshold controls, clear buttons & legacy URL hydration
    const fetched = [];
    const rig = makeDomainsRig({
      search: '?saves_filter=ge_5k&velocity_filter=vel_50',
      fetchImpl: async (url) => { fetched.push(String(url)); return makeJsonRes({ success: true, domains: [], overview: {}, total: 0 }); }
    });
    const vmApp = rig.appInstance;
    const toasts = [];
    vmApp.showToast = (m, k) => toasts.push({ m, k });
    vmApp.init();
    assert.equal(vmApp.minSaves, '5000');
    assert.equal(vmApp.minVelocity, '50');
    assert.ok(fetched.some((u) => u.includes('min_saves=5000') && u.includes('min_velocity=50')));
    vmApp.minSaves = '-10';
    const beforeBad = fetched.length;
    vmApp.applyThresholdFilters();
    assert.equal(fetched.length, beforeBad, 'Negative client input must not trigger fetch');
    assert.ok(toasts.some((t) => t.k === 'warning'));
    vmApp.minSaves = '2500';
    vmApp.clearMinSaves();
    assert.equal(vmApp.minSaves, '');
    vmApp.clearMinVelocity();
    assert.equal(vmApp.minVelocity, '');
    assert.equal(vmApp.hasActiveFilters(), false);
  });
});

describe('98.2 — Track 3 Above-the-Fold Domain Dossier Compaction & Unified Actions', () => {
  it('hides hero banner when Dossier is open, collapses triple nav bars into unified Identity Header, merges Content Hub toolbar, and passes Alpine audit', async () => {
    const lbHtml = getDomainsPageHtml();
    const dossierHtml = getDomainsPageHtml('sallysbakingaddiction.com');
    for (const [label, html] of [['lb', lbHtml], ['dossier', dossierHtml]]) {
      assert.ok(Buffer.byteLength(html, 'utf8') < 240 * 1024, `${label} must stay < 240 KiB`);
    }
    assert.ok(lbHtml.includes('<template x-if="!scopedFolderId && !isDossierOpen">'), 'Parent hero must reactively hide when Dossier is active');
    for (const landmark of ['External Domains', 'Linkless', 'Domain Leaderboard']) {
      assert.ok(lbHtml.includes(landmark) && dossierHtml.includes(landmark), `SSR landmark "${landmark}" must remain present`);
    }
    assert.ok(dossierHtml.includes('data-testid="dossier-unified-toolbar"'));
    assert.ok(dossierHtml.includes('refreshDossierFacts()') && dossierHtml.includes('Refresh Facts'));
    assert.ok(dossierHtml.includes('handlePinDossierDomainClick()') && dossierHtml.includes('Pin to Campaign'));
    assert.ok(dossierHtml.includes('+ Watchlist Domain') && dossierHtml.includes("'+ Watch @'"));
    assert.ok(dossierHtml.includes('data-testid="dossier-owner-personal-guard"'));
    assert.equal(dossierHtml.includes('Back to Leaderboard'), false, 'Redundant legacy breadcrumb bar must be removed');
    assert.equal(dossierHtml.includes('recheckAgeForDossier()'), false, 'Split Recheck Age header button must be collapsed into Refresh Facts');
    assert.equal(dossierHtml.includes('recheckAdsForDossier()'), false, 'Split Recheck Ads header button must be collapsed into Refresh Facts');

    const calls = [];
    let bootInvalidations = 0;
    const rig = makeDomainsRig({
      factoryExpr: "domainsApp('sallysbakingaddiction.com')",
      pathname: '/domains/sallysbakingaddiction.com',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        calls.push({ url: u, method, body });
        if (u === '/api/domains/enrich' && method === 'POST') {
          return makeJsonRes({
            success: true,
            domain: 'sallysbakingaddiction.com',
            age_info: { age_days: 3650, age_years: 10.0, domain_created_at: '2016-01-01T00:00:00Z', age_status: 'resolved', lookup_source: 'verisign' },
            ad_info: { current_ad_network: 'raptive', ad_network: 'raptive', ads_txt_status: 'resolved', ad_manager_domain: 'cafemedia.com' }
          });
        }
        return makeJsonRes({ success: true, item: { id: 1 } });
      }
    });
    const app = rig.appInstance;
    assertAlpineTemplateBindings({
      html: dossierHtml, appInstance: app, win: rig.win, doc: rig.doc, storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'track3-dossier'
    });

    app.invalidateBootstrap = () => { bootInvalidations++; };
    app.dossierDomain = 'sallysbakingaddiction.com';
    app.domains = [{ domain: 'sallysbakingaddiction.com', age_years: null, ad_network: 'unchecked', ads_txt_status: 'pending' }];
    app.dossierData = {
      domain: 'sallysbakingaddiction.com',
      needs_age_enrichment: true,
      needs_ad_enrichment: true,
      age_info: { age_days: null, age_years: null, lookup_status: 'pending' },
      ad_info: { current_ad_network: 'unchecked', ads_txt_status: 'pending' }
    };

    const ok = await app.refreshDossierFacts();
    assert.equal(ok, true);
    assert.equal(app.refreshingDossierFacts, false);
    assert.equal(bootInvalidations, 1, 'Refresh Facts must invalidate cached bootstrap state');
    assert.ok(calls.some((c) => c.url === '/api/domains/enrich' && c.method === 'POST' && c.body?.domain === 'sallysbakingaddiction.com' && c.body?.force === true));
    assert.equal(app.dossierData.age_info.age_years, 10.0);
    assert.equal(app.dossierData.ad_info.current_ad_network, 'raptive');
    assert.equal(app.dossierData.needs_age_enrichment, false);
    assert.equal(app.dossierData.needs_ad_enrichment, false);
    assert.equal(app.domains[0].age_years, 10.0, 'Refresh Facts must live-update leaderboard row age');
    assert.equal(app.domains[0].ad_network, 'raptive', 'Refresh Facts must live-update leaderboard row ad_network');

    // Conditional Pin to Campaign: hidden when 0 campaigns, picker when campaigns exist unscoped
    app._foldersLoadedOnce = true;
    app.folders = [];
    assert.equal(app.hasCampaignsForPinning(), false);
    app.folders = [{ id: 15, name: 'Baking Q4' }];
    assert.equal(app.hasCampaignsForPinning(), true);
    const emittedCounts = [];
    rig.win.PAE.emitCampaignCountsUpdated = (detail) => { emittedCounts.push(detail); };
    assert.equal(await app.handlePinDossierDomainClick(), true);
    assert.equal(app.pinDomainPickerOpen, true);
    assert.equal(app.pinDomainPickerFolderId, '15');
    assert.equal(await app.confirmPinDomainPicker(), true);
    assert.equal(app.pinDomainPickerOpen, false);
    assert.ok(calls.some((c) => c.url === '/api/folders/15/domains' && c.method === 'POST' && c.body?.domain === 'sallysbakingaddiction.com'));
    assert.ok(emittedCounts.some((e) => e.folder_id === 15 && e.action === 'domain_pinned'));

    // Scoped unpin emits pae:campaign-counts-updated and By-Keyword tab defaults to 10/page
    assert.equal(app.dossierKeywordsPerPage, 10);
    app.selectedFolderId = '15';
    app.pinnedDomains = new Set(['sallysbakingaddiction.com']);
    await app.togglePinDomain('sallysbakingaddiction.com');
    assert.ok(emittedCounts.some((e) => e.folder_id === 15 && e.action === 'domain_unpinned'));

    // Distinct Watchlist actions: Domain vs Owner (metrics_only) vs Personal guard
    await app.toggleWatchlistDomain('sallysbakingaddiction.com');
    await app.toggleWatchlistCreator('sallysbaking');
    assert.ok(calls.some((c) => c.url === '/api/watchlist' && c.body?.entity_type === 'domain' && c.body?.entity_key === 'sallysbakingaddiction.com'));
    assert.ok(calls.some((c) => c.url === '/api/watchlist' && c.body?.entity_type === 'creator' && c.body?.entity_key === 'sallysbaking' && c.body?.sweep_mode === 'metrics_only'));
    app.markCreatorPersonal('personal_owner');
    const beforePersonal = calls.length;
    await app.toggleWatchlistCreator('personal_owner');
    assert.equal(calls.length, beforePersonal, 'Personal owner must never be enrolled into Watchlist');
  });
});

describe('98.3 — Track 6a Self-Healing Rollup Refresh, Expanded RDAP Registry Map & ads.txt Bare<->www Fallback', () => {
  it('enforces test-mode token isolation, 60s per-workspace cooldown, fail-open HTTP 200, and HTTP 503 on fatal DB outage', async () => {
    resetRollupSelfHealCooldownForTest();

    // Strict NODE_ENV === 'test' ambient token isolation via maybeAutoDispatchDomainEnrichment
    const dueSql = createMockSql((q) => {
      if (q.includes('AS has_due')) return [{ has_due: true }];
      return [];
    });
    const dispatchedCalls = [];
    const okDispatch = async (envObj, opts) => { dispatchedCalls.push({ envObj, opts }); return { ok: true, status: 204 }; };

    const prevNodeEnv = process.env.NODE_ENV;
    const prevGhToken = process.env.GITHUB_TOKEN;
    try {
      process.env.NODE_ENV = 'test';
      process.env.GITHUB_TOKEN = 'ghp_ambient_secret_must_never_leak';
      const ambRes = await maybeAutoDispatchDomainEnrichment(dueSql, { workspaceId: 99, nowMs: 10_000, dispatchFn: okDispatch });
      assert.equal(ambRes.dispatched, false);
      assert.equal(ambRes.status, 'skipped_test_isolated');
      assert.equal(dispatchedCalls.length, 0);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
      if (prevGhToken === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevGhToken;
    }

    // Due probe + 60s per-workspace cooldown isolation (WS1 cooldown does NOT block WS2)
    const envWithExplicit = { NODE_ENV: 'test', GITHUB_TOKEN: 'ghp_injected_98', GITHUB_REPOSITORY: 'acme/pae' };

    const d1 = await maybeAutoDispatchDomainEnrichment(dueSql, { workspaceId: 1, env: envWithExplicit, nowMs: 10_000, dispatchFn: okDispatch });
    assert.equal(d1.dispatched, true);
    assert.equal(d1.status, 'dispatched');
    assert.equal(/LOWER\s*\(\s*dir\.domain/i.test(dueSql.calls.find((c) => c.sql.includes('AS has_due'))?.sql || ''), false, 'Due probe must not wrap indexed dir.domain in LOWER()');
    assert.equal(dispatchedCalls[0].opts.workflowFile, 'domain-intelligence.yml');
    assert.equal(dispatchedCalls[0].opts.inputs.mode, 'full');
    assert.equal(dispatchedCalls[0].opts.inputs.workspace_id, '1');

    const d1Cool = await maybeAutoDispatchDomainEnrichment(dueSql, { workspaceId: 1, env: envWithExplicit, nowMs: 25_000, dispatchFn: okDispatch });
    assert.equal(d1Cool.dispatched, false);
    assert.equal(d1Cool.status, 'cooldown');
    assert.equal(d1Cool.cooldown_active, true);
    assert.equal(dispatchedCalls.length, 1);

    const d2 = await maybeAutoDispatchDomainEnrichment(dueSql, { workspaceId: 2, env: envWithExplicit, nowMs: 25_000, dispatchFn: okDispatch });
    assert.equal(d2.dispatched, true, 'WS1 cooldown must NOT block WS2');
    assert.equal(dispatchedCalls.length, 2);

    const d1StillCool = await maybeAutoDispatchDomainEnrichment(dueSql, { workspaceId: 1, env: envWithExplicit, nowMs: 65_000, dispatchFn: okDispatch });
    assert.equal(d1StillCool.dispatched, false);
    assert.equal(d1StillCool.status, 'cooldown');

    const d1Expired = await maybeAutoDispatchDomainEnrichment(dueSql, { workspaceId: 1, env: envWithExplicit, nowMs: 75_000, dispatchFn: okDispatch });
    assert.equal(d1Expired.dispatched, true, 'Dispatch must resume after 60s cooldown');

    // Upstream failure degrades fail-open cleanly
    const failDispatch = await maybeAutoDispatchDomainEnrichment(dueSql, {
      workspaceId: 3, env: envWithExplicit, nowMs: 75_000,
      dispatchFn: async () => { throw new Error('GitHub API 502'); }
    });
    assert.equal(failDispatch.dispatched, false);
    assert.equal(failDispatch.status, 'dispatch_failed');

    // Route integration: missing credentials -> HTTP 200 fail-open; fatal DB 57P01 -> HTTP 503 preserved
    resetRollupSelfHealCooldownForTest();
    const okRouteApp = await createPooledTestApp({ sql: createMockSql((q) => (q.includes('AS has_due') ? [{ has_due: true }] : [])) });
    try {
      const res = await okRouteApp.inject({ method: 'POST', url: '/api/domains/refresh-rollup', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().success, true);
      assert.equal(res.json().enrichment_dispatch?.dispatched, false);
      assert.equal(res.json().enrichment_dispatch?.status, 'skipped_test_isolated');
    } finally {
      await okRouteApp.close();
    }

    const dbOutageSql = createMockSql(() => { throw Object.assign(new Error('admin shutdown'), { code: '57P01' }); });
    const outageApp = await createPooledTestApp({ sql: dbOutageSql });
    try {
      const res = await outageApp.inject({ method: 'POST', url: '/api/domains/refresh-rollup', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(res.statusCode, 503, 'Fatal DB connectivity error must still propagate HTTP 503');
    } finally {
      await outageApp.close();
    }
  });

  it('expands direct HTTPS RDAP registry coverage across modern gTLDs/ccTLDs and performs single bare<->www ads.txt fallback safely', async () => {
    for (const [dom, expectedSource, hostPart] of [
      ['example.com', 'verisign', 'rdap.verisign.com'],
      ['studio.io', 'identity_digital', 'rdap.identitydigital.services'],
      ['agent.ai', 'identity_digital', 'rdap.identitydigital.services'],
      ['brand.co', 'nic_rdap', 'rdap.nic.co'],
      ['recipe.blog', 'fury_rdap', 'rdap.blog.fury.ca'],
      ['craft.shop', 'gmo_rdap', 'rdap.gmoregistry.net'],
      ['tools.dev', 'google_rdap', 'pubapi.registry.google'],
      ['site.uk', 'nominet_uk', 'rdap.nominet.uk'],
      ['maple.ca', 'cira_ca', 'rdap.ca.fury.ca'],
      ['aussie.au', 'auda_au', 'rdap.auda.org.au'],
      ['paris.fr', 'afnic_fr', 'rdap.nic.fr'],
      ['dutch.nl', 'sidn_nl', 'rdap.sidn.nl'],
      ['rio.br', 'registro_br', 'rdap.registro.br']
    ]) {
      const ep = resolveDirectRdapEndpoint(dom);
      assert.ok(ep && ep.source === expectedSource && ep.url.includes(hostPart), `Expected ${dom} -> ${expectedSource} (${hostPart}), got ${JSON.stringify(ep)}`);
    }
    assert.equal(resolveDirectRdapEndpoint('unmapped.de'), null);
    assert.equal(resolveDirectRdapEndpoint('unmapped.se'), null);

    // 1. Bare 404 -> single www fallback resolves mediavine
    const seen1 = [];
    const r1 = await fetchAdsTxt('sallysbaking.com', {
      fetchImpl: async (u) => {
        seen1.push(u);
        if (u === 'https://sallysbaking.com/ads.txt') return new Response('Not Found', { status: 404 });
        return new Response('google.com, pub-1234567890, DIRECT\n# Mediavine Ads.txt\nmediavine.com, 123, DIRECT\n', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
    });
    assert.deepEqual(seen1, ['https://sallysbaking.com/ads.txt', 'https://www.sallysbaking.com/ads.txt']);
    assert.equal(r1.status, 'resolved');
    assert.ok(r1.content.includes('mediavine.com'));

    // 2. Bare network/TLS error -> single www fallback resolves raptive
    const seen2 = [];
    const r2 = await fetchAdsTxt('tls-apex.com', {
      fetchImpl: async (u) => {
        seen2.push(u);
        if (u === 'https://tls-apex.com/ads.txt') throw new Error('ERR_TLS_CERT_ALTNAME_INVALID');
        return new Response('cafemedia.com, 999, DIRECT\n', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
    });
    assert.deepEqual(seen2, ['https://tls-apex.com/ads.txt', 'https://www.tls-apex.com/ads.txt']);
    assert.equal(r2.status, 'resolved');

    // 3. www 404 -> single bare fallback resolves ezoic
    const seen3 = [];
    const r3 = await fetchAdsTxt('www.bareonly.com', {
      fetchImpl: async (u) => {
        seen3.push(u);
        if (u === 'https://www.bareonly.com/ads.txt') return new Response('', { status: 404 });
        return new Response('ezoic.com, 777, DIRECT\n', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
    });
    assert.deepEqual(seen3, ['https://www.bareonly.com/ads.txt', 'https://bareonly.com/ads.txt']);
    assert.equal(r3.status, 'resolved');

    // 4. Bare 404 + www network failure preserves clean not_found; SSRF block never falls back to www
    const r4 = await fetchAdsTxt('no-ads-site.com', {
      fetchImpl: async (u) => {
        if (u === 'https://no-ads-site.com/ads.txt') return new Response('', { status: 404 });
        throw new Error('ENOTFOUND');
      }
    });
    assert.equal(r4.status, 'not_found');

    const ssrfSeen = [];
    const rSsrf = await fetchAdsTxt('private-rebind.example', {
      fetchImpl: async (u) => {
        ssrfSeen.push(u);
        throw Object.assign(new Error('Private IP blocked'), { code: 'SSRF_BLOCKED' });
      }
    });
    assert.equal(rSsrf.status, 'failed');
    assert.deepEqual(ssrfSeen, ['https://private-rebind.example/ads.txt'], 'SSRF block must NEVER attempt www fallback');
  });
});
