/**
 * tests/245-pr06-redteam-remediation.test.mjs
 *
 * PR-06 Red-Team Remediation Regression Suite (`<= 490 NL`, 0 `node:fs` reads, 0 public IPs):
 *   - 245.1 (P0-1): `post-crawl-fanout.mjs` real Node child subprocess + in-process proof that
 *     `coalesceWindowMs: 120_000` with slow prong-2 `trends_cache` SELECT and prong-1 fatal PG
 *     `42P01` propagates cleanly to caller `try/catch` with `0` unhandled rejections (`exit 0`).
 *   - 245.2 (P1-3): `POST /api/urls/batch-global-saves` (`urls-global-saves.mjs`) propagates
 *     fatal PG `42703` instead of returning HTTP 200 with fallback `0`s while transient errors degrade.
 *   - 245.3 (P1-3): `fetchPinterestTrends` (`trends-service.mjs`) propagates fatal PG `42703`
 *     from both `fetchPinterestInterestVolume` and `fetchPinterestTrendsCollage` while transient errors degrade.
 *   - 245.4 (P1-3): `fetchKeywordRelatedInterestsWith` (`trends-related-interests.mjs`) propagates
 *     fatal PG `42703` from both `relatedPromises` and `additionPromises` while transient errors degrade.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { executePostCrawlFanout, _resetFanoutBurstWindowForTest } from '../src/modules/fanout/post-crawl-fanout.mjs';
import { fetchPinterestTrends } from '../src/modules/keywords/trends-service.mjs';
import { clearInterestVolumeCachesForTest } from '../src/modules/keywords/trends-interest.mjs';
import {
  clearRelatedInterestsCache,
  fetchKeywordRelatedInterestsWith
} from '../src/modules/keywords/trends-related-interests.mjs';
import { _resetBatchGlobalSavesRateLimitForTest } from '../src/routes/urls-global-saves-policy.mjs';
import { trendsCache } from '../src/lib/cache-registry.mjs';
import {
  createMockSql,
  makeTestApp,
  makeWsHeaders,
  okJson,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const FATAL_CODES = ['42P01', '42703', '23505', '22P02'];

function makePgErr(code, msg = `PG error ${code}`) {
  return Object.assign(new Error(msg), { code });
}

describe('245.1 P0-1 — post-crawl-fanout zero ERR_UNHANDLED_REJECTION under coalesceWindowMs=120_000', () => {
  it('propagates fatal PG 42P01 cleanly to caller try/catch in a real Node subprocess (exit 0, 0 unhandled rejections)', () => {
    const fanoutUrl = pathToFileURL(path.resolve(process.cwd(), 'src/modules/fanout/post-crawl-fanout.mjs')).href;
    const childScript = `
      import { executePostCrawlFanout, _resetFanoutBurstWindowForTest } from ${JSON.stringify(fanoutUrl)};
      _resetFanoutBurstWindowForTest();
      let trendsReads = 0;
      const slowSql = async (strings, ...vals) => {
        const q = Array.isArray(strings) ? strings.join(' ') : String(strings);
        if (/FROM\\s+trends_cache/i.test(q)) {
          trendsReads += 1;
          if (trendsReads === 2) await new Promise((r) => setTimeout(r, 40));
          return [];
        }
        return [];
      };
      let caught = null;
      try {
        await executePostCrawlFanout({
          sql: slowSql,
          env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'o/r' },
          workspaceId: 1,
          source: 'serp_crawler',
          coalesceWindowMs: 120_000,
          probes: {
            creators: async () => { throw Object.assign(new Error('relation "creators_missing" does not exist'), { code: '42P01' }); },
            domains: async () => ({ due: 0 }),
            taxonomy: async () => ({ due: 0 })
          }
        });
      } catch (err) {
        caught = err;
      }
      await new Promise((r) => setTimeout(r, 60));
      if (!caught || caught.code !== '42P01') {
        console.error('Expected 42P01, got:', caught);
        process.exit(2);
      }
      console.log(JSON.stringify({ ok: true, code: caught.code, trendsReads }));
    `;

    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.code, '42P01');
    assert.ok(parsed.trendsReads >= 2, 'Prong-2 trends_cache coalesce SELECT must have executed');
  });

  it('produces 0 unhandledRejection events across all fatal SQLSTATEs and preserves transient degradation under coalesceWindowMs=120_000', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      for (const code of FATAL_CODES) {
        _resetFanoutBurstWindowForTest();
        let trendsReads = 0;
        const slowSql = createMockSql(async (q) => {
          if (/FROM\s+trends_cache/i.test(q)) {
            trendsReads += 1;
            if (trendsReads === 2) await new Promise((r) => setTimeout(r, 20));
          }
          return [];
        });
        await assert.rejects(
          () => executePostCrawlFanout({
            sql: slowSql,
            env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'o/r' },
            workspaceId: 1,
            source: 'serp_crawler',
            coalesceWindowMs: 120_000,
            probes: {
              creators: async () => { throw makePgErr(code); },
              domains: async () => ({ due: 0 }),
              taxonomy: async () => ({ due: 0 })
            }
          }),
          (err) => err?.code === code
        );
      }

      // Transient non-fatal probe error still degrades gracefully with 0 unhandled rejections
      _resetFanoutBurstWindowForTest();
      const transientRes = await executePostCrawlFanout({
        sql: createMockSql(async () => []),
        env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'o/r' },
        workspaceId: 1,
        source: 'serp_crawler',
        coalesceWindowMs: 120_000,
        probes: {
          creators: async () => { throw makePgErr('57P01', 'admin shutdown'); },
          domains: async () => ({ due: 0 }),
          taxonomy: async () => ({ due: 0 })
        }
      });
      assert.equal(transientRes.success, true);
      assert.equal(transientRes.dispatched.creators.dispatched, false);
      assert.ok(transientRes.dispatched.creators.error);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(unhandled.length, 0, `Expected 0 unhandledRejection events, got ${unhandled.length}`);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('245.2 P1-3 — POST /api/urls/batch-global-saves fatal PG propagation', () => {
  it('rethrows SQLSTATE 42703 (HTTP 500) instead of returning 200/0 while transient failures degrade to 200/0', async () => {
    _resetBatchGlobalSavesRateLimitForTest();
    const fatalSql = createMockSql((q) => {
      if (/WITH\s+pfx\s+AS/i.test(q)) {
        throw makePgErr('42703', 'column ump.missing_col does not exist');
      }
      return [];
    });
    const fatalApp = makeTestApp({ sql: fatalSql });
    try {
      const res = await fatalApp.inject({
        method: 'POST',
        url: '/api/urls/batch-global-saves',
        headers: makeWsHeaders(1),
        payload: { urls: ['https://example.com/redteam-fatal-article'] }
      });
      assert.equal(res.statusCode, 500, `Fatal PG 42703 must fail closed with 500, got ${res.statusCode}: ${res.body}`);
    } finally {
      await fatalApp.close();
    }

    _resetBatchGlobalSavesRateLimitForTest();
    const transientSql = createMockSql((q) => {
      if (/WITH\s+pfx\s+AS/i.test(q)) {
        throw makePgErr('57P01', 'terminating connection');
      }
      return [];
    });
    const transientApp = makeTestApp({ sql: transientSql });
    try {
      await withMockedGlobalFetch(
        async () => new Response('upstream unavailable', { status: 503 }),
        async () => {
          const res = await transientApp.inject({
            method: 'POST',
            url: '/api/urls/batch-global-saves',
            headers: makeWsHeaders(1),
            payload: { urls: ['https://example.com/redteam-transient-article'] }
          });
          assert.equal(res.statusCode, 200);
          const body = res.json();
          assert.equal(body.results['https://example.com/redteam-transient-article'], 0);
        }
      );
    } finally {
      await transientApp.close();
    }
  });
});

describe('245.3 P1-3 — fetchPinterestTrends Promise.allSettled fatal PG propagation', () => {
  it('propagates SQLSTATE 42703 from interest volume and collage SQL queries while transient failures still degrade', async () => {
    const emptyUpstreamFetch = async () => okJson([]);

    // 1. Fatal 42703 inside fetchPinterestInterestVolume (pinterest_interest_taxonomy read)
    trendsCache.clear();
    clearInterestVolumeCachesForTest();
    const interestFatalSql = createMockSql((q) => {
      if (/FROM\s+pinterest_interest_taxonomy/i.test(q)) {
        throw makePgErr('42703', 'column "missing_tax_col" does not exist');
      }
      return [];
    });
    await withMockedGlobalFetch(emptyUpstreamFetch, async () => {
      await assert.rejects(
        () => fetchPinterestTrends('redteam autumn wreaths', 'US', false, { sql: interestFatalSql, readOnly: true }),
        (err) => err?.code === '42703'
      );
    });

    // 2. Fatal 42703 inside fetchPinterestTrendsCollage (trends_cache term_images read)
    trendsCache.clear();
    clearInterestVolumeCachesForTest();
    const collageFatalSql = createMockSql((q, vals) => {
      if (/FROM\s+trends_cache/i.test(q) && vals.includes('term_images')) {
        throw makePgErr('42703', 'column "missing_collage_col" does not exist');
      }
      return [];
    });
    await withMockedGlobalFetch(emptyUpstreamFetch, async () => {
      await assert.rejects(
        () => fetchPinterestTrends('redteam winter wreaths', 'US', false, { sql: collageFatalSql, readOnly: true }),
        (err) => err?.code === '42703'
      );
    });

    // 3. Transient 57P01 still degrades gracefully to empty/null without throwing
    trendsCache.clear();
    clearInterestVolumeCachesForTest();
    const transientSql = createMockSql((q, vals) => {
      if (/FROM\s+pinterest_interest_taxonomy/i.test(q) || (/FROM\s+trends_cache/i.test(q) && vals.includes('term_images'))) {
        throw makePgErr('57P01', 'connection terminated');
      }
      return [];
    });
    await withMockedGlobalFetch(async () => new Response('unavailable', { status: 503 }), async () => {
      const degraded = await fetchPinterestTrends('redteam spring wreaths', 'US', false, { sql: transientSql, readOnly: true });
      assert.equal(degraded.success, true);
      assert.equal(degraded.interest_found, false);
      assert.deepEqual(degraded.collage_images, []);
    });
  });
});

describe('245.4 P1-3 — fetchKeywordRelatedInterestsWith Promise.allSettled fatal PG propagation', () => {
  const mainNode = {
    id: '900100200300',
    key: 'boho living room',
    url_name: 'boho-living-room',
    internal_search_count: 15000,
    has_explicit_volume: true,
    feed_update_time: '2026-01-15T00:00:00Z',
    seo_breadcrumbs: ['Home Decor', 'Living Room'],
    seo_related_objects: [{ name: 'boho rugs', id: '900100200301' }],
    ideas_pivots: [{ label: 'small', full_name: 'small boho living room', id: '900100200302', url: '/ideas/small-boho/900100200302/' }]
  };
  const okChild = (name, id) => ({
    id,
    key: name,
    url_name: name.replace(/\s+/g, '-'),
    internal_search_count: 4200,
    has_explicit_volume: true,
    feed_update_time: '2026-01-15T00:00:00Z',
    seo_breadcrumbs: ['Home Decor']
  });

  it('propagates SQLSTATE 42703 from relatedPromises and additionPromises while transient errors degrade gracefully', async () => {
    // 1. Fatal 42703 in relatedPromises
    clearRelatedInterestsCache();
    await assert.rejects(
      () => fetchKeywordRelatedInterestsWith(async (term) => {
        if (term === 'boho living room') return mainNode;
        if (term === 'boho rugs') throw makePgErr('42703', 'column "bad_rel_col" does not exist');
        return okChild(term, '900100200302');
      }, 'boho living room', 'both', { force: true, sql: createMockSql(() => []) }),
      (err) => err?.code === '42703'
    );

    // 2. Fatal 42703 in additionPromises
    clearRelatedInterestsCache();
    await assert.rejects(
      () => fetchKeywordRelatedInterestsWith(async (term) => {
        if (term === 'boho living room') return mainNode;
        if (term === 'small boho living room') throw makePgErr('42703', 'column "bad_add_col" does not exist');
        return okChild(term, '900100200301');
      }, 'boho living room', 'both', { force: true, sql: createMockSql(() => []) }),
      (err) => err?.code === '42703'
    );

    // 3. Transient error in relatedPromises degrades gracefully while additionPromises still returns
    clearRelatedInterestsCache();
    const res = await fetchKeywordRelatedInterestsWith(async (term) => {
      if (term === 'boho living room') return mainNode;
      if (term === 'boho rugs') throw makePgErr('57P01', 'transient reset');
      return okChild(term, '900100200302');
    }, 'boho living room', 'both', { force: true, sql: createMockSql(() => []) });
    assert.equal(res.success, true);
    assert.deepEqual(res.related_interests, []);
    assert.equal(res.additions.length, 1);
    assert.equal(res.additions[0].annotation, 'small boho living room');
  });
});
