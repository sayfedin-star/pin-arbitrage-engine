/**
 * tests/helpers/t35-cutover-domain-outage-tests.mjs
 *
 * Extracted behavioral regression tests for Suite 35 round-1 bounce-back closure:
 * - Batch domain enrichment DB-outage propagation (503, 0 outbound fetches)
 * - Workspace-scoped domainFactsEligibleCteSql forwarding across batch/unchecked WHOIS & ads.txt
 * - domains-helpers getErrorStatus (statusCode + 57P01/53300 -> 503) & secret-redacted warnings
 * - ads-status & enrich-status transient PG outage -> 503
 * - isPgProgrammingError sqlState / wrapped-message detection & non-5-char 429 safety
 */

import assert from 'node:assert/strict';

import { IMAGE_SIG_RE } from '../../src/domain/pin-intelligence-domain.mjs';
import {
  PINTEREST_INTERNAL_DOMAIN_SQL_REGEX,
  PINTEREST_INTERNAL_HOST_RE
} from '../../src/modules/domains/domain-constants.mjs';
import {
  enrichMissingDomainsBatch,
  enrichNextUncheckedBatch
} from '../../src/modules/domains/whois-age-service.mjs';
import {
  enrichMissingAdNetworksBatch,
  enrichNextUncheckedAdsBatch
} from '../../src/modules/domains/ad-network-service.mjs';
import {
  getErrorStatus,
  queryAllowedDomainSet,
  queryPinnedDomainSet
} from '../../src/routes/domains-helpers.mjs';
import {
  getTrendsCacheEntry,
  isPgProgrammingError
} from '../../src/modules/keywords/trends-cache.mjs';
import {
  queryFoldersListWithCounts,
  querySingleFolderWithCounts
} from '../../src/modules/keywords/folders-read-sql.mjs';
import { querySinglePassBreakoutRadar } from '../../src/modules/pulse/pulse-single-pass-sql.mjs';
import { computePulseActiveCoverage } from '../../src/modules/pulse/pulse-payload-builder.mjs';
import { queryAutocompleteDomains } from '../../src/modules/search/autocomplete-queries.mjs';
import { buildAuthSignatureDictionary } from '../../src/modules/keywords/serp-guest-resolver.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';

const WS_HEADERS = (wid) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

const TWO_WORKSPACES = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

