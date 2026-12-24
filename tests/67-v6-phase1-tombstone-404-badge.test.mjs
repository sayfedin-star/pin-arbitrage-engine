/**
 * tests/67-v6-phase1-tombstone-404-badge.test.mjs
 *
 * Phase 1 Deep-Seam Track 4 (`tombstone-ui`) Offline Unit, Wire & SSR Byte-Budget Suite:
 *  - S9-1: Pin ingest external domain canonicalization (`normalizeExternalDomain`)
 *  - S8-9: Rolling gains mid-window NULL save_count immunity & repin hydration decoupling
 *  - S2-1/S2-2/S2-4/S2-5/S2-6/S2-7: Uncataloged 404 pruning, unconditional tombstone quarantine,
 *    SERP Vault displacement, sole-owner non-full_sweep creator guard, annotations-recheck 404
 *  - S5-1..S5-4: Fatal PostgreSQL SQL error (`42703`/`42P01`) rethrow purity + secret redaction
 *  - Locked Owner Override #2: Wire `is_deleted` propagation + compact red `Removed · 404` badge
 *    rendering across PinRow, SERP Matrix (table/cards/Displaced Vault), and Pin Dossier + hard SSR budgets
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createMockSql, makeTestApp, TEST_API_KEY } from './helpers/mock-harness.mjs';
import { resolveExternalCleanDomain } from '../src/modules/pins/ingest-normalizer-fields.mjs';
import { prepareBatchIngestionPayload } from '../src/modules/pins/ingest-normalizer.mjs';
import { calculateRollingGainsFromSnapshots } from '../src/lib/math-rolling-gains.mjs';
import { isRepinHydrationJump } from '../src/lib/math-hydration.mjs';
import { buildCreatorPhase2FreshnessClause } from '../scripts/lib/creator-velocity-velocity.mjs';
import { processCreatorCatalogPin } from '../scripts/lib/creator-velocity-pin-refresh.mjs';
import {
  fetchCampaignTrackedPinsForWorker,
  fetchWatchlistPinsForWorker,
  fetchNewbornInboxPinsForWorker
} from '../scripts/lib/keyword-velocity-pools.mjs';
import { enrichCandidatesWithPinMetrics } from '../scripts/lib/cluster-intel-enrichment.mjs';
import { runMultiAccountBatchWorker } from '../scripts/lib/creator-velocity-worker-slices.mjs';
import { runNewbornFleetDispatch } from '../scripts/lib/newborn-fleet-dispatch.mjs';
import { syncPhase1ABoardsMetadataPass } from '../scripts/lib/creator-velocity-board-gate.mjs';
import { runPhase1BWatchlistFullSweep } from '../scripts/lib/creator-velocity-phase1b.mjs';
import { persistVaultCookieExpiredSql, persistVaultCookieValidSql } from '../src/modules/workspaces/auth-session-sql.mjs';
import { listDomainsIntelligenceFast } from '../src/modules/domains/rollup-leaderboard-service.mjs';
import { fetchPinterestTrends } from '../src/modules/keywords/trends-service.mjs';
import { listWatchlist } from '../src/modules/workspaces/watchlist-queries.mjs';
import { assertPinSoleOwnerForDestructiveOp } from '../src/modules/workspaces/pin-admission-sql.mjs';
import { recheckPinAnnotationsZeroCookie } from '../src/modules/pins/annotations-recheck.mjs';
import { runPinHydrationBatch } from '../src/modules/newborn/harvester-hydration.mjs';
import { evaluatePinGraphCandidateRules } from '../src/modules/related-pins/rule-evaluator.mjs';
import { formatPin } from '../src/core/pinterest/pin-formatter.mjs';
import { synthesizeCanonicalMasterRecord } from '../src/modules/pins/dossier-normalizers.mjs';
import { PIN_DOSSIER_200_SCHEMA } from '../src/routes/schemas/pin-dossier-schema.mjs';
import { formatDisplacedPinRow, slimSerpPinMetadata } from '../src/modules/keywords/displaced-helpers.mjs';
import { getKeywordSERPComparison } from '../src/modules/keywords/serp-dossier-service.mjs';
import { renderPinRowTemplate } from '../src/ui/pin-row.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';

function makeFatalPgErr(code = '42703', message = 'column "missing_col" does not exist (token=secret_abc123)') {
  const err = new Error(message);
  err.code = code;
  return err;
}

describe('Phase 1 Track 4: Tombstone Preservation, 404 Badge, Queue Quarantine & Fatal PG Rethrow', () => {
  it('1. S9-1: canonicalizes pin ingest clean_domain via normalizeExternalDomain (rejects bad hosts, allows IDN punycode)', () => {
    assert.equal(resolveExternalCleanDomain(['my_blog.com'], 'https://my_blog.com/post'), '');
    assert.equal(resolveExternalCleanDomain(['192.0.2.1'], 'https://192.0.2.1/item'), '');
    assert.equal(resolveExternalCleanDomain(['printer.local'], 'https://printer.local/a'), '');
    assert.equal(resolveExternalCleanDomain(['pin.it.'], 'https://pin.it/abc'), '');
    assert.equal(resolveExternalCleanDomain(['https://www.example.xn--p1ai/path']), 'example.xn--p1ai');

    const { rows: domRecs } = prepareBatchIngestionPayload([
      { pin_id: '710000000001', domain: 'my_blog.com', destination_url: 'https://my_blog.com/craft' },
      { pin_id: '710000000002', domain: 'example.xn--p1ai', destination_url: 'https://example.xn--p1ai/craft' }
    ]);
    assert.equal(domRecs[0].clean_domain, null);
    assert.equal(domRecs[1].clean_domain, 'example.xn--p1ai');
    assert.equal(domRecs[1].is_linkless, false);
  });

  it('2. S8-9: preserves rolling gains & repin velocity across mid-window NULL save_count rows and clears tombstoned velocities', () => {
    const snaps = [
      { snapshot_date: '2026-11-10', save_count: 600, repin_count: 50, is_hydrated: true },
      { snapshot_date: '2026-11-05', save_count: null, repin_count: 30, is_hydrated: true },
      { snapshot_date: '2026-11-04', save_count: 200, repin_count: 25, is_hydrated: true }
    ];
    assert.equal(
      isRepinHydrationJump(snaps[1], snaps[0], { daysDiff: 5, prevIsHydrated: true }),
      false,
      'NULL prev.save_count must NOT flag repin delta as hydration jump'
    );
    const gains = calculateRollingGainsFromSnapshots(snaps, { refDate: '2026-11-10' });
    assert.equal(gains.gains_7d, 400, 'gains_7d must skip mid-window NULL save_count snapshot');
    assert.deepEqual(['gains_5d' in gains, 'gains_10d' in gains, 'gains_15d' in gains], [false, false, false]);
    assert.equal(gains.daily_repin_velocity, 4, 'daily_repin_velocity must compute (50-30)/5 = 4');

    const { rows: deadRecs, serpRows: deadSerp } = prepareBatchIngestionPayload([{
      pin_id: '710000000003',
      keyword_id: 10,
      rank_position: 2,
      is_deleted: true,
      daily_save_velocity: 42,
      daily_repin_velocity: 11,
      delta_saves_24h: 42,
      delta_repins_24h: 11,
      gains_7d: 200,
      is_displaced: false
    }], { workspaceId: 1 });
    const deadNorm = deadRecs[0];
    assert.deepEqual(
      [
        deadNorm.metadata.is_deleted, deadSerp[0].is_displaced, deadNorm.is_hydrated,
        deadNorm.daily_save_velocity, deadNorm.daily_repin_velocity,
        deadNorm.delta_saves_24h, deadNorm.delta_repins_24h,
        deadNorm.gains_7d
      ],
      [true, true, false, null, null, null, null, null]
    );
    assert.deepEqual(['gains_5d' in deadNorm, 'gains_10d' in deadNorm, 'gains_15d' in deadNorm], [false, false, false]);
    assert.equal(deadNorm.metadata.is_deleted, true);
    assert.equal(deadNorm.metadata.deleted_status, 'archived_404');
  });

  it('3. S2-5 & S2-2: unconditionally quarantines tombstones even with forceRefresh=true across Creator, Keyword pools & Related rules', async () => {
    const forceSql = createMockSql(() => []);
    const forcedClause = buildCreatorPhase2FreshnessClause(forceSql, { forceRefresh: true });
    await forceSql`SELECT 1 FROM universal_master_pins p WHERE ${forcedClause};`;
    const forcedText = forceSql.calls[0]?.sql || '';
    assert.match(forcedText, /p\.pin_status\s*=\s*'live'/i);

    const mockSql = createMockSql(() => []);

    let httpCalls = 0;
    const collectors = { refreshedPins: [], metricSnapshots: [], masterPinsToSync: [] };
    const skipRes = await processCreatorCatalogPin(
      { pin_id: '710000000010', save_count: 8500, metadata: { status: 'deleted_410' } },
      {
        forceRefresh: true,
        fetchPinFromPinResourceFn: async () => { httpCalls += 1; return null; },
        fetchPinFromPinterestFn: async () => { httpCalls += 1; return null; }
      },
      collectors
    );
    assert.equal(skipRes.isDeleted, true);
    assert.equal(httpCalls, 0, 'forceRefresh=true must still make 0 HTTP calls for tombstoned pins');
    assert.equal(collectors.masterPinsToSync.length, 0);

    await fetchCampaignTrackedPinsForWorker(mockSql, { workerIndex: 0, workerTotal: 20, workspaceId: 1 });
    await fetchWatchlistPinsForWorker(mockSql, { workerIndex: 0, workerTotal: 20, workspaceId: 1 });
    await fetchNewbornInboxPinsForWorker(mockSql, { workerIndex: 0, workerTotal: 20, workspaceId: 1 });
    assert.equal(mockSql.calls.length, 3);
    for (const c of mockSql.calls) {
      assert.match(c.sql, /ump\.pin_status\s*=\s*'live'/i, 'All 3 standalone velocity pools must exclude tombstoned pins');
    }

    assert.equal(
      evaluatePinGraphCandidateRules({ candidate_pin_id: '710000000011', saves: 5000, metadata: { is_deleted: true } }, {}),
      false,
      'Rule evaluator must immediately reject tombstoned candidates'
    );
  });

  it('4. S2-7: sole-owner destructive guard includes non-full_sweep creator ownership & annotations-recheck tombstones confirmed 404/410', async () => {
    const soleSql = createMockSql((q) => {
      if (/other_ws_links/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
      return [];
    });
    const soleOut = await assertPinSoleOwnerForDestructiveOp(soleSql, '710000000020', 1);
    assert.equal(soleOut.isSoleOwner, false);
    const otherQuery = soleSql.calls.find((c) => /other_ws_links/i.test(c.sql))?.sql || '';
    assert.equal(/ww_o\.sweep_mode\s*=\s*'full_sweep'/i.test(otherQuery), false, 'S2-7: must not restrict other_ws_links to full_sweep watchlist');
    assert.equal(/fci_o\.tracking_mode\s*=\s*'full_sweep'/i.test(otherQuery), false, 'S2-7: must not restrict other_ws_links to full_sweep folder items');

    const recheck404Sql = createMockSql(() => []);
    const r404 = await recheckPinAnnotationsZeroCookie({
      sql: recheck404Sql,
      pinId: '710000000021',
      workspaceId: 2,
      fetchPinResourceFn: async () => ({ ok: false, status: 404, confirmed_deleted: true, error: 'Not found' })
    });
    assert.deepEqual([r404.ok, r404.status, r404.is_deleted, r404.deleted_status], [false, 404, true, 'archived_404']);
    assert.ok(
      recheck404Sql.calls.some((c) => /UPDATE\s+universal_master_pins[\s\S]*daily_save_velocity\s*=\s*NULL/i.test(c.sql)),
      'annotations-recheck 404 must stamp tombstone and null live velocities on UMP'
    );
    assert.ok(
      recheck404Sql.calls.some((c) => /UPDATE\s+keyword_serp_positions[\s\S]*is_displaced\s*=\s*TRUE/i.test(c.sql)),
      'annotations-recheck 404 must displace active SERP rows to Displaced Vault'
    );

    const recheck503Sql = createMockSql(() => []);
    const r503 = await recheckPinAnnotationsZeroCookie({
      sql: recheck503Sql,
      pinId: '710000000022',
      workspaceId: 2,
      fetchPinResourceFn: async () => ({ ok: false, status: 503, is_transient_error: true, error: 'Upstream 503' })
    });
    assert.deepEqual([r503.ok, r503.status, r503.is_deleted ?? false], [false, 503, false]);
    assert.equal(recheck503Sql.calls.length, 0, 'Transient 503 must perform 0 tombstone writes');

    // Newborn harvester-hydration 404 tombstone must clear all 5 live velocities/gains and preserve prior deleted_at
    const harvSql = createMockSql(() => []);
    const harvCandMap = new Map([['710000000023', { pin_id: '710000000023', daily_save_velocity: 12.5, metadata: { deleted_at: '2026-10-01T00:00:00Z' } }]]);
    await runPinHydrationBatch(
      [{ pin_id: '710000000023' }],
      {
        sql: harvSql,
        router: { discoveryBreaker: { state: 'CLOSED', getRemainingCooldownMs: () => 0 }, requestJson: async () => ({ ok: false, status: 404, data: null }) },
        rootPinCache: new Map(),
        nowMs: Date.parse('2026-11-10T00:00:00Z'),
        resolveRootPin: false,
        signal: null,
        candidateMap: harvCandMap,
        attemptedHydrationPinIds: new Set(),
        funnel: { matched_repins: 0, hydrated_pins: 0 },
        ingestCandidate: () => {},
        reportProgress: async () => {},
        state: { cancelledTriggered: false, hydrationRateLimitedGlobal: false, salvageTriggered: false, stopReason: null }
      }
    );
    const harvUpdateSql = harvSql.calls.find((c) => /UPDATE\s+universal_master_pins/i.test(c.sql))?.sql || '';
    for (const col of ['daily_save_velocity', 'daily_repin_velocity', 'delta_saves_24h', 'delta_repins_24h', 'gains_7d']) {
      assert.match(harvUpdateSql, new RegExp(`${col}\\s*=\\s*NULL`, 'i'), `harvester-hydration 404 must clear ${col} = NULL`);
    }
    assert.doesNotMatch(harvUpdateSql, /\bgains_(?:5|10|15)d\b/i, 'harvester-hydration 404 must omit retired gains_5d/10d/15d');
    assert.match(harvUpdateSql, /NULLIF\(BTRIM\((?:ump\.)?metadata->>'deleted_at'\),\s*''\)\s+IS\s+NOT\s+NULL/i, 'harvester-hydration 404 must preserve existing deleted_at');
    assert.deepEqual([harvCandMap.get('710000000023')?.daily_save_velocity, harvCandMap.get('710000000023')?.metadata?.deleted_at], [null, '2026-10-01T00:00:00Z']);
  });

  it('5. S5-1..S5-4: propagates fatal PG errors (42703/42P01) instead of swallowing in enrichment, watchlist, pin sync & creator slices', async () => {
    // S5-1: early return shape + inner & outer fatal PG rethrow
    const earlyRes = await enrichCandidatesWithPinMetrics('710000000030', {}, [{ candidate_pin_id: '710000000031', ump_metadata: { is_deleted: true } }], {
      sql: createMockSql(() => [])
    });
    assert.deepEqual(earlyRes, {
      total: 0,
      pidgetsHits: 0,
      fallbackCalls: 0,
      enriched: 0,
      catalogUpserted: 0,
      archived404: 0,
      archived404PinIds: [],
      enrichedRows: []
    });

    const outerFatalSql = createMockSql(() => { throw makeFatalPgErr('42P01', 'relation "missing_tbl" does not exist'); });
    await assert.rejects(
      () => enrichCandidatesWithPinMetrics('710000000030', {}, null, { sql: outerFatalSql }),
      (err) => err?.code === '42P01'
    );

    const innerFatalSql = createMockSql((q) => {
      if (/UPDATE\s+universal_master_pins/i.test(q)) throw makeFatalPgErr('42703');
      return [];
    });
    await assert.rejects(
      () => enrichCandidatesWithPinMetrics('710000000030', {}, [{ candidate_pin_id: '710000000032', title: '' }], {
        sql: innerFatalSql,
        fetchPinsBatchFromPidgets: async () => new Map(),
        fetchPinDetails: async () => ({ notFound: true, status: 404, confirmed_deleted: true, is_deleted: true, deleted_status: 'archived_404' })
      }),
      (err) => err?.code === '42703'
    );

    // S5-2: watchlist-queries.mjs propagates fatal PG error
    const wlSql = createMockSql((q) => {
      if (/GROUP\s+BY\s+entity_type/i.test(q)) return [{ entity_type: 'pin', cnt: 1 }];
      if (/FROM\s+workspace_watchlist/i.test(q)) return [{ id: 1, workspace_id: 1, entity_type: 'pin', entity_key: '710000000033', sweep_mode: 'quick' }];
      if (/WITH\s+wl_pin_ids/i.test(q)) throw makeFatalPgErr('42703');
      return [];
    });
    await assert.rejects(() => listWatchlist(wlSql, { workspaceId: 1 }), (err) => err?.code === '42703');

    // S5-3: pins-mutation-routes.mjs does not swallow fatal PG error on 404 tombstone UPDATE (returns 500 instead of 404)
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
      const routeSql = createMockSql((q) => {
        if (/UPDATE\s+universal_master_pins/i.test(q)) throw makeFatalPgErr('42703', 'column "bad_col" does not exist');
        if (/FROM\s+universal_master_pins|caller_links|pin_visible|anchor_ts/i.test(q)) return [{ owned: true, anchor_ts: '2026-10-01T00:00:00Z' }];
        return [{ owned: true }];
      });
      const app = await makeTestApp({ sql: routeSql });
      const res = await app.inject({
        method: 'POST',
        url: '/api/pins/710000000034/sync',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { mode: 'quick' }
      });
      assert.equal(res.statusCode, 500, 'Fatal PG 42703 on tombstone UPDATE must propagate as 500 SYNC_ERROR, not be swallowed into 404');
      assert.equal(res.json().error, 'SYNC_ERROR');
      await app.close();
    } finally {
      globalThis.fetch = origFetch;
    }

    // S5-4: creator-velocity-worker-slices.mjs rethrows fatal PG error on profile stamp & watchlist sweep stamp
    const sliceSql = createMockSql((q) => {
      if (/UPDATE\s+competitor_profiles/i.test(q)) throw makeFatalPgErr('42703');
      return [];
    });
    await assert.rejects(
      () => runMultiAccountBatchWorker(
        sliceSql,
        [{ id: 10, username: 'studio_creator' }],
        { crawlMode: 'refresh', workerIndex: 0, workerTotal: 1 },
        {
          syncCompetitorProfileFn: async () => ({ ok: true }),
          syncCompetitorBoardsFn: async () => ({ ok: true }),
          syncCompetitorPinsFn: async () => ({ ok: true }),
          syncCompetitorBoardPinsFn: async () => ({ ok: true }),
          stampWatchlistCreatorSweepFn: async () => []
        }
      ),
      (err) => err?.code === '42703'
    );
    const stampFatalSql = createMockSql(() => []);
    await assert.rejects(
      () => runMultiAccountBatchWorker(
        stampFatalSql,
        [{ id: 10, username: 'studio_creator' }],
        { crawlMode: 'refresh', workerIndex: 0, workerTotal: 1 },
        {
          syncCompetitorProfileFn: async () => ({ ok: true }),
          syncCompetitorBoardsFn: async () => ({ ok: true }),
          syncCompetitorPinsFn: async () => ({ ok: true }),
          syncCompetitorBoardPinsFn: async () => ({ ok: true }),
          stampWatchlistCreatorSweepFn: async () => { throw makeFatalPgErr('42P01', 'relation "workspace_watchlist" does not exist'); }
        }
      ),
      (err) => err?.code === '42P01'
    );

    // Fatal PG propagation across newborn-fleet-dispatch, board-gate, phase1b, auth-session-sql, rollup-leaderboard & trends-service
    const fatal42p01Sql = createMockSql(() => { throw makeFatalPgErr('42P01', 'relation "missing_tbl" does not exist'); });
    await assert.rejects(() => runNewbornFleetDispatch({ sql: fatal42p01Sql, parsedArgs: { targetMode: 'discovery' }, env: {} }), { code: '42P01' });
    await assert.rejects(() => syncPhase1ABoardsMetadataPass(fatal42p01Sql, [{ competitorId: 1, username: 'c1' }], { ownerLockedBoardsMeta: false, syncBoardsMetadataFn: async () => ({ ok: true }) }), { code: '42P01' });
    await assert.rejects(() => syncPhase1ABoardsMetadataPass(fatal42p01Sql, [{ competitorId: 1, username: 'c1' }], { ownerLockedBoardsMeta: true, syncBoardsMetadataFn: async () => ({ ok: true }) }), { code: '42P01' });
    await assert.rejects(
      () => runPhase1BWatchlistFullSweep(fatal42p01Sql, [{ id: 1, username: 'c1' }], { fullSweepDueMap: new Map([['c1', [{ workspace_id: 1 }]]]) }, { syncFullCreatorCatalogFn: async () => { throw makeFatalPgErr('42703', 'column "bad" does not exist'); } }),
      { code: '42703' }
    );
    await assert.rejects(() => persistVaultCookieExpiredSql(fatal42p01Sql, 1, 'workspace:1:pool:1', 'expired'), { code: '42P01' });
    await assert.rejects(() => persistVaultCookieValidSql(fatal42p01Sql, 1, 'workspace:1:pool:1'), { code: '42P01' });
    await assert.rejects(() => listDomainsIntelligenceFast(fatal42p01Sql, { workspaceId: 1, allowBackgroundRefresh: false }), { code: '42P01' });
    const trendsCollageFatalSql = createMockSql((q, vals) => {
      if (q.includes('FROM trends_cache') && String(vals[0] || '') === 'term_trends') {
        return [{ payload: { success: true, term: 'oak table', collage_images: [] }, expires_at: new Date(Date.now() + 60_000).toISOString() }];
      }
      if (q.includes('FROM trends_cache')) throw makeFatalPgErr('42P01', 'relation "trends_cache" does not exist');
      return [];
    });
    await assert.rejects(() => fetchPinterestTrends('oak table', 'US', false, { sql: trendsCollageFatalSql, includeCollage: true }), { code: '42P01' });
  });

  it('6. Rule B: propagates is_deleted across wire serializers, renders red Removed · 404 badges, and honors hard SSR byte budgets', async () => {
    const formatted = formatPin({ id: '710000000040', title: 'Archived Craft', save_count: 10000, is_deleted: true });
    assert.deepEqual([formatted.is_deleted, formatted.deleted_status, formatted.save_count], [true, 'archived_404', 10000]);

    const synth = synthesizeCanonicalMasterRecord({
      pin: {
        pin_id: '710000000040',
        title: 'Archived Craft',
        save_count: 10000,
        repin_count: 840,
        daily_save_velocity: 99,
        gains_7d: 500,
        metadata: { deleted_status: 'deleted_410', deleted_at: '2026-11-01T00:00:00Z' }
      }
    });
    assert.deepEqual(
      [synth.is_deleted, synth.deleted_status, synth.save_count, synth.repin_count, synth.daily_save_velocity, synth.gains_7d, synth.metadata.is_deleted],
      [true, 'archived_404', 10000, 840, null, null, true]
    );
    assert.ok(PIN_DOSSIER_200_SCHEMA.properties.creative.properties.is_deleted);
    assert.ok(PIN_DOSSIER_200_SCHEMA.properties.creative.properties.deleted_status);
    assert.ok(PIN_DOSSIER_200_SCHEMA.properties.creative.properties.deleted_at);

    const slimMeta = slimSerpPinMetadata({ is_deleted: true, deleted_status: 'archived_404', deleted_at: '2026-11-01T00:00:00Z', junk: 1 });
    assert.deepEqual(slimMeta, { is_deleted: true, deleted_status: 'archived_404', deleted_at: '2026-11-01T00:00:00Z' });

    const dispPin = formatDisplacedPinRow({
      pin_id: '710000000040',
      title: 'Archived Craft',
      save_count: 10000,
      repin_count: 840,
      last_known_rank: 3,
      daily_save_velocity: 45,
      delta_saves_24h: 45,
      metadata: { is_deleted: true, deleted_status: 'archived_404' }
    });
    assert.deepEqual(
      [dispPin.is_deleted, dispPin.deleted_status, dispPin.save_count, dispPin.last_known_rank, dispPin.daily_save_velocity, dispPin.delta_saves_24h],
      [true, 'archived_404', 10000, 3, null, null]
    );

    const serpCompSql = createMockSql((q) => {
      if (/WITH\s+kw_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM\s+tracked_keywords/i.test(q)) return [{ id: 10, keyword: 'autumn decor', category: 'Home', is_active: true, last_crawled_at: '2026-11-10T00:00:00Z' }];
      if (/WITH\s+displaced_ksp/i.test(q)) {
        return [{
          pin_id: '710000000040',
          keyword_id: 10,
          last_known_rank: 3,
          title: 'Archived Craft',
          save_count: 10000,
          repin_count: 840,
          daily_save_velocity: 45,
          metadata: { is_deleted: true, deleted_status: 'archived_404' }
        }];
      }
      if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 1 }];
      if (/PERCENTILE_CONT/i.test(q)) return [{ median_saves: 500, domainless_top10: 0 }];
      return [];
    });
    const comp = await getKeywordSERPComparison(serpCompSql, 10, { workspaceId: 1 });
    assert.equal(comp.dropped_out_pins.length, 1);
    assert.deepEqual(
      [comp.dropped_out_pins[0].is_deleted, comp.dropped_out_pins[0].save_count, comp.dropped_out_pins[0].daily_save_velocity],
      [true, 10000, null]
    );

    // UI badge rendering & hard SSR byte budget verification
    const pinRowHtml = renderPinRowTemplate();
    assert.match(pinRowHtml, /text-rose-600 dark:text-rose-400[^>]*>Removed · 404<\/span>/);
    assert.equal(/x-html|innerHTML/i.test(pinRowHtml), false);

    const kwHtml = getKeywordsPageHtml('', '', '1');
    const kwBytes = Buffer.byteLength(kwHtml, 'utf8');
    assert.ok((kwHtml.match(/Removed · 404/g) || []).length >= 3, 'SERP Matrix table, Displaced Vault & cards must render Removed · 404');
    assert.match(kwHtml, /kw-rose[^>]*>Removed · 404<\/span>/);
    assert.ok(kwBytes < 245 * 1024, `/campaigns/1/keywords SSR payload (${kwBytes} B) exceeded 245 KiB cap`);

    const pinHtml = getPinDetailPageHtml('1098245059167667976');
    const pinBytes = Buffer.byteLength(pinHtml, 'utf8');
    assert.match(pinHtml, /dossier\?\.creative\?\.is_deleted[\s\S]*chip-rose[\s\S]*Removed · 404/);
    assert.ok(pinBytes < 175 * 1024, `/pin/:id SSR payload (${pinBytes} B) exceeded 175 KiB cap`);
  });
});
