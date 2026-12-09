/**
 * tests/37-cutover-p2-hygiene-closures.test.mjs
 *
 * Pure behavioral regression suite closing all 7 remaining P2 hygiene defects:
 * - V-P2-1: `resolveLocalCompetitorId` fatal PG rethrow, non-CI secret redaction, and
 *           `throwOnError: true` propagation across primary creator callers -> HTTP 503 DB_UNAVAILABLE
 * - B-P2-1: Strict `isValidPinId` validation on `POST /api/newborn/snowball` (fleet & direct)
 *           and `launchManualRelatedSeedDeep` rejecting mixed invalid `pin_ids` with 400 & 0 DB/dispatch calls
 * - C-P2-1: `POST /api/domains/refresh-rollup` -> 503 on `57P01`/`53300`/`ECONNREFUSED` and
 *           safe `inflightByScope` sharing between `throwOnError: false` and `throwOnError: true`
 * - C-P2-2 + Siblings: `redactSecrets(redactText(...))` outside CI across domain, trends, typeahead, & scripts
 * - B-1: All 11 `src/modules/creators/*` auxiliary SQL catch sites rethrowing `42703` / `23503`
 * - B-2: Direct return secret redaction & PG error rethrow in `trends-popular-pins` & `trends-service`
 * - C-1: `BaseSearchResource/get` `page_size: 25` parity in `trends-popular-pins`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resolveLocalCompetitorId } from '../src/modules/creators/competitors-seeds-repo.mjs';
import {
  getCompetitorSeeds,
  addCompetitorSeeds,
  deleteCompetitorSeed
} from '../src/modules/creators/competitors-seeds.mjs';
import { getTopDestinationUrls } from '../src/modules/creators/creator-top-urls.mjs';
import { getTopDestinationUrlPins } from '../src/modules/creators/creator-top-url-pins.mjs';
import { getCompetitorRelatedIntersections } from '../src/modules/creators/creator-related-and-sweep.mjs';
import { fastRefreshCompetitorArchivedPins } from '../src/modules/creators/creator-fast-refresh.mjs';
import { quickPulseCreator } from '../src/modules/creators/creator-harvest-and-archive.mjs';
import {
  getTrackedPinsForCreator,
  bulkEnrollTrackedPins
} from '../src/modules/creators/tracked-pins-service.mjs';
import { syncAllCompetitorBoardPins } from '../src/modules/creators/boards-pins-sync.mjs';
import { getCompetitorBoards } from '../src/modules/creators/boards-read-and-detail.mjs';
import { launchManualRelatedSeedDeep } from '../src/modules/related-pins/seed-deep-dispatch.mjs';
import { refreshDomainIntelligenceRollup } from '../src/modules/domains/rollup-leaderboard-service.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';
import {
  runCreatorAuxFatalPgRethrowTests,
  runRedactionAndTrendsClosureTests
} from './helpers/t37-p2-redaction-and-creators-tests.mjs';

const WS_HEADERS = (wid = 1) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

const TWO_WORKSPACES = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

const SECRET_DSN = 'postgres://pae:TopSecretV2Pass77@db.internal:5432/pae';
const makePgErr = (code, msg) => Object.assign(new Error(msg), { code });

async function withCapturedWarnsOutsideCi(fn) {
  const prevGha = process.env.GITHUB_ACTIONS;
  const prevRedact = process.env.PAE_CI_REDACT;
  const origWarn = console.warn;
  const warns = [];
  delete process.env.GITHUB_ACTIONS;
  delete process.env.PAE_CI_REDACT;
  console.warn = (...args) => warns.push(args.map(String).join(' '));
  try {
    const result = await fn();
    return { result, warns };
  } finally {
    console.warn = origWarn;
    if (prevGha === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = prevGha;
    if (prevRedact === undefined) delete process.env.PAE_CI_REDACT;
    else process.env.PAE_CI_REDACT = prevRedact;
  }
}

describe('37. V-P2-1: resolveLocalCompetitorId Hygiene & Primary Caller 503 Outage Propagation', () => {
  it('rethrows fatal PG errors unconditionally and redacts DB credentials outside CI on transient catches', async () => {
    const fatalSql = createMockSql(() => { throw makePgErr('42703', 'column "id" does not exist'); });
    await assert.rejects(() => resolveLocalCompetitorId(fatalSql, 15), (e) => e.code === '42703');
    await assert.rejects(() => resolveLocalCompetitorId(fatalSql, '@chef_a'), (e) => e.code === '42703');

    const secretTransientSql = createMockSql(() => { throw new Error(`PG timeout on ${SECRET_DSN}`); });
    const { result: numRes, warns: numWarns } = await withCapturedWarnsOutsideCi(() =>
      resolveLocalCompetitorId(secretTransientSql, 15)
    );
    assert.equal(numRes, null);
    assert.ok(numWarns.some((l) => l.includes('[REDACTED_DATABASE_URL]') && !l.includes('TopSecretV2Pass77')));

    const { result: userRes, warns: userWarns } = await withCapturedWarnsOutsideCi(() =>
      resolveLocalCompetitorId(secretTransientSql, '@chef_a')
    );
    assert.equal(userRes, null);
    assert.ok(userWarns.some((l) => l.includes('[REDACTED_DATABASE_URL]') && !l.includes('TopSecretV2Pass77')));
  });

  it('propagates transient PG outages across all primary creator callers and surfaces HTTP 503 DB_UNAVAILABLE', async () => {
    const outageSql = createMockSql(() => { throw makePgErr('57P01', 'terminating connection due to admin command'); });
    const expect57P01 = (e) => e.code === '57P01';

    await assert.rejects(() => getCompetitorSeeds(outageSql, 15, { workspaceId: 1 }), expect57P01);
    await assert.rejects(() => addCompetitorSeeds(outageSql, 15, ['900000000001'], { workspaceId: 1 }), expect57P01);
    await assert.rejects(() => deleteCompetitorSeed(outageSql, 15, '900000000001', { workspaceId: 1 }), expect57P01);
    await assert.rejects(() => getTopDestinationUrls(outageSql, 15, { workspaceId: 1 }), expect57P01);
    await assert.rejects(() => getTopDestinationUrlPins(outageSql, 15, { workspaceId: 1, slug: '/soup' }), expect57P01);
    await assert.rejects(() => getCompetitorRelatedIntersections(outageSql, 15, { workspaceId: 1 }), expect57P01);
    await assert.rejects(() => fastRefreshCompetitorArchivedPins(outageSql, 15), expect57P01);
    await assert.rejects(() => quickPulseCreator(outageSql, 15), expect57P01);
    await assert.rejects(() => getTrackedPinsForCreator(outageSql, { workspaceId: 1, competitorId: 15 }), expect57P01);
    await assert.rejects(() => bulkEnrollTrackedPins(outageSql, { workspaceId: 1, competitorId: 15, mode: 'ids', pinIds: ['900000000001'] }), expect57P01);
    await assert.rejects(() => syncAllCompetitorBoardPins(outageSql, null, 'chef_a', { syncBoardsFirst: false }), expect57P01);
    await assert.rejects(() => getCompetitorBoards(outageSql, 15, { workspaceId: 1, hasFullSweep: true }), expect57P01);

    // End-to-end HTTP 503 DB_UNAVAILABLE when resolveLocalCompetitorId / board-detail hits 57P01 AFTER ownership passes
    const routeSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WORKSPACES;
      if (/BOOL_OR\(/i.test(q) || /AS has_full_sweep/i.test(q)) {
        return [{ id: 15, username: 'chef_a', owned: true, has_full_sweep: true, watchlist_mode: 'full_sweep', other_workspace_count: 0 }];
      }
      if (/FROM competitor_profiles WHERE LOWER\(username\) =/i.test(q) || /SELECT id FROM competitor_profiles WHERE id =/i.test(q)) {
        throw makePgErr('57P01', 'terminating connection due to administrator command');
      }
      return [];
    });
    const app = makeTestApp({ sql: routeSql });
    try {
      for (const url of [
        '/api/creators/top-urls?competitor_id=15',
        '/api/creators/top-urls/pins?competitor_id=15&slug=/soup',
        '/api/creators/board-detail?competitor_id=15&board=dinners',
        '/api/creators/related-pins/seeds?competitor_id=15',
        '/api/creators/tracked-pins?competitor_id=15',
        '/api/creators/related-pins/intersections?competitor_id=15'
      ]) {
        const res = await app.inject({ method: 'GET', url, headers: WS_HEADERS(1) });
        assert.equal(res.statusCode, 503, `${url} must return 503 on transient PG outage, got ${res.statusCode}: ${res.body}`);
        assert.equal(res.json().error, 'DB_UNAVAILABLE');
      }
      for (const [payload, errCode, expectStatus, expectErr] of [
        [{ competitor_id: 15, crawl_mode: 'refresh', execution_mode: 'direct' }, '57P01', 503, 'DB_UNAVAILABLE'],
        [{ competitor_ids: [15, 16], crawl_mode: 'refresh', execution_mode: 'direct' }, '57P01', 503, 'DB_UNAVAILABLE'],
        [{ competitor_ids: [15, 16], crawl_mode: 'pulse_only', execution_mode: 'direct' }, '57P01', 503, 'DB_UNAVAILABLE'],
        [{ competitor_ids: [15, 16], crawl_mode: 'refresh', execution_mode: 'direct' }, '42703', 500, 'REFRESH_FAILED'],
        [{ competitor_ids: [15, 16], crawl_mode: 'pulse_only', execution_mode: 'direct' }, '42703', 500, 'DIRECT_PULSE_FAILED']
      ]) {
        const batchSql = createMockSql((q, vals) => {
          if (/FROM workspaces w/i.test(q)) return TWO_WORKSPACES;
          if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, pinterest_cookie_enc: null }];
          if (/BOOL_OR\(/i.test(q) || /AS has_full_sweep/i.test(q)) {
            const flat = vals.flatMap((v) => (Array.isArray(v) ? v : [v])).map(Number);
            const has15 = flat.includes(15);
            const has16 = flat.includes(16);
            const rows = [];
            if (has15 || !has16) rows.push({ id: 15, username: 'chef_a', owned: true, has_full_sweep: true, watchlist_mode: 'full_sweep', other_workspace_count: 0 });
            if (has16) rows.push({ id: 16, username: 'chef_b', owned: true, has_full_sweep: true, watchlist_mode: 'full_sweep', other_workspace_count: 0 });
            return rows;
          }
          if (/SELECT id FROM competitor_profiles WHERE id =/i.test(q)) {
            throw makePgErr(errCode, errCode === '42703' ? 'column "missing" does not exist' : 'terminating connection due to administrator command');
          }
          return [];
        });
        const batchApp = makeTestApp({ sql: batchSql });
        try {
          const dispatchRes = await batchApp.inject({
            method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(1), payload: JSON.stringify(payload)
          });
          assert.equal(dispatchRes.statusCode, expectStatus, `dispatch-crawl ${JSON.stringify(payload)} (${errCode}) must return ${expectStatus}, got ${dispatchRes.statusCode}: ${dispatchRes.body}`);
          assert.equal(dispatchRes.json().error, expectErr);
        } finally {
          await batchApp.close();
        }
      }
    } finally {
      await app.close();
    }
  });
});

describe('37. B-P2-1: Strict Snowball & Seed-Deep Pin Validation (Fleet + Direct)', () => {
  it('rejects mixed valid+invalid pin_ids on POST /api/newborn/snowball in BOTH fleet & direct with 400 and 0 DB/dispatch calls', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WORKSPACES;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 2, name: 'Test Campaign', metadata: {} }];
      return [];
    });
    let outboundCalls = 0;
    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_testtoken1234567890123456', GITHUB_REPOSITORY: 'org/repo' } });
    const badMixedArrays = [
      ['900000000951', 'bad-id'],
      ['900000000951', ''],
      ['900000000951', '   '],
      ['900000000951', null]
    ];
    try {
      await withMockedGlobalFetch(
        async () => { outboundCalls++; return new Response('', { status: 204 }); },
        async () => {
          for (const badPins of badMixedArrays) {
            for (const executionMode of ['fleet', 'direct', undefined]) {
              sql.calls.length = 0;
              const payload = {
                pin_ids: badPins,
                ...(executionMode ? { execution_mode: executionMode } : {})
              };
              const res = await app.inject({
                method: 'POST', url: '/api/newborn/snowball',
                headers: WS_HEADERS(2),
                payload: JSON.stringify(payload)
              });
              assert.equal(res.statusCode, 400, `mode=${String(executionMode)} pins=${JSON.stringify(badPins)} must reject with 400`);
              assert.equal(res.json().error, 'BAD_REQUEST');
              const nonWsCalls = sql.calls.filter((c) => !/FROM workspaces w/i.test(c.sql));
              assert.equal(nonWsCalls.length, 0, `mode=${String(executionMode)} must execute 0 domain SQL queries on 400`);
            }
            const folderRes = await app.inject({
              method: 'POST', url: '/api/folders/10/pin-graph-seeds',
              headers: WS_HEADERS(2),
              payload: JSON.stringify({ pin_ids: badPins, dispatch_now: true })
            });
            assert.equal(folderRes.statusCode, 400, `folders pin-graph-seeds pins=${JSON.stringify(badPins)} must reject with 400`);
            assert.equal(folderRes.json().error, 'BAD_REQUEST');
          }
        }
      );
      assert.equal(outboundCalls, 0, 'Must perform 0 outbound dispatch calls on invalid mixed pin_ids');
    } finally {
      await app.close();
    }

    // Direct service defense-in-depth: launchManualRelatedSeedDeep rejects mixed invalid, empty/whitespace/null, & non-primitive pinIds with 400
    const serviceSql = createMockSql(() => []);
    for (const badPins of [...badMixedArrays, ['900000000951', { bad: true }]]) {
      await assert.rejects(
        () => launchManualRelatedSeedDeep(serviceSql, { workspaceId: 2, pinIds: badPins }),
        (e) => e.status === 400 && e.code === 'BAD_REQUEST'
      );
    }
    assert.equal(serviceSql.calls.length, 0);
  });
});

describe('37. C-P2-1: Domain Rollup Refresh 503 Outage Propagation & Safe Singleflight Sharing', () => {
  it('returns 503 from POST /api/domains/refresh-rollup on 57P01/53300/ECONNREFUSED and preserves per-caller throwOnError during concurrent inflight sharing', async () => {
    for (const [code, msg] of [
      ['57P01', 'terminating connection due to administrator command'],
      ['53300', 'too many clients already'],
      ['ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:5432']
    ]) {
      const outageSql = createMockSql((q) => {
        if (/FROM workspaces w/i.test(q)) return TWO_WORKSPACES;
        throw makePgErr(code, msg);
      });
      const app = makeTestApp({ sql: outageSql });
      try {
        const res = await app.inject({ method: 'POST', url: '/api/domains/refresh-rollup', headers: WS_HEADERS(1) });
        assert.equal(res.statusCode, 503, `POST /api/domains/refresh-rollup must return 503 on ${code}`);
      } finally {
        await app.close();
      }
    }

    // Fatal PG SQL error ALWAYS rethrows even when throwOnError: false
    const fatalSql = createMockSql(() => { throw makePgErr('42703', 'column "avg_velocity" does not exist'); });
    await assert.rejects(
      () => refreshDomainIntelligenceRollup(fatalSql, { workspaceId: 91, throwOnError: false }),
      (e) => e.code === '42703'
    );

    // Concurrent inflightByScope sharing: Caller A (throwOnError: false) + Caller B (throwOnError: true) on same workspace
    let rejectDeferred;
    const deferredOutage = new Promise((_, reject) => { rejectDeferred = reject; });
    deferredOutage.catch(() => {});
    let queryCount = 0;
    const deferredSql = createMockSql((q) => {
      if (/set_config/i.test(q)) return [];
      queryCount++;
      return deferredOutage;
    });
    const { result: outcomes } = await withCapturedWarnsOutsideCi(async () => {
      const pSoft = refreshDomainIntelligenceRollup(deferredSql, { workspaceId: 92, throwOnError: false });
      const pStrict = refreshDomainIntelligenceRollup(deferredSql, { workspaceId: 92, throwOnError: true });
      rejectDeferred(makePgErr('57P01', `outage on ${SECRET_DSN}`));
      const [softRes, strictSettled] = await Promise.all([
        pSoft,
        pStrict.then((v) => ({ ok: true, v }), (err) => ({ ok: false, err }))
      ]);
      return { softRes, strictSettled };
    });
    assert.equal(queryCount, 1, 'Singleflight must execute only 1 underlying SQL query');
    assert.equal(outcomes.softRes.success, false);
    assert.equal(outcomes.softRes.error.includes('TopSecretV2Pass77'), false);
    assert.equal(outcomes.strictSettled.ok, false, 'throwOnError: true caller must receive thrown outage even when sharing inflight promise');
    assert.equal(outcomes.strictSettled.err.code, '57P01');
  });
});

describe('37. B-1, C-P2-2, B-2 & C-1: Creator Fatal PG Rethrow, Non-CI Secret Redaction & Zero-Cookie Trends Collage', () => {
  it('rethrows SQLSTATE 42703 / 23503 across all 11 src/modules/creators/* auxiliary SQL catch sites', async () => {
    await runCreatorAuxFatalPgRethrowTests();
  });

  it('scrubs secrets outside CI across domain, trends-client, typeahead, trends-service, & scripts, and enforces Zero-Cookie term_images', async () => {
    await runRedactionAndTrendsClosureTests();
  });
});
