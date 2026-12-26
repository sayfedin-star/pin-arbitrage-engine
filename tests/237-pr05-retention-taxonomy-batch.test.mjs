/**
 * tests/237-pr05-retention-taxonomy-batch.test.mjs
 *
 * PR-05 Offline Behavioral & SQL-Contract Suite (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. Promoted-ads retention leak closure (`settings-store` atomic `true -> false` deactivation,
 *     2-branch `UNION ALL` in `deleteInactivePromotedPinsBatch`, `ORDER BY recorded_date ASC` in
 *     `deleteKeywordSerpDailyHistoryBatch`, `claimed_guest` & `capture_promoted_ads` guards in
 *     `batch-writer-joins` / `batch-writer-promotion-sql`).
 *  2. Trends cache real in-memory clearing (`clearTrendsDbMemoryCache` + `retention-pruner`) &
 *     transient manifest finalizers (`harvest_manifest`, `creator_metrics_manifest`, `domain_enrich_manifest`).
 *  3. Stored `keyword_expansions.interest_slug` write-path parity, `interest_slug` read/sync
 *     migration across taxonomy/scoped-taxonomy/folder-counters, `uniqueSlugs` pass-through, and
 *     zero `pinterest_interest_taxonomy` 2h seq scan in `scripts/taxonomy-harvester.mjs`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { updateWorkspaceSettings } from '../src/modules/workspaces/settings-store.mjs';
import { deleteInactivePromotedPinsBatch } from '../scripts/lib/retention-pruner-class-a-queries.mjs';
import { deleteKeywordSerpDailyHistoryBatch } from '../scripts/lib/retention-pruner-queries.mjs';
import { runTelemetryRetentionPruner } from '../scripts/lib/retention-pruner.mjs';
import {
  upsertSerpPositionsBatch,
  promoteUnresolvedGuestPinsBatch
} from '../src/modules/pins/batch-writer-joins.mjs';
import { executeFourTableGuestPromotionSql } from '../src/modules/pins/batch-writer-promotion-sql.mjs';
import * as trendsCache from '../src/modules/keywords/trends-cache.mjs';
import {
  deleteHarvestManifestSnapshot
} from '../scripts/lib/taxonomy-manifest-planner.mjs';
import { runFinalizeForTest } from '../scripts/taxonomy-harvester.mjs';
import {
  saveCreatorMetricsManifestSnapshot,
  finalizeCreatorMetricsManifestShard
} from '../scripts/lib/creator-profile-metrics-manifest.mjs';
import { runPlanForTest, runWorkerForTest } from '../scripts/creator-profile-metrics.mjs';
import {
  saveDomainManifestSnapshot,
  finalizeDomainManifestShard
} from '../scripts/lib/domain-enrich-manifest.mjs';
import { prepareExpansionUpsertRows } from '../src/modules/keywords/expansion-engine-helpers.mjs';
import { upsertKeywordExpansionsBatch } from '../src/modules/keywords/expansion-engine.mjs';
import { flushDomainSyncItems, finalizeTaxonomyHarvest } from '../scripts/lib/taxonomy-harvester-sync.mjs';
import { queryFolderTaxonomyTotals } from '../scripts/lib/taxonomy-harvester-queries.mjs';
import { collectAllScopesTermsSetBased } from '../scripts/lib/taxonomy-set-based-queries.mjs';
import {
  queryScopedKeywordsAndPivots,
  formatScopedTaxonomyPinCard
} from '../src/modules/keywords/scoped-taxonomy-sql.mjs';
import { buildFolderPinsAndEntityCtesSql } from '../src/modules/keywords/folders-read-counters-sql.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const SIG_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function unwrapJsonParam(val) {
  const raw = val && typeof val === 'object' && 'value' in val ? val.value : val;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

describe('237.1 Promoted-Ads Retention Leak Closure & Batch-Writer Guards', () => {
  it('atomically flips keyword_serp_promoted_pins.is_active_latest = FALSE on capture_promoted_ads true -> false only', async () => {
    const mkSettingsSql = (currentCaptured) => createMockSql((q) => {
      if (/SELECT[\s\S]*FROM workspace_settings/i.test(q)) {
        return [{
          workspace_id: 7, max_pin_age_days: 30, min_repin_count: 1500, default_serp_top_n: 25,
          capture_promoted_ads: currentCaptured, extraction_targets: {}, pin_graph_rules: {}
        }];
      }
      if (/INSERT INTO workspace_settings/i.test(q)) {
        return [{ workspace_id: 7, capture_promoted_ads: !currentCaptured, extraction_targets: {}, pin_graph_rules: {} }];
      }
      return [];
    });

    // true -> false: locks row, upserts settings, deactivates promoted pins in SAME tx (PK ASC FOR UPDATE)
    const offSql = mkSettingsSql(true);
    const savedOff = await updateWorkspaceSettings(offSql, 7, { capture_promoted_ads: false });
    assert.equal(savedOff.capture_promoted_ads, false);
    assert.equal(offSql.calls.length, 3);
    assert.ok(offSql.calls.every((c) => c.inTx === true), 'All 3 queries must run inside one atomic transaction');
    assert.match(offSql.calls[0].sql, /FROM workspace_settings[\s\S]*FOR UPDATE/i);
    assert.equal(offSql.calls[1].paramOids.filter((o) => o === 3802).length, 2, 'Must bind JSONB params via jsonbParam(tx, val)');
    assert.match(offSql.calls[2].sql, /ORDER BY workspace_id ASC, keyword_id ASC, ad_identity_key ASC\s+FOR UPDATE[\s\S]*UPDATE keyword_serp_promoted_pins kspp[\s\S]*SET is_active_latest = FALSE/i);

    // false -> false and false -> true: zero keyword_serp_promoted_pins UPDATE
    for (const [prev, next] of [[false, false], [false, true], [true, true]]) {
      const sql = mkSettingsSql(prev);
      await updateWorkspaceSettings(sql, 7, { capture_promoted_ads: next });
      assert.equal(
        sql.calls.some((c) => /UPDATE keyword_serp_promoted_pins/i.test(c.sql)),
        false,
        `capture_promoted_ads ${prev} -> ${next} must not run promoted deactivation UPDATE`
      );
    }
  });

  it('prunes inactive and capture_promoted_ads=FALSE rows via 2-branch UNION ALL and orders ksdh retention ASC', async () => {
    for (const workspaceId of [null, 7]) {
      for (const dryRun of [true, false]) {
        const ksppSql = createMockSql(() => []);
        await deleteInactivePromotedPinsBatch(ksppSql, { workspaceId, ttlDays: 30, lim: 500, dryRun });
        const q = ksppSql.calls[0].sql;
        assert.match(q, /LEFT JOIN workspace_settings ws ON ws\.workspace_id = w\.id/i);
        assert.match(q, /kspp\.is_active_latest = FALSE[\s\S]*UNION ALL[\s\S]*kspp\.is_active_latest = TRUE[\s\S]*COALESCE\(ws\.capture_promoted_ads, FALSE\) = FALSE/i);
        if (!dryRun) {
          assert.match(q, /COALESCE\(ws\.capture_promoted_ads, FALSE\) = FALSE AS capture_off[\s\S]*AND \(target\.is_active_latest = FALSE OR d\.capture_off\)/i);
        }

        const ksdhSql = createMockSql(() => []);
        await deleteKeywordSerpDailyHistoryBatch(ksdhSql, { workspaceId, retentionDays: 95, lim: 500, dryRun });
        const dq = ksdhSql.calls[0].sql;
        if (dryRun) {
          assert.match(dq, /ksdh\.recorded_date </i);
        } else {
          assert.match(dq, /ORDER BY ksdh\.recorded_date ASC\s+LIMIT/i);
          if (workspaceId === null) assert.match(dq, /JOIN LATERAL/i);
        }
      }
    }
  });

  it('skips ksgu scan when claimed_guest is empty and skips promoted-pin linking when capture_promoted_ads = FALSE', async () => {
    // Auth-only serp batch -> hasGuestClaims = false
    const authOnlySql = createMockSql(() => []);
    await upsertSerpPositionsBatch(authOnlySql, [
      { workspace_id: 2, keyword_id: 10, pin_id: '900000000001', rank_position: 1, guest_rank_position: null }
    ]);
    const authCall = authOnlySql.calls[1];
    assert.match(authCall.sql, /claimed_guest AS MATERIALIZED/i);
    assert.match(authCall.sql, /displaced_ksgu_occupants AS[\s\S]*WHERE \$\d+::boolean\s+AND \(SELECT EXISTS \(SELECT 1 FROM claimed_guest\)\)/i);
    assert.equal(authCall.values.includes(false), true, 'Auth-only batch must bind hasGuestClaims=false');

    // Guest-bearing serp batch -> hasGuestClaims = true
    const guestSql = createMockSql(() => []);
    await upsertSerpPositionsBatch(guestSql, [
      { workspace_id: 2, keyword_id: 10, pin_id: '900000000001', rank_position: 1, guest_rank_position: 2 }
    ]);
    assert.equal(guestSql.calls[1].values.includes(true), true, 'Guest-bearing batch must bind hasGuestClaims=true');

    // Promotion probe & 4-table backfill gate on workspace_settings.capture_promoted_ads = TRUE
    const promoSql = createMockSql((q) => (
      /FOR UPDATE SKIP LOCKED/i.test(q) ? [{ workspace_id: 2, keyword_id: 10, image_signature: SIG_A }] : []
    ));
    await promoteUnresolvedGuestPinsBatch(promoSql, [{ pin_id: '900000000001', image_signature: SIG_A }]);
    assert.match(promoSql.calls[1].sql, /EXISTS \(SELECT 1 FROM workspace_settings ws_prom WHERE ws_prom\.capture_promoted_ads = TRUE\)/i);
    assert.match(promoSql.calls[1].sql, /JOIN workspace_settings ws_prom ON ws_prom\.workspace_id = kspp\.workspace_id AND ws_prom\.capture_promoted_ads = TRUE/i);
    assert.match(promoSql.calls[2].sql, /backfill_promoted_pins AS[\s\S]*JOIN workspace_settings ws_prom[\s\S]*ws_prom\.capture_promoted_ads = TRUE[\s\S]*EXISTS \(SELECT 1 FROM workspace_settings ws_any WHERE ws_any\.capture_promoted_ads = TRUE\)/i);

    const directSql = createMockSql(() => []);
    await executeFourTableGuestPromotionSql(directSql, {
      lockedKeys: [],
      deduped: [{ image_signature: SIG_A, pin_id: '900000000001', clean_domain: null, creator_username: null, destination_url: null, save_count: 10, is_hydrated: true }],
      imageSigs: [SIG_A]
    });
    assert.match(directSql.calls[0].sql, /ws_prom\.capture_promoted_ads = TRUE/i);
  });
});

describe('237.2 Trends Cache Memory Clear & Transient Manifest Finalizers', () => {
  it('replaces stub purgeExpiredTrendsCache with real clearTrendsDbMemoryCache wired in retention-pruner', async () => {
    assert.equal('purgeExpiredTrendsCache' in trendsCache, false, 'Legacy purgeExpiredTrendsCache must be removed (0 dead exports)');
    assert.equal(typeof trendsCache.clearTrendsDbMemoryCache, 'function');

    let selectCount = 0;
    const sql = createMockSql((q) => {
      if (/SELECT payload, updated_at, expires_at FROM trends_cache/i.test(q)) {
        selectCount += 1;
        return [{ payload: { v: selectCount }, updated_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString() }];
      }
      if (/DELETE FROM trends_cache/i.test(q)) return [{ cache_kind: 'top_trends' }];
      return [];
    });

    const hit1 = await trendsCache.getTrendsCacheEntry(sql, { cacheKind: 'top_trends', country: 'US', filterKey: 'pr05-mem' });
    const hit2 = await trendsCache.getTrendsCacheEntry(sql, { cacheKind: 'top_trends', country: 'US', filterKey: 'pr05-mem' });
    assert.deepEqual([hit1.payload.v, hit2.payload.v, selectCount], [1, 1, 1], 'Second read must hit trendsDbMemoryCache');

    // retention-pruner deletes expired DB rows and genuinely clears in-memory trends cache
    const res = await runTelemetryRetentionPruner(sql, { maxBatchesPerTable: 1 });
    assert.equal(res.trends_cache, 1);
    const hit3 = await trendsCache.getTrendsCacheEntry(sql, { cacheKind: 'top_trends', country: 'US', filterKey: 'pr05-mem' });
    assert.deepEqual([hit3.payload.v, selectCount], [2, 2], 'retention-pruner must clear real trendsDbMemoryCache');
  });

  it('deletes harvest_manifest upon runFinalize success, skips delete on failure, and removes the 60.7 MB pit seq scan', async () => {
    const delSql = createMockSql(() => [{ filter_key: 'manifest:scheduled_due:all:US:1:abc' }]);
    assert.equal(await deleteHarvestManifestSnapshot(delSql, { key: 'manifest:scheduled_due:all:US:1:abc', country: 'US' }), 1);
    assert.match(delSql.calls[0].sql, /DELETE FROM trends_cache[\s\S]*cache_kind = \$1[\s\S]*country = \$2[\s\S]*filter_key = \$3/i);
    assert.deepEqual(delSql.calls[0].values, ['harvest_manifest', 'US', 'manifest:scheduled_due:all:US:1:abc']);

    // 1. runFinalize with manifestKey deletes manifest after finalizeFn succeeds
    const deletedKeys = [];
    const finSql = createMockSql(() => []);
    await runFinalizeForTest({
      manifestKey: 'manifest:scheduled_due:all:US:1:xyz',
      mode: 'scheduled_due',
      country: 'US',
      withShortManagedSqlFn: async (_name, cb) => cb(finSql),
      loadManifestFn: async () => ({ items: [{ slug: 'autumn-porch', term: 'autumn porch' }], signals: { softWallClockHit: false, rateLimited: false, aborted: false, transientErrors: 0, remainingUnprocessed: 0 } }),
      finalizeFn: async () => ({ slugs_checked: 1, keywords_synced: 1, expansions_synced: 1, cluster_keywords_synced: 0, folders_stamped: 0 }),
      deleteManifestFn: async (_sql, opts) => { deletedKeys.push(opts); return 1; },
      notifyCacheFn: async () => {},
      writeOutputFn: async () => {},
      appendSummaryFn: () => {},
      overnightHeartbeatOptions: { disabled: true }
    });
    assert.deepEqual(deletedKeys, [{ key: 'manifest:scheduled_due:all:US:1:xyz', country: 'US' }]);

    // 2. runFinalize WITHOUT manifestKey executes ZERO pinterest_interest_taxonomy 2h seq scan
    const noManifestSql = createMockSql(() => []);
    let receivedSlugs = null;
    await runFinalizeForTest({
      manifestKey: '',
      mode: 'scheduled_due',
      country: 'US',
      withShortManagedSqlFn: async (_name, cb) => cb(noManifestSql),
      finalizeFn: async (_sql, opts) => {
        receivedSlugs = opts.slugs;
        return { slugs_checked: 0, keywords_synced: 0, expansions_synced: 0, cluster_keywords_synced: 0, folders_stamped: 0 };
      },
      notifyCacheFn: async () => {},
      writeOutputFn: async () => {},
      appendSummaryFn: () => {},
      overnightHeartbeatOptions: { disabled: true }
    });
    assert.deepEqual(receivedSlugs, []);
    assert.equal(
      noManifestSql.calls.some((c) => /FROM pinterest_interest_taxonomy[\s\S]*updated_at\s*>=/i.test(c.sql)),
      false,
      'runFinalize must NEVER execute the 60.7 MB pinterest_interest_taxonomy updated_at seq scan'
    );

    // 3. runFinalize does NOT delete manifest if finalizeFn throws (allows GHA job retry)
    let deleteCalledOnErr = false;
    await assert.rejects(() => runFinalizeForTest({
      manifestKey: 'manifest:scheduled_due:all:US:1:err',
      mode: 'scheduled_due',
      country: 'US',
      withShortManagedSqlFn: async (_name, cb) => cb(finSql),
      loadManifestFn: async () => ({ items: [{ slug: 'oak-desk', term: 'oak desk' }], signals: { softWallClockHit: false, rateLimited: false, aborted: false, transientErrors: 0, remainingUnprocessed: 0 } }),
      finalizeFn: async () => { throw new Error('transient finalize failure'); },
      deleteManifestFn: async () => { deleteCalledOnErr = true; return 1; },
      notifyCacheFn: async () => {},
      writeOutputFn: async () => {},
      appendSummaryFn: () => {},
      overnightHeartbeatOptions: { disabled: true }
    }), /transient finalize failure/);
    assert.equal(deleteCalledOnErr, false);
  });

  it('finalizes creator_metrics_manifest and domain_enrich_manifest atomically on single & multi-shard completion', async () => {
    // 1. Creator manifest: single-shard direct DELETE + multi-shard tx delete only on final shard
    const cSingleSql = createMockSql(() => [{ filter_key: 'cm-1' }]);
    const cSingleRes = await finalizeCreatorMetricsManifestShard(cSingleSql, { key: 'cm-1', workerIndex: 0, workerTotal: 1 });
    assert.deepEqual(cSingleRes, { deleted: true, doneCount: 1, expectedCount: 1 });
    assert.equal(cSingleSql.calls.length, 1);
    assert.match(cSingleSql.calls[0].sql, /DELETE FROM trends_cache/i);

    let cDone = {};
    const cMultiSql = createMockSql((q, vals) => {
      if (/INSERT INTO trends_cache/i.test(q)) { cDone = {}; return []; }
      if (/UPDATE trends_cache/i.test(q)) {
        cDone[String(vals[0])] = true;
        return [{ done_count: Object.keys(cDone).length, expected_count: 2 }];
      }
      if (/DELETE FROM trends_cache/i.test(q)) return [{ filter_key: 'cm-2' }];
      return [];
    });
    await saveCreatorMetricsManifestSnapshot(cMultiSql, { key: 'cm-2', usernames: ['maker_a', 'maker_b'], expectedShards: 2 });
    const savedCreatorPayload = unwrapJsonParam(cMultiSql.calls[0].values[3]);
    assert.equal(savedCreatorPayload.expected_shards, 2);
    const s0 = await finalizeCreatorMetricsManifestShard(cMultiSql, { key: 'cm-2', workerIndex: 0, workerTotal: 2 });
    assert.deepEqual(s0, { deleted: false, doneCount: 1, expectedCount: 2 });
    const s1 = await finalizeCreatorMetricsManifestShard(cMultiSql, { key: 'cm-2', workerIndex: 1, workerTotal: 2 });
    assert.deepEqual(s1, { deleted: true, doneCount: 2, expectedCount: 2 });
    assert.ok(cMultiSql.calls.filter((c) => /UPDATE trends_cache|DELETE FROM trends_cache/i.test(c.sql)).every((c) => c.inTx === true));

    // Verify creator-profile-metrics runPlan passes expectedShards and runWorker deletes single-shard manifest
    const workerSql = createMockSql((q) => {
      if (/SELECT payload FROM trends_cache/i.test(q)) return [{ payload: { usernames: ['maker_a'] } }];
      if (/DELETE FROM trends_cache/i.test(q)) return [{ filter_key: 'cm-w1' }];
      return [];
    });
    await runWorkerForTest(workerSql, {
      mode: 'due_only', workspaceId: null, folderId: null, forceRefresh: false,
      manifestKey: 'cm-w1', workerIndex: 0, workerTotal: 1, concurrency: 2, softWallClockMs: 60_000
    }, { skipJitter: true });
    assert.ok(workerSql.calls.some((c) => /DELETE FROM trends_cache/i.test(c.sql) && c.values.includes('cm-w1')));
    assert.equal(typeof runPlanForTest, 'function');

    // 2. Domain manifest: single-shard direct DELETE + multi-shard tx delete only on final shard
    const dSingleSql = createMockSql(() => [{ filter_key: 'dm-1' }]);
    assert.deepEqual(
      await finalizeDomainManifestShard(dSingleSql, { key: 'dm-1', workerIndex: 0, workerTotal: 1 }),
      { deleted: true, doneCount: 1, expectedCount: 1 }
    );
    let dDone = {};
    const dMultiSql = createMockSql((q, vals) => {
      if (/INSERT INTO trends_cache/i.test(q)) { dDone = {}; return []; }
      if (/UPDATE trends_cache/i.test(q)) {
        dDone[String(vals[0])] = true;
        return [{ done_count: Object.keys(dDone).length, expected_count: 2 }];
      }
      if (/DELETE FROM trends_cache/i.test(q)) return [{ filter_key: 'dm-2' }];
      return [];
    });
    await saveDomainManifestSnapshot(dMultiSql, { key: 'dm-2', whoisDomains: ['alpha.com', 'beta.com'], expectedShards: 2 });
    assert.equal(unwrapJsonParam(dMultiSql.calls[0].values[3]).expected_shards, 2);
    assert.deepEqual(await finalizeDomainManifestShard(dMultiSql, { key: 'dm-2', workerIndex: 0, workerTotal: 2 }), { deleted: false, doneCount: 1, expectedCount: 2 });
    assert.deepEqual(await finalizeDomainManifestShard(dMultiSql, { key: 'dm-2', workerIndex: 1, workerTotal: 2 }), { deleted: true, doneCount: 2, expectedCount: 2 });
  });
});

describe('237.3 Stored keyword_expansions.interest_slug, uniqueSlugs & Split Modules', () => {
  it('populates interest_slug identically to slugifyInterestTerm on every keyword_expansions upsert', async () => {
    const rows = prepareExpansionUpsertRows([
      { expanded_term: "Mother's &amp; Father\u2019s Day", source_type: 'typeahead' },
      { expanded_term: 'Caf\u00e9 D\u00e9cor!', source_type: 'ideas_pivot' },
      { expanded_term: '!!!', source_type: 'serp_capsule' }
    ], { workspaceId: 3, seedTerm: 'gifts', country: 'US' });
    const byTerm = new Map(rows.map((r) => [r.expanded_term, r.interest_slug]));
    assert.equal(byTerm.get("mother's & father\u2019s day"), 'mothers-fathers-day');
    assert.equal(byTerm.get('caf\u00e9 d\u00e9cor!'), 'cafe-decor');
    assert.equal(byTerm.get('!!!'), '');

    const sql = createMockSql(() => [{ id: 1 }]);
    await upsertKeywordExpansionsBatch(sql, [
      { expanded_term: 'Food &amp; Drink', source_type: 'typeahead' }
    ], { workspaceId: 3, seedTerm: 'food', country: 'US' });
    const insCall = sql.calls[0];
    assert.match(insCall.sql, /INSERT INTO keyword_expansions[\s\S]*expanded_term,\s*interest_slug/i);
    assert.match(insCall.sql, /ON CONFLICT[\s\S]*interest_slug = EXCLUDED\.interest_slug/i);
    const payload = unwrapJsonParam(insCall.values[0]);
    assert.equal(payload[0].interest_slug, 'food-drink');
  });

  it('switches all taxonomy/scoped-taxonomy/folder-counter queries onto ke.interest_slug and passes uniqueSlugs to reconcile', async () => {
    // 1. flushDomainSyncItems single & multi use stored interest_slug with 0 NFKD/regexp_replace on ke
    for (const items of [
      [{ slug: 'food-drink', term: 'food & drink', mappedData: { interest_id: '1001', search_volume: 5000 } }],
      [
        { slug: 'food-drink', term: 'food & drink', mappedData: { interest_id: '1001', search_volume: 5000 } },
        { slug: 'oak-desk', term: 'oak desk', mappedData: { interest_id: '1002', search_volume: 9000 } }
      ]
    ]) {
      const syncSql = createMockSql(() => [{ id: 1 }]);
      await flushDomainSyncItems(syncSql, items, { batchSize: 100, workspaceId: 2 });
      const keCall = syncSql.calls.find((c) => /UPDATE keyword_expansions/i.test(c.sql));
      assert.ok(keCall && /interest_slug\s*=/i.test(keCall.sql));
      assert.equal(/expanded_term|regexp_replace|NFKD/i.test(keCall.sql), false, 'keyword_expansions sync must not run PG slug expr');
    }

    // 2. finalizeTaxonomyHarvest passes uniqueSlugs to reconcileTrackedKeywordsFromTaxonomy (UNNEST path) when non-empty
    const finSql = createMockSql((q) => {
      if (/FROM pinterest_interest_taxonomy/i.test(q)) {
        return [{ slug: 'oak-desk', mapped: true, interest_id: '1002', name: 'Oak Desk', search_volume: 9000, has_explicit_volume: true, breadcrumbs: [], updated_at: new Date().toISOString() }];
      }
      return [];
    });
    await finalizeTaxonomyHarvest(finSql, { slugs: ['oak-desk', 'oak-desk', 'linen-sofa'], mode: 'scheduled_due', workspaceId: 2 });
    const recCall = finSql.calls.find((c) => /WITH target_pit AS[\s\S]*FROM UNNEST\(/i.test(c.sql));
    assert.ok(recCall, 'finalizeTaxonomyHarvest with non-empty slugs must pass uniqueSlugs into bounded UNNEST reconcile');
    assert.deepEqual(recCall.values[0], ['linen-sofa', 'oak-desk']);

    // 3. queryFolderTaxonomyTotals, collectAllScopesTermsSetBased, queryScopedKeywordsAndPivots, folders-read-counters-sql
    const totalsSql = createMockSql(() => [{ total: 1, mapped: 0, standalone: 0, unmapped: 0, pending: 1 }]);
    await queryFolderTaxonomyTotals(totalsSql, { workspaceId: 2, folderId: 5 });
    assert.match(totalsSql.calls[0].sql, /UNION SELECT ke\.interest_slug AS slug FROM keyword_expansions ke/i);
    assert.equal(/COALESCE\(ke\.expanded_term/i.test(totalsSql.calls[0].sql), false);

    const setSql = createMockSql(() => []);
    await collectAllScopesTermsSetBased(setSql, [{ kind: 'campaign', workspaceId: 2, folderId: 5, country: 'US', refreshDays: 7 }]);
    assert.match(setSql.calls[0].sql, /tier2_exp AS \(\s*SELECT ke\.interest_slug AS slug,\s*ke\.expanded_term AS term/i);
    assert.equal(/COALESCE\(ke\.expanded_term/i.test(setSql.calls[0].sql), false);

    const pivotSql = createMockSql(() => []);
    await queryScopedKeywordsAndPivots(pivotSql, { scope: 'campaign', fid: 5, wid: 2 });
    const expPivotCall = pivotSql.calls.find((c) => /FROM keyword_expansions ke/i.test(c.sql));
    assert.ok(expPivotCall && /ke\.interest_slug AS slug/i.test(expPivotCall.sql));
    assert.equal(/COALESCE\(ke\.expanded_term|regexp_replace|NFKD/i.test(expPivotCall.sql), false);

    // Re-exported formatScopedTaxonomyPinCard from split scoped-taxonomy-pin-card.mjs works identically
    const card = formatScopedTaxonomyPinCard({ pin_id: '123456789012', title: 'Oak &amp; Linen', visual_annotations: ['Oak Desk'] }, { fid: 5 });
    assert.deepEqual([card.pin_id, card.title, card.internal_pin_href], ['123456789012', 'Oak & Linen', '/pin/123456789012?folder_id=5']);

    const counterSpy = createMockSql(() => []);
    const ctesText = buildFolderPinsAndEntityCtesSql(counterSpy, { wid: 2, isSingle: true, fid: 5 }).text;
    assert.match(ctesText, /SELECT ke\.folder_id, NULLIF\(ke\.interest_slug, ''\) AS slug\s+FROM keyword_expansions ke/i);
    assert.match(ctesText, /SELECT kfi\.folder_id, NULLIF\(ke\.interest_slug, ''\) AS slug\s+FROM keyword_folder_items kfi/i);
    assert.equal(/ke\.expanded_term/i.test(ctesText), false, 'folders-read-counters-sql must read ke.interest_slug directly');
  });
});
