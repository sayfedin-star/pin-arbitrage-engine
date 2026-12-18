/**
 * tests/helpers/t10-crawler-isolation-and-cluster-tests.mjs
 *
 * Extracted behavioral tests for Suite 10 Part 2:
 * Keyword crawler WS2+ cookie isolation & 429 non-tombstoning, structural DNA 7-day cooldown,
 * creator watchlist context, cluster-intelligence rules/403/fallback caps, and HALF_OPEN recovery.
 */

import assert from 'node:assert/strict';

import {
  DEEP_DNA_RECHECK_WINDOW_MS,
  hasCompleteStructuralDna,
  resolveKeywordMaxSerpTopN,
  resolveSerpCookieForKeyword,
  classifyInspectPinOutcome,
  inspectPinsConcurrently
} from '../../scripts/keyword-velocity-crawler.mjs';
import { loadWatchlistCreatorContext } from '../../scripts/creator-velocity-crawler.mjs';
import {
  fetchQueuedCampaignPinGraphSeeds,
  markCampaignPinGraphSeedStatus,
  recordCampaignRelatedPins,
  fetchWithRetry,
  parsePinCandidate,
  evaluatePinGraphCandidateRules,
  enrichCandidatesWithPinMetrics
} from '../../scripts/cluster-intelligence.mjs';
import {
  globalPinterestCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController
} from '../../src/core/pinterest/index.mjs';
import {
  encryptSecret,
  buildWorkspaceCookieAad
} from '../../src/lib/secret-crypto.mjs';
import {
  TEST_ENCRYPTION_KEY_HEX,
  createMockSql
} from './mock-harness.mjs';

export async function runKeywordCrawlerIsolationAnd429Tests() {
  const encryptedWs2 = encryptSecret('_pinterest_sess=ws2OnlyCookie; _auth=1', {
    aad: buildWorkspaceCookieAad(2),
    env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
  });
  const prevKey = process.env.COOKIE_ENCRYPTION_KEY;
  process.env.COOKIE_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY_HEX;
  try {
    const sql = createMockSql((q, vals) => {
      if (q.includes('AS max_top_n')) return [{ max_top_n: 35 }];
      if (q.includes('SELECT DISTINCT ws_id::int AS workspace_id')) return [{ workspace_id: 2 }];
      if (q.includes('pinterest_cookie_enc') && q.includes('FROM workspace_settings')) {
        return Number(vals[0]) === 2 ? [{ pinterest_cookie_enc: encryptedWs2 }] : [];
      }
      return [];
    });

    assert.equal(await resolveKeywordMaxSerpTopN(sql, 42), 35);
    assert.equal(await resolveKeywordMaxSerpTopN(createMockSql(() => [{ max_top_n: 95 }]), 42), 50);
    assert.equal(await resolveKeywordMaxSerpTopN(createMockSql(() => [{ max_top_n: 95 }]), 42, { min: 5, max: 100 }), 50);
    assert.equal(await resolveKeywordMaxSerpTopN(createMockSql(() => [{ max_top_n: 2 }]), 42), 5);

    const ws2Cookie = await resolveSerpCookieForKeyword(sql, 42, {
      defaultCookie: '_pinterest_sess=ws1GlobalMustNotLeak; _auth=1'
    });
    assert.equal(ws2Cookie.cookie, '_pinterest_sess=ws2OnlyCookie; _auth=1');
    assert.equal(ws2Cookie.workspaceId, 2);

    const emptyWs3Sql = createMockSql((q) => {
      if (q.includes('SELECT DISTINCT ws_id::int AS workspace_id')) return [{ workspace_id: 3 }];
      return [];
    });
    const ws3Cookie = await resolveSerpCookieForKeyword(emptyWs3Sql, 99, {
      defaultCookie: '_pinterest_sess=ws1GlobalMustNotLeak; _auth=1'
    });
    assert.equal(ws3Cookie.cookie, '');
  } finally {
    if (prevKey === undefined) delete process.env.COOKIE_ENCRYPTION_KEY;
    else process.env.COOKIE_ENCRYPTION_KEY = prevKey;
  }

  // Crawler-level 429 non-tombstoning vs confirmed 404
  const outcome429 = classifyInspectPinOutcome({ ok: false, status: 429, rate_limited: true, confirmed_deleted: true });
  assert.equal(outcome429.isRateLimited, true);
  assert.equal(outcome429.isConfirmed404, false);

  const outcome404 = classifyInspectPinOutcome({ ok: false, status: 404, confirmed_deleted: true });
  assert.equal(outcome404.isRateLimited, false);
  assert.equal(outcome404.isConfirmed404, true);

  const samplePin = { pin_id: '88800011122233', keyword_id: 1, save_count: null, is_hydrated: false, metadata: {} };
  const inspected429 = await inspectPinsConcurrently([samplePin], { id: 1, keyword: 'pasta' }, 'Test429', {
    forceDeepRefresh: true,
    skipJitter: true,
    rateLimitCooldownMs: 0,
    batchPidgetsFn: async () => new Map(),
    fetchPinHybridFn: async () => ({ ok: false, status: 429, rate_limited: true, error: 'HTTP 429' }),
    fetchPinFromPinterestFn: async () => ({ ok: false, status: 429, rate_limited: true, error: 'HTTP 429' })
  });
  assert.equal(inspected429.some((p) => p?.is_deleted === true), false);

  const inspected404 = await inspectPinsConcurrently([samplePin], { id: 1, keyword: 'pasta' }, 'Test404', {
    forceDeepRefresh: true,
    skipJitter: true,
    rateLimitCooldownMs: 0,
    batchPidgetsFn: async () => new Map(),
    fetchPinHybridFn: async () => ({ ok: false, status: 404, confirmed_deleted: true }),
    fetchPinFromPinterestFn: async () => ({ ok: false, status: 404, confirmed_deleted: true })
  });
  assert.equal(inspected404.length, 1);
  assert.equal(inspected404[0].is_deleted, true);
}

