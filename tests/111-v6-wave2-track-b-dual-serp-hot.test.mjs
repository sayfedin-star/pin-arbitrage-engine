/**
 * tests/111-v6-wave2-track-b-dual-serp-hot.test.mjs
 *
 * Wave 2 Track B Offline Behavioral Suite (`<= 490 NL`, 0 node:fs, 0 public IPs):
 *  1. R2X-P1-GUEST-COLLISION: cold-start vs warm Dual-SERP thresholds, `canCommitAuthSerp` /
 *     `canCommitGuestSerp` atomic coupling, UMP ingest independence, ignored-pin rank vacation,
 *     and shared resolved-beats-unresolved Guest deduplication (`ksp`, `ksgu`, `daily_history`).
 *  2. Atomic Slot-R displacement in `promoteUnresolvedGuestPinsBatch` (3-statement lock) &
 *     `upsertSerpPositionsBatch` + HOT `IS DISTINCT FROM` guards on promotion & daily history.
 *  3. R2-S2-P0-1: `buildUnifiedSyncList` cross-keyword Auth/Guest rank isolation, Pidgets
 *     `saves` alias & `< 0.8` repin guard, `flushToUnifiedPostgres` pre-chunk deduplication,
 *     `skipSerpUpsert: true`, exact `(pin_id, keyword_id)` updates & SQLSTATE preservation.
 *  4. F-12: `persistSerpPromotedPinsTx` monotonic boolean `OR` (`slot === null` safe) +
 *     `IS DISTINCT FROM` / UTC rollover / `1h` HOT throttle.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import { computeDualSerpEvictionThresholds } from '../src/modules/keywords/serp-crawler-dual.mjs';
import { persistSerpTransaction } from '../src/modules/keywords/serp-crawler-post.mjs';
import {
  deduplicateAuthSerpPayload,
  deduplicateGuestSerpPins,
  buildDailyHistoryRows
} from '../src/modules/keywords/serp-crawler-post-helpers.mjs';
import { persistGuestSerpAndUnresolvedTx } from '../src/modules/keywords/serp-guest-store.mjs';
import { persistSerpPromotedPinsTx } from '../src/modules/keywords/serp-promoted-store.mjs';
import { ingestPinsBatch } from '../src/modules/pins/repository.mjs';
import {
  upsertSerpPositionsBatch,
  promoteUnresolvedGuestPinsBatch,
  upsertSerpDailyHistoryBatch
} from '../src/modules/pins/batch-writer-joins.mjs';
import {
  canSatisfyPinFromPidgets,
  buildPidgetsEnrichedPin,
  buildUnifiedSyncList,
  isPinConfirmedDeleted,
  resolvePinKeywordId,
  buildCachedCarryoverRecord,
  evaluateHydrationGuard,
  hasCompleteStructuralDna,
  classifyInspectPinOutcome,
  parseIntEnv
} from '../scripts/lib/keyword-velocity-guard.mjs';
import { flushToUnifiedPostgres } from '../scripts/lib/keyword-velocity-flush.mjs';
import { createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

function unwrapJsonParam(val) {
  const raw = (val && typeof val === 'object' && 'value' in val) ? val.value : val;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

const SIG_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SIG_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SIG_C = 'cccccccccccccccccccccccccccccccc';
const TOKEN = '00000000-0000-4000-8000-000000000111';

describe('111.1 R2X-P1-GUEST-COLLISION: Thresholds, Atomic Lane Booleans & Shared Guest Dedup', () => {
  it('computes cold-start (>= 5, so WS4 6-pin Guest commits) vs warm 70% thresholds and folds priorActiveKsguCount', async () => {
    assert.deepEqual(
      computeDualSerpEvictionThresholds({ effectiveTarget: 25, priorActiveCount: 0, priorGuestCount: 0 }),
      { expectedCount: 25, minRequiredForEviction: 5, expectedGuestCount: 25, guestMinRequiredForEviction: 5 }
    );
    assert.deepEqual(
      computeDualSerpEvictionThresholds({ effectiveTarget: 3, priorActiveCount: 0, priorGuestCount: 0 }),
      { expectedCount: 3, minRequiredForEviction: 3, expectedGuestCount: 3, guestMinRequiredForEviction: 3 }
    );
    assert.deepEqual(
      computeDualSerpEvictionThresholds({ effectiveTarget: 25, priorActiveCount: 25, priorGuestCount: 20 }),
      { expectedCount: 25, minRequiredForEviction: 17, expectedGuestCount: 20, guestMinRequiredForEviction: 14 }
    );
    assert.deepEqual(
      computeDualSerpEvictionThresholds({ effectiveTarget: 25, priorActiveCount: 4, priorGuestCount: 3 }),
      { expectedCount: 4, minRequiredForEviction: 5, expectedGuestCount: 3, guestMinRequiredForEviction: 5 }
    );

    // crawlKeywordSERP queries priorActiveKsguCount from keyword_serp_guest_unresolved:
    // 25 active ksgu rows + 6 new guest pins => warm threshold 17 => guestIncomplete=true => UMP still ingests, SERP/ksgu skipped
    const warmKsguSql = createMockSql((q) => {
      if (/FROM tracked_keywords tk/i.test(q)) {
        return [{ id: 55, keyword: 'ceramic vase', target_pin_count: 25, has_any_campaign_folder: false, metadata: {} }];
      }
      if (/INSERT INTO workspace_keywords/i.test(q)) return [{ id: 55 }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 4, default_serp_top_n: 25 }];
      if (/COUNT\(\*\)::int AS cnt[\s\S]*FROM keyword_serp_guest_unresolved/i.test(q)) return [{ cnt: 25 }];
      return [];
    });
    const sixPins = Array.from({ length: 6 }, (_, i) => ({
      type: 'pin',
      id: String(911100000000001 + i),
      title: `Vase ${i + 1}`,
      domain: 'vase.example.com',
      link: `https://vase.example.com/${i + 1}`,
      aggregated_pin_data: { aggregated_stats: { saves: 200 + i } },
      images: { orig: { url: `https://i.pinimg.com/originals/11/22/33/${String(i + 1).padStart(32, 'a')}.jpg` } },
      pinner: { username: `maker_${i + 1}` }
    }));
    await withMockedGlobalFetch(
      async (url) => {
        if (String(url).includes('BaseSearchResource')) {
          return new Response(JSON.stringify({ resource_response: { bookmark: '-end-', data: { results: sixPins, guides: [] } } }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: { pins: [] } }), { status: 200 });
      },
      async () => {
        const res = await crawlKeywordSERP(warmKsguSql, 55, {
          workspaceId: 4, force: true, cookie: '', skip_top_enrich: true, enable_newborn_capture: false
        });
        assert.equal(res.success, true);
        assert.equal(res.incomplete, true, '6 guest pins against 25 prior active ksgu rows must mark incomplete (warm threshold 17)');
      }
    );
    assert.ok(warmKsguSql.calls.some((c) => /FROM keyword_serp_guest_unresolved[\s\S]*is_displaced = FALSE[\s\S]*guest_rank_position IS NOT NULL/i.test(c.sql)));
    assert.ok(warmKsguSql.calls.some((c) => /INSERT INTO universal_master_pins/i.test(c.sql)), 'Discovered pins must still ingest into UMP when guestIncomplete');
    assert.equal(warmKsguSql.calls.some((c) => /INSERT INTO keyword_serp_positions/i.test(c.sql) && !/WITH locked_unresolved AS/i.test(c.sql)), false, 'Incomplete Guest must skip direct ksp rank upserts');
    assert.equal(warmKsguSql.calls.some((c) => /INSERT INTO keyword_serp_guest_unresolved/i.test(c.sql)), false, 'Incomplete Guest must skip ksgu rank upserts');
    assert.equal(warmKsguSql.calls.some((c) => /INSERT INTO keyword_serp_daily_history/i.test(c.sql) && !/WITH locked_unresolved AS/i.test(c.sql)), false, 'Incomplete Guest must skip direct daily history');
  });

  it('couples Auth/Guest rank upserts, eviction & daily history under canCommit*, always ingests UMP & vacates ignored pins', async () => {
    // A. Under-threshold Auth (2 < 5) + incomplete Guest => UMP still ingests, 0 ksp/ksgu/history writes
    const blockedSql = createMockSql(() => []);
    await persistSerpTransaction(blockedSql, {
      kid: 77, effectiveWorkspaceId: 2,
      keywordRow: { id: 77, keyword: 'linen pillow', top_pin_id: null },
      authPassRan: true, guestPassRan: true,
      isSuspectedIncompleteCrawl: false, minRequiredForEviction: 5,
      guestIncomplete: true, guestMinRequiredForEviction: 5,
      preparedPins: [
        { pin_id: '111000000001', rank_position: 1, title: 'Auth 1', save_count: 100 },
        { pin_id: '111000000002', rank_position: 2, title: 'Auth 2', save_count: 120 }
      ],
      hubSerpPayload: [
        { pin_id: '111000000001', rank_position: 1 },
        { pin_id: '111000000002', rank_position: 2 }
      ],
      guestIngestPins: [{ pin_id: '111000000003', guest_rank_position: 1, title: 'Guest 1', save_count: 80 }],
      resolvedGuestPins: [{ pin_id: '111000000003', guest_rank_position: 1, image_signature: SIG_A }],
      unresolvedGuestPins: [{ image_signature: SIG_B, guest_rank_position: 2 }],
      effectiveToken: TOKEN, newbornCaptureEnabled: false
    });
    const umpCall = blockedSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    assert.ok(umpCall, 'UMP ingestPinsBatch must ALWAYS run regardless of canCommit*');
    const umpIds = unwrapJsonParam(umpCall.values[0]).map((r) => r.pin_id).sort();
    assert.deepEqual(umpIds, ['111000000001', '111000000002', '111000000003']);
    assert.equal(blockedSql.calls.some((c) => /INSERT INTO keyword_serp_positions/i.test(c.sql)), false);
    assert.equal(blockedSql.calls.some((c) => /INSERT INTO keyword_serp_guest_unresolved/i.test(c.sql)), false);
    assert.equal(blockedSql.calls.some((c) => /INSERT INTO keyword_serp_daily_history/i.test(c.sql)), false);

    // B. Clean commit with duplicate Auth rank + ignored-pin eviction + default minRequiredForEviction=1
    const commitSql = createMockSql(() => []);
    await persistSerpTransaction(commitSql, {
      kid: 78, effectiveWorkspaceId: 2,
      keywordRow: { id: 78, keyword: 'oak shelf', top_pin_id: null },
      authPassRan: true, guestPassRan: true,
      preparedPins: [
        { pin_id: '222000000001', rank_position: 1, image_signature: SIG_A },
        { pin_id: '222000000002', rank_position: 1, image_signature: SIG_B }
      ],
      hubSerpPayload: [
        { pin_id: '222000000001', rank_position: 1 },
        { pin_id: '222000000002', rank_position: 1 }
      ],
      resolvedGuestPins: [
        { pin_id: '222000000001', guest_rank_position: 1, image_signature: SIG_A },
        { pin_id: '222000000003', guest_rank_position: 1, image_signature: SIG_B }
      ],
      unresolvedGuestPins: [
        { image_signature: SIG_A, guest_rank_position: 2 },
        { image_signature: SIG_B, guest_rank_position: 1 },
        { image_signature: SIG_C, guest_rank_position: 3 }
      ],
      effectiveToken: TOKEN, newbornCaptureEnabled: false
    });
    const authIns = commitSql.calls.find((c) => /INSERT INTO keyword_serp_positions[\s\S]*best_auth_rank/i.test(c.sql));
    assert.deepEqual(unwrapJsonParam(authIns.values[2]).map((r) => [r.pin_id, r.rank_position]), [['222000000001', 1]], 'First Auth pin at rank 1 wins');
    const authEvict = commitSql.calls.find((c) => /UPDATE keyword_serp_positions SET[\s\S]*rank_position = NULL[\s\S]*keyword_ignored_pins/i.test(c.sql));
    assert.ok(authEvict, 'Auth eviction must vacate rank_position on ignored pins');
    assert.match(authEvict.sql, /EXISTS \(\s*SELECT 1 FROM keyword_ignored_pins kip/i);
    assert.match(authEvict.sql, /missed_auth_days[\s\S]*auth_last_miss_date/i);

    const guestEvictKsp = commitSql.calls.find((c) => /UPDATE keyword_serp_positions SET[\s\S]*guest_rank_position = NULL[\s\S]*keyword_ignored_pins/i.test(c.sql));
    assert.ok(guestEvictKsp, 'Guest ksp eviction must vacate ignored pins');
    const guestEvictKsgu = commitSql.calls.find((c) => /UPDATE keyword_serp_guest_unresolved SET/i.test(c.sql));
    assert.ok(guestEvictKsgu && /image_signature = ANY\(/i.test(guestEvictKsgu.sql), 'Guest ksgu eviction must vacate resolvedSigs');
    assert.ok(guestEvictKsgu.values.some((v) => Array.isArray(v) && v.length === 1 && v[0] === SIG_A), 'Guest ksgu eviction must pass resolvedSigs');
  });

  it('enforces resolved-beats-unresolved Guest deduplication identically in persistGuestSerpAndUnresolvedTx and buildDailyHistoryRows', async () => {
    assert.deepEqual(
      deduplicateAuthSerpPayload([
        { pin_id: '333000000001', rank_position: 2 },
        { pin_id: '333000000002', rank_position: 2 },
        { pin_id: '333000000001', rank_position: 3 },
        { pin_id: '333000000003', rank_position: 4, prev_rank_position: 7 }
      ]).map((r) => [r.pin_id, r.rank_position, r.prev_rank_position]),
      [['333000000001', 2, null], ['333000000003', 4, 7]]
    );

    const resolvedInput = [
      { pin_id: '444000000001', guest_rank_position: 1, image_signature: SIG_A },
      { pin_id: '444000000002', guest_rank_position: 1, image_signature: SIG_B },
      { pin_id: '444000000001', guest_rank_position: 2, image_signature: SIG_A }
    ];
    const unresolvedInput = [
      { image_signature: SIG_A, guest_rank_position: 4 },
      { image_signature: SIG_B, guest_rank_position: 1 },
      { image_signature: SIG_C, guest_rank_position: 3 },
      { image_signature: SIG_C, guest_rank_position: 5 }
    ];
    const deduped = deduplicateGuestSerpPins({ resolvedGuestPins: resolvedInput, unresolvedGuestPins: unresolvedInput });
    assert.deepEqual(deduped.dedupResolved.map((r) => [r.pin_id, r.guest_rank_position]), [['444000000001', 1]]);
    assert.deepEqual(deduped.dedupUnresolved.map((u) => [u.image_signature, u.guest_rank_position]), [[SIG_C, 3]]);
    assert.deepEqual(deduped.resolvedSigs, [SIG_A]);

    const histRows = buildDailyHistoryRows({
      effectiveWorkspaceId: 1, kid: 9, canCommitAuthSerp: false, canCommitGuestSerp: true,
      liveResolvedGuestPins: resolvedInput, unresolvedGuestPins: unresolvedInput
    });
    assert.deepEqual(
      histRows.map((r) => [r.pin_id, r.image_signature, r.guest_rank]),
      [['444000000001', SIG_A, 1], [null, SIG_C, 3]]
    );

    // Direct persistGuestSerpAndUnresolvedTx skips both upserts & eviction when guestIncomplete=true
    const incGuestSql = createMockSql(() => []);
    await persistGuestSerpAndUnresolvedTx(incGuestSql, {
      workspaceId: 1, keywordId: 9,
      resolvedGuestPins: resolvedInput, unresolvedGuestPins: unresolvedInput,
      guestIncomplete: true
    });
    assert.equal(incGuestSql.calls.some((c) => /INSERT INTO keyword_serp_positions/i.test(c.sql)), false);
    assert.equal(incGuestSql.calls.some((c) => /INSERT INTO keyword_serp_guest_unresolved/i.test(c.sql)), false);
    assert.equal(incGuestSql.calls.some((c) => /UPDATE keyword_serp_guest_unresolved/i.test(c.sql)), false);
  });
});

describe('111.2 Atomic Slot-R Promotion Displacement, Batch Joins & HOT Guards', () => {
  it('keeps promoteUnresolvedGuestPinsBatch strictly 3 statements with effective_promotions, displaced_slot_occupants & 5 HOT guards', async () => {
    const sqlLog = [];
    const tx = createMockSql((q) => {
      sqlLog.push(q);
      if (/FOR UPDATE SKIP LOCKED/i.test(q)) return [{ workspace_id: 2, keyword_id: 19, image_signature: SIG_A }];
      return [{ workspace_id: 2, keyword_id: 19, image_signature: SIG_A }];
    });
    await promoteUnresolvedGuestPinsBatch(tx, [{ pin_id: '555000000001', image_signature: SIG_A }]);
    assert.equal(sqlLog.length, 3, 'Must preserve strict 3-statement lock');
    const cteSql = sqlLog[2];
    assert.match(cteSql, /effective_promotions AS/i);
    assert.match(cteSql, /ROW_NUMBER\(\) OVER[\s\S]*dp\.pin_id ASC/i);
    assert.match(cteSql, /displaced_slot_occupants AS\s*\(\s*UPDATE keyword_serp_positions ksp_occ/i);
    assert.match(cteSql, /ksp_occ\.pin_id <> ep\.pin_id[\s\S]*NOT EXISTS \(\s*SELECT 1 FROM effective_promotions ep2/i);
    for (const marker of [
      'stranded_sig_history AS', 'sig_history_targets AS', 'deleted_sig_history AS',
      'synthetic_promo_history AS', 'upserted AS', 'upserted_history AS',
      'backfill_daily_history_sig AS', 'backfill_popular_pins AS', 'backfill_promoted_pins AS'
    ]) {
      assert.ok(cteSql.includes(marker), `Missing CTE ${marker}`);
    }
    assert.match(cteSql, /BETWEEN \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 95\) AND \(NOW\(\) AT TIME ZONE 'UTC'\)::date/i);
    assert.match(cteSql, /NOT EXISTS\s*\(\s*SELECT 1 FROM deleted_sig_history dsh/i);
    assert.match(cteSql, /ON CONFLICT \(workspace_id, keyword_id, recorded_date, entity_key\) DO UPDATE/i);
    const distinctFromCount = (cteSql.match(/IS DISTINCT FROM/gi) || []).length;
    assert.ok(distinctFromCount >= 16, `Expected HOT IS DISTINCT FROM guards across all 5 CTEs, found ${distinctFromCount}`);
  });

  it('deduplicates claimed Auth/Guest ranks and displaces non-batch ksp/ksgu occupants in upsertSerpPositionsBatch + HOT daily history', async () => {
    const sql = createMockSql(() => []);
    await upsertSerpPositionsBatch(sql, [
      { workspace_id: 1, keyword_id: 12, pin_id: '666000000001', rank_position: 1, guest_rank_position: 2 },
      { workspace_id: 1, keyword_id: 12, pin_id: '666000000002', rank_position: 1, guest_rank_position: 2 }
    ]);
    const upsertSql = sql.calls[1]?.sql || '';
    assert.match(upsertSql, /ROW_NUMBER\(\) OVER[\s\S]*auth_rn/i);
    assert.match(upsertSql, /ROW_NUMBER\(\) OVER[\s\S]*guest_rn/i);
    assert.match(upsertSql, /displaced_ksp_occupants AS\s*\(\s*UPDATE keyword_serp_positions ksp_occ/i);
    assert.match(upsertSql, /displaced_ksgu_occupants AS\s*\(\s*UPDATE keyword_serp_guest_unresolved ksgu_occ/i);
    // In-batch ON CONFLICT guest slot vacation (prevents 23505 on raw_displaced & guest_rn > 1 fallback)
    const onConflictSql = upsertSql.slice(upsertSql.indexOf('ON CONFLICT'));
    assert.equal(/COALESCE\(EXCLUDED\.guest_rank_position,\s*keyword_serp_positions\.guest_rank_position\)/i.test(onConflictSql), false, 'ON CONFLICT must never blind-preserve a guest slot claimed by another batch row');
    assert.match(onConflictSql, /guest_rank_position = CASE[\s\S]*EXISTS \(SELECT 1 FROM claimed_guest cg WHERE cg\.workspace_id = keyword_serp_positions\.workspace_id AND cg\.keyword_id = keyword_serp_positions\.keyword_id AND cg\.slot_rank = keyword_serp_positions\.guest_rank_position\)[\s\S]*THEN NULL/i);
    assert.match(onConflictSql, /last_known_guest_rank = CASE[\s\S]*EXISTS \(SELECT 1 FROM claimed_guest cg[\s\S]*THEN keyword_serp_positions\.guest_rank_position/i);
    const whereSql = onConflictSql.slice(onConflictSql.indexOf('\n    WHERE '));
    assert.ok((whereSql.match(/FROM claimed_guest cg/gi) || []).length >= 4, 'ON CONFLICT WHERE must mirror claimed_guest vacation across is_displaced, guest_rank_position, displaced_date & last_known_guest_rank');

    const histSql = createMockSql(() => []);
    await upsertSerpDailyHistoryBatch(histSql, [
      { workspace_id: 1, keyword_id: 12, pin_id: '666000000001', image_signature: SIG_A, auth_rank: 1, guest_rank: 2 }
    ]);
    const hq = histSql.calls[0]?.sql || '';
    assert.match(hq, /WHERE COALESCE\(keyword_serp_daily_history\.pin_id, EXCLUDED\.pin_id\) IS DISTINCT FROM keyword_serp_daily_history\.pin_id/i);
    assert.match(hq, /LEAST\(keyword_serp_daily_history\.auth_rank, EXCLUDED\.auth_rank\) IS DISTINCT FROM keyword_serp_daily_history\.auth_rank/i);
    assert.match(hq, /LEAST\(keyword_serp_daily_history\.guest_rank, EXCLUDED\.guest_rank\) IS DISTINCT FROM keyword_serp_daily_history\.guest_rank/i);

    const repoSql = createMockSql(() => []);
    await ingestPinsBatch(repoSql, [
      { pin_id: '666000000011', workspace_id: 2, keyword_id: 19, rank_position: 1, guest_rank_position: 3, image_signature: SIG_A, save_count: 50 },
      { pin_id: '666000000012', workspace_id: 2, keyword_id: 19, rank_position: 1, guest_rank_position: 4, image_signature: SIG_B, save_count: 40 },
      { pin_id: '666000000013', workspace_id: 2, keyword_id: 19, is_displaced: true, last_known_rank: 5, save_count: 30 },
      { pin_id: '666000000014', workspace_id: 2, keyword_id: 19, rank_position: 2, status: 404, confirmed_deleted: true, deleted_status: 'deleted_404' }
    ], { inTransaction: true, skipGuestPromotion: true });
    const repoHistCalls = repoSql.calls.filter((c) => /INSERT INTO keyword_serp_daily_history/i.test(c.sql));
    assert.equal(repoHistCalls.length, 1, 'ingestPinsBatch must emit one bounded batched daily history call for active SERP rows');
    const histPayload = unwrapJsonParam(repoHistCalls[0].values[0]);
    assert.deepEqual(
      histPayload.map((r) => [r.pin_id, r.auth_rank, r.guest_rank, r.image_signature]),
      [['666000000011', 1, 3, SIG_A], ['666000000012', null, 4, SIG_B]]
    );
  });
});

describe('111.3 R2-S2-P0-1: Multi-Keyword Rank Isolation, Pidgets Guards & Chunk-Dedup Flush', () => {
  it('keeps all 10 guard exports live, enforces Pidgets saves alias + <0.8 repin drop rejection & isolates folder_positions ranks', () => {
    assert.equal(
      [parseIntEnv, isPinConfirmedDeleted, hasCompleteStructuralDna, evaluateHydrationGuard, canSatisfyPinFromPidgets,
        resolvePinKeywordId, classifyInspectPinOutcome, buildCachedCarryoverRecord, buildPidgetsEnrichedPin, buildUnifiedSyncList]
        .every((fn) => typeof fn === 'function'),
      true
    );

    const baseDnaPin = {
      pin_id: '777000000001', save_count: 1000, repin_count: 500, is_hydrated: true,
      created_at_pinterest: '2026-10-01T00:00:00.000Z', visual_annotations: ['Ceramic Bowl'], metadata: {}
    };
    assert.equal(canSatisfyPinFromPidgets(baseDnaPin, { saves: 1050, repins: 480, has_explicit_saves: true }), true);
    assert.equal(canSatisfyPinFromPidgets(baseDnaPin, { saves: 0, repins: 500, has_explicit_saves: true }), false);
    assert.equal(canSatisfyPinFromPidgets(baseDnaPin, { saves: 750, repins: 500, has_explicit_saves: true }), false);
    assert.equal(canSatisfyPinFromPidgets(baseDnaPin, { saves: 1050, repins: 350, has_explicit_saves: true }), false, 'Repin drop < 0.8x must fail Pidgets acceptance');
    const enrichedPidgets = buildPidgetsEnrichedPin(baseDnaPin, { saves: 1050, repins: 480, has_explicit_saves: true });
    assert.equal(enrichedPidgets.save_count, 1050);

    // Multi-keyword pin: KW 10 Auth #1, KW 20 Guest-only #4 (Auth null), KW 30 Displaced (Was Guest #9)
    const multiKwCand = {
      pin_id: '777000000001', keyword_id: 10, rank_position: 1, guest_rank_position: null,
      last_known_rank: 1, last_known_guest_rank: null, is_displaced: false,
      folder_positions: [
        { keyword_id: 10, rank_position: 1, guest_rank_position: null, last_known_rank: 1, last_known_guest_rank: null, is_displaced: false },
        { keyword_id: 20, rank_position: null, guest_rank_position: 4, last_known_rank: null, last_known_guest_rank: 4, is_displaced: false },
        { keyword_id: 30, rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: 9, is_displaced: true }
      ]
    };
    const synced = buildUnifiedSyncList(
      [multiKwCand],
      [{ pin_id: '777000000001', keyword_id: 10, rank_position: 1, save_count: 1100, from_hydration_cache: false }]
    );
    assert.equal(synced.length, 3);
    const byKw = new Map(synced.map((r) => [r.keyword_id, r]));
    assert.deepEqual(
      [byKw.get(10).rank_position, byKw.get(10).guest_rank_position, byKw.get(10).catalog_rank, byKw.get(10).is_displaced],
      [1, null, 1, false]
    );
    assert.deepEqual(
      [byKw.get(20).rank_position, byKw.get(20).guest_rank_position, byKw.get(20).last_known_rank, byKw.get(20).last_known_guest_rank, byKw.get(20).catalog_rank, byKw.get(20).is_displaced],
      [null, 4, null, 4, 4, false],
      'KW 20 Guest-only row must NEVER inherit KW 10 rank_position=1 or last_known_rank=1'
    );
    assert.deepEqual(
      [byKw.get(30).rank_position, byKw.get(30).guest_rank_position, byKw.get(30).last_known_rank, byKw.get(30).last_known_guest_rank, byKw.get(30).catalog_rank, byKw.get(30).is_displaced],
      [null, null, null, 9, 109, true],
      'KW 30 Displaced row must preserve last_known_guest_rank=9 and catalog_rank=109'
    );

    // Single-keyword basePin preserves cp SERP fields when enriched omits them, and nulls them when !hasSerpSignal
    const singleSerp = buildUnifiedSyncList(
      [{ pin_id: '777000000002', keyword_id: 40, rank_position: null, guest_rank_position: 6, last_known_guest_rank: 6, is_displaced: false }],
      [{ pin_id: '777000000002', save_count: 300, from_hydration_cache: false }]
    );
    assert.deepEqual([singleSerp[0].keyword_id, singleSerp[0].rank_position, singleSerp[0].guest_rank_position, singleSerp[0].last_known_guest_rank], [40, null, 6, 6]);
    const nonSerp = buildUnifiedSyncList(
      [{ pin_id: '777000000003', is_newborn_inbox_pin: true }],
      [{ pin_id: '777000000003', keyword_id: 99, rank_position: 2, guest_rank_position: 3, save_count: 50, from_hydration_cache: false }]
    );
    assert.deepEqual([nonSerp[0].keyword_id, nonSerp[0].rank_position, nonSerp[0].guest_rank_position, nonSerp[0].catalog_rank], [null, null, null, null]);
  });

  it('deduplicates multi-keyword pins before chunking, passes skipSerpUpsert: true, updates exact (pin_id, keyword_id) pairs & preserves SQLSTATE', async () => {
    const sharedPinId = '888000000000001';
    const tombPinId = '888000000000002';
    const fillerPins = Array.from({ length: 52 }, (_, i) => ({
      pin_id: String(888000000000100 + i), keyword_id: 10, save_count: 200 + i, was_live_scraped: true, is_hydrated: true
    }));
    const input = [
      { pin_id: sharedPinId, keyword_id: 10, rank_position: 1, save_count: 500, was_live_scraped: true, is_hydrated: true },
      { pin_id: tombPinId, keyword_id: 10, save_count: 400, was_live_scraped: true, is_hydrated: true },
      ...fillerPins,
      { pin_id: sharedPinId, keyword_id: 20, guest_rank_position: 4, save_count: 500, was_live_scraped: true, is_hydrated: true },
      { pin_id: tombPinId, keyword_id: 20, status: 410, confirmed_deleted: true, deleted_status: 'deleted_410' }
    ];

    const flushSql = createMockSql((q) => {
      if (/FROM pins_daily_metrics/i.test(q)) {
        return [{ pin_id: sharedPinId, snapshot_date: '2026-12-17', save_count: 460, repin_count: 20, daily_save_velocity: 10, is_hydrated: true }];
      }
      return [];
    });

    const chunks = await flushToUnifiedPostgres(
      input,
      { is_global_fleet: true, is_synthetic_context: true, all_keyword_ids: [10, 20, 30], workspace_id: 2, id: null },
      null,
      { sql: flushSql, chunkSize: 50, todayUtcIso: '2026-12-18', workspaceId: 2 }
    );
    assert.equal(chunks, 2);

    // 1. skipSerpUpsert: true => ZERO INSERT INTO keyword_serp_positions calls
    assert.equal(flushSql.calls.some((c) => /INSERT INTO keyword_serp_positions/i.test(c.sql)), false);

    // 2. sharedPinId appears in UMP ingest EXACTLY ONCE (never split across chunks), delegating 24h velocity strictly to ingestPinsBatch SQL LATERALs (0 standalone 16d JS PDM SELECTs)
    assert.equal(flushSql.calls.some((c) => /^\s*SELECT[\s\S]*FROM pins_daily_metrics/i.test(c.sql)), false);
    const umpRows = flushSql.calls
      .filter((c) => /INSERT INTO universal_master_pins/i.test(c.sql))
      .flatMap((c) => unwrapJsonParam(c.values[0]));
    const sharedMatches = umpRows.filter((r) => r.pin_id === sharedPinId);
    assert.equal(sharedMatches.length, 1);
    assert.equal(sharedMatches[0].daily_save_velocity, null);
    assert.equal(umpRows.some((r) => r.pin_id === tombPinId), false, 'Cross-chunk 410 tombstone must exclude pin from active UMP/daily_metrics');

    // 3. ksp crawled_at UPDATE uses exact (pin_id, keyword_id) pairs (NEVER keyword_id = ANY(...))
    const hubUpdates = flushSql.calls.filter((c) => /UPDATE keyword_serp_positions ksp[\s\S]*crawled_at = NOW\(\)/i.test(c.sql));
    assert.ok(hubUpdates.length >= 1);
    for (const u of hubUpdates) {
      assert.match(u.sql, /ksp\.keyword_id = u\.keyword_id/i);
      assert.equal(/ksp\.keyword_id = ANY/i.test(u.sql), false);
    }
    const allUpdatedPairs = hubUpdates.flatMap((u) => unwrapJsonParam(u.values[0]));
    const sharedPairs = allUpdatedPairs.filter((p) => p.pin_id === sharedPinId).map((p) => p.keyword_id).sort((a, b) => a - b);
    assert.deepEqual(sharedPairs, [10, 20], 'Exact (pin_id, keyword_id) pairs updated without touching unrelated KW 30');

    // 4. Fatal PG error preserves err.code & err.sqlState on rethrow
    const fatalSql = createMockSql(() => {
      throw Object.assign(new Error('column missing'), { code: '42703', sqlState: '42703' });
    });
    await assert.rejects(
      () => flushToUnifiedPostgres([{ pin_id: sharedPinId, keyword_id: 10, save_count: 500, was_live_scraped: true }], null, null, { sql: fatalSql }),
      (err) => err?.code === '42703' && err?.sqlState === '42703'
    );
  });
});

describe('111.4 F-12: Promoted Ads Monotonic seen_in_auth/seen_in_guest & 1h HOT Throttle', () => {
  it('sets seen_in_auth/seen_in_guest even when slot === null and emits monotonic boolean OR + IS DISTINCT FROM + UTC rollover + 1h throttle SQL', async () => {
    const adSql = createMockSql(() => []);
    await persistSerpPromotedPinsTx(adSql, {
      workspaceId: 2, keywordId: 44,
      authPromoted: [{ pin_id: '999000000001', slot: null, advertiser_name: 'Acme', title: 'Promo' }],
      guestPromoted: [{ pin_id: '999000000001', slot: null, advertiser_name: 'Acme', title: 'Promo' }]
    });
    const insCall = adSql.calls.find((c) => /INSERT INTO keyword_serp_promoted_pins/i.test(c.sql));
    assert.ok(insCall);
    const mergedPayload = unwrapJsonParam(insCall.values[2]);
    assert.deepEqual(mergedPayload[0].metadata, { seen_in_auth: true, seen_in_guest: true });
    assert.match(insCall.sql, /COALESCE\(keyword_serp_promoted_pins\.metadata->>'seen_in_auth', 'false'\) = 'true'/i);
    assert.match(insCall.sql, /COALESCE\(keyword_serp_promoted_pins\.metadata->>'seen_in_guest', 'false'\) = 'true'/i);
    assert.equal(/::boolean\b/i.test(insCall.sql), false, 'Must NEVER use raw ::boolean cast on JSONB metadata');
    assert.match(insCall.sql, /IS DISTINCT FROM keyword_serp_promoted_pins\.metadata/i);
    assert.match(insCall.sql, /\(keyword_serp_promoted_pins\.last_seen_at AT TIME ZONE 'UTC'\)::date < \(NOW\(\) AT TIME ZONE 'UTC'\)::date/i);
    assert.equal(/INTERVAL '1 hour'/i.test(insCall.sql), false, 'Option A hygiene: must NOT trigger hourly write churn on unchanged same-day ads');
  });
});
