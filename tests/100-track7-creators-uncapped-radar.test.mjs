/**
 * tests/100-track7-creators-uncapped-radar.test.mjs
 *
 * Track 7 Verification Suite (< 460 LOC, zero node:fs reads):
 * 1. 3-Case Uncapped > 10,000,001 State Machine (Case A clamp preservation + peak break/reset
 *    on genuine sub-10M drops, Case B sub-10M drop, Case C fresh > 10M+1 uncapped growth).
 * 2. All creator SQL upsert/batch-update loophole closures + healCreatorCeilings + MAX_CREATOR_METRICS_SHARDS = 20.
 * 3. Shared pae-formatters.js exact clamp sentinel vs 60.2M formatting & zero "At 10M+ cap".
 * 4. 8-column Creators Radar (Last Pin UTC + Total Boards sort/CSV, clean Creator cell, vertical Domain + Verified SVG,
 *    3-icon SVG Actions, signed emerald/rose deltas without "24h"), Profile Studio, and < 300 KiB 35-campaign SSR.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  PINTEREST_CLAMP_VALUE,
  PINTEREST_CEILING_VALUE,
  isPinterestClampSentinel,
  parseCleanMetric,
  normalizeCeilingMetric,
  sanitizeCeilingDelta,
  sanitizeStoredCeilingDelta
} from '../src/core/pinterest/pin-metrics.mjs';
import { computeCompetitorProfileMetrics } from '../src/modules/creators/competitors-profile-sync-helpers.mjs';
import { trackCompetitor, syncCompetitorProfile } from '../src/modules/creators/competitors-profile-sync.mjs';
import { persistCompetitorSyncArtifacts } from '../src/modules/creators/competitors-sync-persist.mjs';
import { listCompetitors } from '../src/modules/creators/competitors-crud.mjs';
import { createCreatorsCsvReadable } from '../src/modules/creators/competitors-crud-helpers.mjs';
import { buildCreatorDetailResponse } from '../src/modules/creators/creator-detail-helpers.mjs';
import {
  MAX_CREATOR_METRICS_SHARDS,
  computeCreatorMetricsShardCount,
  loadDueCreatorMetricsTargets,
  buildCreatorProfileMetricRecord,
  upsertCreatorProfileMetricsBatch
} from '../scripts/lib/creator-profile-metrics-queries.mjs';
import { flushCreatorProfilesChunk } from '../scripts/lib/creator-velocity-context.mjs';
import { runPhase1ABatchPulse } from '../scripts/lib/creator-velocity-phase1a.mjs';
import { healCreatorCeilings } from '../scripts/lib/creator-fleet-helpers.mjs';
import { requestContextStorage } from '../src/http/security-and-response.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getDashboardHtml } from '../src/ui/dashboard/index.mjs';
import { inspectBundleAstHygiene } from './helpers/phase4c-bundle-hygiene-audit.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

describe('100.1 Track 7 — 3-Case Uncapped > 10,000,001 State Machine & Peak-Break Healing', () => {
  it('enforces exact {10,000,000, 10,000,001, "10M+"} clamp detection, Case A/B/C transitions, and peak break on sub-10M drops', () => {
    assert.equal(PINTEREST_CLAMP_VALUE, 10_000_000);
    assert.equal(PINTEREST_CEILING_VALUE, 10_000_001);

    // Exact sentinel detection ONLY on 10,000,000 / 10,000,001 / "10M+"
    for (const s of [10_000_000, 10_000_001, '10000000', '10000001', '10M+', '10.0m+', '10,000,000+']) {
      assert.equal(isPinterestClampSentinel(s), true, `Expected sentinel for ${s}`);
    }
    for (const v of [0, 9_200_000, 9_999_999, 10_000_002, 10_227_249, 17_400_000, 33_057_918, 60_154_441, null, '']) {
      assert.equal(isPinterestClampSentinel(v), false, `Expected non-sentinel for ${v}`);
    }

    // parseCleanMetric normalizes exact clamp sentinels to 10,000,001 while preserving Case B & Case C
    assert.equal(parseCleanMetric(10_000_000, 0, { preserveCeiling: true, cap: 0 }), 10_000_001);
    assert.equal(parseCleanMetric(10_000_001, 0, { preserveCeiling: true, cap: 0 }), 10_000_001);
    assert.equal(parseCleanMetric('10M+', 0, { preserveCeiling: true, cap: 0 }), 10_000_001);
    assert.equal(parseCleanMetric(9_200_000, 0, { preserveCeiling: true, cap: 0 }), 9_200_000);
    assert.equal(parseCleanMetric(60_154_441, 0, { preserveCeiling: true, cap: 0 }), 60_154_441);

    // Case A: Clamp preserves stored > 10,000,001 with 0 delta; stores 10,000,001 when stored <= 10,000,001
    assert.equal(normalizeCeilingMetric(10_000_000, 33_057_918), 33_057_918);
    assert.equal(normalizeCeilingMetric(10_000_001, 60_154_441), 60_154_441);
    assert.equal(normalizeCeilingMetric('10M+', 10_227_249), 10_227_249);
    assert.equal(normalizeCeilingMetric(10_000_000, 8_500_000), 10_000_001);
    assert.equal(normalizeCeilingMetric(10_000_001, 10_000_001, 15_000_000), 15_000_000);
    assert.equal(sanitizeCeilingDelta(33_057_918, 31_158_199, 10_000_000), 0);
    assert.equal(sanitizeCeilingDelta(33_057_918, 31_158_199, 10_000_001), 0);
    assert.equal(sanitizeStoredCeilingDelta(10_000_000, 500_000), 0);
    assert.equal(sanitizeStoredCeilingDelta(10_500_000, 500_000), 0);

    // Case A peak-break: encountering a genuine sub-10M drop breaks newest->oldest walk immediately
    assert.equal(normalizeCeilingMetric(10_000_001, 9_200_000, 15_000_000), 10_000_001);
    assert.equal(normalizeCeilingMetric(10_000_000, 10_000_001, 9_200_000, 33_057_918), 10_000_001);
    assert.equal(normalizeCeilingMetric(0, 10_000_001, 9_200_000, 15_000_000), 10_000_001);

    // Case B: Genuine sub-10M drop updates immediately; true negative delta vs uncapped baseline, 0 vs clamp baseline
    assert.equal(normalizeCeilingMetric(9_200_000, 15_000_000), 9_200_000);
    assert.equal(sanitizeCeilingDelta(9_200_000, 15_000_000, 9_200_000), -5_800_000);
    assert.equal(sanitizeCeilingDelta(9_200_000, 10_000_001, 9_200_000), 0);
    assert.equal(sanitizeCeilingDelta(9_200_000, 10_000_000, 9_200_000), 0);
    assert.equal(sanitizeStoredCeilingDelta(9_200_000, -5_800_000), -5_800_000);

    // Case C: Fresh uncapped > 10,000,001 persists and computes real signed delta
    assert.equal(normalizeCeilingMetric(33_057_918, 31_158_199), 33_057_918);
    assert.equal(sanitizeCeilingDelta(33_057_918, 31_158_199, 33_057_918), 1_899_719);
    assert.equal(sanitizeStoredCeilingDelta(33_057_918, 1_899_719), 1_899_719);

    // computeCompetitorProfileMetrics & buildCreatorProfileMetricRecord parity across A / B / C + peak break
    const caseAClamp = computeCompetitorProfileMetrics({
      res: { monthly_reach: 10_000_000, profile_views: 10_000_001, total_pins: 900, total_boards: 20 },
      rawReach: 10_000_000, rawViews: 10_000_001,
      existingProfile: { monthly_reach: 60_154_441, profile_views: 33_057_918 },
      cleanUsername: 'mega_brand',
      prior24h: { monthly_reach: 58_000_000, profile_views: 31_158_199, total_pins: 890, total_boards: 20 },
      baseline7d: { monthly_reach: 55_000_000, profile_views: 29_000_000, total_pins: 850, total_boards: 20 }
    });
    assert.deepEqual([caseAClamp.monthlyReach, caseAClamp.profileViews, caseAClamp.deltaReach24h, caseAClamp.deltaViews24h], [60_154_441, 33_057_918, 0, 0]);

    const peakBreakRec = buildCreatorProfileMetricRecord(
      { username: 'dropped_brand', monthly_reach: 9_200_000, profile_views: 9_100_000 },
      { monthly_reach: 10_000_000, profile_views: 10_000_001, total_pins: 400, total_boards: 12 },
      { prior24h: { monthly_reach: 9_200_000, profile_views: 9_100_000 }, baseline7d: { monthly_reach: 15_000_000, profile_views: 18_000_000 } }
    );
    assert.equal(peakBreakRec.ceilingSuppressed, true);
    assert.deepEqual([peakBreakRec.record.monthly_reach, peakBreakRec.record.profile_views, peakBreakRec.record.delta_reach_24h], [10_000_001, 10_000_001, 0]);

    // buildCreatorDetailResponse monotonic snapshot healing: peak break on genuine sub-10M drop + at_reach_cap = false on >10M+1
    const dropDetail = buildCreatorDetailResponse({
      profile: { id: 1, username: 'drop_curve', monthly_reach: 10_000_000, profile_views: 10_000_001, total_pins: 100, total_boards: 8 },
      effectiveFullSweep: false, effectiveIsPaused: false, effectiveWatchlistMode: 'metrics_only',
      resolvedPrimaryDomain: '', isOfficialDomainWatchlisted: false, hasOfficialDomainDossier: false,
      domains: [], linklessSummary: { pin_count: 0, share_pct: 0 }, domainEcosystem: {}, rawBoards: [], aggStats: {},
      snapshots: [
        { id: 1, competitor_id: 1, monthly_reach: 15_000_000, profile_views: 20_000_000, total_pins: 90, total_boards: 8, recorded_date: '2026-12-01' },
        { id: 2, competitor_id: 1, monthly_reach: 9_200_000, profile_views: 9_500_000, total_pins: 95, total_boards: 8, recorded_date: '2026-12-02' },
        { id: 3, competitor_id: 1, monthly_reach: 10_000_000, profile_views: 10_000_001, total_pins: 100, total_boards: 8, recorded_date: '2026-12-03' }
      ]
    });
    assert.equal(dropDetail.snapshots[2].monthly_reach, 10_000_001, 'Sub-10M drop must reset peak so clamp day never resurrects 15M');
    assert.equal(dropDetail.profile.monthly_reach, 10_000_001, 'Profile clamp after sub-10M drop must stay 10,000,001');
    assert.equal(dropDetail.at_reach_cap, true);
    assert.equal(dropDetail.deltas.reach.change, 0);

    const uncappedDetail = buildCreatorDetailResponse({
      profile: { id: 2, username: 'uncapped_giant', monthly_reach: 33_057_918, delta_reach_24h: 1_899_719, profile_views: 60_154_441, delta_views_24h: 2_500_000, total_pins: 500, total_boards: 22 },
      effectiveFullSweep: false, effectiveIsPaused: false, effectiveWatchlistMode: 'metrics_only',
      resolvedPrimaryDomain: '', isOfficialDomainWatchlisted: false, hasOfficialDomainDossier: false,
      domains: [], linklessSummary: { pin_count: 0, share_pct: 0 }, domainEcosystem: {}, rawBoards: [], aggStats: {},
      snapshots: [
        { id: 10, competitor_id: 2, monthly_reach: 31_158_199, profile_views: 57_654_441, total_pins: 490, total_boards: 22, recorded_date: '2026-12-09' },
        { id: 11, competitor_id: 2, monthly_reach: 33_057_918, profile_views: 60_154_441, total_pins: 500, total_boards: 22, recorded_date: '2026-12-10' }
      ]
    });
    assert.deepEqual([uncappedDetail.at_reach_cap, uncappedDetail.at_views_cap], [false, false]);
    assert.deepEqual([uncappedDetail.profile.delta_reach_24h, uncappedDetail.deltas.reach.change, uncappedDetail.deltas.views.change], [1_899_719, 1_899_719, 2_500_000]);
  });
});

describe('100.2 Track 7 — All 6+ SQL Upsert/Batch-Update Loophole Closures & MAX_CREATOR_METRICS_SHARDS = 20', () => {
  it('scales MAX_CREATOR_METRICS_SHARDS to 20 and closes clamp loopholes across all SQL upserts, batch updates, heal & sort paths', async () => {
    // 1. MAX_CREATOR_METRICS_SHARDS = 20 direct 1..20 shard saturation & clamping
    assert.equal(MAX_CREATOR_METRICS_SHARDS, 20);
    assert.deepEqual(
      [0, -5, Number.NaN, null, undefined, 0.9].map((n) => computeCreatorMetricsShardCount(n)),
      [0, 0, 0, 0, 0, 0]
    );
    assert.deepEqual(
      [1, 15, 200, 201, 400, 601, 2000, 3000].map((n) => computeCreatorMetricsShardCount(n)),
      [1, 1, 1, 2, 2, 4, 10, 15]
    );
    assert.deepEqual(
      [3000, 4000, 5757, 10000].map((n) => computeCreatorMetricsShardCount(n)),
      [15, 20, 20, 20]
    );
    assert.equal(computeCreatorMetricsShardCount(3000, { triggerSource: 'fanout' }), 6);

    const shardSql = createMockSql(() => []);
    await loadDueCreatorMetricsTargets(shardSql, { workspaceId: 1, workerIndex: 19, workerTotal: 20 });
    assert.equal(shardSql.calls[0].values.includes(20), true, 'Shard query must support workerTotal = 20');
    assert.equal(shardSql.calls[0].values.includes(19), true, 'Shard query must support workerIndex = 19');

    const assertDualClampGuard = (sqlText, vals, label) => {
      assert.match(sqlText, /IN\s*\(\$\d+,\s*\$\d+\)[\s\S]*>\s*\$\d+/i, `${label} must guard exact {10M, 10M+1} while preserving > 10M+1`);
      assert.equal(vals.includes(10_000_000), true, `${label} must bind 10,000,000 clamp sentinel`);
      assert.equal(vals.includes(10_000_001), true, `${label} must bind 10,000,001 clamp sentinel`);
    };

    // 2. SQL Path #1: trackCompetitor (competitors-profile-sync.mjs -> competitors-profile-upsert-sql.mjs)
    const trackSql = createMockSql((q) => {
      if (/SELECT id, profile_status, monthly_reach/i.test(q)) return [{ id: 10, monthly_reach: 33_057_918, profile_views: 60_154_441 }];
      if (/INSERT INTO competitor_profiles/i.test(q)) return [{ id: 10, username: 'giant_track', monthly_reach: 33_057_918, profile_views: 60_154_441 }];
      return [];
    });
    await trackCompetitor(trackSql, { username: 'giant_track', monthly_reach: 10_000_000, profile_views: 10_000_001, is_synced: true, workspaceId: 1, folderId: 5 });
    const trackUpsert = trackSql.calls.find((c) => /INSERT INTO competitor_profiles/i.test(c.sql));
    assertDualClampGuard(trackUpsert.sql, trackUpsert.values, 'trackCompetitor upsert');
    assert.equal(trackUpsert.values.includes(33_057_918), true, 'trackCompetitor must preserve stored >10M reach when incoming is 10,000,000');

    // 3. SQL Path #2 & #3: syncCompetitorProfile + persistCompetitorSyncArtifacts
    const syncSql = createMockSql((q) => {
      if (/SELECT id,[\s\S]*FROM competitor_profiles/i.test(q)) return [{ id: 11, username: 'giant_sync', monthly_reach: 33_057_918, profile_views: 60_154_441, metadata: {} }];
      if (/INSERT INTO competitor_profiles/i.test(q)) return [{ id: 11, username: 'giant_sync', monthly_reach: 33_057_918, profile_views: 60_154_441, follower_count: 1000, total_pins: 50, total_boards: 5 }];
      return [];
    });
    await syncCompetitorProfile(syncSql, 'giant_sync', '', {
      pulseOnly: true, skipBoardsMetadata: true,
      fetchUserResource: async () => ({ ok: true, monthly_reach: 10_000_000, profile_views: 10_000_001, total_pins: 50, total_boards: 5 })
    });
    const syncProfileUpsert = syncSql.calls.find((c) => /INSERT INTO competitor_profiles/i.test(c.sql));
    const syncSnapUpsert = syncSql.calls.find((c) => /INSERT INTO competitor_history_snapshots/i.test(c.sql));
    assertDualClampGuard(syncProfileUpsert.sql, syncProfileUpsert.values, 'syncCompetitorProfile upsert');
    assertDualClampGuard(syncSnapUpsert.sql, syncSnapUpsert.values, 'persistCompetitorSyncArtifacts snapshot upsert');

    const directPersistSql = createMockSql(() => []);
    await persistCompetitorSyncArtifacts(directPersistSql, { updated: { id: 11, monthly_reach: 10_000_000, profile_views: 10_000_001 }, isPulseOnly: true });
    assertDualClampGuard(directPersistSql.calls[0].sql, directPersistSql.calls[0].values, 'direct persistCompetitorSyncArtifacts');

    // 4. SQL Path #4 & #5: upsertCreatorProfileMetricsBatch (profiles + snapshots)
    const batchSql = createMockSql((q) => (/INSERT INTO competitor_profiles/i.test(q) ? [{ id: 12, username: 'batch_giant', monthly_reach: 33_057_918, profile_views: 60_154_441, follower_count: 1000, total_pins: 100, total_boards: 12 }] : []));
    await upsertCreatorProfileMetricsBatch(batchSql, [{
      username: 'batch_giant', display_name: 'Batch Giant', monthly_reach: 10_000_000, delta_reach_24h: 0, reach_delta_7d: 0,
      profile_views: 10_000_001, delta_views_24h: 0, views_delta_7d: 0, total_pins: 100, delta_pins_24h: 0, pins_delta_7d: 0,
      total_boards: 12, delta_boards_24h: 0, boards_delta_7d: 0, follower_count: 1000, following_count: 50, profile_status: 'active', meta_update: {}, snap_meta: {}
    }]);
    const batchProfCall = batchSql.calls.find((c) => /INSERT INTO competitor_profiles/i.test(c.sql));
    const batchSnapCall = batchSql.calls.find((c) => /INSERT INTO competitor_history_snapshots/i.test(c.sql));
    assertDualClampGuard(batchProfCall.sql, batchProfCall.values, 'upsertCreatorProfileMetricsBatch profiles');
    assertDualClampGuard(batchSnapCall.sql, batchSnapCall.values, 'upsertCreatorProfileMetricsBatch snapshots');

    // 5. SQL Path #6 & #7: flushCreatorProfilesChunk & runPhase1ACreatorPulse
    const velCtxSql = createMockSql(() => []);
    await flushCreatorProfilesChunk(velCtxSql, [{
      competitor_id: 13, display_name: 'Vel Giant', monthly_reach: 10_000_000, delta_reach_24h: 0, reach_delta_7d: 0,
      profile_views: 10_000_001, delta_views_24h: 0, views_delta_7d: 0, total_pins: 200, delta_pins_24h: 0, pins_delta_7d: 0,
      total_boards: 18, delta_boards_24h: 0, boards_delta_7d: 0, follower_count: 5000, following_count: 10, profile_status: 'active', meta_update: {}
    }]);
    assertDualClampGuard(velCtxSql.calls[0].sql, velCtxSql.calls[0].values, 'flushCreatorProfilesChunk');

    const p1aSql = createMockSql(() => []);
    await runPhase1ABatchPulse(
      p1aSql,
      [{ id: 13, username: 'vel_giant', monthly_reach: 33_057_918, profile_views: 60_154_441 }],
      {
        fetchUserResourceFn: async () => ({ ok: true, monthly_reach: 10_000_000, profile_views: 10_000_001, total_pins: 200, total_boards: 18 }),
        flushProfilesFn: async () => {},
        syncBoardsMetadata: false,
        skipJitter: true
      }
    );
    const p1aSnapCall = p1aSql.calls.find((c) => /INSERT INTO competitor_history_snapshots/i.test(c.sql));
    assertDualClampGuard(p1aSnapCall.sql, p1aSnapCall.values, 'runPhase1ACreatorPulse snapshot upsert');

    // 6. healCreatorCeilings + listCompetitors uncapped >10M delta unlock & boards_desc server sort
    const healSql = createMockSql(() => []);
    await healCreatorCeilings(healSql, { includeSnapshots: true });
    assert.match(healSql.calls[1].sql, /NOT EXISTS[\s\S]*chs_drop\.recorded_date > chs\.recorded_date[\s\S]*chs_drop\.monthly_reach < \$/i);

    const listSql = createMockSql((q) => {
      if (/FROM competitor_profiles cp/i.test(q)) {
        return [
          { id: 21, username: 'mega_33m', display_name: 'Mega 33M', monthly_reach: 33_057_918, delta_reach_24h: 1_899_719, reach_delta_7d: 3_000_000, profile_views: 60_154_441, delta_views_24h: -101_205, views_delta_7d: 500_000, total_pins: 900, total_boards: 42, last_pin_at: '2026-12-18T11:20:00.000Z', metadata: { domain_verified: true, secret_raw: 1 } },
          { id: 22, username: 'clamped_10m', display_name: 'Clamped', monthly_reach: 10_000_000, delta_reach_24h: 500_000, reach_delta_7d: 800_000, profile_views: 10_000_001, delta_views_24h: 200_000, views_delta_7d: 300_000, total_pins: 400, total_boards: 9, profile_status: 'removed_404', deleted_at: '2026-12-10T00:00:00.000Z', last_pin_at: null, metadata: { http_status: 404 } }
        ];
      }
      return [];
    });
    const rows = await listCompetitors(listSql, { workspaceId: 1 });
    const mega = rows.find((r) => r.username === 'mega_33m');
    const clamped = rows.find((r) => r.username === 'clamped_10m');
    assert.deepEqual([mega.at_reach_cap, mega.at_views_cap, mega.delta_reach_24h, mega.delta_views_24h], [false, false, 1_899_719, -101_205]);
    assert.deepEqual([clamped.at_reach_cap, clamped.at_views_cap, clamped.delta_reach_24h, clamped.delta_views_24h], [true, true, 0, 0]);
    assert.deepEqual([mega.competitor_id, mega.has_creator_studio, mega.is_removed_404, mega.last_pin_at, 'metadata' in mega], [21, true, false, '2026-12-18T11:20:00.000Z', false]);
    assert.deepEqual([clamped.competitor_id, clamped.has_creator_studio, clamped.is_removed_404, clamped.removed_at, 'metadata' in clamped], [22, false, true, '2026-12-10T00:00:00.000Z', false]);
    assert.equal(listSql.calls.some((c) => /metadata->>'is_personal_account'/i.test(c.sql)), false);

    // 7. Personal churn integrity (app layer): 3-strike gate (Strike 1 non-destructive; Strike 3 sets deleted_at=NULL + unlinks campaigns); promotion gated on hasSyncedTelemetry + monotonic GREATEST(last_pin_at)
    const persRes = { ok: true, account_type: 'personal', monthly_reach: 0, profile_views: 0, total_pins: 25 };
    const strike1Sql = createMockSql((q) => (/FROM competitor_profiles/i.test(q) ? [{ id: 88, username: 'churn_user', profile_status: 'active', dead_strike_count: 0, dead_strike_last_date: null, is_new_utc_day: true, effective_strike_count: 1, monthly_reach: 50000, profile_views: 90000, metadata: {} }] : []));
    const s1Res = await syncCompetitorProfile(strike1Sql, 'churn_user', '', { workspaceId: 1, fetchUserResource: async () => persRes });
    assert.deepEqual([s1Res.strike_recorded, s1Res.is_personal_account, s1Res.reason, strike1Sql.calls.some((c) => /DELETE FROM folder_competitor_items|INSERT INTO trends_cache/i.test(c.sql))], [true, false, 'DEAD_STRIKE_RECORDED', false]);
    const churnSql = createMockSql((q) => (/FROM competitor_profiles/i.test(q) ? [{ id: 88, username: 'churn_user', profile_status: 'active', dead_strike_count: 2, dead_strike_last_date: '2026-01-01', is_new_utc_day: true, effective_strike_count: 3, monthly_reach: 50000, profile_views: 90000, metadata: {} }] : (/DELETE FROM folder_competitor_items/i.test(q) ? [{ churned_count: 1, churned_ids: [88], unlinked_count: 1 }] : [])));
    const s3Res = await syncCompetitorProfile(churnSql, 'churn_user', '', { workspaceId: 1, fetchUserResource: async () => persRes });
    const demoteCall = churnSql.calls.find((c) => /DELETE FROM folder_competitor_items/i.test(c.sql));
    assert.ok(s3Res.is_personal_account && demoteCall && /SET profile_status = 'personal',\s*deleted_at = NULL/i.test(demoteCall.sql) && !/metadata\s*=/i.test(demoteCall.sql));
    const promoSql = createMockSql((q) => (/INSERT INTO competitor_profiles/i.test(q) ? [{ id: 88, username: 'churn_user', profile_status: 'active', last_pin_at: '2025-12-19T08:00:00.000Z' }] : []));
    await trackCompetitor(promoSql, { username: 'churn_user', fetchLive: true, fetchUserResource: async () => ({ ok: true, account_type: 'business', is_partner: true, monthly_reach: 55000, profile_views: 110000, last_pin_save_time: '2025-12-19T08:00:00.000Z' }) });
    const promoUpsert = promoSql.calls.find((c) => /INSERT INTO competitor_profiles/i.test(c.sql));
    assert.ok(promoUpsert.values.includes('2025-12-19T08:00:00.000Z'));
    assert.match(promoUpsert.sql, /WHEN competitor_profiles\.profile_status = 'personal' AND \$\d+ THEN 'active'/i);
    assert.match(promoUpsert.sql, /GREATEST\(competitor_profiles\.last_pin_at,\s*EXCLUDED\.last_pin_at\)/i);
    assert.match(promoUpsert.sql, /competitor_profiles\.profile_status IN \('removed_404',\s*'personal'\)/i);

    const app = makeTestApp({ sql: listSql });
    try {
      listSql.calls.length = 0;
      const res = await app.inject({ method: 'GET', url: '/api/creators?sort=boards_desc&refresh=true', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
      assert.equal(res.statusCode, 200);
      assert.ok(listSql.calls.some((c) => /ORDER BY total_boards DESC NULLS LAST/i.test(c.sql)), 'GET /api/creators?sort=boards_desc must emit server-side total_boards DESC sort');
      listSql.calls.length = 0;
      const lpRes = await app.inject({ method: 'GET', url: '/api/creators?sort=last_pin_desc&refresh=true', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
      assert.equal(lpRes.statusCode, 200);
      assert.ok(listSql.calls.some((c) => /ORDER BY cp\.last_pin_at DESC NULLS LAST,\s*cp\.monthly_reach DESC NULLS LAST/i.test(c.sql)));
    } finally {
      await app.close();
    }
  });
});

describe('100.3 Track 7 — Shared Formatters, 8-Column Creators Radar UI, Profile Studio & < 300 KiB SSR', () => {
  it('verifies pae-formatters.js, 8-column Creators Radar, Last Pin UTC + Total Boards sort/CSV, clean cells, 3-icon SVG actions & 35-campaign SSR budget', async () => {
    const dashHtml = getDashboardHtml();
    const dashFolderHtml = getDashboardHtml('42');
    const dashCode = getClientJsAsset('dashboard').code;

    // 1. 35-campaign SSR stress budget strictly < 300 KiB
    const folders35 = Array.from({ length: 35 }, (_, i) => ({
      id: i + 1, name: `Seasonal Campaign Folder Number ${i + 1}`, keyword_count: 25, creator_count: 14, discovered_creator_count: 14
    }));
    const stressHtml = await requestContextStorage.run(
      { workspaceId: 1, csrfToken: 'csrf-track7-stress', ssrBootstrap: { folders: { folders: folders35 } } },
      () => getDashboardHtml()
    );
    const stressBytes = Buffer.byteLength(stressHtml, 'utf8');
    assert.ok(stressBytes < 300 * 1024, `35-campaign Creators Radar SSR HTML (${(stressBytes / 1024).toFixed(2)} KiB) must stay strictly < 300 KiB`);

    // 2. Zero "At 10M+ cap" / "At 10M+ public cap", zero raw Unicode emojis, zero AST defects
    for (const [label, txt] of [['dashboard SSR', dashHtml], ['folder dashboard SSR', dashFolderHtml], ['dashboard bundle', dashCode], ['pae-shell', PAE_SHELL_TEXT]]) {
      assert.equal(/At 10M\+/i.test(txt), false, `[${label}] must contain zero "At 10M+ cap" strings`);
    }
    assert.equal(EMOJI_RE.test(dashHtml), false, 'Creators Radar SSR HTML must contain zero raw Unicode emojis');
    const astCheck = inspectBundleAstHygiene(dashCode, 'dashboard-track7');
    assert.deepEqual(astCheck.duplicateKeys, []);
    assert.deepEqual(astCheck.eatenRegexes, []);

    // 3. Required SSR landmarks preserved + Creator identity cell stripped of SERP Discovered & per-row campaign/watchlist chips
    for (const landmark of ['Creators Radar', 'All Creators', '24h Surges', 'Watchlisted', 'All Campaigns', 'Removed · 404']) {
      assert.ok(dashHtml.includes(landmark), `SSR must preserve required landmark: ${landmark}`);
    }
    assert.equal(dashHtml.includes('SERP Discovered'), false, 'Creator identity cell must strip SERP Discovered chip');
    assert.equal(dashHtml.includes('c.campaigns.slice'), false, 'Creator identity cell must strip per-row campaign name chips');
    assert.equal(dashHtml.includes("formatDelta(folderCompetitorTotals?.delta_24h, ' 24h')"), false, 'Campaign summary bar must strip 24h suffix from delta');
    assert.equal(dashHtml.includes("formatDelta(c.delta_reach_24h, ' 24h')"), false, 'Ledger audience delta must strip 24h suffix');
    assert.equal(dashHtml.includes("formatDelta(c.delta_views_24h, ' 24h')"), false, 'Ledger impressions delta must strip 24h suffix');
    assert.ok(dashHtml.includes('formatDelta(c.delta_reach_24h ?? c.delta_24h ?? 0)'), 'Ledger audience delta must render signed delta without 24h');
    assert.ok(dashHtml.includes('formatDelta(c.delta_views_24h ?? 0)'), 'Ledger impressions delta must render signed delta without 24h');
    assert.ok(dashHtml.includes('formatDelta(activeCreator.delta_reach_24h ?? activeCreatorDetail?.deltas?.reach?.change ?? 0)'), 'Profile bento audience delta must render signed delta without 24h');
    assert.ok(dashHtml.includes('formatDelta(activeCreator.delta_views_24h ?? activeCreatorDetail?.deltas?.views?.change ?? 0)'), 'Profile bento impressions delta must render signed delta without 24h');

    // 4. Exact 8-column Creators Radar table + Last Pin UTC & Total Boards sort + vertical Domain/Verified SVG + 3-icon SVG Actions
    const ledgerTableMatch = dashHtml.match(/<thead><tr[^>]*>([\s\S]*?)<\/tr><\/thead>/);
    assert.ok(ledgerTableMatch, 'Expected Creators Radar ledger <thead>');
    const thLabels = [...ledgerTableMatch[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((m) => m[1].replace(/<[^>]+>/g, '').trim());
    assert.deepEqual(thLabels, ['Creator', 'Total audience', 'Impressions', 'Total Pins', 'Total Boards', 'Last Pin', 'Domain', 'Actions']);
    assert.ok(dashHtml.includes('value="boards_desc">Total Boards') && dashHtml.includes('value="last_pin_desc">Last Pin'), 'Sort dropdown must include Total Boards ↓ & Last Pin ↓');
    assert.ok(dashHtml.includes('formatUtcDateTime(c.last_pin_at)') && dashHtml.includes('formatUtcDateTime(activeCreatorMeta.last_pin_at)'));
    assert.equal(dashHtml.includes('formatLocaleDate(activeCreatorMeta.last_pin_at)'), false);
    assert.ok(dashHtml.includes('flex flex-col items-start gap-1'), 'Domain column must stack domain link and Verified badge vertically');
    assert.ok(dashHtml.includes('<polyline points="20 6 9 17 4 12"></polyline>'), 'Verified badge must render inline checkmark SVG');
    assert.ok(dashHtml.includes('M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z'), 'Actions column must render inline Eye SVG for Quick Peek 50');
    assert.ok(dashHtml.includes('m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z'), 'Actions column must render inline Bookmark SVG for Watchlist');
    assert.ok(dashHtml.includes('hover:bg-rose-50') && dashHtml.includes('dark:hover:bg-rose-950/60'), 'Trash action button must carry explicit light & dark rose hover utilities');
    assert.ok(dashHtml.includes('text-rose-600 dark:text-rose-400'), 'Negative deltas must use rose red styling instead of muted gray');

    // 5. Live VM verification: formatters, server boards_desc/last_pin_desc sort, streaming CSV export, Watchlist toggle, snapshot net-change, Alpine bindings
    const wlRequests = [];
    const reqUrls = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: dashCode,
      factoryExpr: 'dashboardApp()',
      pathname: '/creators',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        reqUrls.push(u);
        if (u.startsWith('/api/watchlist')) {
          wlRequests.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : null });
          return new Response(JSON.stringify({ success: true, item: { id: 71, entity_key: 'giant_60m', sweep_mode: 'metrics_only', is_paused: false } }), {
            status: 200, headers: { 'content-type': 'application/json' }
          });
        }
        if (u.includes('format=csv')) {
          return new Response('Creator,Total audience,24h Gain,Impressions,24h Delta,Total Pins,Total Boards,Last Pin (UTC),Domain\n@giant_60m,60154441,532571,33057918,-101205,1800,88,—,giant.example.com\n', {
            status: 200, headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="creators_radar_2026-12-24.csv"' }
          });
        }
        return new Response(JSON.stringify({ success: true, competitors: [], total: 0, page: 1, limit: 10, total_pages: 1 }), {
          status: 200, headers: { 'content-type': 'application/json' }
        });
      }
    });
    const F = rig.win.PAEFormatters;
    const app = rig.appInstance;

    // Shared browser formatters (Creators Radar, Watchlist, Cmd+K parity)
    assert.equal(F.formatCeilingMetric(10_000_000), '10M+');
    assert.equal(F.formatCeilingMetric(10_000_001), '10M+');
    assert.equal(F.formatCeilingMetric('10M+'), '10M+');
    assert.equal(F.formatCeilingMetric(60_154_441), '60,154,441');
    assert.equal(F.formatCeilingMetric(60_154_441, { compact: true }), '60.2M');
    assert.equal(F.fmtNum(60_154_441), '60.2M');
    assert.equal(F.fmtNum(33_057_918), '33.1M');
    assert.equal(F.isAtMetricCap(10_000_000), true);
    assert.equal(F.isAtMetricCap(10_000_001), true);
    assert.equal(F.isAtMetricCap(60_154_441), false);
    assert.equal(F.isAtMetricCap(60_154_441, true), false, 'Uncapped >10M+1 value must override stale explicit cap flag');
    assert.equal(F.formatCeilingDelta(500_000, 10_000_000), '—');
    assert.equal(F.formatCeilingDelta(500_000, 10_000_001), '—');
    assert.equal(F.formatCeilingDelta(1_899_719, 33_057_918), '+1,899,719');
    assert.equal(F.formatCeilingDelta(-101_205, 17_400_000), '-101,205');

    // Cmd+K global command palette renders uncapped 60.2M audience & exact 10M+ sentinels
    rig.cmdPaletteApp.cmdQuery = 'giant';
    rig.cmdPaletteApp.cmdResults = {
      keywords: [], folders: [], domains: [], pins: [],
      creators: [
        { id: 1, username: 'giant_60m', display_name: 'Giant 60M', monthly_reach: 60_154_441, total_pins: 1800, url: '/creators/giant_60m' },
        { id: 2, username: 'capped_10m', display_name: 'Capped 10M', monthly_reach: 10_000_000, total_pins: 400, url: '/creators/capped_10m' },
        { id: 3, username: 'capped_10m1', display_name: 'Capped 10M1', monthly_reach: 10_000_001, total_pins: 400, url: '/creators/capped_10m1' }
      ]
    };
    const cmdCreators = rig.cmdPaletteApp.groupedCmdSections.find((s) => s.key === 'creators').items;
    assert.deepEqual(cmdCreators.map((i) => i.metric), ['60.2M audience', '10M+ audience', '10M+ audience']);

    // boards_desc + last_pin_desc client sort, strict UTC date/time guard & Export CSV with Last Pin (UTC) column
    assert.deepEqual([F.formatPublishedUtc(true), F.formatUtcDateTime(false), app.formatUtcDateTime(null), app.formatUtcDateTime('2026-12-19T14:05:33.000Z')], ['—', '—', '—', '2026-12-19 14:05 UTC']);
    // Strict UTC lock on all 5 pae-dates.js formatters & creator trajectory UTC month grouping (midnight boundary never shifts day/month)
    const utcBoundary = '2026-01-01T00:15:00.000Z';
    assert.equal(F.formatLocaleDate(utcBoundary), 'Jan 1, 2026');
    assert.equal(F.formatPromotedDate(utcBoundary), 'Jan 1');
    assert.equal(F.formatScheduleTimestamp(utcBoundary), 'Jan 1, 2026');
    assert.ok(F.formatShortTimestamp(utcBoundary).startsWith('Jan 1') && F.formatShortTimestamp(utcBoundary).endsWith('UTC'));
    assert.ok(F.formatCookieCheckedAt(utcBoundary).includes('Jan 1, 2026') && F.formatCookieCheckedAt(utcBoundary).endsWith('UTC'));
    const sampleCreators = [
      { id: 2, username: 'giant_60m', monthly_reach: 60_154_441, delta_reach_24h: 532_571, profile_views: 33_057_918, delta_views_24h: -101_205, total_pins: 1800, total_boards: 88, last_pin_at: null, website_url: 'https://giant.example.com' },
      { id: 1, username: 'small_boards', monthly_reach: 500_000, delta_reach_24h: 1000, profile_views: 900_000, delta_views_24h: -500, total_pins: 200, total_boards: 6, last_pin_at: '2026-12-19T14:05:00.000Z', website_url: 'https://small.example.com' }
    ];
    assert.equal('filteredCompetitors' in app, false, 'PR #43: client-side filteredCompetitors must be removed');
    await app.setCompetitorSort('last_pin_desc');
    await app.setCompetitorSort('boards_desc');
    assert.ok(reqUrls.some((u) => u.startsWith('/api/creators?') && u.includes('sort=last_pin_desc')), 'setCompetitorSort(last_pin_desc) must query server SQL sort');
    assert.ok(reqUrls.some((u) => u.startsWith('/api/creators?') && u.includes('sort=boards_desc')), 'setCompetitorSort(boards_desc) must query server SQL sort');
    assert.equal(await app.exportCompetitorsCsv(), true);
    assert.ok(reqUrls.some((u) => u.startsWith('/api/creators?') && u.includes('format=csv') && u.includes('sort=boards_desc')));
    const csvChunks = [];
    for await (const chunk of createCreatorsCsvReadable({ firstRows: sampleCreators, firstHasMore: false, fetchChunk: async () => ({ rows: [], hasMore: false }) })) {
      csvChunks.push(String(chunk));
    }
    const csvLines = csvChunks.join('').trim().split('\n');
    assert.equal(csvLines[0], '"Creator","Total audience","24h Gain","Impressions","24h Delta","Total Pins","Total Boards","Last Pin (UTC)","Domain"');
    assert.ok(csvLines[1].includes('"88","—","giant.example.com"') && csvLines[2].includes('"6","2026-12-19 14:05 UTC","small.example.com"'));

    // One-click Bookmark toggle defaults to metrics_only
    app.competitors = sampleCreators;
    await app.toggleCreatorWatchlist(sampleCreators[0]);
    assert.deepEqual(wlRequests[0].body, { entity_type: 'creator', entity_key: 'giant_60m', sweep_mode: 'metrics_only' });
    assert.equal(app.isCreatorWatchlisted('giant_60m'), true);

    // Snapshot net-change returns signed real delta on > 10M+1 and '—' on exact clamp + strict UTC month grouping/labels
    app.creatorTimeRange = 'ALL';
    app.activeCreatorSnapshots = [
      { id: 1, recorded_date: '2026-03-01T00:10:00.000Z', monthly_reach: 31_158_199, profile_views: 10_000_000, total_pins: 400 },
      { id: 2, recorded_date: '2026-03-02T00:10:00.000Z', monthly_reach: 33_057_918, profile_views: 10_000_001, total_pins: 412 }
    ];
    assert.deepEqual(Array.from(app.availableCreatorMonths), ['2026-03']);
    assert.equal(app.creatorChartData.points[0]?.label, 'Mar 1');
    assert.deepEqual({ ...app.creatorSnapshotsNetChange }, { reach: '+1,899,719', views: '—', pins: '+12' });

    assertAlpineTemplateBindings({
      html: dashHtml, appInstance: app, win: rig.win, doc: rig.doc, storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'dashboard-ui (track7)'
    });
  });
});
