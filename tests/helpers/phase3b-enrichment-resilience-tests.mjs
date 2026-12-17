/**
 * tests/helpers/phase3b-enrichment-resilience-tests.mjs
 *
 * Behavioral verification suite for Phase 3B Pillar 3B-4 & Pillar 3B-5 (< 480 LOC, 0 node:fs):
 *  1. Multi-tier WHOIS resolution order (HTTPS RDAP -> Port-43 Socket WHOIS -> Domainee -> 2 MiB crt.sh),
 *     linkless bypass, NULL-wipe immunity, and 24h failed age cooldown.
 *  2. Ads.txt `#` comment stripping, strict `managerdomain=`, DIRECT vs RESELLER AdSense precedence,
 *     200-HTML/SPA/WAF-header interstitial immunity, clean 404/410 absence rules, and Sacred Non-Overwrite Law.
 *  3. Unified 24h failed/shielded cooldown across all 4 layers (live fetcher, SQL due predicates,
 *     post-crawl probe, CLI planner/runner), immediate manual re-scans + anti-abuse 429, 14d resolved refresh,
 *     and fail-closed workspace-scoped CLI arg parsing.
 *  4. Pillar 3B-5 Index-Only `(workspace_id, domain)` rollup queries with zero `LOWER()`/`TRIM()` wrapping.
 */

import assert from 'node:assert/strict';

import {
  CRT_SH_MAX_BYTES,
  resolveDomainRegistrationDates
} from '../../src/modules/domains/whois-transport.mjs';
import { fetchAndCacheDomainAge } from '../../src/modules/domains/whois-resolver.mjs';
import {
  getDatabaseEnrichmentStats,
  enrichNextUncheckedBatch
} from '../../src/modules/domains/whois-age-service.mjs';
import {
  KNOWN_AD_NETWORKS,
  isHtmlOrChallengeBody,
  parseAdsTxtContent
} from '../../src/modules/domains/ad-network-parser.mjs';
import { fetchAdsTxt } from '../../src/modules/domains/ad-network-http.mjs';
import { fetchAndCacheDomainAdNetwork } from '../../src/modules/domains/ad-network-fetcher.mjs';
import {
  enrichMissingAdNetworksBatch,
  getDatabaseMonetizationStats,
  enrichNextUncheckedAdsBatch
} from '../../src/modules/domains/ad-network-service.mjs';
import {
  DOMAIN_RETRY_COOLDOWN_MINUTES,
  DOMAIN_RETRY_COOLDOWN_MS,
  buildWhoisDueWhereFrag,
  buildAdsDueWhereFrag,
  queryDomainsWithDossierSet,
  queryAllowedDomainsInWorkspace,
  domainFactsEligibleCteSql
} from '../../src/modules/domains/enrichment-scope-sql.mjs';
import { execComposedSql } from '../../src/modules/domains/rollup-workspace-scope.mjs';
import { probeDomainsDue } from '../../src/modules/fanout/fanout-due-probes.mjs';
import { _resetManualEnrichCooldownForTest } from '../../src/routes/domains-enrichment-routes.mjs';
import { parseDomainEnrichArgs, runDomainEnrichPlan } from '../../scripts/domain-enrich.mjs';
import { checkPinBackedRollupDue, runDomainAdsEnrich } from '../../scripts/lib/domain-enrich-runners.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './mock-harness.mjs';

const WORKSPACES = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

function flattenSqlFrag(frag) {
  let text = '';
  let values = [];
  execComposedSql((strings, ...vals) => {
    text = strings.join('?');
    values = vals;
    return [];
  }, ['', ''], frag);
  return { text, values };
}

