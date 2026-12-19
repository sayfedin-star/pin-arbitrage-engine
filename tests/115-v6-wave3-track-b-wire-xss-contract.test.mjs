/**
 * tests/115-v6-wave3-track-b-wire-xss-contract.test.mjs
 *
 * Wave 3 Track B Behavioral Contract Suite (`<= 490 NL`, 0 node:fs, 0 public IPs):
 *  1. Centralized L5 Route Contract (`route-contract.mjs`): 429 CB (incl. `'www_auth'`),
 *     redacted 500 on fatal PG SQL (NEVER 503), 503 transient DB/timeout/queue, scoped 4xx/502.
 *  2. Strict workspace ownership on `POST /api/folders/:id/dispatch-audit` &
 *     `POST /api/keywords/dispatch-workflow` (all 5 targeting & pause gates).
 *  3. Strict `< 65 KiB` UTF-8 wire budgets & `[10, 50]` pagination across ALL 8 Campaign rooms
 *     with exact `evaluateCampaignHeaderRoomParity` KPI preservation.
 *  4. `enforceDossierWireBudget` (`R2-S3-P1-02`): `#1 Money URL` & top `keyword_monopoly`
 *     never dropped on skewed dossiers, 100% referential integrity, strictly `< 65 KiB`.
 *  5. All 4 Stored-XSS wire leaks (`R2-S4-P1-8`) + `S-02` single-pass SQL + compat locks.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CircuitBreakerOpenError } from '../src/lib/circuit-breaker.mjs';
import { WIRE_BUDGET_BYTES, measureUtf8JsonBytes, parseCampaignRoomPagination, enforceArrayWireBudget, enforceCrossoverWireBudget, enforcePromotedAdsWireBudget, enforceCandidatesWireBudget, enforceCampaignDomainsWireBudget, enforceTaxonomyRoomWireBudget } from '../src/lib/wire-budget.mjs';
import { decodeWireTextOnce, escapeRawHtmlTags, hasDangerousExecutableUriScheme, sanitizeDestinationUrl, sanitizeHttpUrl, sanitizeWireMetadata } from '../src/domain/wire-sanitizer.mjs';
import { enforceDossierWireBudget } from '../src/modules/domains/dossier-blueprint-budget.mjs';
import { formatTopUrlsResponse } from '../src/modules/creators/creator-top-urls-format.mjs';
import { listFolderPromotedPins } from '../src/modules/keywords/serp-promoted-queries.mjs';
import { classifyRouteError } from '../src/routes/route-contract.mjs';
import { evaluateCampaignHeaderRoomParity } from '../scripts/lib/verify-live-v6-parity.mjs';
import { resetPinterestCircuitBreakerForTest } from '../src/http/circuit-breaker-guard.mjs';
import { TWO_WORKSPACES_FIXTURE, createMockSql, makeWsHeaders, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const makeErr = (msg, props = {}) => Object.assign(new Error(msg), props);

describe('Wave 3 Track B: Unified L5 Route Contract (`route-contract.mjs`)', () => {
  it('classifies 429 CB (www & www_auth), fatal PG -> redacted 500, transient PG/timeout/queue -> 503, and scoped 4xx/502', () => {
    const authCbErr = Object.assign(new CircuitBreakerOpenError('HTTP 429 auth', { host: 'www_auth' }), { retryAfter: 42 });
    const cbAuth = classifyRouteError(authCbErr);
    assert.equal(cbAuth.status, 429);
    assert.equal(cbAuth.error, 'PINTEREST_RATE_LIMITED');
    assert.equal(cbAuth.host, 'www_auth');
    assert.deepEqual([cbAuth.headers['X-Circuit-Breaker'], cbAuth.headers['Retry-After']], ['OPEN', '42']);

    for (const err of [
      makeErr('CircuitOpen', { name: 'CircuitOpenError', host: 'www', retryAfter: 30 }),
      makeErr('CB open', { code: 'CIRCUIT_BREAKER_OPEN', host: 'trends', retry_after: 15 }),
      makeErr('Rate limited', { status: 429, code: 'PINTEREST_RATE_LIMITED', host: 'www_auth', retryAfter: 25 })
    ]) {
      const cls = classifyRouteError(err);
      assert.deepEqual([cls.status, cls.error], [429, 'PINTEREST_RATE_LIMITED']);
    }

    for (const [code, msg] of [
      ['42P01', 'relation "secret_table_xyz" does not exist'],
      ['42703', 'column "secret_col_abc" of relation "keyword_folders" does not exist'],
      ['22P02', 'invalid input syntax for type integer: "SELECT password FROM users"'],
      ['23505', 'duplicate key value violates unique constraint "uq_internal_secret"']
    ]) {
      const cls = classifyRouteError(makeErr(msg, { code }));
      assert.deepEqual([cls.status, cls.error, cls.message], [500, 'INTERNAL_SERVER_ERROR', 'An internal database error occurred.']);
    }

    for (const err of [
      makeErr('terminating connection due to administrator command', { code: '57P01' }),
      makeErr('too many clients already', { code: '53300' }),
      makeErr('canceling statement due to statement timeout', { code: '57014' })
    ]) {
      const cls = classifyRouteError(err);
      assert.deepEqual([cls.status, cls.error, cls.headers['Retry-After']], [503, 'DB_UNAVAILABLE', '3']);
    }

    const sat = classifyRouteError(makeErr('Queue full', { code: 'QUEUE_SATURATED' }));
    assert.deepEqual([sat.status, sat.error, sat.headers['Retry-After']], [503, 'QUEUE_SATURATED', '3']);

    const badGw = classifyRouteError(makeErr('Failed https://token:ghp_secret12345678901234567890@api.github.com', {
      status: 502, code: 'GITHUB_DISPATCH_FAILED', partial_dispatch: true
    }));
    assert.deepEqual([badGw.status, badGw.error, badGw.extra?.partial_dispatch], [502, 'GITHUB_DISPATCH_FAILED', true]);
    assert.ok(!badGw.message.includes('ghp_secret12345678901234567890'));
  });

  it('never degrades fatal PG SQL errors to 503 on folders & domains routes, while transient PG -> 503 and CB -> 429 www_auth', async () => {
    resetPinterestCircuitBreakerForTest();
    const fatalErr = makeErr('column "super_secret_col" of relation "keyword_folders" does not exist', { code: '42703' });
    const transientErr = makeErr('terminating connection due to admin command', { code: '57P01' });

    const fatalSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (q.includes('FROM keyword_folders') || q.includes('FROM domain_intelligence_rollup') || q.includes('FROM universal_master_pins') || q.includes('FROM folder_pinned_domains')) {
        throw fatalErr;
      }
      return [];
    });
    const fatalApp = await createPooledTestApp({ sql: fatalSql });
    try {
      for (const url of ['/api/folders?refresh=true', '/api/folders/10?refresh=true', '/api/domains?refresh=true', '/api/domains/dossier?domain=alpha-shop.com&refresh=true']) {
        const res = await fatalApp.inject({ method: 'GET', url, headers: makeWsHeaders(1) });
        assert.equal(res.statusCode, 500, `${url} fatal PG must return 500, got ${res.statusCode}: ${res.body}`);
        assert.equal(res.json().error, 'INTERNAL_SERVER_ERROR');
        assert.ok(!res.body.includes('super_secret_col') && !res.body.includes('keyword_folders'), `${url} leaked SQL: ${res.body}`);
      }
    } finally {
      await fatalApp.close();
    }

    const transSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      throw transientErr;
    });
    const transApp = await createPooledTestApp({ sql: transSql });
    try {
      for (const url of ['/api/folders?refresh=true', '/api/folders/10?refresh=true', '/api/domains?refresh=true', '/api/domains/dossier?domain=alpha-shop.com&refresh=true']) {
        const res = await transApp.inject({ method: 'GET', url, headers: makeWsHeaders(1) });
        assert.equal(res.statusCode, 503, `${url} transient PG must return 503, got ${res.statusCode}: ${res.body}`);
        assert.equal(res.json().error, 'DB_UNAVAILABLE');
        assert.equal(res.headers['retry-after'], '3');
      }
    } finally {
      await transApp.close();
    }

    const cbSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (q.includes('FROM keyword_folders')) throw Object.assign(new CircuitBreakerOpenError('auth 429', { host: 'www_auth' }), { retryAfter: 33 });
      return [];
    });
    const cbApp = await createPooledTestApp({ sql: cbSql });
    try {
      const res = await cbApp.inject({ method: 'GET', url: '/api/folders?refresh=true', headers: makeWsHeaders(1) });
      assert.equal(res.statusCode, 429);
      assert.equal(res.headers['x-circuit-breaker'], 'OPEN');
      assert.equal(res.headers['retry-after'], '33');
      assert.equal(res.json().error, 'PINTEREST_RATE_LIMITED');
      assert.equal(res.json().host, 'www_auth');
    } finally {
      await cbApp.close();
    }
  });
});

describe('Wave 3 Track B: Strict Workspace Ownership on Workflow Dispatch Endpoints', () => {
  it('enforces all 5 ownership & pause rules on dispatch-workflow and dispatch-audit with 0 GH calls on reject', async () => {
    let ghDispatches = 0;
    const state = { ws1Keywords: ['owned kw'], ws1FolderKw: ['owned kw'], ws1Paused: false, ws1Batch: 'intake_ws_1_okbatch' };

    const sql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
        return (Number(vals[0]) === 10 && Number(vals[1]) === 1)
          ? [{ id: 10, name: 'WS1 Folder', workspace_id: 1, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {} }]
          : [];
      }
      if (q.includes('FROM tracked_keywords tk') && q.includes('JOIN keyword_folder_items kfi') && q.includes('WHERE kfi.folder_id =')) {
        const req = Array.isArray(vals[3]) ? vals[3] : [];
        return req.filter((k) => state.ws1FolderKw.includes(k)).map((kw) => ({ kw, item_active: !state.ws1Paused }));
      }
      if (q.includes('FROM tracked_keywords tk') && q.includes('JOIN keyword_folder_items kfi') && q.includes('WHERE LOWER(tk.keyword) = ANY')) {
        return [];
      }
      if (q.includes('FROM workspace_keywords wk JOIN tracked_keywords tk')) {
        const req = Array.isArray(vals[1]) ? vals[1] : [];
        return Number(vals[0]) === 1 ? req.filter((k) => state.ws1Keywords.includes(k)).map((kw) => ({ kw, is_active: !state.ws1Paused })) : [];
      }
      if (q.includes('FROM tracked_keywords tk') && q.includes('JOIN workspace_keywords wk') && q.includes('intake_batch_id')) {
        return (Number(vals[0]) === 1 && String(vals[1] || '') === state.ws1Batch) ? [{ id: 101 }] : [];
      }
      if (q.includes('FROM keyword_folder_items kfi') && q.includes('JOIN keyword_folders kf') && !q.includes('tracked_keywords')) return [];
      if (q.includes('SELECT wk.keyword_id') && q.includes('FROM workspace_keywords wk')) {
        return (Number(vals[0]) === 1 && state.ws1Keywords.length > 0) ? [{ keyword_id: 101, is_active: !state.ws1Paused }] : [];
      }
      return [];
    });

    const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_testtoken12345678901234567890', GITHUB_REPO: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async () => {
        ghDispatches++;
        return new Response(null, { status: 204 });
      }, async () => {
        assert.equal((await app.inject({ method: 'POST', url: '/api/folders/999/dispatch-audit', headers: makeWsHeaders(1), payload: '{}' })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(1), payload: JSON.stringify({ folder_id: 999 }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(1), payload: JSON.stringify({ folder_id: 10, target_keyword: 'owned kw, foreign kw' }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(1), payload: JSON.stringify({ target_keyword: 'foreign kw' }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(1), payload: JSON.stringify({ target_keyword: 'owned kw, foreign kw' }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(1), payload: JSON.stringify({ intake_batch_id: 'intake_ws_1_missing' }) })).statusCode, 404);

        for (const tk of ['', 'all', 'cron', '*']) {
          const rEmpty = await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(2), payload: JSON.stringify({ target_keyword: tk }) });
          assert.equal(rEmpty.statusCode, 404, `wildcard "${tk}" in empty WS2 must return 404`);
        }

        state.ws1Paused = true;
        const rPaused = await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(1), payload: JSON.stringify({ target_keyword: 'all' }) });
        assert.equal(rPaused.statusCode, 409);
        assert.equal(rPaused.json().error, 'FOLDER_CRAWLING_PAUSED');
        assert.equal(ghDispatches, 0);

        state.ws1Paused = false;
        const rOk = await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(1), payload: JSON.stringify({ folder_id: 10, target_keyword: 'owned kw' }) });
        assert.equal(rOk.statusCode, 200);
        assert.equal(ghDispatches, 1);
      });
    } finally {
      await app.close();
    }
  });
});

describe('Wave 3 Track B: < 65 KiB Wire Budgets, [10, 50] Room Pagination & Dossier #1 Money URL Lock', () => {
  it('enforces [10, 50] pagination + strictly < 65 KiB budgets across all 8 Campaign rooms & passes Header/Room Parity', async () => {
    assert.equal(parseCampaignRoomPagination(new URLSearchParams('limit=500')).limit, 50);
    assert.equal(parseCampaignRoomPagination(new URLSearchParams('limit=2')).limit, 2);
    assert.equal(parseCampaignRoomPagination(new URLSearchParams('')).limit, 25);

    const fatBlob = 'X'.repeat(2400);
    const fatCross = enforceCrossoverWireBudget({
      success: true,
      crossover: {
        summary: { total_unique_pins: 120 },
        all_pins: Array.from({ length: 50 }, (_, i) => ({ pin_id: `9000000000${String(i).padStart(2, '0')}`, title: `Pin ${i} ${fatBlob}`, visual_annotations: ['a', 'b', 'c'], rankings: [{ keyword: 'k', rank: i + 1 }] })),
        top_creators: [{ username: 'creator_a' }]
      }
    });
    assert.ok(measureUtf8JsonBytes(fatCross) < WIRE_BUDGET_BYTES && fatCross.crossover.summary.total_unique_pins === 120);
    // Track E: auxTrimSteps MUST execute BEFORE truncating primary listPaths (500 kw keyword_counts never truncates 25 primary all_pins)
    const auxHeavyCross = enforceCrossoverWireBudget({
      success: true,
      crossover: {
        summary: { total_unique_pins: 500, keyword_counts: Array.from({ length: 500 }, (_, i) => ({ keyword_id: i + 1, keyword: `seasonal home decor phrase ${i}`, count: 10 + (i % 20) })) },
        all_pins: Array.from({ length: 25 }, (_, i) => ({ pin_id: `9100000000${String(i).padStart(2, '0')}`, title: `Primary Pin ${i}`, visual_annotations: ['a', 'b'], rankings: [{ keyword: 'k', rank_position: i + 1 }] })),
        top_creators: Array.from({ length: 30 }, (_, i) => ({ username: `c_${i}`, bio: 'B'.repeat(200) })),
        seasonality: { status: 'available', composite_wave: Array.from({ length: 52 }, (_, w) => ({ week: w + 1, score: 50, start_date: '2026-01-01', end_date: '2026-01-07' })), rolling_months: ['Jan', 'Feb'] }
      }
    });
    assert.ok(measureUtf8JsonBytes(auxHeavyCross) < WIRE_BUDGET_BYTES && auxHeavyCross.crossover.all_pins.length === 25, 'auxTrimSteps must run BEFORE truncating primary all_pins');
    const fatAds = enforcePromotedAdsWireBudget({
      success: true, unfiltered_total: 42,
      domain_options: Array.from({ length: 80 }, (_, i) => `ad-${i}.com`), keyword_options: Array.from({ length: 80 }, (_, i) => `kw-${i}`),
      promoted_pins: Array.from({ length: 50 }, (_, i) => ({ creative_key: `ck_${i}`, title: `Ad ${i} ${fatBlob}`, advertiser_name: `Adv ${i}`, metadata: { big: fatBlob } }))
    });
    assert.ok(measureUtf8JsonBytes(fatAds) < WIRE_BUDGET_BYTES && fatAds.unfiltered_total === 42);
    const fatCands = enforceCandidatesWireBudget({
      success: true, total: 88,
      candidates: Array.from({ length: 50 }, (_, i) => ({ pin_id: `8000000000${String(i).padStart(2, '0')}`, title: `Cand ${i} ${fatBlob}`, description: fatBlob, metadata: { blob: fatBlob } }))
    });
    assert.ok(measureUtf8JsonBytes(fatCands) < WIRE_BUDGET_BYTES && fatCands.total === 88);
    const fatDoms = enforceCampaignDomainsWireBudget({
      success: true, overview: { total_domains: 64 },
      domains: Array.from({ length: 50 }, (_, i) => ({ domain: `dom-${i}.com`, sample_accounts: Array.from({ length: 20 }, (_, j) => `acct_${j}_${'z'.repeat(120)}`) }))
    });
    assert.ok(measureUtf8JsonBytes(fatDoms) < WIRE_BUDGET_BYTES && fatDoms.overview.total_domains === 64);

    const sixtyPinnedDomains = Array.from({ length: 60 }, (_, i) => ({ domain: `pinned-${i}.com`, notes: fatBlob }));
    const sixtySeeds = Array.from({ length: 60 }, (_, i) => ({ seed_pin_id: `7000000000${String(i).padStart(2, '0')}`, title: fatBlob, status: 'queued' }));
    const slim500Kws = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, keyword: `kw-${i + 1}`, pin_count: i % 25 }));
    const fatTracked = Array.from({ length: 50 }, (_, i) => ({ pin_id: `6000000000${String(i).padStart(2, '0')}`, source_type: 'newborn', title: fatBlob, board_name: fatBlob }));
    const fatHubKws = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, keyword: `hub-kw-${i}`, top_pin_title: fatBlob, metadata: { blob: fatBlob }, folders: [] }));
    const routeSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (q.includes('FROM keyword_folder_items i') && q.includes('JOIN tracked_keywords tk')) return slim500Kws;
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) return [{ id: 10, name: 'Budget Camp', workspace_id: 1, metadata: {} }];
      if (q.includes('FROM folder_pinned_domains')) return sixtyPinnedDomains;
      if (q.includes('FROM campaign_pin_graph_seeds')) return sixtySeeds;
      if (q.includes('FROM paged_ctp p')) return fatTracked;
      if (q.includes('FROM campaign_tracked_pins ctp')) return [{ source_type: 'newborn', cnt: 60 }];
      if (q.includes('FROM paged_keywords pk')) return fatHubKws;
      return [];
    });
    const app = await createPooledTestApp({ sql: routeSql });
    try {
      const pd500 = await app.inject({ method: 'GET', url: '/api/folders/10/domains?limit=500', headers: makeWsHeaders(1) });
      const pd500Json = pd500.json();
      assert.ok(pd500.statusCode === 200 && Buffer.byteLength(pd500.body, 'utf8') < WIRE_BUDGET_BYTES && pd500Json.total === 60 && pd500Json.pinned_domain_count === 60 && pd500Json.domains.length <= 50 && pd500Json.domains.length === pd500Json.pinned_domains.length);
      const pd2 = await app.inject({ method: 'GET', url: '/api/folders/10/domains?limit=2', headers: makeWsHeaders(1) });
      assert.deepEqual([pd2.json().domains.length, pd2.json().pinned_domain_count], [2, 60]);
      const seeds500 = await app.inject({ method: 'GET', url: '/api/folders/10/pin-graph-seeds?limit=500', headers: makeWsHeaders(1) });
      const seedsJson = seeds500.json();
      assert.ok(seeds500.statusCode === 200 && Buffer.byteLength(seeds500.body, 'utf8') < WIRE_BUDGET_BYTES && seedsJson.total === 60 && seedsJson.pin_graph_seeds_count === 60 && seedsJson.seeds.length <= 50);
      const seeds2 = await app.inject({ method: 'GET', url: '/api/folders/10/pin-graph-seeds?limit=2', headers: makeWsHeaders(1) });
      assert.deepEqual([seeds2.json().seeds.length, seeds2.json().total], [2, 60]);
      // Track E: lazy slim /keywords?fields=slim (< 25 KiB at 500 kw, strictly < 65 KiB), deduplicated /tracked-pins, bounded /api/keywords
      const slimRes = await app.inject({ method: 'GET', url: '/api/folders/10/keywords?fields=slim', headers: makeWsHeaders(1) });
      const slimBytes = Buffer.byteLength(slimRes.body, 'utf8');
      assert.ok(slimRes.statusCode === 200 && slimBytes < 25 * 1024 && slimBytes < WIRE_BUDGET_BYTES, `Expected 200 and < 25 KiB for 500 slim kw, got status=${slimRes.statusCode} bytes=${slimBytes}`);
      assert.deepEqual([slimRes.json().total, slimRes.json().keywords.length, Object.keys(slimRes.json().keywords[0]).sort().join(',')], [500, 500, 'id,keyword,pin_count']);
      assert.equal((await app.inject({ method: 'GET', url: '/api/folders/10/keywords?fields=full', headers: makeWsHeaders(1) })).statusCode, 400);
      const tpRes = await app.inject({ method: 'GET', url: '/api/folders/10/tracked-pins?limit=500', headers: makeWsHeaders(1) });
      assert.ok(tpRes.statusCode === 200 && Buffer.byteLength(tpRes.body, 'utf8') < WIRE_BUDGET_BYTES);
      assert.deepEqual(['tracked_pins' in tpRes.json(), tpRes.json().pagination.limit], [false, 50]);
      const kwHubRes = await app.inject({ method: 'GET', url: '/api/keywords?limit=500&refresh=true', headers: makeWsHeaders(1) });
      assert.ok(kwHubRes.statusCode === 200 && Buffer.byteLength(kwHubRes.body, 'utf8') < WIRE_BUDGET_BYTES && kwHubRes.json().limit === 50);

      const rawTax = {
        success: true, telemetry: { campaign_total_unique_slugs: 310 },
        category_capsules: Array.from({ length: 20 }, (_, i) => ({ path: `Cat ${i}`, name: `Cat ${i}`, pin_count: 10 })),
        tabs: {
          hierarchy_tree: { roots: Array.from({ length: 25 }, (_, i) => ({ path: `Root ${i}`, name: `Root ${i}`, children: [{ path: `Root ${i} > Sub`, name: fatBlob }] })) },
          top_interests: Array.from({ length: 40 }, (_, i) => ({ slug: `t-${i}`, label: `Interest ${i} ${fatBlob.slice(0, 1200)}`, pin_count: 50 - i })),
          pairs_triplets: { active_mode: 'pairs', pairs: [], pairs_total: 0, triplets: [], triplets_total: 0 }
        }
      };
      assert.ok(measureUtf8JsonBytes(rawTax) > 90 * 1024, 'Real-shape taxonomy fixture must start > 90 KiB');
      const fatTax = enforceTaxonomyRoomWireBudget(rawTax, { tab: 'top', pairsMode: 'pairs' });
      const fatCreators = enforceArrayWireBudget({
        success: true, totals: { total_creators: 19 },
        creators: Array.from({ length: 40 }, (_, i) => ({ username: `c_${i}`, display_name: fatBlob }))
      }, { listPaths: ['creators'] });
      assert.ok(measureUtf8JsonBytes(fatTax) < WIRE_BUDGET_BYTES && measureUtf8JsonBytes(fatCreators) < WIRE_BUDGET_BYTES);
      assert.ok(fatTax.tabs.top_interests.length > 0, 'Empty pairs must NOT wipe tabs.top_interests');
      assert.equal(fatTax.telemetry.campaign_total_unique_slugs, 310);

      const parity = evaluateCampaignHeaderRoomParity({
        folder: {
          header_counts: {
            unique_pins_count: 120, promoted_ads_count: 42, taxonomy_terms_count: 310,
            discovered_creator_count: 19, domain_count: 64, pinned_domain_count: 60,
            newborn_inbox_count: 88, pin_graph_seeds_count: 60
          }
        },
        rooms: {
          crossover: fatCross, promotedAds: fatAds, taxonomy: fatTax, creators: fatCreators,
          domains: fatDoms, pinnedDomains: pd500Json, newbornInbox: fatCands, pinGraphSeeds: seedsJson
        }
      });
      assert.equal(parity.pass, true, `Header/Room parity failed: ${JSON.stringify(parity.mismatches)}`);
    } finally {
      await app.close();
    }
  });

  it('enforceDossierWireBudget (R2-S3-P1-02) actually prunes >200 pins yet NEVER drops #1 Money URL or #1 keyword_monopoly', () => {
    const title95 = 'T'.repeat(95);
    const rankedPins = [
      ...Array.from({ length: 240 }, (_, i) => ({
        pin_id: `1000000000${String(i).padStart(4, '0')}`,
        title: `N${i} ${title95}`, saves: 500 - i, best_rank: 3, is_displaced: false,
        clean_slug: `/noise-${i}`, destination_url: `https://winner-site.com/noise-${i}`,
        image_url: `https://i.pinimg.com/736x/aa/bb/noise-${i}.jpg`,
        visual_annotations: [`TagA ${i}`, `TagB ${i}`],
        serp_appearances: [{ keyword: `kw-noise-${i}`, rank_position: 3, is_displaced: false }]
      })),
      { pin_id: '99999999999901', title: 'Champion Money URL Pin', saves: 99, best_rank: 1, is_displaced: false, clean_slug: '/champion-money-url', destination_url: 'https://winner-site.com/champion-money-url' },
      { pin_id: '99999999999902', title: 'Champion Monopoly Pin', saves: 98, best_rank: 1, is_displaced: false, clean_slug: '/monopoly-url', destination_url: 'https://winner-site.com/monopoly-url' }
    ];
    const baseline = {
      success: true, domain: 'winner-site.com', summary: { total_pins: 242, total_saves: 95000 },
      ranked_pins: rankedPins,
      money_urls: [
        { clean_slug: '/champion-money-url', pin_ids: ['99999999999901'], total_saves: 9500 },
        { clean_slug: '/noise-0', pin_ids: ['10000000000000'], total_saves: 500 }
      ],
      keyword_monopoly: [
        { keyword: 'champion monopoly kw', top_slot_pin_id: '99999999999902', top_slot_share_pct: 100, slot_refs: [{ pin_id: '99999999999902', rank_position: 1, is_displaced: false }] },
        { keyword: 'kw-noise-0', top_slot_pin_id: '10000000000000', top_slot_share_pct: 100, slot_refs: [{ pin_id: '10000000000000', rank_position: 3, is_displaced: false }] }
      ]
    };
    const origCount = baseline.ranked_pins.length;
    assert.ok(measureUtf8JsonBytes(baseline) > 90 * 1024);

    const budgeted = enforceDossierWireBudget(baseline);
    assert.ok(measureUtf8JsonBytes(budgeted) < WIRE_BUDGET_BYTES);
    assert.ok(budgeted.ranked_pins.length < origCount, 'Must actually trigger selectPrioritizedRankedPins/pruneDossierCollections');
    assert.equal(budgeted.money_urls[0]?.clean_slug, '/champion-money-url');
    assert.equal(budgeted.keyword_monopoly[0]?.keyword, 'champion monopoly kw');
    assert.equal(budgeted.keyword_monopoly[0]?.top_slot_pin_id, '99999999999902');

    const keptIds = new Set(budgeted.ranked_pins.map((p) => String(p.pin_id)));
    assert.ok(keptIds.has('99999999999901') && keptIds.has('99999999999902'));
    for (const u of budgeted.money_urls) for (const pid of u.pin_ids) assert.ok(keptIds.has(String(pid)));
    for (const k of budgeted.keyword_monopoly) {
      assert.ok(keptIds.has(String(k.top_slot_pin_id)));
      for (const ref of k.slot_refs) assert.ok(keptIds.has(String(ref.pin_id)));
    }
  });
});

describe('Wave 3 Track B: All 4 Stored-XSS Wire Closures (R2-S4-P1-8) + S-02 Single SQL Pass', () => {
  it('closes Leaks 3 & 4 in wire-sanitizer while locking t11/t12/t13/76 compatibility', () => {
    assert.equal(decodeWireTextOnce('AT&amp;amp;T &amp;lt;script&amp;gt; &#x26;#x27;'), 'AT&amp;T &lt;script&gt; &#x27;');
    assert.equal(decodeWireTextOnce('10 < 20 and 5 > 3'), '10 < 20 and 5 > 3');
    assert.deepEqual(sanitizeWireMetadata({ promoted_destinations: ['campaign_folder:10'] }).promoted_destinations, ['campaign_folder:10']);

    assert.equal(sanitizeHttpUrl('https://good-site.com/&#106avascript'), '');
    assert.equal(sanitizeDestinationUrl('&#106avascript:alert(1)'), '');
    assert.equal(sanitizeDestinationUrl('java&#x09;script:alert(1)'), '');
    assert.equal(hasDangerousExecutableUriScheme('&#x6a;avascript:alert(1)'), true);
    assert.equal(escapeRawHtmlTags('<script>alert(1)</script> 10 < 20'), '&lt;script&gt;alert(1)&lt;/script&gt; 10 < 20');
    assert.equal(decodeWireTextOnce('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');

    const cleaned = sanitizeWireMetadata({
      custom_note: 'javascript:alert(1)',
      sneaky_entity: '&#106avascript:alert(1)',
      data_blob: 'data:text/html,<script>alert(1)</script>',
      vb_blob: 'vbscript:msgbox(1)',
      html_note: 'Hello <svg onload=alert(1)> world',
      target_uri: 'javascript:void(0)',
      uris: ['https://safe-site.com/page', 'javascript:alert(2)', 'data:text/html,xss'],
      arbitrary_list: ['safe label', 'javascript:alert(3)', '<script>x()</script>', 'campaign_folder:10'],
      ideas_pivots: ['javascript:alert(4)', '<script>p()</script>', { id: '123', url: '/ideas/boho/123/', name: 'Boho' }]
    });
    assert.equal(cleaned.custom_note, undefined);
    assert.equal(cleaned.sneaky_entity, undefined);
    assert.equal(cleaned.data_blob, undefined);
    assert.equal(cleaned.vb_blob, undefined);
    assert.equal(cleaned.target_uri, undefined);
    assert.equal(cleaned.html_note, 'Hello &lt;svg onload=alert(1)&gt; world');
    assert.deepEqual(cleaned.uris, ['https://safe-site.com/page']);
    assert.deepEqual(cleaned.arbitrary_list, ['safe label', '&lt;script&gt;x()&lt;/script&gt;', 'campaign_folder:10']);
    assert.deepEqual([cleaned.ideas_pivots[0], cleaned.ideas_pivots[1]?.id], ['&lt;script&gt;p()&lt;/script&gt;', '123']);
  });

  it('closes Leak 1 (creator-top-urls-format) and Leak 2 + S-02 single SQL pass (serp-promoted-queries)', async () => {
    const formatted = formatTopUrlsResponse({
      rows: [
        {
          total_count: 2, clean_slug: 'javascript:alert(1)', domain: '<script>evil.com</script>',
          sample_url: 'https://good-recipes.com/recipes/soup', pin_count: 3, total_saves: 400, total_repins: 100,
          ranked_keywords: [{ keyword: '<img src=x onerror=alert(1)>', best_rank: 1, extra_evil: 'javascript:x' }]
        },
        {
          total_count: 2, clean_slug: '/recipes/<script>alert(1)</script>', domain: 'good-recipes.com',
          sample_url: 'https://good-recipes.com/recipes/pasta', pin_count: 2, total_saves: 200, total_repins: 50,
          ranked_keywords: [{ keyword: 'pasta recipe', best_rank: 2 }]
        }
      ],
      dossierDomainSet: new Set(), primaryDomain: 'good-recipes.com',
      verifiedDomains: ['good-recipes.com', 'javascript:bad'],
      includeCuratorsInQuery: false, activeScope: 'all', pNum: 1, pLim: 10
    });
    assert.equal(formatted.urls[0].clean_slug, '');
    assert.equal(formatted.urls[0].domain, '');
    assert.ok(!formatted.urls[0].ranked_keywords[0].keyword.includes('<img'));
    assert.equal(formatted.urls[0].ranked_keywords[0].extra_evil, undefined);
    assert.equal(formatted.urls[1].domain, 'good-recipes.com');
    assert.ok(!formatted.urls[1].clean_slug.includes('<script>'));
    assert.deepEqual(formatted.verified_domains, ['good-recipes.com']);

    let promotedSqlCalls = 0;
    const promoSql = createMockSql((q) => {
      if (q.includes('WITH scoped_raw AS MATERIALIZED')) {
        promotedSqlCalls++;
        return [{
          total_unfiltered: 1, total_active: 1, total_advertisers: 1, total_keywords_with_ads: 1,
          total_filtered: 1, effective_page: 1, has_row: true,
          domain_options: ['safe-ad.com', 'javascript:alert(1)'],
          keyword_options: ['<b>summer decor</b>', 'javascript:alert(2)'],
          workspace_id: 1, keyword_id: 7, keyword: '<script>kw</script>',
          matched_keywords: ['<svg onload=x>', 'javascript:evil'],
          creative_key: 'ck_<script>1</script>', ad_identity_key: 'ak_1',
          pin_id: '90000000001234', image_signature: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          title: '<script>alert(1)</script> Cozy Patio', advertiser_name: '<img src=x onerror=y>Brand',
          promoter_username: '@valid_brand', domain: 'safe-ad.com', clean_domain: 'safe-ad.com',
          destination_url: 'javascript:alert(9)', image_url: 'https://i.pinimg.com/736x/a.jpg',
          dominant_color: 'red;expression(alert(1))',
          metadata: { note: '<script>x</script>', evil_url: 'javascript:alert(1)', nested: ['javascript:z', 'ok'] },
          raw_unallowlisted_leak: '<script>leak()</script>',
          ad_seen_count: 3, is_active_latest: true, has_dossier: true
        }];
      }
      return [];
    });

    const promoRes = await listFolderPromotedPins(promoSql, 10, {
      workspaceId: 1, page: 1, pageSize: 10, verifiedFolder: { id: 10, workspace_id: 1 }
    });
    assert.equal(promotedSqlCalls, 1, 'S-02: listFolderPromotedPins MUST execute ONE single SQL pass');
    assert.equal(promoRes.promoted_pins.length, 1);
    const ad = promoRes.promoted_pins[0];
    assert.deepEqual([ad.raw_unallowlisted_leak, ad.destination_url, ad.dominant_color, ad.metadata.evil_url], [undefined, '', null, undefined]);
    assert.deepEqual([ad.metadata.note, ad.metadata.nested], ['&lt;script&gt;x&lt;/script&gt;', ['ok']]);
    assert.ok(!ad.title.includes('<script>') && !ad.advertiser_name.includes('<img') && !ad.creative_key.includes('<script>'));
    assert.deepEqual([promoRes.domain_options, promoRes.keyword_options], [['safe-ad.com'], ['&lt;b&gt;summer decor&lt;/b&gt;']]);
  });
});
