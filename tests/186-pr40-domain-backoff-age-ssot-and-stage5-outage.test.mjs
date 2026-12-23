/**
 * tests/186-pr40-domain-backoff-age-ssot-and-stage5-outage.test.mjs
 *
 * Behavioral & contract test suite for PR #40 Pillars 3b & 4 (<= 490 NL, 0 node:fs, 0 public IPv4):
 * - 186.1: Migration 006 pure metadata DDL hygiene (LF, 0 BOM, 0 BEGIN/COMMIT, 0 CONCURRENTLY, 0 UPDATE, 0 secondary indexes)
 * - 186.2: Exponential backoff ladder (1->24h, 2->72h, 3->7d, >=4->30d), Sacred Non-Overwrite, forceRefresh non-escalation across all 8 surfaces
 * - 186.3: domain_facts.age_status drop & 100% wire parity (pending->unchecked, 0 DB column refs)
 * - 186.4: Stage 5 two-layer transportOutage guard (ad-network-http, whois-transport, domain-enrich-runners)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { validateMigrationContent, splitSqlStatements } from '../scripts/migrate.mjs';
import { SsrfBlockedError } from '../src/lib/net-guard.mjs';
import { execComposedSql } from '../src/lib/sql-fragments.mjs';
import { buildWhoisDueWhereFrag, buildAdsDueWhereFrag } from '../src/modules/domains/enrichment-scope-sql.mjs';
import {
  isBackoffWindowActive,
  buildWhoisBackoffInitSql,
  buildAdsBackoffInitSql,
  buildWhoisConflictUpdateSql,
  buildAdsConflictUpdateSql
} from '../src/modules/domains/domain-backoff-sql.mjs';
import { fetchAndCacheDomainAge } from '../src/modules/domains/whois-resolver.mjs';
import { loadDomainFactsWhoisBatchSql, upsertDomainFactsWhoisBatchSql } from '../src/modules/domains/whois-batch-upsert.mjs';
import { getDatabaseEnrichmentStats } from '../src/modules/domains/whois-age-service.mjs';
import { resolveDomainRegistrationDates } from '../src/modules/domains/whois-transport.mjs';
import { fetchAdsTxt } from '../src/modules/domains/ad-network-http.mjs';
import { fetchAndCacheDomainAdNetwork } from '../src/modules/domains/ad-network-fetcher.mjs';
import { upsertDomainFactsAdsBatchSql } from '../src/modules/domains/domain-facts-batch-upsert.mjs';
import { fetchDomainRollupFastPath } from '../src/modules/domains/dossier-facts-enrich.mjs';
import { formatDomainsLeaderboardResponse } from '../src/modules/domains/rollup-filter-format.mjs';
import { listDomainsIntelligenceFast } from '../src/modules/domains/rollup-leaderboard-service.mjs';
import { buildDomainAggregationCtes } from '../src/modules/domains/rollup-sql-builders.mjs';
import { listFolderPinnedDomains } from '../src/modules/keywords/folders-pruning.mjs';
import { loadPinMasterAndDomainSummary } from '../src/modules/pins/dossier-domain-summary.mjs';
import { runDomainWhoisEnrich, runDomainAdsEnrich } from '../scripts/lib/domain-enrich-runners.mjs';
import {
  TEST_API_KEY,
  TWO_WORKSPACES_FIXTURE,
  createMockSql,
  loadMigrationBytes,
  makeTestApp,
  makeWsHeaders
} from './helpers/mock-harness.mjs';

function renderFrag(frag) {
  let sqlText = '';
  let vals = [];
  execComposedSql((strings, ...v) => {
    sqlText = strings.join('?');
    vals = v;
    return [];
  }, ['', ''], frag);
  return { sqlText, vals };
}

async function renderTagged(fn) {
  const spy = createMockSql(() => []);
  const frag = fn(spy);
  await spy`${frag}`;
  return spy.calls[0];
}

describe('186.1 Migration 006 Pure Metadata DDL Hygiene & PK-Only Invariant', () => {
  it('enforces LF-only, 0 BOM, 0 BEGIN/COMMIT, 0 CONCURRENTLY, 0 UPDATE backfill, 0 secondary indexes & idempotent CHECKs', async () => {
    const raw = await loadMigrationBytes('006_domain_backoff_and_status_ssot.sql');
    assert.equal(raw.filter((b) => b === 13).length, 0, '006 must be LF-only (0 CR bytes)');
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, '006 must have 0 UTF-8 BOM');
    const text = raw.toString('utf8');
    const val = validateMigrationContent(
      { version: '006', filename: '006_domain_backoff_and_status_ssot.sql', numericPrefix: 6 },
      text
    );
    assert.equal(val.valid, true);
    assert.equal(val.hasConcurrently, false);

    const stripped = text.replace(/^\s*--.*$/gm, '');
    const stmts = splitSqlStatements(stripped);
    assert.equal(stmts.length, 3, '006 must contain strictly 3 DDL statements (ADD cols, DO CHECKs, DROP age_status)');
    assert.equal(/\bUPDATE\b/i.test(stripped), false, '006 must be pure metadata DDL with 0 UPDATE backfill');
    assert.equal(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(stripped), false, 'domain_facts must stay strictly PK-only');
    for (const token of [
      'ADD COLUMN IF NOT EXISTS whois_fail_count SMALLINT NOT NULL DEFAULT 0',
      'ADD COLUMN IF NOT EXISTS ads_fail_count SMALLINT NOT NULL DEFAULT 0',
      'ADD COLUMN IF NOT EXISTS whois_retry_after TIMESTAMPTZ',
      'ADD COLUMN IF NOT EXISTS ads_retry_after TIMESTAMPTZ',
      'chk_df_whois_fail_count_nonneg',
      'chk_df_ads_fail_count_nonneg',
      'CHECK (whois_fail_count >= 0)',
      'CHECK (ads_fail_count >= 0)',
      'DROP COLUMN IF EXISTS age_status'
    ]) {
      assert.ok(text.includes(token), `006 missing required DDL token: ${token}`);
    }
  });
});

describe('186.2 Exponential Backoff SSOT, Sacred Non-Overwrite & forceRefresh Non-Escalation Across All 8 Surfaces', () => {
  it('encodes exact 24h -> 72h -> 7d -> 30d ladder, SMALLINT 32767 cap, Sacred reset & forceRefresh non-escalation', async () => {
    const wInitSched = await renderTagged((s) => buildWhoisBackoffInitSql(s, s`'failed'`, { forceRefresh: false }).failCountSql);
    const wInitForce = await renderTagged((s) => buildWhoisBackoffInitSql(s, s`'failed'`, { forceRefresh: true }).retryAfterSql);
    assert.equal(wInitSched.values[0], false);
    assert.equal(wInitForce.values[0], true);
    assert.match(wInitForce.sql, /INTERVAL '24 hours'/i);

    const aInitSched = await renderTagged((s) => buildAdsBackoffInitSql(s, s`'protected'`, { forceRefresh: false }).retryAfterSql);
    assert.match(aInitSched.sql, /IN \('failed', 'protected'\)[\s\S]*INTERVAL '24 hours'/i);

    const wConflict = await renderTagged((s) => {
      const c = buildWhoisConflictUpdateSql(s, { forceRefresh: false });
      return s`${c.setSql} WHERE ${c.whereSql}`;
    });
    for (const pat of [
      /AND NOT \(COALESCE\(domain_facts\.whois_fail_count, 0\) > 0[\s\S]*domain_facts\.whois_retry_after > NOW\(\)[\s\S]*domain_facts\.whois_checked_at > NOW\(\) - INTERVAL '2 minutes'\)/i,
      /LEAST\(32767,\s*COALESCE\(domain_facts\.whois_fail_count,\s*0\)::int \+ 1\)::smallint/i,
      /INTERVAL '24 hours'[\s\S]*INTERVAL '72 hours'[\s\S]*INTERVAL '7 days'[\s\S]*INTERVAL '30 days'/i,
      /whois_checked_at\s*=\s*CASE[\s\S]*domain_facts\.whois_checked_at[\s\S]*ELSE NOW\(\) END/i,
      /domain_facts\.whois_retry_after IS NOT NULL AND domain_facts\.whois_retry_after <= NOW\(\)/i,
      /domain_facts\.whois_fail_count <> 0 OR domain_facts\.whois_retry_after IS NOT NULL/i
    ]) {
      assert.match(wConflict.sql, pat);
    }

    const aConflict = await renderTagged((s) => {
      const c = buildAdsConflictUpdateSql(s, { forceRefresh: true });
      return s`${c.setSql} WHERE ${c.whereSql}`;
    });
    for (const pat of [
      /EXCLUDED\.ad_network IN \('failed', 'protected'\)\s*AND NOT \(COALESCE\(domain_facts\.ads_fail_count, 0\) > 0[\s\S]*domain_facts\.ads_retry_after > NOW\(\)[\s\S]*domain_facts\.ads_checked_at > NOW\(\) - INTERVAL '2 minutes'\)/i,
      /LEAST\(32767,\s*COALESCE\(domain_facts\.ads_fail_count,\s*0\)::int \+ 1\)::smallint/i,
      /INTERVAL '24 hours'[\s\S]*INTERVAL '72 hours'[\s\S]*INTERVAL '7 days'[\s\S]*INTERVAL '30 days'/i,
      /ads_checked_at\s*=\s*CASE[\s\S]*domain_facts\.ads_checked_at[\s\S]*ELSE NOW\(\) END/i,
      /domain_facts\.ads_retry_after IS NOT NULL AND domain_facts\.ads_retry_after <= NOW\(\)/i
    ]) {
      assert.match(aConflict.sql, pat);
    }
    assert.ok(aConflict.values.includes(true), 'forceRefresh=true must bind TRUE for non-escalating conflict branch');

    // P2 #1: fromCache=true freezes EVERY column of the cached pillar (bound TRUE freeze guards + direct freezes + WHERE FALSE)
    const wCached = await renderTagged((s) => { const c = buildWhoisConflictUpdateSql(s, { fromCache: true }); return s`${c.setSql} WHERE ${c.whereSql}`; });
    assert.deepEqual(wCached.values, Array(5).fill(true), 'fromCache WHOIS SQL must bind TRUE on all 5 CASE-guarded columns');
    assert.match(wCached.sql, /WHERE\s+FALSE\s*$/i);
    for (const pat of [/domain_created_at\s*=\s*COALESCE\(CASE WHEN \$\d+ = FALSE/i, /updated_at_whois\s*=\s*domain_facts\.updated_at_whois/i, /domain_expires_at\s*=\s*domain_facts\.domain_expires_at/i, /age_days\s*=\s*COALESCE\(CASE WHEN \$\d+ = FALSE/i, /age_years\s*=\s*COALESCE\(CASE WHEN \$\d+ = FALSE/i, /lookup_source\s*=\s*COALESCE\(CASE WHEN \$\d+ = FALSE/i, /lookup_status\s*=\s*CASE WHEN \$\d+ THEN domain_facts\.lookup_status/i, /whois_fail_count\s*=\s*domain_facts\.whois_fail_count/i, /whois_retry_after\s*=\s*domain_facts\.whois_retry_after/i, /whois_checked_at\s*=\s*domain_facts\.whois_checked_at/i]) {
      assert.match(wCached.sql, pat);
    }
    const aCached = await renderTagged((s) => { const c = buildAdsConflictUpdateSql(s, { fromCache: true }); return s`${c.setSql} WHERE ${c.whereSql}`; });
    assert.deepEqual(aCached.values, Array(7).fill(true), 'fromCache ads SQL must bind TRUE on all 7 CASE-guarded columns');
    assert.match(aCached.sql, /WHERE\s+FALSE\s*$/i);
    for (const pat of [/ad_network\s*=\s*CASE WHEN \(\$\d+ = TRUE OR/i, /ad_manager_domain\s*=\s*CASE WHEN \(\$\d+ = TRUE OR/i, /primary_pub_id\s*=\s*CASE WHEN \(\$\d+ = TRUE OR/i, /previous_ad_network\s*=\s*CASE WHEN \(\$\d+ = TRUE OR/i, /ad_switched_at\s*=\s*CASE WHEN \(\$\d+ = TRUE OR/i, /ad_network_history\s*=\s*CASE WHEN EXCLUDED\.ad_network IS NULL OR \(\$\d+ = TRUE OR/i, /ads_txt_status\s*=\s*domain_facts\.ads_txt_status/i, /raw_header_snippet\s*=\s*CASE WHEN \(\$\d+ = TRUE OR/i, /ads_fail_count\s*=\s*domain_facts\.ads_fail_count/i, /ads_retry_after\s*=\s*domain_facts\.ads_retry_after/i, /ads_checked_at\s*=\s*domain_facts\.ads_checked_at/i]) {
      assert.match(aCached.sql, pat);
    }

    // Surface 1: Due queries (whois & ads) use COALESCE(*_retry_after, COALESCE(*_checked_at, updated_at) + INTERVAL '24 hours') <= NOW()
    const wDue = renderFrag(buildWhoisDueWhereFrag({ forceRefresh: false })).sqlText;
    const aDue = renderFrag(buildAdsDueWhereFrag({ forceRefresh: false })).sqlText;
    assert.match(wDue, /COALESCE\(df\.whois_retry_after,\s*COALESCE\(df\.whois_checked_at,\s*df\.updated_at\) \+ INTERVAL '24 hours'\) <= NOW\(\)/i);
    assert.match(aDue, /COALESCE\(df\.ads_retry_after,\s*COALESCE\(df\.ads_checked_at,\s*df\.updated_at\) \+ INTERVAL '24 hours'\) <= NOW\(\)/i);
    assert.equal(wDue.includes('age_status'), false, 'buildWhoisDueWhereFrag must not reference dropped df.age_status');

    // Surfaces 2-5: WHOIS single/batch & ads single/batch & batched pre-loads
    const wBatchSql = createMockSql(() => []);
    await loadDomainFactsWhoisBatchSql(wBatchSql, ['retry-test.com']);
    assert.match(wBatchSql.calls[0].sql, /whois_fail_count,\s*whois_retry_after/i);
    assert.match(wBatchSql.calls[0].sql, /whois_retry_after IS NOT NULL AND whois_retry_after > NOW\(\)/i);
    await upsertDomainFactsWhoisBatchSql(wBatchSql, [{ domain: 'retry-test.com', lookup_status: 'failed' }], { forceRefresh: false });
    assert.match(wBatchSql.calls[1].sql, /whois_fail_count,\s*whois_retry_after/i);

    const wSingleSql = createMockSql(() => []);
    await fetchAndCacheDomainAge(wSingleSql, 'single-whois.com', { preverifiedEligible: true, resolveDatesFn: async () => ({ created: null }) });
    assert.match(wSingleSql.calls[0].sql, /whois_retry_after IS NOT NULL AND whois_retry_after > NOW\(\)/i);
    assert.match(wSingleSql.calls[1].sql, /whois_fail_count,\s*whois_retry_after/i);

    const adsBatchSql = createMockSql(() => []);
    await upsertDomainFactsAdsBatchSql(adsBatchSql, [{ domain: 'protected-site.com', ad_network: 'protected', ads_txt_status: 'protected' }]);
    assert.match(adsBatchSql.calls[0].sql, /ads_fail_count,\s*ads_retry_after/i);

    // ad-network-fetcher respects future ads_retry_after during 72h/7d/30d backoff even when ads_checked_at > 24h ago
    let adsFetchCalls = 0;
    const future7dIso = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const adsBackoffSql = createMockSql(() => [{
      domain: 'backoff-7d.com', current_ad_network: 'protected', ad_network: 'protected', ads_txt_status: 'protected',
      ads_fail_count: 3, ads_retry_after: future7dIso, ads_retry_in_future: true, ads_elapsed_secs: 48 * 3600, db_now: new Date().toISOString()
    }]);
    const adsCached = await fetchAndCacheDomainAdNetwork(adsBackoffSql, 'backoff-7d.com', {
      fetchAdsTxtFn: async () => { adsFetchCalls += 1; return { ok: true, status: 'resolved', content: '' }; }
    });
    assert.deepEqual([adsCached.cached, adsFetchCalls], [true, 0]);
    assert.match(adsBackoffSql.calls[0].sql, /ads_fail_count,\s*ads_retry_after/i);

    // Surface 6: Pin-authorized route persistPinAuthorizedDomainFacts uses deferPersist (single write, no _persistRow leak),
    // skips conflict mutation on all-cached hits (WHERE FALSE), and preserves cached channel backoff/checked_at on mixed hits
    let mockMode = 'fresh';
    const routeSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return TWO_WORKSPACES_FIXTURE;
      if (/FROM universal_master_pins WHERE pin_id =/i.test(q)) return [{ clean_domain: 'pin-backoff.com', domain: 'pin-backoff.com' }];
      if (/\bAS owned\b/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00Z' }];
      if (!/INSERT INTO domain_facts/i.test(q) && /FROM domain_facts/i.test(q)) {
        const isAdsRead = /ads_retry_in_future/i.test(q);
        if (mockMode === 'all-cached' || (mockMode === 'whois-cached' && !isAdsRead)) {
          return [{
            domain: 'pin-backoff.com', lookup_status: 'failed', age_status: 'failed', whois_fail_count: 1, whois_retry_after: future7dIso,
            current_ad_network: 'protected', ad_network: 'protected', ads_txt_status: 'protected', ads_fail_count: 1, ads_retry_after: future7dIso, ads_retry_in_future: true, ad_network_history: []
          }];
        }
        return [];
      }
      if (/INSERT INTO domain_facts/i.test(q)) {
        return [{ domain: 'pin-backoff.com', lookup_status: 'failed', age_status: 'failed', whois_fail_count: 1, ad_network: 'protected', ads_txt_status: 'protected', ads_fail_count: 1, ad_network_history: [] }];
      }
      return [];
    });
    const app = makeTestApp({
      sql: routeSql,
      env: { RESOLVE_DOMAIN_DATES: async () => ({ created: null }), FETCH_ADS_TXT: async () => ({ ok: false, status: 'protected', content: '' }) }
    });
    const pinReq = { method: 'POST', url: '/api/domains/enrich', headers: makeWsHeaders(1, { 'x-api-key': TEST_API_KEY }), payload: { domain: 'pin-backoff.com', pin_id: '900111222444', force: false } };
    try {
      const rFresh = await app.inject(pinReq);
      assert.equal(rFresh.statusCode, 200);
      assert.deepEqual(['_persistRow' in rFresh.json().age_info, '_persistRow' in rFresh.json().ad_info], [false, false]);
      const freshInserts = routeSql.calls.filter((c) => /INSERT INTO domain_facts/i.test(c.sql));
      assert.equal(freshInserts.length, 1, 'pin_id enrich must deferPersist and execute exactly 1 domain_facts write');
      assert.equal(/domain_facts\.age_status|EXCLUDED\.age_status/i.test(freshInserts[0].sql), false);

      routeSql.calls.length = 0; mockMode = 'all-cached';
      const rCached = await app.inject(pinReq);
      assert.equal(rCached.statusCode, 200);
      const cachedInsert = routeSql.calls.find((c) => /INSERT INTO domain_facts/i.test(c.sql));
      assert.match(cachedInsert?.sql || '', /whois_fail_count\s*=\s*domain_facts\.whois_fail_count[\s\S]*whois_checked_at\s*=\s*domain_facts\.whois_checked_at/i);
      assert.match(cachedInsert?.sql || '', /ads_fail_count\s*=\s*domain_facts\.ads_fail_count[\s\S]*ads_checked_at\s*=\s*domain_facts\.ads_checked_at[\s\S]*WHERE\s+FALSE\s+RETURNING/i);

      routeSql.calls.length = 0; mockMode = 'whois-cached';
      const rMixed = await app.inject(pinReq);
      assert.equal(rMixed.statusCode, 200);
      const mixedInsert = routeSql.calls.find((c) => /INSERT INTO domain_facts/i.test(c.sql));
      assert.match(mixedInsert?.sql || '', /domain_created_at\s*=\s*COALESCE\(CASE WHEN \$\d+ = FALSE[\s\S]*lookup_status\s*=\s*CASE WHEN \$\d+ THEN domain_facts\.lookup_status[\s\S]*whois_fail_count\s*=\s*domain_facts\.whois_fail_count[\s\S]*whois_checked_at\s*=\s*domain_facts\.whois_checked_at/i);
      assert.match(mixedInsert?.sql || '', /ads_fail_count\s*=\s*CASE[\s\S]*ads_checked_at\s*=\s*CASE[\s\S]*domain_facts\.ads_checked_at[\s\S]*ELSE NOW\(\) END/i);
    } finally {
      await app.close();
    }

    // Surface 7: domain-enrich-runners pre-load SELECT includes ads_fail_count & ads_retry_after
    const runnerSql = createMockSql(() => []);
    await runDomainAdsEnrich(runnerSql, {
      workspaceId: 1, candidateDomains: ['preload-check.com'], sleepFn: null, fetchAdNetworkFn: fetchAndCacheDomainAdNetwork
    });
    const preloadCall = runnerSql.calls.find((c) => /FROM domain_facts\s+WHERE domain = ANY/i.test(c.sql));
    assert.ok(preloadCall && /ads_fail_count,\s*ads_retry_after/i.test(preloadCall.sql));

    // Surface 8: dossier-facts-enrich respects 72h/7d/30d whois_retry_after & ads_retry_after so needs_enrichment is NOT returned
    const pastIso = new Date(Date.now() - 3600_000).toISOString();
    const oldCheckedIso = new Date(Date.now() - 48 * 3600_000).toISOString();
    const activeBackoffSql = createMockSql(() => [{
      domain: 'dossier-backoff.com', lookup_status: 'failed', age_status: 'failed', whois_checked_at: oldCheckedIso,
      whois_retry_after: future7dIso, whois_retry_in_future: true, current_ad_network: 'protected', ad_network: 'protected',
      ads_txt_status: 'protected', ads_checked_at: oldCheckedIso, ads_retry_after: future7dIso, ads_retry_in_future: true, updated_at: oldCheckedIso
    }]);
    const fpActive = await fetchDomainRollupFastPath(activeBackoffSql, 'dossier-backoff.com');
    assert.deepEqual([fpActive.ageInfo.needs_enrichment, fpActive.adInfo.needs_enrichment, fpActive.ageInfo.lookup_status, fpActive.ageInfo.age_status], [undefined, undefined, 'failed', 'failed']);

    const expiredBackoffSql = createMockSql(() => [{
      domain: 'dossier-expired.com', lookup_status: 'failed', age_status: 'failed', whois_checked_at: new Date().toISOString(),
      whois_retry_after: pastIso, whois_retry_in_future: false, current_ad_network: 'protected', ad_network: 'protected',
      ads_txt_status: 'protected', ads_checked_at: new Date().toISOString(), ads_retry_after: pastIso, ads_retry_in_future: false, updated_at: new Date().toISOString()
    }]);
    const fpExpired = await fetchDomainRollupFastPath(expiredBackoffSql, 'dossier-expired.com');
    assert.deepEqual([fpExpired.ageInfo.needs_enrichment, fpExpired.adInfo.needs_enrichment], [true, true]);
    assert.deepEqual(isBackoffWindowActive(future7dIso, undefined, Date.now()), { active: true, expired: false, hasExplicit: true });
    assert.deepEqual(isBackoffWindowActive(pastIso, undefined, Date.now()), { active: false, expired: true, hasExplicit: true });
    assert.deepEqual(isBackoffWindowActive(null, undefined, Date.now()), { active: false, expired: false, hasExplicit: false });
  });
});

describe('186.3 domain_facts.age_status Drop & 100% API Wire Parity', () => {
  it('emits ZERO direct domain_facts.age_status DB column references and projects pending -> unchecked on wire', async () => {
    const spySql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 5, workspace_id: 1, name: 'F' }];
      return [];
    });
    await getDatabaseEnrichmentStats(spySql, { workspaceId: 1 });
    await getDatabaseEnrichmentStats(spySql, { workspaceId: null });
    await listDomainsIntelligenceFast(spySql, { workspaceId: 1, allowBackgroundRefresh: false });
    await listFolderPinnedDomains(spySql, 5, { workspaceId: 1 });
    await loadPinMasterAndDomainSummary(spySql, '900111222333', 1);
    const aggSql = renderFrag(buildDomainAggregationCtes({ workspaceId: 1, referenceTime: '2026-12-23T00:00:00Z' })).sqlText;

    const allSql = [...spySql.calls.map((c) => c.sql), aggSql].join('\n');
    assert.equal(/\bdf\.age_status\b|\bdomain_facts\.age_status\b/i.test(allSql), false, 'Production SQL must contain 0 direct df.age_status references');
    assert.match(allSql, /COALESCE\(NULLIF\(df\.lookup_status,\s*'pending'\),\s*'unchecked'\)/i);

    // Belt-and-suspenders formatter: 'pending' normalizes to 'unchecked' and enters missing_age_domains
    const formatted = formatDomainsLeaderboardResponse([
      { domain: 'pend-site.com', is_linkless: false, age_status: 'pending', ad_network: 'unchecked', total_filtered_domains: 3, external_ranked_domains: 3 },
      { domain: 'unch-site.com', is_linkless: false, age_status: 'unchecked', ad_network: 'mediavine', total_filtered_domains: 3, external_ranked_domains: 3 },
      { domain: 'res-site.com', is_linkless: false, age_status: 'resolved', ad_network: 'raptive', total_filtered_domains: 3, external_ranked_domains: 3 }
    ], { page: 1, limit: 10 });
    assert.deepEqual(formatted.domains.map((d) => [d.domain, d.age_status]), [
      ['pend-site.com', 'unchecked'],
      ['unch-site.com', 'unchecked'],
      ['res-site.com', 'resolved']
    ]);
    assert.deepEqual(formatted.missing_age_domains, ['pend-site.com', 'unch-site.com']);

    // dossier-facts-enrich wire parity: lookup_status='pending' projects age_status='unchecked'
    const pendDossierSql = createMockSql(() => [{
      domain: 'pend-dossier.com', lookup_status: 'pending', age_status: 'unchecked',
      whois_checked_at: new Date().toISOString(), ads_checked_at: new Date().toISOString(),
      current_ad_network: 'mediavine', ad_network: 'mediavine', ads_txt_status: 'resolved'
    }]);
    const fpPend = await fetchDomainRollupFastPath(pendDossierSql, 'pend-dossier.com');
    assert.deepEqual([fpPend.ageInfo.lookup_status, fpPend.ageInfo.age_status], ['pending', 'unchecked']);
  });
});

describe('186.4 Stage 5 Two-Layer transportOutage Guard (ad-network-http, whois-transport & domain-enrich-runners)', () => {
  it('classifies HTTP responses, WAF, 404/410, SsrfBlockedError/NXDOMAIN, ENETUNREACH, AbortError & true transport outages accurately', async () => {
    // 1. ad-network-http classification
    for (const status of [403, 429, 503, 404, 410, 500]) {
      const r = await fetchAdsTxt('status-site.com', { fetchImpl: async () => new Response('body', { status }) });
      assert.deepEqual(r._transport, { gotResponse: true, zeroResponseTransportError: false }, `HTTP ${status} must count as response, never zero-response`);
    }
    const ssrfRes = await fetchAdsTxt('nxdomain-site.com', {
      fetchImpl: async () => { throw new SsrfBlockedError('DNS lookup failed', { host: 'nxdomain-site.com', reason: 'DNS_LOOKUP_FAILED' }); }
    });
    assert.deepEqual(ssrfRes._transport, { gotResponse: false, zeroResponseTransportError: false });

    const v6Err = Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' });
    const v6Res = await fetchAdsTxt('v6only-site.com', { fetchImpl: async () => { throw new TypeError('fetch failed', { cause: v6Err }); } });
    assert.deepEqual(v6Res._transport, { gotResponse: false, zeroResponseTransportError: false });

    const v6AggRes = await fetchAdsTxt('v6agg-site.com', {
      fetchImpl: async () => { throw new AggregateError([v6Err, v6Err], 'All IPv6 unreachable'); }
    });
    assert.deepEqual(v6AggRes._transport, { gotResponse: false, zeroResponseTransportError: false });

    const timeoutRes = await fetchAdsTxt('dead-egress.com', {
      fetchImpl: async () => { throw new DOMException('timed out', 'TimeoutError'); }
    });
    assert.deepEqual(timeoutRes._transport, { gotResponse: false, zeroResponseTransportError: true });

    const partialWwwRes = await fetchAdsTxt('bare-timeout.com', {
      fetchImpl: async (url) => {
        if (String(url).includes('www.')) return new Response('Forbidden', { status: 403 });
        throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
      }
    });
    assert.deepEqual(partialWwwRes._transport, { gotResponse: true, zeroResponseTransportError: false });

    // 2. whois-transport classification
    const whoisRedacted = await resolveDomainRegistrationDates('redacted-site.com', {
      fetchImpl: async () => new Response('{}', { status: 404 }),
      queryWhoisSocketFn: async () => 'Domain Name: redacted-site.com\nStatus: REDACTED FOR PRIVACY\n'
    });
    assert.deepEqual(whoisRedacted._transport, { gotResponse: true, zeroResponseTransportError: false });

    const whoisAbort = await resolveDomainRegistrationDates('aborted-site.com', {
      fetchImpl: async () => { throw new DOMException('aborted', 'AbortError'); },
      skipSocketWhois: true
    });
    assert.deepEqual(whoisAbort._transport, { gotResponse: false, zeroResponseTransportError: false });

    const whoisV6 = await resolveDomainRegistrationDates('v6-whois.com', {
      fetchImpl: async () => { throw v6Err; },
      skipSocketWhois: true
    });
    assert.deepEqual(whoisV6._transport, { gotResponse: false, zeroResponseTransportError: false });

    const whoisOutage = await resolveDomainRegistrationDates('outage-whois.com', {
      fetchImpl: async () => { throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }); },
      queryWhoisSocketFn: async () => null
    });
    assert.deepEqual(whoisOutage._transport, { gotResponse: false, zeroResponseTransportError: true });
  });

  it('trips Stage 5 runners ONLY on zeroResponseDomains >= 5 && shardTotalResponses === 0 (excluding abort, softWallClock, WAF/404/NXDOMAIN/ENETUNREACH/partial-progress)', async () => {
    const sixDomains = ['d1.com', 'd2.com', 'd3.com', 'd4.com', 'd5.com', 'd6.com'];
    const fourDomains = sixDomains.slice(0, 4);
    const noopSql = createMockSql(() => []);

    // A) Ads runner: >=5 zero-response + 0 shard responses -> THROWS Stage 5 transport outage
    await assert.rejects(
      () => runDomainAdsEnrich(noopSql, {
        candidateDomains: sixDomains, sleepFn: null,
        fetchAdNetworkFn: (db, dom, opts) => fetchAndCacheDomainAdNetwork(db, dom, {
          ...opts, existingRow: null, deferPersist: true,
          fetchAdsTxtFn: (d) => fetchAdsTxt(d, { fetchImpl: async () => { throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }); } })
        })
      }),
      /\[DomainAds\] Stage 5 transport outage detected/i
    );

    // B) Ads runner: 4 zero-response (< 5) -> does NOT trip
    const underThreshold = await runDomainAdsEnrich(noopSql, {
      candidateDomains: fourDomains, sleepFn: null,
      fetchAdNetworkFn: (db, dom, opts) => fetchAndCacheDomainAdNetwork(db, dom, {
        ...opts, existingRow: null, deferPersist: true,
        fetchAdsTxtFn: (d) => fetchAdsTxt(d, { fetchImpl: async () => { throw new DOMException('timeout', 'TimeoutError'); } })
      })
    });
    assert.deepEqual([underThreshold.zeroResponseDomains, underThreshold.shardTotalResponses], [4, 0]);

    // C) Ads runner: 5 zero-response + 1 WAF 403 -> shardTotalResponses=1 -> does NOT trip
    const partialOk = await runDomainAdsEnrich(noopSql, {
      candidateDomains: sixDomains, sleepFn: null,
      fetchAdNetworkFn: (db, dom, opts) => fetchAndCacheDomainAdNetwork(db, dom, {
        ...opts, existingRow: null, deferPersist: true,
        fetchAdsTxtFn: (d) => fetchAdsTxt(d, {
          fetchImpl: async () => {
            if (d === 'd6.com') return new Response('WAF', { status: 403 });
            throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
          }
        })
      })
    });
    assert.deepEqual([partialOk.zeroResponseDomains, partialOk.shardTotalResponses], [5, 1]);

    // D) Ads runner: 6x WAF 403, 6x 404, 6x NXDOMAIN SsrfBlockedError, 6x IPv6 ENETUNREACH -> NEVER trip
    const nonTripImpls = [
      async () => new Response('Blocked', { status: 403 }),
      async () => new Response('Not Found', { status: 404 }),
      async () => { throw new SsrfBlockedError('NXDOMAIN', { reason: 'DNS_LOOKUP_FAILED' }); },
      async () => { throw Object.assign(new Error('ENETUNREACH'), { code: 'ENETUNREACH' }); }
    ];
    for (const impl of nonTripImpls) {
      const res = await runDomainAdsEnrich(noopSql, {
        candidateDomains: sixDomains, sleepFn: null,
        fetchAdNetworkFn: (db, dom, opts) => fetchAndCacheDomainAdNetwork(db, dom, {
          ...opts, existingRow: null, deferPersist: true,
          fetchAdsTxtFn: (d) => fetchAdsTxt(d, { fetchImpl: impl })
        })
      });
      assert.equal(res.zeroResponseDomains, 0);
    }

    // E) Ads runner: softWallClockHit or signal.aborted suppresses outage throw
    const abortCtrl = new AbortController();
    const abortedAds = await runDomainAdsEnrich(noopSql, {
      candidateDomains: sixDomains, batchSize: 5, sleepFn: null, signal: abortCtrl.signal,
      fetchAdNetworkFn: (db, dom, opts) => fetchAndCacheDomainAdNetwork(db, dom, {
        ...opts, existingRow: null, deferPersist: true,
        fetchAdsTxtFn: (d) => {
          if (d === 'd5.com') abortCtrl.abort();
          return fetchAdsTxt(d, { fetchImpl: async () => { throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }); } });
        }
      })
    });
    assert.equal(abortedAds.zeroResponseDomains, 5);

    // F) WHOIS runner: >=5 zero-response + 0 shard responses -> THROWS; 5 zero-response + 1 redacted 404 -> PASSES
    await assert.rejects(() => runDomainWhoisEnrich(noopSql, {
      candidateDomains: sixDomains, sleepFn: null,
      fetchAgeFn: (db, dom, opts) => fetchAndCacheDomainAge(db, dom, {
        ...opts, existingRow: null, deferPersist: true,
        resolveDatesFn: (d) => resolveDomainRegistrationDates(d, {
          fetchImpl: async () => { throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }); },
          queryWhoisSocketFn: async () => null
        })
      })
    }), /\[DomainWhois\] Stage 5 transport outage detected/i);

    const whoisPartial = await runDomainWhoisEnrich(noopSql, {
      candidateDomains: sixDomains, sleepFn: null,
      fetchAgeFn: (db, dom, opts) => fetchAndCacheDomainAge(db, dom, {
        ...opts, existingRow: null, deferPersist: true,
        resolveDatesFn: (d) => resolveDomainRegistrationDates(d, {
          fetchImpl: async () => (d === 'd6.com' ? new Response('{}', { status: 404 }) : Promise.reject(Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }))),
          queryWhoisSocketFn: async () => null
        })
      })
    });
    assert.deepEqual([whoisPartial.zeroResponseDomains, whoisPartial.shardTotalResponses], [5, 1]);

    // G) WHOIS runner: softWallClockHit suppresses outage throw even if >=5 zero-response occurred before deadline
    const whoisSoftClock = await runDomainWhoisEnrich(noopSql, {
      candidateDomains: ['w1.com', 'w2.com', 'w3.com', 'w4.com', 'w5.com', 'w6.com'], batchSize: 5, deadlineMs: Date.now() + 25,
      sleepFn: async () => { await new Promise((r) => setTimeout(r, 40)); },
      fetchAgeFn: (db, dom, opts) => fetchAndCacheDomainAge(db, dom, {
        ...opts, existingRow: null, deferPersist: true,
        resolveDatesFn: (d) => resolveDomainRegistrationDates(d, {
          fetchImpl: async () => { throw new DOMException('timeout', 'TimeoutError'); }, queryWhoisSocketFn: async () => null
        })
      })
    });
    assert.deepEqual([whoisSoftClock.softWallClockHit, whoisSoftClock.zeroResponseDomains], [true, 5]);
  });
});
