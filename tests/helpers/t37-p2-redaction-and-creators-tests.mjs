/**
 * tests/helpers/t37-p2-redaction-and-creators-tests.mjs
 *
 * Pure behavioral regression helpers for Suite 37:
 * - B-1: All 11 `src/modules/creators/*` auxiliary SQL catch sites rethrow fatal PG SQLSTATEs (`42703` / `23503`)
 * - C-P2-2 + Siblings: Non-CI (`GITHUB_ACTIONS` unset) `redactSecrets(redactText(...))` scrubbing across
 *   domain enrichment, trends-client, typeahead, trends-service, and Stage-0 keyword expansion
 * - B-2: Direct return secret redaction + PG programming error rethrow in `trends-popular-pins` & `trends-service`
 * - C-1: `BaseSearchResource/get` `page_size: 25` parity in `fetchPinterestTrendsPopularPins`
 */

import assert from 'node:assert/strict';

import { getOrSyncBoardDetail } from '../../src/modules/creators/boards-detail.mjs';
import {
  syncCompetitorBoardPins,
  syncAllCompetitorBoardPins
} from '../../src/modules/creators/boards-pins-sync.mjs';
import { getCompetitorBoards } from '../../src/modules/creators/boards-read-and-detail.mjs';
import { listCompetitorAccountPins } from '../../src/modules/creators/creator-pins-list.mjs';
import { persistCompetitorSyncArtifacts } from '../../src/modules/creators/competitors-sync-persist.mjs';
import { upsertCompetitorPins, syncCompetitorPins } from '../../src/modules/creators/creator-ingest.mjs';
import { quickPulseCreator, syncFullCreatorCatalog } from '../../src/modules/creators/creator-harvest-and-archive.mjs';
import { fetchAndCacheDomainAge } from '../../src/modules/domains/whois-resolver.mjs';
import { fetchAndCacheDomainAdNetwork } from '../../src/modules/domains/ad-network-fetcher.mjs';
import { resolveDomainRegistrationDates } from '../../src/modules/domains/whois-transport.mjs';
import {
  clearTrendsTermImagesCache,
  fetchTrendsTermImages
} from '../../src/core/pinterest/trends-client.mjs';
import { fetchKeywordTypeahead } from '../../src/modules/keywords/typeahead.mjs';
import { fetchPinterestTrends } from '../../src/modules/keywords/trends-service.mjs';
import { fetchPinterestTrendsPopularPins } from '../../src/modules/keywords/trends-popular-pins.mjs';
import { runStage1ExpansionSlice } from '../../scripts/lib/keyword-fleet-expansion.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';

const SECRET_DSN = 'postgres://pae:TopSecretP2Pass88@db.internal:5432/pae';
const SECRET_SESS = '_pinterest_sess=raw_cookie_secret_val_99';
const makePgErr = (code, msg) => Object.assign(new Error(msg), { code });

