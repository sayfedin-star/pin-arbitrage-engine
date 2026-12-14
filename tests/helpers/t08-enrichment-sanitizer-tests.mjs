/**
 * tests/helpers/t08-enrichment-sanitizer-tests.mjs
 *
 * Extracted behavioral tests for Suite 08 Part 2:
 * Ads.txt parsing & mocked fetcher, WHOIS/RDAP & SSRF-guarded socket,
 * enrichment stats & partial-batch pagination, niche-agnostic angles,
 * and Phase 4A.6 P2-4 domain wire URL sanitization.
 */

import assert from 'node:assert/strict';

import { normalizeExternalDomain } from '../../src/domain/pin-intelligence-domain.mjs';
import {
  PINTEREST_INTERNAL_DOMAIN_SQL_REGEX,
  isPinterestInternalDomain
} from '../../src/modules/domains/domain-constants.mjs';
import {
  KNOWN_AD_NETWORKS,
  parseAdsTxtContent,
  fetchAdsTxt,
  fetchAndCacheDomainAdNetwork,
  getDatabaseMonetizationStats,
  enrichNextUncheckedAdsBatch
} from '../../src/modules/domains/ad-network-service.mjs';
import {
  CRT_SH_MAX_BYTES,
  readBoundedJsonResponse,
  queryWhoisSocket,
  queryWhoisHttpsRdap,
  fetchAndCacheDomainAge,
  getDatabaseEnrichmentStats,
  enrichNextUncheckedBatch
} from '../../src/modules/domains/whois-age-service.mjs';
import {
  detectMarketingAngle,
  getDomainDeepDossier
} from '../../src/modules/domains/dossier-blueprint-service.mjs';
import { decodeSafeDomainUrl } from '../../src/modules/domains/dossier-blueprint-matrices.mjs';
import { consolidateDomainPins } from '../../src/modules/domains/dossier-blueprint-aggregators.mjs';
import { createMockSql } from './mock-harness.mjs';
import { EXTERNAL_DOMAINS_MUST_STAY_VISIBLE } from './t08-rollup-idor-tests.mjs';

