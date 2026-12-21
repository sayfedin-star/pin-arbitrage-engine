/**
 * tests/serp-lock-convoy-and-deadlock.test.mjs
 *
 * Track W3 Offline Behavioral Suite (`<= 490 NL`, 0 node:fs, 0 public IPs):
 *  1. `isRetryablePgLockError` strict SQLSTATE classification (`40P01`/`55P03`/`40001` ONLY).
 *  2. `runInRetryableTx` lock/deadlock retry across `__paeEnteredTxCallback`, full jitter,
 *     non-replay safety for `08006` connection drops, active-tx & bare-mock degradation.
 *  3. Phase-1A UMP row-lock elimination: `masterCacheMap`/`globalSavesMap`/`immediateMap` skip,
 *     `insertMissingOnly: true` (`ON CONFLICT (pin_id) DO NOTHING`, 0 `pins_daily_metrics`),
 *     and live/hydrated `DO UPDATE` preservation.
 *  4. Two-phase `persistSerpTransaction`: pre-tx UMP, single `SET CONSTRAINTS DEFERRED`, single
 *     tombstone displacement, post-commit decoupled `promoteUnresolvedGuestPinsBatch` with full
 *     signature coverage, `FOR UPDATE OF ... SKIP LOCKED` backfills, and SERP tx `40P01` retry.
 *  5. Mode C `runFolderPinPartitionMode` Phase-1A concurrency cap (`<= 2`) & `recordCampaignRelatedPins` `40P01` retry.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isRetryablePgLockError as isRetryableFromRetry, withDbRetry } from '../src/db/retry.mjs';
import { isRetryablePgLockError, runInRetryableTx } from '../src/db/client.mjs';
import { attachTransactionBridge } from '../src/db/tx-bridge.mjs';
import { persistSerpTransaction } from '../src/modules/keywords/serp-crawler-post.mjs';
import { buildPinsToIngestBatch } from '../src/modules/keywords/serp-crawler-post-helpers.mjs';
import { ingestPinsBatch } from '../src/modules/pins/repository.mjs';
import { promoteUnresolvedGuestPinsBatch } from '../src/modules/pins/batch-writer-joins.mjs';
import { runFolderPinPartitionMode } from '../scripts/lib/keyword-velocity-modes-bc.mjs';
import { recordCampaignRelatedPins } from '../scripts/lib/cluster-intel-campaign.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const SIG_1 = '11111111111111111111111111111111';
const SIG_2 = '22222222222222222222222222222222';
const SIG_3 = '33333333333333333333333333333333';
const SIG_4 = '44444444444444444444444444444444';
const LEASE_TOKEN = '00000000-0000-4000-8000-000000000333';

function makePgErr(code, message = `PG ${code}`, useSqlState = false) {
  const err = new Error(message);
  if (useSqlState) err.sqlState = code;
  else err.code = code;
  return err;
}

function unwrapJsonParam(val) {
  const raw = (val && typeof val === 'object' && 'value' in val) ? val.value : val;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

/** Wraps `createMockSql` so every `begin()` records a monotonically increasing `txId` on each call. */
function createTxTrackedMockSql(handler = () => []) {
  const txRuns = [];
  let currentTxId = 0;
  const base = createMockSql((q, vals, calls) => handler(q, vals, calls, currentTxId));
  const origBegin = base.begin.bind(base);
  base.begin = async (...args) => {
    const txId = txRuns.length + 1;
    const rec = { txId, startIdx: base.calls.length, endIdx: base.calls.length, committed: false, errorCode: null };
    txRuns.push(rec);
    const prevTxId = currentTxId;
    currentTxId = txId;
    try {
      const out = await origBegin(...args);
      rec.committed = true;
      rec.endIdx = base.calls.length;
      return out;
    } catch (err) {
      rec.errorCode = err?.code || err?.sqlState || null;
      rec.endIdx = base.calls.length;
      throw err;
    } finally {
      currentTxId = prevTxId;
    }
  };
  base.noRetry = base;
  base.txRuns = txRuns;
  return base;
}