function makePgError(message, props = {}) {
  return Object.assign(new Error(message), props);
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

export async function runDomainBatchOutageAndWorkspaceScopeTests() {
  const pgShutdownErr = makePgError('terminating connection due to administrator command', { code: '57P01' });

  // 1. Batch enrich-age & enrich-ads + ads-status & enrich-status surface 503 on 57P01 with 0 outbound HTTP
  const outageSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) return TWO_WORKSPACES;
    if (q.includes('WITH requested AS') && q.includes('SELECT r.domain FROM requested r')) {
      const requested = Array.isArray(vals[0]) ? vals[0] : [];
      return requested.map((d) => ({ domain: d }));
    }
    if (q.includes('FROM domain_facts')) throw pgShutdownErr;
    if (q.includes('FROM domain_intelligence_rollup')) throw pgShutdownErr;
    return [];
  });

  let outboundCount = 0;
  const app = makeTestApp({ sql: outageSql });
  try {
    await withMockedGlobalFetch(async () => {
      outboundCount++;
      return new Response('should never fire during PG outage', { status: 200 });
    }, async () => {
      for (const ep of ['/api/domains/enrich-age', '/api/domains/enrich-ads']) {
        const res = await app.inject({
          method: 'POST', url: ep, headers: WS_HEADERS(1),
          payload: JSON.stringify({ domains: ['owned.com'] })
        });
        assert.equal(res.statusCode, 503, `${ep} batch must return 503 on 57P01 outage`);
      }
      for (const statusEp of ['/api/domains/ads-status', '/api/domains/enrich-status']) {
        const res = await app.inject({ method: 'GET', url: statusEp, headers: WS_HEADERS(1) });
        assert.equal(res.statusCode, 503, `${statusEp} must return 503 on 57P01 outage`);
      }
    });
    assert.equal(outboundCount, 0, 'Batch enrichment must fire 0 outbound fetches during PG outage');
  } finally {
    await app.close();
  }

  // 2. Workspace-scoped options & throwOnDbError forwarded through batch & unchecked WHOIS/ads services (100% offline, 0 DNS/HTTP)
  const makeUncheckedSql = () => createMockSql((q) => {
    if (/SELECT sed\.domain/i.test(q)) return [{ domain: 'ws2-owned.com' }];
    if (/AS total_domains/i.test(q)) {
      return [{ total_domains: 1, checked_domains: 1, total_checked: 1, resolved_domains: 1, failed_domains: 0, unchecked_domains: 0, percent_complete: 100 }];
    }
    return [];
  });

  const capturedOpts = [];
  const spyFetchAge = async (_db, dom, opts) => {
    capturedOpts.push({ kind: 'age', dom, opts });
    return { domain: dom, lookup_status: 'resolved', cached: true };
  };
  const spyFetchAd = async (_db, dom, opts) => {
    capturedOpts.push({ kind: 'ad', dom, opts });
    return { domain: dom, current_ad_network: 'mediavine', cached: true };
  };

  await enrichMissingDomainsBatch(makeUncheckedSql(), ['ws2-owned.com'], 5, {
    forceRefresh: true, throwOnDbError: true, workspaceId: 2, delayFn: async () => {}, fetchAgeFn: spyFetchAge
  });
  await enrichMissingAdNetworksBatch(makeUncheckedSql(), ['ws2-owned.com'], 5, {
    forceRefresh: true, throwOnDbError: true, workspaceId: 2, delayFn: async () => {}, fetchAdFn: spyFetchAd
  });
  await enrichNextUncheckedBatch(makeUncheckedSql(), {
    workspaceId: 2, batchSize: 1, concurrency: 1, forceRefresh: true, fetchAgeFn: spyFetchAge
  });
  await enrichNextUncheckedAdsBatch(makeUncheckedSql(), {
    workspaceId: 2, batchSize: 1, concurrency: 1, forceRefresh: true, fetchAdFn: spyFetchAd
  });

  assert.equal(capturedOpts.length, 4);
  for (const entry of capturedOpts) {
    assert.equal(entry.dom, 'ws2-owned.com');
    assert.equal(entry.opts.workspaceId, 2, `${entry.kind} batch must forward workspaceId=2`);
    assert.equal(entry.opts.throwOnDbError, true, `${entry.kind} batch must forward throwOnDbError=true`);
    assert.equal(entry.opts.forceRefresh, true);
  }

  // 3. domains-helpers getErrorStatus + redacted warnings
  assert.equal(getErrorStatus({ statusCode: 409 }), 409);
  assert.equal(getErrorStatus({ status: 404 }), 404);
  assert.equal(getErrorStatus(makePgError('admin shutdown', { code: '57P01' })), 503);
  assert.equal(getErrorStatus(makePgError('too many clients', { code: '53300' })), 503);
  assert.equal(getErrorStatus(new Error('boom')), 500);

  const secretErrSql = createMockSql(() => {
    throw new Error('failed connecting to postgres://pae:topsecretpass@10.0.0.5:5432/pae');
  });
  const { messages: allowWarns } = await captureConsoleWarn(async () => {
    await assert.rejects(() => queryAllowedDomainSet(secretErrSql, 1));
    await assert.rejects(() => queryPinnedDomainSet(secretErrSql, 1, null));
  });
  assert.ok(allowWarns.length >= 2);
  for (const w of allowWarns) {
    assert.equal(w.includes('topsecretpass'), false, 'domains-helpers warnings must redact secrets');
  }
}

