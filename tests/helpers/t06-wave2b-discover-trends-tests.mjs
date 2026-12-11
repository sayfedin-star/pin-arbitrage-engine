/**
 * tests/helpers/t06-wave2b-discover-trends-tests.mjs
 *
 * Pure behavioral Wave 2 Track 2B tests for Discovery Studio (`/discover`):
 * 1. Uncapped Pinterest Trends growth (`+1,450%`, `+2,450%` never clamped at `+999%`; `+10,000%+` sentinel ONLY for `0 -> >0`)
 * 2. Deterministic live-over-cache merge & zero row `[0]` sparkline stealing
 * 3. Unified sticky top Basket bar above Cluster Builder table, retired bottom dock & `Modes` tab,
 *    retired `/api/newborn/snowball` + `/api/newborn/auto-run` (404) & fleet-dispatch rejected modes (400),
 *    500-keyword cap (`501+ -> 400`), canonical `/keywords/:slug` links, decoupled per-row `+ Campaign`.
 */

import assert from 'node:assert/strict';

import {
  ZERO_BASELINE_GROWTH_SENTINEL,
  parseTrendsGrowthPct,
  computeTrendsCurveChanges
} from '../../src/core/pinterest/trends-client.mjs';
import {
  mergeOverlappingTrendRows,
  resolveIdeaPageIntelligence
} from '../../src/modules/newborn/surface-trends.mjs';
import { getNewbornPageHtml } from '../../src/ui/newborn/index.mjs';
import { getNewbornClientStateJs } from '../../src/ui/newborn/newborn-client-state.mjs';
import { getNewbornClientBasketJs } from '../../src/ui/newborn/newborn-client-basket.mjs';
import { getNewbornClientTrendsJs } from '../../src/ui/newborn/newborn-client-trends.mjs';
import { getNewbornClientFormattersJs } from '../../src/ui/newborn/newborn-client-formatters.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './mock-harness.mjs';