describe('W3.1 SSOT Retryable Lock Classifier & Transaction Kernel', () => {
  it('matches ONLY 40P01, 55P03, and 40001 in isRetryablePgLockError (re-exported by client.mjs)', () => {
    assert.equal(isRetryablePgLockError, isRetryableFromRetry);
    assert.equal(isRetryablePgLockError(makePgErr('40P01')), true);
    assert.equal(isRetryablePgLockError(makePgErr('55P03')), true);
    assert.equal(isRetryablePgLockError(makePgErr('40001')), true);
    assert.equal(isRetryablePgLockError(makePgErr('40p01', 'lowercase', true)), true);
    assert.equal(isRetryablePgLockError(makePgErr('55P03', 'sqlState', true)), true);

    for (const badCode of ['22P02', '23505', '08006', '08001', '42601', '42703', '53300', '57014', 'ECONNRESET']) {
      assert.equal(isRetryablePgLockError(makePgErr(badCode)), false, `Must reject ${badCode}`);
    }
    assert.equal(isRetryablePgLockError(null), false);
    assert.equal(isRetryablePgLockError(undefined), false);
    assert.equal(isRetryablePgLockError(new Error('deadlock text without sqlstate')), false);
  });

  it('retries 55P03 and 40P01 even when __paeEnteredTxCallback === true, while never replaying 08006 after callback entry', async () => {
    // 1. Bridged client: 55P03 then 40P01 inside tx callback (both get __paeEnteredTxCallback=true from tx-bridge) -> succeeds on 3rd try!
    let beginCount = 0;
    const rawPg = createMockSql(() => [{ ok: true }]);
    const origRawBegin = rawPg.begin.bind(rawPg);
    rawPg.begin = async (cb) => {
      beginCount += 1;
      return await origRawBegin(async (tx) => cb(tx));
    };
    const bridged = attachTransactionBridge(rawPg, { maxRetries: 3, baseDelayMs: 10, sleepFn: async () => {} });

    const seenDelays = [];
    let attempt = 0;
    const out = await runInRetryableTx(bridged, async (tx) => {
      attempt += 1;
      await tx`SELECT 1;`;
      if (attempt === 1) throw makePgErr('55P03', 'could not obtain lock');
      if (attempt === 2) throw makePgErr('40P01', 'deadlock detected');
      return { attempt, ok: true };
    }, {
      baseDelayMs: 100,
      maxDelayMs: 2500,
      jitterFn: () => 0.5,
      sleepFn: async (ms) => { seenDelays.push(ms); }
    });

    assert.deepEqual(out, { attempt: 3, ok: true });
    assert.equal(beginCount, 3, 'Must execute exactly 3 begin() calls via sql.noRetry without double-stacking');
    assert.deepEqual(seenDelays, [50, 100], 'Full jitter at rand=0.5 must yield 50ms (0.5*100) then 100ms (0.5*200)');

    // 2. Connection drop 08006 AFTER entering tx callback -> MUST NOT RETRY!
    let dropAttempts = 0;
    await assert.rejects(
      () => runInRetryableTx(bridged, async (tx) => {
        dropAttempts += 1;
        await tx`SELECT 1;`;
        throw makePgErr('08006', 'connection failure after commit');
      }, { sleepFn: async () => {} }),
      (err) => err?.code === '08006' && err.__paeEnteredTxCallback === true
    );
    assert.equal(dropAttempts, 1, '08006 after callback entry must NEVER replay transaction');

    // 3. Fatal 23505 inside callback -> MUST NOT RETRY!
    let uniqueAttempts = 0;
    await assert.rejects(
      () => runInRetryableTx(bridged, async () => {
        uniqueAttempts += 1;
        throw makePgErr('23505', 'duplicate key value');
      }, { sleepFn: async () => {} }),
      (err) => err?.code === '23505'
    );
    assert.equal(uniqueAttempts, 1);

    // 4. Bare mock without .begin or .noRetry degrades cleanly & retries 40001
    const bareSql = async () => [{ ok: 1 }];
    let bareTries = 0;
    const bareOut = await runInRetryableTx(bareSql, async (db) => {
      bareTries += 1;
      await db();
      if (bareTries === 1) throw makePgErr('40001', 'serialization failure');
      return 'bare-ok';
    }, { sleepFn: async () => {} });
    assert.equal(bareOut, 'bare-ok');
    assert.equal(bareTries, 2);

    // 5. Active tx handle (.savepoint without .begin) runs inline without retrying aborted outer tx
    const activeTx = async () => [];
    activeTx.savepoint = async (_n, cb) => cb(activeTx);
    let activeTries = 0;
    await assert.rejects(
      () => runInRetryableTx(activeTx, async () => {
        activeTries += 1;
        throw makePgErr('40P01');
      }, { sleepFn: async () => {} }),
      (err) => err?.code === '40P01'
    );
    assert.equal(activeTries, 1, 'Active tx handle must let outer tx retry instead of retrying on aborted tx');

    // 6. Plain withDbRetry WITHOUT retryOnLockConflict still refuses to retry __paeEnteredTxCallback=true 40P01
    let plainTries = 0;
    await assert.rejects(
      () => withDbRetry(async () => {
        plainTries += 1;
        const e = makePgErr('40P01');
        e.__paeEnteredTxCallback = true;
        throw e;
      }, { sleepFn: async () => {} }),
      (err) => err?.code === '40P01'
    );
    assert.equal(plainTries, 1);
  });
});

