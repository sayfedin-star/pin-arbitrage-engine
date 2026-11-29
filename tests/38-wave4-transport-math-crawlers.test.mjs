/**
 * tests/38-wave4-transport-math-crawlers.test.mjs
 *
 * Pure behavioral regression suite for Wave 4 (Transport, Domain Intel, Math,
 * DB Client, Caches, Run Queue, Fleet Runners, Crawlers & Workflows).
 * Strictly zero source-regex assertions.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

import {
  assertSafeTableAlias,
  assertSafeSqlColumn,
  ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL,
  ACTIVE_CREATOR_FOLDER_FILTER_SQL,
  activeCampaignFolderFilterSql,
  activeCreatorFolderFilterSql,
  shardModSql
} from '../src/lib/sql-guards.mjs';

import {
  PinterestCircuitBreaker,
  pinterestFetch,
  formatPin,
  fetchUrlGlobalSaves,
  fetchPinsBatchFromPidgets,
  fetchPinFromPinterest
} from '../src/core/pinterest/index.mjs';
import { extractPinFromHtml } from '../src/core/pinterest/pin-html-extractor.mjs';
import { parseCleanMetric, sanitizeHttpUrl } from '../src/core/pinterest/pin-metrics.mjs';
import { canonicalizeArticleUrlForCount } from '../src/core/pinterest/urls.mjs';

import {
  normalizeWordLemma,
  mineAnnotationNGrams,
  buildRichPinMetadataPayload,
  shouldSkipFreshPinEnrichment
} from '../src/domain/pin-intelligence.mjs';

import {
  evaluateCanonicalHydrationRules,
  isRepinHydrationJump,
  sanitizeDossierTrajectory,
  calculateRollingGainsFromSnapshots,
  crc32
} from '../src/lib/math.mjs';
import { ingestPinsBatch } from '../src/modules/pins/repository.mjs';
import {
  classifyInspectPinOutcome,
  inspectPinsConcurrently
} from '../scripts/keyword-velocity-crawler.mjs';

import {
  isReadOnlyQuery,
  runInTx,
  runInSavepoint
} from '../src/db/client.mjs';

import {
  sanitizeForJsonb,
  Semaphore,
  formatEntityAgeFromDays,
  normalizePinterestCookie
} from '../src/utils.mjs';

import { TtlSingleflightCache } from '../src/lib/ttl-cache.mjs';
import { fetchKeywordTypeahead } from '../src/modules/keywords/typeahead.mjs';
import {
  getOrFetchVisualSearchMatches,
  getCachedVisualSearchMatches
} from '../src/modules/keywords/visual-lens-cache.mjs';
import {
  NewbornRunQueue,
  buildNewbornDedupeKey,
  activeRunAbortControllers
} from '../src/modules/newborn/run-queue.mjs';
import {
  parseCliFlags,
  writeGitHubOutput,
  runFleetLifecycle
} from '../scripts/lib/fleet-runner.mjs';
import { refreshRollingWindowGainsBatch } from '../scripts/keyword-fleet.mjs';
import {
  planNewbornFleetShards,
  resolveShardAssignmentForWorker
} from '../src/modules/newborn/fleet-work-units.mjs';
import {
  fetchWithRetry,
  parsePinCandidate,
  evaluatePinGraphCandidateRules,
  enrichCandidatesWithPinMetrics
} from '../scripts/cluster-intelligence.mjs';
import { calculateKeywordIntelligenceSummary } from '../src/modules/keywords/analytics.mjs';

// =========================================================================
// 1. SQL GUARDS
// =========================================================================

test('Wave 4 [1]: sql-guards validates table aliases/columns and builds safe SQL fragments', () => {
  assert.equal(assertSafeTableAlias('kf'), 'kf');
  assert.equal(assertSafeTableAlias('folder_1'), 'folder_1');
  assert.throws(() => assertSafeTableAlias('kf; DROP TABLE users'), /Invalid SQL table alias/i);
  assert.throws(() => assertSafeTableAlias('123bad'), /Invalid SQL table alias/i);

  assert.equal(assertSafeSqlColumn('pin_id'), 'pin_id');
  assert.equal(assertSafeSqlColumn('cpgs.seed_pin_id'), 'cpgs.seed_pin_id');
  assert.throws(() => assertSafeSqlColumn('pin_id; SELECT 1'), /Invalid SQL column/i);
  assert.throws(() => assertSafeSqlColumn('123bad_col'), /Invalid SQL column/i);

  const campSql = ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL('kf');
  assert.ok(campSql.includes("kf.metadata->>'status'"));
  assert.ok(campSql.includes("kf.metadata->>'pause_crawlers'"));
  assert.ok(campSql.includes("kf.metadata->>'block_gha_fleet'"));

  const creatorSql = ACTIVE_CREATOR_FOLDER_FILTER_SQL('cf');
  assert.ok(creatorSql.includes("cf.metadata->>'status'"));

  const mockUnsafeSql = Object.assign(() => {}, {
    unsafe: (raw) => ({ __unsafe: raw })
  });
  assert.ok(activeCampaignFolderFilterSql(mockUnsafeSql, 'kf').__unsafe.includes("kf.metadata->>'status'"));
  assert.ok(activeCreatorFolderFilterSql(mockUnsafeSql, 'cf').__unsafe.includes("cf.metadata->>'pause_competitors'"));

  const fallbackFrag = activeCampaignFolderFilterSql(() => {}, 'kf');
  assert.equal(fallbackFrag.__sqlFrag, true);
  assert.ok(fallbackFrag.strings[0].includes("kf.metadata->>'status'"));

  const shardFrag20 = shardModSql(() => {}, 'cgn.seed_pin_id', 3, 20);
  assert.ok(shardFrag20.strings.join('').includes('hashtext(cgn.seed_pin_id::text)'));
  assert.ok(shardFrag20.strings.join('').includes('% 20'));
  assert.deepEqual(shardFrag20.args, [3]);

  const shardFrag4 = shardModSql(() => {}, 'cgn.seed_pin_id', 1, 4);
  assert.deepEqual(shardFrag4.args, [4, 1]);

  const shardFrag1 = shardModSql(() => {}, 'cgn.seed_pin_id', 0, 1);
  assert.equal(shardFrag1.strings[0], 'TRUE');
});

// =========================================================================
// 2. PINTEREST TRANSPORT & CIRCUIT BREAKER
// =========================================================================

test('Wave 4 [2]: PinterestCircuitBreaker counts 5xx failures and pinterestFetch dedups headers, honors skipCircuitBreaker & external AbortSignal', async () => {
  const breaker = new PinterestCircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 60000 });
  breaker.recordFailure(502);
  assert.equal(breaker.getState().consecutiveFailures, 1);
  assert.equal(breaker.getState().state, 'CLOSED');
  breaker.recordFailure(503);
  assert.equal(breaker.getState().state, 'OPEN');

  const originalFetch = globalThis.fetch;
  try {
    // Case-insensitive header dedup + skipCircuitBreaker
    let capturedHeaders = null;
    globalThis.fetch = async (_url, init) => {
      capturedHeaders = init.headers;
      return new Response('{"ok":true}', { status: 200 });
    };

    const res = await pinterestFetch('https://www.pinterest.com/resource/Test/', {
      headers: {
        'user-agent': 'CustomUA/1.0',
        'Accept': 'application/json',
        'accept-language': 'fr-FR'
      },
      circuitBreaker: breaker,
      skipCircuitBreaker: true
    });
    assert.equal(res.status, 200);
    const headerKeysLower = Object.keys(capturedHeaders).map((k) => k.toLowerCase());
    assert.equal(new Set(headerKeysLower).size, headerKeysLower.length, 'Headers must have zero case-insensitive duplicates');
    const uaKey = Object.keys(capturedHeaders).find((k) => k.toLowerCase() === 'user-agent');
    assert.equal(capturedHeaders[uaKey], 'CustomUA/1.0');

    // External caller abort must NOT trip a fresh breaker
    const freshBreaker = new PinterestCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 60000 });
    const ac = new AbortController();
    globalThis.fetch = async (_url, init) => new Promise((_res, rej) => {
      const abortNow = () => rej(new DOMException('Caller cancelled', 'AbortError'));
      if (init?.signal?.aborted) return abortNow();
      init?.signal?.addEventListener('abort', abortNow, { once: true });
    });
    const pending = pinterestFetch('https://www.pinterest.com/pin/123/', {
      signal: ac.signal,
      circuitBreaker: freshBreaker,
      maxRetries: 2
    });
    ac.abort();
    await assert.rejects(pending, (err) => err?.name === 'AbortError');
    assert.equal(freshBreaker.getState().state, 'CLOSED');
    assert.equal(freshBreaker.getState().consecutiveFailures, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// =========================================================================
// 3. PIN FORMATTER, HTML EXTRACTOR, METRICS, URLS & FETCHERS
// =========================================================================

test('Wave 4 [3]: formatPin, extractPinFromHtml, parseCleanMetric, sanitizeHttpUrl, and urls behave accurately', async () => {
  // formatPin: reactions plain object + reaction_count scalar + explicit 0 saves + is_video + is_verified_merchant
  const formatted = formatPin({
    id: '12345678901234',
    title: 'Test Dish',
    repin_count: 0,
    aggregated_pin_data: { aggregated_stats: { saves: 0 } },
    reaction_counts: { '1': 12, '13': 5 },
    is_video: false,
    videos: { video_list: { V_720P: { url: 'https://v.pinimg.com/test.mp4' } } },
    pinner: { username: 'chef', is_verified_merchant: true }
  });
  assert.ok(formatted);
  assert.equal(formatted.save_count, 0);
  assert.equal(formatted.repin_count, 0);
  assert.deepEqual(formatted.reactions, { '1': 12, '13': 5 });
  assert.equal(formatted.reaction_count, 17);
  assert.equal(formatted.is_video, true);
  assert.equal(formatted.creator_is_verified_merchant, true);

  // parseCleanMetric: cap applies to 'k'/'m' suffixes too
  assert.equal(parseCleanMetric('50k', 0, { cap: 1000 }), 1000);
  assert.equal(parseCleanMetric('1,234', 0), 1234);

  // sanitizeHttpUrl: case-insensitive scheme
  assert.equal(sanitizeHttpUrl('HTTPS://Example.COM/recipe'), 'HTTPS://Example.COM/recipe');
  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), '');

  // extractPinFromHtml: attribute-order-agnostic meta + multiple JSON-LD blocks + comma-safe counts + exact ID match
  const html = `
    <html><head>
      <meta content="Baked Pasta Pin" property="og:title">
      <meta content="https://i.pinimg.com/originals/aa/bb/cc/pasta.jpg" name="og:image">
      <script type="application/ld+json">{"@type":"BreadcrumbList","itemListElement":[]}</script>
      <script type="application/ld+json">{"@type":"SocialMediaPosting","headline":"Baked Pasta","interactionStatistic":{"userInteractionCount":"1,420"}}</script>
      <script>window.__DATA__ = {"id":"99999999999999","repin_count":9999,"title":"Wrong Pin"};</script>
      <script>window.__TARGET__ = {"id":"11111111111111","repin_count":42,"title":"Exact Pin"};</script>
    </head><body></body></html>
  `;
  const extracted = extractPinFromHtml(html, '11111111111111');
  assert.ok(extracted);
  assert.equal(extracted.pin_id, '11111111111111');
  assert.equal(extracted.title, 'Baked Pasta Pin');

  // canonicalizeArticleUrlForCount strips UTM + fragments
  assert.equal(
    canonicalizeArticleUrlForCount('https://example.com/recipe/?utm_source=pinterest&id=5#top'),
    'https://example.com/recipe/?id=5'
  );

  // fetchUrlGlobalSaves rejects invalid URLs cleanly without making network calls
  const badUrlRes = await fetchUrlGlobalSaves('javascript:alert(1)');
  assert.equal(badUrlRes.ok, false);
  assert.equal(badUrlRes.count, 0);
  assert.equal(badUrlRes.error, 'invalid_url');

  // fetchPinsBatchFromPidgets distinguishes transient error from missing pin
  const originalFetch = globalThis.fetch;
  try {
    const breaker = new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60000 });
    globalThis.fetch = async () => new Response('Rate limited', { status: 429 });
    const map429 = await fetchPinsBatchFromPidgets(['100000000001'], {
      circuitBreaker: breaker,
      sleepMs: 0
    });
    assert.equal(map429.rateLimited, true);
    assert.equal(map429.get('100000000001')?.is_transient_error, true);
    assert.equal(map429.get('100000000001')?.is_missing, false);

    // fetchPinFromPinterest: 429 must NOT return confirmed_deleted
    globalThis.fetch = async () => new Response('Too Many Requests', { status: 429 });
    const robust429 = await fetchPinFromPinterest('100000000001', {
      circuitBreaker: new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60000 })
    });
    assert.notEqual(robust429?.confirmed_deleted, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// =========================================================================
// 4. DOMAIN PIN INTELLIGENCE
// =========================================================================

test('Wave 4 [4]: pin-intelligence lemmatizes -ves, ranks N-grams NaN-safely, prunes TOAST bloat & preserves reactions object', () => {
  assert.equal(normalizeWordLemma('leaves'), 'leaf');
  assert.equal(normalizeWordLemma('knives'), 'knife');
  assert.equal(normalizeWordLemma('loaves'), 'loaf');
  assert.equal(normalizeWordLemma('wolves'), 'wolf');
  assert.equal(normalizeWordLemma('gloves'), 'glove');

  const ngrams = mineAnnotationNGrams([
    { pin_id: '1', save_count: NaN, daily_save_velocity: NaN, visual_annotations: ['chocolate cake', 'fudge brownie'] },
    { pin_id: '2', save_count: 500, daily_save_velocity: 10, visual_annotations: ['chocolate cake', 'fudge brownie'] },
    { pin_id: '3', save_count: 100, daily_save_velocity: 2, visual_annotations: ['chocolate cake', 'vanilla frosting'] }
  ], { minPairPins: 2, minTripletPins: 2 });
  assert.ok(Array.isArray(ngrams.tagPairs));
  assert.ok(ngrams.tagPairs.length >= 1);
  assert.ok(Number.isFinite(ngrams.tagPairs[0].total_saves));
  assert.ok(Number.isFinite(ngrams.tagPairs[0].avg_velocity));

  const meta = buildRichPinMetadataPayload(
    {
      pin_id: '555555555555',
      reactions: { '1': 10, '13': 4 },
      reaction_count: 14,
      raw_pin: { huge: 'blob' },
      story_pin_data: { pages: [] }
    },
    {
      existing_key: 'keep-me',
      raw_pin: { old: 'blob' },
      videos: { should_prune: true }
    }
  );
  assert.equal(meta.existing_key, 'keep-me');
  assert.deepEqual(meta.reactions, { '1': 10, '13': 4 });
  assert.equal(meta.reaction_count, 14);
  assert.equal('raw_pin' in meta, false, 'TOAST bloat raw_pin must be pruned');
  assert.equal('story_pin_data' in meta, false, 'TOAST bloat story_pin_data must be pruned');
  assert.equal('videos' in meta, false, 'TOAST bloat videos must be pruned');

  // shouldSkipFreshPinEnrichment uses explicit finite check on delta_repins_24h
  const nowMs = Date.parse('2026-11-20T12:00:00Z');
  const recentIso = new Date(nowMs - 2 * 3600_000).toISOString();
  assert.equal(
    shouldSkipFreshPinEnrichment({
      pin_id: '1',
      last_scraped_at: recentIso,
      is_hydrated: true,
      save_count: 100,
      repin_count: 20,
      delta_repins_24h: 0,
      title: 'Valid Pin Title',
      image_url: 'https://i.pinimg.com/test.jpg',
      created_at_pinterest: '2026-01-01T00:00:00Z',
      metadata: {
        description: 'Some description',
        pinner_username: 'chef',
        board_name: 'Recipes',
        visual_annotations: ['pasta']
      }
    }, 18, nowMs),
    true
  );
});

// =========================================================================
// 5. MATH (HYDRATION, PURE DOSSIER SANITIZER, ROLLING GAINS, UTF-8 CRC32)
// =========================================================================

test('Wave 4 [5]: math enforces isRepinHydrationJump(0,50), evaluateCanonicalHydrationRules parity, pure sanitizeDossierTrajectory, rolling gains & UTF-8 crc32', async () => {
  assert.equal(isRepinHydrationJump(0, 50), true, '0 -> 50 repin jump must be detected as hydration jump');
  assert.equal(isRepinHydrationJump(0, 5), false, '0 -> 5 organic growth must not be flagged');

  // Gate #2: Canonical hydration boundary transitions (evaluateCanonicalHydrationRules(curSaves, prevSaves, curRepins, prevRepins))
  assert.equal(evaluateCanonicalHydrationRules(50, 0, 0, 0), true, 'prev=0, curr=50 triggers Rule 1');
  assert.equal(evaluateCanonicalHydrationRules(600, 50, 0, 0), false, 'prev=50, curr=600 must NOT falsely trigger removed <100 & >=500 rule');
  assert.equal(evaluateCanonicalHydrationRules(1200, 50, 0, 0), false, 'prev=50, curr=1200 (delta 1150 <= 2000) must return false');
  assert.equal(evaluateCanonicalHydrationRules(2200, 50, 0, 0), true, 'prev=50, curr=2200 (delta 2150 > 2000 & ratio 44 > 20) triggers Rule 5');
  assert.equal(evaluateCanonicalHydrationRules(1500, 100, 0, 0), false, 'prev=100, curr=1500 (delta 1400 < 2000) must return false');
  assert.equal(evaluateCanonicalHydrationRules(10000, 1000, 0, 0), true, 'prev=1000, curr=10000 (ratio 10 >= 4 & delta 9000 >= 2500) triggers Rule 4');

  // Verify ingestPinsBatch SQL parity: omits removed <100 & >=500 rule, preserves reactions object, strips TOAST bloat & derives scalar reaction_count
  const repoCalls = [];
  const repoSql = Object.assign(
    async (strings, ...values) => {
      const q = strings.join(' ');
      repoCalls.push({ q, values });
      return [];
    },
    { begin: async (cb) => cb(repoSql) }
  );
  await ingestPinsBatch(repoSql, [
    {
      pin_id: '77777777777701',
      save_count: 500,
      repin_count: 100,
      has_explicit_saves: true,
      has_explicit_repins: true,
      reactions: { '1': 11, '13': 4 }
    }
  ], { pillar: 'keyword', inTransaction: true });
  const masterIngest = repoCalls.find((c) => /INSERT INTO universal_master_pins/i.test(c.q));
  assert.ok(masterIngest, 'Expected universal_master_pins batch upsert SQL');
  assert.equal(/prev\.save_count\s*<\s*100\s+AND\s+rb\.save_count\s*>=\s*500/i.test(masterIngest.q), false, 'Removed legacy <100 & >=500 SQL divergence must stay absent');
  assert.ok(masterIngest.q.includes("ARRAY['rich_metadata','story_pin_data','carousel_data','embed_data','native_pin_stats','pin_join_annotations','shopping_data','videos','images','raw_pin']::text[]"), 'Upsert must strip all 10 TOAST blob keys from existing metadata');
  assert.ok(masterIngest.q.includes("universal_master_pins.metadata->'reactions' <> '{}'::jsonb"), 'Upsert must preserve existing non-empty reactions object against empty EXCLUDED reactions');
  const rawPayloadJson = masterIngest.values.find((v) => typeof v === 'string' && v.includes('77777777777701'));
  const parsedBatch = JSON.parse(rawPayloadJson);
  assert.equal(parsedBatch[0].reaction_count, 15, 'Scalar reaction_count must derive from reactions breakdown when top-level reaction_count is omitted');

  // sanitizeDossierTrajectory uses daily_trajectory, sanitizes hydration jumps, and NEVER mutates caller input
  const rawDossier = {
    pin_id: '777777777777',
    save_count: 500,
    repin_count: 100,
    daily_save_velocity: 500,
    daily_trajectory: [
      { recorded_date: '2026-11-18', save_count: 0, repin_count: 0, delta_saves: 0, daily_save_velocity: 0 },
      { recorded_date: '2026-11-19', save_count: 500, repin_count: 100, delta_saves: 500, daily_save_velocity: 500 }
    ]
  };
  const snapshotBefore = JSON.stringify(rawDossier);
  const sanitized = sanitizeDossierTrajectory(rawDossier);
  assert.equal(JSON.stringify(rawDossier), snapshotBefore, 'sanitizeDossierTrajectory must be pure and never mutate caller input');
  assert.notEqual(sanitized.daily_trajectory, rawDossier.daily_trajectory, 'sanitizeDossierTrajectory must return a new cloned trajectory array');
  assert.equal(sanitized.daily_trajectory[1].delta_saves, 0, 'Hydration jump 0 -> 500 must be zeroed in sanitized clone');
  assert.equal(sanitized.daily_trajectory[1].daily_save_velocity, 0, 'Hydration jump velocity must be zeroed in sanitized clone');
  assert.equal(rawDossier.daily_trajectory[1].delta_saves, 500, 'Original caller trajectory entry must remain unmodified');

  // Rolling gains with inverted date ordering + intermediate hydration jump
  const gains = calculateRollingGainsFromSnapshots([
    { recorded_date: '2026-11-20', save_count: 520, repin_count: 120 },
    { recorded_date: '2026-11-19', save_count: 500, repin_count: 100 },
    { recorded_date: '2026-11-18', save_count: 0, repin_count: 0 }
  ], '2026-11-20');
  assert.equal(gains.delta_saves_24h, 20);
  assert.equal(gains.gains_7d, null, 'Intermediate 0 -> 500 hydration jump must nullify distorted 7d baseline');

  // UTF-8 crc32 handles multi-byte Unicode without colliding on low byte truncation
  assert.notEqual(crc32('café'), crc32('cafe'));
  assert.notEqual(crc32('🧀'), crc32('🍕'));
});

// =========================================================================
// 6. DB CLIENT (isReadOnlyQuery, runInTx, runInSavepoint)
// =========================================================================

test('Wave 4 [6]: db/client narrows isReadOnlyQuery safely and supports runInTx + runInSavepoint', async () => {
  // Benign identifier names containing cluster / refresh / lock / call are read-only
  assert.equal(isReadOnlyQuery('SELECT cluster_id, refresh_token, lock_key, call_count FROM my_table'), true);
  assert.equal(isReadOnlyQuery('WITH cte AS (SELECT id FROM pins) SELECT * FROM cte'), true);

  // Mutating / session-mutating functions & DDL/DML are blocked
  assert.equal(isReadOnlyQuery("SELECT set_config('role', 'postgres', false)"), false);
  assert.equal(isReadOnlyQuery("SELECT pg_notify('ch', 'payload')"), false);
  assert.equal(isReadOnlyQuery('WITH del AS (DELETE FROM pins RETURNING id) SELECT * FROM del'), false);
  assert.equal(isReadOnlyQuery('CLUSTER my_table USING my_idx'), false);
  assert.equal(isReadOnlyQuery('REFRESH MATERIALIZED VIEW mv_test'), false);
  assert.equal(isReadOnlyQuery('LOCK TABLE pins IN ACCESS EXCLUSIVE MODE'), false);
  assert.equal(isReadOnlyQuery('CALL my_proc()'), false);

  // runInTx delegates to sql.begin when present
  let began = false;
  const fakeSql = Object.assign(async () => [], {
    begin: async (fn) => {
      began = true;
      const tx = Object.assign(async () => [], {
        savepoint: async (_name, spFn) => spFn(tx)
      });
      return fn(tx);
    }
  });
  const txRes = await runInTx(fakeSql, async (tx) => {
    const inner = await runInSavepoint(tx, 'sp_wave4', async () => 'sp-ok');
    return `tx:${inner}`;
  });
  assert.equal(began, true);
  assert.equal(txRes, 'tx:sp-ok');
});

// =========================================================================
// 7. UTILS, TTL CACHE, TYPEAHEAD, VISUAL LENS CACHE & RUN QUEUE
// =========================================================================

test('Wave 4 [7]: utils, TtlSingleflightCache, typeahead, visual-lens-cache, and NewbornRunQueue behave cleanly', async () => {
  // DAG-safe sanitizeForJsonb preserves shared non-cyclic references AND strips lone surrogates + breaks true cycles
  const shared = { label: 'ok\uD800bad\uDC00end' };
  const dag = { a: shared, b: shared };
  const cleanDag = sanitizeForJsonb(dag);
  assert.equal(cleanDag.a.label, 'okbadend');
  assert.equal(cleanDag.b.label, 'okbadend');

  const cyclic = { name: 'root' };
  cyclic.self = cyclic;
  const cleanCyclic = sanitizeForJsonb(cyclic);
  assert.equal(cleanCyclic.name, 'root');
  assert.equal(cleanCyclic.self, '[Circular]');

  // Semaphore clamps <= 0 to 1
  const sem = new Semaphore(0);
  const val = await sem.run(async () => 42);
  assert.equal(val, 42);

  // formatEntityAgeFromDays(364.9) rounds to 1.0y instead of 365d
  assert.equal(formatEntityAgeFromDays(364.9), '1.0y');
  assert.equal(formatEntityAgeFromDays(364.2), '364d');

  // normalizePinterestCookie recognizes base64-padded bare session tokens
  assert.equal(
    normalizePinterestCookie('TW9ja0Jhc2U2NFRva2VuMTIzNDU2Nzg5MDEyMzQ1Njc4OTA=='),
    '_auth=0; _pinterest_sess="TW9ja0Jhc2U2NFRva2VuMTIzNDU2Nzg5MDEyMzQ1Njc4OTA=="'
  );

  // TtlSingleflightCache forceRefresh bumps epoch so stale in-flight write-back cannot overwrite fresh data
  const cache = new TtlSingleflightCache({ maxEntries: 10, defaultTtlMs: 5000 });
  let resolveSlow;
  const slowPromise = cache.getOrFetch('k1', () => new Promise((r) => { resolveSlow = r; }));
  const fastResult = await cache.getOrFetch('k1', async () => 'fresh-value', { forceRefresh: true });
  assert.equal(fastResult, 'fresh-value');
  resolveSlow('stale-value');
  await slowPromise;
  assert.equal(cache.get('k1'), 'fresh-value', 'Stale pre-forceRefresh flight must not clobber fresh cache entry');

  // typeahead caches by `${term}:${count}` (clamped 5..25) and returns cloned objects
  let typeaheadFetches = 0;
  const fakeFetch = async (url) => {
    typeaheadFetches++;
    const decoded = decodeURIComponent(String(url));
    const requestedCount = decoded.includes('"count":6') ? 6 : 10;
    const allItems = Array.from({ length: 10 }, (_, i) => ({ query: `pasta dish ${i + 1}`, type: 'query' }));
    return new Response(JSON.stringify({
      resource_response: {
        data: {
          items: allItems.slice(0, requestedCount)
        }
      }
    }), { status: 200 });
  };
  const r6 = await fetchKeywordTypeahead('wave4typeaheadtest', { count: 6, fetchImpl: fakeFetch });
  const r10 = await fetchKeywordTypeahead('wave4typeaheadtest', { count: 10, fetchImpl: fakeFetch });
  assert.equal(r6.suggestions.length, 6);
  assert.equal(r10.suggestions.length, 10);
  assert.equal(typeaheadFetches, 2, 'Distinct count values must not collide in typeahead cache');
  r6.suggestions.push({ query: 'mutated' });
  const r6Again = await fetchKeywordTypeahead('wave4typeaheadtest', { count: 6, fetchImpl: fakeFetch });
  assert.equal(r6Again.suggestions.length, 6, 'Typeahead cache must return cloned results');

  // visual-lens-cache evicts inflight on sync throw and caches seed_pin in memory alongside DB cache hits
  let savedVisualRow = null;
  const visualSql = async (strings, ...values) => {
    const q = strings.join(' ');
    if (/INSERT INTO pin_visual_search_cache/i.test(q)) {
      savedVisualRow = { matches: JSON.parse(values[1]), created_at: new Date(), expires_at: new Date(Date.now() + 3600_000) };
      return [];
    }
    if (/SELECT matches/i.test(q)) {
      return savedVisualRow ? [savedVisualRow] : [];
    }
    return [];
  };
  await assert.rejects(
    () => getOrFetchVisualSearchMatches(visualSql, '888000111222', () => { throw new Error('sync_boom'); }),
    /sync_boom/
  );
  const okVisual = await getOrFetchVisualSearchMatches(visualSql, '888000111222', async () => ({
    success: true,
    matches: [{ pin_id: '111' }],
    seed_pin: { pin_id: '888000111222', title: 'Seed Title' }
  }));
  assert.equal(okVisual.matches.length, 1);
  const cachedVisual = await getCachedVisualSearchMatches(visualSql, '888000111222');
  assert.equal(cachedVisual.seed_pin?.title, 'Seed Title');

  // NewbornRunQueue canonical dedupe key & drain({ abortOnShutdown: true })
  const keyA = buildNewbornDedupeKey('discovery', { workspaceId: 1, settingsOverrides: { b: 2, a: { y: 1, x: 2 } } });
  const keyB = buildNewbornDedupeKey('discovery', { workspaceId: 1, settingsOverrides: { a: { x: 2, y: 1 }, b: 2 } });
  const keyC = buildNewbornDedupeKey('discovery', { workspaceId: 1, settingsOverrides: { a: { x: 2, y: 99 }, b: 2 } });
  assert.equal(keyA, keyB, 'Dedupe key must be invariant to nested settingsOverrides key order');
  assert.notEqual(keyA, keyC, 'Dedupe key must change when settingsOverrides values differ');

  const q = new NewbornRunQueue(1, 5);
  let aborted = false;
  const ac = new AbortController();
  ac.signal.addEventListener('abort', () => { aborted = true; });
  activeRunAbortControllers.set(9001, ac);
  let releaseTask;
  try {
    q.add(async () => new Promise((r) => { releaseTask = r; }), null, { runId: 9001 });
    const drainPromise = q.drain(40, { abortOnShutdown: true });
    setTimeout(() => releaseTask && releaseTask(), 15);
    await drainPromise;
    assert.equal(aborted, true, 'drain({ abortOnShutdown: true }) must abort active run AbortController');
  } finally {
    activeRunAbortControllers.delete(9001);
  }
});

// =========================================================================
// 8. FLEET RUNNER, KEYWORD FLEET, WORK UNITS, CLUSTER INTELLIGENCE & ANALYTICS
// =========================================================================

test('Wave 4 [8]: fleet-runner, keyword-fleet keyset pagination, non-Cartesian work units, cluster-intelligence & analytics', async () => {
  // parseCliFlags: null prototype, `--` terminator, prototype key guard, booleanFlags
  const parsed = parseCliFlags(
    ['--mode=rollup', '--dry-run', '--__proto__=bad', '--', '--literal-pos'],
    { booleanFlags: ['dry-run'] }
  );
  assert.equal(Object.getPrototypeOf(parsed.flags), null);
  assert.equal(parsed.flags.mode, 'rollup');
  assert.equal(parsed.flags['dry-run'], true);
  assert.equal('__proto__' in parsed.flags, false);
  assert.deepEqual(parsed.positionals, ['--literal-pos']);

  // writeGitHubOutput handles \r safely with heredoc delimiter
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pae-w4-gh-'));
  const ghOut = path.join(tmpDir, 'out.txt');
  await writeGitHubOutput('crlf_val', 'line1\r\nline2', ghOut);
  const written = fs.readFileSync(ghOut, 'utf8');
  assert.match(written, /^crlf_val<<PAE_EOF_[a-f0-9]{16}\nline1\r\nline2\nPAE_EOF_[a-f0-9]{16}\n$/);
  fs.rmSync(tmpDir, { recursive: true, force: true });

  // runFleetLifecycle passes cooperative AbortSignal to taskFn
  let sawSignal = null;
  await runFleetLifecycle(
    'w4-signal-test',
    async ({ signal }) => {
      sawSignal = signal;
      return 'ok';
    },
    {
      requireDb: false,
      loadEnv: false,
      lease: { stop: async () => {} },
      registerSignalHandlers: false
    }
  );
  assert.ok(sawSignal instanceof AbortSignal);
  assert.equal(sawSignal.aborted, false);

  // refreshRollingWindowGainsBatch paginates by keyset
  const executedPages = [];
  const keysetSql = async (strings, ...values) => {
    const q = strings.join(' ').replace(/\s+/g, ' ').trim();
    executedPages.push({ q, values });
    if (/SELECT pin_id[\s\S]*FROM universal_master_pins/i.test(q)) {
      const cursor = values[0];
      if (cursor === '') return [{ pin_id: '1001' }, { pin_id: '1002' }];
      if (cursor === '1002') return [{ pin_id: '1003' }];
      return [];
    }
    if (/FROM pins_daily_metrics/i.test(q)) {
      return [];
    }
    return [];
  };
  const updatedCount = await refreshRollingWindowGainsBatch(keysetSql, { pageSize: 2 });
  assert.equal(updatedCount, 3);
  assert.equal(
    executedPages.filter((e) => /SELECT pin_id[\s\S]*FROM universal_master_pins/i.test(e.q)).length,
    2,
    'Keyset pagination must advance cursor until page.length < pageSize'
  );

  // fleet-work-units emits non-Cartesian surfaceQueries per worker
  const plan = planNewbornFleetShards({
    runType: 'discovery',
    keywords: ['pasta', 'soup'],
    requestedShards: 4,
    settingsOverrides: {
      discovery: {
        surfaces: {
          pin_serp_capsules: { enabled: true },
          ideas_feeds: { enabled: true },
          fresh_boards: { enabled: false },
          home_feed: { enabled: false },
          related_pin_snowball: { enabled: false }
        }
      }
    }
  });
  const assignments = Array.from({ length: plan.effectiveShards }, (_, idx) =>
    resolveShardAssignmentForWorker(plan, idx, plan.effectiveShards)
  );
  const allSerpAssigned = assignments.flatMap((a) => a.surfaceQueries.pin_serp_capsules);
  const allIdeasAssigned = assignments.flatMap((a) => a.surfaceQueries.ideas_feeds);
  assert.deepEqual(allSerpAssigned.sort(), ['pasta', 'soup'], 'Each SERP query must be assigned to exactly one worker');
  assert.deepEqual(allIdeasAssigned.sort(), ['pasta', 'soup'], 'Each Ideas query must be assigned to exactly one worker');

  // cluster-intelligence: fetchWithRetry 403 single-cancel & post-JSON recordSuccess
  let cancelCount = 0;
  const breaker403 = new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60000 });
  await assert.rejects(
    () => fetchWithRetry('https://www.pinterest.com/resource/RelatedModulesResource/get/', {}, 1, {
      circuitBreaker: breaker403,
      sleepImpl: async () => {},
      fetchImpl: async () => ({
        status: 403,
        ok: false,
        statusText: 'Forbidden',
        body: { cancel: async () => { cancelCount++; } }
      })
    }),
    /HTTP error 403/
  );
  assert.equal(cancelCount, 1, 'HTTP 403 must cancel body exactly once');
  assert.equal(breaker403.getState().consecutiveFailures, 1, 'HTTP 403 must record breaker failure exactly once');

  // cluster-intelligence: parsePinCandidate omits fake 180d age when created_at missing
  const undated = parsePinCandidate({
    id: '22222222222222',
    title: 'Undated Candidate',
    repin_count: 15,
    images: { orig: { url: 'https://i.pinimg.com/originals/11/22/33/x.jpg', width: 800, height: 1200 } }
  }, '11111111111111');
  assert.equal(undated.pin_created_at, null);
  assert.equal(undated.age_days, null);
  assert.equal(undated.daily_velocity, 0);

  // cluster-intelligence: evaluatePinGraphCandidateRules treats Pinterest self-links as linkless
  assert.equal(
    evaluatePinGraphCandidateRules(
      { pin_id: '22222222222222', repins: 200, domain: 'pinterest.com', destination_url: 'https://www.pinterest.com/pin/22222222222222/' },
      { linkless_only: true, min_repins: 100 }
    ),
    true
  );
  assert.equal(
    evaluatePinGraphCandidateRules(
      { pin_id: '22222222222222', repins: 200, domain: '', destination_url: 'https://external-blog.com/post' },
      { linkless_only: true, min_repins: 100 }
    ),
    false
  );

  // cluster-intelligence: enrichCandidatesWithPinMetrics skips transient Pidgets errors & caps Stage 2 fallbacks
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
        fallbackCount++;
        return { id, repins: 55, saves: 60 };
      }
    }
  );
  assert.equal(fallbackCount, 1, 'Transient Pidgets error must be skipped and Stage 2 fallback must honor maxFallbackCalls');
  assert.equal(enrichRes.enriched, 1);

  // analytics: calculateKeywordIntelligenceSummary computes truthful opportunity without coercing null save_count -> 0
  const summary = calculateKeywordIntelligenceSummary([
    { pin_id: '1', rank_position: 1, save_count: null, repin_count: 200, daily_save_velocity: 10, domain: 'blog-a.com' },
    { pin_id: '2', rank_position: 2, save_count: null, repin_count: 100, daily_save_velocity: 5, domain: 'blog-b.com' },
    { pin_id: '3', rank_position: 3, save_count: 500, repin_count: 100, daily_save_velocity: 5, domain: 'blog-c.com' }
  ]);
  assert.equal(summary.unique_domains_count, 3);
  assert.equal(summary.opportunity.score, 0, 'NULL save_count must never coerce to 0 and falsely pass low-saves criteria');
  assert.equal(summary.opportunity.opportunity_score, 0);

  // Gate #2: Crawler-level 429 non-tombstoning vs confirmed 404 in keyword-velocity-crawler
  const outcome429 = classifyInspectPinOutcome({ ok: false, status: 429, rate_limited: true, confirmed_deleted: true });
  assert.equal(outcome429.isRateLimited, true);
  assert.equal(outcome429.isConfirmed404, false, 'HTTP 429 must never classify as confirmed 404');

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
  assert.equal(inspected429.some((p) => p?.is_deleted === true), false, 'HTTP 429 must NEVER tombstone a pin as is_deleted: true');

  const inspected404 = await inspectPinsConcurrently([samplePin], { id: 1, keyword: 'pasta' }, 'Test404', {
    forceDeepRefresh: true,
    skipJitter: true,
    rateLimitCooldownMs: 0,
    batchPidgetsFn: async () => new Map(),
    fetchPinHybridFn: async () => ({ ok: false, status: 404, confirmed_deleted: true }),
    fetchPinFromPinterestFn: async () => ({ ok: false, status: 404, confirmed_deleted: true })
  });
  assert.equal(inspected404.length, 1);
  assert.equal(inspected404[0].is_deleted, true, 'Confirmed 404 must mark pin is_deleted: true');
});
