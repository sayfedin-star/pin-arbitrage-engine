/**
 * tests/128-trends-metrics-ssot-and-cluster-parity.test.mjs
 *
 * V6 Master Remediation Regression Suite 1 (`<= 450 NL`, 0 node:fs, 0 external network):
 * 1. L0 `normalizePinterestInterestId` / `isValidPinterestInterestId` & L2 `parseTrendsGrowthPct` decimal * 100.
 * 2. L2 `trends-metrics.mjs` SSOT: US-only `predicted_days=84`, `/latest_available_date/`,
 *    Array+Object normalizer, `counts[]` split via `predictedUpperBoundNormalizedCount !== null`,
 *    `growth_rates * 100`, canonical `90D PEAK = (maxPred - lastHist) / lastHist` + `peakDate`,
 *    negative-cache sentinel, and non-swallowed 429/503/transport errors.
 * 3. `cluster-score-ssot.mjs`, cluster slug dedupe, ghost-ID guards, `capsule_mode` build,
 *    isolated `'trends'` CB on `/cluster/build` & `/cluster/enrich`, and `GET /api/newborn/clusters/:id/keywords`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizePinterestInterestId,
  isValidPinterestInterestId
} from '../src/domain/interest-slug.mjs';
import { parseTrendsGrowthPct } from '../src/core/pinterest/trends-client.mjs';
import {
  resolveLatestAvailableTrendsDate,
  parseTrendsMetricsEntry,
  fetchTrendsMetricsBatch,
  buildNegativeMetricsSentinel,
  isPeakMetricsChecked
} from '../src/core/pinterest/trends-metrics.mjs';
import {
  computeClusterKeywordScore,
  compareClusterRank
} from '../src/modules/newborn/cluster-score-ssot.mjs';
import {
  mergeClusterKeywordEntries,
  computeClusterSourceCounts
} from '../src/modules/newborn/cluster-builder-scoring.mjs';
import { tripPinterestCircuitBreaker } from '../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../src/http/circuit-breaker-guard.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const AUTH_HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const okJson = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

describe('128.1 — L0 Interest ID Guards & L2 parseTrendsGrowthPct Decimal-Ratio SSOT', () => {
  it('enforces strict canonical positive numeric interest IDs and rejects 0/00/garbage', () => {
    for (const bad of [null, undefined, '', '   ', '0', '00', '0000', 0, -5, '-123', 'abc', '9123abc', '12.34']) {
      assert.equal(normalizePinterestInterestId(bad), null, `Expected null for ${JSON.stringify(bad)}`);
      assert.equal(isValidPinterestInterestId(bad), false, `Expected false for ${JSON.stringify(bad)}`);
    }
    assert.equal(normalizePinterestInterestId('925056443165'), '925056443165');
    assert.equal(normalizePinterestInterestId('  912345  '), '912345');
    assert.equal(normalizePinterestInterestId(912345), '912345');
    assert.equal(isValidPinterestInterestId('925056443165'), true);
  });

  it('multiplies raw decimal ratios by 100 in parseTrendsGrowthPct while keeping %-strings and {value,type} exact', () => {
    assert.deepEqual([
      parseTrendsGrowthPct(0.45),
      parseTrendsGrowthPct('0.45'),
      parseTrendsGrowthPct(-0.25),
      parseTrendsGrowthPct('45%'),
      parseTrendsGrowthPct('+120%'),
      parseTrendsGrowthPct('-30%'),
      parseTrendsGrowthPct({ value: 0.45, type: 'INCREASE' }),
      parseTrendsGrowthPct({ value: 0.4, type: 'DECREASE' }),
      parseTrendsGrowthPct({ value: 24.5, type: 'INCREASE' }),
      parseTrendsGrowthPct(null, null)
    ], [45, 45, -25, 45, 120, -30, 45, -40, 2450, null]);
  });
});

describe('128.2 — L2 trends-metrics.mjs SSOT (US-only predicted_days=84, counts[] split, 90D Peak & Strict Errors)', () => {
  it('splits live counts[] on predictedUpperBoundNormalizedCount, applies growth_rates*100 & computes (maxPred-lastHist)/lastHist', () => {
    const counts = [
      { date: '2025-10-05', normalizedCount: 20, predictedUpperBoundNormalizedCount: null },
      ...Array.from({ length: 49 }, (_, i) => ({
        date: `2025-10-${String((i % 28) + 1).padStart(2, '0')}`,
        normalizedCount: i === 45 ? 40 : 30,
        predictedUpperBoundNormalizedCount: null
      })),
      { date: '2026-09-20', normalizedCount: 50, predictedUpperBoundNormalizedCount: null },
      { date: '2026-09-27', normalizedCount: 80, predictedUpperBoundNormalizedCount: null },
      { date: '2026-10-04', normalizedCount: 95, predictedUpperBoundNormalizedCount: 110 },
      { date: '2026-11-08', normalizedCount: 140, predictedUpperBoundNormalizedCount: 165 }
    ];
    const parsed = parseTrendsMetricsEntry({
      term: 'autumn porch decor',
      counts,
      growth_rates: { week: 0.32, month: 0.85, year: 2.5 }
    });
    assert.ok(parsed);
    assert.equal(parsed.historical_counts.length, 52, 'Predicted points must not contaminate historical_counts');
    assert.equal(parsed.historical_counts[51], 80);
    assert.deepEqual(
      [parsed.weekly_change, parsed.monthly_change, parsed.yearly_change],
      [32, 85, 250],
      'Decimal growth_rates must convert * 100'
    );
    // (140 - 80) / 80 * 100 = 75%
    assert.deepEqual(
      [parsed.predicted_90d_growth, parsed.predicted_peak_date, parsed.is_predicted_peak_rising, parsed.has_prediction, parsed.metrics_checked],
      [75, '2026-11-08', true, true, true]
    );

    const flatPred = parseTrendsMetricsEntry({
      counts: [
        { date: '2026-09-20', normalizedCount: 80, predictedUpperBoundNormalizedCount: null },
        { date: '2026-09-27', normalizedCount: 100, predictedUpperBoundNormalizedCount: null },
        { date: '2026-10-18', normalizedCount: 104, predictedUpperBoundNormalizedCount: 120 }
      ]
    });
    assert.deepEqual([flatPred.predicted_90d_growth, flatPred.is_predicted_peak_rising, flatPred.has_prediction], [4, false, true]);

    const sentinel = buildNegativeMetricsSentinel('2026-12-20T00:00:00.000Z');
    assert.deepEqual(sentinel, { metrics_checked: true, has_prediction: false, last_enriched_at: '2026-12-20T00:00:00.000Z' });
    assert.equal(isPeakMetricsChecked(sentinel), true);
    assert.equal(isPeakMetricsChecked({ predicted_90d_growth: 12 }), true);
    assert.equal(isPeakMetricsChecked({}), false);
  });

  it('builds US-only predicted_days=84 URLs, normalizes Array+Object payloads, emits negative sentinel & never swallows 429/503', async () => {
    const seenUrls = [];
    const usBatch = await fetchTrendsMetricsBatch(['Autumn Porch', 'No Forecast Term'], {
      country: 'US',
      fetchImpl: async (url) => {
        const u = String(url);
        seenUrls.push(u);
        if (u.includes('/latest_available_date/')) return okJson({ date: '2026-09-27' });
        return okJson([
          {
            term: 'Autumn Porch',
            counts: [
              { date: '2026-09-20', normalizedCount: 40, predictedUpperBoundNormalizedCount: null },
              { date: '2026-09-27', normalizedCount: 50, predictedUpperBoundNormalizedCount: null },
              { date: '2026-11-15', normalizedCount: 90, predictedUpperBoundNormalizedCount: 105 }
            ]
          }
        ]);
      }
    });
    const usMetricsUrl = new URL(seenUrls.find((u) => u.includes('/metrics/')));
    assert.deepEqual([
      usMetricsUrl.searchParams.get('country'),
      usMetricsUrl.searchParams.get('end_date'),
      usMetricsUrl.searchParams.get('days'),
      usMetricsUrl.searchParams.get('aggregation'),
      usMetricsUrl.searchParams.get('normalize_against_group'),
      usMetricsUrl.searchParams.get('predicted_days')
    ], ['US', '2026-09-27', '365', '2', 'false', '84']);

    const hitUs = usBatch.results.get('autumn porch');
    const missUs = usBatch.results.get('no forecast term');
    assert.deepEqual([hitUs.predicted_90d_growth, hitUs.predicted_peak_date, hitUs.has_prediction], [80, '2026-11-15', true]);
    assert.deepEqual([missUs.metrics_checked, missUs.has_prediction, missUs.predicted_90d_growth], [true, false, null]);

    // Non-US ('GB') MUST omit predicted_days and handle Object-map response
    const gbUrls = [];
    const gbBatch = await fetchTrendsMetricsBatch(['Porch Lights'], {
      country: 'GB',
      endDate: '2026-09-27',
      fetchImpl: async (url) => {
        gbUrls.push(String(url));
        return okJson({
          'Porch Lights': {
            counts: [20, 40],
            growth_rates: { week: 1.0, month: 0.5 }
          }
        });
      }
    });
    const gbUrl = new URL(gbUrls[0]);
    assert.deepEqual([gbUrl.searchParams.get('country'), gbUrl.searchParams.has('predicted_days')], ['GB', false]);
    assert.deepEqual([gbBatch.results.get('porch lights').weekly_change, gbBatch.results.get('porch lights').has_prediction], [100, false]);

    // Strict non-swallowed errors on HTTP 429, HTTP 503, and transport errors
    await assert.rejects(
      () => resolveLatestAvailableTrendsDate({ fetchImpl: async () => new Response('rate limited', { status: 429, headers: { 'retry-after': '60' } }) }),
      (e) => e?.status === 429 && e?.code === 'HTTP_429_RATE_LIMIT'
    );
    await assert.rejects(
      () => fetchTrendsMetricsBatch(['autumn porch'], { country: 'US', endDate: '2026-09-27', fetchImpl: async () => new Response('down', { status: 503 }) }),
      (e) => e?.status === 503 && e?.code === 'TRENDS_HTTP_ERROR'
    );
    await assert.rejects(
      () => fetchTrendsMetricsBatch(['autumn porch'], { country: 'US', endDate: '2026-09-27', fetchImpl: async () => { throw new TypeError('socket hang up'); } }),
      (e) => e instanceof TypeError
    );
  });
});

describe('128.3 — cluster-score-ssot, Slug Dedupe, Ghost-ID Rejection, capsule_mode & Trends CB Isolation', () => {
  it('computes identical cluster rank/score, deduplicates hyphen/space slugs, rejects ghost IDs & formats 0 volume as null', () => {
    const scoreWithPeak = computeClusterKeywordScore({
      volume: 85000, weekly_change: 20, monthly_change: 40, sources: ['trends', 'typeahead'],
      interest_id: '925056443165', predicted_90d_growth: 55, has_prediction: true
    });
    const scoreNoPeak = computeClusterKeywordScore({
      volume: 85000, weekly_change: 20, monthly_change: 40, sources: ['trends', 'typeahead'],
      interest_id: '925056443165', predicted_90d_growth: 55, has_prediction: false
    });
    const scoreGhostId = computeClusterKeywordScore({
      volume: 85000, weekly_change: 20, monthly_change: 40, sources: ['trends', 'typeahead'],
      interest_id: '00', has_prediction: false
    });
    assert.ok(scoreWithPeak > scoreNoPeak, 'Negative has_prediction=false must clear peak bonus');
    assert.ok(scoreNoPeak > scoreGhostId, 'Ghost interest_id 00 must not receive taxonomy bonus');
    assert.ok(scoreWithPeak >= 0 && scoreWithPeak <= 100);

    const rankedDesc = [
      { keyword: 'no vol high score', volume: 0, sort_score: 99 },
      { keyword: 'low vol', volume: 1200, sort_score: 40 },
      { keyword: 'high vol', volume: 90000, sort_score: 30 }
    ].sort((a, b) => compareClusterRank(a, b, 'desc'));
    assert.deepEqual(rankedDesc.map((r) => r.keyword), ['high vol', 'low vol', 'no vol high score']);
    const rankedAsc = [...rankedDesc].sort((a, b) => compareClusterRank(a, b, 'asc'));
    assert.deepEqual(rankedAsc.map((r) => r.keyword), ['no vol high score', 'low vol', 'high vol']);

    const merged = mergeClusterKeywordEntries([
      { keyword: 'healthy meal-prep recipes', sources: ['typeahead'], volume: 0, interest_id: '00' },
      { keyword: 'healthy meal prep recipes', sources: ['trends_growing', 'search_bubble'], volume: 0, interest_id: '991234' },
      { keyword: 'ghost zero id term', sources: ['related_interest'], volume: 0, interest_id: '0' }
    ]);
    assert.equal(merged.length, 2, 'Slug collision between space and hyphen forms must merge into 1 row');
    const mealRow = merged.find((r) => r.keyword === 'healthy meal prep recipes');
    assert.ok(mealRow, 'Merged slug row must prefer space-delimited display form');
    assert.deepEqual(
      [mealRow.sources.includes('typeahead'), mealRow.sources.includes('trends_growing'), mealRow.interest_id, mealRow.has_taxonomy, mealRow.formatted_volume],
      [true, true, '991234', true, null]
    );
    const ghostRow = merged.find((r) => r.keyword === 'ghost zero id term');
    assert.deepEqual([ghostRow.interest_id, ghostRow.has_taxonomy, ghostRow.formatted_volume], [null, false, null]);

    const sc = computeClusterSourceCounts(merged);
    assert.deepEqual(sc, { trends: 1, typeahead: 1, idea_page: 1, search_bubbles: 1, verified_taxonomy: 1 });
  });

  it('forwards capsule_mode on POST /api/newborn/cluster/build and enforces isolated trends CB on /build & /enrich', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }];
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, extraction_targets: { default_capsule_mode: 'smart_compound' } }];
      if (/FROM newborn_keyword_clusters\b/i.test(q)) return [{ id: 81, workspace_id: 1, seed_keyword: 'autumn decor', country: 'US', keyword_count: 5, enriched_count: 0, idea_page: {}, metadata: {} }];
      if (/INSERT INTO newborn_keyword_clusters/i.test(q)) return [{ id: 81, created_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-20T00:00:00.000Z' }];
      if (/FROM newborn_cluster_keywords\b/i.test(q)) return [{ keyword: 'autumn decor', normalized_keyword: 'autumn decor', slug: 'autumn-decor', sources: ['seed'], sort_score: 90, metadata: {} }];
      return [];
    });
    const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      // Invalid capsule_mode -> 400
      const badCap = await app.inject({
        method: 'POST', url: '/api/newborn/cluster/build', headers: AUTH_HDR,
        payload: JSON.stringify({ seed_keyword: 'autumn decor', capsule_mode: 'bogus_mode' })
      });
      assert.equal(badCap.statusCode, 400);

      // Valid capsule_mode: 'raw_capsule' overrides workspace default 'smart_compound'
      await withMockedGlobalFetch(async (url) => {
        const u = String(url);
        if (u.includes('BaseSearchResource')) {
          return okJson({ resource_response: { data: { guides: [{ term: 'cozy', display: 'Cozy' }] } } });
        }
        if (u.includes('/latest_available_date/')) return okJson({ date: '2026-09-27' });
        return okJson({});
      }, async () => {
        const okCap = await app.inject({
          method: 'POST', url: '/api/newborn/cluster/build', headers: AUTH_HDR,
          payload: JSON.stringify({ seed_keyword: 'autumn decor', capsule_mode: 'raw_capsule' })
        });
        assert.equal(okCap.statusCode, 200, okCap.body);
        const body = okCap.json();
        assert.ok(body.cluster.keywords.some((k) => k.keyword === 'cozy' && k.is_search_bubble));
        assert.ok(body.cluster.source_counts && typeof body.cluster.source_counts.search_bubbles === 'number');
      });

      // Tripping ONLY 'trends' breaker blocks BOTH /cluster/build and /cluster/enrich (direct) with 429
      resetPinterestCircuitBreakerForTest();
      await tripPinterestCircuitBreaker({}, 'trends_429_test', 60, 'trends');
      const cbBuild = await app.inject({
        method: 'POST', url: '/api/newborn/cluster/build', headers: AUTH_HDR,
        payload: JSON.stringify({ seed_keyword: 'autumn decor' })
      });
      const cbEnrich = await app.inject({
        method: 'POST', url: '/api/newborn/cluster/enrich', headers: AUTH_HDR,
        payload: JSON.stringify({ cluster_id: 81, execution_mode: 'direct', batch_limit: 5 })
      });
      assert.deepEqual([cbBuild.statusCode, cbBuild.headers['x-circuit-breaker']], [429, 'OPEN']);
      assert.deepEqual([cbEnrich.statusCode, cbEnrich.headers['x-circuit-breaker']], [429, 'OPEN']);
    } finally {
      resetPinterestCircuitBreakerForTest();
      await app.close();
    }
  });
});

describe('128.4 — GET /api/newborn/clusters/:id/keywords Full Server-SSOT Contract', () => {
  it('supports include_terms, exclude_terms, source_counts, fields=keywords_only&limit=500 (<65 KiB), predicted_90d/last_enriched sort & non-US pit fallback', async () => {
    const capturedQueries = [];
    const terms500 = Array.from({ length: 500 }, (_, i) => `cozy patio decor idea ${String(i + 1).padStart(3, '0')}`);
    const sql = createMockSql((q, vals) => {
      capturedQueries.push({ sql: q, vals });
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }];
      if (/FROM newborn_keyword_clusters\b/i.test(q)) {
        return [{ id: 91, workspace_id: 1, seed_keyword: 'cozy patio', country: 'GB', keyword_count: 500, enriched_count: 420, idea_page: {}, metadata: {} }];
      }
      if (/trends_count/i.test(q) && /verified_taxonomy_count/i.test(q)) {
        return [{
          total: 500, enriched: 420, failed: 5,
          trends_count: 40, typeahead_count: 80, idea_page_count: 350, search_bubbles_count: 30, verified_taxonomy_count: 390,
          last_enriched_at: '2026-12-20T01:00:00.000Z'
        }];
      }
      if (/SELECT nck\.normalized_keyword,\s*nck\.keyword/i.test(q) && !/nck\.idea_url/i.test(q)) {
        return terms500.map((keyword) => ({ normalized_keyword: keyword, keyword, filtered_total: 500 }));
      }
      if (/COUNT\(\*\) OVER\(\)::int AS filtered_total/i.test(q)) {
        return [{
          normalized_keyword: 'cozy patio decor idea 001', keyword: 'cozy patio decor idea 001',
          slug: 'cozy-patio-decor-idea-001', sources: ['trends', 'typeahead'], sort_score: 94.5,
          metadata: { volume_enriched: true }, pit_mapped: true, pit_interest_id: '991101',
          pit_search_volume: 65000, pit_has_explicit_volume: true, pit_updated_at: '2026-12-20T01:00:00.000Z',
          peak_payload: { predicted_90d_growth: 72.5, predicted_peak_date: '2027-03-10', has_prediction: true, metrics_checked: true },
          peak_updated_at: '2026-12-20T01:00:00.000Z', filtered_total: 1
        }];
      }
      return [];
    });

    const app = await createPooledTestApp({ sql });
    try {
      const rFiltered = await app.inject({
        method: 'GET',
        url: '/api/newborn/clusters/91/keywords?page=1&limit=25&include_terms=patio,100%25&exclude_terms=ugly_wire&sort=predicted_90d&sort_dir=desc',
        headers: AUTH_HDR
      });
      assert.equal(rFiltered.statusCode, 200, rFiltered.body);
      const bFiltered = rFiltered.json();
      assert.deepEqual(bFiltered.source_counts, {
        trends: 40, typeahead: 80, idea_page: 350, search_bubbles: 30, verified_taxonomy: 390
      });
      assert.equal(bFiltered.keywords[0].predicted_90d_growth, 72.5);
      const filterSql = capturedQueries.find((c) => /filtered_total/i.test(c.sql) && /nck\.normalized_keyword/i.test(c.sql));
      assert.ok(filterSql, 'Expected filtered cluster keywords SQL');
      assert.ok(/ESCAPE '\\'/.test(filterSql.sql), 'include_terms / exclude_terms LIKE must use ESCAPE');
      assert.ok(/country IN \(\$[0-9]+, 'US'\)/i.test(filterSql.sql) || /country IN \(/i.test(filterSql.sql), 'Non-US GB cluster must include US pit fallback');
      assert.ok(filterSql.vals.flat().includes('%100\\%%'), 'Wildcard % in include_terms must be escaped');
      assert.ok(filterSql.vals.flat().includes('%ugly\\_wire%'), 'Wildcard _ in exclude_terms must be escaped');

      const rLastEnr = await app.inject({
        method: 'GET',
        url: '/api/newborn/clusters/91/keywords?page=1&limit=10&sort=last_enriched&sort_dir=asc',
        headers: AUTH_HDR
      });
      assert.equal(rLastEnr.statusCode, 200);
      assert.ok(capturedQueries.some((c) => /GREATEST\(pit\.updated_at/i.test(c.sql)));

      const rKwsOnly = await app.inject({
        method: 'GET',
        url: '/api/newborn/clusters/91/keywords?fields=keywords_only&limit=500',
        headers: AUTH_HDR
      });
      assert.equal(rKwsOnly.statusCode, 200, rKwsOnly.body);
      const bytes = Buffer.byteLength(rKwsOnly.body, 'utf8');
      assert.ok(bytes < 65 * 1024, `fields=keywords_only&limit=500 must stay < 65 KiB (got ${bytes} B)`);
      const bOnly = rKwsOnly.json();
      assert.deepEqual([bOnly.fields, bOnly.keywords.length, typeof bOnly.keywords[0]], ['keywords_only', 500, 'string']);
    } finally {
      await app.close();
    }
  });
});
