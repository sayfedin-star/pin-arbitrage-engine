/**
 * tests/120-v6-post-wave4-audit-closures.test.mjs
 *
 * Track D Unit & Behavioral E2E Proof Suite (`DATABASE_URL=""`, <= 490 NL):
 *  1. P0 `chk_cp_profile_status`, `chk_cp_404_deleted_sync`, `chk_cp_no_mirror_meta` closures
 *     across BOTH fleet sinks (`upsertCreatorProfileMetricsBatch` & `flushCreatorProfilesChunk`)
 *  2. Monotonic `last_pin_at` (`GREATEST` + HOT `IS DISTINCT FROM` guard) + `normalizeUtcTimestampIso`
 *  3. Personal Churn Integrity in BOTH `scripts/creator-profile-metrics.mjs` & Phase 1A (`runPhase1ABatchPulse`):
 *     `profile_status = 'personal', deleted_at = NULL` + atomic `DELETE FROM folder_competitor_items`
 *  4. 122/122 schema CHECK audit & all 11 write-boundary guard modules
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createMockSql } from './helpers/mock-harness.mjs';
import {
  buildCreatorProfileMetricRecord,
  toCanonicalFleetProfileFields
} from '../src/modules/creators/creator-profile-metric-builder.mjs';
import { upsertCreatorProfileMetricsBatch } from '../scripts/lib/creator-profile-metrics-queries.mjs';
import { markExistingCreatorsPersonalChurn } from '../src/modules/creators/competitors-seeds-repo.mjs';
import { runWorkerForTest } from '../scripts/creator-profile-metrics.mjs';
import { flushCreatorProfilesChunk } from '../scripts/lib/creator-velocity-context.mjs';
import { runPhase1ABatchPulse } from '../scripts/lib/creator-velocity-phase1a.mjs';
import {
  normalizePinResourceDetails,
  upsertMasterCatalogNonDestructiveTx
} from '../src/modules/pins/catalog-hydration.mjs';
import {
  setInterestTaxonomyCacheEntry,
  setInterestTaxonomyCacheBatch
} from '../src/modules/keywords/trends-cache.mjs';
import { deduplicateAndSortCandidateEdges } from '../src/modules/related-pins/graph-writer-normalize.mjs';
import { persistSerpPromotedPinsTx } from '../src/modules/keywords/serp-promoted-store.mjs';
import { resolveOrRegisterTargetCreator } from '../scripts/lib/creator-fleet-helpers.mjs';
import { ensureWatchlistCompetitorProfileRow } from '../src/modules/workspaces/watchlist-bulk.mjs';
import { enrollCampaignTrackedPinsTx } from '../src/modules/keywords/campaign-enrollment.mjs';
import { executeNewbornHarvestPipeline } from '../src/modules/newborn/harvester-pipeline.mjs';
import { enqueueNewbornRun } from '../src/modules/newborn/run-queue.mjs';
import { createFleetBackedNewbornRun } from '../src/modules/newborn/run-queue-fleet-create.mjs';
import { CANONICAL_NEWBORN_RUN_TYPES, VALID_NEWBORN_RUN_TYPES } from '../src/lib/fleet-lane-budget.mjs';
import { ensureKeywordRow } from '../scripts/lib/keyword-fleet-dispatch-queries.mjs';
import { runPostWave4AuditClosuresPg16Tests } from './pg16/helpers/post-wave4-audit-closures-pg16-tests.mjs';
import { TEST_API_KEY } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { loadPinMasterAndDomainSummary } from '../src/modules/pins/dossier-domain-summary.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import { promoteUnresolvedGuestPinsBatch } from '../src/modules/pins/batch-writer-joins.mjs';
import { executeUmpUpsertBatchSql } from '../src/modules/pins/repository-upsert-sql.mjs';
import { queryAutocompleteCreators, queryAutocompletePins } from '../src/modules/search/autocomplete-queries.mjs';
import { buildSinglePassBreakoutRadarSqlForTest } from '../src/modules/pulse/pulse-single-pass-sql.mjs';
import { getCanonicalCreativeKey } from '../src/modules/pulse/pulse-normalizers.mjs';
import { execComposedSql } from '../src/lib/sql-fragments.mjs';
import { bulkUpdateWatchlistItems, removeWatchlistItemsBulk } from '../src/modules/workspaces/watchlist-bulk.mjs';
import { listCampaignPinGraphSeeds } from '../src/modules/workspaces/pin-graph-seeds-service.mjs';
import { buildPinDossierCacheKey } from '../src/modules/pins/dossier-reader.mjs';
import { pinDossierCache } from '../src/lib/cache-registry.mjs';
import { watchlistListCache } from '../src/routes/watchlist-helpers.mjs';
import { tripPinterestCircuitBreaker } from '../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../src/http/circuit-breaker-guard.mjs';

const FORBIDDEN_CP_META_KEYS = ['last_pin_save_time', 'profile_status', 'is_personal_account', 'removed_at'];
const unwrapJsonb = (v) => {
  const raw = (v && typeof v === 'object' && 'value' in v) ? v.value : v;
  return typeof raw === 'string' && (raw.startsWith('[') || raw.startsWith('{')) ? JSON.parse(raw) : raw;
};

describe('120.1 P0 Fleet Record Builder & chk_cp_* Write-Boundary Closures', () => {
  it('emits strict active status (never relative strings), normalizes last_pin_at & forbids mirror metadata keys', () => {
    const baseAcc = { username: '@Artisan_Chef', monthly_reach: 10000, profile_views: 25000, total_pins: 50, total_boards: 4 };
    const baseRes = { monthly_reach: 15000, profile_views: 30000, total_pins: 55, total_boards: 5, follower_count: 1200, following_count: 10, domain_verified: true };

    const recentRec = buildCreatorProfileMetricRecord(baseAcc, { ...baseRes, last_pin_save_time: new Date().toISOString() }).record;
    assert.equal(recentRec.profile_status, 'active', 'Recent timestamp must emit active (never "just now")');

    const isoRec = buildCreatorProfileMetricRecord(baseAcc, { ...baseRes, last_pin_save_time: '2025-12-01T10:20:30Z' }).record;
    assert.equal(isoRec.username, 'artisan_chef');
    assert.equal(isoRec.profile_status, 'active');
    assert.equal(isoRec.last_pin_at, '2025-12-01T10:20:30.000Z');
    for (const k of FORBIDDEN_CP_META_KEYS) assert.equal(k in isoRec.meta_update, false, `meta_update must omit ${k}`);

    const rfcRec = buildCreatorProfileMetricRecord(baseAcc, { ...baseRes, last_pin_save_time: 'Tue, 02 Dec 2025 13:21:57 +0000' }).record;
    assert.equal(rfcRec.last_pin_at, '2025-12-02T13:21:57.000Z');
    assert.equal(rfcRec.profile_status, 'active');

    const nullRec = buildCreatorProfileMetricRecord(baseAcc, { ...baseRes, last_pin_save_time: null }).record;
    assert.equal(nullRec.last_pin_at, null);

    const futureRec = buildCreatorProfileMetricRecord(baseAcc, { ...baseRes, last_pin_save_time: '2099-01-01T00:00:00Z' }).record;
    assert.equal(futureRec.last_pin_at, null, 'Future 2099 timestamp must be rejected to null');

    // 404 self-heal: keep http_status: 200 & restored_at, forbid profile_status / removed_at in metadata
    const healed = buildCreatorProfileMetricRecord(
      { ...baseAcc, profile_status: 'removed_404', deleted_at: '2025-11-01T00:00:00.000Z' },
      { ...baseRes, last_pin_save_time: '2025-12-03T08:00:00Z' }
    ).record;
    assert.equal(healed.profile_status, 'active');
    assert.equal(healed.meta_update.http_status, 200);
    assert.equal(typeof healed.meta_update.restored_at, 'string');
    for (const k of FORBIDDEN_CP_META_KEYS) assert.equal(k in healed.meta_update, false, `404 self-heal meta must omit ${k}`);

    // Canonical field sanitizer whitelists status and strips all 4 forbidden mirror keys
    const sanitized = toCanonicalFleetProfileFields({
      profile_status: '2d ago',
      last_pin_at: '2099-01-01T00:00:00Z',
      meta_update: { profile_status: 'removed_404', removed_at: '2025-01-01', is_personal_account: true, last_pin_save_time: '2025-12-01', http_status: 200 }
    });
    assert.deepEqual(sanitized, { profile_status: 'active', last_pin_at: null, meta_update: { http_status: 200 } });
    assert.equal(toCanonicalFleetProfileFields({ profile_status: 'personal' }).profile_status, 'personal');
    assert.equal(toCanonicalFleetProfileFields({ profile_status: 'removed_404' }).profile_status, 'removed_404');
  });

  it('enforces username validation, status whitelist, GREATEST(last_pin_at) + HOT guard, and deleted_at coherence in BOTH fleet sinks', async () => {
    const batchSql = createMockSql((q) => (
      /INSERT INTO competitor_profiles/i.test(q)
        ? [{ id: 51, username: 'good_baker', monthly_reach: 15000, profile_views: 30000, follower_count: 1200, total_pins: 55, total_boards: 5 }]
        : []
    ));
    const rec = buildCreatorProfileMetricRecord(
      { username: '@Good_Baker' },
      { monthly_reach: 15000, profile_views: 30000, total_pins: 55, total_boards: 5, follower_count: 1200, last_pin_save_time: '2025-12-02T12:00:00Z' }
    ).record;
    const count = await upsertCreatorProfileMetricsBatch(batchSql, [
      { ...rec, username: 'pin' },
      { ...rec, username: 'preview_ghost' },
      { ...rec, profile_status: '3d ago', meta_update: { ...rec.meta_update, profile_status: 'active', removed_at: null } }
    ]);
    assert.equal(count, 1, 'Invalid/reserved handles must be filtered before SQL');
    const upsertCall = batchSql.calls.find((c) => /INSERT INTO competitor_profiles/i.test(c.sql));
    assert.ok(upsertCall);
    const boundRows = unwrapJsonb(upsertCall.values[0]);
    assert.equal(boundRows.length, 1);
    assert.equal(boundRows[0].username, 'good_baker');
    assert.equal(boundRows[0].profile_status, 'active');
    assert.equal(boundRows[0].last_pin_at, '2025-12-02T12:00:00.000Z');
    for (const k of FORBIDDEN_CP_META_KEYS) assert.equal(k in boundRows[0].meta_update, false);
    assert.match(upsertCall.sql, /last_pin_at\s*=\s*GREATEST\(competitor_profiles\.last_pin_at,\s*EXCLUDED\.last_pin_at\)/i);
    assert.match(upsertCall.sql, /WHERE[\s\S]*GREATEST\(competitor_profiles\.last_pin_at,\s*EXCLUDED\.last_pin_at\)\s*\)\s*IS DISTINCT FROM competitor_profiles\.last_pin_at/i);
    assert.match(upsertCall.sql, /deleted_at\s*=\s*CASE WHEN EXCLUDED\.profile_status = 'removed_404' THEN COALESCE\(competitor_profiles\.deleted_at,\s*NOW\(\)\) ELSE NULL END/i);
    assert.match(upsertCall.sql, /EXCLUDED\.profile_status IS DISTINCT FROM competitor_profiles\.profile_status/i);

    // Phase 1A chunk flush sink
    const flushSql = createMockSql(() => [{ id: 51 }]);
    await flushCreatorProfilesChunk(flushSql, [
      { competitor_id: 0, profile_status: 'active' },
      {
        competitor_id: 51, display_name: 'Good Baker', monthly_reach: 15000, delta_reach_24h: 0, reach_delta_7d: 0,
        profile_views: 30000, delta_views_24h: 0, views_delta_7d: 0, total_pins: 55, delta_pins_24h: 0, pins_delta_7d: 0,
        total_boards: 5, delta_boards_24h: 0, boards_delta_7d: 0, follower_count: 1200, following_count: 10,
        profile_status: 'just now', last_pin_at: 'Tue, 02 Dec 2025 13:21:57 +0000',
        meta_update: { profile_status: 'removed_404', removed_at: '2025-01-01', http_status: 200 }
      }
    ]);
    assert.equal(flushSql.calls.length, 1);
    const flushCall = flushSql.calls[0];
    const flushPayload = flushCall.values.map(unwrapJsonb).find((v) => Array.isArray(v));
    assert.equal(flushPayload.length, 1);
    assert.equal(flushPayload[0].profile_status, 'active');
    assert.equal(flushPayload[0].last_pin_at, '2025-12-02T13:21:57.000Z');
    assert.deepEqual(flushPayload[0].meta_update, { http_status: 200 });
    assert.match(flushCall.sql, /last_pin_at\s*=\s*GREATEST\(cp\.last_pin_at,\s*NULLIF\(u\.last_pin_at,\s*''\)::timestamptz\)/i);
    assert.match(flushCall.sql, /deleted_at\s*=\s*CASE WHEN u\.profile_status = 'removed_404' THEN COALESCE\(cp\.deleted_at,\s*NOW\(\)\) ELSE NULL END/i);
    assert.match(flushCall.sql, /IS DISTINCT FROM/i);
    assert.equal(/u\.meta_update->>'profile_status'/i.test(flushCall.sql), false, 'flush must never read mirror metadata.profile_status');
  });
});

describe('120.2 Personal Churn Unlink Integrity in Fleet Metrics CLI & Phase 1A', () => {
  it('marks existing personal creators with deleted_at = NULL and deletes folder_competitor_items atomically on Strike 3', async () => {
    const mkStrike3Rows = (ids) => ids.map((id) => ({ id, username: `u_${id}`, profile_status: 'active', dead_strike_count: 2, dead_strike_last_date: '2026-01-01', effective_strike_count: 3, is_new_utc_day: true }));
    const churnSql = createMockSql((q, vals) => {
      if (/FOR NO KEY UPDATE/i.test(q)) return mkStrike3Rows(vals.find((v) => Array.isArray(v)) || []);
      if (/DELETE FROM folder_competitor_items/i.test(q)) return [{ churned_count: 2, churned_ids: [12, 88], unlinked_count: 3 }];
      return [];
    });
    const res = await markExistingCreatorsPersonalChurn(churnSql, [88, 12, 88, -1, null]);
    assert.deepEqual([res.churned_count, res.unlinked_count, res.strike_recorded_count], [2, 3, 0]);
    const writeCall = churnSql.calls.find((c) => /DELETE FROM folder_competitor_items/i.test(c.sql));
    assert.ok(writeCall, 'Strike 3 personal churn must run atomic unlink CTE');
    assert.match(writeCall.sql, /UPDATE competitor_profiles[\s\S]*SET profile_status = 'personal',\s*deleted_at = NULL/i);
    assert.match(writeCall.sql, /DELETE FROM folder_competitor_items WHERE competitor_id = ANY/i);
    assert.equal(/DELETE FROM competitor_profiles/i.test(writeCall.sql), false, 'Tombstone row in competitor_profiles must be preserved');
    assert.deepEqual(writeCall.values.find((v) => Array.isArray(v)), [12, 88]);

    // creator-profile-metrics.mjs runWorkerForTest routes personal existing creator into churn CTE on Strike 3
    const workerSql = createMockSql((sqlText, vals) => {
      if (/WITH\s+raw_handles/i.test(sqlText)) {
        return [{ id: 77, username: 'churned_pinner', monthly_reach: 5000, profile_views: 10000, profile_status: 'active', metadata: {} }];
      }
      if (/FOR NO KEY UPDATE/i.test(sqlText)) return mkStrike3Rows(vals.find((v) => Array.isArray(v)) || []);
      if (/DELETE FROM folder_competitor_items/i.test(sqlText)) return [{ churned_count: 1, churned_ids: [77], unlinked_count: 2 }];
      return [];
    });
    await runWorkerForTest(
      workerSql,
      { mode: 'due_only', workspaceId: 1, folderId: null, forceRefresh: false, workerIndex: 0, workerTotal: 1, concurrency: 2 },
      {
        skipJitter: true,
        fetchUserResourceFn: async () => ({ ok: true, account_type: 'personal', monthly_reach: 0, profile_views: 0, total_pins: 120, total_boards: 6 })
      }
    );
    const churnCall = workerSql.calls.find((c) => /DELETE FROM folder_competitor_items/i.test(c.sql));
    assert.ok(churnCall, 'creator-profile-metrics worker must unlink folder_competitor_items on Strike 3 personal churn');
    assert.match(churnCall.sql, /profile_status = 'personal',\s*deleted_at = NULL/i);
    assert.deepEqual(churnCall.values.find((v) => Array.isArray(v)), [77]);

    // Phase 1A pulse enforces classifyFetchedCreatorProfile and routes personal accounts to churn (never flush)
    const flushed = [];
    const p1aSql = createMockSql((sqlText, vals) => {
      if (/FOR NO KEY UPDATE/i.test(sqlText)) return mkStrike3Rows(vals.find((v) => Array.isArray(v)) || []);
      if (/DELETE FROM folder_competitor_items/i.test(sqlText)) return [{ churned_count: 1, churned_ids: [91], unlinked_count: 1 }];
      return [];
    });
    const p1aRes = await runPhase1ABatchPulse(
      p1aSql,
      [
        { id: 91, username: 'now_personal', monthly_reach: 12000, profile_views: 40000 },
        { id: 92, username: 'still_business', monthly_reach: 12000, profile_views: 40000 }
      ],
      {
        skipJitter: true,
        syncBoardsMetadata: false,
        flushProfilesFn: async (_s, chunk) => { flushed.push(...chunk); },
        fetchUserResourceFn: async (u) => (
          u === 'now_personal'
            ? { ok: true, account_type: 'personal', monthly_reach: 0, profile_views: 0, total_pins: 80, total_boards: 4 }
            : { ok: true, account_type: 'business', monthly_reach: 22000, profile_views: 65000, total_pins: 90, total_boards: 6, last_pin_save_time: '2025-12-04T09:00:00Z' }
        )
      }
    );
    assert.deepEqual(flushed.map((r) => r.competitor_id), [92], 'Personal account must NEVER be flushed as active');
    assert.equal(flushed[0].last_pin_at, '2025-12-04T09:00:00.000Z');
    assert.equal(p1aRes.personalChurnedCount, 1);
    assert.equal(p1aRes.personalIds.has(91), true);
    assert.ok(p1aSql.calls.some((c) => /DELETE FROM folder_competitor_items/i.test(c.sql) && (c.values.find((v) => Array.isArray(v)) || [])[0] === 91));
  });
});

describe('120.3 All 11 CHECK Write-Boundary Guard Modules & PG16 Suite Wiring', () => {
  it('exports the unified PG16 closure suite and enforces strict status/metadata contracts', () => {
    assert.equal(typeof runPostWave4AuditClosuresPg16Tests, 'function');
    assert.equal(toCanonicalFleetProfileFields({ profile_status: '5h ago' }).profile_status, 'active');
    assert.equal(toCanonicalFleetProfileFields({ profile_status: '10d ago' }).profile_status, 'active');
    assert.equal(toCanonicalFleetProfileFields({ profile_status: 'just now' }).profile_status, 'active');
    assert.equal(toCanonicalFleetProfileFields({ profile_status: 'personal' }).profile_status, 'personal');
    assert.equal(toCanonicalFleetProfileFields({ profile_status: 'removed_404' }).profile_status, 'removed_404');
  });

  it('guards catalog-hydration, trends-cache, graph-writer-normalize, and serp-promoted-store', async () => {
    // 1. catalog-hydration.mjs (chk_ump_image_sig_hex32)
    const upperSig = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
    const d1 = normalizePinResourceDetails({ pin_id: '123456789012', image_signature: upperSig });
    const d2 = normalizePinResourceDetails({ pin_id: '123456789013', image_signature: 'not-a-valid-32-hex' });
    assert.equal(d1.image_signature, upperSig.toLowerCase());
    assert.equal(d2.image_signature, null);

    const hydSql = createMockSql(() => [{ pin_id: '123456789012' }]);
    await upsertMasterCatalogNonDestructiveTx(hydSql, [
      { pin_id: '123456789012', image_signature: upperSig },
      { pin_id: '123456789013', image_signature: 'BAD_SIG_123' }
    ]);
    const hydInsert = hydSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    const hydRows = unwrapJsonb(hydInsert.values[0]);
    assert.equal(hydRows.find((r) => r.pin_id === '123456789012').image_signature, upperSig.toLowerCase());
    assert.equal(hydRows.find((r) => r.pin_id === '123456789013').image_signature, null);

    // 2. trends-cache.mjs (chk_pit_mapped_id)
    const taxSql = createMockSql(() => []);
    await setInterestTaxonomyCacheEntry(taxSql, 'missing-id-slug', { mapped: true, interest_id: null });
    assert.equal(taxSql.calls[0].values[2], false, 'mapped must coerce to false when interest_id is null');
    await setInterestTaxonomyCacheBatch(taxSql, [
      { slug: 'bad-id-slug', payload: { mapped: true, interest_id: 'not_numeric' } },
      { slug: 'good-id-slug', payload: { mapped: true, interest_id: '987654' } }
    ]);
    const taxBatchRows = unwrapJsonb(taxSql.calls[1].values[1]);
    assert.equal(taxBatchRows.find((r) => r.slug === 'bad-id-slug').mapped, false);
    assert.equal(taxBatchRows.find((r) => r.slug === 'good-id-slug').mapped, true);

    // 3. graph-writer-normalize.mjs (chk_cgn_seed_pin_id_numeric / chk_cgn_candidate_pin_id_numeric)
    const edges = deduplicateAndSortCandidateEdges([
      { seed_pin_id: 'short123', candidate_pin_id: '200000000001' },
      { seed_pin_id: '100000000001', candidate_pin_id: 'not_numeric' },
      { seed_pin_id: '100000000001', candidate_pin_id: '200000000001', title: 'Valid Edge' }
    ]);
    assert.equal(edges.length, 1);
    assert.equal(edges[0].candidate_pin_id, '200000000001');

    // 4. serp-promoted-store.mjs (chk_kspp_pin_id)
    const adSql = createMockSql(() => []);
    await persistSerpPromotedPinsTx(adSql, {
      workspaceId: 1,
      keywordId: 9,
      authPromoted: [
        { pin_id: 'bad_id', image_signature: upperSig.toLowerCase(), slot: 1, title: 'Sig Ad' },
        { pin_id: '998877665544', image_signature: '0123456789abcdef0123456789abcdef', slot: 2, title: 'Numeric Ad' }
      ]
    });
    const adInsert = adSql.calls.find((c) => /INSERT INTO keyword_serp_promoted_pins/i.test(c.sql));
    const adRows = adInsert.values.map(unwrapJsonb).find((v) => Array.isArray(v));
    assert.equal(adRows.find((r) => r.title === 'Sig Ad').pin_id, null);
    assert.equal(adRows.find((r) => r.title === 'Numeric Ad').pin_id, '998877665544');
  });

  it('guards creator-fleet-helpers, watchlist-bulk, campaign-enrollment, newborn run_type sinks, and keyword-fleet-dispatch-queries', async () => {
    // 5. creator-fleet-helpers.mjs (chk_cp_canon_username / chk_cp_valid_creator_handle)
    const cfSql = createMockSql(() => []);
    const badCreator = await resolveOrRegisterTargetCreator(cfSql, 'pin');
    assert.deepEqual(badCreator, { paused: true, invalid_handle: true, accRow: null });
    assert.equal(cfSql.calls.length, 0, 'Invalid handle must not query or insert into competitor_profiles');

    // 6. watchlist-bulk.mjs (chk_cp_canon_username / chk_cp_valid_creator_handle)
    const wbSql = createMockSql(() => [{ id: 44, username: 'clean_creator' }]);
    await assert.rejects(() => ensureWatchlistCompetitorProfileRow(wbSql, 'preview_fake'), (e) => e.status === 400);
    assert.equal(wbSql.calls.length, 0);
    const wbId = await ensureWatchlistCompetitorProfileRow(wbSql, '@Clean_Creator');
    assert.equal(wbId, 44);
    assert.equal(wbSql.calls[0].values[0], 'clean_creator');

    // 7. campaign-enrollment.mjs (chk_ctp_source_type)
    const ceSql = createMockSql(() => [{ pin_id: '100000000001' }]);
    await enrollCampaignTrackedPinsTx(ceSql, { folderId: 5, workspaceId: 1, pinIds: ['100000000001'], sourceType: 'bogus_source' });
    assert.equal(ceSql.calls[0].values[2], 'newborn');
    await enrollCampaignTrackedPinsTx(ceSql, { folderId: 5, workspaceId: 1, pinIds: ['100000000001'], sourceType: 'related' });
    assert.equal(ceSql.calls[1].values[2], 'related');

    // 8-10. harvester-pipeline.mjs, run-queue.mjs, run-queue-fleet-create.mjs (chk_nr_run_type L0 SSOT)
    assert.deepEqual(CANONICAL_NEWBORN_RUN_TYPES, ['discovery', 'auto_cycle', 'scheduled_rehunt']);
    assert.deepEqual([...VALID_NEWBORN_RUN_TYPES], ['discovery', 'auto_cycle', 'scheduled_rehunt']);
    assert.equal(VALID_NEWBORN_RUN_TYPES.has('watchlist_poll') || VALID_NEWBORN_RUN_TYPES.has('snowball'), false);
    const hpSql = createMockSql((q) => (/INSERT INTO newborn_runs/i.test(q) ? [{ id: 501 }] : []));
    const ac = new AbortController();
    ac.abort();
    await executeNewbornHarvestPipeline(hpSql, {
      workspaceId: 1, runType: 'watchlist_poll', seedQueries: ['sourdough'], signal: ac.signal,
      rawCookieOverride: '', wsSettings: { workspace_id: 1, extraction_targets: {}, pin_graph_rules: {} }, preloadedRow: null
    }).catch(() => {});
    const hpInsert = hpSql.calls.find((c) => /INSERT INTO newborn_runs/i.test(c.sql));
    assert.ok(hpInsert);
    assert.equal(hpInsert.values[0], 'discovery');

    const rqSql = createMockSql((q) => (/INSERT INTO newborn_runs/i.test(q) ? [{ id: 502, status: 'running', execution_mode: 'direct' }] : []));
    const rqRes = await enqueueNewbornRun(rqSql, {
      workspaceId: 1, runType: 'snowball', seedQueries: ['focaccia'],
      wsSettings: { workspace_id: 1, pin_graph_rules: {} },
      workerExecutor: async () => ({ status: 'completed' })
    });
    const rqInsert = rqSql.calls.find((c) => /INSERT INTO newborn_runs/i.test(c.sql));
    assert.equal(rqInsert.values[0], 'discovery');
    assert.equal(rqRes.run_id, 502);

    const fleetSql = createMockSql((q) => (/INSERT INTO newborn_runs/i.test(q) ? [{ id: 503, status: 'queued', execution_mode: 'fleet' }] : []));
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 204 });
    try {
      await createFleetBackedNewbornRun(fleetSql, {
        workspaceId: 1, runType: 'watchlist_poll', seedQueries: ['brioche'],
        wsSettings: { workspace_id: 1, extraction_targets: {}, pin_graph_rules: {} },
        env: { GITHUB_TOKEN: 'ghp_test_token_123456', GITHUB_REPOSITORY: 'owner/repo' }
      });
    } finally {
      globalThis.fetch = prevFetch;
    }
    const fleetInsert = fleetSql.calls.find((c) => /INSERT INTO newborn_runs/i.test(c.sql));
    assert.equal(fleetInsert.values[0], 'discovery');

    // 11. keyword-fleet-dispatch-queries.mjs (chk_tk_trimmed_nonempty)
    const kwSql = createMockSql((q) => (/INSERT INTO tracked_keywords/i.test(q) ? [{ id: 81, keyword: 'matcha latte', category: 'General', metadata: {} }] : []));
    assert.equal(await ensureKeywordRow(kwSql, '   ', 25, 1), null);
    assert.equal(kwSql.calls.length, 0);
    const kwRow = await ensureKeywordRow(kwSql, '  matcha latte  ', 25, 1);
    assert.equal(kwRow.keyword, 'matcha latte');
    const kwInsert = kwSql.calls.find((c) => /INSERT INTO tracked_keywords/i.test(c.sql));
    assert.equal(kwInsert.values[0], 'matcha latte');
  });
});

describe('120.4 Wave 1-B PG16 Pins/Search/Pulse Speedups, Set-Based Watchlist Bulk & S8 Route Contracts', () => {
  it('verifies pins GIN/cp_do/paging/short-circuit/O(1) upsert, autocomplete ranges & Pulse single-pass 3d', async () => {
    const domSql = createMockSql(() => []);
    await loadPinMasterAndDomainSummary(domSql, '123456789012', 1);
    assert.match(domSql.calls[0].sql, /pae_extract_annotation_tags\(ump_t\.visual_annotations\)\s*&&\s*public\.pae_extract_annotation_tags\(pr\.visual_annotations\)/i);
    assert.match(domSql.calls[0].sql, /wdo_h\.meta_handle IS NULL[\s\S]*wdo_h\.cache_handle IS NULL[\s\S]*REGEXP_REPLACE\(/i);

    const relSql = createMockSql(() => []);
    await loadPinRelatedPinsContext(relSql, '123456789012', { workspaceId: 1, sort: 'extracted', limit: 10, offset: 20 });
    assert.ok(relSql.calls[0].sql.indexOf('LIMIT $') < relSql.calls[0].sql.indexOf('ws_rel_anchors'));

    const seedSql = createMockSql(() => []);
    await listCampaignPinGraphSeeds(seedSql, { folderId: 5, workspaceId: 1, limit: 15, offset: 5, verifiedFolder: { id: 5, workspace_id: 1 } });
    assert.ok(seedSql.calls[0].sql.indexOf('LIMIT $') < seedSql.calls[0].sql.indexOf('seed_pin_anchors'));

    const scSql = createMockSql((q) => (/FOR UPDATE SKIP LOCKED/i.test(q) ? [{ workspace_id: null, keyword_id: null, image_signature: null, has_work: false }] : []));
    const scOut = await promoteUnresolvedGuestPinsBatch(scSql, [{ pin_id: '123456789012', image_signature: 'a'.repeat(32) }]);
    assert.deepEqual([scOut.length, scSql.calls.length], [0, 2]);

    const upSql = createMockSql(() => []);
    await executeUmpUpsertBatchSql(upSql, [{ pin_id: '123456789012', has_explicit_repin_flag: true, is_repin: false, was_live_scraped: true }], { isLiveSync: true });
    assert.equal(/EXISTS\s*\(\s*SELECT 1 FROM computed_batch/i.test(upSql.calls[0].sql), false);
    assert.match(upSql.calls[0].sql, /EXCLUDED\.metadata \? '__pae_exp_repin'/i);
    assert.match(upSql.calls[0].sql, /WHERE rb\.was_live_scraped = TRUE AND COALESCE\(rb\.is_cached_carryover, FALSE\) = FALSE/i);

    const crSql = createMockSql(() => []);
    await queryAutocompleteCreators(crSql, { wid: 1, norm: { creatorMatchPattern: '%chef%', creatorPrefixPattern: 'chef%', creatorLower: 'chef' }, lim: 8 });
    assert.match(crSql.calls[0].sql, /cp\.display_name IS NOT NULL AND cp\.display_name <> '' AND LOWER\(cp\.display_name\) LIKE/i);

    const [pSql1, pSql9] = [createMockSql(() => []), createMockSql(() => [])];
    await queryAutocompletePins(pSql1, { wid: 1, norm: { raw: '123499', matchPattern: '%123499%', prefixPattern: '123499%' }, lim: 8 });
    await queryAutocompletePins(pSql9, { wid: 1, norm: { raw: '999999', matchPattern: '%999999%', prefixPattern: '999999%' }, lim: 8 });
    assert.match(pSql1.calls[0].sql, /ump\.pin_id >= \$\d+ AND ump\.pin_id < \$\d+/i);
    assert.equal(pSql1.calls[0].values.includes('1235'), true);
    assert.equal(/ump\.pin_id < \$/i.test(pSql9.calls[0].sql), false);

    const spy3d = createMockSql(() => []);
    const built3d = buildSinglePassBreakoutRadarSqlForTest({ wid: 1, folderIdNum: null, windowParam: '3d' });
    await execComposedSql(spy3d, built3d.query.strings, ...built3d.query.values);
    assert.equal((spy3d.calls[0].sql.match(/FROM pins_daily_metrics\b/gi) || []).length, 1);
    assert.match(spy3d.calls[0].sql, /r24_cur_repins[\s\S]*lu\.created_at_pinterest[\s\S]*rn_r = 1/i);
    assert.match(getCanonicalCreativeKey({ pin_id: '100', title: 'Long Organic Title', domain: 'pin.it', image_url: 'https://i.pinimg.com/a.jpg' }), /^img:/);
    assert.match(getCanonicalCreativeKey({ pin_id: '101', title: 'Long External Title', domain: 'bakery.example.com' }), /^td:bakery\.example\.com:/);
  });

  it('verifies set-based watchlist-bulk, GET /api/watchlist cache + S8 errors/429, P1-S3 no-auto & warm GET /api/pins/:id cache', async () => {
    const bulkSql = createMockSql((q) => {
      if (/FROM workspace_watchlist/i.test(q) && /SELECT/i.test(q)) {
        return [{ id: 20, workspace_id: 1, entity_type: 'creator', entity_key: 'beta', sweep_mode: 'metrics_only', is_paused: false, notes: '' }, { id: 10, workspace_id: 1, entity_type: 'creator', entity_key: 'alpha', sweep_mode: 'full_sweep', is_paused: false, notes: '' }];
      }
      if (/UPDATE workspace_watchlist ww/i.test(q)) {
        return [{ id: 10, workspace_id: 1, entity_type: 'creator', entity_key: 'alpha', sweep_mode: 'full_sweep', is_paused: false, notes: '#tag' }, { id: 20, workspace_id: 1, entity_type: 'creator', entity_key: 'beta', sweep_mode: 'full_sweep', is_paused: false, notes: '#tag' }];
      }
      return [];
    });
    const upRes = await bulkUpdateWatchlistItems(bulkSql, { workspaceId: 1, ids: [20, 10], sweepMode: 'full_sweep', addTag: '#tag' });
    assert.equal(bulkSql.calls.filter((c) => /UPDATE workspace_watchlist ww/i.test(c.sql)).length, 1);
    assert.deepEqual(unwrapJsonb(bulkSql.calls.find((c) => /UPDATE workspace_watchlist ww/i.test(c.sql)).values[0]).map((u) => u.id), [10, 20]);
    assert.deepEqual([upRes.items[0].should_dispatch_full_sweep, upRes.items[1].should_dispatch_full_sweep], [false, true]);

    const delSql = createMockSql((q) => (/DELETE FROM workspace_watchlist/i.test(q)
      ? [{ id: 1, entity_type: 'creator', entity_key: 'c1' }, { id: 2, entity_type: 'creator', entity_key: 'c2' }, { id: 3, entity_type: 'pin', entity_key: '100000000001' }, { id: 4, entity_type: 'pin', entity_key: '100000000002' }]
      : (/SELECT id FROM competitor_profiles/i.test(q) ? [{ id: 101 }, { id: 102 }] : [])));
    await removeWatchlistItemsBulk(delSql, { workspaceId: 1, ids: [1, 2, 3, 4] });
    assert.deepEqual([delSql.calls.filter((c) => /SELECT id FROM competitor_profiles/i.test(c.sql)).length, delSql.calls.filter((c) => /SELECT pin_id FROM cluster_seeds/i.test(c.sql)).length], [1, 1]);

    let [wlReads, failFatalPg] = [0, false];
    const appSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true }, { id: 2, name: 'WS2', slug: 'ws2', is_default: false }];
      if (failFatalPg && /workspace_watchlist/i.test(q)) throw Object.assign(new Error('relation missing'), { code: '42P01' });
      if (/FROM watched_page w/i.test(q)) { wlReads++; return []; }
      if (/DELETE FROM workspace_watchlist/i.test(q)) return [{ id: 1, entity_type: 'domain', entity_key: 'a.com' }];
      if (/SELECT id, workspace_id, entity_type/i.test(q)) return [{ id: 5, workspace_id: 1, entity_type: 'creator', entity_key: 'biz', sweep_mode: 'metrics_only', is_paused: false }];
      return [];
    });
    watchlistListCache.clear();
    pinDossierCache.clear();
    const env = {};
    const app = await createPooledTestApp({ sql: appSql, env });
    const hdr = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
    try {
      assert.equal((await app.inject({ method: 'GET', url: '/api/watchlist', headers: hdr(1) })).statusCode, 200);
      assert.equal((await app.inject({ method: 'GET', url: '/api/watchlist', headers: hdr(1) })).statusCode, 200);
      assert.equal(wlReads, 1);
      await app.inject({ method: 'DELETE', url: '/api/watchlist/1', headers: hdr(1) });
      await app.inject({ method: 'GET', url: '/api/watchlist', headers: hdr(1) });
      assert.equal(wlReads, 2);

      failFatalPg = true;
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/watchlist/1', headers: hdr(1) })).statusCode, 500);
      failFatalPg = false;

      await tripPinterestCircuitBreaker(env, 'test 429', 45, 'www');
      const r429 = await app.inject({ method: 'POST', url: '/api/watchlist/5/sync', headers: hdr(1), payload: {} });
      assert.deepEqual([r429.statusCode, r429.json().error], [429, 'PINTEREST_RATE_LIMITED']);
      await resetPinterestCircuitBreakerForTest('www');
      assert.equal((await app.inject({ method: 'POST', url: '/api/watchlist/pins/extract-related', headers: hdr(1), payload: { execution_mode: 'invalid_mode' } })).statusCode, 404);
      assert.equal((await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: hdr(1), payload: { scope: 'invalid_scope' } })).statusCode, 400);

      const warmPinId = '123456789099';
      pinDossierCache.set(buildPinDossierCacheKey(1, warmPinId, { sql: appSql }), { success: true, pin_id: warmPinId, creative: { pin_id: warmPinId } });
      const callsBefore = appSql.calls.length;
      const warmRes = await app.inject({ method: 'GET', url: `/api/pins/${warmPinId}`, headers: hdr(1) });
      assert.deepEqual([warmRes.statusCode, warmRes.json().pin_id, appSql.calls.slice(callsBefore).filter((c) => !/FROM workspaces/i.test(c.sql)).length], [200, warmPinId, 0]);
    } finally {
      await resetPinterestCircuitBreakerForTest('www');
      await app.close();
    }
  });
});