export function runStructuralDnaCooldownTests() {
  assert.equal(DEEP_DNA_RECHECK_WINDOW_MS, 7 * 24 * 60 * 60 * 1000);
  const nowMs = Date.parse('2026-11-20T12:00:00Z');

  // Pin with created_at_pinterest + visual_annotations and NO image_signature must pass
  assert.equal(
    hasCompleteStructuralDna({
      pin_id: '77700011122233',
      is_hydrated: true,
      created_at_pinterest: '2026-11-01T10:00:00Z',
      visual_annotations: ['boho kitchen'],
      metadata: {}
    }, nowMs),
    true,
    'hasCompleteStructuralDna must NOT require image_signature when annotations + created_at exist'
  );

  // Legitimately annotationless pin with fresh (<7d) metadata.deep_dna_checked_at and NO image_signature must pass
  assert.equal(
    hasCompleteStructuralDna({
      pin_id: '77700011122234',
      is_hydrated: true,
      created_at_pinterest: '2026-11-01T10:00:00Z',
      visual_annotations: [],
      metadata: {
        deep_dna_checked_at: new Date(nowMs - (5 * 86_400_000)).toISOString()
      }
    }, nowMs),
    true,
    'Annotationless pin within 7-day metadata.deep_dna_checked_at cooldown must pass'
  );

  // Annotationless pin with stale (>=7d) metadata.deep_dna_checked_at must re-check
  assert.equal(
    hasCompleteStructuralDna({
      pin_id: '77700011122235',
      is_hydrated: true,
      created_at_pinterest: '2026-11-01T10:00:00Z',
      visual_annotations: [],
      metadata: {
        deep_dna_checked_at: new Date(nowMs - (15 * 86_400_000)).toISOString()
      }
    }, nowMs),
    false,
    'Annotationless pin past 7-day cooldown must return false'
  );

  // Annotationless pin with no deep_dna_checked_at, unhydrated stub, or missing created_at must return false
  assert.equal(
    hasCompleteStructuralDna({
      pin_id: '77700011122236',
      is_hydrated: true,
      created_at_pinterest: '2026-11-01T10:00:00Z',
      visual_annotations: [],
      metadata: {}
    }, nowMs),
    false
  );
  assert.equal(
    hasCompleteStructuralDna({
      pin_id: '77700011122237',
      is_hydrated: false,
      created_at_pinterest: '2026-11-01T10:00:00Z',
      visual_annotations: ['pasta'],
      metadata: {}
    }, nowMs),
    false
  );
  assert.equal(
    hasCompleteStructuralDna({
      pin_id: '77700011122238',
      is_hydrated: true,
      creation_method: 'unhydrated_stub',
      created_at_pinterest: '2026-11-01T10:00:00Z',
      visual_annotations: ['pasta'],
      metadata: {}
    }, nowMs),
    false
  );
  assert.equal(
    hasCompleteStructuralDna({
      pin_id: '77700011122239',
      is_hydrated: true,
      created_at_pinterest: null,
      visual_annotations: ['pasta'],
      metadata: {}
    }, nowMs),
    false
  );
}

