/**
 * tests/45-phase4-s2a-taxonomy-spine-settings.test.mjs
 *
 * PAE V6 Phase 4 Session 2A — Workstream 1 Behavioral Suite (< 445 LOC, 0 node:fs):
 * 1. Cross-Layer Interest-Term Slugifier (`src/domain/interest-slug.mjs` <-> `PAE.slugifyInterestTerm` <-> PG16 SQL)
 * 2. Permanent `'interest_taxonomy'` Dictionary Storage in `trends_cache` + Strict Anti-Poisoning
 * 3. Zero-Cookie `POST https://trends.pinterest.com/term_images/` CSRF Transport & Breaker Exemption
 * 4. Workspace Default Taxonomy Refresh Cadence (Zero-DDL), Wire Locks, Schemas & `/settings` UI Audit
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { slugifyInterestTerm, interestSlugPgExprSql } from '../src/domain/interest-slug.mjs';
import { enforceCookieZoneHeaders } from '../src/core/pinterest/client-transport.mjs';
import { pinterestFetch, globalTrendsCircuitBreaker, CircuitBreakerOpenError } from '../src/core/pinterest/client.mjs';
import { clearTrendsTermImagesCache, fetchTrendsTermImages } from '../src/core/pinterest/trends-client.mjs';
import {
  INTEREST_TAXONOMY_CACHE_KIND, getTrendsCacheEntry, setTrendsCacheEntry, purgeExpiredTrendsCache, isInterestTaxonomyFresh,
  getInterestTaxonomyCacheEntry, getInterestTaxonomyCacheEntries, setInterestTaxonomyCacheEntry
} from '../src/modules/keywords/trends-cache.mjs';
import {
  clearInterestVolumeCachesForTest, fetchPinterestInterestTaxonomyOutcome,
  fetchPinterestInterestVolume
} from '../src/modules/keywords/trends-interest.mjs';
import { fetchKeywordRelatedInterestsWith, clearRelatedInterestsCache } from '../src/modules/keywords/trends-related-interests.mjs';
import { ensureKeywordTaxonomySynced } from '../src/modules/keywords/taxonomy-service.mjs';
import { runTelemetryRetentionPruner } from '../scripts/lib/retention-pruner.mjs';
import { DEFAULT_WORKSPACE_SETTINGS, VALID_TAXONOMY_REFRESH_DAYS, normalizeTaxonomyRefreshDays } from '../src/modules/workspaces/context.mjs';
import { WATCHLIST_GET_200_SCHEMA } from '../src/routes/schemas/hot-responses.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('45A. Cross-Layer Deterministic Interest-Term Slugifier (Node <-> Shell <-> PG16)', () => {
  it('enforces 1:1 slug parity across L0, browser PAE shell, and Alpine-safe PG16 SQL expression', () => {
    const shellRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: 'window.__noopSlug45 = () => ({});',
      factoryExpr: 'window.__noopSlug45()',
      pathname: '/keywords'
    });
    const browserSlugify = shellRig.win.PAE.slugifyInterestTerm;
    assert.equal(typeof browserSlugify, 'function');
    assert.equal(shellRig.win.PAEFormatters.slugifyInterestTerm, browserSlugify);

    const cases = [
      ["Mother's Day", 'mothers-day'], ['Mother\u2019s Day', 'mothers-day'], ['Mother\u2018s Day', 'mothers-day'],
      ['Mother\u201Bs Day', 'mothers-day'], ['Mother\u02BCs Day', 'mothers-day'], ['Mother`s Day', 'mothers-day'],
      ['Mother\u00B4s Day', 'mothers-day'], ['Mother&#39;s &amp; Father&rsquo;s Day', 'mothers-fathers-day'],
      ['Mother&#x27;s Day', 'mothers-day'], ['Mother&apos;s Day', 'mothers-day'], ['Mother&amp;apos;s Day', 'mother-apos-s-day'],
      ['Caf\u00e9 D\u00e9cor', 'cafe-decor'], ['CAF\u00c9 D\u00c9COR', 'cafe-decor'], ['Cr\u00e8me Br\u00fbl\u00e9e', 'creme-brulee'],
      ['food & drink', 'food-drink'], ['food &amp; drink', 'food-drink'], ['Boho Living Room!', 'boho-living-room'],
      ['  ---Air__Fryer  2026---  ', 'air-fryer-2026'], ['', ''], [null, ''], [undefined, ''], [{ toString: 1 }, ''], ['!!!', ''], ["'''", '']
    ];
    for (const [input, expected] of cases) {
      assert.equal(slugifyInterestTerm(input), expected, `L0 slugify(${JSON.stringify(input)})`);
      assert.equal(browserSlugify(input), expected, `Browser slugify(${JSON.stringify(input)})`);
    }

    const mockSql = createMockSql(() => []);
    for (const frag of [interestSlugPgExprSql(mockSql, 'tk.keyword'), interestSlugPgExprSql(null, 'elem'), interestSlugPgExprSql(mockSql, mockSql`elem::text`)]) {
      assert.ok(frag.text.includes('normalize(') && frag.text.includes('NFKD'));
      assert.ok(frag.text.includes("U&'[\\0300-\\036f]+'"));
      assert.ok(frag.text.includes('translate(') && frag.text.includes("BTRIM(regexp_replace(") && frag.text.includes("'[^a-z0-9]+'"));
      assert.ok(frag.text.includes('regexp_matches(') && frag.text.includes("'(&(?:#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);)|([^&]+|&)'"), 'PG16 expr must decode entities in a single atomic regexp_matches pass');
      assert.ok(frag.text.includes("WHEN '&trade;' THEN U&'\\2122'") && frag.text.includes("WHEN '&apos;' THEN ''''"), 'PG16 expr must decode named entities including &trade; and &apos;');
      assert.ok(frag.text.indexOf("WHEN '&amp;' THEN '&'") < frag.text.lastIndexOf("U&'\\00B4'"), 'Single-pass entity decode must run before U&\\00B4 / NFKD');
      assert.equal(frag.text.includes('[[:alnum:]]'), false, 'PG16 expr must never rely on [[:alnum:]]');
      assert.equal(frag.text.includes('\\p{L}'), false, 'PG16 expr must never rely on \\p{L}');
    }
    for (const bad of ['', 'tk.keyword; DROP TABLE x', 'tk.keyword -- hi', 'x::jsonb', 'x /* c */']) {
      assert.throws(() => interestSlugPgExprSql(mockSql, bad), TypeError);
    }
  });
});

