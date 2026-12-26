/**
 * tests/229-pr04-creators-multiws-velocity-and-nullability.test.mjs
 *
 * PR-04 Wave 2B Offline Behavioral Regression Suite (`<= 490 NL`, zero `node:fs`):
 * 1. `creator-detail-domains` + `creator-detail-domains-format` pre-edit split, curator `pin_velocity_gate`,
 *    tombstone exclusion (`pin_status = 'live'`), and nullable `save_count` row projection.
 * 2. `tracked-pins-service` `mode: 'filter'`: `pvg.ws_*` velocity gating (zero raw `cp_cand.*` / `ump.*`)
 *    and NULL-strict `min_saves`/`max_saves`/`min_repins`/`max_repins`/`min_velocity_24h` bounds.
 * 3. `tracked-pins-repo-sql`: pre-LIMIT `ws_span` (`ROLLING_GAINS_7D_MIN_SPAN_DAYS = 7`) on `sort=gains_7d_desc`
 *    (zero global `ump.gains_7d` ordering) and removal of global `ump.daily_save_velocity` pre-page tie-breakers.
 * 4. `boards-read-and-detail` (`rawBoards` + `board24hRows`), `creator-top-url-pins` (`pvg.ws_*` + `NULLS LAST`),
 *    `creator-pins-list-facets` (`pvg.ws_daily_save_velocity`, zero `ump_vel`), and `creators-board-pins-helpers`
 *    (`queryBoardPinKpis` workspace-anchored velocity & `10000001` ceiling gate).
 * 5. RFC-3 `NULL` vs `0` preservation across `creator-pins-list-sql`, `creator-pins-list-narrow-sql`, and
 *    `creator-top-urls` (`AVG(save_count)` never depressed by unhydrated pins).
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
  wid: 2,
  numericId: 55,
  effectiveFullSweep: true,
  normCreatorUser: 'alpha_chef',
  primaryDomain: 'alphachef.example.com',
  verifiedDomains: ['alphachef.example.com'],
  brandPreviewAliases: ['preview_alphachef_example_com'],
  activeScope: 'official',
  cleanUsername: 'alpha_chef',
  safeFolderId: null,
  ranked_only: false,
  minSavesNum: null,
  maxSavesNum: null,
  minRepinsNum: null,
  maxRepinsNum: null,
  minAgeDaysNum: null,
  maxAgeDaysNum: null,
  activeLinkState: 'all',
  searchPattern: null,
  cleanBoardId: null,
  boardPattern: null,
  cleanBoardSlug: null,
  product_only: false,
  articles_only: false,
  sort: 'saves_desc',
  pLim: 20,
  offset: 0,
  minVelNum: null,
  qualified_only: false,
  isHighVelocity: false,
  isChangedOnly: false,
  stageFilter: null
};

describe('229.1 creator-detail-domains Split, Curator Velocity Gate, Tombstone Exclusion & Nullable Saves', () => {
  it('formats domains & linkless summary cleanly via extracted creator-detail-domains-format helpers', () => {
    assert.equal(toFiniteNumber('', 9), 9);
    assert.equal(toFiniteNumber('42.5', 0), 42.5);
    assert.equal(normalizeDomainHost('  WWW.AlphaChef.Example.COM '), 'alphachef.example.com');

    const domains = buildFormattedCreatorDomains({
      rawDomains: [
        { domain: 'pinterest.com', pin_count: 50, total_saves: 5000 },
        { domain: 'www.alphachef.example.com', pin_count: 4, total_saves: 320, daily_saves_velocity: null, delta_saves_24h: null },
        { domain: 'shop.example.com', pin_count: 6, total_saves: 900, daily_saves_velocity: 14.567, delta_saves_24h: 15, is_watchlisted: true }
      ],
      totalPins: 10,
      cleanPrimary: 'alphachef.example.com',
      verifiedDomains: ['www.alphachef.example.com']
    });
    assert.equal(domains.length, 2, 'Pinterest internal hosts must be excluded');
    assert.equal(domains[0].domain, 'alphachef.example.com', 'Primary domain sorts first');
    assert.equal(domains[0].is_verified_domain, true);
    assert.equal(domains[0].daily_saves_velocity, null, 'Day-1 NULL velocity must stay null');
    assert.equal(domains[0].delta_saves_24h, null, 'Day-1 NULL 24h delta must stay null');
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
    assert.equal(viaFacade.domains[0].daily_saves_velocity, 0);
    assert.equal(viaFacade.domains[0].delta_saves_24h, 0);
    assert.deepEqual(viaFacade.linkless_summary, { pin_count: 2, share_pct: 50 });
  });

  it('wires curator_domain_pins through pin_velocity_gate, enforces liveMasterPinPredicateSql, and drops COALESCE(ump.save_count, 0)', async () => {
    const sql = createMockSql(() => [{}]);
    await queryCreatorDetailMetricsAndDomains(sql, {
      compId: 55,
      normUser: 'alpha_chef',
      initialPrimaryDomain: 'alphachef.example.com',
      verifiedDomains: ['alphachef.example.com'],
      includeCurators: true,
      wid: 2,
      effectiveFullSweep: true
    });
    const q = sql.calls[0]?.sql || '';
    assert.ok(q.length > 0);

    const curatorRawMatch = q.match(/curator_domain_pins_raw\s+AS\s+MATERIALIZED\s*\(([\s\S]*?)\),\s*velocity_pin_ids/i);
    assert.ok(curatorRawMatch, 'Expected curator_domain_pins_raw CTE feeding velocity_pin_ids');
    const curatorRawBody = curatorRawMatch[1];
    assert.match(curatorRawBody, /ump\.pin_status\s*=\s*'live'/i, 'curator_domain_pins_raw must exclude tombstones via liveMasterPinPredicateSql');
    assert.doesNotMatch(curatorRawBody, /COALESCE\s*\(\s*ump\.save_count\s*,\s*0\s*\)/i, 'curator_domain_pins_raw must not coerce NULL save_count to 0');
    assert.doesNotMatch(curatorRawBody, /ump\.daily_save_velocity|ump\.delta_saves_24h/i, 'curator_domain_pins_raw must not read raw ump velocity/delta');

    assert.match(q, /velocity_pin_ids\s+AS\s*\(\s*SELECT\s+pin_id\s+FROM\s+direct_pins\s+UNION\s+ALL\s+SELECT\s+pin_id\s+FROM\s+curator_domain_pins_raw\s*\)/i);

    const curatorGatedMatch = q.match(/curator_domain_pins\s+AS\s*\(([\s\S]*?)\),\s*agg_stats/i);
    assert.ok(curatorGatedMatch, 'Expected curator_domain_pins gated projection CTE');
    const curatorGatedBody = curatorGatedMatch[1];
    assert.match(curatorGatedBody, /LEFT\s+JOIN\s+pin_velocity_gate\s+pvg\s+ON\s+pvg\.pin_id\s*=\s*cur\.pin_id/i);
    assert.match(curatorGatedBody, /pvg\.ws_daily_save_velocity/i);
    assert.match(curatorGatedBody, /pvg\.ws_delta_saves_24h/i);
    assert.match(curatorGatedBody, new RegExp(String(PINTEREST_METRIC_CEILING)));
    assert.doesNotMatch(curatorGatedBody, /ump\.daily_save_velocity|ump\.delta_saves_24h|cur\.daily_save_velocity|cur\.delta_saves_24h/i);

    const ecoMatch = q.match(/eco_combined\s+AS\s*\(([\s\S]*?)\),\s*eco_agg/i);
    assert.ok(ecoMatch);
    assert.doesNotMatch(ecoMatch[1], /COALESCE\s*\(\s*(?:c|cur|ump)\.save_count\s*,\s*0\s*\)/i, 'eco_combined row projection must not coerce save_count to 0');
  });
});

describe('229.2 tracked-pins-service & tracked-pins-repo-sql Multi-WS Isolation and NULL-Strict Bounds', () => {
  it('bulkEnrollTrackedPins mode=filter reads pvg.ws_* only and enforces NULL-strict save/repin/velocity bounds', async () => {
    const sql = createMockSql((q) => {
      if (/FROM\s+(?:public\.)?competitor_profiles/i.test(q)) {
        return [{ id: 55, username: 'alpha_chef', website_url: 'https://alphachef.example.com', metadata: {} }];
      }
      return [];
    });

    await bulkEnrollTrackedPins(sql, {
      workspaceId: 2,
      competitorId: 55,
      mode: 'filter',
      filters: { min_saves: 0, max_saves: 100, min_repins: 0, max_repins: 50, min_velocity_24h: 0 }
    });

    const insertCall = sql.calls.find((c) => /INSERT\s+INTO\s+public\.workspace_creator_tracked_pins/i.test(c.sql));
    assert.ok(insertCall, 'Expected bulk filter INSERT query');
    const q = insertCall.sql;

    const candMatch = q.match(/candidate_pins\s+AS\s+MATERIALIZED\s*\(([\s\S]*?)\),\s*pin_admission_anchors/i);
    assert.ok(candMatch, 'Expected candidate_pins CTE');
    const candBody = candMatch[1];
    assert.doesNotMatch(candBody, /ump\.daily_save_velocity|ump\.delta_saves_24h/i, 'candidate_pins must not project raw global ump velocity/delta');
    assert.doesNotMatch(candBody, /COALESCE\s*\(\s*ump\.(?:save_count|repin_count)\s*,\s*0\s*\)/i, 'Numeric bounds must NEVER coalesce NULL save/repin counts to 0');
    assert.match(candBody, /ump\.save_count\s+IS\s+NOT\s+NULL\s+AND\s+ump\.save_count\s*>=/i);
    assert.match(candBody, /ump\.save_count\s+IS\s+NOT\s+NULL\s+AND\s+ump\.save_count\s*<=/i);
    assert.match(candBody, /ump\.repin_count\s+IS\s+NOT\s+NULL\s+AND\s+ump\.repin_count\s*>=/i);
    assert.match(candBody, /ump\.repin_count\s+IS\s+NOT\s+NULL\s+AND\s+ump\.repin_count\s*<=/i);

    const matchedMatch = q.match(/matched_pins\s+AS\s*\(([\s\S]*?)\)\s*INSERT\s+INTO/i);
    assert.ok(matchedMatch, 'Expected matched_pins CTE');
    const matchedBody = matchedMatch[1];
    assert.match(matchedBody, /pvg\.pin_id\s+IS\s+NOT\s+NULL/i);
    assert.match(matchedBody, /COALESCE\s*\(\s*pvg\.ws_delta_saves_24h::double\s+precision\s*,\s*pvg\.ws_daily_save_velocity\s*\)\s+IS\s+NOT\s+NULL/i, 'minVelocity24h must reject Day-1 / unmeasured NULL velocity even when min_velocity_24h=0');
    assert.match(matchedBody, /COALESCE\s*\(\s*pvg\.has_save_ceiling\s*,\s*FALSE\s*\)/i, 'minVelocity24h must apply has_save_ceiling guard');
    assert.doesNotMatch(matchedBody, /cp_cand\.(?:delta_saves_24h|daily_save_velocity)/i, 'matched_pins must NEVER read raw cp_cand velocity/delta');
    assert.doesNotMatch(matchedBody, /COALESCE\s*\([^)]*,\s*0\s*\)\s*>=\s*\$\d+::double\s+precision/i, 'matched_pins must NEVER coalesce NULL velocity to 0');
  });

  it('listCreatorTrackedPins evaluates ws_span BEFORE LIMIT on gains_7d_desc and strips global ump velocity tie-breakers', async () => {
    const gainsSql = createMockSql(() => []);
    await listCreatorTrackedPins(gainsSql, {
      workspaceId: 2,
      competitorId: 55,
      sort: 'gains_7d_desc',
      limit: 10,
      offset: 0
    });
    const gainsQuery = gainsSql.calls.find((c) => /WITH\s+tracked_scope\s+AS\s+MATERIALIZED/i.test(c.sql))?.sql || '';
    assert.ok(gainsQuery.length > 0);
    assert.equal(ROLLING_GAINS_7D_MIN_SPAN_DAYS, 7);

    const pagedTrackedIdx = gainsQuery.indexOf('paged_tracked AS');
    const wsSpanIdx = gainsQuery.indexOf('ws_span ON TRUE');
    const pageLimitIdx = gainsQuery.search(/ORDER\s+BY\s+computed_gains_7d[\s\S]*?LIMIT\s+\$\d+\s+OFFSET\s+\$\d+/i);
    assert.ok(pagedTrackedIdx >= 0 && wsSpanIdx > pagedTrackedIdx && pageLimitIdx > wsSpanIdx,
      'sort=gains_7d_desc MUST evaluate workspace-isolated ws_span lateral BEFORE LIMIT/OFFSET');
    assert.match(gainsQuery, /COALESCE\s*\(\s*s\.elapsed_days\s*,\s*0\s*\)\s*<\s*7\b/i, 'ws_span must enforce ROLLING_GAINS_7D_MIN_SPAN_DAYS = 7');
    assert.match(gainsQuery, /ORDER\s+BY\s+computed_gains_7d\s+DESC\s+NULLS\s+LAST\s*,\s*ws_vel\.daily_save_velocity\s+DESC\s+NULLS\s+LAST/i);
    assert.doesNotMatch(gainsQuery, /ORDER\s+BY[\s\S]*ump\.gains_7d/i, 'Global ump.gains_7d must NEVER appear in ORDER BY');
    assert.doesNotMatch(gainsQuery, /ORDER\s+BY[\s\S]*ump\.daily_save_velocity/i, 'Global ump.daily_save_velocity must NEVER appear in ORDER BY');
    assert.equal((gainsQuery.match(/ws_span\s+ON\s+TRUE/gi) || []).length, 1, 'gains_7d_desc must evaluate ws_span once (no duplicate post-LIMIT scan)');

    // Verify pre-page saves_desc has zero global ump.daily_save_velocity tie-breaker
    const savesSql = createMockSql(() => []);
    await listCreatorTrackedPins(savesSql, {
      workspaceId: 2,
      competitorId: 55,
      sort: 'saves_desc',
      limit: 10,
      offset: 0
    });
    const savesQuery = savesSql.calls.find((c) => /WITH\s+tracked_scope\s+AS\s+MATERIALIZED/i.test(c.sql))?.sql || '';
    const pagedKeysMatch = savesQuery.match(/paged_keys\s+AS\s+MATERIALIZED\s*\(([\s\S]*?)\),\s*ws_pin_anchors/i);
    assert.ok(pagedKeysMatch, 'saves_desc keeps fast pre-page pagination');
    assert.doesNotMatch(pagedKeysMatch[1], /ump\.daily_save_velocity/i, 'saves_desc pre-page ORDER BY must NEVER tie-break on global ump.daily_save_velocity');
    assert.match(pagedKeysMatch[1], /ORDER\s+BY\s+ump\.save_count\s+DESC\s+NULLS\s+LAST\s*,\s*t\.enrolled_at\s+DESC\s+NULLS\s+LAST\s*,\s*t\.pin_id\s+ASC/i);

    // Verify velocity_desc keeps post-LIMIT ws_span with strict >= 7d span
    const velSql = createMockSql(() => []);
    await listCreatorTrackedPins(velSql, {
      workspaceId: 2,
      competitorId: 55,
      sort: 'velocity_desc',
      limit: 10,
      offset: 0
    });
    const velQuery = velSql.calls.find((c) => /WITH\s+tracked_scope\s+AS\s+MATERIALIZED/i.test(c.sql))?.sql || '';
    const velPageLimitIdx = velQuery.search(/ORDER\s+BY\s+ws_vel\.daily_save_velocity[\s\S]*?LIMIT\s+\$\d+\s+OFFSET\s+\$\d+/i);
    const velWsSpanIdx = velQuery.indexOf('ws_span ON TRUE');
    assert.ok(velPageLimitIdx >= 0 && velWsSpanIdx > velPageLimitIdx,
      'sort=velocity_desc must keep ws_span post-LIMIT for sub-5ms page cost');
    assert.match(velQuery, /COALESCE\s*\(\s*s\.elapsed_days\s*,\s*0\s*\)\s*<\s*7\b/i);
  });
});

describe('229.3 Boards, Top-URL Pins, Facets & Board KPIs — Zero Raw ump Velocity Leaks & NULLS LAST', () => {
  it('boards-read-and-detail reads pvg.ws_* in both rawBoards and board24hRows (zero bps.*/cbp.* raw velocity)', async () => {
    const sql = createMockSql((q) => {
      if (/SELECT\s+id\s+FROM\s+competitor_profiles/i.test(q)) return [{ id: 55 }];
      return [];
    });
    await getCompetitorBoards(sql, 55, { username: 'alpha_chef', workspaceId: 2, hasFullSweep: true });

    const rawBoardsCall = sql.calls.find((c) => /board_rollup\s+AS/i.test(c.sql));
    const board24hCall = sql.calls.find((c) => /board_24h_gains\s+AS/i.test(c.sql));
    assert.ok(rawBoardsCall && board24hCall, 'Expected both rawBoards and board24hRows queries');

    for (const [label, q] of [['rawBoards', rawBoardsCall.sql], ['board24hRows', board24hCall.sql]]) {
      assert.match(q, /pin_velocity_gate\s+AS/i, `${label} must include pin_velocity_gate`);
      assert.match(q, /COALESCE\s*\(\s*pvg\.ws_delta_saves_24h::double\s+precision\s*,\s*pvg\.ws_daily_save_velocity\s*,\s*0\s*\)/i, `${label} must read pvg.ws_*`);
      assert.match(q, /NOT\s+COALESCE\s*\(\s*pvg\.has_save_ceiling\s*,\s*FALSE\s*\)/i, `${label} must guard has_save_ceiling`);
      assert.doesNotMatch(q, /\b(?:bps|cbp|ump)\.(?:delta_saves_24h|daily_save_velocity)\b/i, `${label} must NEVER read raw bps/cbp/ump velocity or delta`);
    }
  });

  it('creator-top-url-pins uses pvg.ws_* velocity and ORDER BY save_count DESC NULLS LAST (never COALESCE 0)', async () => {
    const sql = createMockSql((q) => {
      if (/FROM\s+competitor_profiles/i.test(q)) {
        return [{ id: 55, username: 'alpha_chef', website_url: 'https://alphachef.example.com', has_full_sweep: true, metadata: {} }];
      }
      return [];
    });
    await getTopDestinationUrlPins(sql, 55, { workspaceId: 2, slug: '/pasta-sauce', hasFullSweep: true });

    const drillCall = sql.calls.find((c) => /WITH\s+matched\s+AS/i.test(c.sql));
    assert.ok(drillCall, 'Expected getTopDestinationUrlPins SQL query');
    const q = drillCall.sql;

    const matchedPart = q.slice(0, q.indexOf('paged AS MATERIALIZED'));
    assert.doesNotMatch(matchedPart, /ump\.daily_save_velocity|ump\.delta_saves_24h/i, 'matched CTE must not carry raw global ump velocity/delta');

    const gatedMatch = q.match(/gated_paged\s+AS\s*\(([\s\S]*?)\)\s*SELECT/i);
    assert.ok(gatedMatch, 'Expected gated_paged CTE');
    assert.match(gatedMatch[1], /pvg\.ws_daily_save_velocity/i);
    assert.match(gatedMatch[1], /pvg\.ws_delta_saves_24h/i);
    assert.doesNotMatch(gatedMatch[1], /\bp\.(?:daily_save_velocity|delta_saves_24h)\b/i, 'gated_paged must NEVER read raw p.* velocity/delta');

    assert.match(q, /ORDER\s+BY\s+save_count\s+DESC\s+NULLS\s+LAST\s*,\s*created_at_pinterest\s+DESC\s+NULLS\s+LAST/i, 'Inner paged ORDER BY must use save_count DESC NULLS LAST');
    assert.match(q, /ORDER\s+BY\s+p\.save_count\s+DESC\s+NULLS\s+LAST\s*,\s*p\.created_at_pinterest\s+DESC\s+NULLS\s+LAST/i, 'Outer ORDER BY must use p.save_count DESC NULLS LAST');
    assert.doesNotMatch(q, /ORDER\s+BY\s+COALESCE\s*\(\s*(?:p\.)?save_count\s*,\s*0\s*\)/i, 'ORDER BY must NEVER coalesce save_count to 0');
  });

  it('creator-pins-list-facets replaces dp.ump_vel/cp.ump_vel with workspace-anchored pvg.ws_daily_save_velocity', async () => {
    const sql = createMockSql(() => [{
      catalog_total: 4, external_pins_total: 0, qualified_total: 1, ranked_total: 0,
      active_serp_total: 0, vault_serp_total: 0, high_velocity_total: 0,
      curator_pins_total: 2, curator_qualified_total: 0, curator_ranked_total: 0,
      curator_active_serp_total: 0, curator_vault_serp_total: 0, boards_json: []
    }]);
    await fetchCreatorPinsFacetsAndTotals(sql, {
      numericId: 55,
      normCreatorUser: 'alpha_chef',
      primaryDomain: 'alphachef.example.com',
      verifiedDomains: ['alphachef.example.com'],
      restrictToPrimaryDomain: false,
      wid: 2,
      hasFullSweep: true
    });
    const q = sql.calls[0]?.sql || '';
    assert.ok(q.length > 0);
    assert.doesNotMatch(q, /\bump_vel\b/i, 'creator-pins-list-facets must completely remove ump_vel');
    assert.doesNotMatch(q, /ump\.daily_save_velocity|ump\.delta_saves_24h/i, 'direct_pins/curator_pins must not project raw ump velocity');
    assert.match(q, /classified_cp\s+AS[\s\S]*pvg\.ws_daily_save_velocity[\s\S]*AS\s+ws_daily_save_velocity/i);
    assert.match(q, /unfiltered_agg\s+AS[\s\S]*COALESCE\s*\(\s*ws_daily_save_velocity\s*,\s*0\s*\)\s*>=\s*3\.5[\s\S]*COALESCE\s*\(\s*ws_daily_save_velocity\s*,\s*0\s*\)\s*>=\s*10/i);
    assert.match(q, /curator_agg\s+AS[\s\S]*NOT\s+COALESCE\s*\(\s*pvg\.has_save_ceiling\s*,\s*FALSE\s*\)[\s\S]*COALESCE\s*\(\s*pvg\.ws_daily_save_velocity\s*,\s*0\s*\)\s*>=\s*3\.5/i);
  });

  it('queryBoardPinKpis gates winning_pins_count via buildCreatorPinVelocityGateCtesSql + 10000001 ceiling guard', async () => {
    const captured = [];
    const sql = createMockSql((q, vals) => {
      captured.push({ sql: q, values: vals });
      const wid = vals.includes(2) ? 2 : 1;
      return [{ indexed_pins: 5, total_saves: 250, winning_pins_count: wid === 2 ? 0 : 2, product_pins_count: 1 }];
    });

    const ws2Kpis = await queryBoardPinKpis(sql, {
      competitorId: 55, workspaceId: 2, hasFullSweep: true, normCreator: 'alpha_chef', boardId: 'b-900', boardName: ''
    });
    const ws1Kpis = await queryBoardPinKpis(sql, {
      competitorId: 55, workspaceId: 1, hasFullSweep: true, normCreator: 'alpha_chef', boardId: 'b-900', boardName: ''
    });
    assert.equal(ws2Kpis.winning_pins_count, 0, 'WS2 Day-1 board KPI must suppress unanchored velocity winners');
    assert.equal(ws1Kpis.winning_pins_count, 2, 'WS1 Day-2+ board KPI counts workspace-anchored velocity winners');

    const q = captured[0]?.sql || '';
    assert.match(q, /WITH\s+board_pins\s+AS\s+MATERIALIZED/i);
    assert.match(q, /pin_anchors\s+AS\s+MATERIALIZED/i);
    assert.match(q, /pin_velocity_gate\s+AS/i);
    assert.match(q, /LEFT\s+JOIN\s+pin_velocity_gate\s+pvg\s+ON\s+pvg\.pin_id\s*=\s*p\.pin_id/i);
    assert.match(q, /NOT\s+COALESCE\s*\(\s*pvg\.has_save_ceiling\s*,\s*FALSE\s*\)/i);
    assert.match(q, /COALESCE\s*\(\s*p\.save_count\s*,\s*0\s*\)\s*<\s*10000001/i);
    assert.match(q, /COALESCE\s*\(\s*pvg\.ws_daily_save_velocity\s*,\s*0\s*\)\s*>=\s*3\.5/i);
    assert.doesNotMatch(q, /ump\.daily_save_velocity|p\.daily_save_velocity/i, 'queryBoardPinKpis must never read raw ump/p daily_save_velocity');
    assert.doesNotMatch(q, /\),\s*SELECT\b/i, 'Must not emit trailing comma before SELECT');
  });
});

