/**
 * tests/229-pr04-creators-multiws-velocity-and-nullability.test.mjs
 *
 * PR-04 Wave 2B Offline Behavioral Regression Suite (`<= 450 NL`, zero `node:fs`):
 * 1. `creator-detail-domains` + `creator-detail-domains-format` curator `pin_velocity_gate`,
 *    tombstone exclusion (`pin_status = 'live'`), and nullable `save_count`/`total_saves`.
 * 2. `tracked-pins-service` `mode: 'filter'` (`pvg.ws_*`, NULL-strict bounds) & `tracked-pins-repo-sql`
 *    Two-Tier post-LIMIT `ws_span` on `gains_7d_desc` (O(LIMIT) scale + zero global leaks).
 * 3. `boards-read-and-detail`, `creator-top-url-pins`, `creator-pins-list-facets`, and
 *    `creators-board-pins-helpers` (`queryBoardPinKpis` SQL & formatter behavior, zero mock-echo).
 * 4. RFC-3 `NULL` vs `0` preservation across `creator-pins-list-sql` (narrow/wide), `creator-top-urls`,
 *    `creator-top-urls-format`, and UI saves/repins null guards.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ROLLING_GAINS_7D_MIN_SPAN_DAYS, PINTEREST_METRIC_CEILING } from '../src/lib/hydration-sql.mjs';
import {
  toFiniteNumber,
  normalizeDomainHost,
  buildFormattedCreatorDomains,
  buildCreatorLinklessSummary
} from '../src/modules/creators/creator-detail-domains-format.mjs';
import {
  formatCreatorDetailDomains,
  queryCreatorDetailMetricsAndDomains
} from '../src/modules/creators/creator-detail-domains.mjs';
import { bulkEnrollTrackedPins } from '../src/modules/creators/tracked-pins-service.mjs';
import { listCreatorTrackedPins } from '../src/modules/creators/tracked-pins-repo-sql.mjs';
import { getCompetitorBoards } from '../src/modules/creators/boards-read-and-detail.mjs';
import { getTopDestinationUrlPins } from '../src/modules/creators/creator-top-url-pins.mjs';
import { formatTopUrlsResponse } from '../src/modules/creators/creator-top-urls-format.mjs';
import { fetchCreatorPinsFacetsAndTotals } from '../src/modules/creators/creator-pins-list-facets.mjs';
import { queryCreatorPinsListRows } from '../src/modules/creators/creator-pins-list-sql.mjs';
import { listCompetitorAccountPins } from '../src/modules/creators/creator-pins-list.mjs';
import { getTopDestinationUrls } from '../src/modules/creators/creator-top-urls.mjs';
import { queryBoardPinKpis } from '../src/routes/creators-board-pins-helpers.mjs';
import { renderCreatorsProfileUrls } from '../src/ui/dashboard/creators-profile-boards.mjs';
import { renderCreatorPreviewState } from '../src/ui/dashboard/dashboard-creator-modals.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const BASE_PINS_LIST_CTX = {
  wid: 2, numericId: 55, effectiveFullSweep: true, normCreatorUser: 'alpha_chef',
  primaryDomain: 'alphachef.example.com', verifiedDomains: ['alphachef.example.com'],
  brandPreviewAliases: ['preview_alphachef_example_com'], activeScope: 'official',
  cleanUsername: 'alpha_chef', safeFolderId: null, ranked_only: false,
  minSavesNum: null, maxSavesNum: null, minRepinsNum: null, maxRepinsNum: null,
  minAgeDaysNum: null, maxAgeDaysNum: null, activeLinkState: 'all', searchPattern: null,
  cleanBoardId: null, boardPattern: null, cleanBoardSlug: null, product_only: false,
  articles_only: false, sort: 'saves_desc', pLim: 20, offset: 0,
  minVelNum: null, qualified_only: false, isHighVelocity: false, isChangedOnly: false, stageFilter: null
};

describe('229.1 creator-detail-domains Split, Curator Velocity Gate, Tombstone Exclusion & Nullable Saves', () => {
  it('formats domains & linkless summary cleanly via extracted creator-detail-domains-format helpers', () => {
    assert.equal(toFiniteNumber('', 9), 9);
    assert.equal(toFiniteNumber('42.5', 0), 42.5);
    assert.equal(normalizeDomainHost('  WWW.AlphaChef.Example.COM '), 'alphachef.example.com');

    const domains = buildFormattedCreatorDomains({
      rawDomains: [
        { domain: 'pinterest.com', pin_count: 50, total_saves: 5000 },
        { domain: 'www.alphachef.example.com', pin_count: 4, total_saves: null, daily_saves_velocity: null, delta_saves_24h: null },
        { domain: 'shop.example.com', pin_count: 6, total_saves: 900, daily_saves_velocity: 14.567, delta_saves_24h: 15, is_watchlisted: true }
      ],
      totalPins: 10,
      cleanPrimary: 'alphachef.example.com',
      verifiedDomains: ['www.alphachef.example.com']
    });
    assert.equal(domains.length, 2, 'Pinterest internal hosts must be excluded');
    assert.equal(domains[0].domain, 'alphachef.example.com', 'Primary domain sorts first');
    assert.equal(domains[0].is_verified_domain, true);
    assert.equal(domains[0].total_saves, null, 'All-unhydrated domain total_saves must stay null');
    assert.equal(domains[0].daily_saves_velocity, null, 'Day-1 NULL velocity must stay null');
    assert.equal(domains[0].delta_saves_24h, null, 'Day-1 NULL 24h delta must stay null');
    assert.equal(domains[1].total_saves, 900);
    assert.equal(domains[1].daily_saves_velocity, 14.57);
    assert.equal(domains[1].delta_saves_24h, 15);
    assert.equal(domains[1].has_domain_dossier, true);
    assert.deepEqual(buildCreatorLinklessSummary(3, 10), { pin_count: 3, share_pct: 30 });

    const viaFacade = formatCreatorDetailDomains({
      rawDomains: JSON.stringify([{ domain: 'alphachef.example.com', pin_count: 2, total_saves: 0, daily_saves_velocity: 0, delta_saves_24h: 0 }]),
      totalCatalogPins: 4,
      linklessPinCount: 2,
      primaryDomain: 'www.alphachef.example.com',
      verifiedDomains: ['alphachef.example.com']
    });
    assert.deepEqual([viaFacade.domains[0].total_saves, viaFacade.domains[0].daily_saves_velocity, viaFacade.domains[0].delta_saves_24h], [0, 0, 0]);
    assert.deepEqual(viaFacade.linkless_summary, { pin_count: 2, share_pct: 50 });
  });

  it('wires curator_domain_pins through pin_velocity_gate, enforces liveMasterPinPredicateSql, and drops COALESCE(..., 0) on SUMs', async () => {
    const sql = createMockSql(() => [{}]);
    await queryCreatorDetailMetricsAndDomains(sql, {
      compId: 55, normUser: 'alpha_chef', initialPrimaryDomain: 'alphachef.example.com',
      verifiedDomains: ['alphachef.example.com'], includeCurators: true, wid: 2, effectiveFullSweep: true
    });
    const q = sql.calls[0]?.sql || '';
    assert.ok(q.length > 0);

    const curatorRawMatch = q.match(/curator_domain_pins_raw\s+AS\s+MATERIALIZED\s*\(([\s\S]*?)\),\s*velocity_pin_ids/i);
    assert.ok(curatorRawMatch, 'Expected curator_domain_pins_raw CTE feeding velocity_pin_ids');
    assert.match(curatorRawMatch[1], /ump\.pin_status\s*=\s*'live'/i);
    assert.doesNotMatch(curatorRawMatch[1], /COALESCE\s*\(\s*ump\.save_count\s*,\s*0\s*\)/i);
    assert.doesNotMatch(curatorRawMatch[1], /ump\.daily_save_velocity|ump\.delta_saves_24h/i);
    assert.match(q, /velocity_pin_ids\s+AS\s*\(\s*SELECT\s+pin_id\s+FROM\s+direct_pins\s+UNION\s+ALL\s+SELECT\s+pin_id\s+FROM\s+curator_domain_pins_raw\s*\)/i);

    const curatorGatedMatch = q.match(/curator_domain_pins\s+AS\s*\(([\s\S]*?)\),\s*agg_stats/i);
    assert.ok(curatorGatedMatch, 'Expected curator_domain_pins gated projection CTE');
    assert.match(curatorGatedMatch[1], /LEFT\s+JOIN\s+pin_velocity_gate\s+pvg\s+ON\s+pvg\.pin_id\s*=\s*cur\.pin_id/i);
    assert.match(curatorGatedMatch[1], /pvg\.ws_daily_save_velocity/i);
    assert.match(curatorGatedMatch[1], /pvg\.ws_delta_saves_24h/i);
    assert.match(curatorGatedMatch[1], new RegExp(String(PINTEREST_METRIC_CEILING)));
    assert.doesNotMatch(curatorGatedMatch[1], /ump\.daily_save_velocity|ump\.delta_saves_24h|cur\.daily_save_velocity|cur\.delta_saves_24h/i);

    const ecoMatch = q.match(/eco_combined\s+AS\s*\(([\s\S]*?)\),\s*eco_agg/i);
    assert.ok(ecoMatch);
    assert.doesNotMatch(ecoMatch[1], /COALESCE\s*\(\s*(?:c|cur|ump)\.save_count\s*,\s*0\s*\)/i);
  });
});

describe('229.2 tracked-pins-service & tracked-pins-repo-sql Multi-WS Isolation and Scale Plan', () => {
  it('bulkEnrollTrackedPins mode=filter reads pvg.ws_* only and enforces NULL-strict save/repin/velocity bounds', async () => {
    const sql = createMockSql((q) => (/FROM\s+(?:public\.)?competitor_profiles/i.test(q)
      ? [{ id: 55, username: 'alpha_chef', website_url: 'https://alphachef.example.com', metadata: {} }]
      : []));

    await bulkEnrollTrackedPins(sql, {
      workspaceId: 2, competitorId: 55, mode: 'filter',
      filters: { min_saves: 0, max_saves: 100, min_repins: 0, max_repins: 50, min_velocity_24h: 0 }
    });

    const insertCall = sql.calls.find((c) => /INSERT\s+INTO\s+public\.workspace_creator_tracked_pins/i.test(c.sql));
    assert.ok(insertCall, 'Expected bulk filter INSERT query');
    const q = insertCall.sql;

    const candMatch = q.match(/candidate_pins\s+AS\s+MATERIALIZED\s*\(([\s\S]*?)\),\s*pin_admission_anchors/i);
    assert.ok(candMatch, 'Expected candidate_pins CTE');
    assert.doesNotMatch(candMatch[1], /ump\.daily_save_velocity|ump\.delta_saves_24h/i);
    assert.doesNotMatch(candMatch[1], /COALESCE\s*\(\s*ump\.(?:save_count|repin_count)\s*,\s*0\s*\)/i);
    assert.match(candMatch[1], /ump\.save_count\s+IS\s+NOT\s+NULL\s+AND\s+ump\.save_count\s*>=/i);
    assert.match(candMatch[1], /ump\.save_count\s+IS\s+NOT\s+NULL\s+AND\s+ump\.save_count\s*<=/i);
    assert.match(candMatch[1], /ump\.repin_count\s+IS\s+NOT\s+NULL\s+AND\s+ump\.repin_count\s*>=/i);
    assert.match(candMatch[1], /ump\.repin_count\s+IS\s+NOT\s+NULL\s+AND\s+ump\.repin_count\s*<=/i);

    const matchedMatch = q.match(/matched_pins\s+AS\s*\(([\s\S]*?)\)\s*INSERT\s+INTO/i);
    assert.ok(matchedMatch, 'Expected matched_pins CTE');
    assert.match(matchedMatch[1], /pvg\.pin_id\s+IS\s+NOT\s+NULL/i);
    assert.match(matchedMatch[1], /COALESCE\s*\(\s*pvg\.ws_delta_saves_24h::double\s+precision\s*,\s*pvg\.ws_daily_save_velocity\s*\)\s+IS\s+NOT\s+NULL/i);
    assert.match(matchedMatch[1], /COALESCE\s*\(\s*pvg\.has_save_ceiling\s*,\s*FALSE\s*\)/i);
    assert.doesNotMatch(matchedMatch[1], /cp_cand\.(?:delta_saves_24h|daily_save_velocity)/i);
    assert.doesNotMatch(matchedMatch[1], /COALESCE\s*\([^)]*,\s*0\s*\)\s*>=\s*\$\d+::double\s+precision/i);
  });

  it('listCreatorTrackedPins keeps ws_span POST-LIMIT on gains_7d_desc via pdm_global_span + anchor-gated est_gains_7d', async () => {
    const gainsSql = createMockSql(() => []);
    await listCreatorTrackedPins(gainsSql, { workspaceId: 2, competitorId: 55, sort: 'gains_7d_desc', limit: 10, offset: 0 });
    const gainsQuery = gainsSql.calls.find((c) => /WITH\s+tracked_scope\s+AS\s+MATERIALIZED/i.test(c.sql))?.sql || '';
    assert.ok(gainsQuery.length > 0);
    assert.equal(ROLLING_GAINS_7D_MIN_SPAN_DAYS, 7);

    const pageLimitIdx = gainsQuery.search(/ORDER\s+BY\s+est_gains_7d\s+DESC\s+NULLS\s+LAST[\s\S]*?LIMIT\s+\$\d+\s+OFFSET\s+\$\d+/i);
    const wsSpanIdx = gainsQuery.indexOf('ws_span ON TRUE');
    assert.ok(pageLimitIdx >= 0 && wsSpanIdx > pageLimitIdx, 'sort=gains_7d_desc MUST keep ws_span strictly POST-LIMIT for O(LIMIT) PG16 scale');
    assert.match(gainsQuery, /pdm_global_span\s+AS\s+MATERIALIZED/i);
    assert.match(gainsQuery, /COALESCE\s*\(\s*s\.elapsed_days\s*,\s*0\s*\)\s*<\s*7\b/i);
    assert.doesNotMatch(gainsQuery, /ORDER\s+BY[^\n;]*ump\.gains_7d/i, 'Global ump.gains_7d must NEVER appear in ORDER BY');
    assert.doesNotMatch(gainsQuery, /ORDER\s+BY[^\n;]*ump\.daily_save_velocity/i, 'Global ump.daily_save_velocity must NEVER appear in ORDER BY');
    assert.equal((gainsQuery.match(/ws_span\s+ON\s+TRUE/gi) || []).length, 1);

    const savesSql = createMockSql(() => []);
    await listCreatorTrackedPins(savesSql, { workspaceId: 2, competitorId: 55, sort: 'saves_desc', limit: 10, offset: 0 });
    const savesQuery = savesSql.calls.find((c) => /WITH\s+tracked_scope\s+AS\s+MATERIALIZED/i.test(c.sql))?.sql || '';
    const pagedKeysMatch = savesQuery.match(/paged_keys\s+AS\s+MATERIALIZED\s*\(([\s\S]*?)\),\s*ws_pin_anchors/i);
    assert.ok(pagedKeysMatch, 'saves_desc keeps fast pre-page pagination');
    assert.doesNotMatch(pagedKeysMatch[1], /ump\.daily_save_velocity/i);
    assert.match(pagedKeysMatch[1], /ORDER\s+BY\s+ump\.save_count\s+DESC\s+NULLS\s+LAST\s*,\s*t\.enrolled_at\s+DESC\s+NULLS\s+LAST\s*,\s*t\.pin_id\s+ASC/i);

    const velSql = createMockSql(() => []);
    await listCreatorTrackedPins(velSql, { workspaceId: 2, competitorId: 55, sort: 'velocity_desc', limit: 10, offset: 0 });
    const velQuery = velSql.calls.find((c) => /WITH\s+tracked_scope\s+AS\s+MATERIALIZED/i.test(c.sql))?.sql || '';
    const velPageLimitIdx = velQuery.search(/ORDER\s+BY\s+ws_vel\.daily_save_velocity[\s\S]*?LIMIT\s+\$\d+\s+OFFSET\s+\$\d+/i);
    assert.ok(velPageLimitIdx >= 0 && velQuery.indexOf('ws_span ON TRUE') > velPageLimitIdx);
  });
});

describe('229.3 Boards, Top-URL Pins, Facets & Board KPIs — Zero Raw ump Velocity Leaks & Real SQL Checks', () => {
  it('boards-read-and-detail reads pvg.ws_* with nullable SUM (zero ELSE 0 or raw ump velocity)', async () => {
    const sql = createMockSql((q) => (/SELECT\s+id\s+FROM\s+competitor_profiles/i.test(q) ? [{ id: 55 }] : []));
    await getCompetitorBoards(sql, 55, { username: 'alpha_chef', workspaceId: 2, hasFullSweep: true });

    const rawBoardsCall = sql.calls.find((c) => /board_rollup\s+AS/i.test(c.sql));
    const board24hCall = sql.calls.find((c) => /board_24h_gains\s+AS/i.test(c.sql));
    assert.ok(rawBoardsCall && board24hCall, 'Expected both rawBoards and board24hRows queries');

    for (const [label, q] of [['rawBoards', rawBoardsCall.sql], ['board24hRows', board24hCall.sql]]) {
      assert.match(q, /pin_velocity_gate\s+AS/i, `${label} must include pin_velocity_gate`);
      assert.match(q, /COALESCE\s*\(\s*pvg\.ws_delta_saves_24h::double\s+precision\s*,\s*pvg\.ws_daily_save_velocity\s*\)/i, `${label} must read pvg.ws_* without trailing 0 fallback`);
      assert.match(q, /WHEN\s+pvg\.pin_id\s+IS\s+NULL\s+THEN\s+NULL::double\s+precision/i, `${label} must keep Day-1 pins NULL inside SUM`);
      assert.match(q, /velocity_pin_count/i, `${label} must project velocity_pin_count`);
      const aggIdx = q.search(/\b(?:board_rollup|board_24h_gains)\s+AS/i);
      assert.ok(aggIdx >= 0, `${label} must include board_rollup or board_24h_gains CTE`);
      assert.doesNotMatch(q.slice(aggIdx), /\b(?:bps|cbp|ump)\.(?:delta_saves_24h|daily_save_velocity)\b/i);
    }
  });

  it('creator-top-url-pins uses pvg.ws_* velocity and ORDER BY save_count DESC NULLS LAST', async () => {
    const sql = createMockSql((q) => (/FROM\s+competitor_profiles/i.test(q)
      ? [{ id: 55, username: 'alpha_chef', website_url: 'https://alphachef.example.com', has_full_sweep: true, metadata: {} }]
      : []));
    await getTopDestinationUrlPins(sql, 55, { workspaceId: 2, slug: '/pasta-sauce', hasFullSweep: true });

    const drillCall = sql.calls.find((c) => /WITH\s+matched\s+AS/i.test(c.sql));
    assert.ok(drillCall, 'Expected getTopDestinationUrlPins SQL query');
    const q = drillCall.sql;
    assert.doesNotMatch(q.slice(0, q.indexOf('paged AS MATERIALIZED')), /ump\.daily_save_velocity|ump\.delta_saves_24h/i);

    const gatedMatch = q.match(/gated_paged\s+AS\s*\(([\s\S]*?)\)\s*SELECT/i);
    assert.ok(gatedMatch, 'Expected gated_paged CTE');
    assert.match(gatedMatch[1], /pvg\.ws_daily_save_velocity/i);
    assert.match(gatedMatch[1], /pvg\.ws_delta_saves_24h/i);
    assert.doesNotMatch(gatedMatch[1], /\bp\.(?:daily_save_velocity|delta_saves_24h)\b/i);
    assert.match(q, /ORDER\s+BY\s+save_count\s+DESC\s+NULLS\s+LAST\s*,\s*created_at_pinterest\s+DESC\s+NULLS\s+LAST/i);
    assert.match(q, /ORDER\s+BY\s+p\.save_count\s+DESC\s+NULLS\s+LAST\s*,\s*p\.created_at_pinterest\s+DESC\s+NULLS\s+LAST/i);
    assert.doesNotMatch(q, /ORDER\s+BY\s+COALESCE\s*\(\s*(?:p\.)?save_count\s*,\s*0\s*\)/i);
  });

  it('creator-pins-list-facets replaces dp.ump_vel/cp.ump_vel with workspace-anchored pvg.ws_daily_save_velocity', async () => {
    const sql = createMockSql(() => [{
      catalog_total: 4, external_pins_total: 0, qualified_total: 1, ranked_total: 0,
      active_serp_total: 0, vault_serp_total: 0, high_velocity_total: 0,
      curator_pins_total: 2, curator_qualified_total: 0, curator_ranked_total: 0,
      curator_active_serp_total: 0, curator_vault_serp_total: 0, boards_json: []
    }]);
    await fetchCreatorPinsFacetsAndTotals(sql, {
      numericId: 55, normCreatorUser: 'alpha_chef', primaryDomain: 'alphachef.example.com',
      verifiedDomains: ['alphachef.example.com'], restrictToPrimaryDomain: false, wid: 2, hasFullSweep: true
    });
    const q = sql.calls[0]?.sql || '';
    assert.doesNotMatch(q, /\bump_vel\b|ump\.daily_save_velocity|ump\.delta_saves_24h/i);
    assert.match(q, /classified_cp\s+AS[\s\S]*pvg\.ws_daily_save_velocity[\s\S]*AS\s+ws_daily_save_velocity/i);
    assert.match(q, /unfiltered_agg\s+AS[\s\S]*COALESCE\s*\(\s*ws_daily_save_velocity\s*,\s*0\s*\)\s*>=\s*3\.5[\s\S]*COALESCE\s*\(\s*ws_daily_save_velocity\s*,\s*0\s*\)\s*>=\s*10/i);
    assert.match(q, /curator_agg\s+AS[\s\S]*NOT\s+COALESCE\s*\(\s*pvg\.has_save_ceiling\s*,\s*FALSE\s*\)[\s\S]*COALESCE\s*\(\s*pvg\.ws_daily_save_velocity\s*,\s*0\s*\)\s*>=\s*3\.5/i);
  });

  it('queryBoardPinKpis emits workspace-anchored velocity SQL + ceiling guard and formats nullable total_saves honestly', async () => {
    const responses = [
      [{ indexed_pins: '5', total_saves: null, save_hydrated_pins: '0', winning_pins_count: '0', product_pins_count: '1' }],
      [{ indexed_pins: '5', total_saves: '0', save_hydrated_pins: '1', winning_pins_count: '0', product_pins_count: '1' }],
      [{ indexed_pins: '5', total_saves: '250', save_hydrated_pins: '3', winning_pins_count: '2', product_pins_count: '1' }]
    ];
    let callIdx = 0;
    const sql = createMockSql(() => responses[callIdx++] || []);

    const unhydratedKpi = await queryBoardPinKpis(sql, {
      competitorId: 55, workspaceId: 2, hasFullSweep: true, normCreator: 'alpha_chef', boardId: 'b-900', boardName: ''
    });
    const zeroHydratedKpi = await queryBoardPinKpis(sql, {
      competitorId: 55, workspaceId: 2, hasFullSweep: true, normCreator: 'alpha_chef', boardId: 'b-900', boardName: ''
    });
    const metricsOnlyKpi = await queryBoardPinKpis(sql, {
      competitorId: 55, workspaceId: 1, hasFullSweep: false, normCreator: 'alpha_chef', boardId: 'b-900', boardName: ''
    });

    assert.equal(unhydratedKpi.total_saves, null, 'All-unhydrated board KPI must emit total_saves: null');
    assert.equal(zeroHydratedKpi.total_saves, 0, 'Hydrated-zero board KPI must preserve total_saves: 0');
    assert.equal(metricsOnlyKpi.total_saves, null, 'metrics_only board KPI must suppress total_saves to null');

    const q = sql.calls[0]?.sql || '';
    assert.ok(sql.calls[0].values.includes(2), 'Must bind workspaceId=2 into pin_admission_anchors');
    assert.match(q, /WITH\s+board_pins\s+AS\s+MATERIALIZED/i);
    assert.match(q, /pin_anchors\s+AS\s+MATERIALIZED/i);
    assert.match(q, /pin_velocity_gate\s+AS/i);
    assert.match(q, /SUM\s*\(\s*p\.save_count\s*\)::bigint\s+AS\s+total_saves/i);
    assert.doesNotMatch(q, /COALESCE\s*\(\s*SUM\s*\(\s*COALESCE\s*\(\s*p\.save_count/i);
    assert.match(q, /NOT\s+COALESCE\s*\(\s*pvg\.has_save_ceiling\s*,\s*FALSE\s*\)/i);
    assert.match(q, new RegExp(`COALESCE\\s*\\(\\s*p\\.save_count\\s*,\\s*0\\s*\\)\\s*<\\s*${PINTEREST_METRIC_CEILING}`));
    assert.match(q, /COALESCE\s*\(\s*pvg\.ws_daily_save_velocity\s*,\s*0\s*\)\s*>=\s*3\.5/i);
    assert.doesNotMatch(q, /ump\.daily_save_velocity|p\.daily_save_velocity|\),\s*SELECT\b/i);
  });
});

describe('229.4 RFC-3 Creator SQL NULL vs 0 Preservation (List SQL Narrow/Wide & Top-URLs)', () => {
  it('creator-pins-list-narrow-sql (Mode A) & creator-pins-list-sql (Mode B) preserve NULL save/comment/share counts', async () => {
    const narrowSql = createMockSql(() => []);
    await queryCreatorPinsListRows(narrowSql, { ...BASE_PINS_LIST_CTX, minSavesNum: 0, maxSavesNum: 50 });
    const narrowQ = narrowSql.calls[0]?.sql || '';
    const narrowEnriched = narrowQ.match(/enriched\s+AS\s*\(([\s\S]*?)\),\s*filtered\s+AS/i);
    assert.ok(narrowEnriched, 'Expected Mode A enriched CTE');
    assert.doesNotMatch(narrowEnriched[1], /COALESCE\s*\(\s*dp\.(?:save_count|comment_count)\s*,\s*0\s*\)/i);
    assert.match(narrowEnriched[1], /dp\.save_count::bigint\s+AS\s+save_count/i);
    assert.match(narrowEnriched[1], /dp\.comment_count::int\s+AS\s+comment_count/i);
    assert.doesNotMatch(narrowQ, /COALESCE\s*\(\s*ump_out\.share_count\s*,\s*0\s*\)/i);
    assert.match(narrowQ, /e\.save_count\s+IS\s+NOT\s+NULL\s+AND\s+e\.save_count\s*>=/i);

    const wideSql = createMockSql(() => []);
    await queryCreatorPinsListRows(wideSql, {
      ...BASE_PINS_LIST_CTX, activeScope: 'ecosystem', sort: 'velocity_desc', minSavesNum: 0, maxSavesNum: 50
    });
    const wideQ = wideSql.calls[0]?.sql || '';
    const wideEnriched = wideQ.match(/enriched\s+AS\s*\(([\s\S]*?)\),\s*base_filtered\s+AS/i);
    assert.ok(wideEnriched, 'Expected Mode B enriched CTE');
    assert.doesNotMatch(wideEnriched[1], /COALESCE\s*\(\s*(?:dp|ump)\.(?:save_count|comment_count)\s*,\s*0\s*\)/i);
    assert.doesNotMatch(wideQ, /COALESCE\s*\(\s*ump_out\.share_count\s*,\s*0\s*\)/i);

    const endToEndSql = createMockSql((q) => {
      if (/FROM\s+competitor_profiles/i.test(q)) {
        return [{ id: 55, username: 'alpha_chef', website_url: 'https://alphachef.example.com', has_full_sweep: true, metadata: {} }];
      }
      if (/FROM\s+ordered_paged/i.test(q)) {
        return [
          { pin_id: '900000000001', title: 'Unhydrated Pin', save_count: null, repin_count: null, comment_count: null, share_count: null, full_count: 2 },
          { pin_id: '900000000002', title: 'Hydrated Zero Pin', save_count: 0, repin_count: 0, comment_count: 0, share_count: 0, full_count: 2 }
        ];
      }
      return [];
    });
    const payload = await listCompetitorAccountPins(endToEndSql, 55, { workspaceId: 2, sort: 'saves_desc' });
    assert.deepEqual(
      [payload.pins[0].saves, payload.pins[0].save_count, payload.pins[0].comments, payload.pins[0].comment_count, payload.pins[0].share_count],
      [null, null, null, null, null]
    );
    assert.deepEqual(
      [payload.pins[1].saves, payload.pins[1].save_count, payload.pins[1].comments, payload.pins[1].comment_count, payload.pins[1].share_count],
      [0, 0, 0, 0, 0]
    );
  });

  it('creator-top-urls drops COALESCE(..., 0) in raw_pins/aggregated and adds deterministic outer ORDER BY', async () => {
    const sql = createMockSql((q) => (/FROM\s+competitor_profiles/i.test(q)
      ? [{ id: 55, username: 'alpha_chef', website_url: 'https://alphachef.example.com', has_full_sweep: true, metadata: {} }]
      : []));
    await getTopDestinationUrls(sql, 55, { workspaceId: 2, scope: 'ecosystem', hasFullSweep: true });

    const urlQuery = sql.calls.find((c) => /WITH\s+direct_creator_pins_raw\s+AS\s+MATERIALIZED/i.test(c.sql))?.sql || '';
    const rawPinsMatch = urlQuery.match(/raw_pins\s+AS\s*\(([\s\S]*?)\),\s*base\s+AS/i);
    assert.ok(rawPinsMatch, 'Expected raw_pins CTE');
    assert.doesNotMatch(rawPinsMatch[1], /COALESCE\s*\(\s*(?:dcp|ump)\.(?:save_count|repin_count)\s*,\s*0\s*\)/i);

    const aggMatch = urlQuery.match(/aggregated\s+AS\s*\(([\s\S]*?)\),\s*sorted_paged_urls\s+AS/i);
    assert.ok(aggMatch, 'Expected aggregated CTE feeding sorted_paged_urls');
    assert.match(aggMatch[1], /SUM\s*\(\s*save_count\s*\)::bigint\s+AS\s+total_saves/i);
    assert.match(aggMatch[1], /ROUND\s*\(\s*AVG\s*\(\s*save_count\s*\)\s*\)::int\s+AS\s+avg_saves/i);
    assert.match(aggMatch[1], /SUM\s*\(\s*repin_count\s*\)::bigint\s+AS\s+total_repins/i);
    assert.doesNotMatch(aggMatch[1], /COALESCE\s*\(\s*SUM\s*\(|AVG\s*\(\s*COALESCE\s*\(/i);
    assert.match(urlQuery, /ORDER\s+BY\s+pu\._page_ord\s+ASC\s*;?\s*$/i);
    assert.doesNotMatch(urlQuery.slice(0, urlQuery.indexOf('direct_creator_pins AS')), /ump\.daily_save_velocity|ump\.delta_saves_24h/i);
  });

  it('remediates nullability across top-url-pins, top-urls-format, UI saves/repins guards, and minVelNum SQL', async () => {
    const topUrlPinsSql = createMockSql((q) => {
      if (/FROM\s+competitor_profiles/i.test(q)) {
        return [{ id: 55, username: 'alpha_chef', website_url: 'https://alphachef.example.com', has_full_sweep: true, metadata: {} }];
      }
      if (/FROM\s+gated_paged\s+p/i.test(q)) {
        return [
          { pin_id: '900000001001', title: 'Unhydrated', clean_domain: 'alphachef.example.com', save_count: null, repin_count: null, comment_count: null, delta_saves_24h: null, daily_save_velocity: null, total_count: 3 },
          { pin_id: '900000001002', title: 'Zero', clean_domain: 'alphachef.example.com', save_count: 0, repin_count: 0, comment_count: 0, delta_saves_24h: 0, daily_save_velocity: 0, total_count: 3 },
          { pin_id: '900000001003', title: 'Pos', clean_domain: 'alphachef.example.com', save_count: '42', repin_count: '7', comment_count: '3', delta_saves_24h: '5', daily_save_velocity: '5', total_count: 3 }
        ];
      }
      return [];
    });
    const drillRes = await getTopDestinationUrlPins(topUrlPinsSql, 55, { workspaceId: 2, slug: '/pasta', hasFullSweep: true });
    assert.deepEqual(
      drillRes.pins.map((p) => [p.save_count, p.repin_count, p.comment_count, p.velocity_24h]),
      [[null, null, null, null], [0, 0, 0, 0], [42, 7, 3, 5]]
    );

    const formattedUrls = formatTopUrlsResponse({
      rows: [
        { total_count: 4, clean_slug: '/unhydrated', domain: 'alphachef.example.com', pin_count: 2, total_saves: null, total_repins: null, avg_saves: null, velocity_24h: null },
        { total_count: 4, clean_slug: '/zero', domain: 'alphachef.example.com', pin_count: 2, total_saves: 0, total_repins: 0, avg_saves: 0, velocity_24h: 0 },
        { total_count: 4, clean_slug: '/measured', domain: 'alphachef.example.com', pin_count: 2, total_saves: '256', total_repins: '18', avg_saves: '128', velocity_24h: '4.5' },
        { total_count: 4, clean_slug: '/empty', domain: 'alphachef.example.com', pin_count: 1, total_saves: '', total_repins: '', avg_saves: '', velocity_24h: '' }
      ],
      dossierDomainSet: new Set(), primaryDomain: 'alphachef.example.com', verifiedDomains: ['alphachef.example.com'],
      includeCuratorsInQuery: false, activeScope: 'official', pNum: 1, pLim: 10
    });
    assert.deepEqual(
      formattedUrls.urls.map((u) => [u.total_saves, u.total_repins, u.avg_saves, u.velocity_24h]),
      [[null, null, null, null], [0, 0, 0, 0], [256, 18, 128, 4.5], [null, null, null, null]]
    );

    const urlsUiHtml = renderCreatorsProfileUrls();
    assert.equal(urlsUiHtml.includes("x-text=\"formatNumber(up.save_count) + ' saves'\""), false);
    assert.equal(urlsUiHtml.includes("x-text=\"formatNumber(up.repin_count) + ' repins'\""), false);
    assert.ok(urlsUiHtml.includes("up.save_count != null ? (formatNumber(up.save_count) + ' saves') : '—'"));
    assert.ok(urlsUiHtml.includes("up.repin_count != null ? (formatNumber(up.repin_count) + ' repins') : '—'"));
    const previewHtml = renderCreatorPreviewState();
    assert.equal(previewHtml.includes("x-text=\"formatNumber(p.saves ?? p.save_count) + ' saves'\""), false);
    assert.ok(previewHtml.includes("(p.saves ?? p.save_count) != null ? (formatNumber(p.saves ?? p.save_count) + ' saves') : '—'"));

    const velFilterSql = createMockSql(() => []);
    await queryCreatorPinsListRows(velFilterSql, { ...BASE_PINS_LIST_CTX, minVelNum: 0 });
    const velQ = velFilterSql.calls[0]?.sql || '';
    assert.match(velQ, /pvg\.pin_id\s+IS\s+NOT\s+NULL\s+AND\s+NOT\s+e\.is_deleted\s+AND\s+COALESCE\s*\(\s*pvg\.ws_delta_saves_24h::double\s+precision\s*,\s*pvg\.ws_daily_save_velocity\s*\)\s+IS\s+NOT\s+NULL/i);
    assert.doesNotMatch(velQ, /COALESCE\s*\(\s*CASE\s+WHEN\s+e\.is_deleted\s+OR\s+pvg\.pin_id\s+IS\s+NULL[\s\S]*?,\s*0\s*\)\s*>=\s*\$\d+::double\s+precision/i);
  });
});