export async function runWatchlistContextAndPinGraphTests() {
  const sql = createMockSql((q) => {
    if (q.includes('workspace_watchlist')) {
      return [{
        username: 'topchef',
        workspace_id: 2,
        sweep_mode: 'full_sweep',
        is_paused: false,
        last_swept_at: null,
        next_sweep_at: null,
        watchlist_sweep_interval_days: 14,
        is_full_sweep_due: true
      }];
    }
    if (q.includes('FROM folder_competitor_items')) return [{ username: 'topchef', folder_workspace_id: 2 }];
    if (q.includes('FROM campaign_pin_graph_seeds cpgs')) {
      return [{
        folder_id: 10,
        workspace_id: 2,
        pin_id: '123456789012345',
        source_type: 'manual',
        status: 'queued',
        folder_name: 'Recipes',
        folder_pin_graph_rules: { auto_trigger_enabled: true, min_repins: 50 },
        workspace_pin_graph_rules: {}
      }];
    }
    if (q.includes('INSERT INTO campaign_tracked_pins')) return [{ pin_id: '223456789012345' }];
    return [];
  });

  const ctx = await loadWatchlistCreatorContext(sql);
  assert.equal(ctx.modeMap.get('topchef'), 'full_sweep');
  assert.equal(ctx.workspaceMap.get('topchef'), 2);
  assert.equal(ctx.fullSweepDueMap.get('topchef')?.length, 1);
  assert.equal(ctx.fullSweepDueMap.get('topchef')?.[0]?.watchlist_sweep_interval_days, 14);

  const queued = await fetchQueuedCampaignPinGraphSeeds(sql, { workspaceId: 2 });
  assert.equal(queued.length, 1);
  assert.equal(await markCampaignPinGraphSeedStatus(sql, { folderId: 10, seedPinId: '123456789012345', status: 'crawled' }), true);

  const unmatched = await recordCampaignRelatedPins(sql, {
    folderId: 10,
    workspaceId: 2,
    seedPinId: '123456789012345',
    candidates: [{ candidate_pin_id: '223456789012345', repin_count: 500 }],
    rules: { auto_trigger_enabled: false, min_repins: 1000 }
  });
  assert.equal(unmatched.tracked, 0);
  assert.equal(unmatched.skippedReason, 'no_matching_candidates');

  const trackedManualAutoOff = await recordCampaignRelatedPins(sql, {
    folderId: 10,
    workspaceId: 2,
    seedPinId: '123456789012345',
    candidates: [{ candidate_pin_id: '223456789012345', saves: 250, repin_count: 500, age_days: 5 }],
    rules: { auto_trigger_enabled: false, min_repins: 100 }
  });
  assert.equal(trackedManualAutoOff.tracked, 1);
  assert.equal(trackedManualAutoOff.skippedReason, null);

  // fetchWithRetry 403 single cancel + single breaker failure
  let cancelCount = 0;
  globalPinterestCircuitBreaker.reset();
  try {
    await assert.rejects(
      () => fetchWithRetry('https://www.pinterest.com/resource/RelatedModulesResource/get/', {}, 1, {
        circuitBreaker: globalPinterestCircuitBreaker,
        sleepImpl: async () => {},
        fetchImpl: async () => ({
          status: 403,
          ok: false,
          statusText: 'Forbidden',
          body: { cancel: async () => { cancelCount += 1; } }
        })
      }),
      /HTTP error 403/
    );
    assert.equal(cancelCount, 1);
    assert.equal(globalPinterestCircuitBreaker.getState().consecutiveFailures, 1);
  } finally {
    globalPinterestCircuitBreaker.reset();
  }

  // parsePinCandidate omits fake 180d age when created_at missing
  const undated = parsePinCandidate({
    id: '22222222222222',
    title: 'Undated Candidate',
    repin_count: 15,
    images: { orig: { url: 'https://i.pinimg.com/originals/11/22/33/x.jpg', width: 800, height: 1200 } }
  }, '11111111111111');
  assert.equal(undated.pin_created_at, null);
  assert.equal(undated.age_days, null);
  assert.equal(undated.daily_velocity, null);

  // linkless_only recall across lowercase/mixed-case organic vault & Pinterest self-links vs external domains
  assert.equal(evaluatePinGraphCandidateRules({ pin_id: '100100000001', repins: 600, domain: 'uploaded by user', destination_url: '' }, { linkless_only: true, min_repins: 500 }), true);
  assert.equal(evaluatePinGraphCandidateRules({ pin_id: '100100000002', repins: 600, domain: 'Uploaded by user', destination_url: '' }, { linkless_only: true, min_repins: 500 }), true);
  assert.equal(evaluatePinGraphCandidateRules({ pin_id: '100100000003', repins: 600, domain: 'organic', destination_url: '' }, { linkless_only: true, min_repins: 500 }), true);
  assert.equal(evaluatePinGraphCandidateRules({ pin_id: '100100000004', repins: 600, domain: 'pinterest.com', destination_url: 'https://www.pinterest.com/pin/100100000004/' }, { linkless_only: true, min_repins: 500 }), true);
  assert.equal(evaluatePinGraphCandidateRules({ pin_id: '100100000005', repins: 600, domain: 'example.com', destination_url: '' }, { linkless_only: true, min_repins: 500 }), false);
  assert.equal(evaluatePinGraphCandidateRules({ pin_id: '100100000006', repins: 600, domain: 'uploaded by user', destination_url: 'https://example.com/a' }, { linkless_only: true, min_repins: 500 }), false);

  // enrichCandidatesWithPinMetrics skips transient Pidgets errors & caps Stage 2 fallback calls
  let fallbackCount = 0;
  const enrichRes = await enrichCandidatesWithPinMetrics(
    '11111111111111',
    {},
    [
      { candidate_pin_id: '300000000001', saves: null, age_days: null, daily_velocity: 0 },
      { candidate_pin_id: '300000000002', saves: null, age_days: null, daily_velocity: 0 },
      { candidate_pin_id: '300000000003', saves: null, age_days: null, daily_velocity: 0 }
    ],
    {
      sql: async () => [],
      maxFallbackCalls: 1,
      fetchPinsBatchFromPidgets: async () => new Map([
        ['300000000001', { is_transient_error: true, is_missing: false }],
        ['300000000002', { is_transient_error: false, is_missing: true }],
        ['300000000003', { is_transient_error: false, is_missing: true }]
      ]),
      fetchPinDetails: async (id) => {
        fallbackCount += 1;
        return { id, repins: 55, saves: 60 };
      }
    }
  );
  assert.equal(fallbackCount, 1);
  assert.equal(enrichRes.enriched, 1);
}

