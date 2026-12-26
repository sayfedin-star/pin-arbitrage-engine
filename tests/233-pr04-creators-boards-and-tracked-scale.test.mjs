/**
 * tests/233-pr04-creators-boards-and-tracked-scale.test.mjs
 *
 * PR-04 Red-Team Remediation Suite (`<= 450 NL`, zero `node:fs`, zero mock-echo):
 * 1. `V-20`: PG16 O(LIMIT) Two-Tier `tracked-pins-repo-sql.mjs` `gains_7d_desc` plan
 *    (`pdm_global_span`, anchor/span-gated `est_gains_7d`, post-LIMIT `ws_span` + `ws_repin` + `cp`).
 * 2. `V-02` + `P2 #7`: `creator-top-urls.mjs` outer `_page_ord` `ORDER BY`, nullable `total_saves`/`total_repins`,
 *    `NULLS LAST` fallback tie-breaker, and `PINTEREST_METRIC_CEILING` SSOT import.
 * 3. `V-03` + `P2 #7`: `creator-pins-list-sql.mjs` / `narrow-sql` nullable `comment_count`/`share_count`,
 *    strict `stageFilter='DORMANT'` (rejects NULL velocity & tombstoned pins), and ceiling SSOT.
 * 4. `V-04`: `boards-read-and-detail.mjs` / `boards-read-helpers.mjs` / `creators-board-pins-helpers.mjs`
 *    Day-1 `gain_24h: null`, all-unhydrated `total_saves: null`, flat `boardDynamicRows`, legacy mock compat.
 * 5. `P2 #6`: `creator-detail-domains.mjs` / `creator-detail-domains-format.mjs` all-NULL `SUM -> NULL`
 *    and `NULLS LAST` domain tie-break sorting.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PINTEREST_METRIC_CEILING, ROLLING_GAINS_7D_MIN_SPAN_DAYS } from '../src/lib/hydration-sql.mjs';
import { listCreatorTrackedPins } from '../src/modules/creators/tracked-pins-repo-sql.mjs';
import { getTopDestinationUrls } from '../src/modules/creators/creator-top-urls.mjs';
import { formatTopUrlsResponse } from '../src/modules/creators/creator-top-urls-format.mjs';
import { queryCreatorPinsListRows } from '../src/modules/creators/creator-pins-list-sql.mjs';
import { listCompetitorAccountPins } from '../src/modules/creators/creator-pins-list.mjs';
import { getTopDestinationUrlPins } from '../src/modules/creators/creator-top-url-pins.mjs';
import { getCompetitorBoards } from '../src/modules/creators/boards-read-and-detail.mjs';
import { aggregateAndFormatBoards } from '../src/modules/creators/boards-read-helpers.mjs';
import { queryBoardPinKpis } from '../src/routes/creators-board-pins-helpers.mjs';
import { queryCreatorDetailMetricsAndDomains } from '../src/modules/creators/creator-detail-domains.mjs';
import { buildFormattedCreatorDomains } from '../src/modules/creators/creator-detail-domains-format.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const BASE_PINS_CTX = {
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

describe('233.1 V-20 — tracked-pins-repo-sql PG16 O(LIMIT) Two-Tier gains_7d_desc Scale Plan', () => {
  it('bounds ws_span, ws_repin, and competitor_profiles joins strictly POST-LIMIT while blocking 5d legacy and cross-WS leaks', async () => {
    const sql = createMockSql(() => []);
    await listCreatorTrackedPins(sql, { workspaceId: 2, competitorId: 55, sort: 'gains_7d_desc', limit: 25, offset: 50 });
    const q = sql.calls.find((c) => /WITH\s+tracked_scope\s+AS\s+MATERIALIZED/i.test(c.sql))?.sql || '';
    assert.ok(q.length > 0, 'Expected tracked pins query');

    // 1. O(1) idx_pdm_recorded_date global span short-circuit
    assert.match(q, /pdm_global_span\s+AS\s+MATERIALIZED\s*\([\s\S]*?ORDER\s+BY\s+pdm_min\.recorded_date\s+ASC\s+LIMIT\s+1[\s\S]*?ORDER\s+BY\s+pdm_max\.recorded_date\s+DESC\s+LIMIT\s+1/i);

    // 2. paged_tracked AS MATERIALIZED paginates BEFORE ws_span, ws_repin, and competitor_profiles
    const pagedMatch = q.match(/paged_tracked\s+AS\s+MATERIALIZED\s*\(([\s\S]*?)\)\s*SELECT\b/i);
    assert.ok(pagedMatch, 'Expected paged_tracked AS MATERIALIZED optimization fence');
    const innerSql = pagedMatch[1];
    const outerSql = q.slice(q.indexOf('FROM paged_tracked pt'));

    assert.doesNotMatch(innerSql, /ws_span\s+ON\s+TRUE/i, 'ws_span must NEVER execute pre-LIMIT inside paged_tracked');
    assert.doesNotMatch(innerSql, /ws_repin_lat/i, 'Pre-LIMIT ws_vel must run saves_only (zero repin pdm scans before LIMIT)');
    assert.doesNotMatch(innerSql, /JOIN\s+public\.competitor_profiles/i, 'competitor_profiles join must defer post-LIMIT');
    assert.match(innerSql, /ORDER\s+BY\s+est_gains_7d\s+DESC\s+NULLS\s+LAST\s*,\s*ws_vel\.daily_save_velocity\s+DESC\s+NULLS\s+LAST\s*,\s*t\.pin_id\s+ASC\s+LIMIT\s+\$\d+\s+OFFSET\s+\$\d+/i);

    // 3. Anchor + 7d global span + ceiling + last_scraped_at gates inside gains_7d_anchor_date & est_gains_7d
    assert.match(innerSql, new RegExp(`\\(pgs\\.max_date\\s*-\\s*pgs\\.min_date\\)\\s*<\\s*${ROLLING_GAINS_7D_MIN_SPAN_DAYS}`));
    assert.match(innerSql, new RegExp(`pa\\.anchor_date\\s*>\\s*\\(LEAST\\(\\(NOW\\(\\)\\s+AT\\s+TIME\\s+ZONE\\s+'UTC'\\)::date,\\s*pgs\\.max_date\\)\\s*-\\s*${ROLLING_GAINS_7D_MIN_SPAN_DAYS}\\)`, 'i'));
    assert.match(innerSql, new RegExp(`\\(ump\\.last_scraped_at\\s+AT\\s+TIME\\s+ZONE\\s+'UTC'\\)::date\\s*>=\\s*\\(pa\\.anchor_date\\s*\\+\\s*${ROLLING_GAINS_7D_MIN_SPAN_DAYS}\\)`, 'i'));
    assert.match(innerSql, new RegExp(`COALESCE\\(ump\\.save_count,\\s*0\\)\\s*>=\\s*${PINTEREST_METRIC_CEILING}`));
    assert.match(innerSql, /AS\s+gains_7d_anchor_date/i);
    assert.match(innerSql, /AS\s+est_gains_7d/i);

    // 4. Outer query joins cp, ws_repin, and ws_span strictly on paged_tracked (<= LIMIT rows) using pt.gains_7d_anchor_date
    assert.match(outerSql, /JOIN\s+public\.competitor_profiles\s+cp\s+ON\s+cp\.id\s*=\s*pt\.competitor_id/i);
    assert.match(outerSql, /ws_repin\s+ON\s+TRUE/i);
    assert.match(outerSql, /pt\.gains_7d_anchor_date\s+IS\s+NOT\s+NULL[\s\S]*ws_span\s+ON\s+TRUE/i);
    assert.match(outerSql, /ORDER\s+BY\s+gains_7d\s+DESC\s+NULLS\s+LAST\s*,\s*pt\.daily_save_velocity\s+DESC\s+NULLS\s+LAST\s*,\s*pt\.pin_id\s+ASC/i);
  });

  it('preserves nullable metrics and nulls live velocity/gains on tombstoned tracked pins', async () => {
    const sql = createMockSql((q) => (/SELECT\s+COUNT\(\*\)::int\s+AS\s+total/i.test(q)
      ? [{ total: 3 }]
      : [
          { pin_id: '700000000001', enrollment_source: 'manual_filter', save_count: null, repin_count: null, comment_count: null, share_count: null, daily_save_velocity: null, delta_saves_24h: null, delta_repins_24h: null, gains_7d: null, is_deleted: false },
          { pin_id: '700000000002', enrollment_source: 'auto_serp', save_count: '0', repin_count: '0', comment_count: 0, share_count: 0, daily_save_velocity: '0', delta_saves_24h: '0', delta_repins_24h: '0', gains_7d: '0', is_deleted: false },
          { pin_id: '700000000003', enrollment_source: 'auto_newborn', save_count: 500, repin_count: 40, daily_save_velocity: 12, delta_saves_24h: 12, delta_repins_24h: 2, gains_7d: 85, is_deleted: true, pin_status: 'deleted_404' }
        ]));
    const res = await listCreatorTrackedPins(sql, { workspaceId: 2, sort: 'gains_7d_desc', limit: 10 });
    assert.deepEqual(
      [res.items[0].save_count, res.items[0].repin_count, res.items[0].daily_save_velocity, res.items[0].gains_7d],
      [null, null, null, null]
    );
    assert.deepEqual(
      [res.items[1].save_count, res.items[1].repin_count, res.items[1].daily_save_velocity, res.items[1].gains_7d],
      [0, 0, 0, 0]
    );
    assert.deepEqual(
      [res.items[2].is_deleted, res.items[2].daily_save_velocity, res.items[2].delta_saves_24h, res.items[2].delta_repins_24h, res.items[2].gains_7d],
      [true, null, null, null, null]
    );
  });
});

describe('233.2 V-02 + P2 #7 — creator-top-urls Outer ORDER BY, Nullable SUMs & NULLS LAST', () => {
  it('enforces deterministic outer ORDER BY pu._page_ord ASC, NULLS LAST fallback, nullable SUMs, and ceiling SSOT across all sorts', async () => {
    for (const sortMode of ['saves_desc', 'saves_asc', 'pins_desc', 'avg_saves_desc', 'repins_desc', 'newest', 'velocity_desc']) {
      const sql = createMockSql((q) => (/FROM\s+competitor_profiles/i.test(q)
        ? [{ id: 55, username: 'alpha_chef', website_url: 'https://alphachef.example.com', has_full_sweep: true, metadata: {} }]
        : []));
      await getTopDestinationUrls(sql, 55, { workspaceId: 2, sort: sortMode, scope: 'ecosystem', hasFullSweep: true });
      const q = sql.calls.find((c) => /WITH\s+direct_creator_pins_raw\s+AS\s+MATERIALIZED/i.test(c.sql))?.sql || '';
      assert.ok(q.length > 0, `Expected query for sort=${sortMode}`);

      assert.match(q, /sorted_paged_urls\s+AS\s*\([\s\S]*?total_saves\s+DESC\s+NULLS\s+LAST\s*,\s*domain\s+ASC\s+NULLS\s+LAST\s*,\s*clean_slug\s+ASC\s+LIMIT/i, `Missing NULLS LAST fallback for ${sortMode}`);
      assert.match(q, /paged_urls\s+AS\s+MATERIALIZED\s*\(\s*SELECT\s+spu\.\*,\s*ROW_NUMBER\(\)\s+OVER\s*\(\)\s+AS\s+_page_ord\s+FROM\s+sorted_paged_urls\s+spu\s*\)/i);
      assert.match(q, /ORDER\s+BY\s+pu\._page_ord\s+ASC\s*;?\s*$/i, `Missing deterministic outer ORDER BY for ${sortMode}`);
      assert.match(q, /SUM\s*\(\s*save_count\s*\)::bigint\s+AS\s+total_saves/i);
      assert.match(q, /SUM\s*\(\s*repin_count\s*\)::bigint\s+AS\s+total_repins/i);
      assert.doesNotMatch(q, /COALESCE\s*\(\s*(?:dcp|ump)\.repin_count\s*,\s*0\s*\)/i);
      assert.doesNotMatch(q, /COALESCE\s*\(\s*SUM\s*\(\s*save_count\s*\)\s*,\s*0\s*\)|SUM\s*\(\s*COALESCE\s*\(\s*repin_count\s*,\s*0\s*\)\s*\)/i);
      if (sortMode === 'velocity_desc') {
        assert.match(q, new RegExp(`COALESCE\\s*\\(\\s*[rc]\\.save_count\\s*,\\s*0\\s*\\)\\s*>=\\s*${PINTEREST_METRIC_CEILING}`));
      }
    }
  });

  it('formatTopUrlsResponse preserves null total_saves/total_repins for all-unhydrated URLs while preserving hydrated 0', () => {
    const out = formatTopUrlsResponse({
      rows: [
        { total_count: 3, clean_slug: '/unhyd', domain: 'chef.example.com', pin_count: 3, total_saves: null, total_repins: null, avg_saves: null, velocity_24h: null },
        { total_count: 3, clean_slug: '/zero', domain: 'chef.example.com', pin_count: 2, total_saves: '0', total_repins: '0', avg_saves: '0', velocity_24h: '0' },
        { total_count: 3, clean_slug: '/live', domain: 'chef.example.com', pin_count: 4, total_saves: '1250', total_repins: '95', avg_saves: '313', velocity_24h: '8.4' }
      ],
      dossierDomainSet: new Set(), primaryDomain: 'chef.example.com', verifiedDomains: ['chef.example.com'],
      includeCuratorsInQuery: false, activeScope: 'official', pNum: 1, pLim: 10
    });
    assert.deepEqual(
      out.urls.map((u) => [u.clean_slug, u.total_saves, u.total_repins, u.avg_saves, u.velocity_24h]),
      [
        ['/unhyd', null, null, null, null],
        ['/zero', 0, 0, 0, 0],
        ['/live', 1250, 95, 313, 8.4]
      ]
    );
  });
});

describe('233.3 V-03 + P2 #7 — Creator Pins Nullable comment_count/share_count & Strict stageFilter=DORMANT', () => {
  it('requires measured non-deleted velocity < 0.5 for stageFilter=DORMANT (rejects NULL velocity and deleted_404)', async () => {
    const sql = createMockSql(() => []);
    await queryCreatorPinsListRows(sql, { ...BASE_PINS_CTX, stageFilter: 'DORMANT' });
    const q = sql.calls[0]?.sql || '';
    assert.ok(q.length > 0);
    assert.match(q, /\(\$\d+\s*=\s*'DORMANT'\s+AND\s+NOT\s+e\.is_deleted\s+AND\s+pvg\.pin_id\s+IS\s+NOT\s+NULL\s+AND\s+pvg\.ws_daily_save_velocity\s+IS\s+NOT\s+NULL\s+AND\s+pvg\.ws_daily_save_velocity\s*<\s*0\.5\)/i);
    assert.doesNotMatch(q, /'DORMANT'\s+AND\s+COALESCE\s*\(/i, 'DORMANT must NEVER coalesce NULL or tombstoned velocity to 0');
    assert.match(q, new RegExp(String(PINTEREST_METRIC_CEILING)));
    assert.doesNotMatch(q, /COALESCE\s*\(\s*(?:dp|ump)\.comment_count\s*,\s*0\s*\)|COALESCE\s*\(\s*ump_out\.share_count\s*,\s*0\s*\)/i);
  });

  it('preserves null vs 0 for comment_count, comments, and share_count across listCompetitorAccountPins and getTopDestinationUrlPins', async () => {
    const listSql = createMockSql((q) => {
      if (/FROM\s+competitor_profiles/i.test(q)) {
        return [{ id: 55, username: 'alpha_chef', website_url: 'https://alphachef.example.com', has_full_sweep: true, metadata: {} }];
      }
      if (/FROM\s+ordered_paged/i.test(q)) {
        return [
          { pin_id: '800000000001', title: 'Null Social', save_count: null, repin_count: null, comment_count: null, share_count: null, full_count: 2 },
          { pin_id: '800000000002', title: 'Zero Social', save_count: '0', repin_count: '0', comment_count: '0', share_count: '0', full_count: 2 }
        ];
      }
      return [];
    });
    const listRes = await listCompetitorAccountPins(listSql, 55, { workspaceId: 2, sort: 'comments_desc' });
    assert.deepEqual(
      listRes.pins.map((p) => [p.comments, p.comment_count, p.share_count]),
      [[null, null, null], [0, 0, 0]]
    );

    const drillSql = createMockSql((q) => {
      if (/FROM\s+competitor_profiles/i.test(q)) {
        return [{ id: 55, username: 'alpha_chef', website_url: 'https://alphachef.example.com', has_full_sweep: true, metadata: {} }];
      }
      if (/FROM\s+gated_paged\s+p/i.test(q)) {
        return [
          { pin_id: '800000000001', title: 'Null Comment', clean_domain: 'alphachef.example.com', save_count: 10, repin_count: 2, comment_count: null, total_count: 2 },
          { pin_id: '800000000002', title: 'Zero Comment', clean_domain: 'alphachef.example.com', save_count: 10, repin_count: 2, comment_count: '0', total_count: 2 }
        ];
      }
      return [];
    });
    const drillRes = await getTopDestinationUrlPins(drillSql, 55, { workspaceId: 2, slug: '/cake', hasFullSweep: true });
    assert.deepEqual(drillRes.pins.map((p) => p.comment_count), [null, 0]);
  });
});

describe('233.4 V-04 — Creator Boards Day-1 gain_24h: null, All-Unhydrated total_saves: null & Flat Rollup', () => {
  it('emits nullable SUM SQL across rawBoards, boardDynamicRows (flat GROUP BY), board24hRows, and wsMetricsBoardRows', async () => {
    const fullSql = createMockSql((q) => (/SELECT\s+id\s+FROM\s+competitor_profiles/i.test(q) ? [{ id: 55 }] : []));
    await getCompetitorBoards(fullSql, 55, { username: 'alpha_chef', workspaceId: 2, hasFullSweep: true });

    const rawQ = fullSql.calls.find((c) => /board_rollup\s+AS/i.test(c.sql))?.sql || '';
    const dynQ = fullSql.calls.find((c) => /dynamic_total_saves/i.test(c.sql))?.sql || '';
    const g24Q = fullSql.calls.find((c) => /board_24h_gains\s+AS/i.test(c.sql))?.sql || '';

    assert.match(rawQ, /SUM\s*\(\s*bps\.save_count\s*\)::bigint\s+AS\s+total_saves/i);
    assert.match(rawQ, /SUM\s*\(\s*bps\.repin_count\s*\)::bigint\s+AS\s+total_repins/i);
    assert.match(rawQ, /\(delta_saves_24h\s+IS\s+NOT\s+NULL\s+OR\s+daily_save_velocity\s+IS\s+NOT\s+NULL\)/i);
    assert.doesNotMatch(rawQ, /COALESCE\s*\(\s*SUM\s*\(|ELSE\s+0\b/i);

    assert.match(dynQ, /SUM\s*\(\s*ump\.save_count\s*\)::bigint\s+AS\s+dynamic_total_saves/i);
    assert.match(dynQ, /COUNT\s*\(\*\)\s+FILTER\s*\(\s*WHERE\s+ump\.save_count\s+IS\s+NOT\s+NULL\s*\)::int\s+AS\s+save_hydrated_count/i);
    assert.doesNotMatch(dynQ, /\bWITH\b|\bMATERIALIZED\b|COALESCE\s*\(\s*SUM\s*\(/i, 'boardDynamicRows must remain flat GROUP BY (forbidSubPlans/forbidCteScans)');

    assert.match(g24Q, /\(ump\.delta_saves_24h\s+IS\s+NOT\s+NULL\s+OR\s+ump\.daily_save_velocity\s+IS\s+NOT\s+NULL\)/i);
    assert.match(g24Q, /WHEN\s+pvg\.pin_id\s+IS\s+NULL\s+THEN\s+NULL::double\s+precision/i);
    assert.match(g24Q, /SELECT\s+board_id,\s*gain_24h,\s*velocity_pin_count\s+FROM\s+board_24h_gains/i);
    assert.doesNotMatch(g24Q, /COALESCE\s*\(\s*SUM\s*\(|ELSE\s+0\b/i);

    const metricsSql = createMockSql((q) => (/SELECT\s+id\s+FROM\s+competitor_profiles/i.test(q) ? [{ id: 55 }] : []));
    await getCompetitorBoards(metricsSql, 55, { username: 'alpha_chef', workspaceId: 2, hasFullSweep: false });
    const wsQ = metricsSql.calls.find((c) => /ws_total_saves/i.test(c.sql))?.sql || '';
    assert.match(wsQ, /SUM\s*\(\s*ump\.save_count\s*\)::bigint\s+AS\s+ws_total_saves/i);
    assert.match(wsQ, /save_hydrated_count/i);
    assert.doesNotMatch(wsQ, /COALESCE\s*\(\s*SUM\s*\(/i);
  });

  it('aggregateAndFormatBoards emits null on Day-1 gain_24h and all-unhydrated boards while preserving hydrated 0 and legacy mocks', () => {
    const storedRes = aggregateAndFormatBoards({
      numericId: 55, cleanUser: 'alpha_chef', effectiveFullSweep: true,
      storedBoards: [
        { id: 1, competitor_id: 55, board_id: 'b_day1_unhyd', name: 'Day1 Unhydrated', pin_count: 10, total_saves: 0, total_repins: 0, last_swept_at: '2026-12-26T00:00:00Z' },
        { id: 2, competitor_id: 55, board_id: 'b_day2_zero', name: 'Day2 Flat Zero', pin_count: 8, total_saves: 0, total_repins: 0, last_swept_at: '2026-12-26T00:00:00Z' },
        { id: 3, competitor_id: 55, board_id: 'b_day2_grow', name: 'Day2 Growing', pin_count: 12, total_saves: 400, total_repins: 50, last_swept_at: '2026-12-26T00:00:00Z' },
        { id: 4, competitor_id: 55, board_id: 'b_legacy_mock', name: 'Legacy Mock', pin_count: 5, total_saves: 0, total_repins: 0, last_swept_at: null }
      ],
      rawBoards: [],
      boardDynamicRows: [
        { board_id: 'b_day1_unhyd', indexed_pin_count: 10, dynamic_total_saves: null, dynamic_total_repins: null, save_hydrated_count: 0, repin_hydrated_count: 0 },
        { board_id: 'b_day2_zero', indexed_pin_count: 8, dynamic_total_saves: '0', dynamic_total_repins: '0', save_hydrated_count: 3, repin_hydrated_count: 2 },
        { board_id: 'b_day2_grow', indexed_pin_count: 12, dynamic_total_saves: '420', dynamic_total_repins: '55', save_hydrated_count: 12, repin_hydrated_count: 12 },
        { board_id: 'b_legacy_mock', indexed_pin_count: 5, dynamic_total_saves: 900, dynamic_total_repins: 100, repin_hydrated_count: 5 }
      ],
      board24hRows: [
        { board_id: 'b_day1_unhyd', gain_24h: null, velocity_pin_count: 0 },
        { board_id: 'b_day2_zero', gain_24h: '0', velocity_pin_count: 3 },
        { board_id: 'b_day2_grow', gain_24h: '27.6', velocity_pin_count: 12 },
        { board_id: 'b_legacy_mock', gain_24h: 19 }
      ],
      wsMetricsBoardRows: []
    });

    const byId = new Map(storedRes.map((b) => [b.board_id, b]));
    assert.deepEqual([byId.get('b_day1_unhyd').total_saves, byId.get('b_day1_unhyd').total_repins, byId.get('b_day1_unhyd').gain_24h, byId.get('b_day1_unhyd')['24h_gain']], [null, null, null, null]);
    assert.deepEqual([byId.get('b_day2_zero').total_saves, byId.get('b_day2_zero').total_repins, byId.get('b_day2_zero').gain_24h], [0, 0, 0]);
    assert.deepEqual([byId.get('b_day2_grow').total_saves, byId.get('b_day2_grow').total_repins, byId.get('b_day2_grow').gain_24h], [420, 55, 28]);
    assert.deepEqual([byId.get('b_legacy_mock').total_saves, byId.get('b_legacy_mock').gain_24h], [900, 19]);

    const rawOnlyRes = aggregateAndFormatBoards({
      numericId: 55, cleanUser: 'alpha_chef', effectiveFullSweep: true,
      storedBoards: [],
      rawBoards: [
        { name: 'Raw Day1 Unhyd', pin_count: 4, total_saves: null, total_repins: null, gain_24h: null, velocity_pin_count: 0 },
        { name: 'Raw Day2 Zero', pin_count: 4, total_saves: '0', total_repins: '0', gain_24h: '0', velocity_pin_count: 4 }
      ],
      boardDynamicRows: [], board24hRows: [], wsMetricsBoardRows: []
    });
    assert.deepEqual([rawOnlyRes[0].total_saves, rawOnlyRes[0].total_repins, rawOnlyRes[0].gain_24h], [null, null, null]);
    assert.deepEqual([rawOnlyRes[1].total_saves, rawOnlyRes[1].total_repins, rawOnlyRes[1].gain_24h], [0, 0, 0]);

    const wsMetricsRes = aggregateAndFormatBoards({
      numericId: 55, cleanUser: 'alpha_chef', effectiveFullSweep: false,
      storedBoards: [{ id: 1, competitor_id: 55, board_id: 'b_ws_unhyd', name: 'WS Unhyd', pin_count: 5, total_saves: 0 }],
      rawBoards: [], boardDynamicRows: [], board24hRows: [],
      wsMetricsBoardRows: [{ board_id: 'b_ws_unhyd', indexed_pin_count: 5, ws_total_saves: null, ws_total_repins: null, save_hydrated_count: 0, repin_hydrated_count: 0 }]
    });
    assert.deepEqual([wsMetricsRes[0].total_saves, wsMetricsRes[0].total_repins, wsMetricsRes[0].gain_24h], [null, null, null]);
  });

  it('queryBoardPinKpis preserves null on 0-pin / all-unhydrated boards and integer 0 on hydrated-zero boards', async () => {
    const emptySql = createMockSql(() => [{ indexed_pins: 0, total_saves: null, save_hydrated_pins: 0, winning_pins_count: 0, product_pins_count: 0 }]);
    const emptyKpi = await queryBoardPinKpis(emptySql, {
      competitorId: 55, workspaceId: 2, hasFullSweep: true, normCreator: 'alpha_chef', boardId: 'b_empty', boardName: ''
    });
    assert.equal(emptyKpi.total_saves, null);

    const zeroSql = createMockSql(() => [{ indexed_pins: 3, total_saves: '0', save_hydrated_pins: 1, winning_pins_count: 0, product_pins_count: 0 }]);
    const zeroKpi = await queryBoardPinKpis(zeroSql, {
      competitorId: 55, workspaceId: 2, hasFullSweep: true, normCreator: 'alpha_chef', boardId: 'b_zero', boardName: ''
    });
    assert.equal(zeroKpi.total_saves, 0);
  });
});

describe('233.5 P2 #6 — creator-detail-domains & creator-detail-domains-format All-Null SUM -> NULL', () => {
  it('emits nullable SUMs in agg_stats, domain_breakdown, and eco_agg with NULLS LAST ordering', async () => {
    const sql = createMockSql(() => [{}]);
    await queryCreatorDetailMetricsAndDomains(sql, {
      compId: 55, normUser: 'alpha_chef', initialPrimaryDomain: 'alphachef.example.com',
      verifiedDomains: ['alphachef.example.com'], includeCurators: true, wid: 2, effectiveFullSweep: true
    });
    const q = sql.calls[0]?.sql || '';

    const aggMatch = q.match(/agg_stats\s+AS\s*\(([\s\S]*?)\),\s*domain_rows_src\s+AS/i);
    assert.ok(aggMatch, 'Expected agg_stats CTE');
    assert.match(aggMatch[1], /SUM\s*\(\s*save_count\s*\)::bigint\s+AS\s+total_saves/i);
    assert.match(aggMatch[1], /SUM\s*\(\s*repin_count\s*\)::bigint\s+AS\s+total_repins/i);
    assert.match(aggMatch[1], /SUM\s*\(\s*share_count\s*\)::bigint\s+AS\s+total_shares/i);
    assert.match(aggMatch[1], /SUM\s*\(\s*COALESCE\s*\(\s*delta_saves_24h::numeric\s*,\s*daily_save_velocity::numeric\s*\)\s*\)::numeric\s+AS\s+live_delta_saves_24h/i);
    assert.match(aggMatch[1], /SUM\s*\(\s*delta_repins_24h\s*\)::numeric\s+AS\s+live_delta_repins_24h/i);
    assert.doesNotMatch(aggMatch[1], /COALESCE\s*\(\s*SUM\s*\(|COALESCE\s*\(\s*delta_saves_24h\s*,\s*daily_save_velocity\s*,\s*0\s*\)|COALESCE\s*\(\s*delta_repins_24h\s*,\s*0\s*\)/i);

    const domMatch = q.match(/domain_breakdown\s+AS\s*\(([\s\S]*?)\),\s*eco_combined\s+AS/i);
    assert.ok(domMatch, 'Expected domain_breakdown CTE');
    assert.match(domMatch[1], /SUM\s*\(\s*c\.save_count\s*\)::bigint\s+AS\s+total_saves/i);
    assert.doesNotMatch(domMatch[1], /COALESCE\s*\(\s*SUM\s*\(\s*c\.save_count\s*\)\s*,\s*0\s*\)/i);

    const ecoAggMatch = q.match(/eco_agg\s+AS\s*\(([\s\S]*?)\)\s*SELECT/i);
    assert.ok(ecoAggMatch, 'Expected eco_agg CTE');
    assert.doesNotMatch(ecoAggMatch[1], /COALESCE\s*\(\s*SUM\s*\(\s*saves\s*\)/i);
    assert.match(q, /ORDER\s+BY\s+d\.is_primary\s+DESC\s*,\s*d\.pin_count\s+DESC\s*,\s*d\.total_saves\s+DESC\s+NULLS\s+LAST\s*,\s*d\.domain\s+ASC/i);
  });

  it('buildFormattedCreatorDomains preserves null vs 0 total_saves, emits integers, and sorts NULLS LAST', () => {
    const out = buildFormattedCreatorDomains({
      rawDomains: [
        { domain: 'a-unhyd.example.com', pin_count: 5, total_saves: null, daily_saves_velocity: null, delta_saves_24h: null },
        { domain: 'z-zero.example.com', pin_count: 5, total_saves: '0', daily_saves_velocity: 0, delta_saves_24h: 0 },
        { domain: 'm-live.example.com', pin_count: 5, total_saves: '120', daily_saves_velocity: 3.4, delta_saves_24h: 4 }
      ],
      totalPins: 15,
      cleanPrimary: '',
      verifiedDomains: []
    });
    assert.deepEqual(
      out.map((d) => [d.domain, d.total_saves]),
      [
        ['m-live.example.com', 120],
        ['z-zero.example.com', 0],
        ['a-unhyd.example.com', null]
      ],
      'Equal pin_count domains must sort positive -> 0 -> null (NULLS LAST)'
    );
  });
});
