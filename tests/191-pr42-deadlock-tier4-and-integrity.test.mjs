/**
 * tests/191-pr42-deadlock-tier4-and-integrity.test.mjs
 *
 * PR #42 Worker 1 Offline Behavioral Suite (`<= 490 NL`, `0 node:fs`, `0 public IPs`):
 *  1. Canonical `ksgu -> ksp -> ksdh -> kspp` (PK `ASC`) global lock hierarchy in
 *     `persistSerpTransaction` and `persistGuestSerpAndUnresolvedTx` (eliminates AB/BA `40P01`).
 *  2. `upsertSerpPositionsBatch` (`ksgu` before `ksp` + deterministic `ORDER BY ... FOR UPDATE`
 *     barriers) & PR #28/#41 `promoteUnresolvedGuestPinsBatch` 3-statement + `sig:%` lock contracts.
 *  3. Pure `resolveGuestPinsFourTier` & `resolveGuestCandidatesWithMultiSignal` (dead
 *     `persistTier4Unresolved` removed; 0 un-transactional Tier-4 DB writes).
 *  4. Idempotent live-safe drop of ONLY the 7 dead/obsolete `mod20` indexes in
 *     `runPostMigrationDataHygiene` (never touching preserved `idx_cbp_hashtext_mod20` / `idx_wctp_active_mod20`).
 *  5. Exact composite PK-join retention deletes (`keyword_serp_daily_history`, `trends_cache`,
 *     `pinterest_interest_taxonomy`) with zero `ctid` references.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { persistSerpTransaction } from '../src/modules/keywords/serp-crawler-post.mjs';
import { persistGuestSerpAndUnresolvedTx } from '../src/modules/keywords/serp-guest-store.mjs';
import { resolveGuestCandidatesWithMultiSignal } from '../src/modules/keywords/serp-guest-resolver.mjs';
import { resolveGuestPinsFourTier } from '../src/modules/pins/guest-pin-resolver.mjs';
import { upsertSerpPositionsBatch, promoteUnresolvedGuestPinsBatch } from '../src/modules/pins/batch-writer-joins.mjs';
import { runPostMigrationDataHygiene } from '../scripts/lib/migrate-data-hygiene.mjs';
import {
  deleteKeywordSerpDailyHistoryBatch,
  deleteDisplacedSerpPositionsBatch
} from '../src/modules/system/retention-pruner-queries.mjs';
import {
  deleteExpiredTrendsCacheBatch,
  deleteExpiredUnmappedTaxonomyBatch,
  deleteDisplacedGuestUnresolvedBatch,
  deleteInactivePromotedPinsBatch
} from '../src/modules/system/retention-pruner-class-a-queries.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const LEASE_TOKEN = '00000000-0000-4000-8000-000000000421';
const SIG_1 = '1111aaaa2222bbbb3333cccc4444dddd';
const SIG_2 = '2222bbbb3333cccc4444dddd5555eeee';
const SIG_3 = '3333cccc4444dddd5555eeee6666ffff';

function createTxTrackedSql(handler = () => []) {
  const txRuns = [];
  const base = createMockSql(handler);
  const origBegin = base.begin.bind(base);
  base.begin = async (...args) => {
    const rec = { startIdx: base.calls.length, endIdx: base.calls.length, committed: false };
    txRuns.push(rec);
    try {
      const out = await origBegin(...args);
      rec.committed = true;
      rec.endIdx = base.calls.length;
      return out;
    } catch (err) {
      rec.endIdx = base.calls.length;
      throw err;
    }
  };
  base.noRetry = base;
  base.txRuns = txRuns;
  return base;
}

describe('191.1 Global Lock Hierarchy (ksgu -> ksp -> ksdh -> kspp, PK ASC) in SERP Persistence', () => {
  it('pre-locks ksgu in image_signature ASC FOR UPDATE before any ksp write and orders ksgu -> ksp -> ksdh -> kspp across WS1 & WSN', async () => {
    for (const wid of [1, 7]) {
      const sql = createTxTrackedSql((q) => (
        /FOR UPDATE SKIP LOCKED/i.test(q) ? [{ workspace_id: null, keyword_id: null, image_signature: null, has_work: false }] : []
      ));

      await persistSerpTransaction(sql, {
        kid: 42,
        effectiveWorkspaceId: wid,
        keywordRow: { id: 42, keyword: 'ceramic lamp', top_pin_id: null },
        authPassRan: true,
        guestPassRan: true,
        capturePromotedAds: true,
        skipTopEnrich: true,
        masterCacheMap: new Map([
          ['900000000001', { is_hydrated: true }],
          ['900000000002', { is_hydrated: true }]
        ]),
        preparedPins: [{ pin_id: '900000000001', rank_position: 1, image_signature: SIG_1 }],
        hubSerpPayload: [{ pin_id: '900000000001', rank_position: 1, crawled_at: '2026-12-23T00:00:00.000Z' }],
        resolvedGuestPins: [{ pin_id: '900000000002', guest_rank_position: 1, image_signature: SIG_2 }],
        unresolvedGuestPins: [{ image_signature: SIG_3, guest_rank_position: 2, title: 'Guest Lamp' }],
        authPromoted: [{ pin_id: '900000000001', slot: 1, advertiser_name: 'Lamp Co' }],
        effectiveToken: LEASE_TOKEN,
        newbornCaptureEnabled: false
      });

      // Tx 0 = SERP tx (no UMP pre-tx since both pins cached); Tx 1 = post-commit promotion
      assert.equal(sql.txRuns.length, 2, `WS${wid}: expected SERP tx + decoupled promo tx`);
      const serpCalls = sql.calls.slice(sql.txRuns[0].startIdx, sql.txRuns[0].endIdx);

      const deferIdx = serpCalls.findIndex((c) => /SET CONSTRAINTS uq_ksp_auth_rank/i.test(c.sql));
      const ksguLockIdxs = serpCalls
        .map((c, i) => ({ c, i }))
        .filter(({ c }) => /SELECT image_signature FROM keyword_serp_guest_unresolved/i.test(c.sql));
      assert.equal(ksguLockIdxs.length, 1, `WS${wid}: ksgu pre-lock must run exactly once inside SERP tx (ksguAlreadyLocked forwarded to guest store)`);
      const ksguLockIdx = ksguLockIdxs[0].i;
      const ksguLockCall = ksguLockIdxs[0].c;
      assert.match(ksguLockCall.sql, /WHERE workspace_id = \$1 AND keyword_id = \$2\s+ORDER BY image_signature ASC FOR UPDATE/i);
      assert.deepEqual(ksguLockCall.values, [wid, 42]);
      assert.equal(/SKIP LOCKED/i.test(ksguLockCall.sql), false, 'SERP pre-lock must use blocking FOR UPDATE so concurrent promo SKIP LOCKED skips cleanly');

      const authKspInsIdx = serpCalls.findIndex((c) => /INSERT INTO keyword_serp_positions[\s\S]*best_auth_rank/i.test(c.sql));
      const authKspEvictIdx = serpCalls.findIndex((c) => /UPDATE keyword_serp_positions SET[\s\S]*rank_position = NULL/i.test(c.sql));
      const guestKsguInsIdx = serpCalls.findIndex((c) => /INSERT INTO keyword_serp_guest_unresolved/i.test(c.sql));
      const guestKsguEvictIdx = serpCalls.findIndex((c) => /UPDATE keyword_serp_guest_unresolved SET/i.test(c.sql));
      const guestKspInsIdx = serpCalls.findIndex((c) => /INSERT INTO keyword_serp_positions[\s\S]*best_guest_rank/i.test(c.sql));
      const guestKspEvictIdx = serpCalls.findIndex((c) => /UPDATE keyword_serp_positions SET[\s\S]*guest_rank_position = NULL/i.test(c.sql));
      const tombKspIdx = serpCalls.findIndex((c) => /UPDATE keyword_serp_positions ksp[\s\S]*universal_master_pins ump_d/i.test(c.sql));
      const ksdhIdx = serpCalls.findIndex((c) => /INSERT INTO keyword_serp_daily_history/i.test(c.sql));
      const ksppIdx = serpCalls.findIndex((c) => /INSERT INTO keyword_serp_promoted_pins/i.test(c.sql));

      assert.ok(deferIdx >= 0 && ksguLockIdx > deferIdx, 'SET CONSTRAINTS DEFERRED must precede ksgu pre-lock');
      assert.ok(authKspInsIdx > ksguLockIdx && authKspEvictIdx > authKspInsIdx, 'ksgu pre-lock must precede Auth ksp writes');
      assert.ok(guestKsguInsIdx > authKspEvictIdx && guestKsguEvictIdx > guestKsguInsIdx, 'Guest ksgu upsert & eviction must run before Guest ksp writes');
      assert.ok(guestKspInsIdx > guestKsguEvictIdx && guestKspEvictIdx > guestKspInsIdx, 'Guest ksp writes must follow Guest ksgu writes');
      assert.ok(tombKspIdx > guestKspEvictIdx && ksdhIdx > tombKspIdx && ksppIdx > ksdhIdx, 'Must strictly preserve ksp -> ksdh -> kspp ordering');

      // Every eviction / tombstone UPDATE locks rows in deterministic PK ASC order via FOR UPDATE
      assert.match(serpCalls[authKspEvictIdx].sql, /ORDER BY ksp_ev\.workspace_id ASC, ksp_ev\.keyword_id ASC, ksp_ev\.pin_id ASC\s+FOR UPDATE OF ksp_ev/i);
      assert.match(serpCalls[guestKsguEvictIdx].sql, /ORDER BY workspace_id ASC, keyword_id ASC, image_signature ASC\s+FOR UPDATE/i);
      assert.match(serpCalls[guestKspEvictIdx].sql, /ORDER BY ksp_ev\.workspace_id ASC, ksp_ev\.keyword_id ASC, ksp_ev\.pin_id ASC\s+FOR UPDATE OF ksp_ev/i);
      assert.match(serpCalls[tombKspIdx].sql, /ORDER BY ksp_t\.workspace_id ASC, ksp_t\.keyword_id ASC, ksp_t\.pin_id ASC\s+FOR UPDATE OF ksp_t/i);
    }
  });

  it('pre-locks ksgu on Auth-only commits, skips pre-lock on incomplete crawls, and enforces ksgu-before-ksp in direct persistGuestSerpAndUnresolvedTx', async () => {
    // 1. Auth-only commit still pre-locks ksgu before Auth ksp writes
    const authOnlySql = createMockSql(() => []);
    await persistSerpTransaction(authOnlySql, {
      kid: 55,
      effectiveWorkspaceId: 3,
      keywordRow: { id: 55, keyword: 'oak table', top_pin_id: null },
      authPassRan: true,
      guestPassRan: false,
      skipTopEnrich: true,
      masterCacheMap: new Map([['910000000001', { is_hydrated: true }]]),
      preparedPins: [{ pin_id: '910000000001', rank_position: 1, image_signature: SIG_1 }],
      hubSerpPayload: [{ pin_id: '910000000001', rank_position: 1 }],
      effectiveToken: LEASE_TOKEN,
      newbornCaptureEnabled: false
    });
    const lockIdx = authOnlySql.calls.findIndex((c) => /SELECT image_signature FROM keyword_serp_guest_unresolved[\s\S]*FOR UPDATE/i.test(c.sql));
    const kspIdx = authOnlySql.calls.findIndex((c) => /INSERT INTO keyword_serp_positions/i.test(c.sql));
    assert.ok(lockIdx >= 0 && kspIdx > lockIdx, 'Auth-only commit must pre-lock ksgu before ksp');

    // 2. Incomplete Auth + Guest commit emits zero ksgu pre-lock queries
    const incSql = createMockSql(() => []);
    await persistSerpTransaction(incSql, {
      kid: 56,
      effectiveWorkspaceId: 3,
      keywordRow: { id: 56, keyword: 'incomplete kw', top_pin_id: null },
      authPassRan: true,
      guestPassRan: true,
      isSuspectedIncompleteCrawl: true,
      guestIncomplete: true,
      effectiveToken: LEASE_TOKEN,
      newbornCaptureEnabled: false
    });
    assert.equal(incSql.calls.some((c) => /SELECT image_signature FROM keyword_serp_guest_unresolved/i.test(c.sql)), false);

    // 3. Standalone persistGuestSerpAndUnresolvedTx locks & writes ksgu strictly before ksp
    const directSql = createMockSql(() => []);
    await persistGuestSerpAndUnresolvedTx(directSql, {
      workspaceId: 4,
      keywordId: 88,
      resolvedGuestPins: [{ pin_id: '920000000001', guest_rank_position: 1 }],
      unresolvedGuestPins: [{ image_signature: SIG_2, guest_rank_position: 2 }]
    });
    const preIdx = directSql.calls.findIndex((c) => /SELECT image_signature FROM keyword_serp_guest_unresolved[\s\S]*ORDER BY image_signature ASC FOR UPDATE/i.test(c.sql));
    const uInsIdx = directSql.calls.findIndex((c) => /INSERT INTO keyword_serp_guest_unresolved/i.test(c.sql));
    const uEvictIdx = directSql.calls.findIndex((c) => /UPDATE keyword_serp_guest_unresolved SET/i.test(c.sql));
    const pInsIdx = directSql.calls.findIndex((c) => /INSERT INTO keyword_serp_positions/i.test(c.sql));
    const pEvictIdx = directSql.calls.findIndex((c) => /UPDATE keyword_serp_positions SET/i.test(c.sql));
    const pTombIdx = directSql.calls.findIndex((c) => /UPDATE keyword_serp_positions ksp/i.test(c.sql));
    assert.ok(preIdx >= 0 && uInsIdx > preIdx && uEvictIdx > uInsIdx && pInsIdx > uEvictIdx && pEvictIdx > pInsIdx && pTombIdx > pEvictIdx);
    assert.match(directSql.calls[pTombIdx].sql, /ORDER BY ksp_t\.workspace_id ASC, ksp_t\.keyword_id ASC, ksp_t\.pin_id ASC\s+FOR UPDATE OF ksp_t/i);
  });
});

describe('191.2 upsertSerpPositionsBatch Lock Order & Promotion Contracts', () => {
  it('enforces ksgu-before-ksp ordering with deterministic PK ASC FOR UPDATE & executor barriers in upsertSerpPositionsBatch', async () => {
    const sql = createMockSql(() => []);
    await upsertSerpPositionsBatch(sql, [
      { workspace_id: 2, keyword_id: 15, pin_id: '930000000001', rank_position: 1, guest_rank_position: 3 },
      { workspace_id: 2, keyword_id: 15, pin_id: '930000000002', rank_position: 2, guest_rank_position: 4 }
    ]);

    assert.equal(sql.calls.length, 2, 'upsertSerpPositionsBatch must stay strictly 2 statements (DEFERRED + single CTE)');
    assert.match(sql.calls[0].sql, /SET CONSTRAINTS uq_ksp_auth_rank, uq_ksp_guest_rank, uq_ksgu_guest_rank DEFERRED/i);

    const q = sql.calls[1].sql;
    const ksguPos = q.indexOf('displaced_ksgu_occupants AS');
    const kspPos = q.indexOf('displaced_ksp_occupants AS');
    const insertPos = q.indexOf('INSERT INTO keyword_serp_positions');
    assert.ok(ksguPos > 0 && kspPos > ksguPos && insertPos > kspPos, 'CTE order must be displaced_ksgu_occupants -> displaced_ksp_occupants -> INSERT');

    assert.match(q, /displaced_ksgu_occupants AS[\s\S]*ORDER BY ksgu_occ\.workspace_id ASC, ksgu_occ\.keyword_id ASC, ksgu_occ\.image_signature ASC\s+FOR UPDATE OF ksgu_occ[\s\S]*RETURNING 1/i);
    assert.match(q, /displaced_ksp_occupants AS[\s\S]*WHERE \(SELECT COUNT\(\*\) FROM displaced_ksgu_occupants\) >= 0[\s\S]*ORDER BY ksp_occ\.workspace_id ASC, ksp_occ\.keyword_id ASC, ksp_occ\.pin_id ASC\s+FOR UPDATE OF ksp_occ[\s\S]*RETURNING 1/i);
    assert.match(q, /FROM prepared p\s+WHERE \(SELECT COUNT\(\*\) FROM displaced_ksp_occupants\) >= 0/i);
  });

  it('preserves PR #28/#41 promoteUnresolvedGuestPinsBatch 3-statement lock, FOR UPDATE SKIP LOCKED & all 3 sig:% partial-index unlocks', async () => {
    const sql = createMockSql((q) => (
      /FOR UPDATE SKIP LOCKED/i.test(q) ? [{ workspace_id: 2, keyword_id: 15, image_signature: SIG_1 }] : [{ workspace_id: 2, keyword_id: 15, image_signature: SIG_1 }]
    ));
    const promoted = await promoteUnresolvedGuestPinsBatch(sql, [{ pin_id: '930000000010', image_signature: SIG_1 }]);
    assert.equal(promoted.length, 1);
    assert.equal(sql.calls.length, 3, 'Must preserve exact 3-statement lock');
    assert.match(sql.calls[1].sql, /ORDER BY workspace_id ASC, keyword_id ASC, image_signature ASC\s+FOR UPDATE SKIP LOCKED/i);
    assert.match(sql.calls[1].sql, /h\.entity_key LIKE 'sig:%' AND h\.entity_key = ANY/i, 'Probe must keep idx_ksdh_sig_entity_key partial-index unlock');
    const sigLikeMatches = sql.calls[2].sql.match(/h\.entity_key LIKE 'sig:%'/gi) || [];
    assert.equal(sigLikeMatches.length, 2, '4-table promotion CTE must keep both sig:% partial-index unlocks');
    assert.match(sql.calls[2].sql, /displaced_slot_occupants AS[\s\S]*ORDER BY ksp_occ\.workspace_id ASC, ksp_occ\.keyword_id ASC, ksp_occ\.pin_id ASC\s+FOR UPDATE OF ksp_occ/i);
  });
});

describe('191.3 Pure Guest Pin Resolver (Dead persistTier4Unresolved Removed)', () => {
  it('executes zero Tier-4 DB writes in resolveGuestPinsFourTier & resolveGuestCandidatesWithMultiSignal even with sql & legacy persistTier4: true', async () => {
    const sql = createMockSql(() => []);
    const res = await resolveGuestPinsFourTier([
      { rawPin: { id: 'e1_unres_1', image_signature: SIG_1 }, guest_rank_position: 3 },
      { rawPin: { id: 'e1_unres_2', image_signature: SIG_2 }, guest_rank_position: 5 }
    ], { sql, workspaceId: 2, keywordId: 33, persistTier4: true });

    assert.equal(res.resolvedPins.length, 0);
    assert.equal(res.unresolvedPins.length, 2);
    assert.equal('tier4_unresolved_persisted' in res.stats, false, 'Dead tier4_unresolved_persisted counter must be removed');
    assert.equal(sql.calls.some((c) => /\b(INSERT|UPDATE|DELETE)\b/i.test(c.sql)), false, 'resolveGuestPinsFourTier must execute 0 write queries');

    const multiSql = createMockSql(() => []);
    const multiRes = await resolveGuestCandidatesWithMultiSignal(multiSql, {
      workspaceId: 2,
      keywordId: 33,
      guestCandidates: [{ numeric_pin_id: null, image_signature: SIG_3, guest_rank_position: 4, raw_item: { id: 'e1_unres_3', image_signature: SIG_3 } }]
    });
    assert.equal(multiRes.resolvedGuestPins.length, 0);
    assert.equal(multiRes.unresolvedGuestPins.length, 1);
    assert.equal(multiSql.calls.some((c) => /\b(INSERT|UPDATE|DELETE)\b/i.test(c.sql)), false);
  });
});

describe('191.4 Idempotent Dead mod20 Index Hygiene (Non-Blocking CONCURRENTLY + Active-Tx Fallback)', () => {
  it('drops ONLY present dead/obsolete mod20 indexes (7 total) via CONCURRENTLY outside transactions, falls back inside active tx, preserves live cbp/wctp mod20 & no-ops on repeat', async () => {
    assert.deepEqual(await runPostMigrationDataHygiene(null), { strippedWnpRows: 0, dirtiedFolders: 0, droppedDeadIndexes: [], createdIndexes: [] });

    const allSevenCols = [
      'has_idx_cgn_seed_mod20', 'has_idx_cgn_candidate_mod20', 'has_idx_cpgs_queued_mod20',
      'has_idx_ksp_hashtext_mod20', 'has_idx_ctp_active_mod20', 'has_idx_wnp_active_mod20', 'has_idx_ww_pin_active_mod20'
    ];
    const allSevenNames = [
      'public.idx_cgn_seed_mod20', 'public.idx_cgn_candidate_mod20', 'public.idx_cpgs_queued_mod20',
      'public.idx_ksp_hashtext_mod20', 'public.idx_ctp_active_mod20', 'public.idx_wnp_active_mod20', 'public.idx_ww_pin_active_mod20'
    ];
    const makeProbeRow = (presentCols = []) => {
      const set = new Set(presentCols);
      const row = { has_wnp: false, has_fss: false };
      for (const col of allSevenCols) row[col] = set.has(col);
      return [row];
    };

    // 1. Partial presence on top-level pool -> non-blocking DROP INDEX CONCURRENTLY IF EXISTS (outside tx!)
    const partialSql = createMockSql((q) => (/to_regclass/i.test(q)
      ? makeProbeRow(['has_idx_cpgs_queued_mod20', 'has_idx_ksp_hashtext_mod20'])
      : []));
    const partialOut = await runPostMigrationDataHygiene(partialSql);
    assert.deepEqual(partialOut, { strippedWnpRows: 0, dirtiedFolders: 0, droppedDeadIndexes: ['public.idx_cpgs_queued_mod20', 'public.idx_ksp_hashtext_mod20'], createdIndexes: [] });
    const partialDrops = partialSql.calls.filter((c) => /DROP INDEX CONCURRENTLY IF EXISTS/i.test(c.sql));
    assert.equal(partialDrops.length, 2);
    assert.match(partialDrops[0].sql, /DROP INDEX CONCURRENTLY IF EXISTS public\.idx_cpgs_queued_mod20;/i);
    assert.match(partialDrops[1].sql, /DROP INDEX CONCURRENTLY IF EXISTS public\.idx_ksp_hashtext_mod20;/i);
    assert.ok(partialDrops.every((c) => c.inTx === false), 'Top-level drops must NOT wrap CONCURRENTLY in BEGIN/COMMIT');
    assert.equal(partialSql.calls.some((c) => /idx_cbp_hashtext_mod20|idx_wctp_active_mod20/i.test(c.sql)), false);

    // 2. Reserved connection path (as in scripts/migrate.mjs: has .release & .begin, no .savepoint) executes 7 independent CONCURRENTLY drops (0 BEGIN/COMMIT!)
    const reservedLog = [];
    const reservedConn = async (strings) => {
      const text = Array.isArray(strings) ? strings.join('') : String(strings);
      reservedLog.push(text.trim());
      return /to_regclass/i.test(text) ? makeProbeRow(allSevenCols) : [];
    };
    reservedConn.release = () => {};
    reservedConn.begin = async () => { throw new Error('Must NOT open transaction for CONCURRENTLY'); };
    reservedConn.unsafe = async (stmt) => { reservedLog.push(String(stmt).trim()); return []; };

    const resOk = await runPostMigrationDataHygiene(reservedConn);
    assert.deepEqual(resOk.droppedDeadIndexes, allSevenNames);
    assert.equal(reservedLog.filter((s) => /DROP INDEX CONCURRENTLY IF EXISTS/i.test(s)).length, 7);
    assert.equal(reservedLog.some((s) => /\b(BEGIN|COMMIT|ROLLBACK)\b/i.test(s)), false);
    assert.equal(reservedLog.some((s) => /idx_cbp_hashtext_mod20|idx_wctp_active_mod20/i.test(s)), false);

    // 3. Active transaction handle (has .savepoint, no .begin) falls back to non-concurrent DROP INDEX IF EXISTS
    const txLog = [];
    const activeTx = async (strings) => {
      const text = Array.isArray(strings) ? strings.join('') : String(strings);
      txLog.push(text.trim());
      return /to_regclass/i.test(text) ? makeProbeRow(['has_idx_cgn_seed_mod20', 'has_idx_ctp_active_mod20']) : [];
    };
    activeTx.savepoint = async () => {};
    const txOut = await runPostMigrationDataHygiene(activeTx);
    assert.deepEqual(txOut.droppedDeadIndexes, ['public.idx_cgn_seed_mod20', 'public.idx_ctp_active_mod20']);
    assert.ok(txLog.some((s) => /^DROP INDEX IF EXISTS public\.idx_cgn_seed_mod20;$/i.test(s)));
    assert.ok(txLog.some((s) => /^DROP INDEX IF EXISTS public\.idx_ctp_active_mod20;$/i.test(s)));
    assert.equal(txLog.some((s) => /CONCURRENTLY/i.test(s)), false);

    // 4. Repeat run with all 7 dropped -> 0 DDL statements
    const cleanSql = createMockSql((q) => (/to_regclass/i.test(q) ? makeProbeRow([]) : []));
    const cleanOut = await runPostMigrationDataHygiene(cleanSql);
    assert.deepEqual(cleanOut, { strippedWnpRows: 0, dirtiedFolders: 0, droppedDeadIndexes: [], createdIndexes: [] });
    assert.equal(cleanSql.calls.length, 1);
  });
});

describe('191.5 Exact PK-Join Retention Deletes & EPQ Guards (Zero ctid References)', () => {
  it('uses exact composite PK joins with zero ctid & re-checks mutable state predicates against READ COMMITTED EPQ resurgence', async () => {
    // 1. keyword_serp_daily_history: PK (workspace_id, keyword_id, recorded_date, entity_key)
    for (const workspaceId of [null, 4]) {
      const ksdhSql = createMockSql(() => []);
      await deleteKeywordSerpDailyHistoryBatch(ksdhSql, { workspaceId, retentionDays: 95, lim: 500, dryRun: false });
      const q = ksdhSql.calls[0]?.sql || '';
      assert.equal(/\bctid\b/i.test(q), false, 'deleteKeywordSerpDailyHistoryBatch must contain zero ctid references');
      assert.match(q, /SELECT ksdh\.workspace_id,\s*ksdh\.keyword_id,\s*ksdh\.recorded_date,\s*ksdh\.entity_key/i);
      assert.match(q, /target\.workspace_id = d\.workspace_id[\s\S]*target\.keyword_id = d\.keyword_id[\s\S]*target\.recorded_date = d\.recorded_date[\s\S]*target\.entity_key = d\.entity_key/i);
      assert.match(q, /RETURNING target\.keyword_id/i);
    }

    // 2. EPQ guards on displaced ksp, displaced ksgu & inactive kspp retention deletes
    const kspDelSql = createMockSql(() => []);
    await deleteDisplacedSerpPositionsBatch(kspDelSql, { workspaceId: 2, retentionDays: 95, lim: 100 });
    assert.match(kspDelSql.calls[0].sql, /AND target\.is_displaced = TRUE/i);
    const ksguDelSql = createMockSql(() => []);
    await deleteDisplacedGuestUnresolvedBatch(ksguDelSql, { ttlDays: 30, lim: 100 });
    assert.match(ksguDelSql.calls[0].sql, /AND target\.is_displaced = TRUE/i);
    const ksppDelSql = createMockSql(() => []);
    await deleteInactivePromotedPinsBatch(ksppDelSql, { ttlDays: 30, lim: 100 });
    assert.match(ksppDelSql.calls[0].sql, /capture_off[\s\S]*AND \(target\.is_active_latest = FALSE OR d\.capture_off\)/i);

    // 3. trends_cache: PK (cache_kind, country, filter_key)
    const tcSql = createMockSql(() => []);
    await deleteExpiredTrendsCacheBatch(tcSql, { lim: 500 });
    const tcQ = tcSql.calls[0]?.sql || '';
    assert.equal(/\bctid\b/i.test(tcQ), false, 'deleteExpiredTrendsCacheBatch must contain zero ctid references');
    assert.match(tcQ, /SELECT tc\.cache_kind,\s*tc\.country,\s*tc\.filter_key/i);
    assert.match(tcQ, /target\.cache_kind = d\.cache_kind[\s\S]*target\.country = d\.country[\s\S]*target\.filter_key = d\.filter_key[\s\S]*target\.expires_at <= NOW\(\)/i);
    assert.match(tcQ, /RETURNING target\.cache_kind/i);

    // 4. pinterest_interest_taxonomy: PK (country, slug)
    const pitSql = createMockSql(() => []);
    await deleteExpiredUnmappedTaxonomyBatch(pitSql, { lim: 500 });
    const pitQ = pitSql.calls[0]?.sql || '';
    assert.equal(/\bctid\b/i.test(pitQ), false, 'deleteExpiredUnmappedTaxonomyBatch must contain zero ctid references');
    assert.match(pitQ, /SELECT pit\.country,\s*pit\.slug/i);
    assert.match(pitQ, /target\.country = d\.country[\s\S]*target\.slug = d\.slug[\s\S]*target\.mapped = FALSE[\s\S]*target\.expires_at <= NOW\(\)/i);
    assert.match(pitQ, /RETURNING target\.slug/i);
  });
});
