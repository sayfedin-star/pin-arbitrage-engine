/**
 * tests/transport-bytestring-and-newborn-isolation.test.mjs
 *
 * Track W2 Behavioral Verification Suite (`<= 490 NL`, 0 node:fs, 0 external network):
 * 1. Exact En-Dash repro `/ideas/high-protein-meals-1.6–2.2-g-kg/926292456636/` across
 *    `header-encoding.mjs`, `client-transport.mjs`, `pinterestFetch` (validated via real
 *    `new Headers(...)`), `toRelativeIdeaSourceUrl`, `parseBoardPath`, Stage-0 planner,
 *    `harvestIdeasHubSurface`, and creators.
 * 2. Emoji, non-Latin UTF-8, query params, `%E2%80%93` idempotency, and CRLF/CTL stripping.
 * 3. Circuit-breaker isolation: local client-side `TypeError` calls `releaseProbe` (never
 *    `recordFailure`), while network `TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })`
 *    still records failure.
 * 4. Newborn per-work-item poison-pill isolation across `executeHarvestChunks`,
 *    `runDiscoverySurfacePaths`, and `markWorkItemsFailed`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { encodeHeaderPath, sanitizeHeaderByteString, sanitizeOutgoingHeaders } from '../src/core/pinterest/header-encoding.mjs';
import { getStandardPinterestHeaders, getPinterestXhrHeaders, buildBaseXhrHeaders } from '../src/core/pinterest/client-transport.mjs';
import { CircuitBreakerOpenError, pinterestFetch, isLocalClientRequestTypeError } from '../src/core/pinterest/client.mjs';
import { fetchBoardFeedResource } from '../src/core/pinterest/creators-boards.mjs';
import { fetchUserActivityPinsResource } from '../src/core/pinterest/creators.mjs';
import { toRelativeIdeaSourceUrl } from '../src/modules/newborn/surface-ideas-metadata.mjs';
import { harvestIdeasHubSurface } from '../src/modules/newborn/surface-ideas-smart.mjs';
import { parseBoardPath } from '../src/modules/newborn/surface-normalizers-helpers.mjs';
import { planAndPersistStage0WorkItems } from '../src/modules/newborn/stage0-pivot-planner.mjs';
import { normalizeNewbornSettings } from '../src/modules/newborn/settings-defaults.mjs';
import { runDiscoverySurfacePaths } from '../src/modules/newborn/harvester-surfaces.mjs';
import { executeHarvestChunks } from '../src/modules/newborn/harvester-chunk-executor.mjs';
import { createWorkItemTracker } from '../src/modules/newborn/work-item-isolation.mjs';
import { markWorkItemsFailed } from '../src/modules/newborn/work-items-repo.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const RAW_ENDASH_PATH = '/ideas/high-protein-meals-1.6\u20132.2-g-kg/926292456636/';
const ENC_ENDASH_PATH = '/ideas/high-protein-meals-1.6%E2%80%932.2-g-kg/926292456636/';
const RAW_ENDASH_URL = `https://www.pinterest.com${RAW_ENDASH_PATH}`;
const ENC_ENDASH_URL = `https://www.pinterest.com${ENC_ENDASH_PATH}`;
const SECRET_DSN = 'postgres://pae:TopSecretPass99@localhost:5432/pae';

const unwrapJsonVal = (v) => {
  const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
  if (typeof raw === 'string' && (raw.trim().startsWith('[') || raw.trim().startsWith('{'))) {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  return raw;
};

function assertValidFetchHeaders(headersObj) {
  const h = new Headers(headersObj);
  for (const [k, v] of Object.entries(headersObj)) {
    for (let i = 0; i < v.length; i++) {
      assert.ok(v.charCodeAt(i) <= 255, `Header ${k} has non-ByteString char ${v.charCodeAt(i)} at ${i}`);
    }
    assert.equal(/[\r\n\u0000]/.test(v), false, `Header ${k} must not contain CR/LF/NUL`);
  }
  return h;
}

function makeFakeBreaker(host = 'www') {
  return {
    host, open: false, failures: 0, successes: 0, releasedProbes: 0,
    isOpen() { return this.open; },
    canExecute() { return !this.open; },
    recordFailure() { this.failures += 1; },
    recordSuccess() { this.successes += 1; },
    releaseProbe() { this.releasedProbes += 1; }
  };
}

describe('W2.1 — Transport ByteString & Relative URL Path Encoding SSOT', () => {
  it('encodes exact En-Dash repro cleanly across all header builders, pinterestFetch, and origin helpers', async () => {
    assert.equal(encodeHeaderPath(RAW_ENDASH_PATH), ENC_ENDASH_PATH);
    assert.equal(encodeHeaderPath(RAW_ENDASH_URL), ENC_ENDASH_URL);
    assert.equal(encodeHeaderPath(RAW_ENDASH_PATH.slice(1)), ENC_ENDASH_PATH.slice(1));
    assert.equal(sanitizeHeaderByteString(RAW_ENDASH_URL, 'Referer'), ENC_ENDASH_URL);
    assert.equal(sanitizeHeaderByteString(RAW_ENDASH_URL), ENC_ENDASH_URL);
    assert.equal(sanitizeHeaderByteString(RAW_ENDASH_PATH, 'X-Pinterest-Source-Url'), ENC_ENDASH_PATH);

    const stdHeaders = getStandardPinterestHeaders({
      referer: RAW_ENDASH_URL,
      extraHeaders: { 'X-Pinterest-Source-Url': RAW_ENDASH_PATH, 'X-Custom-Note': '1.6\u20132.2 g/kg' }
    });
    assert.deepEqual([stdHeaders['Referer'], stdHeaders['X-Pinterest-Source-Url'], stdHeaders['X-Custom-Note']], [ENC_ENDASH_URL, ENC_ENDASH_PATH, '1.6%E2%80%932.2 g/kg']);
    assertValidFetchHeaders(stdHeaders);

    const xhrHeaders = getPinterestXhrHeaders('', '', { sourceUrl: RAW_ENDASH_PATH });
    assert.deepEqual([xhrHeaders['X-Pinterest-Source-Url'], xhrHeaders['Referer']], [ENC_ENDASH_PATH, ENC_ENDASH_URL]);
    assertValidFetchHeaders(xhrHeaders);

    const baseXhr = buildBaseXhrHeaders({ sourceUrl: RAW_ENDASH_PATH, referer: RAW_ENDASH_URL });
    assert.deepEqual([baseXhr['X-Pinterest-Source-Url'], baseXhr['Referer']], [ENC_ENDASH_PATH, ENC_ENDASH_URL]);
    assertValidFetchHeaders(baseXhr);

    // pinterestFetch choke point sanitizes even raw/legacy unencoded custom headers before fetchFn
    let observedHeaders = null;
    const res = await pinterestFetch('https://www.pinterest.com/resource/BaseSearchResource/get/?data=%7B%7D', {
      zone: 'ZERO_COOKIE', circuitBreaker: makeFakeBreaker('www'), aimdController: null,
      headers: {
        Referer: RAW_ENDASH_URL,
        'X-Pinterest-Source-Url': RAW_ENDASH_PATH,
        'X-Legacy-Poison': 'range 1.6\u20132.2 \uD83D\uDD25\r\nX-Injected: evil'
      },
      fetchImpl: async (_url, opts) => {
        observedHeaders = Object.fromEntries(assertValidFetchHeaders(opts.headers).entries());
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
    });
    assert.equal(res.status, 200);
    assert.equal(observedHeaders.referer, ENC_ENDASH_URL);
    assert.equal(observedHeaders['x-pinterest-source-url'], ENC_ENDASH_PATH);
    assert.equal(observedHeaders['x-legacy-poison'], 'range 1.6%E2%80%932.2 %F0%9F%94%A5X-Injected: evil');

    // Origin encoders: toRelativeIdeaSourceUrl, parseBoardPath, creators, Stage-0 planner, harvestIdeasHubSurface
    assert.equal(toRelativeIdeaSourceUrl(RAW_ENDASH_PATH, '/ideas/'), ENC_ENDASH_PATH);
    assert.equal(toRelativeIdeaSourceUrl(RAW_ENDASH_URL, '/ideas/'), ENC_ENDASH_PATH);
    assert.equal(toRelativeIdeaSourceUrl(ENC_ENDASH_PATH, '/ideas/'), ENC_ENDASH_PATH);
    assert.equal(parseBoardPath('/chef/high-protein-1.6\u20132.2-g-kg/').clean_path, '/chef/high-protein-1.6%E2%80%932.2-g-kg/');
    assert.equal(parseBoardPath('https://www.pinterest.com/chef/high-protein-1.6\u20132.2-g-kg/').clean_path, '/chef/high-protein-1.6%E2%80%932.2-g-kg/');

    const seenCreatorHeaders = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (_u, opts) => {
      seenCreatorHeaders.push(assertValidFetchHeaders(opts.headers));
      return new Response(JSON.stringify({ resource_response: { data: [], bookmark: '-end-' } }), { status: 200 });
    };
    try {
      await fetchBoardFeedResource('9901', '/chef/high-protein-1.6\u20132.2-g-kg/', null, '', { circuitBreaker: makeFakeBreaker('www') });
      await fetchUserActivityPinsResource('caf\u00e9\u2013chef', null, '', { circuitBreaker: makeFakeBreaker('www') });
      assert.equal(seenCreatorHeaders[0].get('x-pinterest-source-url'), '/chef/high-protein-1.6%E2%80%932.2-g-kg/');
      assert.equal(seenCreatorHeaders[1].get('x-pinterest-source-url'), '/caf%C3%A9%E2%80%93chef/_created/');
    } finally {
      globalThis.fetch = origFetch;
    }

    const persisted = [];
    const futureIso = new Date(Date.now() + 86_400_000).toISOString();
    const stage0Sql = createMockSql((q, vals) => {
      if (/FROM newborn_run_work_items/i.test(q)) {
        return [{ total_work_items: 0, pending_work_items: 0, completed_work_items: 0, completed_keywords_count: 0, pending_keywords_count: 0, completed_pivots_count: 0, pending_pivots_count: 0, completed_keywords: [] }];
      }
      if (/FROM pinterest_interest_taxonomy/i.test(q)) {
        return [{
          slug: 'protein-meals', mapped: true, interest_id: '926292456636', name: 'protein meals',
          url_name: 'protein-meals', search_volume: 10000, expires_at: futureIso,
          ideas_pivots: [{ label: '1.6-2.2 g/kg', full_name: 'high protein meals 1.6-2.2 g kg', url: RAW_ENDASH_PATH }],
          related_interests: []
        }];
      }
      if (/INSERT INTO newborn_run_work_items/i.test(q)) {
        persisted.push(...(vals.map(unwrapJsonVal).find(Array.isArray) || []));
      }
      return [];
    });
    await planAndPersistStage0WorkItems(stage0Sql, { runId: 55, workspaceId: 1, keywords: ['protein meals'] });
    assert.equal(persisted.find((r) => r.item_kind === 'pivot')?.payload?.source_url, ENC_ENDASH_PATH);

    const seenIdeaCalls = [];
    await harvestIdeasHubSurface({
      requestJson: async (u, opts) => {
        seenIdeaCalls.push({ url: String(u), sourceUrl: opts.sourceUrl ?? null, isDocumentHtml: Boolean(opts.isDocumentHtml) });
        return { ok: true, data: { resource_response: { data: { results: [] }, bookmark: '-end-' } } };
      }
    }, 'protein meals', {
      preResolvedInterest: { found: true, id: '926292456636', key: 'protein meals', url_name: 'high-protein-meals-1.6\u20132.2-g-kg', ideas_pivots: [], related_interests: [] }
    });
    const xhrIdeaCalls = seenIdeaCalls.filter((c) => !c.isDocumentHtml);
    const ssrIdeaCalls = seenIdeaCalls.filter((c) => c.isDocumentHtml);
    assert.ok(xhrIdeaCalls.length >= 2 && xhrIdeaCalls.every((c) => c.sourceUrl === ENC_ENDASH_PATH));
    assert.ok(ssrIdeaCalls.length === 1 && ssrIdeaCalls[0].url === ENC_ENDASH_URL);
  });

  it('handles emoji, non-Latin UTF-8, query params, already-encoded %E2%80%93 without double encoding, and CRLF stripping', () => {
    const emojiPath = '/ideas/\uD83D\uDD25-recettes-d\u2019\u00e9t\u00e9-\u65E5\u672C\u8A9E/123/';
    const encEmoji = encodeHeaderPath(emojiPath);
    assert.equal(encEmoji, '/ideas/%F0%9F%94%A5-recettes-d%E2%80%99%C3%A9t%C3%A9-%E6%97%A5%E6%9C%AC%E8%AA%9E/123/');
    assert.equal(encodeHeaderPath(encEmoji), encEmoji);
    assert.equal(encodeHeaderPath(ENC_ENDASH_PATH), ENC_ENDASH_PATH);
    assert.equal(encodeHeaderPath(ENC_ENDASH_URL), ENC_ENDASH_URL);
    assert.equal(
      encodeHeaderPath('/search/pins/?q=caf\u00e9\u2013latte+1&tag=%E2%80%93&ok=1'),
      '/search/pins/?q=caf%C3%A9%E2%80%93latte+1&tag=%E2%80%93&ok=1'
    );

    const crlfPath = '/ideas/clean\r\nX-Injected: evil\u0000\u001f\u007f/999/';
    assert.equal(/[\r\n\u0000-\u001f\u007f]/.test(encodeHeaderPath(crlfPath)), false);
    const cleanedHeaders = sanitizeOutgoingHeaders({
      Referer: `https://www.pinterest.com${crlfPath}`,
      'X-Pinterest-Source-Url': emojiPath,
      'X-Test': 'hello\r\nSet-Cookie: a=1\u0000\u007f\u2013\uD83D\uDD25',
      Cookie: '_pinterest_sess=abc; _auth=1'
    });
    assertValidFetchHeaders(cleanedHeaders);
    assert.equal(cleanedHeaders.Cookie, '_pinterest_sess=abc; _auth=1');
    assert.equal(cleanedHeaders['X-Test'], 'helloSet-Cookie: a=1%E2%80%93%F0%9F%94%A5');
  });
});

describe('W2.2 — Circuit-Breaker Isolation on Local Client-Side TypeError', () => {
  it('releases probe without recording failure on local ByteString/Invalid URL TypeErrors, while recording failure on network fetch failed', async () => {
    const byteStringErr = new TypeError('Cannot convert argument to a ByteString because the character at index 21 has a value of 8211 which is greater than 255.');
    const invalidUrlErr = new TypeError('Failed to parse URL from bad-url', {
      cause: Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL' })
    });
    const invalidHeaderErr = new TypeError('Headers.append: "Bad Header" is an invalid header name.');
    const netResetErr = new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
    const netTimeoutErr = new TypeError('fetch failed', { cause: Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) });

    assert.deepEqual(
      [byteStringErr, invalidUrlErr, invalidHeaderErr, netResetErr, netTimeoutErr].map(isLocalClientRequestTypeError),
      [true, true, true, false, false]
    );

    const localBreaker = makeFakeBreaker('www');
    for (const localErr of [byteStringErr, invalidUrlErr, invalidHeaderErr]) {
      await assert.rejects(
        () => pinterestFetch('https://www.pinterest.com/resource/BaseSearchResource/get/', {
          zone: 'ZERO_COOKIE', circuitBreaker: localBreaker, aimdController: null,
          fetchImpl: async () => { throw localErr; }
        }),
        (e) => e === localErr
      );
    }
    assert.deepEqual([localBreaker.failures, localBreaker.releasedProbes], [0, 3]);

    const netBreaker = makeFakeBreaker('www');
    await assert.rejects(
      () => pinterestFetch('https://www.pinterest.com/resource/BaseSearchResource/get/', {
        zone: 'ZERO_COOKIE', circuitBreaker: netBreaker, aimdController: null,
        fetchImpl: async () => { throw netResetErr; }
      }),
      (e) => e === netResetErr
    );
    assert.deepEqual([netBreaker.failures, netBreaker.releasedProbes], [1, 0]);
  });
});

describe('W2.3 — Newborn Per-Work-Item Poison-Pill Isolation & Status Persistence', () => {
  const nowMs = Date.parse('2026-12-21T12:00:00Z');
  const baseSettings = () => normalizeNewbornSettings({
    qualification: { max_age_days: 30, min_repin_count: 10, min_save_count: 0, resolve_root_pin: false },
    discovery: {
      surfaces: {
        pin_serp_capsules: { enabled: true, max_pages: 1, target_pins: 25 },
        ideas_feeds: { enabled: true, max_pages: 1, target_pins: 25 },
        fresh_boards: { enabled: false }, board_feed: { enabled: false }, board_more_ideas: { enabled: false },
        home_feed: { enabled: false }, growing_trends: { enabled: false }, zero_query_popular: { enabled: false }
      }
    }
  });

  function createWorkItemTableSql(initialRows) {
    const table = new Map(initialRows.map((r) => [`${r.item_kind}:${r.item_key}`, { ...r, status: 'pending', payload: { ...(r.payload || {}) } }]));
    const sql = createMockSql((q, vals) => {
      if (/UPDATE newborn_run_work_items nrwi/i.test(q) && /status = 'failed'/i.test(q)) {
        const items = vals.map(unwrapJsonVal).find(Array.isArray) || [];
        return items.filter((it) => {
          const row = table.get(`${it.item_kind}:${it.item_key}`);
          if (!row || row.status !== 'pending') return false;
          row.status = 'failed';
          row.payload = { ...row.payload, ...(it.error_patch || {}) };
          return true;
        }).map(({ item_kind, item_key }) => ({ item_kind, item_key }));
      }
      if (/UPDATE newborn_run_work_items nrwi/i.test(q) && /SET status =/i.test(q)) {
        const items = vals.map(unwrapJsonVal).find(Array.isArray) || [];
        const status = vals.find((v) => v === 'completed' || v === 'skipped' || v === 'failed') || 'completed';
        return items.filter((it) => {
          const row = table.get(`${it.item_kind}:${it.item_key}`);
          if (!row || row.status !== 'pending') return false;
          row.status = status;
          return true;
        }).map(({ item_kind, item_key }) => ({ item_kind, item_key }));
      }
      if (/INSERT INTO workspace_newborn_pins/i.test(q)) {
        return (vals.map(unwrapJsonVal).find(Array.isArray) || []).map((r) => ({ pin_id: r.pin_id, was_inserted: true }));
      }
      return [];
    });
    return { sql, table };
  }

  const makeChunkArgs = ({ sql, router, runRowId, stage0Pivots = [], cleanSeeds = [], surfaceDiagnostics = {} }) => ({
    sql, router, settings: baseSettings(), wsSettings: {}, settingsOverrides: null, options: {},
    wid: 1, runRowId, numericFolderId: null, numericClusterId: null, numericSourceKeywordId: null,
    resolvedRootSeedQuery: 'protein', runType: 'discovery', leaseMode: 'none', leaseOptions: {},
    cleanSeeds, cleanSeedBoards: [], hasExplicitIntent: true, resolveRootPin: false,
    isShardMode: true, numericShardIndex: 0, nowMs, signal: null, emptyAnnotationRetryEnabled: false,
    emptyAnnotationRetryDays: 7, chunkSize: 4, deadlineMs: nowMs + 600_000, wallClockNow: () => nowMs,
    stage0Pivots, keywordPayloads: null, workItemsManaged: true, deferKeywordCompletion: false,
    funnel: { pages_scrolled: 0, scrolled_pins: 0, boards_scanned: 0, matched_repins: 0, verified_winners: 0, db_pre_hydrated: 0, hydrated_pins: 0, dismissed_skipped: 0, already_known_skipped: 0 },
    state: { runIdeaPage: null, cancelledTriggered: false, salvageTriggered: false, budgetExceeded: false, partialTimeout: false, stopReason: null, dbPreHydratedCount: 0, dismissedSkippedCount: 0, alreadyKnownSkippedCount: 0 },
    surfacesExecuted: [], surfaceDiagnostics, discoveredCapsules: new Set(), discoveredTrends: [],
    freshBoardsDiscovered: [], reportProgress: async () => {}, onAutoPromotePins: null
  });

  it('isolates 1 deterministic poison pivot while 2 clean pivots complete, marks poison failed with redacted last_error, and leaves 0 pending items', async () => {
    const freshIso = new Date(nowMs - 2 * 86_400_000).toISOString();
    const pivots = [
      { item_key: 'poison pivot', query: 'poison pivot', root_seed_query: 'protein', source_url: RAW_ENDASH_PATH, target_pins: 25 },
      { item_key: 'clean pivot a', query: 'clean pivot a', root_seed_query: 'protein', source_url: '/ideas/clean-a/111/', target_pins: 25 },
      { item_key: 'clean pivot b', query: 'clean pivot b', root_seed_query: 'protein', source_url: '/ideas/clean-b/222/', target_pins: 25 }
    ];
    const { sql, table } = createWorkItemTableSql(pivots.map((p) => ({ item_kind: 'pivot', item_key: p.item_key, payload: { query: p.query } })));
    const router = {
      canUseAuthSession: false, cookieSource: 'guest_only_mode',
      requestJson: async (url) => {
        const u = String(url);
        const opts = JSON.parse(new URL(u).searchParams.get('data') || '{}')?.options || {};
        if (u.includes('BaseSearchResource/get') && opts.query === 'poison pivot') {
          throw new TypeError(`Cannot convert argument to a ByteString ${SECRET_DSN}`);
        }
        if (u.includes('BaseSearchResource/get')) {
          const pinId = opts.query === 'clean pivot a' ? '910000000001' : '910000000002';
          return {
            ok: true,
            data: { resource_response: { data: { results: [{ id: pinId, type: 'pin', title: `Pin ${opts.query}`, created_at: freshIso, repin_count: 500, aggregated_pin_data: { aggregated_stats: { saves: 800 } }, images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${pinId}.jpg` } } }] }, bookmark: '-end-' } }
          };
        }
        if (u.includes('v3/pins/info')) {
          return { ok: true, data: { data: [{ id: '910000000001', repin_count: 500, created_at: freshIso }, { id: '910000000002', repin_count: 500, created_at: freshIso }] } };
        }
        if (u.includes('PinResource/get')) {
          return { ok: true, data: { resource_response: { data: { id: opts.id || '910000000001', title: 'Hydrated Clean Pin', created_at: freshIso, repin_count: 500, aggregated_pin_data: { aggregated_stats: { saves: 800 } }, visual_annotations: ['Meals'] } } } };
        }
        return { ok: true, data: { resource_response: { data: [] } } };
      }
    };

    const surfaceDiagnostics = {};
    const origWarn = console.warn;
    const warns = [];
    console.warn = (...a) => warns.push(a.map(String).join(' '));
    let execRes;
    try {
      execRes = await executeHarvestChunks(makeChunkArgs({ sql, router, runRowId: 801, stage0Pivots: pivots, surfaceDiagnostics }));
    } finally {
      console.warn = origWarn;
    }

    assert.equal(execRes.persistedSummary.qualifiedCount, 2);
    assert.deepEqual([table.get('pivot:clean pivot a').status, table.get('pivot:clean pivot b').status, table.get('pivot:poison pivot').status], ['completed', 'completed', 'failed']);
    assert.match(table.get('pivot:poison pivot').payload.last_error, /ByteString/);
    assert.equal(table.get('pivot:poison pivot').payload.last_error.includes('TopSecretPass99'), false);
    assert.ok(table.get('pivot:poison pivot').payload.failed_at);
    assert.equal(Array.from(table.values()).filter((r) => r.status === 'pending').length, 0);
    assert.equal(surfaceDiagnostics.failed_work_items_count, 1);
    assert.ok(warns.some((w) => w.includes('poison pivot') && !w.includes('TopSecretPass99')));
  });

  it('rethrows fatal PG SQL errors, leaves CIRCUIT_BREAKER_OPEN and transient network failures pending, and isolates poison keywords', async () => {
    const makeSurfaceCtx = (router, { cleanSeeds = ['kw bad', 'kw ok'], chunkPivots = null, tracker = createWorkItemTracker() } = {}) => ({
      sql: null, router, settings: baseSettings(), wsSettings: {}, settingsOverrides: null, options: {},
      wid: 1, runRowId: 802, numericFolderId: null, numericClusterId: null,
      cleanSeeds, cleanSeedBoards: [], hasExplicitIntent: true, isShardMode: true, numericShardIndex: 0,
      nowMs, signal: null, chunkIndex: 0, chunkPivots, keywordPayloads: null, workItemsManaged: true, workItemTracker: tracker,
      funnel: { pages_scrolled: 0, scrolled_pins: 0, boards_scanned: 0 }, candidateMap: new Map(),
      activeQueryPool: new Set(cleanSeeds), discoveredCapsules: new Set(), discoveredTrends: [],
      freshBoardsDiscovered: [], surfacesExecuted: [], surfaceDiagnostics: {},
      ingestCandidate: () => {}, reportProgress: async () => {},
      state: { runIdeaPage: null, cancelledTriggered: false, salvageTriggered: false, budgetExceeded: false, partialTimeout: false, stopReason: null }
    });

    const fatalPgErr = Object.assign(new Error('invalid input syntax for type bigint'), { code: '22P02' });
    await assert.rejects(
      () => runDiscoverySurfacePaths(makeSurfaceCtx({ canUseAuthSession: false, requestJson: async () => { throw fatalPgErr; } }, {
        cleanSeeds: [], chunkPivots: [{ item_key: 'piv1', query: 'piv1', source_url: '/ideas/piv1/1/' }]
      })),
      /invalid input syntax/i
    );

    const cbTracker = createWorkItemTracker();
    await assert.rejects(
      () => runDiscoverySurfacePaths(makeSurfaceCtx({
        canUseAuthSession: false,
        requestJson: async () => { throw new CircuitBreakerOpenError('breaker open', { host: 'www' }); }
      }, { cleanSeeds: [], chunkPivots: [{ item_key: 'piv cb', query: 'piv cb', source_url: '/ideas/piv-cb/2/' }], tracker: cbTracker })),
      (err) => err?.code === 'CIRCUIT_BREAKER_OPEN'
    );
    assert.deepEqual(cbTracker.getFailedItems(), []);
    assert.equal(cbTracker.getPendingKeys().has('pivot:piv cb'), true);

    const transPivots = [
      { item_key: 'piv net', query: 'piv net', root_seed_query: 'p', source_url: '/ideas/piv-net/1/', target_pins: 25 },
      { item_key: 'piv html', query: 'piv html', root_seed_query: 'p', source_url: '/ideas/piv-html/2/', target_pins: 25 },
      { item_key: 'piv trunc', query: 'piv trunc', root_seed_query: 'p', source_url: '/ideas/piv-trunc/3/', target_pins: 25 },
      { item_key: 'piv term', query: 'piv term', root_seed_query: 'p', source_url: '/ideas/piv-term/4/', target_pins: 25 },
      { item_key: 'piv lock', query: 'piv lock', root_seed_query: 'p', source_url: '/ideas/piv-lock/5/', target_pins: 25 },
      { item_key: 'piv good', query: 'piv good', root_seed_query: 'p', source_url: '/ideas/piv-good/6/', target_pins: 25 }
    ];
    const { sql: transSql, table: transTable } = createWorkItemTableSql(transPivots.map((p) => ({ item_kind: 'pivot', item_key: p.item_key, payload: {} })));
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      await executeHarvestChunks(makeChunkArgs({
        sql: transSql, runRowId: 803, stage0Pivots: transPivots,
        router: {
          canUseAuthSession: false,
          requestJson: async (url) => {
            const opts = JSON.parse(new URL(String(url)).searchParams.get('data') || '{}')?.options || {};
            if (opts.query === 'piv net') throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }) });
            if (opts.query === 'piv html') throw new SyntaxError('Unexpected token \'<\', "<!DOCTYPE html>" is not valid JSON');
            if (opts.query === 'piv trunc') throw new SyntaxError('Unexpected end of JSON input');
            if (opts.query === 'piv term') throw new TypeError('terminated');
            if (opts.query === 'piv lock') throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
            return { ok: true, data: { resource_response: { data: { results: [] }, bookmark: '-end-' } } };
          }
        }
      }));
    } finally {
      console.warn = origWarn;
    }
    assert.deepEqual(
      ['piv net', 'piv html', 'piv trunc', 'piv term', 'piv lock', 'piv good'].map((k) => transTable.get(`pivot:${k}`).status),
      ['pending', 'pending', 'pending', 'pending', 'pending', 'completed'],
      'P1-2: HTML-challenge SyntaxError, truncated JSON SyntaxError, undici TypeError("terminated"), and PG 55P03 must stay pending (never failed)'
    );

    const kwTracker = createWorkItemTracker();
    const seenKws = [];
    const origWarn2 = console.warn;
    console.warn = () => {};
    try {
      await runDiscoverySurfacePaths(makeSurfaceCtx({
        canUseAuthSession: false,
        requestJson: async (url) => {
          const opts = JSON.parse(new URL(String(url)).searchParams.get('data') || '{}')?.options || {};
          if (opts.query === 'kw bad') throw new URIError('URI malformed on kw bad');
          if (opts.query) seenKws.push(opts.query);
          return { ok: true, data: { resource_response: { data: { results: [] }, bookmark: '-end-' } } };
        }
      }, { cleanSeeds: ['kw bad', 'kw ok'], tracker: kwTracker }));
    } finally {
      console.warn = origWarn2;
    }
    assert.ok(seenKws.includes('kw ok'));
    assert.deepEqual(kwTracker.getFailedItems().map((x) => [x.item_kind, x.item_key]), [['keyword', 'kw bad']]);

    const { sql: failRepoSql, table: failRepoTable } = createWorkItemTableSql([{ item_kind: 'keyword', item_key: 'kw bad', payload: { query: 'kw bad' } }]);
    const failRes = await markWorkItemsFailed(failRepoSql, { runId: 804, workspaceId: 1, items: kwTracker.getFailedItems(), failedAtIso: '2026-12-21T12:00:00.000Z' });
    assert.deepEqual([failRes.updatedCount, failRepoTable.get('keyword:kw bad').status, failRepoTable.get('keyword:kw bad').payload.failed_at], [1, 'failed', '2026-12-21T12:00:00.000Z']);
  });
});
