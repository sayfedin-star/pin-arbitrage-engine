/**
 * tests/155-pr33-creators-payloads-and-fleet-failure-guards.test.mjs
 *
 * PR #33 Worker 4 Verification (`<= 490 NL`, zero `node:fs`):
 * - P1-13 / P1-09: VARCHAR(N) clamping & `website_url` sanitization across creator ingest, boards, quick-peek, profiles
 * - P2-27: Pre-dedup NUL / lone-surrogate sanitization in `boards-upsert-sql.mjs` (0 `SQLSTATE 21000`)
 * - P2-28: `Infinity > 0` & INT4/BIGINT numeric clamps across profile sync, metrics record, boards & snapshots
 * - P2-29: `toSafePgIsoTimestamp` rejecting invalid dates & `-000001` / `+275760` years
 * - P1-14: Section persist isolation, Phase 1A atomic `runInTx` + dropped batch tracking, Phase 1B & crawler fail-closed gate
 * - P2-30: Transient-only `503` on `/api/creators` & `/api/creators/boards`, fatal PG rethrow in fleet helpers & consolidator
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { syncCompetitorPins } from '../src/modules/creators/creator-ingest.mjs';
import { getOrSyncBoardDetail } from '../src/modules/creators/boards-detail.mjs';
import { upsertCompetitorBoardsBatchTx } from '../src/modules/creators/boards-upsert-sql.mjs';
import { syncBoardPidgetsAndSectionsStage } from '../src/modules/creators/boards-pins-hydrate.mjs';
import { handleQuickPeekPinTrack } from '../src/modules/creators/quick-peek-track.mjs';
import { computeCompetitorProfileMetrics } from '../src/modules/creators/competitors-profile-sync-helpers.mjs';
import { trackCompetitor } from '../src/modules/creators/competitors-profile-sync.mjs';
import { upsertCompetitorHistorySnapshotsBatchSql } from '../src/modules/creators/competitors-snapshot-upsert-sql.mjs';
import { buildCreatorProfileMetricRecord } from '../scripts/lib/creator-profile-metrics-record.mjs';
import { runPhase1ABatchPulse } from '../scripts/lib/creator-velocity-phase1a.mjs';
import { runPhase1BWatchlistFullSweep } from '../scripts/lib/creator-velocity-phase1b.mjs';
import { runCreatorVelocityWorker } from '../scripts/creator-velocity-crawler.mjs';
import { healCreatorCeilings } from '../scripts/lib/creator-fleet-helpers.mjs';
import { runCreatorFleetDispatch, runCreatorFleetConsolidate } from '../scripts/creator-fleet.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const HDR = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const INT4_MAX = 2147483647;
const makePgErr = (code, message) => Object.assign(new Error(message), { code });
const hasLoneSurrogate = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(String(s || ''));
const unwrapJsonbParam = (v) => {
  if (v && typeof v === 'object' && 'value' in v) return v.value;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch (_) { return v; } }
  return v;
};

describe('155.1 — P1-13 / P1-09: VARCHAR(N) Clamps & website_url Sanitization', () => {
  it('bounds creator-ingest board_name backfill with LEFT(trim(cp.board_name), 255) in SQL', async () => {
    const sql = createMockSql((q) => {
      if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 12, username: 'bakery_pro' }];
      if (/SELECT id, username, monthly_reach/i.test(q)) return [{ id: 12, username: 'bakery_pro', monthly_reach: 50000, profile_views: 12000, profile_status: 'active' }];
      return [];
    });
    const res = await syncCompetitorPins(sql, 12, 'bakery_pro', {
      maxPages: 1,
      fetchActivityPinsFn: async () => ({ ok: true, pins: [], nextBookmark: '-end-' })
    });
    assert.equal(res.ok, true);
    const backfillCall = sql.calls.find((c) => /INSERT INTO competitor_boards/i.test(c.sql));
    assert.ok(backfillCall && /LEFT\(trim\(cp\.board_name\),\s*255\)/i.test(backfillCall.sql));
  });

  it('clamps boards-detail VARCHAR(64)/VARCHAR(255), INT4 metrics, and rejects toxic timestamps', async () => {
    const sql = createMockSql((q) => (/FROM competitor_profiles/i.test(q) ? [{ id: 7, username: 'craft_hub' }] : []));
    const overBoardId = `${'b'.repeat(63)}\uD83D\uDE00\u0000tail`;
    const overName = `${'n'.repeat(254)}\uD83D\uDE00\u0000extra`;
    const ssrHtml = `<script id="__PWS_INITIAL_PROPS__" type="application/json">${JSON.stringify({
      initialReduxState: {
        boards: {
          'long-board': {
            id: overBoardId, name: overName, url: '/craft_hub/long-board/',
            pin_count: 9_999_999_999, follower_count: 9_999_999_999, section_count: 'not-a-num',
            created_at: '+275760-09-13T00:00:00.000Z'
          }
        }
      }
    })}</script>`;
    const detail = await withMockedGlobalFetch(
      async () => new Response(ssrHtml, { status: 200, headers: { 'content-type': 'text/html' } }),
      () => getOrSyncBoardDetail(sql, 'craft_hub', 'long-board', { allowScrape: true, hasFullSweep: true })
    );

    const insertCall = sql.calls.find((c) => /INSERT INTO competitor_boards/i.test(c.sql));
    assert.ok(insertCall, 'Expected competitor_boards INSERT');
    const [, boundBoardId, boundName, , boundPins, boundFollowers, boundSections, boundCreatedAt] = insertCall.values;
    assert.ok(boundBoardId.length <= 64 && !boundBoardId.includes('\u0000') && !hasLoneSurrogate(boundBoardId));
    assert.ok(boundName.length <= 255 && !boundName.includes('\u0000') && !hasLoneSurrogate(boundName));
    assert.deepEqual([boundPins, boundFollowers, boundSections, boundCreatedAt], [INT4_MAX, INT4_MAX, 0, null]);
    assert.deepEqual([detail.board_id, detail.pin_count, detail.follower_count, detail.board_created_at], [boundBoardId, INT4_MAX, INT4_MAX, null]);
  });

  it('clamps quick-peek-track VARCHAR(64)/VARCHAR(32), BIGINT/INT4 metrics & timestamps cleanly', async () => {
    const sql = createMockSql((q) => (/FROM public\.competitor_profiles cp/i.test(q)
      ? [{ id: 19, username: 'decor_brand', website_url: 'https://decor.example.com', profile_status: 'active', deleted_at: null, metadata: {}, is_active_in_ws: true }]
      : []));
    const pinId = '1234567890123';
    const toxicPin = {
      pin_id: pinId, creator_username: 'decor_brand', pinner: { username: 'decor_brand' },
      board: { id: `${'x'.repeat(63)}\uD83D\uDE80\u0000extra`, name: 'Inspo', url: '/decor_brand/inspo/' },
      dominant_color: `${'#'.repeat(31)}\uD83D\uDE80\u0000overflow`,
      save_count: 1e25, repin_count: Infinity, comment_count: 5_000_000_000, done_count: 1e25,
      created_at_pinterest: '-000001-01-01T00:00:00.000Z', created_at: '2026-02-31'
    };
    const res = await handleQuickPeekPinTrack(sql, {
      workspaceId: 1, competitorId: 19, pinId, action: 'enroll',
      fetchPinsBatchFromPidgetsFn: async () => new Map([[pinId, toxicPin]])
    });
    assert.equal(res.enrolled_count, 1);
    const umpCall = sql.calls.find((c) => /INSERT INTO public\.universal_master_pins/i.test(c.sql));
    assert.ok(umpCall, 'Expected UMP INSERT');
    const boundBoardId = umpCall.values[4];
    const boundColor = umpCall.values[14];
    assert.ok(boundBoardId.length <= 64 && !boundBoardId.includes('\u0000') && !hasLoneSurrogate(boundBoardId));
    assert.ok(boundColor.length <= 32 && !boundColor.includes('\u0000') && !hasLoneSurrogate(boundColor));
    assert.deepEqual([umpCall.values[15], umpCall.values[16], umpCall.values[17], umpCall.values[18]], [null, Number.MAX_SAFE_INTEGER, null, INT4_MAX]);
  });

  it('clamps display_name <= 255 in trackCompetitor, profile-sync-helpers & profile-metrics-record and sanitizes website_url in pulse mode', async () => {
    const longName = `${'A'.repeat(254)}\uD83D\uDE00\u0000overflow`;
    const sql = createMockSql((q) => (/INSERT INTO competitor_profiles/i.test(q)
      ? [{ id: 88, username: 'studio_alpha', display_name: 'studio_alpha', monthly_reach: Number.MAX_SAFE_INTEGER, profile_views: 0 }]
      : []));
    await trackCompetitor(sql, { username: 'studio_alpha', display_name: longName, monthly_reach: 1e25, profile_views: Infinity, is_synced: true });
    const trackInsert = sql.calls.find((c) => /INSERT INTO competitor_profiles/i.test(c.sql));
    const [, boundDisplayName, boundReach, boundViews] = trackInsert.values;
    assert.ok(boundDisplayName.length <= 255 && !boundDisplayName.includes('\u0000') && !hasLoneSurrogate(boundDisplayName));
    assert.deepEqual([boundReach, boundViews], [Number.MAX_SAFE_INTEGER, 0]);

    const overHostUrl = `https://${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.example.com/shop`;
    const helperOut = computeCompetitorProfileMetrics({
      res: { display_name: longName, website_url: overHostUrl },
      rawReach: 50000, rawViews: 10000, existingProfile: { website_url: 'https://clean-brand.example.com/shop' },
      cleanUsername: 'studio_alpha', prior24h: null, baseline7d: null
    });
    assert.ok(helperOut.displayName.length <= 255 && !helperOut.displayName.includes('\u0000') && !hasLoneSurrogate(helperOut.displayName));
    assert.equal(helperOut.decodedWebsite, 'https://clean-brand.example.com/shop');

    const pulseBuilt = buildCreatorProfileMetricRecord(
      { username: 'studio_alpha', display_name: longName, website_url: overHostUrl },
      { display_name: longName, monthly_reach: 50000, profile_views: 10000, website_url: 'javascript:alert(1)' },
      {}, { mode: 'pulse' }
    );
    assert.equal(pulseBuilt.dead, false);
    assert.ok(pulseBuilt.record.display_name.length <= 255 && !hasLoneSurrogate(pulseBuilt.record.display_name));
    assert.equal(pulseBuilt.record.website_url, null);
  });
});

describe('155.2 — P2-27 / P2-28 / P2-29: Pre-Dedup Key Collapse, Infinity > 0 & Timestamp Guards', () => {
  it('deduplicates NUL/lone-surrogate board_ids before jsonb_to_recordset and clamps counts & timestamps in boards-upsert-sql', async () => {
    const sql = createMockSql(() => [{ id: 1, is_new_board: false }]);
    await upsertCompetitorBoardsBatchTx(sql, 42, [
      { board_id: 'b_100', name: 'Board One', pin_count: 10, last_pinned_at: '2025-07-01T10:00:00Z' },
      { board_id: 'b_100\u0000', name: 'Board One NUL', pin_count: Infinity, follower_count: 9e12, section_count: -7, last_pinned_at: '-000001-01-01T00:00:00.000Z', board_created_at: '2026-02-31' },
      { board_id: 'b_100\uD800', name: `${'Z'.repeat(254)}\uD83D\uDE00more`, pin_count: Infinity, follower_count: 9e12, section_count: -7, last_pinned_at: '+275760-09-13T00:00:00.000Z', board_created_at: 'not-a-date' },
      { board_id: 'b_200', name: 'Board Two', pin_count: 25, follower_count: 15, section_count: 3, last_pinned_at: '2025-08-15T12:30:00Z', board_created_at: '2024-01-05T00:00:00Z' }
    ]);
    const upsertCall = sql.calls.find((c) => /INSERT INTO competitor_boards/i.test(c.sql));
    const payload = unwrapJsonbParam(upsertCall.values.find((v) => Array.isArray(unwrapJsonbParam(v))));
    assert.equal(payload.length, 2, 'Colliding NUL/surrogate board_ids must collapse into 1 row before SQL');
    const [b100, b200] = payload;
    assert.equal(b100.board_id, 'b_100');
    assert.ok(b100.name.length <= 255 && !hasLoneSurrogate(b100.name));
    assert.deepEqual([b100.pin_count, b100.follower_count, b100.section_count, b100.last_pinned_at, b100.board_created_at], [0, INT4_MAX, 0, null, null]);
    assert.deepEqual([b200.last_pinned_at, b200.board_created_at], ['2025-08-15T12:30:00.000Z', '2024-01-05T00:00:00.000Z']);
  });

  it('blocks Infinity > 0 and INT4/BIGINT overflow across profile metrics helpers, record builder & snapshot batch upsert', async () => {
    const baseExisting = { monthly_reach: 1000, profile_views: 42000, total_pins: 120, total_boards: 8, follower_count: 5000, following_count: 50 };
    const toxicRes = { monthly_reach: 1e25, profile_views: Infinity, total_pins: Infinity, total_boards: 9_999_999_999, follower_count: Infinity, following_count: 3_000_000_000 };
    const prior24h = { monthly_reach: 900, profile_views: 40000, total_pins: 100, total_boards: 5 };
    const baseline7d = { monthly_reach: 800, profile_views: 30000, total_pins: 80, total_boards: 4 };

    const syncMetrics = computeCompetitorProfileMetrics({
      res: toxicRes, rawReach: 1e25, rawViews: Infinity, existingProfile: baseExisting,
      cleanUsername: 'mega_creator', prior24h, baseline7d
    });
    assert.deepEqual(
      [syncMetrics.totalPins, syncMetrics.totalBoards, syncMetrics.followers, syncMetrics.following, syncMetrics.monthlyReach, syncMetrics.profileViews],
      [120, INT4_MAX, 5000, INT4_MAX, Number.MAX_SAFE_INTEGER, 42000]
    );
    assert.ok(Number.isSafeInteger(syncMetrics.deltaBoards24h) && syncMetrics.deltaBoards24h <= INT4_MAX);

    const recBuilt = buildCreatorProfileMetricRecord({ username: 'mega_creator', ...baseExisting }, toxicRes, { prior24h }, { mode: 'metrics' });
    assert.equal(recBuilt.dead, false);
    assert.deepEqual(
      [recBuilt.record.total_pins, recBuilt.record.total_boards, recBuilt.record.follower_count, recBuilt.record.following_count, recBuilt.record.monthly_reach, recBuilt.record.profile_views],
      [120, INT4_MAX, 5000, INT4_MAX, Number.MAX_SAFE_INTEGER, 42000]
    );

    const snapSql = createMockSql(() => []);
    await upsertCompetitorHistorySnapshotsBatchSql(snapSql, [
      { competitor_id: 9_999_999_999, monthly_reach: 10 },
      { competitor_id: 5, monthly_reach: 1e25, profile_views: Infinity, follower_count: 9e12, total_pins: NaN, total_boards: -9 }
    ]);
    const snapCall = snapSql.calls.find((c) => /INSERT INTO competitor_history_snapshots/i.test(c.sql));
    const snapRows = unwrapJsonbParam(snapCall.values.find((v) => Array.isArray(unwrapJsonbParam(v))));
    assert.equal(snapRows.length, 1);
    assert.deepEqual(
      [snapRows[0].competitor_id, snapRows[0].monthly_reach, snapRows[0].profile_views, snapRows[0].follower_count, snapRows[0].total_pins, snapRows[0].total_boards],
      [5, Number.MAX_SAFE_INTEGER, 0, INT4_MAX, 0, 0]
    );
  });
});

describe('155.3 — P1-14: Boards Sections Persist Isolation, Phase 1A Atomicity & Crawler Fail-Closed Gate', () => {
  it('rethrows fatal PG SQLSTATE from section pin persistence while isolating HTTP BoardSectionsResource fetch errors', async () => {
    const sql = createMockSql(() => []);
    const baseOpts = {
      numericId: 3, cleanUsername: 'chef_a', board: { board_id: 'b_sec', name: 'Soups', section_count: 1 },
      boardId: 'b_sec', resolvedBoardId: 'b_sec', boardName: 'Soups', boardSlug: 'soups',
      fetchBoardPinsPidgetsFn: async () => ({ ok: true, pins: [] }),
      fetchBoardRssPubDatesFn: async () => ({ ok: true, pubDatesByPinId: new Map() }),
      fetchPinsBatchFromPidgetsFn: async () => new Map()
    };
    await assert.rejects(
      () => syncBoardPidgetsAndSectionsStage(sql, {
        ...baseOpts,
        fetchBoardSectionsFn: async () => ({ ok: true, sections: [{ id: 'sec_1' }] }),
        fetchSectionPinsPidgetsFn: async () => ({ ok: true, pins: [{ pin_id: '100000000001', save_count: 50, repin_count: 10, title: 'Soup' }] }),
        upsertCompetitorPinsFn: async () => { throw makePgErr('22001', 'value too long for type character varying(64)'); }
      }),
      (err) => err?.code === '22001'
    );

    const fetchFailRes = await syncBoardPidgetsAndSectionsStage(sql, {
      ...baseOpts,
      fetchBoardSectionsFn: async () => { throw new Error('ECONNRESET while fetching BoardSectionsResource'); },
      fetchSectionPinsPidgetsFn: async () => ({ ok: true, pins: [] }),
      upsertCompetitorPinsFn: async () => {}
    });
    assert.equal(fetchFailRes.earlyReturn, null);
  });

  it('executes Phase 1A profile flush + snapshot upsert inside one runInTx, tracks dropped batches, and rethrows fatal PG errors', async () => {
    const accounts = [
      { id: 10, username: 'alpha_creator', monthly_reach: 1000, profile_views: 500 },
      { id: 11, username: 'beta_creator', monthly_reach: 2000, profile_views: 800 }
    ];
    const okUserRes = async (u) => ({ ok: true, username: u, account_type: 'business', is_partner: true, monthly_reach: 50000, profile_views: 15000, total_pins: 100, total_boards: 5 });

    let beginCalls = 0;
    const seenHandles = [];
    const txHandle = createMockSql((q) => {
      if (/INSERT INTO competitor_history_snapshots/i.test(q)) throw makePgErr('08006', 'transient connection drop during snapshot');
      return [];
    });
    const rootSql = createMockSql(() => []);
    rootSql.begin = async (fn) => { beginCalls += 1; return await fn(txHandle); };

    const dropRes = await runPhase1ABatchPulse(rootSql, accounts, {
      fetchUserResourceFn: okUserRes, flushProfilesFn: async (h) => { seenHandles.push(h); },
      syncBoardsMetadata: false, skipJitter: true, batchSize: 10
    });
    assert.equal(beginCalls, 1);
    assert.strictEqual(seenHandles[0], txHandle, 'flushProfilesFn MUST receive tx from runInTx, never root sql');
    assert.deepEqual([dropRes.flushedCount, dropRes.failedBatches, dropRes.droppedCreators], [0, 1, 2]);

    await assert.rejects(
      () => runPhase1ABatchPulse(createMockSql(() => []), accounts, {
        fetchUserResourceFn: okUserRes,
        flushProfilesFn: async () => { throw makePgErr('21000', 'ON CONFLICT DO UPDATE command cannot affect row a second time'); },
        syncBoardsMetadata: false, skipJitter: true
      }),
      (err) => err?.code === '21000'
    );
  });

  it('rethrows fatal PG errors in Phase 1B and fails creator-velocity-crawler when Phase 1A drops batches or Phase 1B fails 100%', async () => {
    const dueCtx = { fullSweepDueMap: new Map([['c1', [{ workspace_id: 1 }]], ['c2', [{ workspace_id: 1 }]]]) };
    const twoAccounts = [{ id: 1, username: 'c1' }, { id: 2, username: 'c2' }];

    await assert.rejects(
      () => runPhase1BWatchlistFullSweep(createMockSql(() => []), twoAccounts, dueCtx, {
        syncFullCreatorCatalogFn: async () => { throw makePgErr('54000', 'index row size exceeds btree version 4 maximum'); }
      }),
      (err) => err?.code === '54000'
    );

    const allFailRes = await runPhase1BWatchlistFullSweep(createMockSql(() => []), twoAccounts, dueCtx, {
      syncFullCreatorCatalogFn: async () => { throw new Error('upstream 502 bad gateway'); }
    });
    assert.deepEqual([allFailRes.eligibleCount, allFailRes.attemptedCount, allFailRes.sweptCount, allFailRes.errors.length], [2, 2, 0, 2]);

    const workerSql = createMockSql(() => []);
    const baseEnv = { MODE: 'creator_sweep', ACCOUNT_IDS: '' };
    const emptyP2 = { sliceCount: 0, refreshedCount: 0, pidgetsHitCount: 0, syncedCount: 0 };

    await assert.rejects(
      () => runCreatorVelocityWorker({
        sql: workerSql, env: baseEnv,
        runModeACreatorSweepFn: async () => ({
          aborted: false,
          phase1aRes: { accountsProcessed: 2, flushedCount: 0, failedBatches: 1, droppedCreators: 2, prunedCount: 0 },
          phase1bRes: { eligibleCount: 0, attemptedCount: 0, sweptCount: 0, stampedCount: 0, errors: [] },
          phase2Res: emptyP2
        })
      }),
      /Phase 1A dropped 1 DB flush batch/i
    );

    await assert.rejects(
      () => runCreatorVelocityWorker({
        sql: workerSql, env: baseEnv,
        runModeACreatorSweepFn: async () => ({
          aborted: false,
          phase1aRes: { accountsProcessed: 2, flushedCount: 2, failedBatches: 0, droppedCreators: 0, prunedCount: 0 },
          phase1bRes: { eligibleCount: 2, attemptedCount: 2, sweptCount: 0, stampedCount: 0, errors: ['upstream 502'] },
          phase2Res: emptyP2
        })
      }),
      /Phase 1B failed 100% of attempted sweeps/i
    );

    const partialOk = await runCreatorVelocityWorker({
      sql: workerSql, env: baseEnv,
      runModeACreatorSweepFn: async () => ({
        aborted: false,
        phase1aRes: { accountsProcessed: 2, flushedCount: 2, failedBatches: 0, droppedCreators: 0, prunedCount: 0 },
        phase1bRes: { eligibleCount: 2, attemptedCount: 2, sweptCount: 1, stampedCount: 1, errors: ['1 transient'] },
        phase2Res: emptyP2
      })
    });
    assert.equal(partialOk.phase1bRes.sweptCount, 1);

    // P1 #2: Expected circuit_breaker_open / rate_limited stops with populated catalogRes.errors must NOT fail the worker
    for (const blockedReason of ['circuit_breaker_open', 'rate_limited']) {
      const blockedP1b = await runPhase1BWatchlistFullSweep(createMockSql(() => []), twoAccounts, dueCtx, {
        syncFullCreatorCatalogFn: async () => ({
          ok: false, stopped_reason: blockedReason,
          errors: [{ stage: 'boards', message: `expected ${blockedReason}` }]
        })
      });
      assert.deepEqual([blockedP1b.attemptedCount, blockedP1b.sweptCount, blockedP1b.errors.length], [2, 0, 0]);
      const okBlockedWorker = await runCreatorVelocityWorker({
        sql: workerSql, env: baseEnv,
        runModeACreatorSweepFn: async () => ({
          aborted: false,
          phase1aRes: { accountsProcessed: 2, flushedCount: 2, failedBatches: 0, droppedCreators: 0, prunedCount: 0 },
          phase1bRes: blockedP1b,
          phase2Res: emptyP2
        })
      });
      assert.equal(okBlockedWorker.phase1bRes.errors.length, 0);
    }

    // Genuine non-blocked 0/N sweep failure with catalogRes.errors MUST still throw
    const nonBlockedP1b = await runPhase1BWatchlistFullSweep(createMockSql(() => []), twoAccounts, dueCtx, {
      syncFullCreatorCatalogFn: async () => ({ ok: false, stopped_reason: null, errors: ['unexpected catalog write failure'] })
    });
    assert.deepEqual([nonBlockedP1b.attemptedCount, nonBlockedP1b.sweptCount, nonBlockedP1b.errors.length], [2, 0, 2]);
    await assert.rejects(
      () => runCreatorVelocityWorker({
        sql: workerSql, env: baseEnv,
        runModeACreatorSweepFn: async () => ({
          aborted: false,
          phase1aRes: { accountsProcessed: 2, flushedCount: 2, failedBatches: 0, droppedCreators: 0, prunedCount: 0 },
          phase1bRes: nonBlockedP1b,
          phase2Res: emptyP2
        })
      }),
      /Phase 1B failed 100% of attempted sweeps/i
    );
  });
});

describe('155.4 — P2-30: Route Transient-Only 503 Gating & Fleet Fatal PG Rethrows', () => {
  it('returns HTTP 500 (never fake 503) on fatal PG/programming errors and HTTP 503 ONLY on transient PG drops for GET /api/creators and GET /api/creators/boards', async () => {
    let mode = 'fatal_pg';
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true, campaign_count: 0 }];
      if (/creator_workspaces AS/i.test(q)) return [{ id: 77, username: 'route_test_creator', owned: true, has_full_sweep: true, other_workspace_count: 0 }];
      if (/FROM competitor_boards/i.test(q) || /COUNT\(\*\) FILTER|FROM competitor_profiles/i.test(q)) {
        if (mode === 'fatal_pg') throw makePgErr('42703', 'column "missing_col" does not exist');
        if (mode === 'type_err') throw new TypeError('unexpected null dereference');
        throw makePgErr('53300', 'sorry, too many clients already');
      }
      return [];
    });

    const app = await createPooledTestApp({ sql });
    try {
      mode = 'fatal_pg';
      assert.equal((await app.inject({ method: 'GET', url: '/api/creators?refresh=true&_t=1', headers: HDR(1) })).statusCode, 500);
      assert.equal((await app.inject({ method: 'GET', url: '/api/creators/boards?username=route_test_creator&refresh=true&_t=2', headers: HDR(1) })).statusCode, 500);

      mode = 'type_err';
      assert.equal((await app.inject({ method: 'GET', url: '/api/creators?refresh=true&_t=3', headers: HDR(1) })).statusCode, 500);
      assert.equal((await app.inject({ method: 'GET', url: '/api/creators/boards?username=route_test_creator&refresh=true&_t=4', headers: HDR(1) })).statusCode, 500);

      mode = 'transient';
      const r5 = await app.inject({ method: 'GET', url: '/api/creators?refresh=true&_t=5', headers: HDR(1) });
      assert.equal(r5.statusCode, 503);
      assert.deepEqual([r5.json().error, r5.json().degraded], ['DB_UNAVAILABLE', true]);
      const r6 = await app.inject({ method: 'GET', url: '/api/creators/boards?username=route_test_creator&refresh=true&_t=6', headers: HDR(1) });
      assert.equal(r6.statusCode, 503);
      assert.deepEqual([r6.json().error, r6.json().degraded], ['DB_UNAVAILABLE', true]);
    } finally {
      await app.close();
    }
  });

  it('rethrows fatal PG SQLSTATE in healCreatorCeilings, creator-fleet dispatch prune, and creator-fleet consolidate ANALYZE', async () => {
    await assert.rejects(() => healCreatorCeilings(createMockSql(() => { throw makePgErr('42P01', 'relation "competitor_profiles" does not exist'); })), (e) => e?.code === '42P01');
    await assert.doesNotReject(() => healCreatorCeilings(createMockSql(() => { throw makePgErr('53300', 'too many clients already'); })));

    await assert.rejects(
      () => runCreatorFleetDispatch({
        sql: createMockSql(() => []), env: { TARGET_ACCOUNT: 'ALL' },
        pruneDeadZeroOneCreatorsFn: async () => { throw makePgErr('23503', 'foreign key violation'); }
      }),
      (e) => e?.code === '23503'
    );

    const consolidateFatalSql = createMockSql((q) => {
      if (/^ANALYZE /i.test(q.trim())) throw makePgErr('42P01', 'relation "competitor_boards" does not exist');
      return [];
    });
    await assert.rejects(
      () => runCreatorFleetConsolidate({ sql: consolidateFatalSql, env: { MODE: 'creator_sweep' }, pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 }) }),
      (e) => e?.code === '42P01'
    );

    const consolidateTransientSql = createMockSql((q) => {
      if (/^ANALYZE /i.test(q.trim())) throw makePgErr('53300', 'too many clients already');
      return [];
    });
    const okCons = await runCreatorFleetConsolidate({ sql: consolidateTransientSql, env: { MODE: 'creator_sweep' }, pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 }) });
    assert.equal(okCons.mode, 'creator_sweep');
  });
});
