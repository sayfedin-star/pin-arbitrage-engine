/**
 * tests/232-pr04-hydration-upsert-and-c8-telemetry.test.mjs
 *
 * PR-04 Red-Team Remediations Behavioral Regression Suite (`<= 490 NL`, 0 `node:fs`, 0 public IPv4):
 * - 232.1 [V-05]: `catalog-hydration.mjs` 3-state saves/repins, non-destructive in-batch dedup, nullable engagement, SET/WHERE parity
 * - 232.2 [V-06]: End-to-end 3-state hydration invariant (`is_hydrated === (save_count !== null)`) across normalizer, SQL, tombstone, quick-peek, creator-refresh
 * - 232.3 [V-07]: `repository-upsert-sql.mjs` nullable `reaction_count` + `NULL->0` WHERE, nullable `intraday_snapshots`, `creation_method` & `title` SET/WHERE parity
 * - 232.4 [V-08 + P2 #9]: C8 frozen `targetUtcDate` midnight UTC stamping/skipping, `>=`/`<` due SQL, post-midnight manifest & stub queries, flush race guard
 * - 232.5 [P2 #1 + Wave 1B C8]: `recordDailyPulseStampedStubTelemetryForTest`, multi-pass distinct `stamped_stubs_total`, digest helpers & Mode A/B/C summaries
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { normalizePinResourceDetails, upsertMasterCatalogNonDestructiveTx } from '../src/modules/pins/catalog-hydration.mjs';
import { prepareBatchIngestionPayload } from '../src/modules/pins/ingest-normalizer.mjs';
import { buildPinIngestVelocityCtesSql, buildUpsertDailyMetricsCteSql } from '../src/modules/pins/repository-daily-metrics.mjs';
import { executeUmpUpsertBatchSql } from '../src/modules/pins/repository-upsert-sql.mjs';
import { applyLiveTombstoneOverrides } from '../src/modules/pins/tombstone.mjs';
import { handleQuickPeekPinTrack } from '../src/modules/creators/quick-peek-track.mjs';
import { processCreatorCatalogPin } from '../scripts/lib/creator-velocity-pin-refresh.mjs';
import { buildPhase1BDuePinPredicateSql, countDueVelocityPins } from '../scripts/lib/keyword-velocity-due-sql.mjs';
import { flushToUnifiedPostgres } from '../scripts/lib/keyword-velocity-flush.mjs';
import { buildInspectedPinRecord } from '../scripts/lib/keyword-velocity-inspect-record.mjs';
import { inspectPinsConcurrently } from '../scripts/lib/keyword-velocity-inspect.mjs';
import { inspectAndFlushVelocitySlice, recordDailyPulseStampedStubTelemetryForTest } from '../scripts/lib/keyword-velocity-phase1b.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import { runSingleKeywordPartitionMode } from '../scripts/lib/keyword-velocity-mode-b.mjs';
import { runFolderPinPartitionMode } from '../scripts/lib/keyword-velocity-modes-bc.mjs';
import { collectPhase1BTelemetry, collectPhase1BStampedStubTelemetry } from '../scripts/lib/overnight-digest-queries.mjs';
import { collectOvernightDigestTelemetry } from '../scripts/lib/overnight-digest-telemetry.mjs';
import { buildAnomalyWebhookPayload, renderOvernightDigestMarkdown } from '../scripts/lib/overnight-digest-helpers.mjs';
import { createMockSql, readTempFileText, withTempSyntheticRepo } from './helpers/mock-harness.mjs';

const unwrapJson = (v) => {
  const inner = v && typeof v === 'object' && 'value' in v ? v.value : v;
  return typeof inner === 'string' ? JSON.parse(inner) : inner;
};

describe('232.1 [V-05] catalog-hydration.mjs 3-State Hydration, In-Batch Dedup, Nullable Engagement & SET/WHERE Parity', () => {
  it('suppresses unhydrated 0 saves/grid repins, preserves null engagement, merges duplicates non-destructively, and aligns SET/WHERE', async () => {
    // 1. normalizePinResourceDetails 3-state & nullable reaction_count
    const stubZero = normalizePinResourceDetails({
      pin_id: '232000000001', save_count: 0, is_hydrated: false, has_explicit_saves: false
    });
    assert.deepEqual(
      [stubZero.saves, stubZero.repins, stubZero.is_hydrated, stubZero.comment_count, stubZero.share_count, stubZero.reaction_count],
      [null, null, false, null, null, null]
    );

    const gridStub = normalizePinResourceDetails({
      pin_id: '232000000002', _source: 'BaseSearchResource', save_count: 0, repin_count: 500
    });
    assert.deepEqual([gridStub.saves, gridStub.repins, gridStub.is_hydrated, gridStub.reaction_count], [null, null, false, null]);

    const repinUnhyd = normalizePinResourceDetails({
      pin_id: '232000000003', save_count: 50, repin_count: 100, _repin_unhydrated: true, reactions: { love: 5, good_idea: 3 }
    });
    assert.deepEqual([repinUnhyd.saves, repinUnhyd.repins, repinUnhyd.is_hydrated, repinUnhyd.reaction_count], [50, null, true, 8]);

    const explicitZeroEng = normalizePinResourceDetails({
      pin_id: '232000000004', save_count: 0, has_explicit_saves: true, comment_count: 0, share_count: 0, reaction_count: 0
    });
    assert.deepEqual(
      [explicitZeroEng.saves, explicitZeroEng.is_hydrated, explicitZeroEng.comment_count, explicitZeroEng.share_count, explicitZeroEng.reaction_count],
      [0, true, 0, 0, 0]
    );

    // 2. Non-destructive in-batch dedup: earlier hydrated 500/200 survives trailing unhydrated 0/null stub
    const catSql = createMockSql(() => [{ cnt: 1 }]);
    await upsertMasterCatalogNonDestructiveTx(catSql, [
      {
        pin_id: '232000000010', title: 'Oak Dining Table', description: 'Solid oak',
        save_count: 500, repin_count: 200, comment_count: 4, share_count: 2, reaction_count: 9,
        destination_url: 'https://woodshop.com/oak', clean_domain: 'woodshop.com',
        creator_username: 'woodshop', pinner_username: 'woodshop', dominant_color: '#112233',
        board_id: '777', board_name: 'Tables', is_video: true, is_hydrated: true
      },
      {
        pin_id: '232000000010', save_count: 0, repin_count: null, comment_count: null, share_count: null,
        is_hydrated: false, has_explicit_saves: false, has_explicit_repins: false
      },
      {
        pin_id: '232000000011', save_count: 0, is_hydrated: false, has_explicit_saves: false
      }
    ], { skipGuestPromotion: true });

    const upCall = catSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    assert.ok(upCall);
    const bound = unwrapJson(upCall.values[0]);
    const row10 = bound.find((r) => r.pin_id === '232000000010');
    const row11 = bound.find((r) => r.pin_id === '232000000011');
    assert.deepEqual(
      [row10.save_count, row10.repin_count, row10.comment_count, row10.share_count, row10.reaction_count, row10.is_hydrated, row10.title, row10.clean_domain, row10.dominant_color, row10.is_video],
      [500, 200, 4, 2, 9, true, 'Oak Dining Table', 'woodshop.com', '#112233', true]
    );
    assert.deepEqual(
      [row11.save_count, row11.repin_count, row11.comment_count, row11.share_count, row11.reaction_count, row11.is_hydrated],
      [null, null, null, null, null, false]
    );

    // 3. SQL nullable engagement (zero COALESCE(..., 0)) & exact SET/WHERE parity
    assert.equal(/COALESCE\(\s*(?:universal_master_pins\.)?(?:comment_count|share_count|reaction_count)\s*,\s*0\s*\)/i.test(upCall.sql), false);
    assert.match(upCall.sql, /WHEN COALESCE\(universal_master_pins\.is_hydrated,\s*FALSE\) = TRUE AND universal_master_pins\.save_count IS NOT NULL THEN 'hydration_attempted_utc'/i);
    for (const col of ['comment_count', 'share_count', 'reaction_count']) {
      assert.match(upCall.sql, new RegExp(`${col}\\s*=\\s*GREATEST\\(universal_master_pins\\.${col},\\s*EXCLUDED\\.${col}\\)`, 'i'));
      assert.match(upCall.sql, new RegExp(`EXCLUDED\\.${col}\\s+IS\\s+NOT\\s+NULL\\s+AND\\s+\\(universal_master_pins\\.${col}\\s+IS\\s+NULL\\s+OR\\s+EXCLUDED\\.${col}\\s*>\\s*universal_master_pins\\.${col}\\)`, 'i'));
    }
    const whereSql = upCall.sql.slice(upCall.sql.indexOf('WHERE'));
    for (const pred of [
      /dominant_color/i, /pinner_username/i, /origin_creator_username/i,
      /board_id/i, /board_name/i, /board_url/i,
      /is_video,\s*FALSE\)\s*=\s*FALSE\s+AND\s+COALESCE\(EXCLUDED\.is_video/i,
      /is_carousel,\s*FALSE\)\s*=\s*FALSE\s+AND\s+COALESCE\(EXCLUDED\.is_carousel/i,
      /is_product,\s*FALSE\)\s*=\s*FALSE\s+AND\s+COALESCE\(EXCLUDED\.is_product/i,
      /is_repin,\s*FALSE\)\s*=\s*FALSE\s+AND\s+COALESCE\(EXCLUDED\.is_repin/i,
      /universal_master_pins\.metadata\s*\?\s*'hydration_attempted_utc'/i
    ]) {
      assert.match(whereSql, pred, `catalog-hydration WHERE missing parity predicate: ${pred}`);
    }
  });
});

describe('232.2 [V-06] End-to-End 3-State Hydration Invariant (Normalizer, SQL, Tombstone, Quick-Peek, Creator Refresh)', () => {
  it('enforces is_hydrated === (save_count !== null) across every JS & SQL ingestion boundary', async () => {
    // 1. prepareBatchIngestionPayload: V-06a & V-06b & duplicate merge
    const prep = prepareBatchIngestionPayload([
      { pin_id: '232100000001', is_hydrated: true, save_count: 0, has_explicit_saves: false },
      { pin_id: '232100000002', _source: 'BaseSearchResource', save_count: 0, repin_count: 500 },
      { pin_id: '232100000003', save_count: null, is_hydrated: false },
      { pin_id: '232100000003', is_hydrated: true, save_count: 0, has_explicit_saves: false },
      { pin_id: '232100000004', save_count: 0, has_explicit_saves: true, is_hydrated: true }
    ]);
    const byId = new Map(prep.rows.map((r) => [r.pin_id, r]));
    assert.deepEqual([byId.get('232100000001').save_count, byId.get('232100000001').is_hydrated, byId.get('232100000001').was_live_scraped], [null, false, false]);
    assert.deepEqual([byId.get('232100000002').save_count, byId.get('232100000002').repin_count, byId.get('232100000002').is_hydrated, byId.get('232100000002').was_live_scraped], [null, null, false, false]);
    assert.deepEqual([byId.get('232100000003').save_count, byId.get('232100000003').is_hydrated], [null, false]);
    assert.deepEqual([byId.get('232100000004').save_count, byId.get('232100000004').is_hydrated, byId.get('232100000004').was_live_scraped], [0, true, true]);

    // 2. repository-daily-metrics.mjs SQL boundary rejects raw unhydrated 0 & (is_hydrated=TRUE, save_count=NULL)
    const mockSql = createMockSql(() => []);
    const ctesSql = buildPinIngestVelocityCtesSql(mockSql, []).text;
    const dailySql = buildUpsertDailyMetricsCteSql(mockSql).text;
    assert.match(ctesSql, /WHEN u\.save_count = 0 AND COALESCE\(u\.is_hydrated,\s*FALSE\) = FALSE THEN NULL::bigint/i);
    assert.match(ctesSql, /WHEN u\.save_count IS NULL OR u\.save_count < 0 THEN FALSE/i);
    assert.match(ctesSql, /ELSE \(COALESCE\(eb\.is_hydrated,\s*FALSE\) AND eb\.save_count IS NOT NULL\)\s*END AS effective_is_hydrated/i);
    assert.match(dailySql, /AND cb\.effective_save_count IS NOT NULL\s+AND cb\.effective_is_hydrated = TRUE/i);
    assert.equal(/\(cb\.is_hydrated OR cb\.save_count IS NOT NULL\)/i.test(dailySql), false);

    // 3. tombstone.mjs: applyLiveTombstoneOverrides never forces was_live_scraped=true when save_count === null
    const liveRows = [
      { pin_id: '232100000010', save_count: null, is_cached_carryover: false, was_live_scraped: false, metadata: {} },
      { pin_id: '232100000011', save_count: 25, is_cached_carryover: false, was_live_scraped: false, metadata: {} }
    ];
    applyLiveTombstoneOverrides([], liveRows, { isLiveSync: true });
    assert.deepEqual([liveRows[0].was_live_scraped, liveRows[1].was_live_scraped], [false, true]);

    // 4. quick-peek-track.mjs: repinCount alone NEVER sets is_hydrated=true; unhydrated 0 stays null/false
    const qpSql = createMockSql((q) => (/FROM public\.competitor_profiles cp/i.test(q)
      ? [{ id: 19, username: 'decor_biz', website_url: 'https://decor.example', profile_status: 'active', deleted_at: null, metadata: {}, is_active_in_ws: true }]
      : []));
    await handleQuickPeekPinTrack(qpSql, {
      workspaceId: 1, competitorId: 19, pinId: '232100000020', action: 'enroll',
      fetchPinsBatchFromPidgetsFn: async () => new Map([['232100000020', {
        pin_id: '232100000020', creator_username: 'decor_biz', pinner: { username: 'decor_biz' },
        save_count: null, repin_count: 88, title: 'Repin-Only Pin'
      }]])
    });
    const qpUmp = qpSql.calls.find((c) => /INSERT INTO public\.universal_master_pins/i.test(c.sql));
    const qpPdm = qpSql.calls.find((c) => /INSERT INTO public\.pins_daily_metrics/i.test(c.sql));
    assert.deepEqual([qpUmp.values[16], qpUmp.values[17], qpUmp.values[19]], [null, 88, false]);
    assert.deepEqual([qpPdm.values[1], qpPdm.values[2], qpPdm.values[3]], [false, null, 88]);
    assert.match(qpUmp.sql, /COALESCE\(EXCLUDED\.is_hydrated,\s*FALSE\) AND EXCLUDED\.save_count IS NOT NULL/i);

    // 5. creator-velocity-pin-refresh.mjs: never hardcodes is_hydrated=true when freshSaves is null or unhydrated carry-over
    const col1 = { refreshedPins: [], metricSnapshots: [], masterPinsToSync: [] };
    await processCreatorCatalogPin(
      { pin_id: '232100000030', save_count: 0, is_hydrated: false, repin_count: null, created_at_pinterest: '2026-10-01T00:00:00Z', visual_annotations: ['Oak'] },
      {
        nowMs: Date.parse('2026-12-25T10:00:00Z'),
        fetchPinFromPinResourceFn: async () => ({ saves: 0, has_explicit_saves: false, repins: 20, has_explicit_repins: true }),
        fetchPinFromPinterestFn: async () => ({ ok: false, pin: null })
      },
      col1
    );
    assert.deepEqual([col1.masterPinsToSync[0].saves, col1.masterPinsToSync[0].is_hydrated], [null, false]);
  });
});

describe('232.3 [V-07] repository-upsert-sql.mjs reaction_count, intraday_snapshots & SET/WHERE Parity', () => {
  it('preserves NULL reaction_count + intraday_snapshots and aligns creation_method & title SET/WHERE predicates', async () => {
    const sql = createMockSql(() => []);
    await executeUmpUpsertBatchSql(sql, [{ pin_id: '232200000001', save_count: 10, is_hydrated: true, was_live_scraped: true, metadata: {} }], { isLiveSync: true });
    const q = sql.calls[0]?.sql || '';

    // 1. reaction_count nullable GREATEST + WHERE allows NULL -> 0 without skipping
    assert.match(q, /reaction_count\s*=\s*GREATEST\(universal_master_pins\.reaction_count,\s*EXCLUDED\.reaction_count\)/i);
    assert.equal(/reaction_count\s*=\s*GREATEST\(COALESCE\(/i.test(q), false);
    assert.match(q, /EXCLUDED\.reaction_count IS NOT NULL AND \(universal_master_pins\.reaction_count IS NULL OR EXCLUDED\.reaction_count > universal_master_pins\.reaction_count\)/i);

    // 2. intraday_snapshots preserves nullable comment_count & share_count
    assert.match(q, /'comment_count',\s*universal_master_pins\.comment_count,\s*'share_count',\s*universal_master_pins\.share_count/i);
    assert.equal(/'comment_count',\s*COALESCE\(universal_master_pins\.comment_count/i.test(q), false);
    assert.equal(/'share_count',\s*COALESCE\(universal_master_pins\.share_count/i.test(q), false);

    // 3. strict is_hydrated AND invariant in INSERT, ON CONFLICT SET, metadata strip (incl. existing hydrated row defense-in-depth) & WHERE
    assert.match(q, /cb\.effective_is_hydrated = TRUE AND cb\.effective_save_count IS NOT NULL THEN 'hydration_attempted_utc'/i);
    assert.match(q, /WHEN COALESCE\(universal_master_pins\.is_hydrated,\s*FALSE\) = TRUE AND universal_master_pins\.save_count IS NOT NULL THEN 'hydration_attempted_utc'/i);
    assert.match(q, /WHEN EXCLUDED\.is_hydrated = TRUE AND EXCLUDED\.save_count IS NOT NULL THEN 'hydration_attempted_utc'/i);
    assert.match(q, /\(COALESCE\(universal_master_pins\.is_hydrated,\s*FALSE\) AND universal_master_pins\.save_count IS NOT NULL\)\s+OR\s+\(COALESCE\(EXCLUDED\.is_hydrated,\s*FALSE\) AND EXCLUDED\.save_count IS NOT NULL\)/i);

    // 4. creation_method WHERE parity includes unhydrated_stub -> pinterest_platform upgrade
    const whereClause = q.slice(q.indexOf('\n      WHERE ('));
    assert.match(whereClause, /LOWER\(TRIM\(COALESCE\(universal_master_pins\.creation_method,\s*''\)\)\)\s+IN\s*\('',\s*'unhydrated_stub'\)\s+AND\s+NULLIF\(TRIM\(EXCLUDED\.creation_method\),\s*''\)\s+IS\s+NOT\s+NULL/i);

    // 5. title WHERE matches exact SET promotion condition (no unconditional NULLIF(EXCLUDED.title) IS DISTINCT FROM churn)
    assert.equal(/OR\s+\(NULLIF\(EXCLUDED\.title,\s*''\)\s+IS\s+NOT\s+NULL\s+AND\s+EXCLUDED\.title\s+IS\s+DISTINCT\s+FROM\s+universal_master_pins\.title\)/i.test(whereClause), false);
    assert.match(whereClause, /EXCLUDED\.title IS DISTINCT FROM universal_master_pins\.title AND \(EXCLUDED\.title IS NOT NULL AND BTRIM\(EXCLUDED\.title\) <> ''/i);
  });
});

describe('232.4 [V-08 + P2 #9] C8 Midnight UTC Rollover Consistency & Flush Concurrency Race Guard', () => {
  it('stamps frozen targetUtcDate across midnight, uses >=/< due predicates, keeps post-midnight manifests, and guards flush race', async () => {
    const postMidnightMs = Date.parse('2026-12-26T00:05:00.000Z');
    const stubPin = { pin_id: '232300000001', keyword_id: 7, save_count: null, is_hydrated: false, metadata: {} };

    // 1. buildInspectedPinRecord stamps frozen targetUtcDate ('2026-12-25') even at 2026-12-26T00:05Z
    const frozenRec = buildInspectedPinRecord(
      stubPin,
      { title: 'Stub Pin' },
      { fetchRes: { ok: true, status: 200 }, fetchError: null, isDead: false, pinResourceChecked: true, nonTransientDeepAttempt: true, nowMs: postMidnightMs, targetUtcDate: '2026-12-25' },
      { id: 7 }
    );
    assert.equal(frozenRec.extra_meta.hydration_attempted_utc, '2026-12-25');
    assert.equal(frozenRec.extra_meta.hydration_attempted_at, '2026-12-26T00:05:00.000Z');

    // Fallback to UTC today when targetUtcDate is omitted
    const fallbackRec = buildInspectedPinRecord(
      stubPin,
      { title: 'Stub Pin' },
      { fetchRes: { ok: true, status: 200 }, fetchError: null, isDead: false, pinResourceChecked: true, nonTransientDeepAttempt: true, nowMs: postMidnightMs },
      { id: 7 }
    );
    assert.equal(fallbackRec.extra_meta.hydration_attempted_utc, '2026-12-26');

    // 2. inspectPinsConcurrently skips both targetUtcDate and post-midnight stamps via >= and initializes statsOut on empty input
    const emptyStats = {};
    assert.deepEqual(await inspectPinsConcurrently([], { id: 7 }, 'Empty', { statsOut: emptyStats }), []);
    assert.deepEqual([emptyStats.sameDayAttemptSkippedCount, emptyStats.stampedStubCount], [0, 0]);

    let deepCalls = 0;
    const skipStats = {};
    const skipOut = await inspectPinsConcurrently(
      [
        { ...stubPin, pin_id: '232300000002', metadata: { hydration_attempted_utc: '2026-12-25' } },
        { ...stubPin, pin_id: '232300000003', metadata: { hydration_attempted_utc: '2026-12-26' } }
      ],
      { id: 7 },
      'MidnightSkip',
      {
        nowMs: postMidnightMs, targetUtcDate: '2026-12-25', enforceDailyFreshnessCap: true, skipJitter: true, statsOut: skipStats,
        batchPidgetsFn: async () => new Map(),
        fetchPinHybridFn: async () => { deepCalls += 1; return { ok: true, status: 200, pin: { save_count: 10, has_explicit_saves: true } }; }
      }
    );
    assert.deepEqual([deepCalls, skipOut.length, skipStats.sameDayAttemptSkippedCount, skipStats.stampedStubCount], [0, 2, 2, 0]);

    // 3. keyword-velocity-due-sql.mjs >= and < midnight-safe predicates
    const dueSql = createMockSql(() => [{ remaining: 0 }]);
    const predAnchored = buildPhase1BDuePinPredicateSql(dueSql, { alias: 'ump', targetUtcDate: '2026-12-25', enforceDailyFreshnessCap: true }).text;
    assert.match(predAnchored, /COALESCE\(ump\.metadata->>'hydration_attempted_utc',\s*''\) >= '2026-12-25'/i);
    await countDueVelocityPins(dueSql, { todayUtcIso: '2026-12-25', velocityKeywordIds: [7], enforceDailyFreshnessCap: true });
    assert.match(dueSql.calls[0].sql, /COALESCE\(ump\.metadata->>'hydration_attempted_utc',\s*''\) < \$\d+/i);

    // 4. P2 #9: flushToUnifiedPostgres strips hydration_attempted_utc from ingestPinsBatch payload so guarded stampHydrationAttemptedUtcTx is sole writer
    const flushSql = createMockSql(() => []);
    await flushToUnifiedPostgres(
      [
        { ...frozenRec, pin_id: '232300000001' },
        { pin_id: '232300000004', save_count: null, is_hydrated: false, was_live_scraped: false, has_explicit_saves: false, metadata: { hydration_attempted_utc: '2026-12-25' } }
      ],
      { id: 7, workspace_id: 1 },
      null,
      { sql: flushSql, workspaceId: 1 }
    );
    const ingestCall = flushSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    assert.ok(ingestCall, 'Expected ingestPinsBatch UMP INSERT');
    const ingestRows = unwrapJson(ingestCall.values[0]);
    for (const r of ingestRows) {
      assert.equal(r.metadata?.hydration_attempted_utc, undefined, `ingestPinsBatch metadata must NOT carry hydration_attempted_utc for ${r.pin_id}`);
      assert.equal(r.metadata?.hydration_attempted_at, undefined, `ingestPinsBatch metadata must NOT carry hydration_attempted_at for ${r.pin_id}`);
    }
    const stampUpdate = flushSql.calls.find((c) => /UPDATE universal_master_pins ump/i.test(c.sql) && /hydration_attempted_utc/i.test(c.sql));
    assert.ok(stampUpdate, 'Expected stampHydrationAttemptedUtcTx UPDATE');
    assert.match(stampUpdate.sql, /AND \(ump\.save_count IS NULL OR ump\.is_hydrated = FALSE\)/i);
    assert.match(stampUpdate.sql, /hydration_attempted_at.*IS DISTINCT FROM u\.attempted_at/i);
    const stampRows = unwrapJson(stampUpdate.values[0]);
    assert.equal(stampRows.length, 2);
    assert.deepEqual([stampRows[0].pin_id, stampRows[0].attempted_utc, stampRows[0].attempted_at], ['232300000001', '2026-12-25', '2026-12-26T00:05:00.000Z']);
    assert.deepEqual([stampRows[1].pin_id, stampRows[1].attempted_utc], ['232300000004', '2026-12-25']);
    assert.ok(Number.isFinite(Date.parse(stampRows[1].attempted_at)), 'Expected valid ISO attempted_at');

    // 5. overnight-digest-queries.mjs: matches post-midnight updated manifest by target_utc_date & counts >= utcDate stubs
    const qSql = createMockSql((q) => {
      if (/FROM public\.trends_cache/i.test(q)) {
        return [
          { cache_kind: 'daily_pulse_manifest', filter_key: 'm_target', payload: { target_utc_date: '2026-12-25', stamped_stub_count: 14, same_day_attempt_skipped_count: 20, transient_deferred_count: 0 }, updated_at: '2026-12-26T00:05:00Z' },
          { cache_kind: 'daily_pulse_manifest', filter_key: 'm_other', payload: { target_utc_date: '2026-12-24', stamped_stub_count: 99, same_day_attempt_skipped_count: 99, transient_deferred_count: 50 }, updated_at: '2026-12-25T00:01:00Z' }
        ];
      }
      if (/AS stamped_stubs_today/i.test(q)) return [{ stamped_stubs_today: 18 }];
      return [];
    });
    const p1bTel = await collectPhase1BTelemetry(qSql, { utcDate: '2026-12-25', workspaceId: null, env: {}, warnings: [] });
    assert.deepEqual([p1bTel.manifest_count, p1bTel.total_stamped_stubs, p1bTel.total_same_day_attempt_skipped], [1, 14, 20]);
    assert.match(qSql.calls[0].sql, /payload->>'target_utc_date'[\s\S]*filter_key LIKE/i);

    const stubDb = await collectPhase1BStampedStubTelemetry(qSql, { utcDate: '2026-12-25', workspaceId: 2, warnings: [] });
    assert.equal(stubDb.stamped_stubs_today, 18);
    assert.match(qSql.calls[1].sql, /COALESCE\(ump\.metadata->>'hydration_attempted_utc',\s*''\) >= \$\d+/i);
    assert.match(qSql.calls[1].sql, /workspace_creator_tracked_pins/i);
  });
});

describe('232.5 [P2 #1 + Wave 1B C8] Stamped-Stub Telemetry, Distinct Multi-Pass Accounting & Mode A/B/C Step Summaries', () => {
  it('accumulates manifest telemetry, separates distinct stamped_stubs_total from attempt skips, and renders digest & Mode A/B/C summaries', async () => {
    // 1. recordDailyPulseStampedStubTelemetryForTest atomic SQL & target_utc_date preservation
    const telSql = createMockSql(() => []);
    assert.equal(await recordDailyPulseStampedStubTelemetryForTest(telSql, {
      manifestKey: 'daily-pulse:keyword_sweep:all:1700000232:c8', workerIndex: 2,
      stampedStubCount: 7, sameDayAttemptSkippedCount: 11, targetUtcDate: '2026-12-25'
    }), true);
    assert.equal(await recordDailyPulseStampedStubTelemetryForTest(telSql, {
      manifestKey: 'daily-pulse:keyword_sweep:all:1700000232:c8', stampedStubCount: 0, sameDayAttemptSkippedCount: 0
    }), false);
    const insPayload = unwrapJson(telSql.calls[0].values[2]);
    assert.deepEqual(
      [insPayload.target_utc_date, insPayload.stamped_stub_count, insPayload.same_day_attempt_skipped_count, insPayload.stamped_stub_worker],
      ['2026-12-25', 7, 11, 2]
    );
    assert.match(telSql.calls[0].sql, /'stamped_stub_count'[\s\S]*'same_day_attempt_skipped_count'/i);

    // 2. collectOvernightDigestTelemetry does NOT double-count Pass 2 + Pass 3 skips into stamped_stubs_total
    const digestSql = createMockSql((q) => {
      if (/FROM public\.trends_cache/i.test(q) && /daily_pulse_manifest/i.test(q)) {
        return [
          { cache_kind: 'daily_pulse_manifest', filter_key: 'm_p3', payload: { target_utc_date: '2026-12-25', stamped_stub_count: 0, same_day_attempt_skipped_count: 50, transient_deferred_count: 0 }, updated_at: '2026-12-25T05:00:00Z' },
          { cache_kind: 'daily_pulse_manifest', filter_key: 'm_p2', payload: { target_utc_date: '2026-12-25', stamped_stub_count: 0, same_day_attempt_skipped_count: 50, transient_deferred_count: 10 }, updated_at: '2026-12-25T04:00:00Z' },
          { cache_kind: 'daily_pulse_manifest', filter_key: 'm_p1', payload: { target_utc_date: '2026-12-25', stamped_stub_count: 50, same_day_attempt_skipped_count: 0, transient_deferred_count: 100 }, updated_at: '2026-12-25T03:00:00Z' }
        ];
      }
      if (/AS stamped_stubs_today/i.test(q)) return [{ stamped_stubs_today: 50 }];
      if (/pg_database_size/i.test(q)) return [{ db_size_bytes: 10_000_000 }];
      return [];
    });
    const fullTel = await collectOvernightDigestTelemetry(digestSql, {
      utcDate: '2026-12-25', workspaceId: null, githubRunId: 'run_232', nowMs: Date.parse('2026-12-25T06:00:00Z'), env: {}
    });
    assert.deepEqual(
      [
        fullTel.phase1b.stamped_stubs_today_db,
        fullTel.phase1b.stamped_stubs_total,
        fullTel.phase1b.same_day_attempt_skipped_total,
        fullTel.phase1b_stamped_stubs.stamped_stubs_total,
        fullTel.phase1b_stamped_stubs.same_day_attempt_skipped_total
      ],
      [50, 50, 100, 50, 100]
    );

    // 3. overnight-digest-helpers.mjs surfaces phase1b_stamped_stubs in Markdown & Webhook payload
    const digestObj = { ...fullTel, severity: 'warning', anomalies: [{ severity: 'warning', code: 'test_warn', message: 'check' }] };
    const md = renderOvernightDigestMarkdown(digestObj);
    assert.match(md, /Phase 1B Stamped Stubs.*50 distinct \(db_today=50, manifest_stamped=50, same_day_attempt_skipped=100\)/);
    const wh = buildAnomalyWebhookPayload(digestObj);
    assert.deepEqual(
      [wh.summary.phase1b_stamped_stubs_total, wh.summary.phase1b_stamped_stubs_today_db, wh.summary.phase1b_same_day_attempt_skipped_total],
      [50, 50, 100]
    );

    // 4. inspectAndFlushVelocitySlice threads targetUtcDate & Mode A/B/C summaries distinguish Stamped Stubs & Attempt Skip from Cached
    const postMidnightMs = Date.parse('2026-12-26T00:05:00.000Z');
    const sliceSql = createMockSql(() => []);
    const sliceOut = await inspectAndFlushVelocitySlice({
      sql: sliceSql,
      pins: [
        { pin_id: '232400000001', keyword_id: 7, save_count: null, is_hydrated: false, metadata: {} },
        { pin_id: '232400000002', keyword_id: 7, save_count: null, is_hydrated: false, metadata: { hydration_attempted_utc: '2026-12-25' } }
      ],
      context: { id: 7, workspace_id: 1 }, sliceLabel: 'Slice232', manifestKey: 'daily-pulse:test:all:1:232',
      workerIndex: 0, targetUtcDate: '2026-12-25', retryConfig: { emptyAnnotationRetryEnabled: false, emptyAnnotationRetryDays: 7 },
      inspectOptions: {
        nowMs: postMidnightMs, enforceDailyFreshnessCap: true, skipJitter: true, batchPidgetsFn: async () => new Map(),
        fetchPinHybridFn: async () => ({ ok: true, status: 200, pin: { title: 'Unhydratable Stub' } })
      }
    });
    assert.deepEqual([sliceOut.cachedCount, sliceOut.stampedStubCount, sliceOut.sameDayAttemptSkippedCount, sliceOut.skippedSameDayCount], [0, 1, 1, 1]);
    const manifestCall = sliceSql.calls.find((c) => /INSERT INTO trends_cache/i.test(c.sql) && /stamped_stub_count/i.test(c.sql));
    assert.ok(manifestCall);
    assert.equal(unwrapJson(manifestCall.values[2]).target_utc_date, '2026-12-25');

    // Mode A, Mode B, Mode C step summaries: 0 contradictory "Cached: 0 (Same-Day UTC Skip: ...)"
    await withTempSyntheticRepo('pae-232-modes-', { 'a.md': '', 'b.md': '', 'c.md': '' }, async (dir) => {
      const mkModeSql = (pinId) => {
        let seededRows = [];
        let seededDone = false;
        let claimedOnce = false;
        return createMockSql((q, vals) => {
          if (/FROM public\.phase1b_work_batches WHERE run_key = \$1 AND batch_no = -1/i.test(q) && /lease_expired/i.test(q)) return seededDone ? [{ status: 'seeded', lease_expired: false }] : [];
          if (/ON CONFLICT \(run_key, batch_no\) DO UPDATE/i.test(q)) return [{ batch_id: 999, lease_token: vals[5] }];
          if (/batch_no = -1 AND status = 'seeding'[\s\S]*FOR UPDATE/i.test(q)) return [{ batch_id: 999 }];
          if (/INSERT INTO public\.phase1b_work_batches[\s\S]*jsonb_to_recordset/i.test(q)) { seededRows = unwrapJson(vals[4]) || []; return []; }
          if (/SET status = 'seeded'/i.test(q)) { seededDone = true; return []; }
          if (/UPDATE public\.phase1b_work_batches\s+SET\s+(?:status = '(?:completed|failed)'|pin_ids =|lease_until =)/i.test(q)) return [{ batch_id: 1 }];
          if (/FOR UPDATE OF wb SKIP LOCKED/i.test(q)) {
            if (claimedOnce || seededRows.length === 0) return [];
            claimedOnce = true;
            return [{ batch_id: 1, run_key: vals[0], batch_no: 0, priority_tier: seededRows[0].priority_tier, pin_ids: seededRows[0].pin_ids, lease_token: vals[2], attempt_count: 1, requeue_count: 0 }];
          }
          if (/FROM universal_master_pins ump/i.test(q) && /WHERE ump\.pin_id = ANY/i.test(q)) {
            return [{ pin_id: pinId, save_count: null, is_hydrated: false, metadata: { hydration_attempted_utc: '2026-12-25' } }];
          }
          if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 7, keyword: 'oak shelf', category: 'Home' }];
          if (/FROM keyword_folders WHERE id =/i.test(q)) return [{ id: 14, name: 'Wood', serp_crawl_enabled: false, velocity_tracking_enabled: true, workspace_id: 1 }];
          if (/FROM keyword_serp_positions ksp/i.test(q)) {
            return [{ pin_id: pinId, keyword_id: 7, rank_position: 1, is_displaced: false }];
          }
          return [];
        });
      };
      const [aPath, bPath, cPath] = [path.join(dir, 'a.md'), path.join(dir, 'b.md'), path.join(dir, 'c.md')];
      await runGlobalKeywordSweepMode({
        sql: mkModeSql('232500000001'),
        cfg: {
          fleetPhase: 'phase1b', workerIndex: 0, workerTotal: 1, workspaceIdInput: 1,
          rawTargetKeyword: 'all', enableSerpHarvest: false, maxCatalogInspect: 0,
          targetUtcDate: '2026-12-25', enforceDailyFreshnessCap: true, stepSummaryPath: aPath
        }
      });
      await runSingleKeywordPartitionMode({
        sql: mkModeSql('232500000002'),
        cfg: {
          fleetPhase: 'phase1b', workerIndex: 0, workerTotal: 1, workspaceIdInput: 1,
          targetKeyword: 'oak shelf', keywordIdInput: 7, hasExplicitAllKeywordIdsEnv: true, velocityKeywordIdsInput: [7],
          enableSerpHarvest: false, maxCatalogInspect: 0, targetUtcDate: '2026-12-25', enforceDailyFreshnessCap: true, stepSummaryPath: bPath
        }
      });
      await runFolderPinPartitionMode({
        sql: mkModeSql('232500000003'),
        cfg: {
          fleetPhase: 'phase1b', workerIndex: 0, workerTotal: 1, folderIdInput: 14, workspaceIdInput: 1,
          enableSerpHarvest: false, maxCatalogInspect: 0, targetUtcDate: '2026-12-25', enforceDailyFreshnessCap: true, stepSummaryPath: cPath
        }
      });
      for (const [label, filePath] of [['Mode A', aPath], ['Mode B', bPath], ['Mode C', cPath]]) {
        const txt = await readTempFileText(filePath);
        assert.equal(txt.includes('Same-Day UTC Skip'), false, `${label} must not emit contradictory Same-Day UTC Skip`);
        assert.match(txt, /Same-Day Hydrated Skip: \*\*0\*\*.*Stamped Stubs\*\*: \*\*0\*\*.*Same-Day Attempt Skip\*\*: \*\*1\*\*/);
      }
    });
  });
});
