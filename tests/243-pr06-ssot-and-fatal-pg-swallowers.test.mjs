/**
 * tests/243-pr06-ssot-and-fatal-pg-swallowers.test.mjs
 *
 * PR-06 Wave 2B Regression Suite (`<= 490 NL`, 0 `node:fs` reads, 0 public IP dials):
 * 1. All 13 Tier-1 Backend SSOT Kernels (identity, edge cases, removed legacy aliases/exports)
 * 2. Debate 2 Option B Strict Local-Only Rethrow + Bugs A/B/C elimination across all 8 dossier/cache modules
 * 3. Fatal PG SQLSTATE (`42P01`, `42703`, `23505`, `22P02`) propagation across all 6 newly fixed swallowers
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resolveCanonicalDeletedStatus } from '../src/lib/live-pin-sql.mjs';
import * as tombstoneMod from '../src/modules/pins/tombstone.mjs';
import { isValidUtcCalendar, parseTzOffsetMinutes } from '../src/domain/pg-payload-guards.mjs';
import {
  isPlainObject,
  normalizeCountryCode,
  normalizeUtcTimestampIso
} from '../src/domain/normalizers.mjs';
import {
  isAbortError,
  normalizeCreatorFilter,
  normalizeCreatorRoleFilter,
  normalizeCreatorSurfaceFilter,
  normalizePositiveIntList,
  parsePositiveRank
} from '../src/lib/validators.mjs';
import { resolveOptionalColumnExpr } from '../src/lib/sql-guards.mjs';
import { execComposedSql, fragSqlAdapter } from '../src/lib/sql-fragments.mjs';
import { CircuitBreakerOpenError } from '../src/lib/circuit-breaker.mjs';
import { isCircuitBreakerOpenError } from '../src/http/circuit-breaker-guard.mjs';
import { isFatalPgSqlError, isRethrowablePgError } from '../src/db/retry.mjs';
import { SsrfBlockedError } from '../src/lib/net-guard.mjs';
import {
  attachTransport,
  isAbortOnlyError,
  isIpv6EnetsUnreachableError,
  isNonOutageAdsError,
  tagDbError
} from '../src/modules/domains/domain-transport-errors.mjs';
import * as trendsCacheMod from '../src/modules/keywords/trends-cache.mjs';
import * as popPinsHistMod from '../src/modules/keywords/trends-popular-pins-history-sql.mjs';
import * as fleetMatrixMod from '../scripts/lib/fleet-matrix.mjs';
import * as fleetBuildersMod from '../src/modules/newborn/fleet-work-unit-builders.mjs';

import { fetchUniversalPinDossier } from '../src/modules/pins/dossier-reader.mjs';
import { loadPinMasterAndDomainSummary } from '../src/modules/pins/dossier-domain-summary.mjs';
import {
  loadPinCreatorProfileRow,
  loadPinSerpCampaignsAndNewborn
} from '../src/modules/pins/dossier-provenance-queries.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import {
  readDossierDomainOwnerSignals,
  warmWorkspaceDomainOwnersCache
} from '../src/modules/domains/domain-official-owners-cache.mjs';
import { loadWorkspaceCreatorStatuses } from '../src/modules/domains/domain-official-owners-pure.mjs';
import {
  queryDomainCrossFootprint,
  queryDomainMasterPins,
  queryDomainSerpPins
} from '../src/modules/domains/dossier-blueprint-queries.mjs';
import { getDomainDeepDossier } from '../src/modules/domains/dossier-blueprint-service.mjs';
import { getDatabaseMonetizationStats } from '../src/modules/domains/ad-network-service.mjs';
import { runNextUncheckedDomainBatchCore } from '../src/modules/domains/enrichment-batch-runner.mjs';
import { maybeAutoDispatchDomainEnrichment, resetRollupSelfHealCooldownForTest } from '../src/modules/domains/rollup-self-heal.mjs';
import { executePostCrawlFanout, _resetFanoutBurstWindowForTest } from '../src/modules/fanout/post-crawl-fanout.mjs';
import { buildNewbornKeywordCluster } from '../src/modules/newborn/cluster-builder.mjs';
import {
  handleBulkWatchlistPost,
  maybeDispatchCreatorFullSweepFleet
} from '../src/routes/watchlist-helpers.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const FATAL_CODES = ['42P01', '42703', '23505', '22P02'];

function makeFatalPgErr(code, msg = `fatal PG ${code}`) {
  return Object.assign(new Error(msg), { code });
}

function makeTransientPgErr(code = '57P01', msg = 'terminating connection due to administrator command') {
  return Object.assign(new Error(msg), { code });
}

function createFailingSql(errFactory) {
  return createMockSql(() => {
    throw typeof errFactory === 'function' ? errFactory() : errFactory;
  });
}

describe('243.1 Tier-1 Backend SSOT Kernels & Legacy Alias Deletion', () => {
  it('unifies resolveCanonicalDeletedStatus, UTC calendar, normalizeCountryCode & isPlainObject with 0 legacy exports', () => {
    assert.equal('resolveCanonicalDeletedStatus' in tombstoneMod, false);
    assert.equal('isPgProgrammingError' in trendsCacheMod, false);
    assert.equal('isRethrowablePgError' in popPinsHistMod, false);
    assert.equal('isPlainObject' in fleetMatrixMod, false);
    assert.equal('isPlainObject' in fleetBuildersMod, false);

    assert.equal(resolveCanonicalDeletedStatus({ status: 410 }), 'deleted_410');
    assert.equal(resolveCanonicalDeletedStatus({ status: 404 }, { prevStatus: 'deleted_410' }), 'deleted_410');
    assert.equal(resolveCanonicalDeletedStatus({ metadata: { deleted_status: 'deleted_404' } }), 'deleted_404');
    assert.equal(resolveCanonicalDeletedStatus({}), 'archived_404');

    assert.equal(isValidUtcCalendar(2024, 2, 29, 23, 59, 59), true);
    assert.equal(isValidUtcCalendar(2026, 2, 29), false);
    assert.equal(isValidUtcCalendar(0, 1, 1), false);
    assert.equal(parseTzOffsetMinutes('Z'), 0);
    assert.equal(parseTzOffsetMinutes('+05:30'), 330);
    assert.equal(parseTzOffsetMinutes('EST'), -300);
    assert.equal(parseTzOffsetMinutes('+25:00'), null);
    assert.equal(normalizeUtcTimestampIso('2026-02-29T10:00:00Z'), null);
    assert.equal(normalizeUtcTimestampIso('2024-02-29T10:00:00Z'), '2024-02-29T10:00:00.000Z');

    assert.equal(normalizeCountryCode('gb'), 'GB');
    assert.equal(normalizeCountryCode('  fr '), 'FR');
    assert.equal(normalizeCountryCode('', 'GL'), 'GL');
    assert.equal(normalizeCountryCode('invalid', 'bad'), 'US');
    assert.equal(normalizeCountryCode({ bad: true }), 'US');

    assert.equal(isPlainObject({}), true);
    assert.equal(isPlainObject(Object.create(null)), true);
    assert.equal(isPlainObject(null), false);
    assert.equal(isPlainObject([]), false);
    assert.equal(isPlainObject(new Date()), false);
    assert.equal(isPlainObject(new Map()), false);
  });

  it('unifies validators, sql-guards, sql-fragments jsonbParam, circuit-breaker-guard, retry & domain-transport-errors', async () => {
    assert.equal(parsePositiveRank('7'), 7);
    assert.equal(parsePositiveRank(40000, { max: 32767 }), 32767);
    assert.equal(parsePositiveRank(0), null);
    assert.equal(parsePositiveRank(-3), null);
    assert.equal(parsePositiveRank(true), null);
    assert.equal(parsePositiveRank(''), null);

    assert.equal(normalizeCreatorFilter('SURGES'), 'surges');
    assert.equal(normalizeCreatorFilter('bogus'), 'all');
    assert.equal(normalizeCreatorSurfaceFilter('displaced_vault'), 'displaced_vault');
    assert.equal(normalizeCreatorSurfaceFilter('bad'), 'all');
    assert.equal(normalizeCreatorRoleFilter('ORIGIN'), 'origin');
    assert.equal(normalizeCreatorRoleFilter('saved_by'), 'saved_by');
    assert.equal(normalizeCreatorRoleFilter('other'), 'all');

    assert.deepEqual(normalizePositiveIntList([9, '2', 9, 0, -1, true, 'abc', 4]), [2, 4, 9]);
    assert.deepEqual(normalizePositiveIntList(null), []);

    const ac = new AbortController();
    assert.equal(isAbortError(new Error('nope'), ac.signal), false);
    assert.equal(isAbortError(Object.assign(new Error('x'), { name: 'AbortError' })), true);
    assert.equal(isAbortError(Object.assign(new Error('x'), { code: 'ABORT_ERR' })), true);
    ac.abort();
    assert.equal(isAbortError(new Error('any'), ac.signal), true);

    assert.equal(resolveOptionalColumnExpr(null), null);
    assert.equal(resolveOptionalColumnExpr('   '), null);
    assert.equal(resolveOptionalColumnExpr('ksp.pin_id'), 'ksp.pin_id');
    assert.throws(() => resolveOptionalColumnExpr('pin_id; DROP TABLE x'), TypeError);

    const captured = [];
    const mockJsonSql = Object.assign(
      (strings, ...vals) => { captured.push({ strings, vals }); return []; },
      { json: (v) => ({ __oid3802: true, v }) }
    );
    await execComposedSql(mockJsonSql, ['SELECT ', ''], fragSqlAdapter.json({ bad: 'a\u0000b' }));
    assert.deepEqual(captured[0].vals[0], { __oid3802: true, v: { bad: 'ab' } });

    assert.equal(isCircuitBreakerOpenError(new CircuitBreakerOpenError()), true);
    assert.equal(isCircuitBreakerOpenError({ code: 'CIRCUIT_BREAKER_OPEN' }), true);
    assert.equal(isCircuitBreakerOpenError({ name: 'CircuitBreakerOpenError' }), true);
    assert.equal(isCircuitBreakerOpenError(new Error('timeout')), false);

    assert.equal(isRethrowablePgError(makeFatalPgErr('42P01')), true);
    assert.equal(isRethrowablePgError(makeTransientPgErr('57P01')), true);
    assert.equal(isRethrowablePgError(Object.assign(new Error('rate'), { code: '429' })), false);
    assert.equal(isRethrowablePgError(new Error('other')), false);

    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const abortTimeoutErr = Object.assign(new Error('timed out'), { name: 'AbortError', code: 'ETIMEDOUT' });
    assert.equal(isAbortOnlyError(abortErr), true);
    assert.equal(isAbortOnlyError({ cause: abortErr }), true);
    assert.equal(isAbortOnlyError(abortTimeoutErr), false);

    const v6 = Object.assign(new Error('v6'), { code: 'ENETUNREACH' });
    const v4 = Object.assign(new Error('v4'), { code: 'ECONNREFUSED' });
    assert.equal(isIpv6EnetsUnreachableError(v6), true);
    assert.equal(isIpv6EnetsUnreachableError(new AggregateError([v6, { cause: v6 }], 'agg')), true);
    assert.equal(isIpv6EnetsUnreachableError(new AggregateError([v6, v4], 'mixed')), false);

    const tagged = tagDbError(makeFatalPgErr('42703'));
    assert.equal(tagged.isDbError, true);
    assert.equal(tagged.code, '42703');
    const rec = attachTransport({ ok: true }, { gotResponse: true });
    assert.deepEqual(Object.keys(rec), ['ok']);
    assert.deepEqual(rec._transport, { gotResponse: true });

    assert.equal(isNonOutageAdsError(new SsrfBlockedError('blocked')), true);
    assert.equal(isNonOutageAdsError(v6), true);
    assert.equal(isNonOutageAdsError(abortErr), true);
    assert.equal(isNonOutageAdsError(v4), false);
  });
});

describe('243.2 Debate 2 Option B Strict Local Rethrow (Bugs A/B/C across 8 Dossier & Cache Modules)', () => {
  it('rethrows fatal PG SQLSTATEs locally in all 4 Pin Dossier loaders even when captureDbErr is omitted or swallows', async () => {
    const swallowErr = () => {};
    for (const code of FATAL_CODES) {
      const failSql = createFailingSql(() => makeFatalPgErr(code));
      await assert.rejects(() => loadPinMasterAndDomainSummary(failSql, '1111111111', 1, null), (e) => e.code === code);
      await assert.rejects(() => loadPinMasterAndDomainSummary(failSql, '1111111111', 1, swallowErr), (e) => e.code === code);
      await assert.rejects(() => loadPinCreatorProfileRow(failSql, '1111111111', 1, 1, null), (e) => e.code === code);
      await assert.rejects(() => loadPinSerpCampaignsAndNewborn(failSql, '1111111111', 1, swallowErr), (e) => e.code === code);
      await assert.rejects(() => loadPinRelatedPinsContext(failSql, '1111111111', { workspaceId: 1, captureDbErr: swallowErr }), (e) => e.code === code);
    }
  });

  it('guarantees fatal PG overrides prior transient DB error in fetchUniversalPinDossier (Bug A/B) while transient-only stays DB_UNAVAILABLE', async () => {
    for (const code of FATAL_CODES) {
      let calls = 0;
      const mixedSql = createMockSql(async () => {
        calls += 1;
        if (calls === 1) throw makeTransientPgErr('57P01');
        if (calls === 2) {
          await new Promise((r) => setTimeout(r, 5));
          throw makeFatalPgErr(code, `fatal column error ${code}`);
        }
        return [];
      });
      await assert.rejects(
        () => fetchUniversalPinDossier({ sql: mixedSql, pinId: '243000000001', workspaceId: 1, bypassCache: true }),
        (e) => e.code === code
      );
    }

    const transientSql = createFailingSql(() => makeTransientPgErr('57P01'));
    const res = await fetchUniversalPinDossier({ sql: transientSql, pinId: '243000000002', workspaceId: 1, bypassCache: true });
    assert.equal(res.success, false);
    assert.equal(res.error, 'DB_UNAVAILABLE');
  });

  it('rethrows fatal PG locally in all 4 Domain Dossier & Owner Cache modules even with swallowing guardQueryTimeout & "timeout" in message (Bug C)', async () => {
    const swallowAll = () => [];
    for (const code of FATAL_CODES) {
      const timeoutWordFatal = () => makeFatalPgErr(code, `column "statement_timeout" does not exist (${code})`);
      const failSql = createFailingSql(timeoutWordFatal);

      await assert.rejects(
        () => readDossierDomainOwnerSignals(failSql, { workspaceId: 1, cleanDomain: 'example.com', guardQueryTimeout: swallowAll }),
        (e) => e.code === code
      );
      await assert.rejects(
        () => warmWorkspaceDomainOwnersCache(failSql, 1),
        (e) => e.code === code
      );
      await assert.rejects(
        () => loadWorkspaceCreatorStatuses(failSql, 1, ['creator_one'], { guardQueryTimeout: swallowAll }),
        (e) => e.code === code
      );
      await assert.rejects(
        () => queryDomainSerpPins(failSql, { cleanDomain: 'example.com', isOrganicVault: false, fId: null, kId: null, wid: 1, guardQueryTimeout: swallowAll }),
        (e) => e.code === code
      );
      await assert.rejects(
        () => queryDomainMasterPins(failSql, { cleanDomain: 'example.com', isOrganicVault: false, fId: null, kId: null, wid: 1, guardQueryTimeout: swallowAll }),
        (e) => e.code === code
      );
      await assert.rejects(
        () => queryDomainMasterPins(failSql, { cleanDomain: null, isOrganicVault: true, fId: null, kId: null, wid: 1 }),
        (e) => e.code === code
      );
      await assert.rejects(
        () => queryDomainMasterPins(failSql, { cleanDomain: 'example.com', isOrganicVault: false, fId: null, kId: null, wid: null }),
        (e) => e.code === code
      );
      await assert.rejects(
        () => queryDomainMasterPins(failSql, { cleanDomain: 'example.com', isOrganicVault: false, fId: 7, kId: null, wid: 1 }),
        (e) => e.code === code
      );
      await assert.rejects(
        () => queryDomainCrossFootprint(failSql, { cleanUsernames: ['creator_one'], cleanDomain: 'example.com', fId: null, kId: null, wid: 1, guardQueryTimeout: swallowAll }),
        (e) => e.code === code
      );
      await assert.rejects(
        () => getDomainDeepDossier(failSql, 'example.com', { workspaceId: 1, fastPath: true }),
        (e) => e.code === code
      );
    }

    // Genuine query timeout still degrades gracefully in getDomainDeepDossier
    const timeoutSql = createMockSql((q) => {
      if (/FROM keyword_serp_positions/i.test(q)) {
        throw Object.assign(new Error('query timeout exceeded'), { code: 'ETIMEDOUT' });
      }
      return [];
    });
    const degradedOut = await getDomainDeepDossier(timeoutSql, 'timeout-test.com', { workspaceId: 1, fastPath: true });
    assert.equal(degradedOut.success, true);
    assert.equal(degradedOut.degraded, true);
  });
});

describe('243.3 Fatal PG SQLSTATE Propagation Across All 6 Newly Fixed Swallowers', () => {
  it('propagates 42P01/42703/23505/22P02 out of ad-network-service, enrichment-batch-runner, rollup-self-heal & post-crawl-fanout', async () => {
    for (const code of FATAL_CODES) {
      const failSql = createFailingSql(() => makeFatalPgErr(code));

      // 1. ad-network-service.mjs (even with throwOnError: false)
      await assert.rejects(
        () => getDatabaseMonetizationStats(failSql, { workspaceId: 1, throwOnError: false }),
        (e) => e.code === code
      );

      // 2. enrichment-batch-runner.mjs (untagged fatal PG thrown by enrichOne)
      const batchSql = createMockSql((q) => (/SELECT sed\.domain/i.test(q) ? [{ domain: 'alpha.com' }] : []));
      let externalErrCalls = 0;
      await assert.rejects(
        () => runNextUncheckedDomainBatchCore(batchSql, fragSqlAdapter`WITH scoped_external_domains AS (SELECT 'alpha.com'::text AS domain, 10 AS visibility_score, 10 AS total_saves)`, {
          workspaceId: 1,
          stalenessWhereFrag: fragSqlAdapter`TRUE`,
          enrichOne: async () => { throw makeFatalPgErr(code); },
          skipStats: true,
          onExternalError: () => { externalErrCalls += 1; return null; }
        }),
        (e) => e.code === code
      );
      assert.equal(externalErrCalls, 0, 'Fatal PG must never fall into onExternalError');

      // 3. rollup-self-heal.mjs
      resetRollupSelfHealCooldownForTest();
      await assert.rejects(
        () => maybeAutoDispatchDomainEnrichment(failSql, { workspaceId: 1, env: { NODE_ENV: 'test' } }),
        (e) => e.code === code
      );

      // 4. post-crawl-fanout.mjs (prong probe throws fatal PG)
      _resetFanoutBurstWindowForTest();
      const fanoutSql = createMockSql(() => []);
      await assert.rejects(
        () => executePostCrawlFanout({
          sql: fanoutSql,
          env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'o/r' },
          workspaceId: 1,
          source: 'serp_crawler',
          coalesceWindowMs: 0,
          probes: {
            creators: async () => { throw makeFatalPgErr(code); },
            domains: async () => ({ due: 0 }),
            taxonomy: async () => ({ due: 0 })
          }
        }),
        (e) => e.code === code
      );
    }

    // Transient failures remain fail-open in ad-network-service, rollup-self-heal & post-crawl-fanout
    const transientSql = createFailingSql(() => makeTransientPgErr('57P01'));
    const statsRes = await getDatabaseMonetizationStats(transientSql, { workspaceId: 1, throwOnError: false });
    assert.ok(statsRes.error);
    resetRollupSelfHealCooldownForTest();
    const healRes = await maybeAutoDispatchDomainEnrichment(transientSql, { workspaceId: 1, env: { NODE_ENV: 'test' } });
    assert.equal(healRes.status, 'probe_failed');
    _resetFanoutBurstWindowForTest();
    const fanoutRes = await executePostCrawlFanout({
      sql: createMockSql(() => []),
      env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'o/r' },
      workspaceId: 1,
      source: 'serp_crawler',
      coalesceWindowMs: 0,
      probes: {
        creators: async () => { throw makeTransientPgErr('57P01'); },
        domains: async () => ({ due: 0 }),
        taxonomy: async () => ({ due: 0 })
      }
    });
    assert.equal(fanoutRes.dispatched.creators.dispatched, false);
    assert.ok(fanoutRes.dispatched.creators.error);
  });

  it('propagates 42P01/42703/23505/22P02 out of watchlist-helpers.mjs (all 4 newly guarded catch sites)', async () => {
    const env = { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPOSITORY: 'o/r' };
    const stubReply = { raw: null };

    for (const code of FATAL_CODES) {
      // Site 1: maybeDispatchCreatorFullSweepFleet -> ensureWatchlistCompetitorProfileRow throws fatal PG
      const failSql = createFailingSql(() => makeFatalPgErr(code));
      await assert.rejects(
        () => maybeDispatchCreatorFullSweepFleet(failSql, env, 1, {
          entity_type: 'creator', entity_key: 'maker_a', sweep_mode: 'full_sweep', is_paused: false
        }),
        (e) => e.code === code
      );

      // Site 2: handleBulkWatchlistPost action='sync' metrics_only inline loop
      const metricsSyncSql = createMockSql((q) => {
        if (/FROM workspace_watchlist/i.test(q)) {
          return [{ id: 10, entity_type: 'creator', entity_key: 'maker_m', sweep_mode: 'metrics_only', is_paused: false }];
        }
        throw makeFatalPgErr(code);
      });
      await assert.rejects(
        () => handleBulkWatchlistPost(metricsSyncSql, env, null, stubReply, 1, { ids: [10], action: 'sync' }),
        (e) => e.code === code
      );

      // Site 3: handleBulkWatchlistPost action='sync' full_sweep batch dispatch
      const fullSyncSql = createMockSql((q) => {
        if (/FROM workspace_watchlist/i.test(q)) {
          return [{ id: 11, entity_type: 'creator', entity_key: 'maker_f', sweep_mode: 'full_sweep', is_paused: false }];
        }
        throw makeFatalPgErr(code);
      });
      await assert.rejects(
        () => handleBulkWatchlistPost(fullSyncSql, env, null, stubReply, 1, { ids: [11], action: 'sync' }),
        (e) => e.code === code
      );

      // Site 4: handleBulkWatchlistPost bulk update full_sweep dispatch
      const bulkUpdateSql = createMockSql((q) => {
        if (/SELECT[\s\S]*FROM workspace_watchlist/i.test(q)) {
          return [{ id: 12, workspace_id: 1, entity_type: 'creator', entity_key: 'maker_u', sweep_mode: 'metrics_only', is_paused: false, notes: '' }];
        }
        if (/UPDATE workspace_watchlist/i.test(q)) {
          return [{ id: 12, workspace_id: 1, entity_type: 'creator', entity_key: 'maker_u', sweep_mode: 'full_sweep', is_paused: false, notes: '' }];
        }
        if (/competitor_profiles/i.test(q)) {
          throw makeFatalPgErr(code);
        }
        return [];
      });
      await assert.rejects(
        () => handleBulkWatchlistPost(bulkUpdateSql, env, null, stubReply, 1, { ids: [12], sweep_mode: 'full_sweep' }),
        (e) => e.code === code
      );
    }
  });

  it('propagates 42P01/42703/23505/22P02 out of cluster-builder.mjs harvestGrowingTrendsSurface .catch()', async () => {
    for (const code of FATAL_CODES) {
      const clusterSql = createMockSql((q) => {
        if (/FROM trends_cache/i.test(q)) throw makeFatalPgErr(code);
        return [];
      });
      const stubRouter = {
        fetchTrendsApi: async () => ({ ok: true, json: async () => ({ trends: [] }) }),
        fetchResource: async () => ({ ok: true, json: async () => ({}) }),
        fetchText: async () => ({ ok: false, status: 404, text: async () => '' }),
        getCookieContext: async () => ({ cookie: '', mode: 'guest' })
      };
      await assert.rejects(
        () => buildNewbornKeywordCluster(clusterSql, {
          seedKeyword: 'spring nails',
          workspaceId: 1,
          router: stubRouter,
          routerOptions: { fetchImpl: async () => new Response(JSON.stringify({}), { status: 200 }) }
        }),
        (e) => e.code === code
      );
    }
  });
});

assert.equal(isFatalPgSqlError(makeFatalPgErr('42P01')), true);