describe('229.4 RFC-3 Creator SQL NULL vs 0 Preservation (List SQL Narrow/Wide & Top-URLs AVG)', () => {
  it('creator-pins-list-narrow-sql (Mode A) & creator-pins-list-sql (Mode B) drop COALESCE(save_count, 0) and emit null saves', async () => {
    // Mode A: ultra-narrow fast query
    const narrowSql = createMockSql(() => []);
    await queryCreatorPinsListRows(narrowSql, { ...BASE_PINS_LIST_CTX, minSavesNum: 0, maxSavesNum: 50 });
    const narrowQ = narrowSql.calls[0]?.sql || '';
    const narrowEnriched = narrowQ.match(/enriched\s+AS\s*\(([\s\S]*?)\),\s*filtered\s+AS/i);
    assert.ok(narrowEnriched, 'Expected Mode A enriched CTE');
    assert.doesNotMatch(narrowEnriched[1], /COALESCE\s*\(\s*dp\.save_count\s*,\s*0\s*\)/i, 'Mode A must preserve NULL save_count');
    assert.match(narrowEnriched[1], /dp\.save_count::bigint\s+AS\s+save_count/i);
    assert.match(narrowQ, /e\.save_count\s+IS\s+NOT\s+NULL\s+AND\s+e\.save_count\s*>=/i);
    assert.match(narrowQ, /e\.save_count\s+IS\s+NOT\s+NULL\s+AND\s+e\.save_count\s*<=/i);

    // Mode B: wide filtered query (both official + curator branches)
    const wideSql = createMockSql(() => []);
    await queryCreatorPinsListRows(wideSql, {
      ...BASE_PINS_LIST_CTX,
      activeScope: 'ecosystem',
      sort: 'velocity_desc',
      minSavesNum: 0,
      maxSavesNum: 50
    });
    const wideQ = wideSql.calls[0]?.sql || '';
    const wideEnriched = wideQ.match(/enriched\s+AS\s*\(([\s\S]*?)\),\s*base_filtered\s+AS/i);
    assert.ok(wideEnriched, 'Expected Mode B enriched CTE');
    assert.doesNotMatch(wideEnriched[1], /COALESCE\s*\(\s*(?:dp|ump)\.save_count\s*,\s*0\s*\)/i, 'Mode B official & curator branches must preserve NULL save_count');
    assert.match(wideEnriched[1], /dp\.save_count::bigint\s+AS\s+save_count/i);
    assert.match(wideEnriched[1], /ump\.save_count::bigint\s+AS\s+save_count/i);
    assert.match(wideQ, /e\.save_count\s+IS\s+NOT\s+NULL\s+AND\s+e\.save_count\s*>=/i);

    // End-to-end null propagation through listCompetitorAccountPins
    const endToEndSql = createMockSql((q) => {
      if (/FROM\s+competitor_profiles/i.test(q)) {
        return [{ id: 55, username: 'alpha_chef', website_url: 'https://alphachef.example.com', has_full_sweep: true, metadata: {} }];
      }
      if (/FROM\s+ordered_paged/i.test(q)) {
        return [
          { pin_id: '900000000001', title: 'Unhydrated Pin', save_count: null, repin_count: null, comment_count: 0, share_count: 0, full_count: 2 },
          { pin_id: '900000000002', title: 'Hydrated Zero Pin', save_count: 0, repin_count: 0, comment_count: 0, share_count: 0, full_count: 2 }
        ];
      }
      return [];
    });
    const payload = await listCompetitorAccountPins(endToEndSql, 55, { workspaceId: 2, sort: 'saves_desc' });
    assert.equal(payload.pins[0].saves, null, 'Unhydrated pin must preserve saves === null (no zero coercion shadowing save_count)');
    assert.equal(payload.pins[0].save_count, null, 'Unhydrated pin must preserve save_count === null');
    assert.equal(payload.pins[1].saves, 0, 'Genuine hydrated 0 pin must preserve saves === 0');
    assert.equal(payload.pins[1].save_count, 0, 'Genuine hydrated 0 pin must preserve save_count === 0');
  });

  it('creator-top-urls removes COALESCE(save_count, 0) in raw_pins and before AVG(save_count)', async () => {
    const sql = createMockSql((q) => {
      if (/FROM\s+competitor_profiles/i.test(q)) {
        return [{ id: 55, username: 'alpha_chef', website_url: 'https://alphachef.example.com', has_full_sweep: true, metadata: {} }];
      }
      return [];
    });
    await getTopDestinationUrls(sql, 55, { workspaceId: 2, scope: 'ecosystem', hasFullSweep: true });

    const urlQuery = sql.calls.find((c) => /WITH\s+direct_creator_pins_raw\s+AS\s+MATERIALIZED/i.test(c.sql))?.sql || '';
    assert.ok(urlQuery.length > 0);

    const rawPinsMatch = urlQuery.match(/raw_pins\s+AS\s*\(([\s\S]*?)\),\s*base\s+AS/i);
    assert.ok(rawPinsMatch, 'Expected raw_pins CTE');
    assert.doesNotMatch(rawPinsMatch[1], /COALESCE\s*\(\s*(?:dcp|ump)\.save_count\s*,\s*0\s*\)/i, 'raw_pins must NOT coerce NULL save_count to 0 before AVG');
    assert.match(rawPinsMatch[1], /dcp\.save_count\s+AS\s+save_count/i);
    assert.match(rawPinsMatch[1], /ump\.save_count\s+AS\s+save_count/i);

    const aggMatch = urlQuery.match(/aggregated\s+AS\s*\(([\s\S]*?)\),\s*paged_urls\s+AS/i);
    assert.ok(aggMatch, 'Expected aggregated CTE');
    assert.match(aggMatch[1], /ROUND\s*\(\s*AVG\s*\(\s*save_count\s*\)\s*\)::int\s+AS\s+avg_saves/i, 'avg_saves must aggregate AVG(save_count) without COALESCE(..., 0)');
    assert.doesNotMatch(aggMatch[1], /AVG\s*\(\s*COALESCE\s*\(/i, 'AVG must NEVER wrap COALESCE');
    assert.match(aggMatch[1], /COALESCE\s*\(\s*SUM\s*\(\s*save_count\s*\)\s*,\s*0\s*\)::bigint\s+AS\s+total_saves/i);

    const rawCtePart = urlQuery.slice(0, urlQuery.indexOf('direct_creator_pins AS'));
    assert.doesNotMatch(rawCtePart, /ump\.daily_save_velocity|ump\.delta_saves_24h/i, 'Raw pin CTEs must not carry unused global ump velocity/delta');
  });

  it('remediates PR-04 Wave 3 nullability findings across top-url-pins, top-urls-format, UI saves/repins guards, and minVelNum SQL', async () => {
    // 1. creator-top-url-pins preserves null save_count & repin_count (never coerces null -> 0)
    const topUrlPinsSql = createMockSql((q) => {
      if (/FROM\s+competitor_profiles/i.test(q)) {
        return [{ id: 55, username: 'alpha_chef', website_url: 'https://alphachef.example.com', has_full_sweep: true, metadata: {} }];
      }
      if (/FROM\s+gated_paged\s+p/i.test(q)) {
        return [
          { pin_id: '900000001001', title: 'Unhydrated Pin', clean_domain: 'alphachef.example.com', save_count: null, repin_count: null, delta_saves_24h: null, daily_save_velocity: null, total_count: 3 },
          { pin_id: '900000001002', title: 'Zero Hydrated Pin', clean_domain: 'alphachef.example.com', save_count: 0, repin_count: 0, delta_saves_24h: 0, daily_save_velocity: 0, total_count: 3 },
          { pin_id: '900000001003', title: 'Positive Pin', clean_domain: 'alphachef.example.com', save_count: '42', repin_count: '7', delta_saves_24h: '5', daily_save_velocity: '5', total_count: 3 }
        ];
      }
      return [];
    });
    const drillRes = await getTopDestinationUrlPins(topUrlPinsSql, 55, { workspaceId: 2, slug: '/pasta', hasFullSweep: true });
    assert.deepEqual(drillRes.pins.map((p) => [p.save_count, p.repin_count, p.velocity_24h]), [[null, null, null], [0, 0, 0], [42, 7, 5]]);

    // 2. creator-top-urls-format preserves null avg_saves & velocity_24h (while keeping genuine 0)
    const formattedUrls = formatTopUrlsResponse({
      rows: [
        { total_count: 4, clean_slug: '/unhydrated', domain: 'alphachef.example.com', pin_count: 2, total_saves: 0, avg_saves: null, velocity_24h: null },
        { total_count: 4, clean_slug: '/zero', domain: 'alphachef.example.com', pin_count: 2, total_saves: 0, avg_saves: 0, velocity_24h: 0 },
        { total_count: 4, clean_slug: '/measured', domain: 'alphachef.example.com', pin_count: 2, total_saves: 256, avg_saves: '128', velocity_24h: '4.5' },
        { total_count: 4, clean_slug: '/empty', domain: 'alphachef.example.com', pin_count: 1, total_saves: 0, avg_saves: '', velocity_24h: '' }
      ],
      dossierDomainSet: new Set(), primaryDomain: 'alphachef.example.com', verifiedDomains: ['alphachef.example.com'],
      includeCuratorsInQuery: false, activeScope: 'official', pNum: 1, pLim: 10
    });
    assert.deepEqual(formattedUrls.urls.map((u) => [u.avg_saves, u.velocity_24h]), [[null, null], [0, 0], [128, 4.5], [null, null]]);

    // 3. UI null guards in creators-profile-boards & dashboard-creator-modals prevent '— saves' / '— repins'
    const urlsUiHtml = renderCreatorsProfileUrls();
    assert.equal(urlsUiHtml.includes("x-text=\"formatNumber(up.save_count) + ' saves'\""), false);
    assert.equal(urlsUiHtml.includes("x-text=\"formatNumber(up.repin_count) + ' repins'\""), false);
    assert.ok(urlsUiHtml.includes("up.save_count != null ? (formatNumber(up.save_count) + ' saves') : '—'"));
    assert.ok(urlsUiHtml.includes("up.repin_count != null ? (formatNumber(up.repin_count) + ' repins') : '—'"));
    const previewHtml = renderCreatorPreviewState();
    assert.equal(previewHtml.includes("x-text=\"formatNumber(p.saves ?? p.save_count) + ' saves'\""), false);
    assert.ok(previewHtml.includes("(p.saves ?? p.save_count) != null ? (formatNumber(p.saves ?? p.save_count) + ' saves') : '—'"));

    // 4. creator-pins-list-sql minVelNum rejects Day-1 / deleted NULL velocity even when minVelNum=0
    const velFilterSql = createMockSql(() => []);
    await queryCreatorPinsListRows(velFilterSql, { ...BASE_PINS_LIST_CTX, minVelNum: 0 });
    const velQ = velFilterSql.calls[0]?.sql || '';
    assert.match(velQ, /pvg\.pin_id\s+IS\s+NOT\s+NULL\s+AND\s+NOT\s+e\.is_deleted\s+AND\s+COALESCE\s*\(\s*pvg\.ws_delta_saves_24h::double\s+precision\s*,\s*pvg\.ws_daily_save_velocity\s*\)\s+IS\s+NOT\s+NULL/i);
    assert.match(velQ, /CASE\s+WHEN\s+COALESCE\s*\(\s*pvg\.has_save_ceiling\s*,\s*FALSE\s*\)\s+THEN\s+0::double\s+precision\s+ELSE\s+COALESCE\s*\(\s*pvg\.ws_delta_saves_24h::double\s+precision\s*,\s*pvg\.ws_daily_save_velocity\s*\)\s+END\s*\)\s*>=\s*\$\d+::double\s+precision/i);
    assert.doesNotMatch(velQ, /COALESCE\s*\(\s*CASE\s+WHEN\s+e\.is_deleted\s+OR\s+pvg\.pin_id\s+IS\s+NULL[\s\S]*?,\s*0\s*\)\s*>=\s*\$\d+::double\s+precision/i);
  });
});