describe('W3.2 Phase-1A UMP Row-Lock Elimination (masterCacheMap Skip + DO NOTHING Stubs)', () => {
  it('skips existing Auth (incl. neededForGuest) & Guest pins from UMP ingest when skipTopEnrich=true, keeping brand-new & hydrated pins', () => {
    const authExistingShared = { pin_id: '100000000001', title: 'Auth+Guest Known in masterCacheMap', image_signature: SIG_1 };
    const authExistingSaves = { pin_id: '100000000002', title: 'Auth Known in globalSavesMap', image_signature: SIG_2 };
    const authBrandNew = { pin_id: '100000000003', title: 'Brand-new Auth Stub', image_signature: SIG_3 };
    const authHydrated = { pin_id: '100000000004', title: 'Freshly Live-Scraped Auth', was_live_scraped: true, save_count: 450 };
    const guestExisting = { pin_id: '100000000005', title: 'Guest Known in masterCacheMap', image_signature: SIG_4 };
    const guestBrandNew = { pin_id: '100000000006', title: 'Brand-new Guest Stub' };

    const batch = buildPinsToIngestBatch({
      kid: 42,
      livePreparedPins: [authExistingShared, authExistingSaves, authBrandNew, authHydrated],
      liveGuestIngestPins: [guestExisting, guestBrandNew],
      liveResolvedGuestPins: [
        { pin_id: '100000000001', guest_rank_position: 1, image_signature: SIG_1 },
        { pin_id: '100000000005', guest_rank_position: 2, image_signature: SIG_4 },
        { pin_id: '100000000006', guest_rank_position: 3 }
      ],
      immediateMap: new Map(),
      globalSavesMap: new Map([['100000000002', 500]]),
      masterCacheMap: new Map([
        ['100000000001', { is_hydrated: true }],
        ['100000000004', { is_hydrated: false }],
        ['100000000005', { is_hydrated: true }]
      ]),
      authPassRan: true,
      guestPassRan: true,
      skipTopEnrich: true
    });

    assert.deepEqual(
      batch.map((p) => p.pin_id),
      ['100000000003', '100000000004', '100000000006'],
      'Existing unhydrated Auth+Guest pins (even when neededForGuest=true) must skip UMP writes; brand-new & live-scraped pins stay'
    );
  });

  it('executes ON CONFLICT (pin_id) DO NOTHING with 0 pins_daily_metrics writes for insertMissingOnly: true, and DO UPDATE for hydrated pins', async () => {
    const stubSql = createMockSql(() => [{ pin_id: '200000000001', is_insert: true }]);
    const stubRes = await ingestPinsBatch(stubSql, [
      { pin_id: '200000000001', title: 'New Phase 1A Stub', image_signature: SIG_1 }
    ], { pillar: 'keyword', skipSerpUpsert: true, skipGuestPromotion: true, insertMissingOnly: true });

    assert.equal(stubRes.inserted, 1);
    assert.equal(stubRes.updated, 0);
    const stubUmpCall = stubSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    assert.ok(stubUmpCall);
    assert.match(stubUmpCall.sql, /ON CONFLICT \(pin_id\) DO NOTHING/i);
    assert.equal(/ON CONFLICT \(pin_id\) DO UPDATE/i.test(stubUmpCall.sql), false, 'insertMissingOnly must NEVER emit DO UPDATE');
    assert.equal(/pins_daily_metrics/i.test(stubUmpCall.sql), false, 'insertMissingOnly stubs must NOT touch pins_daily_metrics');

    // Full persistSerpTransaction with skipTopEnrich=true: existing pins skip UMP, brand-new stub uses DO NOTHING, hydrated pin uses DO UPDATE
    const mixSql = createTxTrackedMockSql((q) => (/FOR UPDATE SKIP LOCKED/i.test(q) ? [{ workspace_id: null, keyword_id: null, image_signature: null, has_work: false }] : []));
    await persistSerpTransaction(mixSql, {
      kid: 88,
      effectiveWorkspaceId: 2,
      keywordRow: { id: 88, keyword: 'rattan lamp', top_pin_id: null },
      authPassRan: true,
      guestPassRan: true,
      skipTopEnrich: true,
      immediateMap: new Map(),
      globalSavesMap: new Map([['300000000001', 900]]),
      masterCacheMap: new Map([
        ['300000000002', { is_hydrated: true }],
        ['300000000004', { is_hydrated: true }]
      ]),
      preparedPins: [
        { pin_id: '300000000001', rank_position: 1, title: 'Existing GlobalSaves', image_signature: SIG_1 },
        { pin_id: '300000000002', rank_position: 2, title: 'Existing MasterCache', image_signature: SIG_2 },
        { pin_id: '300000000003', rank_position: 3, title: 'Brand New Stub', image_signature: SIG_3 },
        { pin_id: '300000000004', rank_position: 4, title: 'Hydrated Live Pin', save_count: 700, was_live_scraped: true, is_hydrated: true, image_signature: SIG_4 }
      ],
      hubSerpPayload: [
        { pin_id: '300000000001', rank_position: 1 },
        { pin_id: '300000000002', rank_position: 2 },
        { pin_id: '300000000003', rank_position: 3 },
        { pin_id: '300000000004', rank_position: 4 }
      ],
      resolvedGuestPins: [
        { pin_id: '300000000002', guest_rank_position: 1, image_signature: SIG_2 }
      ],
      effectiveToken: LEASE_TOKEN,
      newbornCaptureEnabled: false
    });

    const umpCalls = mixSql.calls.filter((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    assert.equal(umpCalls.length, 2, 'Expected 1 DO NOTHING call for new stub + 1 DO UPDATE call for hydrated pin');
    const doNothingCall = umpCalls.find((c) => /ON CONFLICT \(pin_id\) DO NOTHING/i.test(c.sql));
    const doUpdateCall = umpCalls.find((c) => /ON CONFLICT \(pin_id\) DO UPDATE/i.test(c.sql));
    assert.ok(doNothingCall && doUpdateCall);
    assert.deepEqual(unwrapJsonParam(doNothingCall.values[0]).map((r) => r.pin_id), ['300000000003']);
    assert.deepEqual(unwrapJsonParam(doUpdateCall.values[0]).map((r) => r.pin_id), ['300000000004']);
  });
});

describe('W3.3 Two-Phase SERP Split, Single DEFERRED RTT & Post-Commit Promotion Isolation', () => {
  it('runs UMP pre-tx, executes SET CONSTRAINTS DEFERRED once in SERP tx, and runs promotion in a separate post-commit tx with full signature coverage', async () => {
    const db = createTxTrackedMockSql((q) => {
      if (/FOR UPDATE SKIP LOCKED/i.test(q)) {
        return [{ workspace_id: 2, keyword_id: 99, image_signature: SIG_1 }];
      }
      return [];
    });

    await persistSerpTransaction(db, {
      kid: 51, effectiveWorkspaceId: 2, keywordRow: { id: 51, keyword: 'linen bedding', top_pin_id: null },
      authPassRan: true, guestPassRan: true, skipTopEnrich: true,
      masterCacheMap: new Map([['400000000001', { is_hydrated: true }], ['400000000002', { is_hydrated: true }]]),
      preparedPins: [
        { pin_id: '400000000001', rank_position: 1, title: 'Existing Auth', image_signature: SIG_1 },
        { pin_id: '400000000003', rank_position: 2, title: 'New Auth', image_signature: SIG_3 }
      ],
      hubSerpPayload: [{ pin_id: '400000000001', rank_position: 1 }, { pin_id: '400000000003', rank_position: 2 }],
      guestIngestPins: [{ pin_id: '400000000002', guest_rank_position: 1, title: 'Existing Guest', image_signature: SIG_2 }],
      resolvedGuestPins: [
        { pin_id: '400000000002', guest_rank_position: 1, image_signature: SIG_2 },
        { pin_id: '400000000004', guest_rank_position: 2, image_signature: SIG_4 }
      ],
      effectiveToken: LEASE_TOKEN, newbornCaptureEnabled: false
    });

    // Expect 3 distinct committed transactions: Tx 1 = Pre-tx UMP DO NOTHING, Tx 2 = Per-keyword SERP tx, Tx 3 = Post-commit cross-keyword promotion
    assert.equal(db.txRuns.length, 3, `Expected 3 separate transactions (UMP pre-tx, SERP tx, Promo post-tx), got ${db.txRuns.length}`);
    assert.ok(db.txRuns.every((t) => t.committed), 'All 3 phase transactions must commit');

    const [umpTx, serpTx, promoTx] = db.txRuns;
    const umpTxCalls = db.calls.slice(umpTx.startIdx, umpTx.endIdx);
    const serpTxCalls = db.calls.slice(serpTx.startIdx, serpTx.endIdx);
    const promoTxCalls = db.calls.slice(promoTx.startIdx, promoTx.endIdx);

    // Phase 1 (Pre-tx UMP): only brand-new stub 400000000003 via DO NOTHING
    assert.equal(umpTxCalls.some((c) => /INSERT INTO universal_master_pins[\s\S]*ON CONFLICT \(pin_id\) DO NOTHING/i.test(c.sql)), true);
    assert.equal(umpTxCalls.some((c) => /keyword_serp_positions/i.test(c.sql)), false);

    // Phase 2 (SERP tx): 0 UMP inserts, EXACTLY ONE SET CONSTRAINTS DEFERRED, EXACTLY ONE tombstone displacement, 0 promotion queries!
    assert.equal(serpTxCalls.some((c) => /INSERT INTO universal_master_pins/i.test(c.sql)), false, 'UMP writes must NOT execute inside SERP tx');
    const deferredCount = serpTxCalls.filter((c) => /SET CONSTRAINTS uq_ksp_auth_rank/i.test(c.sql)).length;
    assert.equal(deferredCount, 1, `SET CONSTRAINTS DEFERRED must run EXACTLY ONCE inside SERP tx, saw ${deferredCount}`);
    const tombDisplaceCount = serpTxCalls.filter((c) => /UPDATE keyword_serp_positions ksp[\s\S]*FROM universal_master_pins ump_d/i.test(c.sql)).length;
    assert.equal(tombDisplaceCount, 1, `Tombstone displacement must run EXACTLY ONCE inside SERP tx, saw ${tombDisplaceCount}`);
    assert.equal(serpTxCalls.some((c) => /FOR UPDATE SKIP LOCKED|WITH locked_unresolved AS/i.test(c.sql)), false, 'Cross-keyword promotion must NEVER run inside keyword-locked SERP tx');
    assert.equal(serpTxCalls.some((c) => /UPDATE workspace_keywords SET/i.test(c.sql)), true);

    // Phase 3 (Post-commit Promo tx): receives ALL 4 numeric pins with signatures (even those skipped from UMP!)
    const lockCall = promoTxCalls.find((c) => /FOR UPDATE SKIP LOCKED/i.test(c.sql));
    assert.ok(lockCall, 'Post-commit promo tx must run FOR UPDATE SKIP LOCKED probe');
    assert.deepEqual(lockCall.values[0], [SIG_1, SIG_2, SIG_3, SIG_4], 'All 4 Auth+Guest signatures must reach post-commit promotion even when skipped from UMP');
    const fourTableCall = promoTxCalls.find((c) => /WITH locked_unresolved AS/i.test(c.sql));
    assert.ok(fourTableCall);
    assert.match(fourTableCall.sql, /ORDER BY ksp_occ\.workspace_id ASC, ksp_occ\.keyword_id ASC, ksp_occ\.pin_id ASC[\s\S]*FOR UPDATE OF ksp_occ\b/i);
    assert.match(fourTableCall.sql, /DELETE FROM keyword_serp_daily_history ksdh[\s\S]*ORDER BY h\.workspace_id ASC, h\.keyword_id ASC, h\.recorded_date ASC, h\.entity_key ASC[\s\S]*FOR UPDATE OF h SKIP LOCKED/i);
    assert.match(fourTableCall.sql, /ORDER BY h\.workspace_id ASC, h\.keyword_id ASC, h\.recorded_date ASC, h\.entity_key ASC[\s\S]*FOR UPDATE OF h SKIP LOCKED/i);
    assert.match(fourTableCall.sql, /ORDER BY p\.keyword_id ASC, p\.country ASC, p\.recorded_date ASC, p\.slot_rank ASC[\s\S]*FOR UPDATE OF p SKIP LOCKED/i);
    assert.match(fourTableCall.sql, /ORDER BY p\.workspace_id ASC, p\.keyword_id ASC, p\.ad_identity_key ASC[\s\S]*FOR UPDATE OF p SKIP LOCKED/i);
  });

  it('retries 40P01 deadlock inside SERP tx, tolerates non-fatal post-commit promo exhaustion, and always rethrows fatal PG SQLSTATE', async () => {
    let serpAttempts = 0;
    const deadlockSql = createTxTrackedMockSql((q) => {
      if (/UPDATE workspace_keywords SET/i.test(q)) {
        serpAttempts += 1;
        if (serpAttempts === 1) throw makePgErr('40P01', 'deadlock detected');
      }
      if (/FOR UPDATE SKIP LOCKED/i.test(q)) {
        throw makePgErr('55P03', 'lock_not_available in opportunistic post-commit promo');
      }
      return [];
    });
    const origWarn = console.warn;
    const warnings = [];
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
      await persistSerpTransaction(deadlockSql, {
        kid: 61, effectiveWorkspaceId: 2, keywordRow: { id: 61, keyword: 'oak bench', top_pin_id: null },
        authPassRan: true, guestPassRan: false, skipTopEnrich: true,
        masterCacheMap: new Map([['500000000001', { is_hydrated: true }]]),
        preparedPins: [{ pin_id: '500000000001', rank_position: 1, image_signature: SIG_1 }],
        hubSerpPayload: [{ pin_id: '500000000001', rank_position: 1 }],
        effectiveToken: LEASE_TOKEN, newbornCaptureEnabled: false
      });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(serpAttempts, 2, 'SERP tx must automatically retry 40P01 deadlock and succeed');
    assert.ok(warnings.some((w) => /SERP Promo.*lock_conflict/i.test(w)), 'Exhausted non-fatal post-commit promo lock error must log redacted warning without failing SERP commit');

    // Fatal 42703 in post-commit promo MUST rethrow!
    const fatalPromoSql = createTxTrackedMockSql((q) => {
      if (/FOR UPDATE SKIP LOCKED/i.test(q)) throw makePgErr('42703', 'column missing');
      return [];
    });
    await assert.rejects(
      () => persistSerpTransaction(fatalPromoSql, {
        kid: 62, effectiveWorkspaceId: 2, keywordRow: { id: 62, keyword: 'walnut table', top_pin_id: null },
        authPassRan: true, guestPassRan: false, skipTopEnrich: true,
        masterCacheMap: new Map([['500000000002', { is_hydrated: true }]]),
        preparedPins: [{ pin_id: '500000000002', rank_position: 1, image_signature: SIG_2 }],
        hubSerpPayload: [{ pin_id: '500000000002', rank_position: 1 }],
        effectiveToken: LEASE_TOKEN, newbornCaptureEnabled: false
      }),
      (err) => err?.code === '42703'
    );

    // Direct promoteUnresolvedGuestPinsBatch supports constraintsAlreadyDeferred option to skip duplicate SET CONSTRAINTS RTT
    const deferSql = createMockSql(() => [{ workspace_id: null, keyword_id: null, image_signature: null, has_work: false }]);
    await promoteUnresolvedGuestPinsBatch(deferSql, [{ pin_id: '500000000003', image_signature: SIG_3 }], { constraintsAlreadyDeferred: true });
    assert.equal(deferSql.calls.length, 1);
    assert.equal(/SET CONSTRAINTS/i.test(deferSql.calls[0].sql), false);
  });
});

describe('W3.4 Mode C Concurrency Cap (<= 2) & Campaign Related Pins 40P01 Retry', () => {
  it('caps Mode C runFolderPinPartitionMode Phase-1A SERP concurrency at <= 2', async () => {
    const seenBatchOpts = [];
    const folderSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 17, name: 'Autumn Decor', description: '', serp_crawl_enabled: true, velocity_tracking_enabled: false, workspace_id: 2 }];
      }
      return [];
    });

    const recordBatch = async (_sql, kids, opts) => {
      seenBatchOpts.push({ kids, concurrency: opts.concurrency });
      return { serpSuccessCount: kids.length, serpErrorCount: 0, allFailed: false };
    };
    const baseCfg = { fleetPhase: 'phase1a', workerIndex: 0, workerTotal: 16, folderIdInput: 17, workspaceIdInput: 2, enableSerpHarvest: true };
    await runFolderPinPartitionMode({ sql: folderSql, cfg: { ...baseCfg, serpKeywordIdsInput: [101, 102, 103, 104, 105, 106] }, runPhase1ASerpBatchFn: recordBatch });
    await runFolderPinPartitionMode({ sql: folderSql, cfg: { ...baseCfg, serpKeywordIdsInput: [201] }, runPhase1ASerpBatchFn: recordBatch });

    assert.equal(seenBatchOpts.length, 2);
    assert.equal(seenBatchOpts[0].concurrency, 2, 'Mode C Phase-1A must cap concurrency at 2 for >= 2 keywords');
    assert.equal(seenBatchOpts[1].concurrency, 1, 'Mode C Phase-1A must use concurrency 1 for 1 keyword');
  });

  it('retries 40P01 deadlock inside recordCampaignRelatedPins via runInRetryableTx', async () => {
    let attempts = 0;
    const relSql = createTxTrackedMockSql((q) => {
      if (/INSERT INTO campaign_tracked_pins/i.test(q)) {
        attempts += 1;
        if (attempts === 1) throw makePgErr('40P01', 'deadlock detected');
        return [{ pin_id: '700000000002' }];
      }
      return [];
    });
    const res = await recordCampaignRelatedPins(relSql, {
      folderId: 17, workspaceId: 2, seedPinId: '700000000001',
      candidates: [{
        candidate_pin_id: '700000000002', save_count: 500, repin_count: 40, is_hydrated: true, age_days: 5,
        title: 'Related Autumn Pin', domain: 'decor.example.com', destination_url: 'https://decor.example.com/pin',
        image_url: 'https://i.pinimg.com/originals/aa/bb/cc/aabbccdd001122334455667788990011.jpg'
      }],
      rules: { min_saves: 100, min_repins: 10, max_pin_age_days: 30 }
    });
    assert.equal(attempts, 2, 'recordCampaignRelatedPins must retry 40P01 via runInRetryableTx');
    assert.equal(res.tracked, 1);
  });

  it('P2-2/P2-3: uses SAVEPOINT for Step C on active tx and aborts retry sleep immediately on AbortSignal', async () => {
    const savepoints = [];
    const activeTx = createMockSql((q) => {
      if (/FOR UPDATE SKIP LOCKED/i.test(q)) throw makePgErr('55P03', 'lock timeout in savepoint');
      return [];
    });
    activeTx.begin = undefined;
    activeTx.savepoint = async (name, fn) => { savepoints.push(name); return fn(activeTx); };
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      await persistSerpTransaction(activeTx, {
        kid: 63, effectiveWorkspaceId: 2, keywordRow: { id: 63, keyword: 'maple stool', top_pin_id: null },
        authPassRan: true, guestPassRan: false, skipTopEnrich: true,
        masterCacheMap: new Map([['500000000009', { is_hydrated: true }]]),
        preparedPins: [{ pin_id: '500000000009', rank_position: 1, image_signature: SIG_1 }],
        hubSerpPayload: [{ pin_id: '500000000009', rank_position: 1 }],
        effectiveToken: LEASE_TOKEN, newbornCaptureEnabled: false
      });
    } finally {
      console.warn = origWarn;
    }
    assert.deepEqual(savepoints, ['serp_guest_promo']);

    const preAborted = new AbortController();
    preAborted.abort();
    let preCalls = 0;
    await assert.rejects(
      () => withDbRetry(async () => { preCalls += 1; throw makePgErr('55P03', 'lock'); }, { retryOnLockConflict: true, maxRetries: 4, baseDelayMs: 500, signal: preAborted.signal }),
      (err) => err?.code === '55P03'
    );
    assert.equal(preCalls, 1);

    const midAbort = new AbortController();
    let midCalls = 0;
    const t0 = Date.now();
    setTimeout(() => midAbort.abort(), 20);
    await assert.rejects(
      () => withDbRetry(async () => { midCalls += 1; throw makePgErr('40P01', 'deadlock'); }, { retryOnLockConflict: true, maxRetries: 4, baseDelayMs: 5000, maxDelayMs: 5000, signal: midAbort.signal }),
      (err) => err?.code === '40P01'
    );
    assert.equal(midCalls, 1);
    assert.ok(Date.now() - t0 < 1000);
  });
});
