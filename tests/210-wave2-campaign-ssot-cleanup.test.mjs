/**
 * tests/210-wave2-campaign-ssot-cleanup.test.mjs
 *
 * Wave 2 Campaign Workspace SQL & UI SSOT Consolidation Offline Behavioral Suite
 * (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. `monopoly_domain_count` L0 SSOT (`canonicalExternalDomainSql` + `eligibleExternalDomainSql` + `NOT bp.is_linkless`)
 *     & canonical `PLACEHOLDER_DOMAIN_LIST` linkless predicate parity.
 *  2. `buildCampaignUnifiedSeedCountsCteSql` `folderPinsCteName: 'folder_pins'` reuse (0 second `keyword_serp_positions` scan).
 *  3. Shared `hydration-sql.mjs` Day-1 + `10M+` ceiling + `25,000` cap helper parity across
 *     `folders-crossover-page-sql.mjs` & `workspace-velocity-lateral-sql.mjs`; zero small-vs-large summary divergence.
 *  4. Runtime `window.PAE` SERP badge helpers (`pae-serp-badges.js`), `folders-crossover-table` (0 `setBefore`),
 *     `keywords-client-studio-v6` delegation, 0 shadowing formatters & `serp-grace-expr.mjs` parity.
 *  5. Deletion of all 6 dead 10-row client fallback loops + Wave 1 pre-hydration `'—'` guard + strict `crossoverPagination`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  PLACEHOLDER_DOMAIN_LIST,
  extractCandidateHostname,
  isOrganicLinklessDomain
} from '../src/domain/normalizers-linkless.mjs';
import {
  PINTEREST_INTERNAL_DOMAIN_SQL_REGEX,
  isPinterestInternalDomain
} from '../src/domain/pin-intelligence-domain.mjs';
import {
  PINTEREST_METRIC_CEILING,
  DAILY_VELOCITY_CAP,
  buildDay1AnchorBlockedSql,
  buildFastUmpVelocityExprSql
} from '../src/lib/hydration-sql.mjs';
import { buildWorkspaceDailyVelocityLateralSql } from '../src/modules/workspaces/workspace-velocity-lateral-sql.mjs';
import { buildCampaignUnifiedSeedCountsCteSql } from '../src/modules/workspaces/seed-ownership-sql.mjs';
import { buildFolderPinsAndEntityCtesSql } from '../src/modules/keywords/folders-read-counters-sql.mjs';
import { querySingleFolderWithCounts } from '../src/modules/keywords/folders-read-sql.mjs';
import {
  buildCampaignSummaryCtesSql,
  buildCrossoverBaseFlagsExprSql,
  buildCrossoverPin3dMetricsCteSql,
  buildCrossoverSqlFilterWhere,
  buildCrossoverSqlOrderBy
} from '../src/modules/keywords/folders-crossover-page-sql.mjs';
import { queryAggregatedFolderPins } from '../src/modules/keywords/folders-crossover-sql.mjs';
import { buildFolderCrossoverMatrix } from '../src/modules/keywords/folders-crossover-builders.mjs';
import { parseCrossoverQueryOptions } from '../src/modules/keywords/folders-crossover-query.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getFoldersCrossoverTableHtml } from '../src/ui/folders/folders-crossover-table.mjs';
import { getFoldersClientDismissMembers } from '../src/ui/folders/folders-client-dismiss.mjs';
import { getKeywordsClientSerpFilterMembers } from '../src/ui/keywords/keywords-client-serp-filters.mjs';
import { getKeywordsClientDashboardMembers } from '../src/ui/keywords/keywords-client-dashboard.mjs';
import { gracePredExpr, graceLabelExpr, vaultLabelExpr } from '../src/ui/shared/serp-grace-expr.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

function bootShellWindow() {
  const win = {
    location: { pathname: '/campaigns/210', search: '', href: 'https://app.example.com/campaigns/210', origin: 'https://app.example.com' },
    history: { replaceState: () => {}, pushState: () => {} },
    addEventListener: () => {},
    dispatchEvent: () => {}
  };
  win.window = win;
  const ctx = vm.createContext({ window: win, globalThis: win, document: { addEventListener: () => {}, querySelector: () => null }, URLSearchParams, console });
  vm.runInContext(PAE_SHELL_TEXT, ctx);
  return win;
}

function bootStudio(asset, factoryExpr, pathname) {
  return instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset(asset).code,
    factoryExpr,
    pathname
  });
}

describe('210.1 Monopoly Domain Count L0 SSOT & Canonical Linkless Predicate', () => {
  it('computes monopoly_domain_count via sibling eligible_domains_agg (canonicalExternalDomainSql + eligibleExternalDomainSql + NOT is_linkless) and aligns linkless tokens', async () => {
    const sql = createMockSql(() => []);
    await sql`WITH ${buildCampaignSummaryCtesSql(sql)} SELECT * FROM campaign_summary`;
    const sumCall = sql.calls[0];
    assert.match(sumCall.sql, /eligible_domains_agg AS \(/i, 'Must emit sibling eligible_domains_agg CTE');
    assert.match(sumCall.sql, /SELECT DISTINCT bp\.clean_dom_low AS clean_domain\s+FROM base_pins bp\s+WHERE bp\.clean_dom_low IS NOT NULL AND COALESCE\(bp\.is_linkless, FALSE\) = FALSE\s+OFFSET 0/i);
    assert.match(sumCall.sql, /REGEXP_REPLACE\([\s\S]*'\^www\\\.'/i, 'Must apply canonicalExternalDomainSql ^www. stripping');
    assert.match(sumCall.sql, /COALESCE\(\(SELECT eda\.monopoly_domain_count FROM eligible_domains_agg eda\), 0\)::int AS monopoly_domain_count/i);
    assert.equal(sumCall.sql.includes("NOT IN ('pinterest.com'"), false, 'Must delete old hardcoded pinterest.com exclusion list');
    assert.ok(sumCall.values.includes(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX), 'eligibleExternalDomainSql must bind canonical Pinterest internal host regex');
    assert.ok(sumCall.values.some((v) => Array.isArray(v) && PLACEHOLDER_DOMAIN_LIST.every((tok) => v.includes(tok))), 'eligibleExternalDomainSql must bind PLACEHOLDER_DOMAIN_LIST');

    // Verify JS parity for regional Pinterest, pinimg, www. dedup & linkless placeholders
    assert.deepEqual([
      isPinterestInternalDomain('pinterest.co.uk'),
      isPinterestInternalDomain('i.pinimg.com'),
      isPinterestInternalDomain('pin.it'),
      isPinterestInternalDomain('shop.com'),
      extractCandidateHostname('https://www.shop.com/path') === extractCandidateHostname('shop.com'),
      isOrganicLinklessDomain('uploaded by pinner'),
      isOrganicLinklessDomain('localhost')
    ], [true, true, true, false, true, true, true]);

    // Verify canonical PLACEHOLDER_DOMAIN_LIST tokens in buildCrossoverSqlFilterWhere & buildCrossoverSqlOrderBy
    const mFilt = createMockSql(() => []);
    await mFilt`SELECT 1 FROM base_pins bp WHERE ${buildCrossoverSqlFilterWhere(mFilt, parseCrossoverQueryOptions({ domain: '__linkless__' }))}`;
    const mOrd = createMockSql(() => []);
    await mOrd`SELECT 1 FROM base_pins bp ORDER BY ${buildCrossoverSqlOrderBy(mOrd, 'linkless_first', '24h')}`;
    const expectedIn = ['', ...PLACEHOLDER_DOMAIN_LIST].map((t) => `'${t}'`).join(', ');
    const expectedPred = `(bp.is_linkless = TRUE OR LOWER(BTRIM(COALESCE(bp.domain, ''))) IN (${expectedIn}))`;
    assert.ok(mFilt.calls[0].sql.includes(expectedPred), 'domain=__linkless__ must emit exact PLACEHOLDER_DOMAIN_LIST predicate');
    assert.ok(mOrd.calls[0].sql.includes(expectedPred), 'sort=linkless_first must emit exact PLACEHOLDER_DOMAIN_LIST predicate');
  });
});

describe('210.2 Unified Seed Counts CTE Reuse (Zero Second keyword_serp_positions Scan)', () => {
  it('reuses folder_pins in buildCampaignUnifiedSeedCountsCteSql and emits exactly 1 keyword_serp_positions scan in buildFolderPinsAndEntityCtesSql', async () => {
    const leanSql = createMockSql(() => []);
    const cpgsWhere = leanSql`s.folder_id = ${210} AND s.workspace_id = ${1}`;
    const ctpWhere = leanSql`ct.folder_id = ${210} AND ct.workspace_id = ${1}`;
    await leanSql`WITH ${buildCampaignUnifiedSeedCountsCteSql(leanSql, 1, { foldersCteName: 'scoped_folders', cteName: 'seed_counts', folderPinsCteName: 'folder_pins', cpgsWhereSql: cpgsWhere, ctpWhereSql: ctpWhere })} SELECT * FROM seed_counts`;
    const leanText = leanSql.calls[0].sql;
    assert.match(leanText, /seed_counts AS \([\s\S]*COUNT\(DISTINCT u\.seed_pin_id\)::int AS pin_graph_seeds_count/i);
    assert.match(leanText, /FROM folder_pins fp\s+JOIN cluster_seeds cs ON cs\.pin_id = fp\.pin_id AND cs\.last_crawled_at IS NOT NULL\s+WHERE fp\.has_non_related = TRUE/i);
    assert.match(leanText, /FROM campaign_tracked_pins ct[\s\S]*JOIN cluster_seeds cs ON cs\.pin_id = ct\.pin_id AND cs\.last_crawled_at IS NOT NULL/i);
    assert.equal(/keyword_serp_positions|workspace_newborn_pins|_crawled_cs AS MATERIALIZED/i.test(leanText), false, 'Lean folderPinsCteName mode must omit second KSP/WNP scans and _crawled_cs materialization');
    assert.throws(() => buildCampaignUnifiedSeedCountsCteSql(leanSql, 1, { folderPinsCteName: 'folder_pins; DROP TABLE x' }), /Invalid SQL/i);

    // Fallback mode (folderPinsCteName omitted) still delegates to buildCampaignUnifiedSeedsCteSql
    const fullSql = createMockSql(() => []);
    await fullSql`WITH ${buildCampaignUnifiedSeedCountsCteSql(fullSql, 1, { foldersCteName: 'scoped_folders', cteName: 'seed_counts' })} SELECT * FROM seed_counts`;
    assert.match(fullSql.calls[0].sql, /seed_counts_entries AS \(/i);

    // Full header counter CTEs & querySingleFolderWithCounts emit 0 keyword_serp_positions scans after folder_pins (zero second scan in seed_counts)
    const headerSql = createMockSql(() => []);
    await headerSql`WITH ${buildFolderPinsAndEntityCtesSql(headerSql, { wid: 1, isSingle: true, fid: 210 })} SELECT * FROM combined_summary`;
    const hText = headerSql.calls[0].sql;
    const fpIdx = hText.indexOf('folder_pins AS MATERIALIZED');
    const scIdx = hText.indexOf('seed_counts AS (');
    assert.ok(fpIdx > 0 && scIdx > fpIdx, 'seed_counts CTE must be emitted after folder_pins AS MATERIALIZED');
    assert.equal((hText.slice(scIdx).match(/\bkeyword_serp_positions\b/gi) || []).length, 0, 'seed_counts & downstream counter CTEs must perform 0 keyword_serp_positions scans');

    const singleSql = createMockSql(() => []);
    await querySingleFolderWithCounts(singleSql, { fid: 210, wid: 1 });
    const sText = singleSql.calls[0].sql;
    const sScIdx = sText.indexOf('seed_counts AS (');
    assert.ok(sScIdx > 0, 'querySingleFolderWithCounts must include seed_counts CTE');
    assert.equal((sText.slice(sScIdx).match(/\bkeyword_serp_positions\b/gi) || []).length, 0, 'querySingleFolderWithCounts must perform 0 keyword_serp_positions scans in/after seed_counts');
  });
});

describe('210.3 Shared Day-1 + Ceiling/Cap SQL Helper Parity & Zero Small-Campaign Summary Divergence', () => {
  it('shares buildDay1AnchorBlockedSql & buildFastUmpVelocityExprSql across crossover and lateral SQL and locks single-page === multi-page summary SSOT', async () => {
    const latDay1 = buildDay1AnchorBlockedSql({
      anchorDateExpr: 'pa.anchor_date', lastScrapedAtExpr: 'ump.last_scraped_at',
      firstDiscoveredAtExpr: 'ump.first_discovered_at', blockNullAnchor: true, blockTodayAnchor: false
    });
    assert.ok(latDay1.includes('(pa.anchor_date)::date IS NULL'));
    assert.equal(latDay1.includes(">=\n") || latDay1.includes(">= (NOW() AT TIME ZONE 'UTC')::date"), false);

    const umpDay1 = buildDay1AnchorBlockedSql({
      anchorDateExpr: 'cp.ws_anchor_date', lastScrapedAtExpr: 'ump.last_scraped_at',
      firstDiscoveredAtExpr: 'ump.first_discovered_at', blockNullAnchor: true, blockTodayAnchor: true
    });
    assert.ok(umpDay1.includes('(cp.ws_anchor_date)::date IS NULL'), 'buildCrossoverBaseFlagsExprSql Day-1 guard must fail closed on NULL ws_anchor_date');
    assert.ok(umpDay1.includes("(cp.ws_anchor_date)::date >= (NOW() AT TIME ZONE 'UTC')::date"));
    assert.ok(umpDay1.includes('ump.first_discovered_at IS NOT NULL'));

    const dblExpr = buildFastUmpVelocityExprSql({ countExpr: 'ump.save_count', velExpr: 'ump.daily_save_velocity', deltaExpr: 'ump.delta_saves_24h', lastScrapedAtExpr: 'ump.last_scraped_at', outputType: 'double precision' });
    const bigExpr = buildFastUmpVelocityExprSql({ countExpr: 'ump.repin_count', velExpr: 'ump.daily_repin_velocity', deltaExpr: 'ump.delta_repins_24h', blockedExpr: 'is_blocked', lastScrapedAtExpr: 'ump.last_scraped_at', outputType: 'bigint' });
    for (const expr of [dblExpr, bigExpr]) {
      assert.ok(expr.includes(`>= ${PINTEREST_METRIC_CEILING}`), 'Must apply PINTEREST_METRIC_CEILING both-endpoint suppression');
      assert.ok(expr.includes(`LEAST(${DAILY_VELOCITY_CAP}::`), 'Must clamp to DAILY_VELOCITY_CAP');
    }
    assert.ok(bigExpr.includes('WHEN is_blocked THEN NULL::bigint'));

    // Verify all SQL builders emit the exact shared fail-closed helper SQL (matching workspace-velocity-lateral-sql)
    const mCross = createMockSql(() => []);
    await mCross`SELECT ${buildCrossoverBaseFlagsExprSql(mCross, { livePinSql: mCross`(ump.pin_status = 'live')` })}`;
    assert.ok(mCross.calls[0].sql.includes(umpDay1), 'folders-crossover-page-sql must delegate Day-1 guard with blockNullAnchor: true');
    assert.ok(mCross.calls[0].sql.includes('(cp.ws_anchor_date)::date IS NULL'), 'buildCrossoverBaseFlagsExprSql must block NULL ws_anchor_date');
    assert.ok(mCross.calls[0].sql.includes(dblExpr), 'folders-crossover-page-sql must delegate fast_vel_24h to buildFastUmpVelocityExprSql');

    const m3d = createMockSql(() => []);
    await m3d`WITH ${buildCrossoverPin3dMetricsCteSql(m3d)} SELECT * FROM pin_3d_metrics`;
    const sql3d = m3d.calls[0].sql;
    assert.ok(sql3d.includes('OR p3.ws_anchor_date IS NULL OR p3.latest_saves_date <= p3.ws_anchor_date'), 'pin_3d_metrics saves CASE must fail closed on NULL ws_anchor_date');
    assert.ok(sql3d.includes('OR p3.ws_anchor_date IS NULL OR p3.latest_repins_date <= p3.ws_anchor_date'), 'pin_3d_metrics repins CASE must fail closed on NULL ws_anchor_date');
    assert.ok(sql3d.includes("AND br.ws_anchor_date IS NOT NULL AND br.ws_anchor_date < (NOW() AT TIME ZONE 'UTC')::date"), 'pin_3d_metrics outer WHERE must require br.ws_anchor_date IS NOT NULL');

    const mLat = createMockSql(() => []);
    await mLat`SELECT 1 FROM universal_master_pins ump ${buildWorkspaceDailyVelocityLateralSql(mLat, { anchorDateCol: 'pa.anchor_date', umpAlias: 'ump' })}`;
    assert.ok(mLat.calls[0].sql.includes(latDay1), 'workspace-velocity-lateral-sql must delegate Day-1 guard to buildDay1AnchorBlockedSql');
    assert.ok(mLat.calls[0].sql.includes(`>= ${PINTEREST_METRIC_CEILING}`) && mLat.calls[0].sql.includes(`LEAST(${DAILY_VELOCITY_CAP}::double precision`));

    // Verify queryAggregatedFolderPins omits pin_3d_metrics on 24h/all, keeps 0 PDM in base_raw/base_pins, and gates shared_24h_vel strictly via needs_shared_24h_esc
    for (const win of ['24h', 'all']) {
      const mPage = createMockSql(() => []);
      await queryAggregatedFolderPins(mPage, 210, 1, { queryOpts: parseCrossoverQueryOptions({ window: win, page: 1, page_size: 10 }) });
      const fullSql = mPage.calls[0].sql;
      const baseRawIdx = fullSql.indexOf('base_raw AS MATERIALIZED');
      const sharedIdx = fullSql.indexOf('shared_24h_vel AS MATERIALIZED');
      const basePinsIdx = fullSql.indexOf('base_pins AS MATERIALIZED');
      const pagedIdx = fullSql.indexOf('paged_pins AS MATERIALIZED');
      assert.ok(baseRawIdx > 0 && sharedIdx > baseRawIdx && basePinsIdx > sharedIdx && pagedIdx > basePinsIdx, `Expected Two-Tier shared_24h_vel sibling CTE in ${win} SQL`);
      assert.equal(fullSql.includes('pin_3d_metrics'), false, `${win} must omit pin_3d_metrics`);
      assert.equal(fullSql.slice(baseRawIdx, sharedIdx).includes('pins_daily_metrics'), false, `${win} base_raw must have 0 pins_daily_metrics scans`);
      assert.equal(fullSql.slice(basePinsIdx, pagedIdx).includes('pins_daily_metrics'), false, `${win} base_pins..paged_pins must have 0 pins_daily_metrics scans`);
      assert.match(fullSql.slice(sharedIdx, basePinsIdx), /WHERE br\.needs_shared_24h_esc/i);
    }
    const mWarmAll = createMockSql(() => []);
    await queryAggregatedFolderPins(mWarmAll, 210, 1, { queryOpts: parseCrossoverQueryOptions({ window: 'all', page: 1, page_size: 10 }), skipSummary: true });
    const warmSql = mWarmAll.calls[0].sql;
    assert.equal(warmSql.includes('shared_24h_vel'), false, 'Warm window=all with skipSummary=true must omit shared_24h_vel');
    assert.equal(warmSql.slice(0, warmSql.indexOf('paged_pins AS MATERIALIZED')).includes('pins_daily_metrics'), false);

    // Zero preferAnchoredPage24hSaves / small-campaign vs multi-page summary divergence
    const folder = { id: 210, workspace_id: 1, name: 'Parity Camp', created_at: '2026-12-01T00:00:00Z' };
    const kws = [{ id: 1, keyword: 'linen' }];
    const pins = [
      { pin_id: '210000000001', title: 'Anchored Existing WS Pin', domain: 'shop.com', save_count: 1921, repin_count: 200, daily_save_velocity: 921, delta_saves_24h: 921, gains_3d: 1400, rankings: [{ keyword_id: 1, keyword: 'linen', rank_position: 1, is_displaced: false }] },
      { pin_id: '210000000002', title: 'Normal Pin', domain: 'shop.com', save_count: 500, repin_count: 50, daily_save_velocity: 20, delta_saves_24h: 20, gains_3d: 60, rankings: [{ keyword_id: 1, keyword: 'linen', rank_position: 2, is_displaced: false }] }
    ];
    const mkSum = (n) => ({
      total_unique_pins: n, unique_creative_pins_count: n, active_pins_count: 1, vault_pins_count: 1, newborn_pins_count: 0, related_pins_count: 0,
      avg_daily_velocity: 20, saves_24h_total: 20, saves_24h_cov: 1, repins_24h_total: 5, repins_24h_cov: 1,
      saves_3d_total: null, saves_3d_cov: 0, repins_3d_total: null, repins_3d_cov: 0, total_saves_all: 2421, total_repins_all: 250
    });
    const smallMat = await buildFolderCrossoverMatrix({ sql: createMockSql(() => []), folder, folderKeywords: kws, totalKeywords: 1, workspaceId: 1, pinRows: pins, sqlFilteredTotal: 2, sqlSummary: mkSum(2) });
    const largeMat = await buildFolderCrossoverMatrix({ sql: createMockSql(() => []), folder, folderKeywords: kws, totalKeywords: 1, workspaceId: 1, pinRows: pins, sqlFilteredTotal: 50, sqlSummary: mkSum(50) });
    assert.deepEqual(smallMat.summary.multi_window_gains['24h'], largeMat.summary.multi_window_gains['24h']);
    assert.deepEqual(smallMat.summary.multi_window_gains['3d'], largeMat.summary.multi_window_gains['3d']);
    assert.equal(smallMat.summary.multi_window_gains['24h'].saves, 20, 'Must NEVER override sqlSummary with page-summed 941');
    assert.equal(smallMat.summary.multi_window_gains['3d'].saves, null);
    assert.equal(smallMat.summary.avg_daily_velocity, largeMat.summary.avg_daily_velocity);

    // Omitting sqlSummary yields clean zero/null defaults instead of JS page rollup
    const noSumMat = await buildFolderCrossoverMatrix({ sql: createMockSql(() => []), folder, folderKeywords: kws, totalKeywords: 1, workspaceId: 1, pinRows: pins });
    assert.deepEqual(
      [noSumMat.summary.active_pins_count, noSumMat.summary.avg_daily_velocity, noSumMat.summary.multi_window_gains['24h'].saves, noSumMat.summary.multi_window_gains['3d'].saves],
      [0, null, null, null]
    );
  });
});

describe('210.4 Runtime window.PAE SERP Badges, Zero setBefore, Zero Shadowing Formatters & serp-grace-expr Parity', () => {
  it('validates all 6 window.PAE badge helpers, extended formatKeywordSearchVolume, folders-crossover-table, keywords studio delegation & zero shadowing', () => {
    const win = bootShellWindow();
    const { PAE } = win;
    const pNewborn = { is_newborn_only: true, newborn_surface: 'Related' };
    const pDual = { is_displaced: false, rank_position: 2, guest_rank_position: 4 };
    const pAuth = { is_displaced: false, rank_position: 3, guest_rank_position: null };
    const pGuest = { is_displaced: false, rank_position: null, guest_rank_position: 6 };
    const pGrace = { is_displaced: false, serp_presence: 'grace', rank_position: null, guest_rank_position: null, last_known_rank: 5 };
    const pGraceGuest = { is_displaced: false, rank_position: null, guest_rank_position: null, last_known_guest_rank: 8 };
    const pGraceNoRank = { is_displaced: false, serp_presence: 'grace', rank_position: null, guest_rank_position: null };
    const pDispDual = { is_displaced: true, last_known_rank: 4, last_known_guest_rank: 9, displaced_origin: 'dual' };
    const pDispAuth = { is_displaced: true, last_known_rank: 7, displaced_origin: 'auth_only' };
    const pDispGuest = { is_displaced: true, last_known_guest_rank: 11, displaced_origin: 'guest_only' };
    const pDispOriginOnly = { is_displaced: true, displaced_origin: 'dual' };
    const pDispUnres = { is_displaced: true, is_unresolved_guest: true };

    assert.deepEqual(
      [pNewborn, pDual, pAuth, pGuest, pGrace, pDispDual].map((p) => PAE.getPinSerpPresence(p)),
      ['newborn', 'dual', 'auth_only', 'guest_only', 'grace', 'displaced']
    );
    assert.deepEqual(
      [pGrace, pGraceGuest, pGraceNoRank, pAuth, pDispDual, pNewborn].map((p) => PAE.isPinInGrace(p)),
      [true, true, true, false, false, false]
    );
    assert.deepEqual([pGrace, pGraceGuest, pGraceNoRank].map((p) => PAE.formatGraceLabel(p)), ['Holding · Last #5', 'Holding · Last #8', 'Holding']);
    assert.deepEqual(
      [pDispDual, pDispAuth, pDispGuest, pDispUnres, { is_displaced: true }].map((p) => PAE.formatDisplacedOriginLabel(p)),
      ['Vault · Dual', 'Vault · Auth', 'Vault · Guest', 'Vault · Guest', 'Vault']
    );
    assert.deepEqual(
      [
        PAE.formatVaultRankSummary(pDispDual),
        PAE.formatVaultRankSummary(pDispAuth),
        PAE.formatVaultRankSummary(pDispGuest),
        PAE.formatVaultRankSummary(pDispOriginOnly),
        PAE.formatVaultRankSummary(pDispOriginOnly, { fallbackToOrigin: true })
      ],
      ['Was Auth #4 · Guest #9', 'Was Auth #7', 'Was Guest #11', '', 'Vault · Dual']
    );
    assert.deepEqual(
      [
        PAE.formatPrimarySerpRankLabel(pNewborn),
        PAE.formatPrimarySerpRankLabel(pNewborn, { formatNewbornSurface: () => 'Homefeed' }),
        PAE.formatPrimarySerpRankLabel(pDispDual),
        PAE.formatPrimarySerpRankLabel(pDispOriginOnly),
        PAE.formatPrimarySerpRankLabel(pGrace),
        PAE.formatPrimarySerpRankLabel(pAuth),
        PAE.formatPrimarySerpRankLabel(pGuest),
        PAE.formatPrimarySerpRankLabel(null, { emptyLabel: 'N/A' })
      ],
      ['Newborn · Related', 'Newborn · Homefeed', 'Vault · Dual · Was Auth #4 · Guest #9', 'Vault · Dual', 'Holding · Last #5', 'Auth #3', 'Guest #6', 'N/A']
    );

    // Extended window.PAE.formatKeywordSearchVolume contract
    assert.deepEqual([
      PAE.formatKeywordSearchVolume({ search_volume: 15000 }),
      PAE.formatKeywordSearchVolume({ leaf_search_volume: 2400 }),
      PAE.formatKeywordSearchVolume({ monthly_volume: 800 }),
      PAE.formatKeywordSearchVolume(50000),
      PAE.formatKeywordSearchVolume(null)
    ], ['15,000', '2,400', '800', '50,000', '—']);

    // folders-crossover-table.mjs: 0 setBefore prefixes & runtime window.PAE.* rk badges
    const tableHtml = getFoldersCrossoverTableHtml();
    assert.equal(tableHtml.includes("scopeFilter = '"), false, 'Overview table must have 0 setBefore scopeFilter assignments');
    for (const key of ['all', 'active_only', 'vault_only', 'newborn_only', 'related_only']) {
      assert.ok(tableHtml.includes(`@click="setScopeFilter('${key}')"`), `Missing @click="setScopeFilter('${key}')"`);
    }
    assert.ok(tableHtml.includes('window.PAE.isPinInGrace(rk)') && tableHtml.includes('window.PAE.formatGraceLabel(rk)') && tableHtml.includes('window.PAE.formatVaultRankSummary(rk, { fallbackToOrigin: true })'));

    // Zero shadowing formatPinCreationMethod / formatKeywordSearchVolume in studio client strings
    assert.equal(/\bformatPinCreationMethod\s*\(/.test(getFoldersClientDismissMembers()), false, 'folders-client-dismiss must not shadow formatPinCreationMethod');
    assert.equal(/\bformatPinCreationMethod\s*\(/.test(getKeywordsClientSerpFilterMembers()), false, 'keywords-client-serp-filters must not shadow formatPinCreationMethod');
    assert.equal(/\bformatKeywordSearchVolume\s*\(/.test(getKeywordsClientDashboardMembers()), false, 'keywords-client-dashboard must not shadow formatKeywordSearchVolume');

    // keywords-client-studio-v6 runtime delegation & inherited PAE formatters
    const kwRig = bootStudio('keywords', 'keywordStudio()', '/keywords');
    const kwVm = kwRig.appInstance;
    assert.deepEqual([
      kwVm.getPinPresence(pGrace), kwVm.isPinInGrace(pGrace), kwVm.getGraceLabel(pGrace),
      kwVm.getVaultLabel(pDispDual, 'origin'), kwVm.getVaultLabel(pDispDual, 'rank'),
      kwVm.getPrimaryRankLabel(pGrace), kwVm.formatKeywordSearchVolume({ leaf_search_volume: 12000 }),
      typeof kwVm.formatPinCreationMethod
    ], ['grace', true, 'Holding · Last #5', 'Vault · Dual', 'Was Auth #4 · Guest #9', 'Holding · Last #5', '12,000', 'function']);
    kwVm.trendsData = { exact_volume: 42000 };
    assert.equal(kwVm.formattedLeafSearchVolume, '42,000');

    // serp-grace-expr.mjs remains intact and matches window.PAE runtime output
    assert.equal(vm.runInNewContext(`(${gracePredExpr('p')})`, { p: pGrace }), PAE.isPinInGrace(pGrace));
    assert.equal(vm.runInNewContext(`(${graceLabelExpr('p')})`, { p: pGrace }), PAE.formatGraceLabel(pGrace));
    assert.equal(
      vm.runInNewContext(`(${vaultLabelExpr('p.last_known_rank', 'p.last_known_guest_rank', 'p.displaced_origin')})`, { p: pDispOriginOnly }),
      PAE.formatVaultRankSummary(pDispOriginOnly, { fallbackToOrigin: true })
    );
  });
});

describe('210.5 Deletion of All 6 Dead 10-Row Client Fallback Loops & Strict Server Pagination', () => {
  it('returns null/dash instead of summing 10-row all_pins or 12-row top_creators, preserves Wave 1 pre-hydration guard, and trusts crossoverPagination strictly', () => {
    const rig = bootStudio('folders', "foldersApp('210', 'crossover')", '/campaigns/210');
    const app = rig.appInstance;

    // Retired _crossoverServerPaginated flag must not exist
    assert.equal(app._crossoverServerPaginated, undefined, '_crossoverServerPaginated must be retired');
    assert.equal(typeof app.formatPinCreationMethod, 'function', 'foldersApp must inherit formatPinCreationMethod from window.PAE');

    // Wave 1 pre-hydration guard preserved in scopePinCount
    app._crossoverBooted = false;
    app.crossoverData = null;
    app.activeFolder = { id: 210, header_counts: { unique_pins_count: 77 } };
    assert.deepEqual(
      ['all', 'active_only', 'vault_only', 'newborn_only', 'related_only'].map((k) => app.scopePinCount(k)),
      ['77', '—', '—', '—', '—']
    );

    // Hydrated with 10-row all_pins & 12-row top_creators, but summary fields null/absent -> ALL 6 getters NEVER sum client rows
    app._crossoverBooted = true;
    app.crossoverData = {
      all_pins: Array.from({ length: 10 }, (_, i) => ({
        pin_id: String(900000000001 + i), has_active_rank: true, has_vault_rank: false, is_newborn_tracked: true,
        tracked_sources: ['related'], save_count: 1000, repin_count: 200,
        daily_save_velocity: 100, delta_saves_24h: 100, delta_repins_24h: 25, gains_3d: 300, repins_gains_3d: 75
      })),
      top_creators: Array.from({ length: 12 }, (_, i) => ({
        username: `creator_${i}`, monthly_reach: 500000, reach_delta_24h: 5000, reach_delta_3d: 15000
      })),
      summary: {}
    };

    for (const win of ['24h', '3d', 'all']) {
      app.selectedTimeWindow = win;
      assert.equal(app.clusterWindowSavesGains, null, `clusterWindowSavesGains(${win}) must return null without summary, never sum all_pins`);
      assert.equal(app.clusterWindowRepinsGains, null, `clusterWindowRepinsGains(${win}) must return null without summary, never sum all_pins`);
      assert.equal(app.clusterCompetitorAudienceGains, null, `clusterCompetitorAudienceGains(${win}) must return null without summary, never sum top_creators`);
    }
    assert.equal(app.clusterAvgVelocity, null, 'clusterAvgVelocity must return null without summary.avg_daily_velocity');

    // Explicit null 3d reach in summary must stay null even when top_creators has reach_delta_3d
    app.crossoverData.summary.competitor_audience_gains = { '24h': 4000, '3d': null, 'all': 900000 };
    app.selectedTimeWindow = '3d';
    assert.equal(app.clusterCompetitorAudienceGains, null);
    app.selectedTimeWindow = '24h';
    assert.equal(app.clusterCompetitorAudienceGains, 4000);

    // scopePinCount must NEVER filter all_pins when summary counts are absent
    assert.deepEqual(
      ['all', 'active_only', 'vault_only', 'newborn_only', 'related_only'].map((k) => app.scopePinCount(k)),
      ['—', '—', '—', '—', '—']
    );
    app.crossoverData.summary.scope_counts = { all: 120, active_only: 80, vault_only: 20, newborn_only: 15, related_only: 5 };
    assert.deepEqual(
      ['all', 'active_only', 'vault_only', 'newborn_only', 'related_only'].map((k) => app.scopePinCount(k)),
      ['120', '80', '20', '15', '5']
    );

    // totalFilteredPins() & totalPages() strictly trust crossoverPagination (never all_pins.length)
    assert.deepEqual([app.totalFilteredPins(), app.totalPages()], [0, 1]);
    app.crossoverPagination = { page: 2, page_size: 10, total: 420, total_filtered: 95, total_pages: 10, has_prev: true, has_next: true };
    assert.deepEqual([app.totalFilteredPins(), app.totalPages()], [95, 10]);

    // 1-line window.PAE.nav.* delegates on folders-client-helpers remain intact
    assert.equal(app.pinHref('900000000001'), '/pin/900000000001?folder_id=210');
    assert.equal(app.domainHref('shop.com'), '/campaigns/210/domains/shop.com');
    assert.equal(app.isExternalHref('https://www.pinterest.com/creator_0/'), true);
  });
});