async function withCapturedConsoleOutsideCi(fn) {
  const prevGha = process.env.GITHUB_ACTIONS;
  const prevRedact = process.env.PAE_CI_REDACT;
  const origWarn = console.warn;
  const origError = console.error;
  const warns = [];
  const errors = [];
  delete process.env.GITHUB_ACTIONS;
  delete process.env.PAE_CI_REDACT;
  console.warn = (...args) => warns.push(args.map(String).join(' '));
  console.error = (...args) => errors.push(args.map(String).join(' '));
  try {
    const result = await fn();
    return { result, warns, errors };
  } finally {
    console.warn = origWarn;
    console.error = origError;
    if (prevGha === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = prevGha;
    if (prevRedact === undefined) delete process.env.PAE_CI_REDACT;
    else process.env.PAE_CI_REDACT = prevRedact;
  }
}

export async function runCreatorAuxFatalPgRethrowTests() {
  const colErr = () => makePgErr('42703', 'column "missing_col" does not exist');
  const fkErr = () => makePgErr('23503', 'insert or update violates foreign key constraint');

  // 1. boards-detail.mjs:204 (board persist inside runInTx)
  const boardDetailSql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_a', has_full_sweep: true }];
    if (/INSERT INTO competitor_boards/i.test(q)) throw colErr();
    return [];
  });
  const boardHtml = '<script>{"initialReduxState":{"boards":{"777111":{"id":"777111","name":"Dinners","url":"/chef_a/dinners/","pin_count":10}}}}</script>';
  await withMockedGlobalFetch(
    async () => new Response(boardHtml, { status: 200, headers: { 'content-type': 'text/html' } }),
    async () => {
      await assert.rejects(
        () => getOrSyncBoardDetail(boardDetailSql, 'chef_a', 'dinners', { allowScrape: true, forceRefresh: true, hasFullSweep: true }),
        (e) => e.code === '42703'
      );
    }
  );

  // 2. boards-pins-sync.mjs:240 (recomputeBoardTotalsAndGains)
  const statsFatalSql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_a' }];
    if (/UPDATE public\.competitor_boards/i.test(q)) throw colErr();
    return [];
  });
  await assert.rejects(
    () => syncCompetitorBoardPins(statsFatalSql, 10, 'chef_a', { board_id: 'b1', name: 'Dinners', pin_count: 0 }, { usePidgets: false, useBoardFeed: false }),
    (e) => e.code === '42703'
  );

  // 3. boards-pins-sync.mjs:299 (resolve_profile numeric lookup)
  const resolveProfFatalSql = createMockSql((q) => {
    if (/SELECT id, username FROM competitor_profiles/i.test(q)) throw colErr();
    return [];
  });
  await assert.rejects(
    () => syncAllCompetitorBoardPins(resolveProfFatalSql, 10, '', { syncBoardsFirst: false, usePidgets: false, useBoardFeed: false }),
    (e) => e.code === '42703'
  );

  // 4. boards-pins-sync.mjs:346 (load_boards query)
  const loadBoardsFatalSql = createMockSql((q) => {
    if (/FROM competitor_boards/i.test(q)) throw colErr();
    return [];
  });
  await assert.rejects(
    () => syncAllCompetitorBoardPins(loadBoardsFatalSql, 10, 'chef_a', { syncBoardsFirst: false, usePidgets: false, useBoardFeed: false }),
    (e) => e.code === '42703'
  );

  // 5. boards-read-and-detail.mjs:350 (board cover fallback query)
  const coverFatalSql = createMockSql((q) => {
    if (/SELECT id FROM competitor_profiles/i.test(q)) return [{ id: 10 }];
    if (/FROM competitor_boards cb/i.test(q)) return [{ id: 1, competitor_id: 10, board_id: 'b1', name: 'Salads', pin_count: 5, metadata: {} }];
    if (/SELECT DISTINCT ON \(LOWER\(TRIM\((?:ump\.)?board_name\)\)\)/i.test(q)) throw colErr();
    return [];
  });
  await assert.rejects(
    () => getCompetitorBoards(coverFatalSql, 10, { username: 'chef_a', hasFullSweep: true }),
    (e) => e.code === '42703'
  );

  // 6. creator-pins-list.mjs:149 (primary domain inference fallback)
  const pinListFatalSql = createMockSql((q) => {
    if (/WITH direct_pins AS/i.test(q)) throw colErr();
    return [];
  });
  await assert.rejects(
    () => listCompetitorAccountPins(pinListFatalSql, 10, {
      workspaceId: 1, hasFullSweep: true, prefetchedProfile: { id: 10, username: 'chef_a', website_url: '' }
    }),
    (e) => e.code === '42703'
  );

  // 7. competitors-sync-persist.mjs:42 (catalog rollup query)
  const aggFatalSql = createMockSql((q) => {
    if (/FROM competitor_board_pins cbp/i.test(q)) throw colErr();
    return [];
  });
  await assert.rejects(
    () => persistCompetitorSyncArtifacts(aggFatalSql, { updated: { id: 10, monthly_reach: 1000, profile_views: 2000 }, isPulseOnly: false }),
    (e) => e.code === '42703'
  );

  // 8. competitors-sync-persist.mjs:144 (initial_boards upsert FK violation)
  const initBoardsFatalSql = createMockSql((q) => {
    if (/INSERT INTO competitor_boards/i.test(q)) throw fkErr();
    return [];
  });
  await assert.rejects(
    () => persistCompetitorSyncArtifacts(initBoardsFatalSql, {
      updated: { id: 10, monthly_reach: 1000, profile_views: 2000 },
      isPulseOnly: false,
      initialBoards: [{ board_id: 'b100', name: 'Dinners', url: '/chef_a/dinners/', pin_count: 5 }]
    }),
    (e) => e.code === '23503'
  );

  // 9. creator-ingest.mjs:72 (upsertCompetitorPins board lookup)
  const boardLookupFatalSql = createMockSql((q) => {
    if (/SELECT board_id, name[\s\S]*FROM competitor_boards/i.test(q)) throw colErr();
    return [];
  });
  await assert.rejects(
    () => upsertCompetitorPins(boardLookupFatalSql, 10, [{ pin_id: '900000000001', title: 'Pasta', board_name: 'Dinners', save_count: 10 }]),
    (e) => e.code === '42703'
  );

  // 10. creator-ingest.mjs:286 (known-pin preload)
  const knownFatalSql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_a', monthly_reach: 5000, profile_views: 9000, last_synced_at: new Date().toISOString() }];
    if (/SELECT DISTINCT pin_id/i.test(q)) throw colErr();
    return [];
  });
  await assert.rejects(
    () => syncCompetitorPins(knownFatalSql, 10, 'chef_a', { mode: 'incremental', fetchActivityPinsFn: async () => ({ ok: true, pins: [], nextBookmark: '-end-' }) }),
    (e) => e.code === '42703'
  );

  // 11. creator-ingest.mjs:413 (board_backfill INSERT)
  const backfillFatalSql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_a', monthly_reach: 5000, profile_views: 9000, last_synced_at: new Date().toISOString() }];
    if (/INSERT INTO competitor_boards/i.test(q)) throw fkErr();
    return [];
  });
  await assert.rejects(
    () => syncCompetitorPins(backfillFatalSql, 10, 'chef_a', { mode: 'daily', fetchActivityPinsFn: async () => ({ ok: true, pins: [], nextBookmark: '-end-' }) }),
    (e) => e.code === '23503'
  );

  // 12..16. Outer creator sync orchestrator catches propagate fatal PG SQLSTATE 42703 instead of swallowing
  await assert.rejects(
    () => syncAllCompetitorBoardPins(createMockSql(() => []), 10, 'chef_a', {
      syncBoardsFirst: true,
      syncBoardsFn: async () => { throw colErr(); },
      usePidgets: false,
      useBoardFeed: false
    }),
    (e) => e.code === '42703'
  );
  const boardFeedOuterSql = createMockSql((q) => {
    if (/FROM competitor_boards/i.test(q)) return [{ board_id: 'b1', name: 'Dinners', pin_count: 0 }];
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_a' }];
    if (/UPDATE public\.competitor_boards/i.test(q)) throw colErr();
    return [];
  });
  await assert.rejects(
    () => syncAllCompetitorBoardPins(boardFeedOuterSql, 10, 'chef_a', { syncBoardsFirst: false, usePidgets: false, useBoardFeed: false }),
    (e) => e.code === '42703'
  );
  await assert.rejects(
    () => syncFullCreatorCatalog(loadBoardsFatalSql, 10, 'chef_a', { syncBoardsFirst: false, incremental: true }),
    (e) => e.code === '42703'
  );
  const createdMergeFatalSql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_a', monthly_reach: 5000, profile_views: 9000, last_synced_at: new Date().toISOString() }];
    if (/SELECT DISTINCT pin_id/i.test(q)) throw colErr();
    return [];
  });
  await assert.rejects(
    () => syncFullCreatorCatalog(createdMergeFatalSql, 10, 'chef_a', { syncBoardsFirst: false, incremental: true }),
    (e) => e.code === '42703'
  );
  const pulseOuterSql = createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_a' }];
    return [];
  });
  await assert.rejects(
    () => quickPulseCreator(pulseOuterSql, 10, '', {
      syncCompetitorProfileFn: async () => ({ id: 10, username: 'chef_a' }),
      syncCompetitorBoardsFn: async () => { throw colErr(); }
    }),
    (e) => e.code === '42703'
  );
}

