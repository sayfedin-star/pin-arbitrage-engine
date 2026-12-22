/**
 * tests/156-pr33-domains-adstxt-whois-and-rollup-guards.test.mjs
 *
 * Behavioral & adversarial regression suite for PR #33 Worker 5 (domains-and-pg16):
 * - P1-10: Hostile ads.txt NUL/surrogate stripping, bounded Google pub ID, managerdomain & VARCHAR clamping
 * - P1-12: `domain_intelligence_rollup` NUMERIC(p,s) LEAST/GREATEST overflow guards & NULL-safe `avg_rank`
 * - P1-14: Fatal PG SQLSTATE rethrow guarantees across ads.txt fetcher, WHOIS resolver & enrichment stats
 * - P2-28 & P2-29: WHOIS numeric bounds (`age_days` INT4, `age_years` [0, 999.99]) & RDAP ISO year validation
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  KNOWN_AD_NETWORKS,
  isHtmlOrChallengeBody,
  parseAdsTxtContent
} from '../src/modules/domains/ad-network-parser.mjs';
import {
  clampDomainAdsFields,
  resolveAdsTxtNetworkOutcome
} from '../src/modules/domains/ad-network-precedence.mjs';
import { upsertDomainFactsAdsBatchSql } from '../src/modules/domains/domain-facts-batch-upsert.mjs';
import { fetchAndCacheDomainAdNetwork } from '../src/modules/domains/ad-network-fetcher.mjs';
import { buildDomainAggregationCtes } from '../src/modules/domains/rollup-sql-builders.mjs';
import { fetchAndCacheDomainAge } from '../src/modules/domains/whois-resolver.mjs';
import { getDatabaseEnrichmentStats } from '../src/modules/domains/whois-age-service.mjs';
import { upsertDomainFactsWhoisBatchSql } from '../src/modules/domains/whois-batch-upsert.mjs';
import { execComposedSql } from '../src/lib/sql-fragments.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

async function renderFrag(frag) {
  const spy = createMockSql(() => []);
  await execComposedSql(spy, frag.strings, ...frag.values);
  return spy.calls[0]?.sql || '';
}

function makePgError(code, message = `PG error ${code}`) {
  return Object.assign(new Error(message), { code });
}

function extractJsonbBatchArg(call) {
  const raw = call?.values?.find((v) => typeof v === 'string' && v.startsWith('['))
    ?? call?.values?.find((v) => Array.isArray(v));
  if (typeof raw === 'string') return JSON.parse(raw);
  return Array.isArray(raw) ? raw : [];
}

describe('156.1 [P1-10] Hostile ads.txt Parsing, UTF-16LE NUL/Surrogate Stripping & Bounds', () => {
  it('strips NUL bytes and lone UTF-16 surrogates from UTF-16LE comments and detects UTF-16LE HTML challenges', () => {
    const utf16Comment = '#\u0000 \u0000P\u0000r\u0000e\u0000m\u0000i\u0000u\u0000m\u0000 \uD800\uDC00\uD800 header\uDC00';
    const parsed = parseAdsTxtContent(`${utf16Comment}\nmediavine.com, 12345, DIRECT\n`);
    assert.equal(parsed.network, 'mediavine');
    assert.equal(parsed.manager_domain, 'mediavine.com');
    assert.equal(parsed.raw_header_snippet.includes('\u0000'), false);
    assert.equal(LONE_SURROGATE_RE.test(parsed.raw_header_snippet), false);
    assert.ok(parsed.raw_header_snippet.includes('Premium'));

    const utf16Html = '<\u0000!\u0000D\u0000O\u0000C\u0000T\u0000Y\u0000P\u0000E\u0000 \u0000h\u0000t\u0000m\u0000l\u0000>';
    assert.equal(isHtmlOrChallengeBody(utf16Html), true);
    assert.equal(parseAdsTxtContent(utf16Html).network, KNOWN_AD_NETWORKS.PROTECTED);
  });

  it('rejects oversized Google pub IDs (>64 suffix chars) while accepting valid <=64-char pub IDs', () => {
    const hostilePub = `pub-${'9'.repeat(140)}`;
    const parsedHostile = parseAdsTxtContent(`google.com, ${hostilePub}, DIRECT, f08c47fec0942fa0\n`);
    assert.equal(parsedHostile.primary_pub_id, null);
    assert.equal(parsedHostile.network, KNOWN_AD_NETWORKS.AFFILIATE_ONLY);

    const maxValidPub = `pub-${'a'.repeat(64)}`;
    const parsedValid = parseAdsTxtContent(`google.com, ${maxValidPub}, DIRECT, f08c47fec0942fa0\n`);
    assert.equal(parsedValid.network, KNOWN_AD_NETWORKS.ADSENSE);
    assert.equal(parsedValid.primary_pub_id, maxValidPub);
  });

  it('bounds 100-char managerdomain derived network to <=64 chars and rejects >253-char FQDNs', () => {
    const longMgr100 = `${'a'.repeat(46)}.${'b'.repeat(40)}.pr33-mgr.com`;
    assert.equal(longMgr100.length, 100);
    const parsed = parseAdsTxtContent(`managerdomain=${longMgr100}\n`);
    assert.equal(parsed.manager_domain, longMgr100);
    assert.ok(parsed.manager_domain.length <= 255);
    assert.ok(parsed.network.length > 0 && parsed.network.length <= 64);

    const over253 = `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.example.com`;
    assert.ok(over253.length > 253);
    const rejected = parseAdsTxtContent(`managerdomain=${over253}\n`);
    assert.equal(rejected.manager_domain, null);
  });

  it('clamps all fields safely in resolveAdsTxtNetworkOutcome and clampDomainAdsFields without splitting surrogate pairs', () => {
    const emojiBoundary = `${'x'.repeat(254)}🔥tail\u0000\uD800`;
    const outcome = resolveAdsTxtNetworkOutcome({
      managerDomainsFound: new Set([`${'m'.repeat(300)}.example.com`]),
      directPubIds: [`pub-${'7'.repeat(200)}\u0000`],
      hasDirectAdSense: true,
      cleanLinesCount: 1,
      headerSnippet: emojiBoundary,
      knownNetworks: KNOWN_AD_NETWORKS
    });
    assert.ok(outcome.network.length <= 64);
    assert.ok(outcome.manager_domain.length <= 255);
    assert.ok(outcome.primary_pub_id.length <= 128);
    assert.ok(outcome.raw_header_snippet.length <= 255);
    assert.equal(LONE_SURROGATE_RE.test(outcome.raw_header_snippet), false);
    assert.equal(outcome.raw_header_snippet.includes('\u0000'), false);

    const clamped = clampDomainAdsFields({
      ad_network: `${'n'.repeat(100)}\u0000`,
      ad_manager_domain: `${'d'.repeat(300)}\uD800`,
      primary_pub_id: `${'p'.repeat(200)}\u0000`,
      previous_ad_network: `${'v'.repeat(100)}`,
      ads_txt_status: `${'s'.repeat(64)}`,
      raw_header_snippet: 'head\u0000\uD800tail'
    });
    assert.equal(clamped.ad_network.length, 64);
    assert.equal(clamped.ad_manager_domain.length, 255);
    assert.equal(clamped.primary_pub_id.length, 128);
    assert.equal(clamped.previous_ad_network.length, 64);
    assert.equal(clamped.ads_txt_status.length, 32);
    assert.equal(clamped.raw_header_snippet, 'headtail');
  });
});

describe('156.2 [P1-10] Defense-in-Depth Persistence Clamping in Batch & Single Fetcher', () => {
  it('clamps oversized and NUL-polluted batch rows in upsertDomainFactsAdsBatchSql', async () => {
    const sql = createMockSql(() => [{ domain: 'hostile-batch.com', ad_network: 'x'.repeat(64) }]);
    await upsertDomainFactsAdsBatchSql(sql, [{
      domain: 'hostile-batch.com',
      ad_network: `${'x'.repeat(120)}\u0000`,
      ad_manager_domain: `${'m'.repeat(310)}\uD800`,
      primary_pub_id: `pub-${'9'.repeat(180)}`,
      previous_ad_network: `${'p'.repeat(90)}`,
      ad_switched_at: '+275760-09-13T00:00:00Z',
      ad_network_history: [],
      ads_txt_status: `${'s'.repeat(60)}\u0000`,
      raw_header_snippet: 'hdr\u0000\uD800ok'
    }], { forceRefresh: true });

    const rows = extractJsonbBatchArg(sql.calls[0]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ad_network.length, 64);
    assert.equal(rows[0].ad_manager_domain.length, 255);
    assert.equal(rows[0].primary_pub_id.length, 128);
    assert.equal(rows[0].previous_ad_network.length, 64);
    assert.equal(rows[0].ads_txt_status.length, 32);
    assert.equal(rows[0].ad_switched_at, null);
    assert.equal(rows[0].raw_header_snippet, 'hdrok');
  });

  it('clamps hostile ads.txt outputs before single-domain INSERT and deferPersist in fetchAndCacheDomainAdNetwork', async () => {
    const longMgr = `${'a'.repeat(46)}.${'b'.repeat(40)}.pr33-mgr.com`;
    const hostileBody = [
      '# \u0000UTF16\u0000 \uD800 comment',
      `managerdomain=${longMgr}`,
      `google.com, pub-${'9'.repeat(140)}, DIRECT`
    ].join('\n');

    const sql = createMockSql((q) => (/INSERT INTO domain_facts/i.test(q) ? [] : []));
    const res = await fetchAndCacheDomainAdNetwork(sql, 'hostile-single.com', {
      forceRefresh: true,
      preverifiedEligible: true,
      fetchAdsTxtFn: async () => ({ ok: true, status: 'resolved', content: hostileBody, httpStatus: 200 })
    });
    assert.ok(res.ad_network.length <= 64);
    assert.equal(res.ad_manager_domain, longMgr);
    assert.equal(res.primary_pub_id, null);
    assert.equal(res.raw_header_snippet.includes('\u0000'), false);
    assert.equal(LONE_SURROGATE_RE.test(res.raw_header_snippet), false);

    const insertCall = sql.calls.find((c) => /INSERT INTO domain_facts/i.test(c.sql));
    assert.ok(insertCall);
    for (const v of insertCall.values) {
      if (typeof v === 'string') {
        assert.equal(v.includes('\u0000'), false, 'Bound SQL string must never contain NUL');
        assert.equal(LONE_SURROGATE_RE.test(v), false, 'Bound SQL string must never contain lone surrogate');
      }
    }

    const deferred = await fetchAndCacheDomainAdNetwork(createMockSql(() => []), 'hostile-defer.com', {
      forceRefresh: true,
      deferPersist: true,
      existingRow: null,
      fetchAdsTxtFn: async () => ({ ok: true, status: 'resolved', content: hostileBody, httpStatus: 200 })
    });
    assert.ok(deferred._persistRow.ad_network.length <= 64);
    assert.ok(deferred._persistRow.ad_manager_domain.length <= 255);
    assert.equal(deferred._persistRow.raw_header_snippet.includes('\u0000'), false);
  });
});

describe('156.3 [P1-12] domain_intelligence_rollup NUMERIC(p,s) Overflow Clamps', () => {
  it('wraps every bounded NUMERIC projection in LEAST/GREATEST while preserving NULL avg_rank and velocity sentinels', async () => {
    for (const forRollupRefresh of [true, false]) {
      const sqlText = await renderFrag(buildDomainAggregationCtes({
        workspaceId: 1,
        referenceTime: '2026-12-22T00:00:00Z',
        forRollupRefresh
      }));
      assert.match(sqlText, /LEAST\(9999\.99,\s*GREATEST\(0::numeric,\s*ROUND\(COUNT\(\*\)::numeric/i);
      assert.match(sqlText, /CASE\s+WHEN\s+AVG\(dp\.best_serp_rank\)\s+IS\s+NULL\s+THEN\s+NULL::numeric\s+ELSE\s+LEAST\(999\.99,\s*GREATEST\(0::numeric,\s*ROUND\(AVG\(dp\.best_serp_rank\),\s*1\)\)\)\s+END\s+AS\s+avg_rank/i);
      assert.match(sqlText, /LEAST\(9999999999\.99,\s*GREATEST\(0::numeric,\s*ROUND\(\(\(COUNT\(\*\)\s+FILTER/i);
      assert.match(sqlText, /LEAST\(9999999999\.99,\s*GREATEST\(0::numeric,\s*ROUND\(COALESCE\(AVG\(dp\.saves\)/i);
      assert.match(sqlText, /LEAST\(99999999\.99,\s*GREATEST\(0::numeric,\s*ROUND\(COALESCE\(SUM\(dp\.velocity\)/i);
      assert.match(sqlText, /LEAST\(99999999\.99,\s*GREATEST\(0::numeric,\s*ROUND\(COALESCE\(AVG\(GREATEST\(dp\.velocity,\s*0\)\)/i);
      assert.match(sqlText, /LEAST\(999\.99,\s*GREATEST\(0::numeric,\s*ROUND\(\(EXTRACT\(EPOCH/i);
      assert.match(sqlText, /LEAST\(100\.0,\s*GREATEST\(0\.0,\s*ROUND\(\(da\.displaced_pins::numeric/i);
      if (forRollupRefresh) {
        assert.match(sqlText, /THEN\s+-1::numeric/i);
      } else {
        assert.match(sqlText, /THEN\s+NULL::numeric/i);
      }
    }
  });
});

describe('156.4 [P1-14] Fatal PG SQLSTATE Rethrow Guarantees in Domains & WHOIS', () => {
  const FATAL_CODES = ['42P01', '42703', '22001', '22021', '22003', '21000', '23505', '25P02', '54000'];

  it('always rethrows fatal PG SQLSTATEs in fetchAndCacheDomainAdNetwork (read & write) even when throwOnDbError=false', async () => {
    for (const code of FATAL_CODES) {
      const readFailSql = createMockSql(() => { throw makePgError(code); });
      await assert.rejects(
        () => fetchAndCacheDomainAdNetwork(readFailSql, 'fatal-read.com', { throwOnDbError: false }),
        (err) => err?.code === code && err?.isDbError === true
      );

      const writeFailSql = createMockSql((q) => {
        if (/INSERT INTO domain_facts/i.test(q)) throw makePgError(code);
        return [];
      });
      await assert.rejects(
        () => fetchAndCacheDomainAdNetwork(writeFailSql, 'fatal-write.com', {
          forceRefresh: true,
          preverifiedEligible: true,
          throwOnDbError: false,
          fetchAdsTxtFn: async () => ({ ok: true, status: 'resolved', content: 'mediavine.com, 1, DIRECT\n', httpStatus: 200 })
        }),
        (err) => err?.code === code && err?.isDbError === true
      );
    }

    // Transient connection failure still degrades gracefully when throwOnDbError=false
    const transientSql = createMockSql(() => { throw makePgError('53300', 'too many clients already'); });
    const degraded = await fetchAndCacheDomainAdNetwork(transientSql, 'transient-ads.com', {
      forceRefresh: true,
      preverifiedEligible: true,
      throwOnDbError: false,
      fetchAdsTxtFn: async () => ({ ok: true, status: 'resolved', content: 'mediavine.com, 1, DIRECT\n', httpStatus: 200 })
    });
    assert.equal(degraded.ad_network, 'mediavine');
  });

  it('always rethrows fatal PG SQLSTATEs in fetchAndCacheDomainAge (read) and getDatabaseEnrichmentStats even when throwOnError=false', async () => {
    for (const code of FATAL_CODES) {
      const whoisReadFailSql = createMockSql(() => { throw makePgError(code); });
      await assert.rejects(
        () => fetchAndCacheDomainAge(whoisReadFailSql, 'fatal-whois.com', { throwOnDbError: false }),
        (err) => err?.code === code && err?.isDbError === true
      );

      const statsFailSql = createMockSql(() => { throw makePgError(code); });
      await assert.rejects(
        () => getDatabaseEnrichmentStats(statsFailSql, { workspaceId: 1, throwOnError: false }),
        (err) => err?.code === code
      );
    }

    // Transient connection error degrades gracefully when throwOnError/throwOnDbError is false
    const transientStats = await getDatabaseEnrichmentStats(
      createMockSql(() => { throw makePgError('ECONNRESET', 'socket hang up'); }),
      { workspaceId: 1, throwOnError: false }
    );
    assert.equal(transientStats.total_domains, 0);
    assert.ok(transientStats.error);

    const transientWhoisReadSql = createMockSql((q) => {
      if (/FROM domain_facts/i.test(q) && !/INSERT INTO/i.test(q)) throw makePgError('ECONNRESET', 'socket hang up');
      return [{ domain: 'transient-whois.com', lookup_status: 'resolved', age_status: 'resolved', age_days: 365, age_years: 1 }];
    });
    const whoisRes = await fetchAndCacheDomainAge(transientWhoisReadSql, 'transient-whois.com', {
      throwOnDbError: false,
      preverifiedEligible: true,
      resolveDatesFn: async () => ({ created: '2022-01-01T00:00:00Z', source: 'rdap' })
    });
    assert.equal(whoisRes.lookup_status, 'resolved');
  });
});

describe('156.5 [P2-28 & P2-29] WHOIS Numeric Clamping & RDAP ISO Year Bounds', () => {
  it('nulls out-of-range RDAP years (-000001, +275760) and impossible calendar dates (2026-02-31) in fetchAndCacheDomainAge', async () => {
    const outOfRangeRes = await fetchAndCacheDomainAge(createMockSql(() => []), 'hostile-dates.com', {
      forceRefresh: true,
      deferPersist: true,
      existingRow: null,
      resolveDatesFn: async () => ({
        created: '-000001-01-01T00:00:00Z',
        updated: '+275760-09-13T00:00:00Z',
        expires: '2026-02-31T00:00:00Z',
        ageDays: Infinity,
        ageYears: -5000,
        source: 'r'.repeat(80)
      })
    });
    assert.equal(outOfRangeRes.lookup_status, 'failed');
    assert.equal(outOfRangeRes.domain_created_at, null);
    assert.equal(outOfRangeRes.updated_at_whois, null);
    assert.equal(outOfRangeRes.domain_expires_at, null);
    assert.equal(outOfRangeRes.age_days, null);
    assert.equal(outOfRangeRes.age_years, null);
    assert.equal(outOfRangeRes.lookup_source.length, 32);

    const createdIso = '2019-06-15T00:00:00Z';
    const createdMs = Date.parse(createdIso);
    const outOfRangeAgePairs = [
      [0, 0],
      [-999, -5000],
      [25000, 68],
      [999999, 500]
    ];
    for (const [badDays, badYears] of outOfRangeAgePairs) {
      const minExpectedDays = Math.max(1, Math.floor((Date.now() - createdMs) / 86400000));
      const res = await fetchAndCacheDomainAge(createMockSql(() => []), 'partial-dates.com', {
        forceRefresh: true,
        deferPersist: true,
        existingRow: null,
        resolveDatesFn: async () => ({
          created: createdIso,
          updated: '-000001-01-01T00:00:00Z',
          expires: '+275760-09-13T00:00:00Z',
          ageDays: badDays,
          ageYears: badYears,
          source: 'domainee'
        })
      });
      const maxExpectedDays = Math.max(1, Math.floor((Date.now() - createdMs) / 86400000));
      assert.equal(res.lookup_status, 'resolved');
      assert.equal(res.domain_created_at, '2019-06-15T00:00:00.000Z');
      assert.equal(res.updated_at_whois, null);
      assert.equal(res.domain_expires_at, null);
      assert.ok(
        res.age_days >= minExpectedDays && res.age_days <= maxExpectedDays,
        `Out-of-range ageDays=${badDays} must fall back to computedDays [${minExpectedDays}, ${maxExpectedDays}], got ${res.age_days}`
      );
      const expectedYears = Number((res.age_days / 365.25).toFixed(2));
      assert.equal(
        res.age_years,
        expectedYears,
        `Out-of-range ageYears=${badYears} must fall back to computedYears=${expectedYears}, got ${res.age_years}`
      );
    }

    // Valid in-range provider age values are preserved cleanly
    const inRangeRes = await fetchAndCacheDomainAge(createMockSql(() => []), 'inrange-dates.com', {
      forceRefresh: true,
      deferPersist: true,
      existingRow: null,
      resolveDatesFn: async () => ({
        created: createdIso,
        updated: '2025-01-01T00:00:00Z',
        expires: '2029-06-15T00:00:00Z',
        ageDays: 1850,
        ageYears: 5.06,
        source: 'domainee'
      })
    });
    assert.equal(inRangeRes.lookup_status, 'resolved');
    assert.equal(inRangeRes.age_days, 1850);
    assert.equal(inRangeRes.age_years, 5.06);
  });

  it('enforces [0, 999.99] age_years, INT4 age_days, VARCHAR(32) source & safe timestamps in upsertDomainFactsWhoisBatchSql', async () => {
    const sql = createMockSql(() => []);
    await upsertDomainFactsWhoisBatchSql(sql, [
      {
        domain: 'neg-age.com',
        domain_created_at: '-000001-01-01T00:00:00Z',
        updated_at_whois: '+275760-09-13T00:00:00Z',
        domain_expires_at: '2026-02-31',
        age_days: -50,
        age_years: -1500,
        lookup_source: 'source_'.repeat(10),
        lookup_status: 'resolved'
      },
      {
        domain: 'over-age.com',
        domain_created_at: '2018-04-12T00:00:00Z',
        updated_at_whois: '2025-02-10T00:00:00Z',
        domain_expires_at: '2030-04-12T00:00:00Z',
        age_days: 9e12,
        age_years: 99999.99,
        lookup_source: 'verisign',
        lookup_status: 'resolved'
      },
      {
        domain: 'nan-age.com',
        domain_created_at: 'not-a-date',
        updated_at_whois: null,
        domain_expires_at: undefined,
        age_days: Number.NaN,
        age_years: Number.POSITIVE_INFINITY,
        lookup_source: null,
        lookup_status: 'failed'
      }
    ], { forceRefresh: true });

    const rows = extractJsonbBatchArg(sql.calls[0]);
    const byDom = new Map(rows.map((r) => [r.domain, r]));

    assert.deepEqual(byDom.get('neg-age.com'), {
      domain: 'neg-age.com',
      domain_created_at: null,
      updated_at_whois: null,
      domain_expires_at: null,
      age_days: 0,
      age_years: 0,
      lookup_source: 'source_'.repeat(10).slice(0, 32),
      lookup_status: 'resolved',
      age_status: 'resolved'
    });
    assert.deepEqual(byDom.get('over-age.com'), {
      domain: 'over-age.com',
      domain_created_at: '2018-04-12T00:00:00.000Z',
      updated_at_whois: '2025-02-10T00:00:00.000Z',
      domain_expires_at: '2030-04-12T00:00:00.000Z',
      age_days: 2147483647,
      age_years: 999.99,
      lookup_source: 'verisign',
      lookup_status: 'resolved',
      age_status: 'resolved'
    });
    assert.deepEqual(byDom.get('nan-age.com'), {
      domain: 'nan-age.com',
      domain_created_at: null,
      updated_at_whois: null,
      domain_expires_at: null,
      age_days: null,
      age_years: null,
      lookup_source: null,
      lookup_status: 'failed',
      age_status: 'failed'
    });
  });
});
