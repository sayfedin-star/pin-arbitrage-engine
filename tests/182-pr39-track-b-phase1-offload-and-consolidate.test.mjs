/**
 * tests/182-pr39-track-b-phase1-offload-and-consolidate.test.mjs
 *
 * PR #39 Track B Behavioral Regression Suite — Part 1 (`<= 490 NL`, 0 `node:fs`, 0 public IPv4):
 *  1. Option A pure Phase 1A->1B offload: zero Pidgets & zero PinResource HTTP calls when
 *     `skipTopEnrich === true`, while preserving zero-HTTP cached tombstone propagation into
 *     `effectiveTopPin` & `keyword_serp_daily_history` filtering.
 *  2. Airtight Stub Invariant: `repository-insert-missing-sql.mjs` (`COALESCE(rb.is_hydrated, FALSE)`),
 *     `is_hydrated = FALSE` & `last_scraped_at = NULL` even when SERP cards carry `save_count`,
 *     strict `Boolean(pin?.was_live_scraped)` gating on `hasFreshLiveMetrics` / `liveUpdatePins`,
 *     and inline `stageSerpNewbornDualCapture` skip under `skipTopEnrich === true`.
 *  3. Idempotent Dual-Pass Set-Based Page-1 Newborn Catch in Stage 1 `consolidate` (Pass 1 & Pass 2,
 *     rolling 24-hour window across UTC midnight rollover, `keyword_ignored_pins`, folder-scoped
 *     `campaign_dismissed_pins` before multi-folder `DISTINCT ON`, `created_at_pinterest` parity, fatal PG rethrow).
 *  4. Global `empty_annotation_retry` hardening (`COALESCE(BOOL_OR(...), FALSE)` &
 *     `MIN(...) FILTER (WHERE ... = TRUE)`) under `workspace_id = 'all'`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { enrichSerpPinsWithPidgetsAndHybrid } from '../src/modules/keywords/serp-crawler-pidgets.mjs';
import { persistSerpTransaction } from '../src/modules/keywords/serp-crawler-post.mjs';
import {
  hasFreshLiveMetrics,
  buildPinsToIngestBatch
} from '../src/modules/keywords/serp-crawler-post-helpers.mjs';
import { ingestPinsBatch } from '../src/modules/pins/repository.mjs';
import { executeUmpInsertMissingOnlyBatchSql } from '../src/modules/pins/repository-insert-missing-sql.mjs';
import {
  runKeywordFleetConsolidate,
  catchPage1NewbornPinsSqlForTest
} from '../scripts/lib/keyword-fleet-consolidate.mjs';
import {
  inspectAndFlushVelocitySlice,
  resolvePhase1BEmptyAnnotationRetryConfigForTest
} from '../scripts/lib/keyword-velocity-phase1b.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const LEASE_UUID = '00000000-0000-4000-8000-000000000391';
const SIG_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SIG_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SIG_C = 'cccccccccccccccccccccccccccccccc';

function unwrapJsonb(val) {
  const inner = val && typeof val === 'object' && 'value' in val ? val.value : val;
  return typeof inner === 'string' ? JSON.parse(inner) : inner;
}

function makePgFatalErr(code = '42703', msg = 'column "missing" does not exist') {
  return Object.assign(new Error(msg), { code, sqlState: code });
}

describe('182.1 Option A Pure Phase 1A->1B Offload & Cached Tombstone Preservation', () => {
  it('runs 0 Pidgets & 0 Deep-DNA HTTP calls when skipTopEnrich=true while propagating cached tombstones cleanly', async () => {
    let pidgetsCalls = 0;
    let hybridCalls = 0;

    const deadPin = {
      pin_id: '910000000001',
      rank_position: 1,
      title: 'Removed Pin Title',
      image_url: 'https://i.pinimg.com/736x/aa/bb/cc/dead.jpg',
      save_count: 420,
      repin_count: 55,
      has_explicit_saves: true,
      metadata: { is_deep_hydrated: false }
    };
    const brandNewPin = {
      pin_id: '910000000002',
      rank_position: 2,
      title: 'Fresh Unhydrated SERP Card',
      image_url: 'https://i.pinimg.com/736x/aa/bb/cc/live.jpg',
      save_count: 180,
      repin_count: 12,
      has_explicit_saves: true,
      created_at_pinterest: null,
      visual_annotations: [],
      metadata: { is_deep_hydrated: false }
    };

    const masterCacheMap = new Map([
      ['910000000001', {
        is_hydrated: false,
        metadata: { is_deleted: true, deleted_status: 'deleted_410', deleted_at: '2026-12-20T00:00:00.000Z' }
      }]
    ]);

    await enrichSerpPinsWithPidgetsAndHybrid({
      preparedPins: [deadPin, brandNewPin],
      baselineMap: new Map(),
      baselineSnapshotDate: null,
      masterCacheMap,
      skipTopEnrich: true,
      fetchPinsBatchFromPidgetsFn: async () => { pidgetsCalls += 1; return new Map(); },
      fetchPinHybridFn: async () => { hybridCalls += 1; return { ok: true, pin: {} }; }
    });

    assert.equal(pidgetsCalls, 0, 'Option A Phase 1A must execute 0 Pidgets HTTP calls');
    assert.equal(hybridCalls, 0, 'Option A Phase 1A must execute 0 Deep-DNA PinResource HTTP calls');

    assert.deepEqual(
      [deadPin.is_deleted, deadPin.deleted_status, deadPin.save_count, deadPin.repin_count, deadPin.was_live_scraped, deadPin.is_hydrated],
      [true, 'deleted_410', null, null, false, false],
      'Cached tombstone must still propagate at 0 HTTP cost during Phase 1A'
    );
    assert.equal(brandNewPin.was_live_scraped, undefined);

    // Feed into persistSerpTransaction -> deadPin excluded from top_pin & daily_history, brandNewPin becomes top_pin
    const sql = createMockSql(() => []);
    await persistSerpTransaction(sql, {
      kid: 42,
      effectiveWorkspaceId: 2,
      keywordRow: { id: 42, keyword: 'linen curtain', top_pin_id: null },
      authPassRan: true,
      guestPassRan: false,
      skipTopEnrich: true,
      masterCacheMap,
      preparedPins: [deadPin, brandNewPin],
      hubSerpPayload: [
        { pin_id: '910000000001', rank_position: 1 },
        { pin_id: '910000000002', rank_position: 2 }
      ],
      topPin: { pinId: '910000000001', title: 'Removed Pin Title', imageUrl: deadPin.image_url },
      effectiveToken: LEASE_UUID,
      newbornCaptureEnabled: true
    });

    const wkUpdate = sql.calls.find((c) => /UPDATE workspace_keywords SET/i.test(c.sql));
    assert.ok(wkUpdate);
    assert.equal(wkUpdate.values[0], '910000000002', 'Known dead pin must NEVER leak into workspace_keywords.top_pin_id');

    const histCall = sql.calls.find((c) => /INSERT INTO keyword_serp_daily_history/i.test(c.sql));
    assert.ok(histCall);
    const histRows = histCall.values.map(unwrapJsonb).find(Array.isArray) || [];
    assert.deepEqual(
      histRows.map((r) => r.pin_id),
      ['910000000002'],
      'Known dead pin must NEVER leak into keyword_serp_daily_history'
    );

    // Interactive mode (skipTopEnrich=false) still runs Pidgets + Deep DNA normally
    const interactivePin = { pin_id: '910000000003', rank_position: 1, title: 'Interactive', metadata: {} };
    await enrichSerpPinsWithPidgetsAndHybrid({
      preparedPins: [interactivePin],
      baselineMap: new Map(),
      baselineSnapshotDate: null,
      masterCacheMap: new Map(),
      skipTopEnrich: false,
      fetchPinsBatchFromPidgetsFn: async () => {
        pidgetsCalls += 1;
        return new Map([['910000000003', { save_count: 300, has_explicit_saves: true, repin_count: 25, has_explicit_repins: true }]]);
      },
      fetchPinHybridFn: async () => {
        hybridCalls += 1;
        return { ok: true, pinResourceChecked: true, pin: { pin_id: '910000000003', created_at_pinterest: '2026-12-01T00:00:00.000Z', visual_annotations: ['Curtain'] } };
      }
    });
    assert.deepEqual([pidgetsCalls, hybridCalls, interactivePin.was_live_scraped], [1, 1, true]);
  });
});

describe('182.2 Airtight Stub Invariant, was_live_scraped-Only liveUpdatePins & Inline Newborn Skip', () => {
  it('enforces strict was_live_scraped gating, is_hydrated=FALSE/last_scraped_at=NULL on stubs, and skips inline newborn capture on skipTopEnrich=true', async () => {
    // 1. hasFreshLiveMetrics strictly checks Boolean(pin?.was_live_scraped)
    assert.equal(hasFreshLiveMetrics({ is_hydrated: true, metadata: { is_deep_hydrated: true } }), false);
    assert.equal(hasFreshLiveMetrics({ is_hydrated: true, was_live_scraped: false }), false);
    assert.equal(hasFreshLiveMetrics({ was_live_scraped: true }), true);

    // 2. buildPinsToIngestBatch under skipTopEnrich=true skips cached pins even with is_hydrated=true & metadata.is_deep_hydrated=true
    const cachedMergedPin = {
      pin_id: '920000000001',
      rank_position: 1,
      save_count: 900,
      is_hydrated: true,
      metadata: { is_deep_hydrated: true },
      image_signature: SIG_A
    };
    const brandNewStubWithCardSaves = {
      pin_id: '920000000002',
      rank_position: 2,
      save_count: 320,
      has_explicit_saves: true,
      repin_count: 15,
      created_at_pinterest: '2026-12-20T00:00:00.000Z',
      image_signature: SIG_B
    };
    const batch = buildPinsToIngestBatch({
      kid: 77,
      livePreparedPins: [cachedMergedPin, brandNewStubWithCardSaves],
      masterCacheMap: new Map([['920000000001', { is_hydrated: true, save_count: 900 }]]),
      authPassRan: true,
      skipTopEnrich: true
    });
    assert.deepEqual(batch.map((p) => p.pin_id), ['920000000002']);
    assert.deepEqual([batch[0].is_hydrated, batch[0].was_live_scraped], [false, false]);

    // 3. Direct executeUmpInsertMissingOnlyBatchSql + ingestPinsBatch(insertMissingOnly: true):
    //    SQL uses COALESCE(rb.is_hydrated, FALSE) (NEVER OR rb.save_count IS NOT NULL) and keeps is_hydrated=FALSE, last_scraped_at=NULL
    const directSql = createMockSql(() => [{ pin_id: '920000000002', is_insert: true }]);
    await executeUmpInsertMissingOnlyBatchSql(directSql, [{ pin_id: '920000000002', save_count: 320, is_hydrated: false, was_live_scraped: false }]);
    const directQuery = directSql.calls[0]?.sql || '';
    assert.match(directQuery, /COALESCE\(rb\.is_hydrated,\s*FALSE\)/i);
    assert.equal(/OR\s+rb\.save_count\s+IS\s+NOT\s+NULL/i.test(directQuery), false, 'insertMissingOnly SQL must NEVER derive is_hydrated from rb.save_count IS NOT NULL');

    const ingestSql = createMockSql(() => [{ pin_id: '920000000002', is_insert: true }]);
    await ingestPinsBatch(ingestSql, [batch[0]], { pillar: 'keyword', skipSerpUpsert: true, skipGuestPromotion: true, insertMissingOnly: true });
    const boundRows = unwrapJsonb(ingestSql.calls[0].values[0]);
    assert.equal(boundRows.length, 1);
    assert.deepEqual(
      [boundRows[0].pin_id, boundRows[0].save_count, boundRows[0].is_hydrated, boundRows[0].was_live_scraped],
      ['920000000002', 320, false, false],
      'Unhydrated SERP stub with search-card save_count must bind is_hydrated=false and was_live_scraped=false'
    );

    // 4. persistSerpTransaction with skipTopEnrich=true: 0 DO UPDATE, 0 pins_daily_metrics, 0 inline workspace_newborn_pins inserts
    const phase1aSql = createMockSql(() => []);
    await persistSerpTransaction(phase1aSql, {
      kid: 77,
      effectiveWorkspaceId: 2,
      keywordRow: { id: 77, keyword: 'oak bench', top_pin_id: null },
      authPassRan: true,
      skipTopEnrich: true,
      masterCacheMap: new Map([['920000000001', { is_hydrated: true }]]),
      preparedPins: [cachedMergedPin, brandNewStubWithCardSaves],
      hubSerpPayload: [
        { pin_id: '920000000001', rank_position: 1 },
        { pin_id: '920000000002', rank_position: 2 }
      ],
      effectiveToken: LEASE_UUID,
      newbornCaptureEnabled: true,
      newbornFolderId: 14,
      appSettings: { max_pin_age_days: 30, min_repin_count: 10, min_save_count: 0 }
    });
    const umpInserts1a = phase1aSql.calls.filter((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    assert.equal(umpInserts1a.length, 1, 'Only 1 DO NOTHING stub insert; 0 DO UPDATE for cached is_hydrated=true pin');
    assert.match(umpInserts1a[0].sql, /ON CONFLICT \(pin_id\) DO NOTHING/i);
    assert.equal(phase1aSql.calls.some((c) => /pins_daily_metrics/i.test(c.sql)), false);
    assert.equal(phase1aSql.calls.some((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql)), false, 'skipTopEnrich=true must skip inline stageSerpNewbornDualCapture');

    // 5. Interactive skipTopEnrich=false STILL runs inline stageSerpNewbornDualCapture
    const interactiveSql = createMockSql((q) => (/INSERT INTO workspace_newborn_pins/i.test(q) ? [{ pin_id: '920000000003' }] : []));
    const interRes = await persistSerpTransaction(interactiveSql, {
      kid: 77,
      effectiveWorkspaceId: 2,
      keywordRow: { id: 77, keyword: 'oak bench', top_pin_id: null },
      authPassRan: true,
      skipTopEnrich: false,
      preparedPins: [{
        pin_id: '920000000003', rank_position: 1, save_count: 500, repin_count: 2000,
        was_live_scraped: true, is_hydrated: true, created_at_pinterest: new Date(Date.now() - 5 * 86_400_000).toISOString(),
        image_signature: SIG_C
      }],
      hubSerpPayload: [{ pin_id: '920000000003', rank_position: 1 }],
      effectiveToken: LEASE_UUID,
      newbornCaptureEnabled: true,
      newbornFolderId: 14,
      appSettings: { max_pin_age_days: 30, min_repin_count: 1500, min_save_count: 0 }
    });
    assert.equal(interRes.newbornStagedCount, 1);
    assert.equal(interactiveSql.calls.some((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql)), true);
  });
});

describe('182.3 Idempotent Dual-Pass Set-Based Page-1 Newborn Catch in Stage 1 consolidate', () => {
  it('runs on BOTH Pass 1 and Pass 2 with rolling 24h UTC-midnight window, hydrated UMP, age parity, pre-dedup exclusions & deterministic ORDER BY', async () => {
    // UTC midnight rollover: Phase 1A saw pin at 23:55 UTC Day D; consolidate runs at 00:08 UTC Day D+1
    const rolloverNowIso = '2026-12-24T00:08:00.000Z';
    const rollingFixturePins = [
      { workspace_id: 2, pin_id: '930000000001', auth_last_seen_at: '2026-12-23T23:55:00.000Z', guest_last_seen_at: null },
      { workspace_id: 2, pin_id: '930000000002', auth_last_seen_at: null, guest_last_seen_at: '2026-12-24T00:02:00.000Z' },
      { workspace_id: 2, pin_id: '930000000003', auth_last_seen_at: '2026-12-22T23:55:00.000Z', guest_last_seen_at: null }
    ];
    const directSql = createMockSql((sqlText, vals) => {
      if (!/INSERT INTO workspace_newborn_pins/i.test(sqlText)) return [];
      assert.match(sqlText, /ksp\.auth_last_seen_at\s*>=\s*\$\d+::timestamptz\s*-\s*INTERVAL\s*'24 hours'[\s\S]*OR\s*ksp\.guest_last_seen_at\s*>=\s*\$\d+::timestamptz\s*-\s*INTERVAL\s*'24 hours'/i);
      const boundIso = vals.find((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v));
      const cutoffMs = Date.parse(boundIso) - 24 * 3600_000;
      return rollingFixturePins
        .filter((p) => (p.auth_last_seen_at && Date.parse(p.auth_last_seen_at) >= cutoffMs)
          || (p.guest_last_seen_at && Date.parse(p.guest_last_seen_at) >= cutoffMs))
        .map(({ workspace_id, pin_id }) => ({ workspace_id, pin_id }));
    });
    const directRes = await catchPage1NewbornPinsSqlForTest(directSql, { workspaceId: 2, folderId: 19, nowIso: rolloverNowIso });
    assert.equal(directRes.staged_count, 2, '23:55 UTC Day D & 00:02 UTC Day D+1 survive midnight rollover while >24h pin is excluded');

    const q = directSql.calls[0]?.sql || '';
    // Active Page-1 within rolling 24-hour window (NEVER exact calendar-day UTC date equality)
    assert.match(q, /ksp\.is_displaced\s*=\s*FALSE/i);
    assert.match(q, /\(ksp\.rank_position\s*<=\s*25\s+OR\s+ksp\.guest_rank_position\s*<=\s*25\)/i);
    assert.equal(/AT TIME ZONE 'UTC'\)::date/i.test(q), false, 'Must use rolling 24h window, not exact calendar-day UTC equality');
    assert.ok(directSql.calls[0].values.includes(rolloverNowIso), 'Must bind exact nowIso timestamptz');
    assert.equal(directSql.calls[0].values.includes('2026-12-24'), false, 'Must not bind calendar-day YYYY-MM-DD');

    // Default nowIso/nowMs invocation succeeds cleanly with a valid ISO timestamp
    const defaultNowSql = createMockSql(() => []);
    await catchPage1NewbornPinsSqlForTest(defaultNowSql, { workspaceId: 2 });
    assert.ok(defaultNowSql.calls[0].values.some((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)));

    // Live hydrated UMP & resolvePinVerifiedAgeDays parity (created_at_pinterest directly, NO unconditional root_age_verified=TRUE)
    assert.match(q, /ump\.pin_status\s*=\s*'live'/i);
    assert.match(q, /ump\.is_hydrated\s*=\s*TRUE/i);
    assert.match(q, /ump\.created_at_pinterest\s+IS\s+NOT\s+NULL/i);
    assert.equal(/root_age_verified\s*=\s*TRUE/i.test(q), false, 'Must match resolvePinVerifiedAgeDays without unconditionally requiring root_age_verified=TRUE');
    assert.match(q, /ws\.max_pin_age_days[\s\S]*ws\.min_repin_count[\s\S]*ws\.min_save_count/i);

    // Active Newborn campaign folder filter + active folder item
    assert.match(q, /kfi\.is_active\s*=\s*TRUE/i);
    assert.match(q, /COALESCE\(kf\.newborn_crawl_enabled,\s*TRUE\)\s*=\s*TRUE/i);
    assert.match(q, /pause_newborn/i);

    // keyword_ignored_pins AND folder-scoped campaign_dismissed_pins appear BEFORE deterministic multi-folder DISTINCT ON ORDER BY
    const ignoredIdx = q.search(/FROM\s+keyword_ignored_pins\s+kip/i);
    const dismissedIdx = q.search(/FROM\s+campaign_dismissed_pins\s+cdp[\s\S]*cdp\.workspace_id\s*=\s*kf\.workspace_id[\s\S]*cdp\.folder_id\s*=\s*kf\.id[\s\S]*cdp\.pin_id\s*=\s*ksp\.pin_id/i);
    const distinctOrderIdx = q.search(/ORDER BY\s+ksp\.workspace_id\s+ASC,\s*ksp\.pin_id\s+ASC,\s*best_rank\s+ASC,\s*kf\.id\s+ASC,\s*ksp\.keyword_id\s+ASC/i);
    assert.ok(ignoredIdx > 0 && dismissedIdx > 0 && distinctOrderIdx > dismissedIdx && distinctOrderIdx > ignoredIdx,
      'keyword_ignored_pins and folder-scoped campaign_dismissed_pins MUST run BEFORE multi-folder DISTINCT ON dedup');

    // Final insert ordered by (workspace_id, pin_id) + discarded-safe ON CONFLICT DO UPDATE
    assert.match(q, /ORDER BY\s+d\.workspace_id\s+ASC,\s*d\.pin_id\s+ASC\s+ON CONFLICT\s*\(workspace_id,\s*pin_id\)\s*DO UPDATE SET[\s\S]*WHERE\s+workspace_newborn_pins\.stage\s*<>\s*'discarded'/i);

    // End-to-end runKeywordFleetConsolidate executes Newborn Catch on BOTH Pass 1 (ENABLE_SERP_HARVEST=true) AND Pass 2 (ENABLE_SERP_HARVEST=false)
    let catchCalls = 0;
    const consSql = createMockSql((sqlText) => {
      if (/INSERT INTO workspace_newborn_pins/i.test(sqlText)) {
        catchCalls += 1;
        return catchCalls === 1
          ? [{ workspace_id: 1, pin_id: '930000000010' }]
          : [{ workspace_id: 1, pin_id: '930000000010' }, { workspace_id: 2, pin_id: '930000000011' }];
      }
      return [];
    });
    const pass1 = await runKeywordFleetConsolidate({
      sql: consSql,
      env: { MODE: 'keyword_sweep', WORKSPACE_ID: 'all', TARGET_KEYWORD: 'all', ENABLE_SERP_HARVEST: 'true', TRIGGER_SOURCE: 'overnight' }
    });
    const pass2 = await runKeywordFleetConsolidate({
      sql: consSql,
      env: { MODE: 'keyword_sweep', WORKSPACE_ID: 'all', TARGET_KEYWORD: 'all', ENABLE_SERP_HARVEST: 'false', TRIGGER_SOURCE: 'overnight' }
    });
    assert.deepEqual([catchCalls, pass1.newborn_page1_staged, pass2.newborn_page1_staged], [2, 1, 2]);

    // Fatal PG error inside Newborn Catch rethrows cleanly
    const fatalSql = createMockSql((sqlText) => {
      if (/INSERT INTO workspace_newborn_pins/i.test(sqlText)) throw makePgFatalErr('42703');
      return [];
    });
    await assert.rejects(
      () => runKeywordFleetConsolidate({ sql: fatalSql, env: { MODE: 'keyword_sweep', WORKSPACE_ID: 'all', TARGET_KEYWORD: 'all' } }),
      (err) => err?.code === '42703'
    );
  });
});

describe('182.4 Global empty_annotation_retry Aggregation Hardening (COALESCE(BOOL_OR) & FILTER) under workspace_id=all', () => {
  it('handles 0 workspaces (false), transient DB fallback (true), mixed WS1 OFF(3d)+WS2 ON(14d)->14d, all-OFF & fatal PG rethrow', async () => {
    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    const makeEmptyPin = (pinId, checkedIso) => ({
      pin_id: pinId, keyword_id: 11, rank_position: 1, is_hydrated: true, save_count: 500, repin_count: 40,
      created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: [],
      last_scraped_at: '2026-12-21T01:00:00.000Z', metadata: { deep_dna_checked_at: checkedIso }
    });
    const old22dPin = makeEmptyPin('940000000001', '2026-12-01T00:00:00.000Z');
    const age10dPin = makeEmptyPin('940000000002', '2026-12-13T06:00:00.000Z');
    const age15dPin = makeEmptyPin('940000000003', '2026-12-08T06:00:00.000Z');

    const assertHardenedGlobalSql = (q) => {
      assert.match(q, /COALESCE\(\s*BOOL_OR\([^)]+\),\s*FALSE\s*\)\s+AS\s+empty_annotation_retry_enabled/i);
      assert.match(q, /MIN\([^)]+\)\s+FILTER\s*\(\s*WHERE\s+[\w.]+\s*=\s*TRUE\s*\)/i);
      assert.match(q, /empty_annotation_retry_enabled'[\s\S]*::boolean/i);
      assert.match(q, /empty_annotation_retry_days'[\s\S]*::int/i);
    };
    const simulateGlobalRetryQuery = (workspaces) => createMockSql((q) => {
      if (!/BOOL_OR\(/i.test(q) || !/empty_annotation_retry_enabled/i.test(q)) return [];
      assertHardenedGlobalSql(q);
      const enabledRows = workspaces.filter((w) => w.enabled === true);
      return [{
        empty_annotation_retry_enabled: enabledRows.length > 0,
        empty_annotation_retry_days: enabledRows.length > 0 ? Math.min(...enabledRows.map((w) => w.days)) : null
      }];
    });

    // Case A: 0 active workspaces -> COALESCE(BOOL_OR(...), FALSE) returns { enabled: false, days: null } -> enabled: false
    const zeroWsSql = simulateGlobalRetryQuery([]);
    const zeroCfg = await resolvePhase1BEmptyAnnotationRetryConfigForTest(zeroWsSql, { workspaceId: null });
    assert.deepEqual(zeroCfg, { emptyAnnotationRetryEnabled: false, emptyAnnotationRetryDays: 7 });
    let zeroHybridCalls = 0;
    let zeroPidgetsCalls = 0;
    const zeroRes = await inspectAndFlushVelocitySlice({
      sql: zeroWsSql, pins: [old22dPin], context: { id: 11 }, sliceLabel: 'ZeroWs', workspaceId: null,
      inspectOptions: {
        nowMs, skipJitter: true,
        batchPidgetsFn: async () => { zeroPidgetsCalls += 1; return new Map([['940000000001', { pin_id: '940000000001', saves: 520, save_count: 520, repins: 42, repin_count: 42, has_explicit_saves: true, has_explicit_repins: true }]]); },
        fetchPinHybridFn: async () => { zeroHybridCalls += 1; return { ok: true, pinResourceChecked: true, pin: { pin_id: '940000000001', saves: 520, has_explicit_saves: true } }; }
      }
    });
    assert.deepEqual([zeroPidgetsCalls, zeroHybridCalls, zeroRes.enrichedCount], [1, 0, 1],
      '0 active workspaces must resolve enabled=false and keep pin on Pidgets fast lane');

    // Case B: Transient DB error -> preserves fail-open fallback enabled: true
    const transientSql = createMockSql((q) => {
      if (/BOOL_OR\(/i.test(q)) throw new Error('ECONNRESET transient timeout');
      return [];
    });
    const origWarn = console.warn;
    console.warn = () => {};
    let transientCfg;
    let transientHybridCalls = 0;
    try {
      transientCfg = await resolvePhase1BEmptyAnnotationRetryConfigForTest(transientSql, { workspaceId: null });
      await inspectAndFlushVelocitySlice({
        sql: transientSql, pins: [old22dPin], context: { id: 11 }, sliceLabel: 'TransientDb', workspaceId: null,
        inspectOptions: {
          nowMs, skipJitter: true,
          batchPidgetsFn: async () => new Map([['940000000001', { pin_id: '940000000001', saves: 520, save_count: 520, repins: 42, repin_count: 42, has_explicit_saves: true, has_explicit_repins: true }]]),
          fetchPinHybridFn: async () => { transientHybridCalls += 1; return { ok: true, pinResourceChecked: true, pin: { pin_id: '940000000001', saves: 520, has_explicit_saves: true, created_at_pinterest: '2026-10-01T00:00:00.000Z', visual_annotations: [] } }; }
        }
      });
    } finally {
      console.warn = origWarn;
    }
    assert.deepEqual(transientCfg, { emptyAnnotationRetryEnabled: true, emptyAnnotationRetryDays: 7 });
    assert.equal(transientHybridCalls, 1, 'Transient DB failure must preserve fail-open retry fallback enabled=true');

    // Case C: Mixed WS1 OFF (days=3) + WS2 ON (days=14) -> FILTER (WHERE ... = TRUE) preserves days=14 (not dragged to 3)
    const mixedSql = simulateGlobalRetryQuery([{ enabled: false, days: 3 }, { enabled: true, days: 14 }]);
    const mixedCfg = await resolvePhase1BEmptyAnnotationRetryConfigForTest(mixedSql, { workspaceId: null });
    assert.deepEqual(mixedCfg, { emptyAnnotationRetryEnabled: true, emptyAnnotationRetryDays: 14 });
    const mixedRetriedPins = [];
    await inspectAndFlushVelocitySlice({
      sql: mixedSql, pins: [age10dPin, age15dPin], context: { id: 11 }, sliceLabel: 'MixedWs', workspaceId: null,
      inspectOptions: {
        nowMs, skipJitter: true,
        batchPidgetsFn: async (ids) => new Map(ids.map((id) => [id, { pin_id: id, saves: 520, save_count: 520, repins: 42, repin_count: 42, has_explicit_saves: true, has_explicit_repins: true }])),
        fetchPinHybridFn: async (pinId) => {
          mixedRetriedPins.push(pinId);
          return { ok: true, pinResourceChecked: true, pin: { pin_id: pinId, saves: 520, has_explicit_saves: true, repins: 42, has_explicit_repins: true, created_at_pinterest: '2026-10-01T00:00:00.000Z', visual_annotations: [] } };
        }
      }
    });
    assert.deepEqual(mixedRetriedPins, ['940000000003'], 'WS1 disabled (3d) must NOT drag WS2 (14d) down: 10d pin skips retry, 15d pin retries');

    // Case D: All workspaces OFF -> enabled=false; fatal PG error (42703) rethrows cleanly
    const allOffSql = simulateGlobalRetryQuery([{ enabled: false, days: 3 }, { enabled: false, days: 14 }]);
    assert.equal((await resolvePhase1BEmptyAnnotationRetryConfigForTest(allOffSql, { workspaceId: null })).emptyAnnotationRetryEnabled, false);
    const fatalSql = createMockSql((q) => {
      if (/BOOL_OR\(/i.test(q)) throw makePgFatalErr('42703');
      return [];
    });
    await assert.rejects(
      () => inspectAndFlushVelocitySlice({ sql: fatalSql, pins: [old22dPin], context: { id: 11 }, sliceLabel: 'FatalGlobal', workspaceId: null }),
      (err) => err?.code === '42703'
    );
  });
});
