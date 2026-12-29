/**
 * tests/114-v6-wave3-track-a-sql-accelerations.test.mjs
 *
 * Wave 3 Track A — Behavioral & SQL-Contract Verification Suite (`<= 490 NL`, zero `node:fs`):
 *  1. Pulse Breakout Radar (`R2-6` + `V7_LATERAL`): 0 `jsonb_object_agg`, 0 `pa_recent_pdm_3d`,
 *     0 `pa_3d_map`, keyed `LEFT JOIN` CTEs, single-pass 3d PK `CROSS JOIN LATERAL`
 *  2. `domainFactsEligibleCteSql` (`GT-SP-01`) + batched `UNNEST` (`S-05`) wired into
 *     `enrichment-batch-runner.mjs`, `ad-network-fetcher.mjs`, and `whois-resolver.mjs`
 *  3. `queryDomainMasterPins` (`NEW-SPEED-01`): `idx_ump_clean_domain`-driven `ws_pin_scope`
 *  4. K1 `membership_union AS MATERIALIZED` (`R2-S3-P1-06`) + single-pass `listFolderCreatorsWithDiscovery` (`S-01`)
 *  5. Fleet accelerations (`S2-SP-1..8` & `S4 Speedup-2/3/4`): pushed `hasTargets`, single-scan
 *     history baselines, sorted batched `UNNEST` `cluster_seeds`, single-lateral intake dispatch,
 *     and bare-workspace pool predicates.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  querySinglePassBreakoutRadar,
  buildSinglePassBreakoutRadarSqlForTest
} from '../src/modules/pulse/pulse-single-pass-sql.mjs';
import * as pulseHelpers from '../src/modules/pulse/pulse-single-pass-helpers.mjs';
import { sqlFrag, execComposedSql } from '../src/lib/sql-fragments.mjs';
import {
  domainFactsEligibleCteSql,
  runDomainCandidateBatch
} from '../src/modules/domains/enrichment-scope-sql.mjs';
import {
  domainFactsEligibleBatchCteSql,
  queryEligibleDomainFactsBatch
} from '../src/modules/domains/enrichment-due-sql.mjs';
import { runNextUncheckedDomainBatchCore } from '../src/modules/domains/enrichment-batch-runner.mjs';
import { fetchAndCacheDomainAdNetwork } from '../src/modules/domains/ad-network-fetcher.mjs';
import { fetchAndCacheDomainAge } from '../src/modules/domains/whois-resolver.mjs';
import * as wsDomainPins from '../src/modules/domains/workspace-domain-pins-sql.mjs';
import { queryDomainMasterPins } from '../src/modules/domains/dossier-blueprint-queries.mjs';
import { buildFolderPinVelocityAndAggCtesSql } from '../src/modules/keywords/folders-creators-sql.mjs';
import { listFolderCreatorsWithDiscovery } from '../src/modules/keywords/folders-creators-discovery.mjs';
import { buildTaxonomyProbePinsSql } from '../src/modules/fanout/taxonomy-due-scope-sql.mjs';
import { queryFolderTaxonomyTotals } from '../src/modules/keywords/taxonomy-harvester-queries.mjs';
import {
  queryConsolidateCreatorMatrix,
  queryConsolidateTopRisingPins
} from '../scripts/lib/creator-fleet-consolidate-queries.mjs';
import { loadCreatorHistoryBaselinesBatch } from '../scripts/lib/creator-profile-metrics-queries.mjs';
import { resolveSeedsQueue } from '../scripts/lib/cluster-intel-seeds-queue.mjs';
import { fetchIntakeBatchKeywordsForDispatch } from '../scripts/lib/keyword-fleet-dispatch-queries.mjs';
import { discoverOrderedDueVelocityPins } from '../scripts/lib/phase1b-due-pins-sql.mjs';
import { resolveAssignedAccountIds } from '../scripts/lib/creator-velocity-worker-slices.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

async function renderFrag(frag) {
  const spy = createMockSql(() => []);
  await execComposedSql(spy, frag.strings, ...frag.values);
  return { sql: spy.calls[0]?.sql || '', values: spy.calls[0]?.values || [] };
}

describe('114.1 — Pulse Breakout Radar: Zero jsonb_object_agg & Single-Pass 3d PK LATERAL (V7_LATERAL)', () => {
  it('eliminates all 3 jsonb_object_agg maps, pa_recent_pdm_3d, pa_3d_map & RECENT_3D_PDM_CTE_FRAG', async () => {
    assert.equal('RECENT_3D_PDM_CTE_FRAG' in pulseHelpers, false, 'Dead export RECENT_3D_PDM_CTE_FRAG must be removed');

    for (const win of ['24h', '3d']) {
      const built = buildSinglePassBreakoutRadarSqlForTest({ wid: 2, folderIdNum: null, windowParam: win });
      assert.equal(built.window, win);
      const { sql: sqlText } = await renderFrag(built.query);

      assert.equal(/jsonb_object_agg/i.test(sqlText), false, `${win}: must eliminate all jsonb_object_agg maps`);
      assert.equal(/CROSS\s+JOIN\s+winning_serp_agg|CROSS\s+JOIN\s+winning_creator_attr/i.test(sqlText), false, `${win}: must replace CROSS JOIN maps with LEFT JOIN`);
      assert.equal(/\bpa_recent_pdm_3d\b|\bpa_3d_map\b|\bserp_map\b|\battr_map\b/i.test(sqlText), false, `${win}: must remove legacy map/3d CTE names`);
      assert.match(sqlText, /LEFT\s+JOIN\s+winning_serp_agg\s+wsa\s+ON\s+wsa\.pin_id\s*=\s*wpb\.pin_id/i);
      assert.match(sqlText, /LEFT\s+JOIN\s+winning_creator_attr\s+wca\s+ON\s+wca\.clean_handle\s*=/i);

      const liveUniverseFromMatches = sqlText.match(/FROM\s+live_universe\b/gi) || [];
      assert.equal(liveUniverseFromMatches.length, 3, `${win}: live_universe scanned once in gaining_pins + kpis_domains + kpis_cov (zero 4th scan)`);

      if (win === '3d') {
        assert.match(sqlText, /CROSS\s+JOIN\s+LATERAL[\s\S]*FROM\s+pins_daily_metrics\s+r3[\s\S]*r3\.pin_id\s*=\s*lu\.pin_id/i);
        assert.match(sqlText, /LAG\(r3\.save_count\)/i);
        assert.match(sqlText, /10000001/);
        assert.match(sqlText, /LEAST\(75000::bigint/i);
        assert.equal(/FROM\s+pins_daily_metrics\s+r0\b/i.test(sqlText), false, '3d: must eliminate double PDM r0 scan');
      }
    }

    const runSpy = createMockSql((q) => (/SET LOCAL jit/i.test(q) ? [] : [{
      total_active_serp_pins: 10, total_active_serp_slots: 12, pins_gaining_in_window: 1,
      winning_pins: [{ pin_id: '900111222333', title: 'Surge &amp; Win', gains_3d: 90, ws_win_gain: 90, serp_keywords: [], tracked_folders: [] }]
    }]));
    const out = await querySinglePassBreakoutRadar(runSpy, { wid: 2, folderIdNum: null, windowParam: '3d' });
    assert.equal(out.kpis.window, '3d');
    assert.equal(out.winningPins[0].title, 'Surge & Win');
  });
});

describe('114.2 — Index-Driven domainFactsEligibleCteSql (GT-SP-01) & Batched UNNEST (S-05)', () => {
  it('replaces full-workspace ws_admitted_pins scan, removes dead union export, and pre-verifies batch writes fail-closed', async () => {
    assert.equal('buildWorkspaceOwnedExternalDomainsUnionSql' in wsDomainPins, false, 'Dead export buildWorkspaceOwnedExternalDomainsUnionSql must be removed');
    assert.equal(typeof wsDomainPins.buildWorkspaceAdmittedPinsCtesSql, 'function', 'Live export buildWorkspaceAdmittedPinsCtesSql must remain');

    const sql = createMockSql(() => []);
    const wsSingle = domainFactsEligibleCteSql(sql, 'alpha-w3a.com', { workspaceId: 2 });
    assert.equal(/\bws_admitted_pins\b|\bws_owned_keywords\b|\bws_owned_creators\b/i.test(wsSingle.text), false, 'GT-SP-01: must not scan full workspace admitted pins');
    assert.match(wsSingle.text, /FROM domain_intelligence_rollup dir/i);
    assert.match(wsSingle.text, /FROM folder_pinned_domains fpd/i);
    assert.match(wsSingle.text, /FROM workspace_watchlist ww/i);
    assert.match(wsSingle.text, /ump\.clean_domain\s*=\s*u\.domain/i);

    const batchCte = domainFactsEligibleBatchCteSql(sql, ['WWW.Alpha-W3a.COM.', 'alpha-w3a.com', 'beta-w3a.com'], { workspaceId: 2 });
    assert.match(batchCte.text, /UNNEST\(/i);
    assert.ok(batchCte.values.some((v) => Array.isArray(v) && v.length === 2 && v.includes('alpha-w3a.com') && v.includes('beta-w3a.com')));

    const batchSql = createMockSql((q) => {
      if (/SELECT domain FROM eligible_domains/i.test(q)) return [{ domain: 'alpha-w3a.com' }];
      if (/INSERT INTO domain_facts/i.test(q)) return [{ domain: 'alpha-w3a.com', ad_network: 'mediavine', lookup_status: 'resolved', age_status: 'resolved' }];
      return [];
    });
    const setRes = await queryEligibleDomainFactsBatch(batchSql, ['alpha-w3a.com', 'foreign-w3a.com', 'pinterest.com'], { workspaceId: 2 });
    assert.deepEqual([...setRes], ['alpha-w3a.com']);

    // Batch runner pre-verifies owned domains in 1 UNNEST query while foreign/cross-WS domains fall back fail-closed
    const adBatchSql = createMockSql((q) => {
      if (/SELECT domain FROM eligible_domains/i.test(q)) return [{ domain: 'alpha-w3a.com' }];
      if (/INSERT INTO domain_facts/i.test(q)) return [{ domain: 'alpha-w3a.com', current_ad_network: 'mediavine', ad_network: 'mediavine' }];
      return [];
    });
    await runDomainCandidateBatch(adBatchSql, ['alpha-w3a.com', 'foreign-w3a.com'], {
      workspaceId: 2,
      delayFn: async () => {},
      enrichOne: (db, dom) => fetchAndCacheDomainAdNetwork(db, dom, {
        forceRefresh: true,
        workspaceId: 2,
        fetchAdsTxtFn: async () => ({ ok: true, status: 'resolved', content: 'mediavine.com, 123, DIRECT' })
      })
    });
    const adBatchQueries = adBatchSql.calls.filter((c) => /SELECT domain FROM eligible_domains/i.test(c.sql));
    assert.equal(adBatchQueries.length, 1, 'Batch runner must fire strictly 1 batched UNNEST eligibility query');
    const adInserts = adBatchSql.calls.filter((c) => /INSERT INTO domain_facts/i.test(c.sql));
    assert.equal(adInserts.length, 2);
    assert.equal(/domain_intelligence_rollup/i.test(adInserts[0].sql), false, 'Pre-verified alpha-w3a.com skips per-domain eligibility scan');
    assert.match(adInserts[0].sql, /WITH eligible AS \(SELECT 1 AS ok\)/i);
    assert.match(adInserts[1].sql, /FROM domain_intelligence_rollup dir/i, 'Unverified foreign-w3a.com must fall back fail-closed to full eligibility gate');

    // WHOIS unchecked batch runner also pre-verifies via 1 UNNEST query and enforces strict workspaceId parity
    const whoisBatchSql = createMockSql((q) => {
      if (/SELECT sed\.domain/i.test(q)) return [{ domain: 'alpha-w3a.com' }, { domain: 'beta-w3a.com' }];
      if (/SELECT domain FROM eligible_domains/i.test(q)) return [{ domain: 'alpha-w3a.com' }, { domain: 'beta-w3a.com' }];
      if (/INSERT INTO domain_facts/i.test(q)) return [{ domain: 'alpha-w3a.com', lookup_status: 'resolved', age_status: 'resolved' }];
      return [];
    });
    await runNextUncheckedDomainBatchCore(whoisBatchSql, sqlFrag`WITH scoped_external_domains AS (SELECT 1)`, {
      workspaceId: 2,
      batchSize: 5,
      concurrency: 2,
      stalenessWhereFrag: sqlFrag`TRUE`,
      getStats: async () => ({ total_domains: 2, unchecked_domains: 0 }),
      onExternalError: (d) => ({ domain: d, lookup_status: 'failed' }),
      enrichOne: (db, dom) => fetchAndCacheDomainAge(db, dom, {
        forceRefresh: true,
        workspaceId: dom === 'alpha-w3a.com' ? 2 : 3,
        resolveDatesFn: async () => ({ created: '2020-01-01T00:00:00Z', source: 'rdap' })
      })
    });
    const whoisInserts = whoisBatchSql.calls.filter((c) => /INSERT INTO domain_facts/i.test(c.sql));
    assert.equal(whoisInserts.length, 2);
    const alphaInsert = whoisInserts.find((c) => c.values.includes('alpha-w3a.com'));
    const crossWsInsert = whoisInserts.find((c) => c.values.includes('beta-w3a.com'));
    assert.match(alphaInsert.sql, /WITH eligible AS \(SELECT 1 AS ok\)/i, 'Matching workspaceId uses preverified eligibility');
    assert.match(crossWsInsert.sql, /FROM domain_intelligence_rollup dir/i, 'Mismatched workspaceId=3 inside ws=2 batch must fail closed to full gate');
  });
});

describe('114.3 — queryDomainMasterPins (NEW-SPEED-01) & K1 MATERIALIZED + Single-Pass Creators', () => {
  it('drives workspace domain master pins from idx_ump_clean_domain FIRST + 5 EXISTS surfaces before anchors', async () => {
    const domSql = createMockSql(() => []);
    await queryDomainMasterPins(domSql, {
      cleanDomain: 'needle-w3a.com', isOrganicVault: false, fId: null, kId: null, wid: 2, guardQueryTimeout: (e) => { throw e; }
    });
    const q = domSql.calls[0]?.sql || '';
    assert.match(q, /WITH\s+ws_pin_scope\s+AS\s+MATERIALIZED\s*\(\s*SELECT[\s\S]*FROM\s+universal_master_pins\s+ump\s+WHERE\s+ump\.clean_domain\s*=\s*\$\d+/i);
    assert.match(q, /EXISTS\s*\([\s\S]*FROM\s+campaign_tracked_pins\s+ctp/i);
    assert.match(q, /EXISTS\s*\([\s\S]*FROM\s+workspace_watchlist\s+ww/i);
    assert.match(q, /EXISTS\s*\([\s\S]*FROM\s+workspace_newborn_pins\s+wnp/i);
    assert.match(q, /EXISTS\s*\([\s\S]*FROM\s+workspace_creator_tracked_pins\s+wctp/i);
    assert.match(q, /EXISTS\s*\([\s\S]*FROM\s+keyword_serp_positions\s+ksp_ws/i);
    assert.match(q, /WHERE\s+pa\.anchor_ts\s+IS\s+NULL/i, 'Paused-keyword fallback lateral must short-circuit on active anchors');
    assert.ok(q.indexOf('ump.clean_domain =') < q.indexOf('ws_dom_anchors'), 'Domain filter must precede anchors CTE');

    const linklessSql = createMockSql(() => []);
    await queryDomainMasterPins(linklessSql, {
      cleanDomain: null, isOrganicVault: true, fId: null, kId: null, wid: 2, guardQueryTimeout: (e) => { throw e; }
    });
    assert.match(linklessSql.calls[0].sql, /WITH\s+ws_pin_scope\s+AS\s+MATERIALIZED\s*\([\s\S]*UNION\s+ALL/i, 'Organic linkless vault preserves ws_pin_scope union');
  });

  it('adds AS MATERIALIZED to K1 membership_union across creators & taxonomy and merges listFolderCreatorsWithDiscovery into 1 SQL query', async () => {
    const mockSql = createMockSql(() => []);
    const fcFrag = buildFolderPinVelocityAndAggCtesSql(mockSql, 10, 2);
    assert.match(fcFrag.text, /membership_union\s+AS\s+MATERIALIZED/i);
    assert.match(fcFrag.text, /aggregated_creators\s+AS\s+MATERIALIZED/i);

    const taxPlan = {
      active: true, includeRelated: true, activeFolderIds: [10], activeFolderRelatedIds: [10],
      presence: { hasIgnoredPins: true, hasDismissedPins: true, hasCrawledSeeds: true, hasNewbornPins: true, hasTrackedPins: true }
    };
    const taxProbe = buildTaxonomyProbePinsSql(mockSql, { wid: 2, fid: 10, plan: taxPlan, surface: 'all' });
    assert.match(taxProbe.text, /membership_union\s+AS\s+MATERIALIZED/i);

    const harvSql = createMockSql(() => [{ total: 0, mapped: 0, standalone: 0, unmapped: 0, pending: 0 }]);
    await queryFolderTaxonomyTotals(harvSql, { workspaceId: 2, folderId: 10, includeRelated: true, surface: 'all' });
    assert.match(harvSql.calls[0].sql, /scoped_pins\s+AS\s+MATERIALIZED/i);
    assert.match(harvSql.calls[0].sql, /membership_union\s+AS\s+MATERIALIZED/i);

    const discSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 2, name: 'Camp', metadata: {} }];
      if (/FROM folder_creators_serp fcs/i.test(q)) {
        return [
          { id: 'serp_alice', competitor_id: null, username: 'alice', pin_count: 5, is_linked: false, is_origin_creator: true, is_saved_by_pinner: false },
          { id: '202', competitor_id: 202, username: 'linked_zero', pin_count: 0, is_linked: true, is_origin_creator: false, is_saved_by_pinner: false }
        ];
      }
      return [];
    });
    const res = await listFolderCreatorsWithDiscovery(discSql, 10, { workspaceId: 2 });
    const discoveryQueries = discSql.calls.filter((c) => /all_folder_pins\s+AS\s+MATERIALIZED/i.test(c.sql));
    assert.equal(discoveryQueries.length, 1, 'S-01: listFolderCreatorsWithDiscovery must execute strictly 1 discovery+linked query');
    assert.match(discoveryQueries[0].sql, /serp_rows\s+AS\s+MATERIALIZED/i);
    assert.match(discoveryQueries[0].sql, /linked_only_rows\s+AS/i);
    assert.deepEqual(res.creators.map((c) => c.username), ['alice', 'linked_zero']);
  });
});

describe('114.4 — Fleet Query Speedups (S2-SP-1..8 & S4 Speedup-2/3/4)', () => {
  it('pushes hasTargets into winners_agg & catalog_agg and collapses history baselines to 1 scan', async () => {
    const targetSql = createMockSql(() => []);
    await queryConsolidateCreatorMatrix(targetSql, '@Chef_B, chef_a');
    const q = targetSql.calls[0].sql;
    const winnersBlock = q.slice(q.indexOf('winners_agg AS'), q.indexOf('catalog_agg AS'));
    const catalogBlock = q.slice(q.indexOf('catalog_agg AS'), q.indexOf('SELECT', q.indexOf('catalog_agg AS') + 30));
    assert.match(winnersBlock, /LOWER\(TRIM\(BOTH FROM REPLACE\(COALESCE\(ump\.creator_username, ''\), '@', ''\)\)\)\s*=\s*ANY\(/i);
    assert.match(catalogBlock, /WHERE\s+cp\.username\s*=\s*ANY\(/i);

    const unscopedSql = createMockSql(() => []);
    await queryConsolidateCreatorMatrix(unscopedSql, '');
    assert.equal(/=\s*ANY\(/i.test(unscopedSql.calls[0].sql), false, 'Unscoped consolidate matrix omits ANY filter');

    const risingSql = createMockSql(() => []);
    await queryConsolidateTopRisingPins(risingSql, 'chef_a');
    assert.match(risingSql.calls[0].sql, /LOWER\(TRIM\(BOTH FROM REPLACE\(COALESCE\(ump\.creator_username, ''\), '@', ''\)\)\)\s*=\s*ANY\(/i);

    const histSql = createMockSql(() => [
      { competitor_id: 11, prior_24h: { monthly_reach: 5000 }, baseline_7d: { monthly_reach: 4200 } }
    ]);
    const histMap = await loadCreatorHistoryBaselinesBatch(histSql, [20, 11, 11]);
    const histQuery = histSql.calls[0].sql;
    assert.equal((histQuery.match(/FROM\s+competitor_history_snapshots\b/gi) || []).length, 1, 'Must scan competitor_history_snapshots strictly once');
    assert.match(histQuery, /WINDOW\s+w_desc\s+AS/i);
    assert.deepEqual(histMap.get(11), { prior24h: { monthly_reach: 5000 }, baseline7d: { monthly_reach: 4200 } });
  });

  it('batches sorted UNNEST cluster_seeds inserts, collapses 5 intake subqueries to 1 LATERAL, and aligns mod20/bare predicates', async () => {
    const rawSeedSql = createMockSql(() => []);
    await resolveSeedsQueue({
      sql: rawSeedSql,
      sqlWithRetry: (fn) => fn(),
      crawlMode: 'watchlist_pins',
      workspaceFilterId: 1,
      folderFilterId: null,
      rawIdsAll: ['900000000003', '900000000001', '900000000002', '900000000001'],
      shardIdx: null,
      shardTot: 1,
      buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id }))
    });
    const rawInserts = rawSeedSql.calls.filter((c) => /INSERT\s+INTO\s+cluster_seeds/i.test(c.sql));
    assert.equal(rawInserts.length, 1, 'Target rawIdsAll must execute 1 batched UNNEST insert');
    assert.match(rawInserts[0].sql, /FROM\s+UNNEST\([\s\S]*ORDER\s+BY\s+u\.pin_id\s+ASC/i);
    assert.deepEqual(rawInserts[0].values[0], ['900000000001', '900000000002', '900000000003']);

    const campSeedSql = createMockSql((q) => {
      if (/FROM\s+campaign_pin_graph_seeds/i.test(q)) {
        return [
          { pin_id: '800000000009', label: 'Nine', workspace_id: 2, folder_id: 5 },
          { pin_id: '800000000002', label: 'Two', workspace_id: 2, folder_id: 5 }
        ];
      }
      return [];
    });
    await resolveSeedsQueue({
      sql: campSeedSql,
      sqlWithRetry: (fn) => fn(),
      crawlMode: 'campaign',
      workspaceFilterId: 2,
      folderFilterId: 5,
      rawIdsAll: [],
      shardIdx: null,
      shardTot: 1,
      buildTargetPinSeeds: () => []
    });
    const campInserts = campSeedSql.calls.filter((c) => /INSERT\s+INTO\s+cluster_seeds/i.test(c.sql));
    assert.equal(campInserts.length, 1, 'Campaign seeds must execute 1 batched UNNEST insert');
    assert.match(campInserts[0].sql, /FROM\s+UNNEST\([\s\S]*ORDER\s+BY\s+u\.pin_id\s+ASC/i);
    assert.deepEqual(campInserts[0].values[0], ['800000000002', '800000000009']);

    const intakeSql = createMockSql(() => [
      {
        id: 77, keyword: 'linen drapes', category: 'Home', metadata: {}, wk_is_active: true, wk_metadata: {},
        effective_serp_top_n: 30, linked_folder_count: 1,
        has_active_serp_folder: true, has_active_velocity_folder: false, has_active_campaign_folder: true
      }
    ]);
    const intakeOut = await fetchIntakeBatchKeywordsForDispatch(intakeSql, { workspaceId: 2, intakeBatchId: 'intake_ws_2_a' });
    const intakeQ = intakeSql.calls[0].sql;
    assert.match(intakeQ, /LEFT\s+JOIN\s+LATERAL[\s\S]*kf_agg\s+ON\s+TRUE/i);
    assert.equal((intakeQ.match(/JOIN\s+keyword_folders\b/gi) || []).length, 1, 'Must collapse all 5 folder subqueries into 1 lateral');
    assert.equal(intakeOut.serpTargetRows.length, 1);
    assert.equal(intakeOut.velocityTargetRows.length, 0);

    const poolSql = createMockSql(() => []);
    await discoverOrderedDueVelocityPins(poolSql, { mode: 'keyword_sweep', workspaceId: 2 });
    const wnpCall = poolSql.calls.find((c) => /FROM\s+workspace_newborn_pins\s+wnp/i.test(c.sql));
    assert.ok(wnpCall, 'discoverOrderedDueVelocityPins must query workspace_newborn_pins');
    assert.match(wnpCall.sql, /wnp\.stage\s+IN\s*\('discovered',\s*'watchlist',\s*'promoted'\)/i);
    assert.match(wnpCall.sql, /wnp\.workspace_id\s*=\s*\$/i);

    const sliceSql = createMockSql(() => []);
    await resolveAssignedAccountIds(sliceSql, { mode: 'creator_sweep', folderIdInput: null, workspaceIdInput: 2, workerIndex: 0, workerTotal: 4 });
    assert.match(sliceSql.calls[0].sql, /WITH\s+candidate_creator_ids\s+AS/i);
  });
});