export async function runRedactionAndTrendsClosureTests() {
  const secretMsg = `connection failed ${SECRET_DSN} ${SECRET_SESS}`;

  // C-P2-2: whois-resolver & ad-network-fetcher DB read + DB persist catches redact secrets OUTSIDE CI
  const whoisReadSql = createMockSql(() => { throw new Error(secretMsg); });
  const { errors: whoisReadErrs } = await withCapturedConsoleOutsideCi(async () => {
    await assert.rejects(() => fetchAndCacheDomainAge(whoisReadSql, 'secretblog.com', { fastPath: true, throwOnDbError: true }));
  });
  assert.ok(whoisReadErrs.some((l) => l.includes('[REDACTED_DATABASE_URL]') && !l.includes('TopSecretP2Pass88')));

  const whoisWriteSql = createMockSql((q) => {
    if (/INSERT INTO domain_facts/i.test(q)) throw new Error(secretMsg);
    return [];
  });
  const { errors: whoisWriteErrs } = await withCapturedConsoleOutsideCi(async () => {
    await assert.rejects(() => fetchAndCacheDomainAge(whoisWriteSql, 'secretblog.com', {
      forceRefresh: true,
      resolveDatesFn: async () => ({ created: '2020-01-01T00:00:00.000Z', updated: null, expires: null, ageDays: 1000, ageYears: 2.74, source: 'verisign' })
    }));
  });
  assert.ok(whoisWriteErrs.some((l) => l.includes('[REDACTED_DATABASE_URL]') && !l.includes('TopSecretP2Pass88')));

  const adReadSql = createMockSql(() => { throw new Error(secretMsg); });
  const { errors: adReadErrs } = await withCapturedConsoleOutsideCi(async () => {
    await assert.rejects(() => fetchAndCacheDomainAdNetwork(adReadSql, 'secretblog.com', { fastPath: true, throwOnDbError: true }));
  });
  assert.ok(adReadErrs.some((l) => l.includes('[REDACTED_DATABASE_URL]') && !l.includes('TopSecretP2Pass88')));

  const adWriteSql = createMockSql((q) => {
    if (/INSERT INTO domain_facts/i.test(q)) throw new Error(secretMsg);
    return [];
  });
  const { errors: adWriteErrs } = await withCapturedConsoleOutsideCi(async () => {
    await assert.rejects(() => fetchAndCacheDomainAdNetwork(adWriteSql, 'secretblog.com', {
      forceRefresh: true, throwOnDbError: true,
      fetchAdsTxtFn: async () => ({ ok: true, status: 'not_found', content: '', httpStatus: 404 })
    }));
  });
  assert.ok(adWriteErrs.some((l) => l.includes('[REDACTED_DATABASE_URL]') && !l.includes('TopSecretP2Pass88')));

  // Sibling: whois-transport crt.sh oversized catch redacts secrets outside CI
  const { warns: crtWarns } = await withCapturedConsoleOutsideCi(async () => {
    await resolveDomainRegistrationDates('secretblog.com', {
      skipSocketWhois: true,
      fetchImpl: async (url) => {
        if (String(url).includes('crt.sh')) {
          throw Object.assign(new Error(`crt.sh cap exceeded ${SECRET_DSN}`), { code: 'RESPONSE_TOO_LARGE' });
        }
        return new Response('{}', { status: 404 });
      }
    });
  });
  assert.ok(crtWarns.some((l) => l.includes('[REDACTED_DATABASE_URL]') && !l.includes('TopSecretP2Pass88')));

  // Sibling: src/core/pinterest/trends-client.mjs redacts secrets outside CI
  clearTrendsTermImagesCache();
  const { warns: tcWarns } = await withCapturedConsoleOutsideCi(() =>
    fetchTrendsTermImages('p2-client-secret-term', 'US', {
      force: true,
      fetchImpl: async () => { throw new Error(secretMsg); }
    })
  );
  assert.ok(tcWarns.some((l) => l.includes('[REDACTED_DATABASE_URL]') && !l.includes('TopSecretP2Pass88')));

  // Sibling: src/modules/keywords/typeahead.mjs redacts warn & returned error outside CI
  const { result: taRes, warns: taWarns } = await withCapturedConsoleOutsideCi(() =>
    fetchKeywordTypeahead('p2-ta-secret-term', {
      bypassCache: true,
      fetchImpl: async () => { throw new Error(secretMsg); }
    })
  );
  assert.equal(taRes.success, false);
  assert.equal(taRes.error.includes('TopSecretP2Pass88'), false);
  assert.ok(taRes.error.includes('[REDACTED_DATABASE_URL]'));
  assert.ok(taWarns.some((l) => l.includes('[REDACTED_DATABASE_URL]') && !l.includes('TopSecretP2Pass88')));

  // B-2 + Sibling: fetchPinterestTrendsPopularPins & fetchPinterestTrends redact returned error & rethrow PG programming error
  const popErrRes = await fetchPinterestTrendsPopularPins(null, 'p2-pop-secret-term', 'US', true, {
    includeCollage: false,
    fetchImpl: async () => { throw new Error(secretMsg); }
  });
  assert.equal(popErrRes.success, false);
  assert.equal(popErrRes.error.includes('TopSecretP2Pass88'), false);
  assert.equal(popErrRes.error.includes('raw_cookie_secret_val_99'), false);
  assert.ok(popErrRes.error.includes('[REDACTED_DATABASE_URL]'));
  assert.ok(popErrRes.error.includes('[REDACTED_COOKIE]'));

  // C-1: fetchPinterestTrendsPopularPins strictly uses Zero-Cookie POST trends.pinterest.com/term_images/ (0 BaseSearchResource)
  let capturedPopUrl = '';
  let capturedPopOpts = null;
  const popOkRes = await fetchPinterestTrendsPopularPins(null, 'autumn pasta', 'US', true, {
    fetchImpl: async (url, opts) => {
      capturedPopUrl = String(url);
      capturedPopOpts = opts || {};
      return new Response(JSON.stringify({ 'autumn pasta': ['https://i.pinimg.com/236x/aa/bb/cc/p.jpg'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  assert.equal(popOkRes.success, true);
  assert.ok(capturedPopUrl.includes('trends.pinterest.com/term_images/'));
  assert.equal(capturedPopOpts.method, 'POST');
  assert.equal(capturedPopOpts.zone, 'ZERO_COOKIE');
  assert.equal(popOkRes.source, 'trends_collage');
  assert.deepEqual(popOkRes.collage_images, ['https://i.pinimg.com/736x/aa/bb/cc/p.jpg']);

  // B-2 + Sibling: fetchPinterestTrends inner catch redacts warn & returned error outside CI AND rethrows PG 42703
  const { result: trErrRes, warns: trWarns } = await withCapturedConsoleOutsideCi(async () =>
    withMockedGlobalFetch(
      async (url) => {
        if (String(url).includes('prefix_match')) {
          return { get ok() { throw new Error(secretMsg); } };
        }
        return new Response('{}', { status: 404 });
      },
      async () => fetchPinterestTrends('p2-trends-secret-term', 'US', true, { includeCollage: false })
    )
  );
  assert.equal(trErrRes.success, false);
  assert.equal(trErrRes.error.includes('TopSecretP2Pass88'), false, 'fetchPinterestTrends return error must redact secrets');
  assert.equal(trErrRes.error.includes('raw_cookie_secret_val_99'), false, 'fetchPinterestTrends return error must redact cookies');
  assert.ok(trErrRes.error.includes('[REDACTED_DATABASE_URL]'));
  assert.ok(trWarns.some((l) => l.includes('[REDACTED_DATABASE_URL]') && !l.includes('TopSecretP2Pass88')));

  await withMockedGlobalFetch(
    async (url) => {
      if (String(url).includes('prefix_match')) {
        return { get ok() { throw makePgErr('42703', 'column "missing_col" does not exist'); } };
      }
      return new Response('{}', { status: 404 });
    },
    async () => {
      await assert.rejects(
        () => fetchPinterestTrends('p2-trends-inner-pg-42703', 'US', true, { includeCollage: false }),
        (e) => e.code === '42703'
      );
    }
  );

  // Stage-0 keyword-fleet-expansion summary.errors redacts secrets outside CI
  const stage0FailSql = createMockSql(() => { throw new Error(secretMsg); });
  const { result: stage0Res } = await withCapturedConsoleOutsideCi(async () =>
    withMockedGlobalFetch(
      async (url) => {
        if (String(url).includes('AdvancedTypeaheadResource')) {
          return new Response(JSON.stringify({ resource_response: { data: { items: [{ query: 'cozy soup idea' }] } } }), { status: 200 });
        }
        return new Response(JSON.stringify({ resource_response: { data: {} } }), { status: 404 });
      },
      () => runStage1ExpansionSlice(stage0FailSql, { expansionKeywords: [{ id: 1, keyword: 'cozy soup' }], workspaceId: 1, force: true })
    )
  );
  assert.ok(stage0Res.errors.length >= 1, 'Expected Stage-0 expansion error entry');
  for (const e of stage0Res.errors) {
    assert.equal(e.includes('TopSecretP2Pass88'), false, 'Stage-0 summary.errors must redact secrets outside CI');
    assert.ok(e.includes('[REDACTED_DATABASE_URL]'));
  }
}
