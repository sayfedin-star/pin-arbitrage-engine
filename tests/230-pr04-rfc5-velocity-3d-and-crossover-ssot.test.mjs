/**
 * tests/230-pr04-rfc5-velocity-3d-and-crossover-ssot.test.mjs
 *
 * PR-04 Wave 2C Offline Behavioral Contract Suite (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. L3 `workspace-velocity-3d-sql.mjs` SSOT adoption & 1:1 sort-vs-display parity across
 *     `folders-crossover-page-sql.mjs` and `folders-crossover-window-sql.mjs` (`save_span_days >= 3`,
 *     `repin_span_days >= 3`, 10M+ ceiling & mid-window hydration-jump suppression, Day-1 / NULL-anchor
 *     fail-closed isolation, 25,000 cap, 2d staleness, SQL identifier injection guards).
 *  2. `folders-crossover-enrichment.mjs` L4 -> L3 symmetric creator status gate (`creatorIsPersonalSql`
 *     with live `'GL'` `trends_cache` `'creator_non_business'` check + `creatorNotRemoved404StatusSql`
 *     alongside existing `(0,0)/(1,1)` zero-reach guard).
 *  3. `trends-popular-pins-history-sql.mjs` & `trends-popular-pins.mjs` multi-WS velocity isolation
 *     + real JS behavioral filtering (snowflake validation, unscoped `has_dossier: false`, URL/entity
 *     sanitization).
 *  4. `campaign-tracking-queries.mjs` `ROLLING_GAINS_7D_MIN_SPAN_DAYS` (`7`) + mid-window/staleness
 *     SQL parity, real JS tombstone metric nulling & wire sanitization, and strict `>= 7d` math SSOT.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ROLLING_GAINS_7D_MIN_SPAN_DAYS,
  PINTEREST_METRIC_CEILING,
  DAILY_VELOCITY_CAP,
  MAX_24H_VELOCITY_STALENESS_DAYS
} from '../src/lib/hydration-sql.mjs';
import { calculateRollingGainsFromSnapshots } from '../src/lib/math-rolling-gains.mjs';
import {
  buildVelocity3dPdmAggLateralSql,
  buildVelocity3dBaselineUnpackSql,
  buildWorkspacePin3dMetricsCteSql,
  buildWorkspace3dWindowSelectColsSql
} from '../src/modules/workspaces/workspace-velocity-3d-sql.mjs';
import { buildCrossoverPin3dMetricsCteSql } from '../src/modules/keywords/folders-crossover-page-sql.mjs';
import { queryAnchoredPinWindowMetrics } from '../src/modules/keywords/folders-crossover-window-sql.mjs';
import { queryAggregatedFolderPins } from '../src/modules/keywords/folders-crossover-sql.mjs';
import { parseCrossoverQueryOptions } from '../src/modules/keywords/folders-crossover-query.mjs';
import { fetchCreatorEnrichment } from '../src/modules/keywords/folders-crossover-enrichment.mjs';
import {
  resolvePinIdsByImageSignatures,
  queryKeywordPopularPinsHistoryRows
} from '../src/modules/keywords/trends-popular-pins-history-sql.mjs';
import {
  syncPopularPinsHistory,
  loadKeywordPopularPinsHistory
} from '../src/modules/keywords/trends-popular-pins.mjs';
import { getCampaignTrackedPinsSummary } from '../src/modules/workspaces/campaign-tracking-queries.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

describe('230.1 L3 workspace-velocity-3d-sql SSOT & Crossover Sort-vs-Display 1:1 Parity', () => {
  it('enforces exact 3d span, ceiling, mid-window hydration-jump, and fail-closed Day-1/NULL-anchor parity across page SQL and window SQL', async () => {
    const pageSql = createMockSql(() => []);
    await pageSql`WITH ${buildCrossoverPin3dMetricsCteSql(pageSql)} SELECT * FROM pin_3d_metrics`;
    const p3Sql = pageSql.calls[0].sql;

    const directSql = createMockSql(() => []);
    await directSql`WITH ${buildWorkspacePin3dMetricsCteSql(directSql)} SELECT * FROM pin_3d_metrics`;
    assert.equal(p3Sql, directSql.calls[0].sql, 'buildCrossoverPin3dMetricsCteSql must delegate verbatim to L3 buildWorkspacePin3dMetricsCteSql');

    // Sort/Summary CTE enforces explicit save_span_days >= 3 & repin_span_days >= 3, mid-window ceiling + step hydration jump, Day-1 & NULL anchor block
    assert.match(p3Sql, /COALESCE\(MAX\(m\.recorded_date\)\s+FILTER\s*\(WHERE\s+m\.save_count\s+IS\s+NOT\s+NULL\)\s*-\s*MIN\(m\.recorded_date\)\s+FILTER\s*\(WHERE\s+m\.save_count\s+IS\s+NOT\s+NULL\),\s*0\)::int\s+AS\s+save_span_days/i);
    assert.match(p3Sql, /COALESCE\(MAX\(m\.recorded_date\)\s+FILTER\s*\(WHERE\s+m\.repin_count\s+IS\s+NOT\s+NULL\)\s*-\s*MIN\(m\.recorded_date\)\s+FILTER\s*\(WHERE\s+m\.repin_count\s+IS\s+NOT\s+NULL\),\s*0\)::int\s+AS\s+repin_span_days/i);
    assert.match(p3Sql, /COALESCE\(p3\.save_span_days,\s*0\)\s*<\s*3/i, 'Sort CTE must explicitly gate save_span_days >= 3');
    assert.match(p3Sql, /COALESCE\(p3\.repin_span_days,\s*0\)\s*<\s*3/i, 'Sort CTE must explicitly gate repin_span_days >= 3');
    assert.match(p3Sql, /COALESCE\(p3\.mid_save_hyd,\s*FALSE\)/i, 'Sort CTE must suppress mid-window save hydration jumps to 0');
    assert.match(p3Sql, /COALESCE\(p3\.mid_repin_hyd,\s*FALSE\)/i, 'Sort CTE must suppress mid-window repin hydration jumps to 0');
    assert.match(p3Sql, /p3\.ws_anchor_date\s+IS\s+NULL\s+OR\s+p3\.latest_saves_date\s*<=\s*p3\.ws_anchor_date/i);
    assert.match(p3Sql, /p3\.ws_anchor_date\s+IS\s+NULL\s+OR\s+p3\.latest_repins_date\s*<=\s*p3\.ws_anchor_date/i);
    assert.match(p3Sql, new RegExp(`>=\\s*${PINTEREST_METRIC_CEILING}`));

    // Display window SQL (both full membership-union and precomputedPins modes) delegates all 3 builders to L3 SSOT
    const winFullSql = createMockSql(() => []);
    await queryAnchoredPinWindowMetrics(winFullSql, 42, 7);
    const wFull = winFullSql.calls[0].sql;

    const winPreSql = createMockSql(() => []);
    await queryAnchoredPinWindowMetrics(winPreSql, 42, 7, {
      precomputedPins: [{
        pin_id: '230000000001',
        ws_anchor_date: '2026-12-01',
        created_at_pinterest: '2026-11-20T00:00:00Z',
        save_count: 500,
        repin_count: 80,
        is_deleted: false
      }]
    });
    const wPre = winPreSql.calls[0].sql;

    for (const [label, wSql] of [['full', wFull], ['precomputed', wPre]]) {
      assert.match(wSql, /FROM pins_daily_metrics m/i, `${label}: must preserve PDM alias m`);
      assert.match(wSql, /ORDER BY m\.recorded_date DESC OFFSET 0/i, `${label}: must preserve OFFSET 0 sort fence`);
      assert.match(wSql, /fp\.created_at_pinterest/i, `${label}: pin_agg must project created_at_pinterest for step hydration-jump newborn age parity`);
      assert.match(wSql, /MAX\(pdm\.recorded_date\)\s*-\s*MIN\(pdm\.recorded_date\)/i, `${label}: must emit post_anchor_span_days`);
      assert.match(wSql, /COALESCE\(pb\.save_span_days,\s*0\)\s*<\s*3/i, `${label}: display SQL must gate save_span_days >= 3`);
      assert.match(wSql, /COALESCE\(pb\.repin_span_days,\s*0\)\s*<\s*3/i, `${label}: display SQL must gate repin_span_days >= 3`);
      assert.match(wSql, /mid_save_ceiling_3d[\s\S]*mid_save_hyd_3d[\s\S]*mid_repin_ceiling_3d[\s\S]*mid_repin_hyd_3d/i, `${label}: display SQL must enforce mid-window ceiling & step hydration-jump rules`);
      assert.match(wSql, /\(afp\.ws_anchor_date IS NULL OR pb\.latest_saves_date <= afp\.ws_anchor_date\)/i, `${label}: display 3d saves must fail closed on NULL/Day-1 anchor`);
      assert.match(wSql, /\(afp\.ws_anchor_date IS NULL OR pb\.latest_repins_date <= afp\.ws_anchor_date\)/i, `${label}: display 3d repins must fail closed on NULL/Day-1 anchor`);
      assert.match(wSql, /\(afp\.ws_anchor_date IS NOT NULL AND pb\.latest_saves_date > afp\.ws_anchor_date\)/i, `${label}: display 24h saves must fail closed on NULL/Day-1 anchor`);
      assert.match(wSql, new RegExp(`LEAST\\(${DAILY_VELOCITY_CAP}::bigint`), `${label}: must use DAILY_VELOCITY_CAP`);
      assert.match(wSql, new RegExp(`::date\\s*-\\s*${MAX_24H_VELOCITY_STALENESS_DAYS}`), `${label}: must use MAX_24H_VELOCITY_STALENESS_DAYS`);
      assert.match(wSql, new RegExp(`>=\\s*${PINTEREST_METRIC_CEILING}`), `${label}: must use PINTEREST_METRIC_CEILING`);
      assert.match(wSql, /AS ws_gains_3d[\s\S]*AS repins_3d/i, `${label}: must project ws_gains_3d and repins_3d`);
    }

    // End-to-end queryAggregatedFolderPins(window='3d') wires the SSOT CTE cleanly
    const agg3dSql = createMockSql(() => []);
    await queryAggregatedFolderPins(agg3dSql, 42, 7, { queryOpts: parseCrossoverQueryOptions({ window: '3d', sort: 'velocity_desc' }) });
    const q3d = agg3dSql.calls[0].sql;
    assert.match(q3d, /COALESCE\(p3\.save_span_days,\s*0\)\s*<\s*3[\s\S]*COALESCE\(p3\.mid_save_hyd,\s*FALSE\)/i);
    assert.match(q3d, /COALESCE\(p3\.repin_span_days,\s*0\)\s*<\s*3[\s\S]*COALESCE\(p3\.mid_repin_hyd,\s*FALSE\)/i);
  });

  it('validates all 4 L3 builder options, clamping, and SQL identifier injection guards', () => {
    const aggClampedLow = buildVelocity3dPdmAggLateralSql({ lookbackDays: 1, minRows: 2, isDeletedExpr: 'fp.is_tombstoned' });
    assert.match(aggClampedLow, /::date\s*-\s*3\),/i, 'lookbackDays below 3 must clamp to 3');
    assert.match(aggClampedLow, /HAVING COUNT\(\*\)\s*>=\s*2/i);
    assert.match(aggClampedLow, /WHERE NOT fp\.is_tombstoned AND m\.pin_id = fp\.pin_id/i);

    const aggClampedHigh = buildVelocity3dPdmAggLateralSql({ lookbackDays: 999 });
    assert.match(aggClampedHigh, /::date\s*-\s*90\),/i, 'lookbackDays above 90 must clamp to 90');

    const { idxLateralSql, unpackColsSql } = buildVelocity3dBaselineUnpackSql({ useMakeInterval: false });
    assert.match(idxLateralSql, /pa\.s_dates\[1\]\s*-\s*3/i);
    assert.match(unpackColsSql, /mid_save_ceiling_3d[\s\S]*mid_save_hyd_3d/i);

    const no24hCols = buildWorkspace3dWindowSelectColsSql({ include24hCols: false, blockNullAnchor: true });
    assert.equal(no24hCols.includes('ws_daily_save_velocity'), false);
    assert.match(no24hCols, /AS ws_gains_3d[\s\S]*AS repins_3d/i);

    assert.throws(() => buildVelocity3dPdmAggLateralSql({ pinIdExpr: 'fp.pin_id; DROP TABLE x' }), /Invalid SQL/i);
    assert.throws(() => buildVelocity3dBaselineUnpackSql({ aggAlias: 'pa; --' }), /Invalid SQL/i);
    assert.throws(() => buildWorkspace3dWindowSelectColsSql({ pinAlias: 'afp; SELECT 1' }), /Invalid SQL/i);
  });
});

describe('230.2 Enrichment Creator Status Gate (L4 -> L3 entity-status-sql SSOT)', () => {
  it('excludes personal (incl. GL trends_cache) and removed_404 creators via entity-status-sql SSOT while preserving (0,0)/(1,1) guard and skipCreatorRollup', async () => {
    const sql = createMockSql(() => []);
    await fetchCreatorEnrichment(sql, {
      creatorHandles: ['active_creator', 'personal_creator'],
      effectiveFolderId: 42,
      effectiveWorkspaceId: 3,
      skipCreatorRollup: false
    });
    const cpCall = sql.calls.find((c) => /FROM competitor_profiles cp/i.test(c.sql));
    assert.ok(cpCall, 'Expected competitor_profiles rollup query');
    assert.match(cpCall.sql, /NOT COALESCE\(\(\(cp\.profile_status = 'personal'\) IS TRUE/i, 'Must apply symmetric creatorIsPersonalSql(sql, { cpAlias: cp })');
    assert.match(cpCall.sql, /trends_cache tc_np[\s\S]*cache_kind = 'creator_non_business'[\s\S]*country = 'GL'/i, 'Query 1 must enforce live GL trends_cache non-business gate symmetrically with Query 2');
    assert.match(cpCall.sql, /\(COALESCE\(cp\.profile_status,\s*'active'\)\s*<>\s*'removed_404'\s+AND\s+cp\.deleted_at\s+IS\s+NULL\)/i, 'Must apply creatorNotRemoved404StatusSql(sql, cp)');
    assert.match(
      cpCall.sql,
      /cp\.last_synced_at IS NULL OR \(\(COALESCE\(cp\.monthly_reach, 0\) > 0 OR COALESCE\(cp\.profile_views, 0\) > 0\) AND NOT \(COALESCE\(cp\.monthly_reach, 0\) = 1 AND COALESCE\(cp\.profile_views, 0\) = 1\)\)/i,
      'Must preserve existing (0,0)/(1,1) zero-reach guard alongside status gate'
    );
    assert.equal(/competitor_history_snapshots|LATERAL|domain_facts/i.test(cpCall.sql), false);

    // Warm summary skipCreatorRollup=true skips competitor_profiles rollup entirely
    const skipSql = createMockSql(() => []);
    await fetchCreatorEnrichment(skipSql, {
      creatorHandles: ['active_creator'],
      effectiveFolderId: 42,
      effectiveWorkspaceId: 3,
      skipCreatorRollup: true
    });
    assert.equal(skipSql.calls.some((c) => /FROM competitor_profiles cp/i.test(c.sql)), false);
  });
});

describe('230.3 Popular Pins Multi-WS Velocity Isolation & Real Behavioral Filtering', () => {
  const SIG = 'abcdef0123456789abcdef0123456789';
  const SIG2 = '0123456789abcdef0123456789abcdef';
  const IMG_236 = `https://i.pinimg.com/236x/ab/cd/ef/${SIG}.jpg`;
  const IMG_736 = `https://i.pinimg.com/736x/ab/cd/ef/${SIG}.jpg`;
  const IMG2_736 = `https://i.pinimg.com/736x/01/23/45/${SIG2}.jpg`;

  it('validates snowflake pin_ids, lowercases signatures, enforces ws_pin_anchors SQL isolation, and upgrades/sanitizes history rows', async () => {
    const resWsSql = createMockSql(() => [
      { image_signature: SIG.toUpperCase(), pin_id: '230100000001', title: 'WS2 Owned Pin', clean_domain: 'shop.example', save_count: 900, repin_count: 120, daily_save_velocity: 42.5, has_dossier: true },
      { image_signature: SIG2, pin_id: 'invalid-non-snowflake', title: 'Bad Pin', clean_domain: 'bad.example', save_count: 10, repin_count: 1, daily_save_velocity: 5, has_dossier: true }
    ]);
    const metaMap = await resolvePinIdsByImageSignatures(resWsSql, [SIG, SIG2], { workspaceId: 2 });
    assert.equal(metaMap.size, 1, 'Must reject non-snowflake pin_id rows');
    assert.equal(metaMap.has(SIG), true, 'Must normalize image_signature key to lowercase');
    assert.deepEqual([metaMap.get(SIG).pin_id, metaMap.get(SIG).has_dossier], ['230100000001', true]);
    const resQ = resWsSql.calls[0].sql;
    assert.match(resQ, /WITH matched_pins AS MATERIALIZED/i);
    assert.match(resQ, /ws_pin_anchors AS \(/i, 'Must build ws_pin_anchors CTE for workspace isolation');
    assert.match(resQ, /LEFT JOIN ws_pin_anchors pa ON pa\.pin_id = mp\.pin_id/i);
    assert.match(resQ, /ws_vel\.daily_save_velocity AS daily_save_velocity/i);
    assert.match(resQ, /\(pa\.anchor_date\)::date IS NULL/i, 'Must block unowned pins (NULL anchor_date) to NULL velocity');
    assert.match(resQ, /ws_save_lat\.cur_date <= ws_gate\.anchor_date/i, 'Must block Day-1 pins to NULL velocity');
    assert.equal(/ws_repin_lat/i.test(resQ), false, 'Should use saves_only mode (zero repin lateral scan)');
    assert.ok(resWsSql.calls[0].values.includes(2));

    // loadKeywordPopularPinsHistory real JS processing: drops non-pinimg URLs, upgrades /236x/ -> /736x/, decodes HTML entities, normalizes www. domain, routes dossier vs external link
    const histWsSql = createMockSql(() => [
      { country: 'US', slot_rank: 1, recorded_date: '2026-12-20', recorded_at: '2026-12-20T06:00:00Z', image_signature: SIG, image_url: IMG_236, times_seen: 3, resolved_pin_id: '230100000001', has_dossier: true, title: 'Warm &amp; Cozy', clean_domain: 'WWW.Shop.Example', save_count: 0, repin_count: 0, daily_save_velocity: 0 },
      { country: 'US', slot_rank: 2, recorded_date: '2026-12-20', recorded_at: '2026-12-20T06:00:00Z', image_signature: SIG2, image_url: IMG2_736, times_seen: 1, resolved_pin_id: '230100000002', has_dossier: false, title: 'External Pin', clean_domain: 'brand.io', save_count: null, repin_count: null, daily_save_velocity: null },
      { country: 'US', slot_rank: 3, recorded_date: '2026-12-20', recorded_at: '2026-12-20T06:00:00Z', image_signature: SIG2, image_url: 'https://evil.example/payload.jpg', times_seen: 1, resolved_pin_id: '230100000003', has_dossier: true, title: 'Blocked Host', clean_domain: 'evil.example', save_count: 50, repin_count: 5, daily_save_velocity: 10 }
    ]);
    const histRows = await loadKeywordPopularPinsHistory(histWsSql, { keywordId: 12, country: 'US', term: 'lamp', workspaceId: 2 });
    assert.equal(histRows.length, 2, 'Non-i.pinimg.com URL must be filtered out');
    assert.deepEqual(
      [histRows[0].image_url, histRows[0].title, histRows[0].clean_domain, histRows[0].link, histRows[0].save_count, histRows[0].daily_save_velocity],
      [IMG_736, 'Warm & Cozy', 'shop.example', '/pin/230100000001', 0, 0]
    );
    assert.deepEqual([histRows[1].link, histRows[1].save_count, histRows[1].daily_save_velocity], ['https://www.pinterest.com/pin/230100000002/', null, null]);
    const histQ = histWsSql.calls[0].sql;
    assert.match(histQ, /resolved_popular AS MATERIALIZED/i);
    assert.match(histQ, /ws_pin_anchors AS \(/i);
    assert.match(histQ, /CASE WHEN r\.pin_id IS NOT NULL THEN ws_vel\.daily_save_velocity ELSE NULL::double precision END AS daily_save_velocity/i);
    assert.equal(/ws_repin_lat/i.test(histQ), false);
    assert.ok(histWsSql.calls[0].values.includes(2));
  });

  it('fails closed on unscoped workspaceId (forces has_dossier:false even on dirty rows) and sanitizes syncPopularPinsHistory inputs', async () => {
    // Even if raw row claims has_dossier:true, workspaceId=null must force has_dossier=false in JS and emit NULL velocity in SQL
    const resNullSql = createMockSql(() => [{
      image_signature: SIG, pin_id: '230100000002', title: 'Global Pin',
      clean_domain: 'shop.example', save_count: 500, repin_count: 40,
      daily_save_velocity: null, has_dossier: true
    }]);
    const resMap = await resolvePinIdsByImageSignatures(resNullSql, [SIG], { workspaceId: null });
    assert.equal(resMap.get(SIG)?.has_dossier, false, 'Unscoped workspaceId=null must force has_dossier=false regardless of raw row');
    const resNullQ = resNullSql.calls[0].sql;
    assert.match(resNullQ, /NULL::double precision AS daily_save_velocity/i);
    assert.match(resNullQ, /FALSE AS has_dossier/i);
    assert.equal(/ump\.daily_save_velocity|ws_pin_anchors/i.test(resNullQ), false);

    const histNullSql = createMockSql(() => []);
    await queryKeywordPopularPinsHistoryRows(histNullSql, { keywordId: 12, country: 'US', workspaceId: null });
    const histNullQ = histNullSql.calls[0].sql;
    assert.match(histNullQ, /NULL::double precision AS daily_save_velocity/i);
    assert.match(histNullQ, /FALSE AS has_dossier/i);
    assert.equal(/ws_pin_anchors/i.test(histNullQ), false);

    // syncPopularPinsHistory strips non-pinimg URLs, upgrades /236x/ -> /736x/, deduplicates, and forwards workspaceId=2 to ws_pin_anchors SQL
    const syncSql = createMockSql((q) => {
      if (/WITH matched_pins AS MATERIALIZED/i.test(q)) {
        return [{ image_signature: SIG, pin_id: '230100000003', title: 'WS2 Day1 Pin', clean_domain: 'shop.example', save_count: 750, repin_count: 90, daily_save_velocity: null, has_dossier: true }];
      }
      return [];
    });
    const synced = await syncPopularPinsHistory(syncSql, {
      keywordId: 12, term: 'lamp', country: 'US',
      collageImages: ['https://evil.example/bad.jpg', IMG_236, IMG_736],
      workspaceId: 2
    });
    assert.equal(synced.size, 1, 'Must strip non-pinimg host and deduplicate upgraded /236x/ + /736x/ URLs');
    assert.equal(synced.has(IMG_736), true);
    assert.equal(synced.get(IMG_736).resolved_pin_id, '230100000003');
    assert.ok(syncSql.calls.some((c) => /ws_pin_anchors AS \(/i.test(c.sql) && /ws_vel\.daily_save_velocity/i.test(c.sql)));
    assert.ok(syncSql.calls.some((c) => /INSERT INTO keyword_popular_pins_history/i.test(c.sql)));
  });
});

describe('230.4 Campaign Tracking 7d SSOT SQL, Tombstone Nulling & Rolling Gains Parity', () => {
  it('nulls tombstoned live metrics, decodes entities, strips unsafe URLs, and wires ROLLING_GAINS_7D_MIN_SPAN_DAYS + mid_hyd_7d/staleness SQL', async () => {
    assert.equal(ROLLING_GAINS_7D_MIN_SPAN_DAYS, 7);

    const sql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 15, workspace_id: 2, name: 'WS2 Camp', serp_top_n: 25 }];
      if (/GROUP BY source_type/i.test(q)) return [{ source_type: 'newborn', cnt: 2 }];
      if (/WITH paged_ctp AS/i.test(q)) {
        return [
          {
            folder_id: 15, workspace_id: 2, pin_id: '230200000001', source_type: 'newborn', is_active: true,
            title: 'Cozy &amp; Warm', board_name: 'Fall &quot;26&quot;',
            image_url: 'https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg', destination_url: 'javascript:alert(1)',
            save_count: 700, repin_count: 90, is_deleted: false, pin_status: 'live',
            daily_save_velocity: 25, delta_saves_24h: 25, gains_7d: null
          },
          {
            folder_id: 15, workspace_id: 2, pin_id: '230200000002', source_type: 'newborn', is_active: true,
            title: 'Removed Pin', board_name: 'Old Board',
            image_url: 'https://i.pinimg.com/736x/dd/ee/ff/ddeeff.jpg', destination_url: 'https://shop.example/p',
            save_count: 900, repin_count: 110, is_deleted: false, pin_status: 'archived_404',
            daily_save_velocity: 99, daily_repin_velocity: 12, delta_saves_24h: 99, delta_repins_24h: 12, gains_7d: 500
          }
        ];
      }
      return [];
    });
    const res = await getCampaignTrackedPinsSummary(sql, { folderId: 15, workspaceId: 2 });
    assert.equal(res.items.length, 2);
    assert.deepEqual(
      [res.items[0].title, res.items[0].board_name, res.items[0].destination_url, res.items[0].daily_save_velocity, res.items[0].is_deleted],
      ['Cozy & Warm', 'Fall "26"', null, 25, false]
    );
    assert.deepEqual(
      [res.items[1].is_deleted, res.items[1].deleted_status, res.items[1].daily_save_velocity, res.items[1].daily_repin_velocity, res.items[1].delta_saves_24h, res.items[1].delta_repins_24h, res.items[1].gains_7d],
      [true, 'archived_404', null, null, null, null, null],
      'JS tombstone guard must force is_deleted=true and null all 5 live velocity/gain fields even if raw row returned numbers'
    );

    const listCall = sql.calls.find((c) => /WITH paged_ctp AS/i.test(c.sql));
    assert.ok(listCall, 'Expected listCampaignTrackedPins query');
    const q = listCall.sql;
    assert.match(q, new RegExp(`COALESCE\\(ws_span\\.elapsed_days,\\s*0\\)\\s*<\\s*${ROLLING_GAINS_7D_MIN_SPAN_DAYS}`));
    assert.match(q, new RegExp(`COALESCE\\(s\\.elapsed_days,\\s*0\\)\\s*<\\s*${ROLLING_GAINS_7D_MIN_SPAN_DAYS}`));
    assert.match(q, new RegExp(`\\(pdm_w\\.latest_date\\s*-\\s*${ROLLING_GAINS_7D_MIN_SPAN_DAYS}\\)\\s+AS\\s+cutoff_date`));
    assert.match(q, /is_stale_7d/i, 'Must wire staleness guard into 7d lateral SQL');
    assert.match(q, /has_gap_exceeded_7d/i, 'Must wire baseline gap guard into 7d lateral SQL');
    assert.match(q, /mid_hyd_7d/i, 'Must wire mid-window hydration jump guard into 7d lateral SQL');
    assert.match(q, /ws_pin_anchors/i);

    // Strict < 7d span (5d, 6d) -> null; >= 7d span -> exact integer (or 0 on 10M+ ceiling)
    const span5d = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-03-01', save_count: 500, repin_count: 20, is_hydrated: true },
      { recorded_date: '2026-03-06', save_count: 750, repin_count: 35, is_hydrated: true }
    ]);
    assert.equal(span5d.gains_7d, null, '5-day span must emit null gains_7d under strict >= 7d SSOT');

    const span6d = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-03-01', save_count: 500, repin_count: 20, is_hydrated: true },
      { recorded_date: '2026-03-07', save_count: 800, repin_count: 40, is_hydrated: true }
    ]);
    assert.equal(span6d.gains_7d, null, '6-day span must emit null gains_7d under strict >= 7d SSOT');

    const span7d = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-03-01', save_count: 500, repin_count: 20, is_hydrated: true },
      { recorded_date: '2026-03-08', save_count: 850, repin_count: 45, is_hydrated: true }
    ]);
    assert.equal(span7d.gains_7d, 350, '7-day span must compute exact integer gains_7d = 350');

    const span7dCeil = calculateRollingGainsFromSnapshots([
      { recorded_date: '2026-03-01', save_count: 500, repin_count: 20, is_hydrated: true },
      { recorded_date: '2026-03-08', save_count: PINTEREST_METRIC_CEILING, repin_count: PINTEREST_METRIC_CEILING, is_hydrated: true }
    ]);
    assert.equal(span7dCeil.gains_7d, 0, '7-day span hitting 10,000,001 ceiling must suppress gains_7d to 0');
  });
});