export async function runAdsTxtAndWhoisTests() {
  const sqlInternalRe = new RegExp(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, 'i');
  for (const internalDom of [
    'pinterest.com',
    'www.pinterest.com',
    'pinterest.fr',
    'co.uk.pinterest.com',
    'i.pinimg.com',
    's-media-cache-ak0.pinimg.co.uk',
    'cdn.pinimg.fr',
    'pin.it'
  ]) {
    assert.equal(isPinterestInternalDomain(internalDom), true, `Expected internal domain ${internalDom} excluded`);
    const stripped = internalDom.toLowerCase().replace(/^www\./, '');
    assert.equal(sqlInternalRe.test(stripped), true, `Expected SQL regex to exclude ${internalDom}`);
  }
  for (const externalDom of [...EXTERNAL_DOMAINS_MUST_STAY_VISIBLE, 'uploaded by user']) {
    assert.equal(isPinterestInternalDomain(externalDom), false, `Expected external domain ${externalDom} preserved`);
    assert.equal(sqlInternalRe.test(externalDom.toLowerCase()), false, `Expected SQL regex to preserve ${externalDom}`);
  }
  assert.equal(normalizeExternalDomain('https://amzn.to/3xyz'), 'amzn.to');
  assert.equal(normalizeExternalDomain('https://bit.ly/3xyz'), 'bit.ly');

  // Pinterest internal hosts blocked in enrichment
  const emptySql = createMockSql(() => []);
  assert.equal(await fetchAndCacheDomainAge(emptySql, 'pinterest.com'), null);
  assert.equal(await fetchAndCacheDomainAdNetwork(emptySql, 'i.pinimg.com'), null);

  // Wave 5.4: # comment stripping & managerdomain= validation
  assert.equal(KNOWN_AD_NETWORKS.MEDIAVINE, 'mediavine');
  const commentedOnly = [
    '# Former network: raptive.com, 12345, DIRECT',
    '# mediavine.com, 99999, RESELLER',
    'google.com, pub-1122334455667788, DIRECT, f08c47fec0942fa0 # adsense comment'
  ].join('\n');
  const parsedCommented = parseAdsTxtContent(commentedOnly);
  assert.equal(parsedCommented.network, 'adsense');
  assert.equal(parsedCommented.primary_pub_id, 'pub-1122334455667788');

  const parsedInvalidMgr = parseAdsTxtContent('managerdomain=not a valid domain!!/evil\nmediavine.com, 554433, DIRECT');
  assert.equal(parsedInvalidMgr.manager_domain, 'mediavine.com');
  assert.equal(parsedInvalidMgr.network, 'mediavine');

  const parsedValidMgr = parseAdsTxtContent('managerdomain=scripts.custom-ad-mgr.com\ngoogle.com, pub-1122334455667788, DIRECT');
  assert.equal(parsedValidMgr.manager_domain, 'scripts.custom-ad-mgr.com');

  // Behavioral mocked fetchAdsTxt (200 resolved, HTML Cloudflare challenge -> protected, 404 -> not_found, localhost -> SSRF blocked)
  const ads200 = await fetchAdsTxt('example.com', {
    fetchImpl: async () => new Response('mediavine.com, 554433, DIRECT\n', { status: 200 })
  });
  assert.equal(ads200.ok, true);
  assert.equal(ads200.status, 'resolved');
  assert.match(ads200.content, /mediavine\.com/);

  const adsCf = await fetchAdsTxt('example.com', {
    fetchImpl: async () => new Response('<!DOCTYPE html><html><body>Cloudflare Challenge</body></html>', { status: 200 })
  });
  assert.equal(adsCf.ok, false);
  assert.equal(adsCf.status, 'protected');

  const ads404 = await fetchAdsTxt('example.com', {
    fetchImpl: async () => new Response('Not Found', { status: 404 })
  });
  assert.equal(ads404.ok, true);
  assert.equal(ads404.status, 'not_found');

  const adsSsrf = await fetchAdsTxt('localhost');
  assert.equal(adsSsrf.ok, false);
  assert.equal(adsSsrf.status, 'failed');
  assert.match(adsSsrf.error, /Blocked unsafe target/i);

  // Behavioral readBoundedJsonResponse, mocked queryWhoisHttpsRdap, and SSRF-blocked queryWhoisSocket
  assert.ok(CRT_SH_MAX_BYTES > 0);
  const bounded = await readBoundedJsonResponse(
    new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
    4096
  );
  assert.deepEqual(bounded, { ok: true });

  const rdapOk = await queryWhoisHttpsRdap('example.com', {
    fetchImpl: async () => new Response(JSON.stringify({
      events: [
        { eventAction: 'registration', eventDate: '2018-03-10T00:00:00Z' },
        { eventAction: 'last changed', eventDate: '2026-01-05T00:00:00Z' },
        { eventAction: 'expiration', eventDate: '2029-03-10T00:00:00Z' }
      ]
    }), { status: 200, headers: { 'content-type': 'application/rdap+json' } })
  });
  assert.equal(rdapOk.createdAt, '2018-03-10T00:00:00Z');
  assert.equal(rdapOk.updatedAt, '2026-01-05T00:00:00Z');
  assert.equal(rdapOk.expiresAt, '2029-03-10T00:00:00Z');

  let rdap404Cancelled = false;
  const rdap404 = await queryWhoisHttpsRdap('missing.example', {
    fetchImpl: async () => ({
      ok: false,
      status: 404,
      bodyUsed: false,
      body: { cancel: async () => { rdap404Cancelled = true; } }
    })
  });
  assert.equal(rdap404, null);
  assert.equal(rdap404Cancelled, true);

  assert.equal(await queryWhoisSocket(''), null);
  assert.equal(
    await queryWhoisSocket('example.io', {
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }]
    }),
    null,
    'WHOIS socket resolving to loopback must fail closed via SSRF guard'
  );
}