describe('45B. Dedicated pinterest_interest_taxonomy Storage, Freshness & Strict Anti-Poisoning', () => {
  it('stores mapped/unmapped taxonomy in pinterest_interest_taxonomy, rejects interest_taxonomy in trends_cache, and evaluates refreshDays objectively', async () => {
    assert.equal(INTEREST_TAXONOMY_CACHE_KIND, 'interest_taxonomy');
    await assert.rejects(() => getTrendsCacheEntry(async () => [], { cacheKind: 'interest_taxonomy', filterKey: 'foo' }), RangeError);
    await assert.rejects(() => setTrendsCacheEntry(async () => [], { cacheKind: 'interest_taxonomy', filterKey: 'foo', payload: {} }), RangeError);

    const nowMs = Date.parse('2026-12-09T12:00:00Z');
    assert.equal(isInterestTaxonomyFresh('2021-12-01T00:00:00Z', 0, { nowMs }), true, 'Manual (0) must never go stale');
    assert.equal(isInterestTaxonomyFresh('2026-12-03T12:00:01Z', 7, { nowMs }), true);
    assert.equal(isInterestTaxonomyFresh('2026-12-01T11:59:59Z', 7, { nowMs }), false);
    assert.equal(isInterestTaxonomyFresh('2026-12-01T11:59:59Z', 14, { nowMs }), true);
    assert.equal(isInterestTaxonomyFresh(null, 0, { nowMs }), false);

    const parseJsonb = (v) => {
      const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
      return typeof raw === 'string' ? JSON.parse(raw) : (raw ?? []);
    };
    const store = new Map();
    const sql = createMockSql((q, vals) => {
      if (/DELETE FROM trends_cache/i.test(q)) {
        assert.equal(/interest_taxonomy/i.test(q), false, 'trends_cache purge no longer needs interest_taxonomy filter');
        return [{ cache_kind: 'term_trends' }];
      }
      if (/DELETE FROM pinterest_interest_taxonomy/i.test(q)) {
        assert.match(q, /mapped\s*=\s*FALSE/i, 'Retention pruner must only delete unmapped taxonomy rows');
        return [{ slug: 'stale-unmapped' }];
      }
      if (/INSERT INTO pinterest_interest_taxonomy/i.test(q)) {
        assert.match(q, /INTERVAL '100 years'/i);
        assert.match(q, /INTERVAL '45 days'/i);
        const [cc, fk, mapped, interestId, name, urlName, canonicalUrl, searchVol, hasExplicitVol, rawBc, rawRel, rawPiv] = vals;
        store.set(`${cc}:${fk}`, {
          slug: fk, mapped: Boolean(mapped), interest_id: interestId, name, url_name: urlName,
          canonical_url: canonicalUrl, search_volume: searchVol, has_explicit_volume: Boolean(hasExplicitVol),
          breadcrumbs: parseJsonb(rawBc), related_interests: parseJsonb(rawRel), ideas_pivots: parseJsonb(rawPiv),
          updated_at: new Date(nowMs).toISOString(),
          expires_at: mapped ? '2126-12-09T12:00:00Z' : '2027-01-23T12:00:00Z'
        });
        return [];
      }
      if (/FROM pinterest_interest_taxonomy/i.test(q)) {
        assert.equal(/expires_at\s*>\s*NOW\(\)/i.test(q), false, 'pinterest_interest_taxonomy reads must NOT filter expires_at > NOW()');
        if (/slug = ANY/i.test(q)) return (vals[1] || []).map((k) => store.get(`${vals[0]}:${k}`)).filter(Boolean);
        const hit = store.get(`${vals[0]}:${vals[1]}`);
        return hit ? [hit] : [];
      }
      return [];
    });

    assert.equal(await purgeExpiredTrendsCache(sql), 1);
    const pruner = await runTelemetryRetentionPruner(sql);
    assert.equal(pruner.trends_cache, 1);
    assert.equal(pruner.pinterest_interest_taxonomy, 1);

    await setInterestTaxonomyCacheEntry(sql, "Mother's Day", { mapped: true, interest_id: '910001', name: "Mother's Day", search_volume: 120000 });
    await setInterestTaxonomyCacheEntry(sql, 'Unmapped Niche', { mapped: false, reason: 'http_404' });

    const single = await getInterestTaxonomyCacheEntry(sql, 'Mother\u2019s Day');
    assert.equal(single.hit, true);
    assert.equal(single.slug, 'mothers-day');
    assert.equal(single.payload.interest_id, '910001');

    const batch = await getInterestTaxonomyCacheEntries(sql, ["Mother's Day", 'Unmapped Niche', 'Missing Term']);
    assert.equal(batch.size, 2);
    assert.equal(batch.get('mothers-day')?.payload?.mapped, true);
    assert.equal(batch.get('unmapped-niche')?.payload?.mapped, false);
  });

  it('stores mapped & definitively unmapped terms while NEVER poisoning cache or overwriting stale rows on transient errors', async () => {
    clearInterestVolumeCachesForTest();
    const cacheRows = new Map();
    let cacheWrites = 0;
    let kwUpdates = 0;
    const parseJsonb = (v) => {
      const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
      return typeof raw === 'string' ? JSON.parse(raw) : (raw ?? []);
    };

    const sql = createMockSql((q, vals) => {
      if (/INSERT INTO pinterest_interest_taxonomy/i.test(q)) {
        cacheWrites++;
        const [cc, fk, mapped, interestId, name, urlName, canonicalUrl, searchVol, hasExplicitVol, rawBc, rawRel, rawPiv] = vals;
        cacheRows.set(`${cc}:${fk}`, {
          slug: fk, mapped: Boolean(mapped), interest_id: interestId, name, url_name: urlName,
          canonical_url: canonicalUrl, search_volume: searchVol, has_explicit_volume: Boolean(hasExplicitVol),
          breadcrumbs: parseJsonb(rawBc), related_interests: parseJsonb(rawRel), ideas_pivots: parseJsonb(rawPiv),
          updated_at: new Date().toISOString(),
          expires_at: mapped ? '2126-01-01T00:00:00Z' : '2027-01-23T00:00:00Z'
        });
        return [];
      }
      if (/FROM pinterest_interest_taxonomy/i.test(q)) {
        const hit = cacheRows.get(`${vals[0]}:${vals[1]}`);
        return hit ? [hit] : [];
      }
      if (/UPDATE tracked_keywords/i.test(q)) { kwUpdates++; return []; }
      return [];
    });

    let upstreamCalls = 0;
    const mappedFetch = async () => {
      upstreamCalls++;
      return okJson({
        resource_response: {
          data: {
            id: '955443322', key: "Mother's Day Gifts", name: "Mother's Day Gifts", url_name: 'mothers-day-gifts', internal_search_count: 840000,
            seo_breadcrumbs: [{ name: 'Holidays', id: '9001', url: '/ideas/holidays/9001/' }, { name: "Mother's Day", id: '9002', url: '/ideas/mothers-day/9002/' }],
            seo_related_interests: [{ name: 'diy gifts', key: 'diy gifts', id: '9003', url: '/ideas/diy-gifts/9003/' }],
            ideas_klp_pivots: [{ pivot_display_text: 'Homemade', pivot_full_name: 'homemade mothers day gifts', pivot_url: '/ideas/homemade-mothers-day-gifts/9004/' }]
          }
        }
      });
    };
    const syncMapped = await ensureKeywordTaxonomySynced(sql, { keywordId: 11, keyword: "Mother's Day Gifts", force: true, fetchImpl: mappedFetch });
    assert.equal(syncMapped.updated, true);
    assert.equal(syncMapped.interest_id, '955443322');
    assert.equal(cacheWrites, 1);

    const storedMapped = cacheRows.get('US:mothers-day-gifts');
    assert.equal(storedMapped.mapped, true);
    assert.equal(storedMapped.canonical_url, 'https://www.pinterest.com/ideas/mothers-day-gifts/955443322/');
    assert.equal(storedMapped.search_volume, 840000);
    assert.equal(storedMapped.breadcrumbs.length, 2);
    assert.equal(storedMapped.related_interests.length, 1);
    assert.equal(storedMapped.ideas_pivots.length, 1);
    const cachedEntry = await getInterestTaxonomyCacheEntry(sql, "Mother's Day Gifts");
    assert.equal(cachedEntry.payload.seo_breadcrumbs.length, 2);
    assert.equal(cachedEntry.payload.seo_breadcrumb_links.length, 2);

    const freshHit = await fetchPinterestInterestVolume('Mother\u2019s Day Gifts', { sql, refreshDays: 7, fetchImpl: mappedFetch });
    assert.equal(freshHit?.id, '955443322');
    assert.equal(freshHit?.cached, true);
    assert.equal(upstreamCalls, 1, 'Fresh cache hit must avoid upstream fetch');

    // Definitively unmapped: 404, 200 with id='0', 302 redirect to /search/
    const u404 = await ensureKeywordTaxonomySynced(sql, { keywordId: 12, keyword: 'Unmapped Term 404', force: true, fetchImpl: async () => new Response('Not Found', { status: 404 }) });
    assert.equal(u404.updated, false);
    assert.equal(u404.found, false);
    assert.equal(cacheRows.get('US:unmapped-term-404')?.mapped, false);

    const uZero = await fetchPinterestInterestTaxonomyOutcome('Zero Id Term', { sql, force: true, fetchImpl: async () => okJson({ resource_response: { data: { id: '0' } } }) });
    assert.equal(uZero.outcome, 'unmapped');
    assert.equal(cacheRows.get('US:zero-id-term')?.mapped, false);

    const uRedir = await fetchPinterestInterestTaxonomyOutcome('Redirect Search Term', {
      sql, force: true, fetchImpl: async () => new Response('', { status: 302, headers: { location: 'https://www.pinterest.com/search/pins/?q=redirect' } })
    });
    assert.equal(uRedir.outcome, 'unmapped');
    assert.equal(cacheRows.get('US:redirect-search-term')?.mapped, false);

    // Anti-poisoning: stale existing row survives ALL transient failures with ZERO writes
    const staleTs = '2026-01-01T00:00:00Z';
    const staleRow = {
      slug: 'mothers-day-gifts', mapped: true, interest_id: '955443322', name: "Mother's Day Gifts",
      search_volume: 840000, has_explicit_volume: true, breadcrumbs: [], related_interests: [], ideas_pivots: [],
      updated_at: staleTs, expires_at: '2126-01-01T00:00:00Z'
    };
    cacheRows.set('US:mothers-day-gifts', staleRow);
    const writesBefore = cacheWrites;
    const kwUpdatesBefore = kwUpdates;

    const transientFetchers = [
      async () => new Response('rate limit', { status: 429 }),
      async () => new Response('unauth', { status: 401 }),
      async () => new Response('forbidden', { status: 403 }),
      async () => new Response('server err', { status: 503 }),
      async () => new Response('<html>blocked</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      async () => { throw new DOMException('timed out', 'TimeoutError'); },
      async () => { throw new DOMException('aborted', 'AbortError'); },
      async () => { throw new TypeError('fetch failed'); },
      async () => { throw new CircuitBreakerOpenError('open', { host: 'www.pinterest.com' }); }
    ];
    for (const fetchImpl of transientFetchers) {
      const out = await ensureKeywordTaxonomySynced(sql, { keywordId: 11, keyword: "Mother's Day Gifts", refreshDays: 7, force: false, fetchImpl });
      assert.equal(out.updated, false);
      assert.equal(out.transient_error, true);
    }
    assert.equal(cacheWrites, writesBefore, 'Transient failures must perform ZERO cache writes');
    assert.equal(kwUpdates, kwUpdatesBefore, 'Transient failures must NOT overwrite tracked_keywords');
    assert.deepEqual(cacheRows.get('US:mothers-day-gifts'), staleRow);
    assert.equal(cacheRows.get('US:mothers-day-gifts')?.updated_at, staleTs);
  });
});

describe('45C. Zero-Cookie POST trends.pinterest.com/term_images/ CSRF Transport & 403 Breaker Exemption', () => {
  it('strips Vault cookies first, synthesizes random 32-hex CSRF pair strictly on Trends POST, and never trips breaker on term_images 403', async () => {
    const h1 = enforceCookieZoneHeaders(
      { Cookie: '_pinterest_sess=SECRET_VAULT; _auth=1', 'x-csrftoken': 'spoofed', origin: 'https://evil.example' },
      { zone: 'ZERO_COOKIE', cookie: '_pinterest_sess=ARG_LEAK', url: 'https://trends.pinterest.com/term_images/', method: 'POST' }
    );
    const h2 = enforceCookieZoneHeaders({ Cookie: '_pinterest_sess=SECRET_VAULT' }, { zone: 'ZERO_COOKIE', url: 'https://trends.pinterest.com/term_images/', method: 'POST' });
    assert.match(h1['X-CSRFToken'], /^[a-f0-9]{32}$/);
    assert.equal(h1['Cookie'], `csrftoken=${h1['X-CSRFToken']}`);
    assert.equal(h1['Origin'], 'https://trends.pinterest.com');
    assert.equal(h1['Referer'], 'https://trends.pinterest.com/');
    assert.equal(h1['Cookie'].includes('_pinterest_sess'), false);
    assert.notEqual(h1['X-CSRFToken'], h2['X-CSRFToken']);

    const getTrends = enforceCookieZoneHeaders({ Cookie: '_pinterest_sess=no', 'X-CSRFToken': 'no' }, { zone: 'ZERO_COOKIE', url: 'https://trends.pinterest.com/prefix_match/?query=pasta', method: 'GET' });
    assert.equal('Cookie' in getTrends || 'X-CSRFToken' in getTrends, false);
    const postWww = enforceCookieZoneHeaders({ Cookie: '_pinterest_sess=no', 'X-CSRFToken': 'no' }, { zone: 'ZERO_COOKIE', url: 'https://www.pinterest.com/resource/PinResource/get/', method: 'POST' });
    assert.equal('Cookie' in postWww || 'X-CSRFToken' in postWww, false);

    let probeReleased = 0;
    let failuresRecorded = 0;
    const spyBreaker = { host: 'trends.pinterest.com', isOpen: () => false, canExecute: () => true, recordSuccess() {}, recordFailure() { failuresRecorded++; }, releaseProbe() { probeReleased++; } };
    const captured = [];
    await withMockedGlobalFetch(async (url, init) => {
      captured.push({ url: String(url), headers: { ...(init?.headers || {}) } });
      return new Response('forbidden', { status: 403 });
    }, async () => {
      const res403 = await pinterestFetch('https://trends.pinterest.com/term_images/', {
        zone: 'AUTH_COOKIE', cookie: '_pinterest_sess=MUST_NOT_LEAK; _auth=1', method: 'POST',
        headers: { Cookie: '_pinterest_sess=SMUGGLED', 'x-csrftoken': 'smuggled' }, circuitBreaker: spyBreaker
      });
      assert.equal(res403.status, 403);
      assert.equal(failuresRecorded, 0, '403 on trends /term_images/ must NEVER trip trends circuit breaker');
      assert.equal(probeReleased, 1, '403 on trends /term_images/ must call releaseProbe()');

      const other403 = await pinterestFetch('https://trends.pinterest.com/prefix_match/?query=pasta', { zone: 'ZERO_COOKIE', method: 'GET', circuitBreaker: spyBreaker });
      assert.equal(other403.status, 403);
      assert.equal(failuresRecorded, 1);
    });

    assert.match(captured[0].headers['X-CSRFToken'], /^[a-f0-9]{32}$/);
    assert.equal(captured[0].headers['Cookie'], `csrftoken=${captured[0].headers['X-CSRFToken']}`);
    assert.equal(captured[0].headers['Cookie'].includes('MUST_NOT_LEAK'), false);
    assert.equal(captured[0].headers['Origin'], 'https://trends.pinterest.com');
    assert.equal(captured[0].headers['Referer'], 'https://trends.pinterest.com/');

    clearTrendsTermImagesCache();
    globalTrendsCircuitBreaker.reset();
    try {
      await withMockedGlobalFetch(async (_url, init) => {
        assert.match(init.headers['X-CSRFToken'], /^[a-f0-9]{32}$/);
        assert.equal(init.headers['Cookie'], `csrftoken=${init.headers['X-CSRFToken']}`);
        return okJson({ 'cozy kitchen': ['https://i.pinimg.com/236x/aa/bb/cc.jpg'] });
      }, async () => {
        assert.deepEqual(await fetchTrendsTermImages('cozy kitchen', 'US', { force: true }), ['https://i.pinimg.com/736x/aa/bb/cc.jpg']);
      });
      assert.equal(globalTrendsCircuitBreaker.isOpen(), false);
    } finally {
      globalTrendsCircuitBreaker.reset();
    }
  });
});

describe('45D. Default Taxonomy Refresh Cadence (Zero-DDL), Schema Locks & /settings UI Audit', () => {
  it('persists taxonomy_refresh_days in extraction_targets JSONB while locking wire keys & validating 400s', async () => {
    assert.deepEqual([...VALID_TAXONOMY_REFRESH_DAYS], [0, 7, 14, 30]);
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.default_taxonomy_refresh_days, 7);
    assert.equal(Object.keys(DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules).length, 8);
    assert.deepEqual(Object.keys(DEFAULT_WORKSPACE_SETTINGS.extraction_targets).sort(), ['boards', 'home_feed', 'idea_page', 'related_pins', 'search']);
    assert.equal(normalizeTaxonomyRefreshDays(0), 0);
    assert.equal(normalizeTaxonomyRefreshDays(14), 14);
    assert.throws(() => normalizeTaxonomyRefreshDays(5, 7, { strict: true }), (e) => e.status === 400);

    const wlProps = WATCHLIST_GET_200_SCHEMA.properties.items.items.properties;
    assert.deepEqual(wlProps.has_dossier, { type: ['boolean', 'null'] });
    assert.deepEqual(wlProps.has_domain_dossier, { type: ['boolean', 'null'] });

    let storedExt = { ...DEFAULT_WORKSPACE_SETTINGS.extraction_targets };
    const sql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) return [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
      if (q.includes('INSERT INTO workspace_settings')) {
        storedExt = typeof vals[11] === 'string' ? JSON.parse(vals[11]) : vals[11];
        return [{ ...DEFAULT_WORKSPACE_SETTINGS, workspace_id: 1, default_serp_top_n: vals[4], extraction_targets: storedExt, has_cookie: false, cookie_health: 'missing', updated_at: '2026-12-09T00:00:00Z' }];
      }
      if (q.includes('FROM workspace_settings')) {
        return [{ ...DEFAULT_WORKSPACE_SETTINGS, workspace_id: 1, extraction_targets: storedExt, has_cookie: false, cookie_health: 'missing', updated_at: '2026-12-09T00:00:00Z' }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const g0 = (await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: { 'x-api-key': TEST_API_KEY } })).json();
      assert.equal(g0.default_taxonomy_refresh_days, 7);
      assert.deepEqual(g0.valid_taxonomy_refresh_days, [0, 7, 14, 30]);
      assert.equal(g0.settings.default_taxonomy_refresh_days, 7);
      assert.equal('taxonomy_refresh_days' in g0.settings.extraction_targets, false);
      assert.equal(Object.keys(g0.settings.extraction_targets).length, 5);

      for (const days of [0, 14, 30]) {
        const p = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' }, payload: { default_taxonomy_refresh_days: days } });
        assert.equal(p.statusCode, 200);
        assert.equal(p.json().default_taxonomy_refresh_days, days);
        assert.equal(p.json().settings.default_taxonomy_refresh_days, days);
        assert.equal(storedExt.taxonomy_refresh_days, days);
        assert.equal('taxonomy_refresh_days' in p.json().settings.extraction_targets, false);
      }

      const partial = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' }, payload: { default_serp_top_n: 30 } });
      assert.equal(partial.statusCode, 200);
      assert.equal(partial.json().default_taxonomy_refresh_days, 30);
      assert.equal(storedExt.taxonomy_refresh_days, 30);

      for (const badVal of [5, 99, -1, 7.5, 'daily', null, true]) {
        const badRes = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' }, payload: { default_taxonomy_refresh_days: badVal } });
        assert.equal(badRes.statusCode, 400, `Invalid default_taxonomy_refresh_days=${JSON.stringify(badVal)} must return 400`);
      }
    } finally {
      await app.close();
    }
  });

  it('audits /settings UI: taxonomy selector, Zero-cookie 250/pg hint, boardPagesHint (/250), Graph Rules copy, aligned min/max & resetDefaults', async () => {
    const html = getSettingsPageHtml();
    assert.ok(html.includes('Default Taxonomy Refresh Cadence') && html.includes('form.default_taxonomy_refresh_days'));
    assert.ok(html.includes('Zero-cookie 250/pg') && !html.includes('Guest 50 (Pidgets)'));
    assert.ok(html.includes('Qualification thresholds for on-demand Related Pins extraction') && html.includes('Campaign seeding') && html.includes('Watchlist Pin sweeps'));
    for (const id of ['set-min-repins', 'set-min-saves', 'pg-min-saves', 'pg-min-repins']) {
      assert.match(html, new RegExp(`id="${id}"[^>]*min="0"[^>]*max="10000000"`));
    }

    const cmdCode = getClientJsAsset('command-palette').code;
    const settingsCode = getClientJsAsset('settings').code;
    const patches = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode, studioCode: settingsCode, factoryExpr: 'window.settingsApp()', pathname: '/settings',
      fetchImpl: async (url, opts = {}) => {
        const m = String(opts.method || 'GET').toUpperCase();
        if (String(url) === '/api/workspaces/settings' && m === 'GET') return okJson({ success: true, workspace_id: 1, default_taxonomy_refresh_days: 0, settings: { default_taxonomy_refresh_days: 0 } });
        if (String(url) === '/api/workspaces/settings' && m === 'PATCH') {
          const body = JSON.parse(opts.body);
          patches.push(body);
          return okJson({ success: true, workspace_id: 1, default_taxonomy_refresh_days: body.default_taxonomy_refresh_days, settings: body });
        }
        return okJson({ success: true, workspaces: [{ id: 1, name: 'Default', is_default: true }] });
      }
    });

    const vm = rig.appInstance;
    assert.equal(vm.form.default_taxonomy_refresh_days, 7);
    assert.equal(vm.formatTaxonomyRefresh(0), 'Manual');
    assert.equal(vm.formatTaxonomyRefresh(14), 'Every 14d');
    vm.form.extraction_targets.boards.target_pins_per_board = 250;
    assert.equal(vm.boardPagesHint(), '~1 pg');
    vm.form.extraction_targets.boards.target_pins_per_board = 251;
    assert.equal(vm.boardPagesHint(), '~2 pgs');

    await vm.loadAll();
    assert.equal(vm.form.default_taxonomy_refresh_days, 0);
    vm.form.default_taxonomy_refresh_days = 14;
    await vm.saveSettings();
    assert.equal(patches[0].default_taxonomy_refresh_days, 14);
    vm.resetDefaults();
    assert.equal(vm.form.default_taxonomy_refresh_days, 7);

    const auditRig = instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode, studioCode: settingsCode, factoryExpr: 'window.settingsApp()', pathname: '/settings' });
    assertAlpineTemplateBindings({ html, appInstance: auditRig.appInstance, win: auditRig.win, doc: auditRig.doc, storage: auditRig.storage, extraScopes: [auditRig.wsSwitcherApp, auditRig.cmdPaletteApp], label: 'settings-ui (phase4-s2a)' });
  });

  it('forwards sql, refreshDays & persistExpansions:false through related-interests fan-out and pin annotations-intel', async () => {
    clearRelatedInterestsCache();
    const relOptsSeen = [];
    const relSql = createMockSql(() => []);
    await fetchKeywordRelatedInterestsWith(async (term, opts) => {
      relOptsSeen.push({ term, sql: opts?.sql, refreshDays: opts?.refreshDays, skipCacheWrite: opts?.skipCacheWrite, persistExpansions: opts?.persistExpansions });
      return { success: true, id: '9101', key: term, url_name: 'keto-lunch', internal_search_count: 50000, seo_breadcrumbs: ['Food'], seo_related_objects: term === 'keto lunch' ? [{ name: 'keto snacks', id: '9102' }] : [], ideas_pivots: [] };
    }, 'keto lunch', 'related', { sql: relSql, refreshDays: 14, skipCacheWrite: true, force: true });
    assert.equal(relOptsSeen.length, 2);
    for (const c of relOptsSeen) {
      assert.deepEqual([c.sql === relSql, c.refreshDays, c.skipCacheWrite, c.persistExpansions], [true, 14, true, false]);
    }
  });
});