export async function runPgProgrammingErrorMatcherTests() {
  assert.equal(isPgProgrammingError(makePgError('syntax error', { code: '42601' })), true);
  assert.equal(isPgProgrammingError(makePgError('undef col', { sqlState: '42703' })), true);
  assert.equal(isPgProgrammingError(makePgError('dup key', { sqlState: '23505' })), true);
  assert.equal(isPgProgrammingError(makePgError('bad int', { code: '22P02' })), true);
  assert.equal(isPgProgrammingError(new Error('invalid input syntax for type integer: "abc"')), true);
  assert.equal(isPgProgrammingError(new Error('column "bogus" does not exist')), true);
  assert.equal(isPgProgrammingError(new Error('relation "missing_tbl" does not exist')), true);
  assert.equal(isPgProgrammingError(new Error('jsonb_to_recordset call failed')), true);

  assert.equal(isPgProgrammingError(makePgError('rate limited', { code: 429 })), false);
  assert.equal(isPgProgrammingError(makePgError('rate limited', { code: '429' })), false);
  assert.equal(isPgProgrammingError(makePgError('unprocessable', { code: '422' })), false);
  assert.equal(isPgProgrammingError(makePgError('admin shutdown', { code: '57P01' })), false);
  assert.equal(isPgProgrammingError(new Error('connection timeout')), false);

  const sqlStateSql = createMockSql(() => { throw makePgError('bad col', { sqlState: '42703' }); });
  await assert.rejects(() => getTrendsCacheEntry(sqlStateSql, { cacheKind: 'term_trends', filterKey: 'pasta' }), (e) => e.sqlState === '42703');

  const wrappedMsgSql = createMockSql(() => { throw new Error('column "missing_col" does not exist'); });
  await assert.rejects(() => getTrendsCacheEntry(wrappedMsgSql, { cacheKind: 'term_trends', filterKey: 'pasta' }), /does not exist/);

  const rateLimitSql = createMockSql(() => { throw makePgError('upstream 429', { code: '429' }); });
  const { result: miss, messages } = await captureConsoleWarn(() =>
    getTrendsCacheEntry(rateLimitSql, { cacheKind: 'term_trends', filterKey: 'pasta' })
  );
  assert.equal(miss.hit, false);
  assert.equal(messages.length, 1);
}

export async function runCanonicalRegexSsotTests() {
  const validSig = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  assert.equal(IMAGE_SIG_RE.test(validSig), true);
  assert.equal(IMAGE_SIG_RE.test(validSig.toUpperCase()), false);
  assert.equal(IMAGE_SIG_RE.test('short'), false);

  const dict = buildAuthSignatureDictionary([
    { type: 'pin', id: '1234567890123', image_signature: validSig, domain: 'example.com' },
    { type: 'pin', id: '1234567890124', image_signature: 'INVALID_SIG', domain: 'example.com' }
  ]);
  assert.equal(dict.has(validSig), true);
  assert.equal(dict.size, 1);

  assert.equal(PINTEREST_INTERNAL_HOST_RE.test('pinterest.com'), true);
  assert.equal(PINTEREST_INTERNAL_HOST_RE.test('i.pinimg.co.uk'), true);
  assert.equal(PINTEREST_INTERNAL_HOST_RE.test('pin.it'), true);
  assert.equal(PINTEREST_INTERNAL_HOST_RE.test('youtube.com'), false);

  const cov = computePulseActiveCoverage({
    allActivePins: [
      { pin_id: '1', sources: ['active_serp'], clean_domain: 'i.pinimg.com' },
      { pin_id: '2', sources: ['active_serp'], clean_domain: 'pinterest.fr' },
      { pin_id: '3', sources: ['active_serp'], clean_domain: 'pin.it' },
      { pin_id: '4', sources: ['active_serp'], clean_domain: 'youtube.com' },
      { pin_id: '5', sources: ['active_serp'], clean_domain: 'amzn.to' }
    ],
    activeSerpRows: [{ full_count: 5 }]
  });
  assert.equal(cov.liveDomainCount, 2, 'Pulse coverage must exclude Pinterest internal hosts and retain external domains');

  const sql = createMockSql(() => []);
  await queryFoldersListWithCounts(sql, { projectId: 'default', wid: 1 });
  await querySingleFolderWithCounts(sql, { fid: 1, wid: 1 });
  await querySinglePassBreakoutRadar(sql, { wid: 1, folderIdNum: null, windowParam: '24h' });
  await queryAutocompleteDomains(sql, { wid: 1, norm: { matchPattern: '%a%', prefixPattern: 'a%' }, lim: 10 });
  for (const call of sql.calls.filter((c) => !/SET LOCAL jit/i.test(c.sql))) {
    assert.ok(call.values.includes(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX), 'Query must bind canonical PINTEREST_INTERNAL_DOMAIN_SQL_REGEX');
  }
}