export async function runStatsBatchAndAnglesTests() {
  const whoisStatsSql = createMockSql(() => [{
    total_domains: 5,
    checked_domains: 5,
    resolved_domains: 5,
    failed_domains: 0,
    unchecked_domains: 0,
    percent_complete: 100
  }]);
  await getDatabaseEnrichmentStats(whoisStatsSql);
  assert.ok(whoisStatsSql.calls[0].sql.includes("domain <> 'uploaded by user'"));
  assert.equal(/LOWER\s*\(\s*(?:r\.)?domain\s*\)/i.test(whoisStatsSql.calls[0].sql), false, 'Rollup stats query must avoid LOWER(domain) to preserve Index-Only Scan');

  const adsStatsSql = createMockSql(() => [{ total_domains: 5, total_checked: 5 }]);
  await getDatabaseMonetizationStats(adsStatsSql);
  assert.ok(adsStatsSql.calls[0].sql.includes("domain <> 'uploaded by user'"));
  assert.equal(/LOWER\s*\(\s*(?:r\.)?domain\s*\)/i.test(adsStatsSql.calls[0].sql), false, 'Monetization rollup stats query must avoid LOWER(domain) to preserve Index-Only Scan');

  // Wave 5.8 #5: enrichment batches keep is_complete: false when full SQL batch (2/2) had 1 malformed row dropped
  const makeFullBatchWithMalformedSql = (mode) => createMockSql((q) => {
    if (/SELECT (?:sed|agg)\.domain/i.test(q)) {
      return [{ domain: 'validblog.com' }, { domain: 'not a valid domain' }];
    }
    if (/FROM (?:domain_facts|domain_intelligence_rollup)/i.test(q) && /WHERE domain =/i.test(q)) {
      if (mode === 'whois') {
        return [{
          domain: 'validblog.com',
          age_days: 365,
          age_years: 1.0,
          lookup_status: 'resolved',
          age_status: 'resolved',
          whois_checked_at: new Date().toISOString()
        }];
      }
      return [{
        domain: 'validblog.com',
        ad_network: 'mediavine',
        ads_txt_status: 'found',
        ads_checked_at: new Date().toISOString()
      }];
    }
    if (/AS unchecked_domains|AS total_domains/i.test(q)) {
      return [{
        total_domains: 10,
        resolved_domains: 5,
        failed_domains: 0,
        unchecked_domains: 5,
        checked_domains: 5
      }];
    }
    return [];
  });

  const whoisBatchRes = await enrichNextUncheckedBatch(makeFullBatchWithMalformedSql('whois'), { batchSize: 2, concurrency: 1 });
  assert.equal(whoisBatchRes.batch_size, 1);
  assert.equal(whoisBatchRes.is_complete, false);

  const adsBatchRes = await enrichNextUncheckedAdsBatch(makeFullBatchWithMalformedSql('ads'), { batchSize: 2, concurrency: 1 });
  assert.equal(adsBatchRes.batch_size, 1);
  assert.equal(adsBatchRes.is_complete, false);

  // Wave 5.8 #7: Niche-agnostic detectMarketingAngle + organic vault canonicalization
  const wellnessAngle = detectMarketingAngle({ title: 'Minimalist morning wellness routine' });
  assert.equal(wellnessAngle.angle.includes('Keto'), false);
  const aestheticAngle = detectMarketingAngle({ title: 'Cozy minimalist home decor inspiration' });
  assert.equal(aestheticAngle.angle.includes('Skillet'), false);

  const organicDossier = await getDomainDeepDossier(createMockSql(() => []), 'Uploaded by user');
  assert.equal(organicDossier.domain, 'uploaded by user');
  assert.equal(organicDossier.age_info.domain, 'uploaded by user');
  assert.equal(organicDossier.ad_info.domain, 'uploaded by user');
}

export function runDomainWireSanitizerTests() {
  const validImg = 'https://i.pinimg.com/736x/aa/bb/domain-safe.jpg';
  const validDest = 'https://example.com/article?a=1&b=2';

  assert.equal(decodeSafeDomainUrl('javascript:alert(1)'), '');
  assert.equal(decodeSafeDomainUrl('&#106;avascript:alert(1)'), '');
  assert.equal(decodeSafeDomainUrl('java&#x09;script:alert(1)'), '');
  assert.equal(decodeSafeDomainUrl('//evil.example.com/xss.jpg'), '');
  assert.equal(decodeSafeDomainUrl(validImg), validImg);

  const { pinsMap } = consolidateDomainPins({
    serpPins: [
      {
        pin_id: '701000000001',
        keyword_id: 10,
        keyword_name: 'boho decor',
        rank_position: 1,
        title: 'Poison SERP Pin',
        image_url: '&#106;avascript:alert(1)',
        destination_url: 'java&#x09;script:alert(2)',
        saves: 500
      },
      {
        pin_id: '701000000002',
        keyword_id: 10,
        keyword_name: 'boho decor',
        rank_position: 2,
        title: 'Safe SERP Pin',
        image_url: validImg,
        destination_url: 'https://example.com/article?a=1&amp;b=2',
        saves: 400
      }
    ],
    umpPins: [
      // Attempt to overwrite empty image_url on existing SERP pin with poisoned image_url
      {
        pin_id: '701000000001',
        title: 'Poison Master Merge',
        image_url: 'java&#x09;script:alert(3)',
        destination_url: 'javascript:alert(4)',
        saves: 500
      },
      // Discovered unranked pin with poisoned image_url should be sanitized cleanly
      {
        pin_id: '701000000003',
        title: 'Poison Tracked Pin',
        image_url: 'javascript:alert(5)',
        destination_url: '&#106;avascript:alert(6)',
        saves: 300
      },
      // Discovered unranked pin with valid CDN image_url should stay visible in pinsMap
      {
        pin_id: '701000000004',
        title: 'Safe Tracked Pin',
        image_url: validImg,
        destination_url: validDest,
        saves: 250
      }
    ]
  });

  assert.equal(pinsMap.get('701000000001').image_url, '');
  assert.equal(pinsMap.get('701000000001').destination_url, '');
  assert.equal(pinsMap.get('701000000002').image_url, validImg);
  assert.equal(pinsMap.get('701000000002').destination_url, validDest);
  const poisonedTracked = pinsMap.get('701000000003');
  const safeTracked = pinsMap.get('701000000004');
  assert.ok(safeTracked && safeTracked.image_url === validImg && safeTracked.destination_url === validDest);
  assert.ok(poisonedTracked && poisonedTracked.image_url === '' && poisonedTracked.destination_url === '');
  assert.equal(/javascript:|&#106;/i.test(JSON.stringify([...pinsMap.values()])), false);
}