export async function runClusterFetchHalfOpenRecoveryTests() {
  try {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();

    const targetUrl = 'https://www.pinterest.com/resource/RelatedModulesResource/get/';
    const expiredTripAt = () => Date.now() - Math.max(10_000, globalPinterestCircuitBreaker.maxCooldownMs + 10_000);

    // 1. HTTP 503 during HALF_OPEN probe -> re-opens breaker, clears probeInFlight, allows next probe after cooldown
    globalPinterestCircuitBreaker.reset();
    globalPinterestCircuitBreaker.trip('HTTP 429', expiredTripAt());
    await assert.rejects(
      () => fetchWithRetry(targetUrl, {}, 1, {
        circuitBreaker: globalPinterestCircuitBreaker,
        sleepImpl: async () => {},
        fetchImpl: async () => new Response('Service Unavailable', { status: 503 })
      })
    );
    assert.equal(globalPinterestCircuitBreaker.probeInFlight, false, 'HTTP 503 in HALF_OPEN must clear probeInFlight');
    assert.equal(globalPinterestCircuitBreaker.state, 'OPEN');
    assert.equal(
      globalPinterestCircuitBreaker.canExecute(Date.now() + 600_000),
      true,
      'Breaker must allow subsequent HALF_OPEN probe after cooldown (never permanently deadlocked)'
    );

    // 2. HTTP 404 during HALF_OPEN probe -> closes breaker immediately on 1st attempt with zero retry sleep
    globalPinterestCircuitBreaker.reset();
    globalPinterestCircuitBreaker.trip('HTTP 429', expiredTripAt());
    let attempts404 = 0;
    await assert.rejects(
      () => fetchWithRetry(targetUrl, {}, 3, {
        circuitBreaker: globalPinterestCircuitBreaker,
        sleepImpl: async () => { throw new Error('HTTP 404 must not sleep/retry'); },
        fetchImpl: async () => {
          attempts404 += 1;
          return new Response('Not Found', { status: 404, statusText: 'Not Found' });
        }
      }),
      /HTTP error 404/
    );
    assert.equal(attempts404, 1, 'HTTP 404 must fail fast on attempt 1');
    assert.equal(globalPinterestCircuitBreaker.probeInFlight, false, 'HTTP 404 in HALF_OPEN must clear probeInFlight');
    assert.equal(globalPinterestCircuitBreaker.state, 'CLOSED', 'HTTP 404 is healthy reachability and must close HALF_OPEN breaker');
    assert.equal(globalPinterestCircuitBreaker.canExecute(), true);

    // 3. Mid-flight AbortController.abort() during HALF_OPEN probe -> releases probe without tripping or deadlocking
    globalPinterestCircuitBreaker.reset();
    globalPinterestCircuitBreaker.trip('HTTP 429', expiredTripAt());
    const ac = new AbortController();
    const pendingAbort = fetchWithRetry(targetUrl, {}, 2, {
      circuitBreaker: globalPinterestCircuitBreaker,
      signal: ac.signal,
      sleepImpl: async () => {},
      fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
        const onAbort = () => reject(new DOMException('Caller aborted probe', 'AbortError'));
        if (init?.signal?.aborted) return onAbort();
        init?.signal?.addEventListener('abort', onAbort, { once: true });
      })
    });
    await new Promise((r) => setTimeout(r, 15));
    ac.abort();
    await assert.rejects(pendingAbort, (err) => err?.name === 'AbortError');
    assert.equal(globalPinterestCircuitBreaker.probeInFlight, false, 'Mid-flight AbortError must release HALF_OPEN probeInFlight');
    assert.equal(globalPinterestCircuitBreaker.canExecute(), true, 'Subsequent canExecute() after aborted probe must return true');
  } finally {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();
  }
}