export async function runWhoisMultiTierAndNullWipeTests() {
  assert.equal(DOMAIN_RETRY_COOLDOWN_MINUTES, 1440);
  assert.equal(DOMAIN_RETRY_COOLDOWN_MS, 24 * 60 * 60 * 1000);

  // 1. Deterministic 4-tier order: Direct RDAP -> rdap.org HTTPS RDAP -> Port-43 Socket WHOIS -> Domainee -> 2 MiB crt.sh
  const trace1 = [];
  const t1 = await resolveDomainRegistrationDates('alpha-direct.com', {
    fetchImpl: async (url) => {
      trace1.push(url);
      if (url.includes('rdap.verisign.com')) {
        return new Response(JSON.stringify({
          events: [
            { eventAction: 'registration', eventDate: '2017-05-10T00:00:00Z' },
            { eventAction: 'expiration', eventDate: '2029-05-10T00:00:00Z' }
          ]
        }), { status: 200, headers: { 'content-type': 'application/rdap+json' } });
      }
      throw new Error('Should short-circuit after Tier 1a');
    },
    queryWhoisSocketFn: async () => { throw new Error('Should not hit socket WHOIS when RDAP succeeds'); }
  });
  assert.deepEqual([t1.source, t1.created, trace1.length], ['verisign', '2017-05-10T00:00:00.000Z', 1]);

  // Tier 1a direct Identity Digital RDAP (.io) & Tier 1b rdap.org bootstrap (.se) both run BEFORE Socket WHOIS
  for (const [dom, expectedSource] of [['brand-studio.io', 'identity_digital'], ['brand-studio.se', 'https_rdap']]) {
    const tr = [];
    const res = await resolveDomainRegistrationDates(dom, {
      fetchImpl: async (url) => {
        tr.push(url);
        return new Response(JSON.stringify({ events: [{ eventAction: 'created', eventDate: '2019-08-01T00:00:00Z' }] }), { status: 200, headers: { 'content-type': 'application/rdap+json' } });
      },
      queryWhoisSocketFn: async () => { tr.push('socket'); return null; }
    });
    assert.equal(res.source, expectedSource);
    assert.equal(tr.includes('socket'), false, `RDAP for ${dom} must run before Port-43 Socket WHOIS`);
  }

  // Tier 2 Port-43 Socket WHOIS fallback when RDAP unavailable/redacted
  const trace2 = [];
  const t2 = await resolveDomainRegistrationDates('craft-makers.co', {
    fetchImpl: async (url) => {
      trace2.push(url);
      return new Response('{}', { status: 404 });
    },
    queryWhoisSocketFn: async (dom) => {
      trace2.push(`socket:${dom}`);
      return 'Domain Name: craft-makers.co\nCreation Date: 2016-02-14T12:00:00Z\nRegistry Expiry Date: 2028-02-14T12:00:00Z\n';
    }
  });
  assert.equal(t2.source, 'whois_socket');
  assert.equal(t2.created, '2016-02-14T12:00:00.000Z');
  assert.equal(t2.expires, '2028-02-14T12:00:00.000Z');
  assert.equal(trace2.some((u) => u.includes('domainee') || u.includes('crt.sh')), false);

  // Tier 3 Domainee fallback -> Tier 4 bounded 2 MiB crt.sh earliest-cert lower bound ONLY when Tiers 1-3 fail
  const trace4 = [];
  const t4 = await resolveDomainRegistrationDates('privacy-redacted.de', {
    fetchImpl: async (url) => {
      trace4.push(url);
      if (url.includes('crt.sh')) {
        return new Response(JSON.stringify([
          { not_before: '2023-06-01T00:00:00Z' },
          { not_before: '2020-03-15T00:00:00Z' },
          { not_before: '2024-01-01T00:00:00Z' }
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 503 });
    },
    queryWhoisSocketFn: async () => { trace4.push('socket'); return null; }
  });
  assert.equal(t4.source, 'crt_sh');
  assert.equal(t4.created, '2020-03-15T00:00:00.000Z');
  assert.ok(trace4[0].includes('rdap.org') && trace4[1] === 'socket' && trace4[2].includes('domainee') && trace4[3].includes('crt.sh'));

  // Oversized > 2 MiB crt.sh rejected safely -> returns source: null (never bogus 'domainee')
  const t4Over = await resolveDomainRegistrationDates('giant-certs.de', {
    fetchImpl: async (url) => {
      if (url.includes('crt.sh')) {
        return new Response('[]', { status: 200, headers: { 'content-length': String(CRT_SH_MAX_BYTES + 1024) } });
      }
      return new Response('', { status: 404 });
    },
    queryWhoisSocketFn: async () => null
  });
  assert.deepEqual([t4Over.created, t4Over.source], [null, null]);

  // 2. Linkless bucket bypasses ALL WHOIS & ads.txt network probes (0 outbound calls)
  let probeCalls = 0;
  for (const linkless of ['uploaded by user', 'Uploaded by user', 'uploaded-by-user', 'organic']) {
    const resWhois = await resolveDomainRegistrationDates(linkless, {
      fetchImpl: async () => { probeCalls += 1; return new Response('{}', { status: 200 }); },
      queryWhoisSocketFn: async () => { probeCalls += 1; return null; }
    });
    assert.deepEqual([resWhois.created, resWhois.source], [null, null]);
    const resAds = await fetchAdsTxt(linkless, {
      fetchImpl: async () => { probeCalls += 1; return new Response('', { status: 200 }); }
    });
    assert.equal(resAds.status, KNOWN_AD_NETWORKS.ORGANIC_UNLINKED);
    assert.equal(await fetchAndCacheDomainAge(createMockSql(() => []), linkless), null);
    assert.equal(await fetchAndCacheDomainAdNetwork(createMockSql(() => []), linkless), null);
  }
  assert.equal(probeCalls, 0, 'Linkless bucket must fire 0 external network probes');

  // 3. WHOIS Null-Wipe Immunity & Authoritative Date Protection + 24h failed cache gate
  const whoisSql = createMockSql((q) => {
    if (/INSERT INTO domain_facts/i.test(q)) {
      return [{
        domain: 'stable-age.com',
        domain_created_at: '2017-01-01T00:00:00.000Z',
        domain_expires_at: '2029-01-01T00:00:00.000Z',
        age_days: 3300,
        age_years: 9.03,
        lookup_source: 'verisign',
        lookup_status: 'resolved',
        age_status: 'resolved'
      }];
    }
    return [];
  });
  const preservedAge = await fetchAndCacheDomainAge(whoisSql, 'stable-age.com', {
    forceRefresh: true,
    workspaceId: 2,
    resolveDatesFn: async () => ({ created: null, updated: null, expires: null, source: null })
  });
  assert.equal(preservedAge.domain_created_at, '2017-01-01T00:00:00.000Z');
  assert.equal(preservedAge.lookup_status, 'resolved');
  const ageUpsert = whoisSql.calls.find((c) => /INSERT INTO domain_facts/i.test(c.sql));
  assert.match(ageUpsert.sql, /EXCLUDED\.lookup_source\s*=\s*'crt_sh'[\s\S]*domain_facts\.domain_created_at\s+IS\s+NOT\s+NULL/i);
  assert.match(ageUpsert.sql, /domain_facts\.domain_created_at\s+IS\s+NOT\s+NULL\s+OR\s+domain_facts\.age_days\s+IS\s+NOT\s+NULL\s+THEN\s+'resolved'/i);

  const ageCacheSql = createMockSql(() => []);
  await fetchAndCacheDomainAge(ageCacheSql, 'failed-recent.com', { fastPath: true });
  assert.ok(ageCacheSql.calls[0].values.includes(1440), 'On-demand WHOIS cache gate must bind 1440 minutes (24h)');
}

export async function runAdsTxtHtmlImmunityAndNonOverwriteTests() {
  // 1. Parser: # comment stripping, strict managerdomain=, DIRECT vs RESELLER AdSense precedence
  assert.equal(parseAdsTxtContent('google.com, pub-1122334455667788, RESELLER, f08c47fec0942fa0').network, 'affiliate_only');
  assert.equal(parseAdsTxtContent('google.com, pub-1122334455667788, DIRECT, f08c47fec0942fa0').network, 'adsense');
  assert.equal(parseAdsTxtContent('ownerdomain=ezoic-review-blog.com\ngoogle.com, pub-1122334455667788, DIRECT').network, 'adsense');
  assert.equal(parseAdsTxtContent('managerdomain=bad..host\nmanagerdomain=1.2.3.4\ngoogle.com, pub-1122334455667788, DIRECT').network, 'adsense');

  const managedPartners = [
    ['managerdomain=journeymv.com', 'journey'],
    ['managerdomain=scripts.mediavine.com', 'mediavine'],
    ['raptive.com, 123, DIRECT', 'raptive'],
    ['managerdomain=ezoic.ai', 'ezoic'],
    ['monumetric.com, 123, DIRECT', 'monumetric'],
    ['shemedia.com, 123, DIRECT', 'shemedia'],
    ['freestar.io, 123, DIRECT', 'freestar'],
    ['managerdomain=intergi.com', 'playwire'],
    ['managerdomain=snigelweb.com', 'snigel'],
    ['hbagency.it, 123, DIRECT', 'hbagency']
  ];
  for (const [line, expectedNet] of managedPartners) {
    const res = parseAdsTxtContent(`${line}\ngoogle.com, pub-1122334455667788, DIRECT, f08c47fec0942fa0`);
    assert.equal(res.network, expectedNet, `Higher-precedence partner ${expectedNet} must beat standalone AdSense`);
    assert.equal(res.primary_pub_id, 'pub-1122334455667788');
  }

  // Defense-in-depth HTML rejection directly in parseAdsTxtContent
  assert.equal(isHtmlOrChallengeBody('<!doctype html><html><body>Homepage</body></html>'), true);
  assert.equal(parseAdsTxtContent('<div id="root"></div><script src="/bundle.js"></script>').network, 'protected');

  // 2. 200-HTML / SPA / WAF headers / 403 / 429 / 503 / challenged-404 -> protected; clean 404/410 & plain-text -> not_found/resolved
  const shieldedCases = [
    ['HTTP 403', () => new Response('Forbidden', { status: 403 })],
    ['HTTP 429', () => new Response('Too Many Requests', { status: 429 })],
    ['HTTP 503', () => new Response('Service Unavailable', { status: 503 })],
    ['WAF cf-mitigated on 200', () => new Response('mediavine.com, 1, DIRECT', { status: 200, headers: { 'cf-mitigated': 'challenge' } })],
    ['WAF x-sucuri-block on 404', () => new Response('Not Found', { status: 404, headers: { 'x-sucuri-block': '1' } })],
    ['HTTP 200 text/html content-type', () => new Response('hello world', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })],
    ['HTTP 200 <!doctype html>', () => new Response('<!DOCTYPE html><html><head><title>Home</title></head><body>Hi</body></html>', { status: 200 })],
    ['HTTP 200 SPA catch-all shell', () => new Response('<div id="app"></div><script type="module" src="/main.js"></script>', { status: 200 })],
    ['HTTP 200 non-streaming HTML body', () => ({ ok: true, status: 200, headers: new Headers(), text: async () => '<html><body>Catch-all</body></html>' })],
    ['HTTP 404 Cloudflare challenge body', () => new Response('<html><body>Attention Required! Cloudflare Challenge</body></html>', { status: 404 })]
  ];
  for (const [label, mkRes] of shieldedCases) {
    const out = await fetchAdsTxt('shielded-blog.com', { fetchImpl: async () => mkRes() });
    assert.deepEqual([out.ok, out.status], [false, 'protected'], `${label} must classify as protected (never affiliate_only/not_found)`);
  }

  for (const code of [404, 410]) {
    const cleanAbsence = await fetchAdsTxt('no-ads-blog.com', {
      fetchImpl: async () => new Response('<html><head><title>404 Not Found</title></head><body>Not Found</body></html>', { status: code })
    });
    assert.deepEqual([cleanAbsence.ok, cleanAbsence.status, cleanAbsence.httpStatus], [true, 'not_found', code]);
  }

  const plainEmpty = await fetchAdsTxt('affiliate-blog.com', {
    fetchImpl: async () => new Response('# Affiliate links only\n', { status: 200, headers: { 'content-type': 'text/plain' } })
  });
  assert.deepEqual([plainEmpty.ok, plainEmpty.status], [true, 'resolved']);
  assert.equal(parseAdsTxtContent(plainEmpty.content).network, 'affiliate_only');

  // 3. Sacred Non-Overwrite Law: transient 403/429/5xx, timeout, HTML-200, AND 404/410 NEVER overwrite prior resolved display network
  const existingMediavine = {
    domain: 'prime-publisher.com', current_ad_network: 'mediavine', ad_network: 'mediavine',
    ad_manager_domain: 'mediavine.com', primary_pub_id: 'pub-999888777', previous_ad_network: null,
    switched_at: null, ad_switched_at: null, network_history: [], ad_network_history: [],
    ads_txt_status: 'resolved', raw_header_snippet: 'Mediavine Publisher Network',
    ads_checked_at: '2025-01-01T00:00:00.000Z', checked_at: '2025-01-01T00:00:00.000Z'
  };
  const hostileResponses = [
    { ok: false, status: 'protected', content: '', httpStatus: 403 },
    { ok: false, status: 'protected', content: '', httpStatus: 429 },
    { ok: false, status: 'protected', content: '', httpStatus: 503 },
    { ok: false, status: 'protected', content: '', httpStatus: 200 },
    { ok: false, status: 'failed', content: '', error: 'Timeout after 6000ms' },
    { ok: true, status: 'resolved', content: '<!doctype html><html><body>SPA</body></html>', httpStatus: 200 },
    { ok: true, status: 'not_found', content: '', httpStatus: 404 },
    { ok: true, status: 'not_found', content: '', httpStatus: 410 }
  ];
  for (const fetchOutcome of hostileResponses) {
    const adSql = createMockSql((q) => {
      if (!/INSERT INTO domain_facts/i.test(q) && /FROM domain_facts/i.test(q)) return [existingMediavine];
      return [];
    });
    const res = await fetchAndCacheDomainAdNetwork(adSql, 'prime-publisher.com', {
      forceRefresh: true,
      workspaceId: 2,
      fetchAdsTxtFn: async () => fetchOutcome
    });
    assert.equal(res.ad_network, 'mediavine');
    assert.equal(res.ad_manager_domain, 'mediavine.com');
    assert.equal(res.primary_pub_id, 'pub-999888777');
    assert.equal(res.ads_txt_status, 'resolved');
    assert.equal(res.previous_ad_network, null, 'Must never record false Ex-mediavine switch');
    assert.deepEqual(res.network_history, []);
    const upsertCall = adSql.calls.find((c) => /INSERT INTO domain_facts/i.test(c.sql));
    assert.ok(upsertCall && upsertCall.values.includes('mediavine') && upsertCall.values.includes('mediavine.com'));
  }

  // Authentic switch (mediavine -> raptive) DOES record switch history cleanly
  const switchSql = createMockSql((q) => (!/INSERT INTO domain_facts/i.test(q) && /FROM domain_facts/i.test(q) ? [existingMediavine] : []));
  const switched = await fetchAndCacheDomainAdNetwork(switchSql, 'prime-publisher.com', {
    forceRefresh: true,
    workspaceId: 2,
    fetchAdsTxtFn: async () => ({ ok: true, status: 'resolved', content: 'cafemedia.com, 77777, DIRECT\ngoogle.com, pub-999888777, DIRECT\n', httpStatus: 200 })
  });
  assert.equal(switched.ad_network, 'raptive');
  assert.equal(switched.previous_ad_network, 'mediavine');
  assert.equal(switched.network_history.length, 1);

  // Clean 404 on domain with NO prior display network DOES classify as affiliate_only; affiliate_only -> mediavine does NOT emit Ex-affiliate_only
  const fresh404 = await fetchAndCacheDomainAdNetwork(createMockSql(() => []), 'fresh-affiliate.com', {
    forceRefresh: true, workspaceId: 2, fetchAdsTxtFn: async () => ({ ok: true, status: 'not_found', content: '', httpStatus: 404 })
  });
  assert.equal(fresh404.ad_network, 'affiliate_only');
  const affToMv = await fetchAndCacheDomainAdNetwork(
    createMockSql((q) => (!/INSERT INTO domain_facts/i.test(q) && /FROM domain_facts/i.test(q) ? [{ ...existingMediavine, current_ad_network: 'affiliate_only', ad_network: 'affiliate_only', ad_manager_domain: null, primary_pub_id: null }] : [])),
    'fresh-affiliate.com',
    { forceRefresh: true, workspaceId: 2, fetchAdsTxtFn: async () => ({ ok: true, status: 'resolved', content: 'mediavine.com, 123, DIRECT\n', httpStatus: 200 }) }
  );
  assert.deepEqual([affToMv.ad_network, affToMv.previous_ad_network, affToMv.network_history.length], ['mediavine', null, 0]);

  // Batch & Pin-authorized upsert paths also enforce Sacred Non-Overwrite Law
  const batchRes = await enrichMissingAdNetworksBatch(
    createMockSql((q) => (!/INSERT INTO domain_facts/i.test(q) && /FROM domain_facts/i.test(q) ? [existingMediavine] : [])),
    ['prime-publisher.com'],
    5,
    { forceRefresh: true, workspaceId: 2, delayFn: async () => {}, fetchAdFn: (db, d, o) => fetchAndCacheDomainAdNetwork(db, d, { ...o, fetchAdsTxtFn: async () => ({ ok: false, status: 'protected', content: '', httpStatus: 200 }) }) }
  );
  assert.equal(batchRes.results[0].ad_network, 'mediavine');
}

export async function runFourLayerCooldownCliAndIndexOnlyTests() {
  // 1. Layer (a): Live fetcher freshness gate (24h for failed & protected, 14d for resolved, immediate on forceRefresh)
  for (const statusNet of ['failed', 'protected']) {
    let fetched = 0;
    const within24hSql = createMockSql(() => [{
      domain: 'cooldown-site.com', current_ad_network: statusNet, ad_network: statusNet,
      ads_txt_status: statusNet, ads_elapsed_secs: 12 * 3600, db_now: new Date().toISOString()
    }]);
    const c1 = await fetchAndCacheDomainAdNetwork(within24hSql, 'cooldown-site.com', {
      fetchAdsTxtFn: async () => { fetched += 1; return { ok: true, status: 'resolved', content: '' }; }
    });
    assert.deepEqual([c1.cached, fetched], [true, 0], `${statusNet} within 24h must remain cached`);

    const past24hSql = createMockSql((q) => (!/INSERT INTO domain_facts/i.test(q) && /FROM domain_facts/i.test(q) ? [{
      domain: 'cooldown-site.com', current_ad_network: statusNet, ad_network: statusNet,
      ads_txt_status: statusNet, ads_elapsed_secs: 25 * 3600, db_now: new Date().toISOString()
    }] : []));
    await fetchAndCacheDomainAdNetwork(past24hSql, 'cooldown-site.com', {
      fetchAdsTxtFn: async () => { fetched += 1; return { ok: true, status: 'resolved', content: 'mediavine.com, 1, DIRECT\n' }; }
    });
    assert.equal(fetched, 1, `${statusNet} past 24h must retry`);
  }

  let resolvedFetched = 0;
  const resolved10dSql = createMockSql(() => [{
    domain: 'resolved-site.com', current_ad_network: 'mediavine', ad_network: 'mediavine',
    ads_txt_status: 'resolved', ads_elapsed_secs: 10 * 86400, db_now: new Date().toISOString()
  }]);
  const r10 = await fetchAndCacheDomainAdNetwork(resolved10dSql, 'resolved-site.com', {
    fetchAdsTxtFn: async () => { resolvedFetched += 1; return { ok: true, status: 'resolved', content: '' }; }
  });
  assert.deepEqual([r10.cached, resolvedFetched], [true, 0], 'Resolved domain must keep 14d refresh cycle');

  // 2. Manual single-domain route anti-abuse protection (immediate first 3, 4th burst -> 429) + pin-authorized Sacred Non-Overwrite SQL
  _resetManualEnrichCooldownForTest();
  const routeSql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) return WORKSPACES;
    if (/\bAS allowed\b/i.test(q)) return [{ allowed: true }];
    if (/FROM universal_master_pins WHERE pin_id =/i.test(q)) return [{ clean_domain: 'repin-auth.com', domain: 'repin-auth.com' }];
    if (/\bAS owned\b/i.test(q)) return [{ owned: true, anchor_ts: '2025-01-01T00:00:00Z' }];
    if (!/INSERT INTO domain_facts/i.test(q) && /FROM domain_facts/i.test(q)) {
      return [{
        domain: 'manual-scan.com', current_ad_network: 'mediavine', ad_network: 'mediavine', ad_manager_domain: 'mediavine.com',
        primary_pub_id: 'pub-777', ads_txt_status: 'resolved', lookup_status: 'resolved', age_status: 'resolved',
        domain_created_at: '2018-01-01T00:00:00.000Z', age_days: 2800, age_years: 7.66, ads_checked_at: new Date().toISOString(), ads_elapsed_secs: 5
      }];
    }
    if (/INSERT INTO domain_facts/i.test(q) && /RETURNING/i.test(q)) {
      return [{
        domain: 'repin-auth.com', domain_created_at: '2018-01-01T00:00:00.000Z', age_days: 2800, age_years: 7.66,
        lookup_status: 'resolved', age_status: 'resolved', ad_network: 'mediavine', ad_manager_domain: 'mediavine.com',
        primary_pub_id: 'pub-777', previous_ad_network: null, ad_switched_at: null, ad_network_history: [], ads_txt_status: 'resolved'
      }];
    }
    return [];
  });
  const app = makeTestApp({ sql: routeSql });
  try {
    const hdr = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };
    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({ method: 'POST', url: '/api/domains/enrich-ads', headers: hdr, payload: { domain: 'manual-scan.com', force: true } });
      assert.equal(res.statusCode, 200, `Manual force re-scan #${i + 1} must run immediately`);
    }
    const burst4 = await app.inject({ method: 'POST', url: '/api/domains/enrich-ads', headers: hdr, payload: { domain: 'manual-scan.com', force: true } });
    assert.equal(burst4.statusCode, 429, '4th rapid manual force re-scan inside 60s must return 429 anti-abuse');
    assert.equal(burst4.json().error, 'RATE_LIMITED');
    const pinEnrich = await app.inject({ method: 'POST', url: '/api/domains/enrich', headers: hdr, payload: { domain: 'repin-auth.com', pin_id: '900111222333', force: false } });
    assert.equal(pinEnrich.statusCode, 200);
    const pinUpsert = routeSql.calls.find((c) => /INSERT INTO domain_facts/i.test(c.sql) && /ad_network_history\s*=\s*CASE/i.test(c.sql) && /domain_created_at\s*=\s*COALESCE/i.test(c.sql));
    assert.ok(pinUpsert, 'Pin-authorized persistPinAuthorizedDomainFacts must enforce both WHOIS null-wipe immunity and ads Sacred Non-Overwrite Law');
    assert.match(pinUpsert.sql, /ad_network_history\s*=\s*CASE\s+WHEN\s+EXCLUDED\.ad_network\s+IS\s+NULL\s+OR/i, 'Pin-authorized upsert must preserve ad_network_history when EXCLUDED.ad_network IS NULL');
    assert.match(pinUpsert.sql, /EXCLUDED\.lookup_source\s*=\s*'crt_sh'[\s\S]*domain_facts\.domain_created_at\s+IS\s+NOT\s+NULL/i, 'Pin-authorized upsert must prevent crt_sh from degrading authoritative registrar dates');
    assert.match(pinUpsert.sql, /domain_facts\.domain_created_at\s+IS\s+NOT\s+NULL\s+OR\s+domain_facts\.age_days\s+IS\s+NOT\s+NULL\s+THEN\s+'resolved'/i, 'Pin-authorized upsert must include age_days IS NOT NULL in resolved status guard');
  } finally {
    _resetManualEnrichCooldownForTest();
    await app.close();
  }

  // 3. Layers (b), (c), (d): Unified 24h SQL predicates across due-SQL, fanout probe, CLI planner, and CLI runner
  const whoisDueSql = flattenSqlFrag(buildWhoisDueWhereFrag({ forceRefresh: false })).text;
  const adsDueSql = flattenSqlFrag(buildAdsDueWhereFrag({ forceRefresh: false })).text;
  assert.match(whoisDueSql, /INTERVAL '24 hours'/i);
  assert.equal(/INTERVAL '(?:60 minutes|30 days)'/i.test(whoisDueSql), false);
  assert.match(adsDueSql, /df\.ad_network IN \('failed', 'protected'\)[\s\S]*INTERVAL '24 hours'/i);
  assert.match(adsDueSql, /INTERVAL '14 days'/i);
  assert.equal(/INTERVAL '(?:60 minutes|7 days)'/i.test(adsDueSql), false);

  const batchAdsSql = createMockSql((q) => (/AS total_domains/i.test(q) ? [{ total_domains: 0, total_checked: 0 }] : []));
  await enrichNextUncheckedAdsBatch(batchAdsSql, { workspaceId: 2 });
  assert.match(batchAdsSql.calls[0].sql, /INTERVAL '24 hours'/i);
  assert.equal(/INTERVAL '(?:60 minutes|7 days)'/i.test(batchAdsSql.calls[0].sql), false);

  const batchWhoisSql = createMockSql((q) => (/AS total_domains/i.test(q) ? [{ total_domains: 0, checked_domains: 0 }] : []));
  await enrichNextUncheckedBatch(batchWhoisSql, { workspaceId: 2 });
  assert.match(batchWhoisSql.calls[0].sql, /INTERVAL '24 hours'/i);

  const probeSql = createMockSql(() => [{ has_due: false }]);
  await probeDomainsDue(probeSql, { workspaceId: 2 });
  const probeQ = probeSql.calls[0].sql;
  assert.match(probeQ, /whois_checked_at[\s\S]*INTERVAL '24 hours'[\s\S]*ads_checked_at[\s\S]*INTERVAL '24 hours'/i);
  assert.equal(/whois_checked_at[^)]*60 minutes|ads_checked_at[^)]*60 minutes|INTERVAL '7 days'/i.test(probeQ), false);
  assert.match(probeQ, /dir\.workspace_id\s*=\s*\$\d+/i);
  assert.ok(/dir\.domain\s*<>\s*(?:'uploaded by user'|\$\d+)/i.test(probeQ) || probeSql.calls[0].values.includes('uploaded by user'));
  assert.ok(probeSql.calls[0].values.some((v) => v === 'uploaded by user' || (Array.isArray(v) && v.includes('uploaded by user'))));
  assert.equal(/LOWER\s*\(\s*dir\.domain\s*\)/i.test(probeQ), false);

  // Layer (d): CLI arg validation fails closed on invalid workspace/folder IDs and preserves strict workspace scoping
  assert.equal(parseDomainEnrichArgs(['--mode=ads', '--workspace-id=2'], {}).workspaceId, 2);
  assert.equal(parseDomainEnrichArgs(['--mode=all'], { WORKSPACE_ID: 'all' }).workspaceId, null);
  for (const badArg of ['--workspace-id=abc', '--workspace-id=0', '--workspace-id=-3', '--folder-id=bad']) {
    assert.throws(() => parseDomainEnrichArgs(['--mode=ads', badArg], {}), /Invalid --(?:workspace|folder)-id/);
  }

  const planSql = createMockSql(() => [{ cnt: 0, needs_rollup: false }]);
  const planZero = await runDomainEnrichPlan(planSql, parseDomainEnrichArgs(['--plan', '--mode=all', '--workspace-id=2'], {}));
  assert.deepEqual([planZero.hasWork, planZero.dueCount, planZero.shardCount], [false, 0, 0]);
  assert.ok(planSql.calls.every((c) => c.values.includes(2)), 'CLI --plan must bind explicit workspaceId=2 on every query');
  assert.match(planSql.calls[0].sql, /INTERVAL '24 hours'/i);
  assert.match(planSql.calls[1].sql, /INTERVAL '24 hours'/i);

  const runnerCalls = [];
  const runnerSql = createMockSql((q) => {
    if (/FROM domain_intelligence_rollup/i.test(q)) return [{ total_domains: 1, total_checked: 0 }];
    if (/SELECT sed\.domain/i.test(q)) return runnerCalls.length === 0 ? [{ domain: 'ws2-only.com' }] : [];
    return [];
  });
  await runDomainAdsEnrich(runnerSql, {
    workspaceId: 2,
    batchSize: 5,
    sleepFn: null,
    fetchAdNetworkFn: async (_db, dom, opts) => {
      runnerCalls.push({ dom, opts });
      return { domain: dom, current_ad_network: 'mediavine', cached: true };
    }
  });
  assert.deepEqual(runnerCalls, [{ dom: 'ws2-only.com', opts: { forceRefresh: false, throwOnDbError: true, workspaceId: 2 } }]);
  assert.match(runnerSql.calls.find((c) => /SELECT sed\.domain/i.test(c.sql)).sql, /INTERVAL '24 hours'/i);

  // 4. Pillar 3B-5 Index-Only (workspace_id, domain) queries (zero LOWER/TRIM on rollup.domain)
  const idxSql = createMockSql(() => []);
  await getDatabaseEnrichmentStats(idxSql, { workspaceId: 2 });
  await getDatabaseMonetizationStats(idxSql, { workspaceId: 2 });
  await queryDomainsWithDossierSet(idxSql, 2, ['example.com']);
  await queryAllowedDomainsInWorkspace(idxSql, ['example.com'], 2);
  await checkPinBackedRollupDue(idxSql, { workspaceId: 2 });
  const eligFrag = domainFactsEligibleCteSql(idxSql, 'example.com', { workspaceId: 2 });
  assert.match(eligFrag.text, /FROM domain_intelligence_rollup dir/i);
  assert.ok(/dir\.domain\s*<>\s*(?:'uploaded by user'|\$\d+)/i.test(eligFrag.text));
  assert.ok(eligFrag.values.some((v) => v === 'uploaded by user' || (Array.isArray(v) && v.includes('uploaded by user'))));
  for (const call of idxSql.calls) {
    if (/domain_intelligence_rollup/i.test(call.sql)) {
      assert.ok((/domain\s*<>\s*\$\d+/i.test(call.sql) && call.values.includes('uploaded by user')) || /domain\s*<>\s*'uploaded by user'/i.test(call.sql));
      assert.equal(/LOWER\s*\(\s*(?:[a-z_]+\.)?domain\s*\)|TRIM\s*\(\s*(?:[a-z_]+\.)?domain\s*\)/i.test(call.sql), false);
    }
  }
  const dossierCall = idxSql.calls.find((c) => /WITH candidates AS MATERIALIZED/i.test(c.sql));
  assert.ok(dossierCall, 'queryDomainsWithDossierSet must use rollup_and_direct + unrolled fallback');
  assert.match(dossierCall.sql, /rollup_and_direct AS MATERIALIZED[\s\S]*(?:FROM|JOIN) domain_intelligence_rollup r[\s\S]*unrolled AS MATERIALIZED/i);
}
