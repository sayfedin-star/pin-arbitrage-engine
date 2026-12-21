/**
 * tests/keyword-crawl-lease-uuid.test.mjs
 *
 * Track W1 Regression Suite (`<= 490 NL`, 0 node:fs, 0 public IPs):
 *  1. Pure RFC-4122 UUID lease token SSOT in `runPhase1ASerpBatch` -> 15m fleet TTL & 900s heartbeat
 *  2. Zero redundant fallback `releaseKeywordCrawlLease` RTTs across normal commit, soft-block,
 *     `in_progress`, `skipped`, and multi-workspace runs, while preserving fallback release on throw
 *     or unconfirmed release + strict UUID `TypeError` guard + fatal PG rethrow in dual release
 *  3. Cross-track W1->W3 `masterCacheMap` forwarding into `persistSerpTransaction`
 *  4. Finding #8 High-Ad Page-1 fullness calibration in `computeDualSerpEvictionThresholds` & `crawlKeywordSERP`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { runPhase1ASerpBatch } from '../scripts/lib/keyword-velocity-pools.mjs';
import { releaseKeywordCrawlLease as releaseFleetCrawlLease } from '../scripts/lib/keyword-velocity-db.mjs';
import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import {
  acquireKeywordCrawlLease,
  renewKeywordCrawlLease,
  releaseKeywordCrawlLease as releaseDualCrawlLease,
  computeDualSerpEvictionThresholds
} from '../src/modules/keywords/serp-crawler-dual.mjs';
import { createMockSql, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const RFC4122_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeOrganicPin(i, base = 970000000001) {
  const sig = String(i + 1).padStart(32, 'a');
  return {
    type: 'pin',
    id: String(base + i),
    title: `Organic Pin ${i + 1}`,
    domain: 'decor.example.com',
    link: `https://decor.example.com/p/${i + 1}`,
    aggregated_pin_data: { aggregated_stats: { saves: 250 + i } },
    images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/cc/${sig}.jpg` } },
    pinner: { username: `creator_${i + 1}` }
  };
}

function makePromotedPin(i, base = 980000000001) {
  const sig = String(i + 1).padStart(32, 'b');
  return {
    type: 'pin',
    id: String(base + i),
    is_promoted: true,
    promoted_is_removable: true,
    title: `Sponsored Ad ${i + 1}`,
    domain: 'shop.example.com',
    link: `https://shop.example.com/ad/${i + 1}`,
    images: { orig: { url: `https://i.pinimg.com/originals/dd/ee/ff/${sig}.jpg` } },
    pinner: { username: `advertiser_${i + 1}` }
  };
}

function makePgFatalErr(code, msg = 'simulated fatal pg error') {
  return Object.assign(new Error(msg), { code, sqlState: code });
}

function isStandaloneLeaseReleaseSql(q) {
  return /UPDATE workspace_keywords\s+SET crawl_lease_token = NULL,\s+crawl_lease_until = NULL/i.test(q);
}

function makeSerpBatchMockSql({
  ownerWorkspaces = [1],
  acquireReturns = true,
  priorActiveSnapshots = [],
  failOnKeywordId = null
} = {}) {
  return createMockSql((q, vals) => {
    if (/FROM keyword_folder_items kfi[\s\S]*UNION[\s\S]*FROM workspace_keywords wk/i.test(q)) {
      return ownerWorkspaces.map((workspace_id) => ({ workspace_id }));
    }
    if (/SELECT MAX\(top_n\)::int AS max_top_n/i.test(q)) return [{ max_top_n: 25 }];
    if (/FROM tracked_keywords tk/i.test(q)) {
      const kid = Number(vals[vals.length - 1] || 55);
      if (failOnKeywordId !== null && kid === failOnKeywordId) {
        throw new Error('transient_load_context_boom');
      }
      return [{ id: kid, keyword: `kw_${kid}`, target_pin_count: 25, has_any_campaign_folder: false, metadata: {} }];
    }
    if (/INSERT INTO workspace_keywords[\s\S]*crawl_lease_token/i.test(q)) {
      if (typeof acquireReturns === 'function') return acquireReturns(q, vals);
      return acquireReturns ? [{ id: Number(vals[1] || 55) }] : [];
    }
    if (/FROM workspace_settings/i.test(q)) {
      return [{ workspace_id: Number(vals[0] || 1), default_serp_top_n: 25 }];
    }
    if (/FROM keyword_serp_positions ksp[\s\S]*JOIN universal_master_pins ump/i.test(q)) {
      return priorActiveSnapshots;
    }
    return [];
  });
}

describe('W1.1 Pure UUID Lease Token SSOT & 15m Fleet TTL / 900s Heartbeat', () => {
  it('emits distinct RFC-4122 UUID tokens per keyword in runPhase1ASerpBatch and activates 15m fleet lease + 900s heartbeat', async () => {
    const sql = makeSerpBatchMockSql({ ownerWorkspaces: [1] });
    const pins = Array.from({ length: 6 }, (_, i) => makeOrganicPin(i));

    const batchRes = await withMockedGlobalFetch(
      async () => okJson({ resource_response: { bookmark: '-end-', data: { results: pins, guides: [] } } }),
      () => runPhase1ASerpBatch(sql, [101, 102], {
        concurrency: 2, explicitWorkspaceId: 1, explicitMaxSerpPins: 25, cookie: ''
      })
    );
    assert.deepEqual(batchRes, { serpSuccessCount: 2, serpErrorCount: 0, allFailed: false });

    const acquireCalls = sql.calls.filter((c) => /INSERT INTO workspace_keywords[\s\S]*crawl_lease_token/i.test(c.sql));
    assert.equal(acquireCalls.length, 2, 'Each keyword must acquire its own workspace_keywords lease');

    const tokens = [];
    for (const c of acquireCalls) {
      assert.match(c.sql, /INTERVAL '15 minutes'/i, 'Pure UUID callerLeaseToken must engage 15-minute fleet lease TTL');
      assert.equal(/INTERVAL '90 seconds'/i.test(c.sql), false, 'Fleet UUID must never degrade to 90-second fallback TTL');
      const tok = String(c.values[2]);
      assert.match(tok, RFC4122_UUID_RE, `Expected pure RFC-4122 UUID token, got "${tok}"`);
      assert.equal(tok.includes(':'), false, 'Lease token must never be prefixed with resolveFleetRunToken():');
      tokens.push(tok);
    }
    assert.notEqual(tokens[0], tokens[1], 'Each keyword crawl must receive a distinct UUID lease token');

    // Direct unit check on acquireKeywordCrawlLease & renewKeywordCrawlLease (callerLeaseToken vs fallback)
    const unitSql = createMockSql(() => [{ id: 101 }]);
    const fleetUuid = crypto.randomUUID();
    assert.equal(await acquireKeywordCrawlLease(unitSql, { workspaceId: 1, keywordId: 101, callerLeaseToken: fleetUuid, effectiveToken: fleetUuid }), true);
    await renewKeywordCrawlLease(unitSql, { workspaceId: 1, keywordId: 101, callerLeaseToken: fleetUuid, effectiveToken: fleetUuid });
    assert.match(unitSql.calls[0].sql, /INTERVAL '15 minutes'/i);
    assert.equal(unitSql.calls[1].values[0], 900, 'Fleet callerLeaseToken heartbeat must extend by 900s');

    await renewKeywordCrawlLease(unitSql, { workspaceId: 1, keywordId: 101, callerLeaseToken: null, effectiveToken: fleetUuid });
    assert.equal(unitSql.calls[2].values[0], 90, 'Interactive fallback heartbeat without callerLeaseToken remains 90s');
  });
});

describe('W1.2 Redundant Release RTT Elimination, Strict UUID Validation & Fatal PG Rethrow', () => {
  it('fires ZERO redundant fallback lease releases on happy commit, soft-block, in_progress, and multi-workspace clean crawls', async () => {
    const pins = Array.from({ length: 6 }, (_, i) => makeOrganicPin(i));

    // A. Happy path single workspace (persistSerpTransaction clears lease atomically)
    const happySql = makeSerpBatchMockSql({ ownerWorkspaces: [1] });
    await withMockedGlobalFetch(
      async () => okJson({ resource_response: { bookmark: '-end-', data: { results: pins, guides: [] } } }),
      () => runPhase1ASerpBatch(happySql, [201], { explicitWorkspaceId: 1, explicitMaxSerpPins: 25, cookie: '' })
    );
    assert.equal(happySql.calls.filter((c) => isStandaloneLeaseReleaseSql(c.sql)).length, 0, 'Happy commit must emit 0 standalone fallback release RTTs');
    assert.equal(happySql.calls.filter((c) => /UPDATE workspace_keywords SET[\s\S]*crawl_lease_token = CASE/i.test(c.sql)).length, 1, 'Lease must be cleared inside persistSerpTransaction');

    // B. Soft-block path (0 organic pins -> soft-block UPDATE clears lease atomically)
    const softBlockSql = makeSerpBatchMockSql({ ownerWorkspaces: [1] });
    const sbOut = await withMockedGlobalFetch(
      async () => okJson({ resource_response: { bookmark: '-end-', data: { results: [], guides: [] } } }),
      () => runPhase1ASerpBatch(softBlockSql, [202], { explicitWorkspaceId: 1, explicitMaxSerpPins: 25, cookie: '' })
    );
    assert.deepEqual([sbOut.serpSuccessCount, sbOut.serpErrorCount], [0, 1]);
    assert.equal(softBlockSql.calls.filter((c) => isStandaloneLeaseReleaseSql(c.sql)).length, 0, 'Soft-block cleared in UPDATE must emit 0 standalone fallback release RTTs');
    assert.equal(softBlockSql.calls.filter((c) => /SET last_crawl_status = 'soft_blocked'/i.test(c.sql)).length, 1);

    // C. in_progress path (another node holds lease -> never acquired -> 0 fallback release RTTs)
    const lockedSql = makeSerpBatchMockSql({ ownerWorkspaces: [1], acquireReturns: false });
    await withMockedGlobalFetch(
      async () => okJson({ resource_response: { bookmark: '-end-', data: { results: pins, guides: [] } } }),
      () => runPhase1ASerpBatch(lockedSql, [203], { explicitWorkspaceId: 1, explicitMaxSerpPins: 25, cookie: '' })
    );
    assert.equal(lockedSql.calls.filter((c) => isStandaloneLeaseReleaseSql(c.sql)).length, 0, 'in_progress crawl never acquired lease and must emit 0 release RTTs');

    // D. Multi-workspace keyword: WS1 commits (lease_released=true) & WS2 in_progress -> 0 fallback release RTTs
    const multiWsSql = makeSerpBatchMockSql({
      ownerWorkspaces: [1, 2],
      acquireReturns: (_q, vals) => (Number(vals[0]) === 1 ? [{ id: 204 }] : [])
    });
    await withMockedGlobalFetch(
      async () => okJson({ resource_response: { bookmark: '-end-', data: { results: pins, guides: [] } } }),
      () => runPhase1ASerpBatch(multiWsSql, [204], { explicitMaxSerpPins: 25, cookie: '' })
    );
    assert.equal(multiWsSql.calls.filter((c) => isStandaloneLeaseReleaseSql(c.sql)).length, 0, 'Multi-workspace with released + in_progress must emit 0 fallback release RTTs');
  });

  it('reports exact lease_released flags across skipped, skip_lease_release, in_progress, soft_blocked & fires fallback on throw', async () => {
    const pins = Array.from({ length: 6 }, (_, i) => makeOrganicPin(i));
    const tok = crypto.randomUUID();

    // 1. in_progress DB lock => lease_released: false
    const lockedSql = makeSerpBatchMockSql({ acquireReturns: false });
    const lockedRes = await crawlKeywordSERP(lockedSql, 301, { workspaceId: 1, force: true, cookie: '', lease_token: tok });
    assert.deepEqual([lockedRes.in_progress, lockedRes.lease_released], [true, false]);

    // 2. skipped (SERP_HARVEST_DISABLED) with successful finally release => lease_released: true
    const skippedOkSql = makeSerpBatchMockSql();
    const skippedOkRes = await crawlKeywordSERP(skippedOkSql, 302, {
      workspaceId: 1, force: false, enable_serp_harvest: false, cookie: '', lease_token: tok
    });
    assert.deepEqual([skippedOkRes.skipped, skippedOkRes.lease_released], [true, true]);

    // 3. skipped with transient finally release failure => lease_released: false (signals caller to retry)
    const skippedFailSql = createMockSql((q) => {
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 303, keyword: 'skip fail', target_pin_count: 25, metadata: {} }];
      if (/INSERT INTO workspace_keywords[\s\S]*crawl_lease_token/i.test(q)) return [{ id: 303 }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25 }];
      if (isStandaloneLeaseReleaseSql(q)) throw new Error('ECONNRESET_transient');
      return [];
    });
    const skippedFailRes = await crawlKeywordSERP(skippedFailSql, 303, {
      workspaceId: 1, force: false, enable_serp_harvest: false, cookie: '', lease_token: tok
    });
    assert.deepEqual([skippedFailRes.skipped, skippedFailRes.lease_released], [true, false]);

    // 4. skip_lease_release: true => lease_released: false on both normal commit and soft-block
    const keepSql = makeSerpBatchMockSql();
    await withMockedGlobalFetch(
      async () => okJson({ resource_response: { bookmark: '-end-', data: { results: pins, guides: [] } } }),
      async () => {
        const res = await crawlKeywordSERP(keepSql, 304, { workspaceId: 1, force: true, cookie: '', skip_lease_release: true, lease_token: tok });
        assert.deepEqual([res.success, res.lease_released], [true, false]);
      }
    );
    await withMockedGlobalFetch(
      async () => okJson({ resource_response: { bookmark: '-end-', data: { results: [], guides: [] } } }),
      async () => {
        const res = await crawlKeywordSERP(keepSql, 305, { workspaceId: 1, force: true, cookie: '', skip_lease_release: true, lease_token: tok });
        assert.deepEqual([res.soft_blocked, res.lease_released], [true, false]);
      }
    );

    // 5. Throw inside runPhase1ASerpBatch => fallback releaseKeywordCrawlLease DOES execute with valid UUID
    const throwSql = makeSerpBatchMockSql({ ownerWorkspaces: [1], failOnKeywordId: 306 });
    const throwOut = await runPhase1ASerpBatch(throwSql, [306], { explicitWorkspaceId: 1, explicitMaxSerpPins: 25, cookie: '' });
    assert.deepEqual([throwOut.serpSuccessCount, throwOut.serpErrorCount, throwOut.allFailed], [0, 1, true]);
    const fallbackCalls = throwSql.calls.filter((c) => isStandaloneLeaseReleaseSql(c.sql));
    assert.equal(fallbackCalls.length, 1, 'Thrown keyword crawl must execute fallback releaseKeywordCrawlLease');
    assert.match(String(fallbackCalls[0].values[1]), RFC4122_UUID_RE, 'Fallback release must pass valid RFC-4122 UUID');
  });

  it('rejects non-UUID tokens with TypeError (0 SQL calls) in keyword-velocity-db & rethrows fatal PG errors in serp-crawler-dual', async () => {
    const dbSql = createMockSql(() => []);
    for (const badTok of [
      `bucket_999:${crypto.randomUUID()}`,
      '123456_1:not-a-uuid',
      'tok-1234',
      '',
      '00000000-0000-0000-0000-000000000000',
      12345
    ]) {
      await assert.rejects(
        () => releaseFleetCrawlLease(dbSql, 55, badTok, 1),
        (err) => err instanceof TypeError,
        `Non-UUID token "${String(badTok)}" must throw TypeError`
      );
    }
    assert.equal(dbSql.calls.length, 0, 'Invalid tokens must throw TypeError before issuing any SQL');

    // null / undefined safely no-op with 0 SQL calls
    await releaseFleetCrawlLease(dbSql, 55, null, 1);
    await releaseFleetCrawlLease(dbSql, 55, undefined, 1);
    assert.equal(dbSql.calls.length, 0);

    // Valid RFC-4122 UUID executes cleanly
    const goodUuid = crypto.randomUUID();
    await releaseFleetCrawlLease(dbSql, 55, goodUuid, 1);
    assert.equal(dbSql.calls.length, 1);
    assert.equal(dbSql.calls[0].values[1], goodUuid);

    // serp-crawler-dual releaseKeywordCrawlLease rethrows fatal PG SQLSTATEs (22P02 / 42703) & returns boolean otherwise
    const fatalSql = createMockSql(() => { throw makePgFatalErr('22P02', 'invalid input syntax for type uuid'); });
    await assert.rejects(
      () => releaseDualCrawlLease(fatalSql, { workspaceId: 1, keywordId: 55, effectiveToken: goodUuid }),
      (err) => err?.code === '22P02'
    );
    const syntaxSql = createMockSql(() => { throw makePgFatalErr('42703', 'column does not exist'); });
    await assert.rejects(
      () => releaseDualCrawlLease(syntaxSql, { workspaceId: 1, keywordId: 55, effectiveToken: goodUuid }),
      (err) => err?.code === '42703'
    );
    const transientSql = createMockSql(() => { throw new Error('socket hang up'); });
    assert.equal(await releaseDualCrawlLease(transientSql, { workspaceId: 1, keywordId: 55, effectiveToken: goodUuid }), false);
    const okSql = createMockSql(() => []);
    assert.equal(await releaseDualCrawlLease(okSql, { workspaceId: 1, keywordId: 55, effectiveToken: goodUuid }), true);
  });
});

describe('W1.3 Cross-Track W1->W3 Contract (masterCacheMap forwarding)', () => {
  it('forwards masterCacheMap from loadSerpBaselines into persistSerpTransaction cleanly', async () => {
    assert.match(
      crawlKeywordSERP.toString(),
      /persistSerpTransaction\s*\(\s*sql\s*,\s*\{[\s\S]*\bmasterCacheMap\b[\s\S]*\}\s*\)/,
      'crawlKeywordSERP must pass masterCacheMap into persistSerpTransaction for Track W3'
    );

    const pins = Array.from({ length: 6 }, (_, i) => makeOrganicPin(i));
    const sql = createMockSql((q) => {
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 401, keyword: 'linen drapes', target_pin_count: 25, metadata: {} }];
      if (/INSERT INTO workspace_keywords[\s\S]*crawl_lease_token/i.test(q)) return [{ id: 401 }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25 }];
      if (/FROM universal_master_pins[\s\S]*WHERE pin_id = ANY/i.test(q)) {
        return [{ pin_id: pins[0].id, save_count: 200, repin_count: 10, is_hydrated: true, visual_annotations: ['Linen'], metadata: {} }];
      }
      return [];
    });
    await withMockedGlobalFetch(
      async () => okJson({ resource_response: { bookmark: '-end-', data: { results: pins, guides: [] } } }),
      async () => {
        const res = await crawlKeywordSERP(sql, 401, {
          workspaceId: 1, force: true, cookie: '', skip_top_enrich: true, enable_newborn_capture: false
        });
        assert.deepEqual([res.success, res.lease_released], [true, true]);
      }
    );
  });
});

describe('W1.4 Finding #8 High-Ad Page-1 Fullness Calibration in [SERP Guard]', () => {
  it('calibrates Auth & Guest eviction floors on legitimate ad-dense Page-1 SERPs while keeping strict guard on soft-blocks', () => {
    // 1. Backwards-compatible defaults (omitted optional args)
    assert.deepEqual(
      computeDualSerpEvictionThresholds({ effectiveTarget: 25, priorActiveCount: 25, priorGuestCount: 20 }),
      { expectedCount: 25, minRequiredForEviction: 17, expectedGuestCount: 20, guestMinRequiredForEviction: 14 }
    );
    assert.deepEqual(
      computeDualSerpEvictionThresholds({ effectiveTarget: 25, priorActiveCount: 0, priorGuestCount: 0 }),
      { expectedCount: 25, minRequiredForEviction: 5, expectedGuestCount: 25, guestMinRequiredForEviction: 5 }
    );

    // 2. High-Ad Auth + Guest Page-1 (7 organic + 16 promoted = 23 >= 15, available=9 -> warm floor=floor(9*0.70)=6; 4 org + 19 ads -> avail=6 -> floor=4)
    assert.deepEqual(
      computeDualSerpEvictionThresholds({
        effectiveTarget: 25, priorActiveCount: 20, priorGuestCount: 20,
        authOrganicCount: 7, authPromotedCount: 16, authPaginationAborted: false,
        guestOrganicCount: 4, guestPromotedCount: 19, guestPaginationAborted: false
      }),
      { expectedCount: 20, minRequiredForEviction: 6, expectedGuestCount: 20, guestMinRequiredForEviction: 4 }
    );
    // Cold-start High-Ad (prior=0, baseMin=5, 4 org + 16 ads -> avail=9 -> floor(9*0.50)=4)
    assert.equal(
      computeDualSerpEvictionThresholds({
        effectiveTarget: 25, priorActiveCount: 0, authOrganicCount: 4, authPromotedCount: 16
      }).minRequiredForEviction,
      4
    );

    // 2b. P1-1 Non-tautological guard: degraded 50%-loss (org=10, promo=5, target=25/50) MUST NOT collapse floor to org!
    assert.equal(
      computeDualSerpEvictionThresholds({
        effectiveTarget: 25, priorActiveCount: 25, authOrganicCount: 10, authPromotedCount: 5
      }).minRequiredForEviction,
      14,
      'org=10 + promo=5 (avail=20, prior=25) must compute floor=14 (> 10) and block false eviction'
    );
    assert.equal(
      computeDualSerpEvictionThresholds({
        effectiveTarget: 50, priorActiveCount: 45, authOrganicCount: 10, authPromotedCount: 5
      }).minRequiredForEviction,
      31,
      'Multi-page target=50 with org=10 + promo=5 (15 < fullnessMin=30) must keep strict baseMin=31'
    );
    assert.equal(
      computeDualSerpEvictionThresholds({
        effectiveTarget: 50, priorActiveCount: 45, authOrganicCount: 20, authPromotedCount: 10
      }).minRequiredForEviction,
      28,
      'Multi-page target=50 with org=20 + promo=10 (avail=40) must compute floor=28 (> 20) and block false eviction'
    );

    // 3. Extreme-Ad edge case (25 ads + 2 organic -> safeTarget - promo = 0 -> floor clamps cleanly to 1 so org=2 passes)
    assert.deepEqual(
      computeDualSerpEvictionThresholds({
        effectiveTarget: 25, priorActiveCount: 25, priorGuestCount: 25,
        authOrganicCount: 2, authPromotedCount: 25, authPaginationAborted: false,
        guestOrganicCount: 1, guestPromotedCount: 26, guestPaginationAborted: false
      }),
      { expectedCount: 25, minRequiredForEviction: 1, expectedGuestCount: 25, guestMinRequiredForEviction: 1 }
    );

    // 4. True soft-block / low-ad truncation MUST stay strictly at baseMin (14 warm / 5 cold)
    assert.equal(
      computeDualSerpEvictionThresholds({
        effectiveTarget: 25, priorActiveCount: 20, authOrganicCount: 3, authPromotedCount: 0
      }).minRequiredForEviction,
      14,
      '3 organic + 0 promoted must keep strict baseMinAuth=14'
    );
    assert.equal(
      computeDualSerpEvictionThresholds({
        effectiveTarget: 25, priorActiveCount: 0, authOrganicCount: 3, authPromotedCount: 4
      }).minRequiredForEviction,
      5,
      'authPromotedCount < 5 must keep strict baseMinAuth=5'
    );
    assert.equal(
      computeDualSerpEvictionThresholds({
        effectiveTarget: 25, priorActiveCount: 20, authOrganicCount: 3, authPromotedCount: 10
      }).minRequiredForEviction,
      14,
      'organic + promoted = 13 < 15 must keep strict baseMinAuth=14'
    );
    assert.equal(
      computeDualSerpEvictionThresholds({
        effectiveTarget: 25, priorActiveCount: 20, authOrganicCount: 4, authPromotedCount: 16, authPaginationAborted: true
      }).minRequiredForEviction,
      14,
      'authPaginationAborted=true must keep strict baseMinAuth=14'
    );
    assert.equal(
      computeDualSerpEvictionThresholds({
        effectiveTarget: 25, priorActiveCount: 20, authOrganicCount: 0, authPromotedCount: 20
      }).minRequiredForEviction,
      14,
      'authOrganicCount=0 must never pass ad-dense calibration'
    );
  });

  it('commits ad-dense Page-1 Auth+Guest SERPs in crawlKeywordSERP while still blocking soft-block truncations', async () => {
    const priorSnapshots = Array.from({ length: 20 }, (_, i) => ({
      pin_id: String(960000000001 + i),
      rank_position: i + 1,
      guest_rank_position: i + 1,
      save_count: 100,
      repin_count: 10
    }));
    const adDenseResults = [
      ...Array.from({ length: 7 }, (_, i) => makeOrganicPin(i, 971000000001)),
      ...Array.from({ length: 16 }, (_, i) => makePromotedPin(i, 981000000001))
    ];

    // A. Ad-dense Page 1 (7 organic + 16 promoted = 23) against 20 prior active -> commits Auth & Guest SERP cleanly!
    const adDenseSql = makeSerpBatchMockSql({ priorActiveSnapshots: priorSnapshots });
    await withMockedGlobalFetch(
      async () => okJson({ resource_response: { bookmark: '-end-', data: { results: adDenseResults, guides: [] } } }),
      async () => {
        const res = await crawlKeywordSERP(adDenseSql, 501, {
          workspaceId: 1, force: true, cookie: '_pinterest_sess=valid_ad_dense_test; _auth=1',
          skip_top_enrich: true, enable_newborn_capture: false
        });
        assert.equal(res.success, true);
        assert.notEqual(res.incomplete, true, 'Ad-dense Page 1 (7 organic + 16 ads) must not be marked incomplete');
        assert.equal(res.crawled_pins, 7);
        assert.equal(res.guest_pins_count, 7);
      }
    );
    assert.ok(
      adDenseSql.calls.some((c) => /INSERT INTO keyword_serp_positions[\s\S]*best_auth_rank/i.test(c.sql) && !/WITH locked_unresolved AS/i.test(c.sql)),
      'Ad-dense Auth SERP must commit to keyword_serp_positions'
    );
    assert.ok(
      adDenseSql.calls.some((c) => /INSERT INTO keyword_serp_positions[\s\S]*guest_rank_position/i.test(c.sql) && !/WITH locked_unresolved AS/i.test(c.sql)),
      'Ad-dense Guest SERP must commit to keyword_serp_positions'
    );

    // B. Soft-block truncation (3 organic + 0 promoted) against 20 prior active -> blocked by [SERP Guard]!
    const truncatedResults = Array.from({ length: 3 }, (_, i) => makeOrganicPin(i, 972000000001));
    const truncSql = makeSerpBatchMockSql({ priorActiveSnapshots: priorSnapshots });
    await withMockedGlobalFetch(
      async () => okJson({ resource_response: { bookmark: '-end-', data: { results: truncatedResults, guides: [] } } }),
      async () => {
        const res = await crawlKeywordSERP(truncSql, 502, {
          workspaceId: 1, force: true, cookie: '_pinterest_sess=valid_trunc_test; _auth=1',
          skip_top_enrich: true, enable_newborn_capture: false
        });
        assert.equal(res.success, true);
        assert.equal(res.incomplete, true, '3 organic + 0 promoted against 20 prior must be flagged incomplete');
      }
    );
    assert.equal(
      truncSql.calls.some((c) => /INSERT INTO keyword_serp_positions/i.test(c.sql) && !/WITH locked_unresolved AS/i.test(c.sql)),
      false,
      'Soft-block truncation must NOT commit direct Auth/Guest rank upserts or evict prior SERP positions'
    );
  });
});
