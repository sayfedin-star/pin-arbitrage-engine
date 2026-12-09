/**
 * tests/35-cutover-domains-keywords.test.mjs
 *
 * Pure behavioral regression suite covering Cluster C cutover fixes:
 * - P1-04: Zero-oracle workspace ownership gate on POST /api/domains/enrich-age & /enrich-ads
 * - P1-07: Cookie vault DB-error rethrow preservation in trends routes & popular pins
 * - P2-01: assertKeywordsInWorkspace & assertKeywordInWorkspace strict fail-closed parity
 * - P2-02: getAppSettings & crawlKeywordSERP partial-preload DB settings fix (0 double-decrypt)
 * - P2-03: server-routing-errors promoted-ads/promoted 405 & deleted /:username/pin/:pin_id 404
 * - P2-07: Keyword/Trends helper SQL error hygiene (PG syntax/constraint rethrow + redacted warn)
 * - P2-08: Canonical IMAGE_SIG_RE & PINTEREST_INTERNAL_* regex SSOT behavioral parity
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  domainFactsEligibleCteSql,
  queryAllowedDomainsInWorkspace
} from '../src/modules/domains/enrichment-scope-sql.mjs';
import {
  assertKeywordInWorkspace,
  assertKeywordsInWorkspace
} from '../src/modules/keywords/displaced-and-tombstones.mjs';
import { getAppSettings } from '../src/modules/keywords/settings.mjs';
import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import {
  getTrendsCacheEntry,
  setTrendsCacheEntry,
  purgeExpiredTrendsCache
} from '../src/modules/keywords/trends-cache.mjs';
import { fetchPinterestTrendsPopularPins } from '../src/modules/keywords/trends-popular-pins.mjs';
import {
  clearInterestVolumeCaches,
  fetchPinterestInterestVolume
} from '../src/modules/keywords/trends-interest.mjs';
import { ensureKeywordTaxonomySynced } from '../src/modules/keywords/taxonomy-service.mjs';
import { invalidateCachedVisualSearchMatches } from '../src/modules/keywords/visual-lens-cache.mjs';
import {
  fetchFolderExistingPinCount,
  fetchKeywordExistingPinCount
} from '../scripts/lib/keyword-fleet-dispatch-folder-queries.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';
import {
  runDomainBatchOutageAndWorkspaceScopeTests,
  runPgProgrammingErrorMatcherTests,
  runCanonicalRegexSsotTests
} from './helpers/t35-cutover-domain-outage-tests.mjs';

const WS_HEADERS = (wid) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

const TWO_WORKSPACES = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

function makePgError(message, code) {
  return Object.assign(new Error(message), { code });
}

async function captureConsoleWarn(fn) {
  const orig = console.warn;
  const messages = [];
  console.warn = (...args) => { messages.push(args.map((a) => String(a)).join(' ')); };
  try {
    const result = await fn();
    return { result, messages };
  } finally {
    console.warn = orig;
  }
}

describe('P1-04: Zero-Oracle Workspace Ownership Gate on Domain Enrichment Routes', () => {
  it('blocks unowned single & mixed-batch domains with 404 before domain_facts or outbound HTTP', async () => {
    const ownedByWs = new Map([[1, new Set(['ws1-owned.com'])], [2, new Set(['ws2-owned.com'])]]);
    const sql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES;
      if (/\bAS allowed\b/i.test(q)) {
        const wid = vals.find((v) => v === 1 || v === 2);
        const dom = vals.find((v) => typeof v === 'string' && v.includes('.') && !v.startsWith('www.'));
        return [{ allowed: Boolean(ownedByWs.get(wid)?.has(dom)) }];
      }
      if (q.includes('WITH requested AS') && q.includes('SELECT r.domain FROM requested r')) {
        const requested = Array.isArray(vals[0]) ? vals[0] : [];
        const wid = vals.find((v) => v === 1 || v === 2);
        const set = ownedByWs.get(wid) || new Set();
        return requested.filter((d) => set.has(d)).map((d) => ({ domain: d }));
      }
      if (q.includes('FROM domain_facts')) {
        return [{
          domain: 'ws1-owned.com',
          registered_at: '2020-01-01T00:00:00.000Z',
          lookup_status: 'resolved',
          age_status: 'resolved',
          age_days: 2000,
          age_years: 5.5,
          current_ad_network: 'mediavine',
          ad_network: 'mediavine',
          ads_txt_status: 'resolved',
          checked_at: new Date().toISOString()
        }];
      }
      return [];
    });

    let outboundCount = 0;
    const app = makeTestApp({ sql });
    try {
      await withMockedGlobalFetch(async () => {
        outboundCount++;
        return new Response('should never be called', { status: 200 });
      }, async () => {
        for (const ep of ['/api/domains/enrich-age', '/api/domains/enrich-ads']) {
          sql.calls.length = 0;
          const r404 = await app.inject({
            method: 'POST', url: ep, headers: WS_HEADERS(2),
            payload: JSON.stringify({ domain: 'ws1-owned.com' })
          });
          assert.equal(r404.statusCode, 404, `${ep} must reject foreign single domain with 404`);
          assert.equal(r404.json().error, 'NOT_FOUND');
          assert.equal(sql.calls.some((c) => /domain_facts/i.test(c.sql)), false, `${ep} must not read domain_facts on 404`);

          sql.calls.length = 0;
          const rMixed = await app.inject({
            method: 'POST', url: ep, headers: WS_HEADERS(1),
            payload: JSON.stringify({ domains: ['ws1-owned.com', 'ws2-owned.com'] })
          });
          assert.equal(rMixed.statusCode, 404, `${ep} must reject mixed-workspace batch with 404`);
          assert.equal(rMixed.json().message.includes('ws2-owned.com'), false, '404 must not leak which domain failed');
          assert.equal(sql.calls.some((c) => /domain_facts/i.test(c.sql)), false, `${ep} must not read domain_facts on batch 404`);

          const rBadBatch = await app.inject({
            method: 'POST', url: ep, headers: WS_HEADERS(1),
            payload: JSON.stringify({ domains: ['ws1-owned.com', 'uploaded by user'] })
          });
          assert.equal(rBadBatch.statusCode, 400, `${ep} must reject organic vault in batch with 400`);

          const rIntBatch = await app.inject({
            method: 'POST', url: ep, headers: WS_HEADERS(1),
            payload: JSON.stringify({ domains: ['ws1-owned.com', 'pinterest.com'] })
          });
          assert.equal(rIntBatch.statusCode, 400, `${ep} must reject internal domain in batch with 400`);

          const r200Single = await app.inject({
            method: 'POST', url: ep, headers: WS_HEADERS(1),
            payload: JSON.stringify({ domain: 'www.WS1-OWNED.com' })
          });
          assert.equal(r200Single.statusCode, 200, `${ep} must allow owned single domain`);

          const r200Batch = await app.inject({
            method: 'POST', url: ep, headers: WS_HEADERS(1),
            payload: JSON.stringify({ domains: ['ws1-owned.com', 'www.WS1-OWNED.com'] })
          });
          assert.equal(r200Batch.statusCode, 200, `${ep} must deduplicate and allow owned batch`);
          assert.equal(r200Batch.json().enriched, 1);
        }
      });
      assert.equal(outboundCount, 0, 'Must perform zero outbound HTTP calls for unowned or cached domains');
    } finally {
      await app.close();
    }
  });

  it('scopes domainFactsEligibleCteSql to workspaceId when passed while preserving global fleet sweep CTE', async () => {
    const sql = createMockSql(() => []);
    const wsFrag = domainFactsEligibleCteSql(sql, 'example.com', { workspaceId: 2 });
    assert.ok(wsFrag.values.includes(2));
    assert.equal(/\bFROM domain_facts\b/i.test(wsFrag.text), false, 'Workspace-scoped eligible CTE must not trust shared domain_facts');

    const globalFrag = domainFactsEligibleCteSql(sql, 'example.com');
    assert.ok(/\bFROM domain_facts\b/i.test(globalFrag.text), 'Global fleet eligible CTE must remain intact');

    const failClosed = await queryAllowedDomainsInWorkspace(sql, ['example.com'], 0);
    assert.equal(failClosed.size, 0);
    assert.equal(sql.calls.length, 0);
  });
});

describe('P1-07: Trends PG DB-Error Rethrow & Zero-Cookie Isolation', () => {
  it('propagates PG errors from trends_cache in trends endpoints while making 0 workspace_settings or workspace_keywords reads', async () => {
    const dbDownErr = makePgError('connect ECONNREFUSED 127.0.0.1:5432', 'ECONNREFUSED');
    const schemaErr = makePgError('relation "trends_cache" does not exist', '42P01');

    const popSql = createMockSql((q) => {
      if (q.includes('FROM trends_cache')) throw dbDownErr;
      return [];
    });
    await assert.rejects(
      () => fetchPinterestTrendsPopularPins(popSql, 'boho decor', 'US', false, { workspaceId: 1 }),
      (err) => err.code === 'ECONNREFUSED'
    );
    assert.equal(popSql.calls.some((c) => /workspace_settings|workspace_keywords/i.test(c.sql)), false);

    const refreshSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES;
      if (q.includes('FROM trends_cache') || q.includes('INSERT INTO trends_cache')) throw schemaErr;
      return [];
    });
    const app1 = makeTestApp({ sql: refreshSql });
    try {
      await withMockedGlobalFetch(
        async () => new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } }),
        async () => {
          const res = await app1.inject({
            method: 'POST', url: '/api/keywords/trends/refresh', headers: WS_HEADERS(1),
            payload: JSON.stringify({ term: 'cozy decor', country: 'US' })
          });
          assert.equal(res.statusCode, 500, 'Fatal PG schema error in POST /api/keywords/trends/refresh must not be swallowed');
          assert.equal(refreshSql.calls.some((c) => /workspace_settings|popular_pins/i.test(c.sql)), false);
        }
      );
    } finally {
      await app1.close();
    }

    const getPopErrSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES;
      if (q.includes('FROM trends_cache') && (q.includes("'term_images'") || vals[0] === 'term_images')) throw dbDownErr;
      if (q.includes('FROM trends_cache')) {
        return [{ payload: { success: true, term: 'cozy decor', counts_52_weeks: [50, 60], collage_images: [] }, updated_at: new Date(), expires_at: new Date(Date.now() + 60000) }];
      }
      return [];
    });
    const app2 = makeTestApp({ sql: getPopErrSql });
    try {
      await withMockedGlobalFetch(
        async () => new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }),
        async () => {
          const rPop = await app2.inject({
            method: 'GET', url: '/api/keywords/trends/popular-pins?term=cozy+decor&country=US', headers: WS_HEADERS(1)
          });
          assert.equal(rPop.statusCode, 503, 'Transient PG error on term_images cache read must surface as 503 DB_UNAVAILABLE');
          assert.equal(rPop.json().error, 'DB_UNAVAILABLE');

          const rTrends = await app2.inject({
            method: 'GET', url: '/api/keywords/trends?term=cozy+decor&country=US', headers: WS_HEADERS(1)
          });
          assert.equal(rTrends.statusCode, 503, 'Transient PG error on fallback popular-pins read in GET /api/keywords/trends must surface as 503');
          assert.equal(getPopErrSql.calls.some((c) => /workspace_settings|workspace_keywords/i.test(c.sql)), false);
        }
      );
    } finally {
      await app2.close();
    }
  });
});

describe('P2-01: assertKeywordsInWorkspace Fail-Closed Parity', () => {
  it('rejects invalid workspaceId and non-integer/coerced keywordIds with 400 and unowned IDs with 404', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('BOOL_OR(wid =')) return [{ owned: true, other_workspace_count: 0 }];
      if (q.includes('SELECT DISTINCT kfi.keyword_id')) return [{ keyword_id: 10 }, { keyword_id: 20 }];
      return [];
    });

    for (const badWid of [0, -5, 'bad', null, undefined, true, [1], 1.5, '']) {
      await assert.rejects(() => assertKeywordsInWorkspace(sql, [10], badWid), (e) => e.status === 400, `workspaceId=${String(badWid)} must throw 400`);
      await assert.rejects(() => assertKeywordsInWorkspace(sql, [], badWid), (e) => e.status === 400, `empty list + bad workspaceId=${String(badWid)} must throw 400`);
      await assert.rejects(() => assertKeywordInWorkspace(sql, 10, badWid), (e) => e.status === 400);
    }

    for (const badKid of [true, false, [1], 1.5, 0, -2, 'abc', null, undefined, '']) {
      await assert.rejects(() => assertKeywordsInWorkspace(sql, [badKid], 2), (e) => e.status === 400, `keywordId=${String(badKid)} must throw 400`);
      await assert.rejects(() => assertKeywordInWorkspace(sql, badKid, 2), (e) => e.status === 400);
    }

    assert.equal(sql.calls.length, 0, 'All 400 validations must reject before hitting SQL');
    const okBatch = await assertKeywordsInWorkspace(sql, [10, '20'], 2);
    assert.deepEqual(okBatch.map((r) => r.keyword_id), [10, 20]);
    await assert.rejects(() => assertKeywordsInWorkspace(sql, [10, 99], 2), (e) => e.status === 404);
  });
});

describe('P2-02: getAppSettings & serp-crawler Partial-Preload Fix', () => {
  it('loads persisted workspace_settings when resolvedCookie is pre-passed without selecting pinterest_cookie_enc', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('FROM workspace_settings')) {
        return [{
          workspace_id: 2,
          default_serp_top_n: 60,
          auto_track_serp_creators: false,
          default_newborn_cadence_days: 14,
          max_pin_age_days: 45,
          min_repin_count: 55,
          min_save_count: 10,
          execution_mode: 'direct',
          pin_graph_rules: { min_saves: 99 },
          has_cookie: true
        }];
      }
      return [];
    });

    const preCookie = { workspaceId: 2, rawCookie: '_auth=1; _pinterest_sess=abc123456789', hasCookie: true, decryptFailed: false };
    const settings = await getAppSettings(sql, { workspaceId: 2, resolvedCookie: preCookie });
    assert.equal(settings.default_serp_top_n, 60);
    assert.equal(settings.auto_track_serp_creators, false);
    assert.equal(settings.default_newborn_cadence_days, 14);
    assert.equal(settings.execution_mode, 'direct');
    assert.equal(settings.has_pinterest_cookie, true);
    assert.equal(sql.calls.length, 1);
    assert.equal(/\bpinterest_cookie_enc\b,\s*\n/i.test(sql.calls[0].sql), false, 'Must skip pinterest_cookie_enc when resolvedCookie is pre-passed');

    sql.calls.length = 0;
    const preWs = { default_serp_top_n: 40, auto_track_serp_creators: false, default_newborn_cadence_days: 7, execution_mode: 'fleet' };
    const cachedSettings = await getAppSettings(sql, { workspaceId: 2, wsSettings: preWs, resolvedCookie: preCookie });
    assert.equal(cachedSettings.default_serp_top_n, 40);
    assert.equal(sql.calls.length, 0, 'Must issue zero DB queries when both wsSettings and resolvedCookie are preloaded');
  });
});

describe('P2-03: server-routing-errors Campaign Room Whitelist & Dead Matcher Removal', () => {
  it('returns 405 on POST /campaigns/:id/promoted-ads & /promoted, and 404 on retired rooms & deleted /:username/pin/:pin_id', async () => {
    const app = makeTestApp({ sql: createMockSql(() => TWO_WORKSPACES) });
    try {
      for (const room of ['promoted-ads', 'promoted']) {
        const res = await app.inject({ method: 'POST', url: `/campaigns/42/${room}`, headers: WS_HEADERS(1) });
        assert.equal(res.statusCode, 405, `POST /campaigns/42/${room} must return 405`);
        assert.match(String(res.headers.allow || ''), /GET/);
      }
      const retiredRoom = await app.inject({ method: 'POST', url: '/campaigns/42/pulse', headers: WS_HEADERS(1) });
      assert.equal(retiredRoom.statusCode, 404);

      for (const deadPath of ['/chefuser/pin/123456789012', '/chefuser/pins/123456789012']) {
        const res = await app.inject({ method: 'POST', url: deadPath, headers: WS_HEADERS(1) });
        assert.equal(res.statusCode, 404, `Deleted route ${deadPath} must return 404`);
      }
    } finally {
      await app.close();
    }
  });
});

describe('P2-07: Keyword/Trends Helper Error Hygiene', () => {
  it('rethrows PG syntax/constraint errors and emits secret-redacted console.warn on transient cache failures', async () => {
    const syntaxErr = makePgError('syntax error at or near "FROM"', '42601');
    const transientErr = new Error('timeout connecting to postgres://admin:supersecret@db.internal:5432/pae');

    const syntaxSql = createMockSql(() => { throw syntaxErr; });
    const transientSql = createMockSql(() => { throw transientErr; });

    await assert.rejects(() => getTrendsCacheEntry(syntaxSql, { cacheKind: 'term_trends', filterKey: 'pasta' }), (e) => e.code === '42601');
    await assert.rejects(() => setTrendsCacheEntry(syntaxSql, { cacheKind: 'term_trends', filterKey: 'pasta', payload: {} }), (e) => e.code === '42601');
    await assert.rejects(() => purgeExpiredTrendsCache(transientSql), /timeout connecting/);

    const { result: miss, messages: readWarns } = await captureConsoleWarn(() =>
      getTrendsCacheEntry(transientSql, { cacheKind: 'term_trends', filterKey: 'pasta' })
    );
    assert.equal(miss.hit, false);
    assert.equal(readWarns.length, 1);
    assert.equal(readWarns[0].includes('supersecret'), false, 'Warning must redact secrets');

    await assert.rejects(() => invalidateCachedVisualSearchMatches(syntaxSql, '123456789012', 1), (e) => e.code === '42601');
    const { messages: visWarns } = await captureConsoleWarn(() =>
      invalidateCachedVisualSearchMatches(transientSql, '123456789012', 1)
    );
    assert.equal(visWarns.length, 1);
    assert.equal(visWarns[0].includes('supersecret'), false);

    await assert.rejects(() => fetchFolderExistingPinCount(transientSql, { folderId: 5, workspaceId: 1 }), /timeout connecting/);
    await assert.rejects(() => fetchKeywordExistingPinCount(transientSql, { keywordId: 7, workspaceId: 1 }), /timeout connecting/);

    clearInterestVolumeCaches();
    await withMockedGlobalFetch(
      async () => new Response(JSON.stringify({ resource_response: { data: {} } }), { status: 404 }),
      async () => {
        await assert.rejects(
          () => ensureKeywordTaxonomySynced(syntaxSql, { keywordId: 9, keyword: 'syntax-probe-kw', force: true }),
          (e) => e.code === '42601'
        );
      }
    );

    clearInterestVolumeCaches();
    await withMockedGlobalFetch(
      async () => new Response(JSON.stringify({
        resource_response: {
          data: {
            id: '9123456', key: 'boho living', url_name: 'boho-living', internal_search_count: 5000,
            seo_breadcrumbs: ['Home'], seo_related_interests: [{ name: 'boho rug', id: '9123457' }], ideas_pivots: []
          }
        }
      }), { status: 200 }),
      async () => {
        await assert.rejects(
          () => fetchPinterestInterestVolume('boho living', { sql: syntaxSql, workspaceId: 1, force: true }),
          (e) => e.code === '42601'
        );
      }
    );

    // serp-crawler soft-block UPDATE must propagate DB error & still run finally lease release
    let leaseReleased = false;
    const serpSql = createMockSql((q) => {
      if (q.includes('FROM tracked_keywords tk')) {
        return [{ id: 88, keyword: 'softblock test', target_pin_count: 25, has_any_campaign_folder: false }];
      }
      if (q.includes('INSERT INTO workspace_keywords')) return [{ id: 88 }];
      if (q.includes('FROM workspace_settings')) return [{ workspace_id: 1, default_serp_top_n: 25 }];
      if (q.includes("SET last_crawl_status = 'soft_blocked'")) throw syntaxErr;
      if (q.includes('SET crawl_lease_token = NULL')) {
        leaseReleased = true;
        return [];
      }
      return [];
    });
    await withMockedGlobalFetch(
      async () => new Response(JSON.stringify({ resource_response: { data: { results: [] } } }), { status: 200 }),
      async () => {
        await assert.rejects(
          () => crawlKeywordSERP(serpSql, 88, { workspaceId: 1, force: true, skip_guest_pass: true, cookie: '' }),
          (e) => e.code === '42601'
        );
      }
    );
    assert.equal(leaseReleased, true, 'finally block must still release lease if soft-block UPDATE throws');
  });
});

describe('P2-08: Canonical IMAGE_SIG_RE & PINTEREST_INTERNAL_* Regex SSOT', () => {
  it('shares canonical IMAGE_SIG_RE and PINTEREST_INTERNAL_* across keywords, pulse, and search modules', async () => {
    await runCanonicalRegexSsotTests();
  });
});

describe('Round-1 Verifier Closure: Batch Outage 503, Workspace Eligible CTE & sqlState Matcher', () => {
  it('propagates 57P01 as 503 with 0 outbound fetches, forwards workspaceId to eligible CTE, and redacts warnings', async () => {
    await runDomainBatchOutageAndWorkspaceScopeTests();
  });

  it('detects sqlState and wrapped PG programming errors in isPgProgrammingError without catching 429/422', async () => {
    await runPgProgrammingErrorMatcherTests();
  });
});