export async function runWave2BDiscoverTrendsAndClusterTests() {
  // 1. Uncapped Pinterest Trends math: NEVER clamp positive breakouts at +999%; sentinel ONLY on zero baseline
  assert.equal(ZERO_BASELINE_GROWTH_SENTINEL, 10000);
  assert.equal(parseTrendsGrowthPct({ value: 24.5, type: 'INCREASE' }), 2450, 'must NOT clamp +2,450% to +999%');
  assert.equal(parseTrendsGrowthPct({ value: 14.5, type: 'INCREASE' }), 1450);
  assert.equal(parseTrendsGrowthPct({ value: 'Infinity', type: 'INCREASE' }), 10000);
  assert.equal(parseTrendsGrowthPct({ value: 0.4, type: 'DECREASE' }), -40);
  assert.equal(parseTrendsGrowthPct(null, null), null, 'missing growth must return null, never fabricate 0');

  const finiteJump = computeTrendsCurveChanges([2, 31]);
  assert.equal(finiteJump.weekly_change, 1450, 'finite 2 -> 31 jump must be +1,450%, not clamped at +999%');
  const zeroJump = computeTrendsCurveChanges([0, 12]);
  assert.equal(zeroJump.weekly_change, 10000, 'zero-baseline 0 -> 12 jump must emit 10000 sentinel');
  const flatZero = computeTrendsCurveChanges([0, 0]);
  assert.equal(flatZero.weekly_change, 0);

  // 2. Deterministic merge priority: live breakout NEVER overwritten by stale cached row in either input order
  const staleCached = {
    term: 'matcha tiramisu',
    trend_type: 'monthly',
    weekly_change: 110,
    monthly_change: 95,
    counts: [10, 12, 21],
    from_cache: true
  };
  const liveBreakout = {
    term: 'matcha tiramisu',
    trend_type: 'growing',
    weekly_change: 1850,
    monthly_change: 2400,
    counts: [1, 2, 3, 4, 25],
    from_cache: false
  };
  const mergedLiveFirst = mergeOverlappingTrendRows([liveBreakout, staleCached]);
  const mergedCacheFirst = mergeOverlappingTrendRows([staleCached, liveBreakout]);
  assert.equal(mergedLiveFirst.length, 1);
  assert.equal(mergedCacheFirst.length, 1);
  assert.equal(mergedLiveFirst[0].weekly_change, 1850);
  assert.equal(mergedCacheFirst[0].weekly_change, 1850);
  assert.equal(mergedCacheFirst[0].monthly_change, 2400);
  assert.equal(mergedCacheFirst[0].from_cache, false);
  assert.deepEqual(mergedCacheFirst[0].counts, [1, 2, 3, 4, 25]);

  // 3. Zero row-[0] sparkline stealing when prefix_match lacks exact term match
  const mockRouter = {
    async requestJson(url) {
      if (String(url).includes('InterestResource')) {
        return {
          ok: true,
          data: {
            resource_response: {
              data: { id: '912345678901', key: 'sheet pan chicken', name: 'Sheet Pan Chicken', internal_search_count: 85000 }
            }
          }
        };
      }
      if (String(url).includes('prefix_match')) {
        return {
          ok: true,
          data: [{ term: 'sheet pan chicken and potatoes', counts: [1, 50, 99] }]
        };
      }
      return { ok: false, data: null };
    }
  };
  const ideaRes = await resolveIdeaPageIntelligence('sheet pan chicken', { router: mockRouter, country: 'US' });
  assert.equal(ideaRes.found, true);
  assert.equal(ideaRes.weekly_change, null, 'must NOT steal row[0] curve for a non-exact prefix match');
  assert.equal(ideaRes.monthly_change, null);
  assert.equal(ideaRes.yearly_change, null);

  // 4. SSR Discovery Studio HTML + client bundle contract checks (unified top Basket bar above table, retired dock/Modes/Blueprint)
  const html = getNewbornPageHtml('', 'discover');
  const clientJs = `${getNewbornClientStateJs()}\n${getNewbornClientBasketJs()}\n${getNewbornClientTrendsJs()}\n${getNewbornClientFormattersJs()}`;
  const basketIdx = html.indexOf('id="discover-cluster-basket-bar"');
  const tableIdx = html.indexOf('getPaginatedClusterKeywords()');
  assert.ok(basketIdx > 0, 'unified top Basket bar #discover-cluster-basket-bar must render');
  assert.ok(tableIdx > basketIdx, 'top Basket bar must appear directly ABOVE the Cluster Builder table');
  assert.equal(html.includes('id="discover-floating-dock"'), false, 'duplicate bottom floating dock must be deleted');
  assert.equal(html.includes('Background Workflow Dispatch'), false, 'retired Modes tab workflow dispatch must be deleted');
  assert.equal(html.includes('Watchlist-Poll'), false, 'retired Watchlist-Poll mode must be deleted');
  assert.ok(clientJs.includes('+10,000%+'), 'client trends formatter must render zero-baseline sentinel as +10,000%+');
  assert.ok(clientJs.includes('extractNewbornPins: true'), 'Extract Newborn Pins must default ON');
  assert.ok(clientJs.includes('run_expansion: !alreadyExpandedInCluster'), 'already-expanded cluster keywords must skip redundant 4-source expansion');
  assert.ok(html.includes('openSingleKeywordCampaignModal') && clientJs.includes('campaignModalFromBasket'), 'per-row + Campaign quick-add must be decoupled from multi-select Basket');
  assert.ok(html.includes('buildKeywordHref(') && clientJs.includes('window.PAE.keywordHref'), 'keyword links must use canonical /keywords/:slug helper');
  assert.equal(html.includes('/keywords?q='), false, 'legacy /keywords?q= links must not remain');

  // 5. HTTP routes: retired /api/newborn/snowball & /api/newborn/auto-run -> 404; retired fleet modes -> 400; 501 keywords -> 400
  const sql = createMockSql(() => []);
  const app = makeTestApp({ sql, env: { GITHUB_PAT: 'ghp_test_token' } });
  try {
    const snowballRes = await app.inject({
      method: 'POST',
      url: '/api/newborn/snowball',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { seed_pin_ids: ['123456789012'] }
    });
    assert.equal(snowballRes.statusCode, 404, 'retired /api/newborn/snowball must return 404');

    const autoRunRes = await app.inject({
      method: 'POST',
      url: '/api/newborn/auto-run',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: {}
    });
    assert.equal(autoRunRes.statusCode, 404, 'retired /api/newborn/auto-run must return 404');

    for (const retiredMode of ['auto_cycle', 'snowball', 'watchlist_poll']) {
      const dispatchRes = await app.inject({
        method: 'POST',
        url: '/api/newborn/fleet-dispatch',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { mode: retiredMode }
      });
      assert.equal(dispatchRes.statusCode, 400, `retired fleet-dispatch mode "${retiredMode}" must return 400`);
    }

    const tooManyKeywords = Array.from({ length: 501 }, (_, i) => `dinner recipe ${i + 1}`);
    const overCapRes = await app.inject({
      method: 'POST',
      url: '/api/newborn/cluster/hunt',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { keywords: tooManyKeywords }
    });
    assert.equal(overCapRes.statusCode, 400, '501 keywords on /api/newborn/cluster/hunt must return HTTP 400');
    assert.match(overCapRes.json().message || '', /500/);
  } finally {
    await app.close();
  }
}
