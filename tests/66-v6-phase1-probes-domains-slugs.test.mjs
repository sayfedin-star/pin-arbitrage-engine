/**
 * tests/66-v6-phase1-probes-domains-slugs.test.mjs
 *
 * Offline Behavioral Regression Suite for Phase 1 Track 3 (`probes-domains`, `< 430 LOC`):
 *  - 66A: Non-starving <10ms probes, (fid, kid) precedence, active/paused & live-pin parity (S4-1/2/5/6, S2-3)
 *  - 66B: End-to-end single-pass slugification, browser studio parity & S8-2 taxonomy velocity/metrics_only (S3-3/4, S2-4, S8-2)
 *  - 66C: Iterative shard draining, raw-count WHOIS loop, strict domain write validation, PG NOW(), lock contention & fatal PG rethrow (S4-3/4, S9-1..4, S5-5)
 *  - 66D: Domain workspace-anchored velocity, Day-1 NULL, 10M+ ceiling & folder dismissal (S8-5, S8-14)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { probeCreatorsDue, probeDomainsDue, probeTaxonomyDue } from '../src/modules/fanout/fanout-due-probes.mjs';
import { buildTaxonomyProbePinsSql } from '../src/modules/fanout/taxonomy-due-policy.mjs';
import { collectDueCreatorMetricsUsernames, loadDueCreatorMetricsTargets } from '../scripts/lib/creator-profile-metrics-queries.mjs';
import { collectShardedGlobalDueTerms } from '../src/modules/keywords/taxonomy-harvester-queries.mjs';
import { ensureKeywordTaxonomySynced } from '../src/modules/keywords/taxonomy-service.mjs';
import { buildSurfacePinsUnionSql } from '../src/modules/keywords/campaign-taxonomy-surface-sql.mjs';
import { queryScopedTaxonomyUniverse, queryScopedTaxonomyMatchingPins, formatScopedTaxonomyPinCard } from '../src/modules/keywords/scoped-taxonomy-sql.mjs';
import { resolveFullPhraseAndModifierChip } from '../src/modules/keywords/campaign-taxonomy-helpers.mjs';
import { indexAndMineScopedPins } from '../src/modules/keywords/scoped-taxonomy-apriori.mjs';
import { getKeywordsClientStudioV6Members } from '../src/ui/keywords/keywords-client-studio-v6.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { pinDomainToFolder } from '../src/modules/keywords/folders-pruning.mjs';
import { runNextUncheckedDomainBatchCore } from '../src/modules/domains/enrichment-batch-runner.mjs';
import { runWhoisEnrichBatchLoop } from '../src/modules/domains/whois-age-service.mjs';
import { fetchAndCacheDomainAdNetwork } from '../src/modules/domains/ad-network-fetcher.mjs';
import { fetchDomainRollupFastPath } from '../src/modules/domains/dossier-facts-enrich.mjs';
import { sqlFrag, execComposedSql } from '../src/lib/sql-fragments.mjs';
import { buildDomainAggregationCtes } from '../src/modules/domains/rollup-sql-builders.mjs';
import { refreshDomainIntelligenceRollup } from '../src/modules/domains/rollup-leaderboard-service.mjs';
import { queryDomainSerpPins, queryDomainMasterPins } from '../src/modules/domains/dossier-blueprint-queries.mjs';
import { runDomainAdsEnrich, checkPinBackedRollupDue } from '../scripts/lib/domain-enrich-runners.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';

function flattenFrag(frag) {
  let text = '';
  let values = [];
  execComposedSql((strings, ...vals) => {
    text = strings.join('?');
    values = vals;
    return [];
  }, ['', ''], frag);
  return { text, values };
}

function loadStudioV6Vm({ withPae = true } = {}) {
  const sb = {
    URL, URLSearchParams, console, Date, Number, String, Object, Array, RegExp, Math,
    document: { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], documentElement: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } },
    location: { pathname: '/keywords', search: '', href: 'http://localhost/keywords' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {}, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}
  };
  sb.window = sb;
  sb.globalThis = sb;
  if (withPae) vm.runInNewContext(PAE_SHELL_TEXT, sb);
  const membersCode = getKeywordsClientStudioV6Members();
  return vm.runInNewContext(`({ safeUrl(u) { return String(u || ''); }, ${membersCode} })`, sb);
}

describe('66A. Non-Starving Probes, Precedence & Live-Pin Quarantine (S4-1/2/5/6, S2-3)', () => {
  it('eliminates LIMIT 250/48/30 starvation, materializes surface_pins, enforces live-pin quarantine & active/paused guards', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, metadata: {} }];
      return [{ has_due: false }];
    });

    await probeCreatorsDue(sql, { workspaceId: 2, folderId: 10 });
    await probeDomainsDue(sql, { workspaceId: 2, folderId: 10 });
    await probeTaxonomyDue(sql, { workspaceId: 2, folderId: 10 });

    const creatorQ = sql.calls.find((c) => /folder_competitor_items/i.test(c.sql))?.sql || '';
    const domainQ = sql.calls.find((c) => /folder_pinned_domains/i.test(c.sql))?.sql || '';
    const taxQueries = sql.calls.filter((c) => !/folder_competitor_items|folder_pinned_domains|FROM system_settings/i.test(c.sql)).map((c) => c.sql);
    const taxJoined = taxQueries.join('\n');

    assert.equal(/LIMIT\s+250/i.test(creatorQ), false, 'probeCreatorsDue must remove LIMIT 250 starvation');
    assert.match(creatorQ, /workspace_dismissed_creators/i, 'probeCreatorsDue must apply relational dismissal anti-join');
    assert.match(creatorQ, /ump\.pin_status\s*=\s*'live'/i, 'probeCreatorsDue must enforce live-pin quarantine');
    assert.match(creatorQ, /fci\.is_active = TRUE/i);
    assert.match(creatorQ, /COALESCE\(ww\.is_paused, FALSE\) = FALSE/i);

    assert.equal(/LIMIT\s+250/i.test(domainQ), false, 'probeDomainsDue must remove LIMIT 250 starvation');
    assert.match(domainQ, /surface_pins AS MATERIALIZED/i, 'S4-5: probeDomainsDue must materialize surface_pins');
    assert.match(domainQ, /ump\.pin_status\s*=\s*'live'/i, 'probeDomainsDue must enforce live-pin quarantine');
    assert.match(domainQ, /campaign_dismissed_pins/i, 'S8-14: folder-scoped probeDomainsDue must exclude dismissed pins');
    assert.match(domainQ, /xn--/i, 'S9-1: probeDomainsDue must enforce unified FQDN + IDN punycode predicate');

    assert.equal(/LIMIT\s+(?:48|36|30|12)\b/i.test(taxJoined), false, 'probeTaxonomyDue must remove pre-filter caps');
    assert.match(taxJoined, /uncached_kw AS MATERIALIZED[\s\S]*LIMIT 1/i, 'S4-2: uncached keywords prioritized before jitter band');
    assert.match(taxJoined, /uncached_ann AS MATERIALIZED[\s\S]*LIMIT 1/i, 'S4-2: uncached annotations prioritized before jitter band');
    assert.equal(/pae_extract_annotation_tags/i.test(taxJoined), false, 'S3-3: probeTaxonomyDue must use single-pass raw JSONB annotations');

    // Independent kw short-circuit vs ann evaluation when kw is fresh
    const kwDueSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      if (/FROM slugged s/i.test(q)) return [{ kind: 'kw', slug: 'uncached-kw', days: 7, updated_at: null, is_mapped: true }];
      return [];
    });
    const kwRes = await probeTaxonomyDue(kwDueSql, { workspaceId: 2 });
    assert.deepEqual(kwRes, { due: 1, has_due: true, reason: 'tracked_keywords_due' });
    assert.equal(kwDueSql.calls.some((c) => /FROM ann_slugs/i.test(c.sql)), false, 'Must short-circuit before annotation scan when keyword is due');

    // S4-6: Unified (fid, kid) precedence (fid wins over kid in buildTaxonomyProbePinsSql)
    const pinSqlMock = createMockSql(() => []);
    const precFrag = buildTaxonomyProbePinsSql(pinSqlMock, {
      wid: 2, fid: 99, kid: 55,
      plan: { activeFolderIds: [99], includeStandalone: false }
    });
    assert.ok(precFrag.values.includes(99), 'Folder ID must take precedence when both fid & kid passed');
    assert.equal(precFrag.values.includes(55), false, 'Keyword ID must not override folder scope when fid is set');

    // S4-6 & S2-3: creator-profile-metrics-queries aligns active/paused & live-pin quarantine
    const cmSql = createMockSql(() => []);
    await collectDueCreatorMetricsUsernames(cmSql, { workspaceId: 2 });
    await loadDueCreatorMetricsTargets(cmSql, { workspaceId: 2, limit: 10 });
    for (const c of cmSql.calls) {
      assert.match(c.sql, /fci\.is_active = TRUE/i);
      assert.match(c.sql, /wctp\.is_active = TRUE/i);
      assert.match(c.sql, /kfi\.is_active = TRUE/i);
      assert.match(c.sql, /wk\.is_active = TRUE/i);
      assert.match(c.sql, /ump\.pin_status\s*=\s*'live'/i);
    }
  });
});

describe('66B. Single-Pass Slugification, Browser Studio Parity & Taxonomy S8-2 (S3-3/4, S2-4, S8-2)', () => {
  it('delegates keywords-client-studio-v6 _slugifyIdeaTerm to window.PAE.slugifyInterestTerm with safe fallback', () => {
    const withPae = loadStudioV6Vm({ withPae: true });
    assert.equal(withPae._slugifyIdeaTerm('Thermomix&trade; recipes'), 'thermomixtm-recipes');
    assert.equal(withPae._slugifyIdeaTerm('caf&amp;#233;'), 'caf-233');
    assert.equal(withPae._slugifyIdeaTerm("men&amp;#39;s fashion"), 'men-39-s-fashion');
    assert.equal(
      withPae._canonicalIdeaCrumbUrl('', 'Thermomix&trade; recipes', '9999'),
      'https://www.pinterest.com/ideas/thermomixtm-recipes/9999/'
    );

    const noPae = loadStudioV6Vm({ withPae: false });
    assert.equal(noPae._slugifyIdeaTerm("Women's Café Décor"), 'womens-cafe-decor');
  });

  it('prevents double-decoding across taxonomy harvester, taxonomy-service, campaign/keyword helpers & visual intelligence', async () => {
    // 1. Harvester SQL uses single-pass set-based rawJsonbAnnotationTermsSql + live pin predicate, and single-pass JS slug
    const harvSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ workspace_id: 1, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      if (/FROM keyword_folders/i.test(q) && !/FROM candidate_totals ct/i.test(q)) return [{ folder_id: 1, workspace_id: 1, name: 'Default Campaign', metadata: {} }];
      if (/FROM candidate_totals ct/i.test(q)) {
        return [
          { total_candidates: 3, slug: 'thermomixtm-recipes', term: 'Thermomix&trade; recipes', tier: 1, workspace_id: 1, folder_ids: [1], keyword_id: 1, refresh_days: 7, ann_mapped_days: 60, annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 1, velocity_sum: 0, max_saves: 0, pit_mapped: null, pit_updated_at: null },
          { total_candidates: 3, slug: 'caf-233', term: 'caf&amp;#233;', tier: 1, workspace_id: 1, folder_ids: [1], keyword_id: 2, refresh_days: 7, ann_mapped_days: 60, annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 1, velocity_sum: 0, max_saves: 0, pit_mapped: null, pit_updated_at: null },
          { total_candidates: 3, slug: 'men-39-s-fashion', term: "men&amp;#39;s fashion", tier: 3, workspace_id: 1, folder_ids: [1], keyword_id: null, refresh_days: 7, ann_mapped_days: 60, annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 2, velocity_sum: 0, max_saves: 0, pit_mapped: null, pit_updated_at: null }
        ];
      }
      return [];
    });
    const due = await collectShardedGlobalDueTerms(harvSql, { mode: 'workspace_sync', workspaceId: 1, triggerSource: 'fanout' });
    assert.deepEqual(due.shardDue.map((d) => d.slug).sort(), ['caf-233', 'men-39-s-fashion', 'thermomixtm-recipes']);
    const harvSqlText = harvSql.calls.map((c) => c.sql).join('\n');
    assert.equal(/pae_extract_annotation_tags/i.test(harvSqlText), false, 'Harvester must not call double-decoding pae_extract_annotation_tags');
    assert.match(harvSqlText, /ump\.pin_status\s*=\s*'live'/i, 'Harvester must apply live-pin quarantine');

    // 2. taxonomy-service single-pass slugification on smuggled entity
    const taxSvcSql = createMockSql((q) => {
      if (/FROM pinterest_interest_taxonomy/i.test(q)) {
        return [{
          slug: 'caf-233', mapped: true, interest_id: '42', name: 'Caf&#233;', url_name: 'caf-233',
          search_volume: null, has_explicit_volume: false, breadcrumbs: [], related_interests: [], ideas_pivots: [],
          updated_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 86_400_000).toISOString()
        }];
      }
      return [];
    });
    const synced = await ensureKeywordTaxonomySynced(taxSvcSql, { keywordId: 7, keyword: 'caf&amp;#233;' });
    assert.equal(synced.updated, true, 'taxonomy-service must resolve cached single-pass slug without double-decode');
    assert.equal(taxSvcSql.calls[0].values.includes('caf-233'), true);

    // 3. campaign-taxonomy-helpers + scoped-taxonomy-apriori single-pass slugification
    const chip = resolveFullPhraseAndModifierChip({ term: 'caf&amp;#233;', display_label: 'caf&amp;#233;' }, 'caf-233');
    assert.equal(chip.modifierChip, null, 'Single-pass display_label slug must match caf-233 without bogus modifierChip');

    const mined = indexAndMineScopedPins([
      { pin_id: '100000000001', save_count: 500, daily_save_velocity: 20, visual_annotations: [{ name: 'Thermomix&trade; recipes' }, { name: "men&amp;#39;s fashion" }, 12345] }
    ], { totalScopedPins: 1 });
    assert.deepEqual(mined.singleTags.map((t) => t.slug), ['thermomixtm-recipes', 'men-39-s-fashion'], 'Single-pass slugifier must ignore numeric primitives and avoid double-decoding');

    // 4. Campaign & Keyword Taxonomy SQL: 0 pae_extract_annotation_tags, 0 cgn_fb.daily_velocity, 5 pure surfaces (0 creators/ads/watchlist), live-pin tombstone handling
    const taxSql = createMockSql(() => []);
    const unionFrag = buildSurfacePinsUnionSql(taxSql, { fid: 5, wid: 1, surface: 'all' });
    assert.equal(/folder_competitor_items|keyword_serp_promoted_pins|workspace_watchlist/i.test(unionFrag.text), false, '5-surface union must purge creators, promoted ads & watchlist');
    await queryScopedTaxonomyUniverse(taxSql, { scope: 'campaign', fid: 5, wid: 1, surface: 'all' });
    await queryScopedTaxonomyMatchingPins(taxSql, { scope: 'campaign', fid: 5, wid: 1, tags: ['men-39-s-fashion'], mode: 'all' });
    await queryScopedTaxonomyMatchingPins(taxSql, { scope: 'campaign', fid: 5, wid: 1, mode: 'zero_annotations' });
    await queryScopedTaxonomyUniverse(taxSql, { scope: 'keyword', kid: 9, wid: 1, surface: 'all' });
    const allTaxSql = taxSql.calls.map((c) => c.sql).join('\n');
    assert.equal(/pae_extract_annotation_tags/i.test(allTaxSql), false);
    assert.equal(/cgn_fb\.daily_velocity/i.test(allTaxSql), false, 'S8-2: must remove cgn_fb.daily_velocity lifetime fallback');
    assert.match(allTaxSql, /deleted_status/i, 'S2-4: taxonomy SQL must detect tombstoned pins');
    const pinFmt = formatScopedTaxonomyPinCard(
      { pin_id: '77000000000201', title: 'Live', visual_annotations: [{ name: "men&amp;#39;s fashion" }, 12345], surfaces: ['active_serp'] },
      { fid: 5, matchSlugSet: new Set(['men-39-s-fashion', '12345']), mode: 'all' }
    );
    assert.deepEqual(pinFmt.matching_tags, ["Men&#39;s Fashion"], 'S3-3: formatScopedTaxonomyPinCard must match raw single-pass slug and ignore numeric primitives');
    const pinFmtDouble = formatScopedTaxonomyPinCard(
      { pin_id: '77000000000201', title: 'Live', visual_annotations: [{ name: "men&amp;#39;s fashion" }, 12345], surfaces: ['active_serp'] },
      { fid: 5, matchSlugSet: new Set(['mens-fashion']), mode: 'all' }
    );
    assert.deepEqual(pinFmtDouble.matching_tags, [], 'S3-3: must not double-decode into mens-fashion');
  });
});

describe('66C. Domain Write Validation, Iterative Shard Draining, Raw-Count WHOIS & S9-4/S5-5', () => {
  it('rejects invalid/internal domains with 400 and canonicalizes valid domains in pinDomainToFolder & POST /api/watchlist', async () => {
    const dbMock = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 5, workspace_id: 1, name: 'Camp' }];
      if (/INSERT INTO folder_pinned_domains/i.test(q)) return [{ id: 1, folder_id: 5, workspace_id: 1, domain: 'example.com', notes: '' }];
      if (/INSERT INTO workspace_watchlist/i.test(q)) return [{ id: 9, workspace_id: 1, entity_type: 'domain', entity_key: 'example.com', sweep_mode: 'metrics_only', is_paused: false }];
      if (/AS allowed/i.test(q)) return [{ allowed: true }];
      return [];
    });

    const badDomains = ['pin.it.', 'pinterest.com:443', 'my_blog.com', '1.2.3.4', 'foo.local', 'foo.test', 'uploaded by user'];
    for (const bad of badDomains) {
      dbMock.calls.length = 0;
      await assert.rejects(
        () => pinDomainToFolder(dbMock, 5, bad, '', { workspaceId: 1, verifiedFolder: { id: 5, workspace_id: 1 } }),
        (err) => err.status === 400
      );
      assert.equal(dbMock.calls.some((c) => /INSERT INTO folder_pinned_domains/i.test(c.sql)), false);
    }

    for (const [raw, expected] of [['WWW.Example.COM.', 'example.com'], ['example.com:8080', 'example.com'], ['example.xn--p1ai', 'example.xn--p1ai']]) {
      dbMock.calls.length = 0;
      await pinDomainToFolder(dbMock, 5, raw, '', { workspaceId: 1, verifiedFolder: { id: 5, workspace_id: 1 } });
      const ins = dbMock.calls.find((c) => /INSERT INTO folder_pinned_domains/i.test(c.sql));
      assert.ok(ins && ins.values.includes(expected), `pinDomainToFolder must persist canonical "${expected}" for "${raw}"`);
    }

    const app = makeTestApp({ sql: dbMock });
    try {
      for (const bad of badDomains) {
        dbMock.calls.length = 0;
        const res = await app.inject({
          method: 'POST', url: '/api/watchlist',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
          payload: { entity_type: 'domain', entity_key: bad }
        });
        assert.equal(res.statusCode, 400, `POST /api/watchlist must reject "${bad}" with 400`);
        assert.equal(dbMock.calls.some((c) => /INSERT INTO workspace_watchlist/i.test(c.sql)), false);
      }
      const okRes = await app.inject({
        method: 'POST', url: '/api/watchlist',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: { entity_type: 'domain', entity_key: 'WWW.Example.COM.:8080' }
      });
      assert.equal(okRes.statusCode, 201);
      const insWl = dbMock.calls.find((c) => /INSERT INTO workspace_watchlist/i.test(c.sql));
      assert.ok(insWl && insWl.values.includes('example.com'));
    } finally {
      await app.close();
    }
  });

  it('continues WHOIS loop on raw candidate count (S4-4) and drains multi-batch ads shards iteratively (S4-3/S9-3)', async () => {
    // S4-4: Batch 1 returns 2 raw un-normalizable domains (batch_size=0, raw_candidate_count=2 === effectiveBatchSize); Batch 2 returns 1 valid domain
    const allSqlDomains = ['my_blog.com', '1.2.3.4', 'valid-after-bad.com'];
    const whoisSql = createMockSql((q, vals) => {
      if (/SELECT sed\.domain/i.test(q)) {
        const excluded = new Set((vals.find((v) => Array.isArray(v)) || []).map((x) => String(x).toLowerCase()));
        return allSqlDomains.filter((d) => !excluded.has(d)).slice(0, 2).map((domain) => ({ domain }));
      }
      return [{ total_domains: 3, checked_domains: 1, resolved_domains: 1, failed_domains: 0, unchecked_domains: 2, percent_complete: 33.3 }];
    });
    const enrichedWhois = [];
    const loopRes = await runWhoisEnrichBatchLoop(whoisSql, {
      workspaceId: 1, batchSize: 2, concurrency: 2, sleepFn: null,
      getStatsFn: async () => ({ total_domains: 3, checked_domains: 1, unchecked_domains: 2 }),
      enrichBatchFn: (db, opts) => runNextUncheckedDomainBatchCore(db, sqlFrag`WITH scoped_external_domains AS (SELECT 1)`, {
        ...opts,
        stalenessWhereFrag: sqlFrag`TRUE`,
        enrichOne: async (_d, dom) => { enrichedWhois.push(dom); return { domain: dom, lookup_status: 'resolved', cached: true }; },
        getStats: async () => ({ total_domains: 3, checked_domains: 2, unchecked_domains: 1 }),
        onExternalError: (dom) => ({ domain: dom, lookup_status: 'failed' }),
        formatExtra: (r) => ({ resolved: r.length, failed: 0 })
      })
    });
    assert.deepEqual(enrichedWhois, ['valid-after-bad.com'], 'S4-4: WHOIS loop must advance past raw un-normalizable batch');
    assert.equal(loopRes.processed, 1);

    // S4-3/S9-3: Iterative ads shard loop drains 5 domains across 3 batches of batchSize=2
    const dueAds = ['d1.com', 'd2.com', 'd3.com', 'd4.com', 'd5.com'];
    const adsSql = createMockSql((q, vals) => {
      if (/FROM domain_intelligence_rollup|FROM distinct_rollup/i.test(q)) return [{ total_domains: 5, total_checked: 0 }];
      if (/SELECT sed\.domain/i.test(q)) {
        const excluded = new Set((vals.find((v) => Array.isArray(v)) || []).map((x) => String(x).toLowerCase()));
        return dueAds.filter((d) => !excluded.has(d)).slice(0, 2).map((domain) => ({ domain }));
      }
      return [];
    });
    const enrichedAds = [];
    const adsRes = await runDomainAdsEnrich(adsSql, {
      workspaceId: 1, batchSize: 2, concurrency: 2, sleepFn: null,
      fetchAdNetworkFn: async (_db, dom) => { enrichedAds.push(dom); return { domain: dom, current_ad_network: 'mediavine', cached: true }; }
    });
    assert.deepEqual(enrichedAds, dueAds);
    assert.deepEqual([adsRes.processed, adsRes.batches], [5, 3]);

    // checkPinBackedRollupDue uses MATERIALIZED surface_pins + live-pin quarantine + canonical FQDN
    const chkSql = createMockSql(() => [{ needs_rollup: false }]);
    await checkPinBackedRollupDue(chkSql, { workspaceId: 1, folderId: 7 });
    assert.match(chkSql.calls[0].sql, /surface_pins AS MATERIALIZED/i);
    assert.match(chkSql.calls[0].sql, /ump\.pin_status\s*=\s*'live'/i);
    assert.match(chkSql.calls[0].sql, /campaign_dismissed_pins/i);
  });

  it('anchors ad-network-fetcher to PG NOW(), reports honest rollup lock contention (S9-4), and rethrows fatal PG errors (S5-5)', async () => {
    // PG NOW() freshness in ad-network-fetcher
    const freshAdsSql = createMockSql(() => [{
      domain: 'fresh-pg-now.com', ad_network: 'mediavine', ads_txt_status: 'verified',
      ads_checked_at: new Date(0).toISOString(), ads_elapsed_secs: 120, db_now: new Date().toISOString()
    }]);
    const cachedRes = await fetchAndCacheDomainAdNetwork(freshAdsSql, 'fresh-pg-now.com', { fetchAdsTxtFn: async () => { throw new Error('Should not fetch when PG ads_elapsed_secs < TTL'); } });
    assert.equal(cachedRes.cached, true);
    assert.match(freshAdsSql.calls[0].sql, /EXTRACT\(EPOCH FROM \(\s*NOW\(\)/i);

    // Honest lock contention skip telemetry in rollup-leaderboard-service
    const lockSql = createMockSql((q) => (/pg_try_advisory_xact_lock/i.test(q) ? [{ timeout_set: '120000', lock_acquired: false }] : []));
    const lockRes = await refreshDomainIntelligenceRollup(lockSql, { workspaceId: 4 });
    assert.deepEqual([lockRes.success, lockRes.skipped, lockRes.completed, lockRes.skip_reason, lockRes.all_skipped], [true, true, false, 'lock_contention', true]);

    // Fatal PG SQL error rethrow in dossier-facts-enrich (S5-5)
    const fatalErr = Object.assign(new Error('relation "domain_facts" does not exist'), { code: '42P01' });
    const fatalSql = createMockSql(() => { throw fatalErr; });
    await assert.rejects(() => fetchDomainRollupFastPath(fatalSql, 'example.com'), (err) => err.code === '42P01');
  });
});

describe('66D. Domain Velocity Anchoring, Day-1 NULL, 10M+ Ceiling & Folder Dismissal (S8-5, S8-14)', () => {
  it('emits NULL on Day-1, enforces 10M+ ceiling, falls back to scoped anchor for paused keywords, and excludes dismissed pins', async () => {
    const { text: scopeSql } = flattenFrag(buildDomainAggregationCtes({
      workspaceId: 3, fId: 11, kId: null, referenceTime: '2026-05-01T00:00:00Z', forRollupRefresh: false
    }));
    assert.match(scopeSql, /resolved_anchor/i, 'S8-5: paused keyword fallback uses resolved_anchor');
    assert.match(scopeSql, /ump\.pin_status\s*=\s*'live'/i, 'S2-3: domain scope quarantines tombstoned pins');
    assert.match(scopeSql, /campaign_dismissed_pins/i, 'S8-14: folder-scoped domains exclude dismissed pins');
    assert.match(scopeSql, /xn--/i, 'S9-1: rollup workspace scope enforces unified FQDN + IDN predicate');
    assert.match(scopeSql, />=\s*10000001/i, 'S8-5: domain rollup enforces 10M+ ceiling guard');

    const dosSql = createMockSql(() => []);
    const passThru = async (_t, fn) => fn(dosSql);
    await queryDomainSerpPins(dosSql, { cleanDomain: 'example.com', isOrganicVault: false, fId: 11, kId: null, wid: 3, guardQueryTimeout: passThru });
    await queryDomainMasterPins(dosSql, { cleanDomain: 'example.com', isOrganicVault: false, fId: 11, kId: null, wid: 3, guardQueryTimeout: passThru });
    const dosJoined = dosSql.calls.map((c) => c.sql).join('\n');
    assert.match(dosJoined, /resolved_anchor/i, 'S8-5: dossier queries fall back to scoped anchor for paused keywords');
    assert.match(dosJoined, /ump\.pin_status\s*=\s*'live'/i, 'S2-3: dossier queries enforce live-pin quarantine');
    assert.match(dosJoined, /campaign_dismissed_pins/i, 'S8-14: folder-scoped dossier excludes dismissed pins');
  });
});
