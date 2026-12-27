/**
 * tests/237-pr05-retention-taxonomy-batch.test.mjs
 *
 * PR-05 Offline Behavioral & SQL-Contract Suite (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. Promoted-ads retention leak closure (`settings-store`, `deleteInactivePromotedPinsBatch`,
 *     `deleteKeywordSerpDailyHistoryBatch`, `batch-writer-joins`, `batch-writer-promotion-sql`).
 *  2. Trends cache dead-export removal (`clearTrendsDbMemoryCache` removed), `STAGE1_RESULT`
 *     harvest manifest gating (delete LAST after outputs), and `trends-cache-manifest-ssot.mjs`
 *     (single-shard delete vs aborted skip vs multi-shard zero-UPDATE 7200s TTL retention).
 *  3. Stored `keyword_expansions.interest_slug` write/read parity including all 6
 *     `fanout-taxonomy-due-sql` / `probeTaxonomyDue` branches & `skipEmptyReconcile`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { updateWorkspaceSettings } from '../src/modules/workspaces/settings-store.mjs';
import { deleteInactivePromotedPinsBatch } from '../src/modules/system/retention-pruner-class-a-queries.mjs';
import { deleteKeywordSerpDailyHistoryBatch } from '../src/modules/system/retention-pruner-queries.mjs';
import { runTelemetryRetentionPruner } from '../src/modules/system/retention-pruner.mjs';
import {
  upsertSerpPositionsBatch,
  promoteUnresolvedGuestPinsBatch
} from '../src/modules/pins/batch-writer-joins.mjs';
import { executeFourTableGuestPromotionSql } from '../src/modules/pins/batch-writer-promotion-sql.mjs';
import * as trendsCache from '../src/modules/keywords/trends-cache.mjs';
import { inspectStaticImportClosure } from '../scripts/check-module-dag.mjs';
import { sliceItemsForShard } from '../src/utils.mjs';
import {
  TRANSIENT_MANIFEST_TTL_SECONDS,
  finalizeSingleShardManifestSafe
} from '../scripts/lib/trends-cache-manifest-ssot.mjs';
import { deleteHarvestManifestSnapshot } from '../scripts/lib/taxonomy-manifest-planner.mjs';
import { runFinalizeForTest } from '../scripts/taxonomy-harvester.mjs';
import {
  CREATOR_METRICS_MANIFEST_CACHE_KIND,
  saveCreatorMetricsManifestSnapshot
} from '../scripts/lib/creator-profile-metrics-manifest.mjs';
import { runPlanForTest, runWorkerForTest } from '../scripts/creator-profile-metrics.mjs';
import {
  DOMAIN_MANIFEST_CACHE_KIND,
  saveDomainManifestSnapshot
} from '../scripts/lib/domain-enrich-manifest.mjs';
import { runDomainEnrichForTest } from '../scripts/domain-enrich.mjs';
import { prepareExpansionUpsertRows } from '../src/modules/keywords/expansion-engine-helpers.mjs';
import { upsertKeywordExpansionsBatch } from '../src/modules/keywords/expansion-engine.mjs';
import { flushDomainSyncItems, finalizeTaxonomyHarvest } from '../src/modules/keywords/taxonomy-harvester-sync.mjs';
import { queryFolderTaxonomyTotals } from '../src/modules/keywords/taxonomy-harvester-queries.mjs';
import { collectAllScopesTermsSetBased } from '../src/modules/keywords/taxonomy-set-based-queries.mjs';
import { buildTaxonomyTermsCteSql } from '../src/modules/fanout/fanout-taxonomy-due-sql.mjs';
import { probeTaxonomyDue } from '../src/modules/fanout/fanout-due-probes.mjs';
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
          capture_promoted_ads: currentCaptured, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true, pin_graph_rules: {}
        }];
      }
      if (/INSERT INTO workspace_settings/i.test(q)) {
        return [{ workspace_id: 7, capture_promoted_ads: !currentCaptured, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true, pin_graph_rules: {} }];
      }
      return [];
    });

    const offSql = mkSettingsSql(true);
    const savedOff = await updateWorkspaceSettings(offSql, 7, { capture_promoted_ads: false });
    assert.equal(savedOff.capture_promoted_ads, false);
    assert.equal(offSql.calls.length, 3);
    assert.ok(offSql.calls.every((c) => c.inTx === true), 'All 3 queries must run inside one atomic transaction');
    assert.match(offSql.calls[0].sql, /FROM workspace_settings[\s\S]*FOR UPDATE/i);
    assert.equal(offSql.calls[1].paramOids.filter((o) => o === 3802).length, 1, 'Must bind pin_graph_rules JSONB param via jsonbParam(tx, val)');
    assert.match(offSql.calls[2].sql, /ORDER BY workspace_id ASC, keyword_id ASC, ad_identity_key ASC\s+FOR UPDATE[\s\S]*UPDATE keyword_serp_promoted_pins kspp[\s\S]*SET is_active_latest = FALSE/i);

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
    const authOnlySql = createMockSql(() => []);
    await upsertSerpPositionsBatch(authOnlySql, [
      { workspace_id: 2, keyword_id: 10, pin_id: '900000000001', rank_position: 1, guest_rank_position: null }
    ]);
    const authCall = authOnlySql.calls[1];
    assert.match(authCall.sql, /claimed_guest AS MATERIALIZED/i);
    assert.match(authCall.sql, /displaced_ksgu_occupants AS[\s\S]*WHERE \$\d+::boolean\s+AND \(SELECT EXISTS \(SELECT 1 FROM claimed_guest\)\)/i);
    assert.equal(authCall.values.includes(false), true, 'Auth-only batch must bind hasGuestClaims=false');

    const guestSql = createMockSql(() => []);
    await upsertSerpPositionsBatch(guestSql, [
      { workspace_id: 2, keyword_id: 10, pin_id: '900000000001', rank_position: 1, guest_rank_position: 2 }
    ]);
    assert.equal(guestSql.calls[1].values.includes(true), true, 'Guest-bearing batch must bind hasGuestClaims=true');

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

describe('237.2 Trends Cache Hygiene, STAGE1_RESULT Gate & Manifest SSOT', () => {
  it('removes dead-in-Fastify clearTrendsDbMemoryCache while keeping retention DB purge & cache-registry eviction intact', async () => {
    assert.equal('purgeExpiredTrendsCache' in trendsCache, false, 'Legacy purgeExpiredTrendsCache must stay removed');
    assert.equal('clearTrendsDbMemoryCache' in trendsCache, false, 'CLI-only clearTrendsDbMemoryCache export must be removed');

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

    const res = await runTelemetryRetentionPruner(sql, { maxBatchesPerTable: 1 });
    assert.equal(res.trends_cache, 1);
    trendsCache.invalidateTaxonomyCache();
    const hit3 = await trendsCache.getTrendsCacheEntry(sql, { cacheKind: 'top_trends', country: 'US', filterKey: 'pr05-mem' });
    assert.deepEqual([hit3.payload.v, selectCount], [2, 2], 'invalidateTaxonomyCache must evict trendsDbMemoryCache');
  });

  it('gates harvest_manifest deletion on STAGE1_RESULT, deletes LAST after writeOutputFn, and passes skipEmptyReconcile when empty', async () => {
    const delSql = createMockSql(() => [{ filter_key: 'manifest:scheduled_due:all:US:1:abc' }]);
    assert.equal(await deleteHarvestManifestSnapshot(delSql, { key: 'manifest:scheduled_due:all:US:1:abc', country: 'US' }), 1);
    assert.match(delSql.calls[0].sql, /DELETE FROM trends_cache[\s\S]*cache_kind = \$1[\s\S]*country = \$2[\s\S]*filter_key = \$3/i);
    assert.deepEqual(delSql.calls[0].values, ['harvest_manifest', 'US', 'manifest:scheduled_due:all:US:1:abc']);

    const finSql = createMockSql(() => []);
    const baseOpts = {
      manifestKey: 'manifest:scheduled_due:all:US:1:xyz',
      mode: 'scheduled_due',
      country: 'US',
      withShortManagedSqlFn: async (_name, cb) => cb(finSql),
      loadManifestFn: async () => ({ items: [{ slug: 'autumn-porch', term: 'autumn porch' }], signals: { softWallClockHit: false, rateLimited: false, aborted: false, transientErrors: 0, remainingUnprocessed: 0 } }),
      finalizeFn: async () => ({ slugs_checked: 1, keywords_synced: 1, expansions_synced: 1, cluster_keywords_synced: 0, folders_stamped: 0 }),
      notifyCacheFn: async () => {},
      writeOutputFn: async () => {},
      appendSummaryFn: () => {},
      overnightHeartbeatOptions: { disabled: true }
    };

    // 1. STAGE1_RESULT=success deletes manifest STRICTLY LAST after finalizeFn & writeOutputFn
    const prevStage1 = process.env.STAGE1_RESULT;
    try {
      process.env.STAGE1_RESULT = 'success';
      const order = [];
      await runFinalizeForTest({
        ...baseOpts,
        finalizeFn: async (_sql, opts) => {
          order.push(`finalize:${opts.skipEmptyReconcile}`);
          return { slugs_checked: 1, keywords_synced: 1, expansions_synced: 1, cluster_keywords_synced: 0, folders_stamped: 0 };
        },
        writeOutputFn: async (k) => { order.push(`output:${k}`); },
        notifyCacheFn: async () => { order.push('notifyCache'); },
        deleteManifestFn: async (_sql, opts) => { order.push(`delete:${opts.key}:${opts.country}`); return 1; }
      });
      assert.equal(order[0], 'finalize:false');
      assert.equal(order.at(-1), 'delete:manifest:scheduled_due:all:US:1:xyz:US', 'Manifest delete must run LAST after writeOutputFn & notifyCache');
      assert.ok(order.indexOf('output:resume_capped') < order.length - 1);

      // 2. STAGE1_RESULT=failure & cancelled preserve harvest_manifest for GHA "Re-run failed jobs"
      for (const badStatus of ['failure', 'cancelled']) {
        process.env.STAGE1_RESULT = badStatus;
        let deleted = false;
        await runFinalizeForTest({
          ...baseOpts,
          deleteManifestFn: async () => { deleted = true; return 1; }
        });
        assert.equal(deleted, false, `STAGE1_RESULT=${badStatus} must preserve harvest_manifest`);
      }

      // 3. writeOutputFn failure preserves harvest_manifest
      process.env.STAGE1_RESULT = 'success';
      let deletedAfterOutErr = false;
      await assert.rejects(() => runFinalizeForTest({
        ...baseOpts,
        writeOutputFn: async () => { throw new Error('GITHUB_OUTPUT write failed'); },
        deleteManifestFn: async () => { deletedAfterOutErr = true; return 1; }
      }), /GITHUB_OUTPUT write failed/);
      assert.equal(deletedAfterOutErr, false);
    } finally {
      if (prevStage1 === undefined) delete process.env.STAGE1_RESULT;
      else process.env.STAGE1_RESULT = prevStage1;
    }

    // 4. Empty manifestKey skips 2h pit seq scan & passes skipEmptyReconcile: true
    const noManifestSql = createMockSql(() => []);
    let capturedOpts = null;
    await runFinalizeForTest({
      ...baseOpts,
      manifestKey: '',
      withShortManagedSqlFn: async (_name, cb) => cb(noManifestSql),
      finalizeFn: async (_sql, opts) => {
        capturedOpts = opts;
        return { slugs_checked: 0, keywords_synced: 0, expansions_synced: 0, cluster_keywords_synced: 0, folders_stamped: 0 };
      },
      deleteManifestFn: async () => { throw new Error('must not delete empty manifestKey'); }
    });
    assert.deepEqual([capturedOpts.slugs, capturedOpts.skipEmptyReconcile], [[], true]);
    assert.equal(noManifestSql.calls.some((c) => /FROM pinterest_interest_taxonomy[\s\S]*updated_at\s*>=/i.test(c.sql)), false);
  });

  it('enforces single-shard delete, aborted skip, and multi-shard zero-UPDATE 7200s TTL retention across manifest SSOT & workers', async () => {
    const closure = inspectStaticImportClosure('scripts/lib/trends-cache-manifest-ssot.mjs', process.cwd());
    assert.equal(closure.ok, true, `trends-cache-manifest-ssot must have 0 third-party imports: ${JSON.stringify(closure)}`);
    assert.deepEqual(sliceItemsForShard(['a', 'b', 'c', 'd', 'e'], 1, 2), ['b', 'd']);
    assert.equal(TRANSIENT_MANIFEST_TTL_SECONDS, 7200);

    // 1. Direct SSOT finalizer: single-shard deletes, multi-shard performs 0 DB writes, aborted skips
    const ssotSingleSql = createMockSql(() => [{ filter_key: 'cm-1' }]);
    assert.deepEqual(
      await finalizeSingleShardManifestSafe(ssotSingleSql, { cacheKind: CREATOR_METRICS_MANIFEST_CACHE_KIND, key: 'cm-1', workerTotal: 1 }),
      { deleted: true, skippedReason: null }
    );
    assert.equal(ssotSingleSql.calls.length, 1);
    assert.match(ssotSingleSql.calls[0].sql, /DELETE FROM trends_cache/i);

    const ssotMultiSql = createMockSql(() => []);
    assert.deepEqual(
      await finalizeSingleShardManifestSafe(ssotMultiSql, { cacheKind: DOMAIN_MANIFEST_CACHE_KIND, key: 'dm-2', workerTotal: 4 }),
      { deleted: false, skippedReason: 'multi_shard_ttl' }
    );
    assert.equal(ssotMultiSql.calls.length, 0, 'Multi-shard run must issue 0 UPDATE/DELETE queries on trends_cache');

    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const ssotAbortSql = createMockSql(() => []);
    assert.deepEqual(
      await finalizeSingleShardManifestSafe(ssotAbortSql, { cacheKind: CREATOR_METRICS_MANIFEST_CACHE_KIND, key: 'cm-ab', workerTotal: 1, signal: abortedCtrl.signal }),
      { deleted: false, skippedReason: 'aborted' }
    );
    assert.equal(ssotAbortSql.calls.length, 0, 'Aborted single-shard run must skip manifest deletion');

    // 2. Real runPlanForTest + saveCreatorMetricsManifestSnapshot & saveDomainManifestSnapshot use 7200s TTL with 0 completed_shards
    const planSql = createMockSql((q) => (/FROM competitor_profiles|FROM folder_competitor_items|AS username/i.test(q) ? [{ username: 'maker_a' }, { username: 'maker_b' }] : []));
    const planOut = await runPlanForTest(planSql, {
      mode: 'due_only', workspaceId: 2, folderId: null, forceRefresh: false, triggerSource: 'manual', env: {}
    });
    assert.deepEqual([planOut.hasDue, planOut.dueCount, planOut.shardCount], [true, 2, 1]);
    assert.match(planOut.manifestKey, /^creator-metrics-manifest:due_only:w2:/);
    const savedPlanCall = planSql.calls.find((c) => /INSERT INTO trends_cache/i.test(c.sql));
    assert.equal(savedPlanCall.values[4], 7200, 'creator_metrics_manifest must persist bounded 7200s TTL');
    const savedCreatorPayload = unwrapJsonParam(savedPlanCall.values[3]);
    assert.equal('completed_shards' in savedCreatorPayload, false, 'Must not store completed_shards');
    assert.equal('expected_shards' in savedCreatorPayload, false, 'Must not store expected_shards');

    const domSaveSql = createMockSql(() => []);
    await saveDomainManifestSnapshot(domSaveSql, { key: 'dm-ttl', whoisDomains: ['alpha.com', 'beta.com'] });
    assert.equal(domSaveSql.calls[0].values[4], 7200, 'domain_enrich_manifest must persist bounded 7200s TTL');
    const savedDomPayload = unwrapJsonParam(domSaveSql.calls[0].values[3]);
    assert.equal('completed_shards' in savedDomPayload, false);
    assert.equal('expected_shards' in savedDomPayload, false);

    // 3. creator-profile-metrics runWorkerForTest: single-shard deletes, aborted skips, multi-shard zero-UPDATE/DELETE
    const mkCreatorWorkerSql = () => createMockSql((q) => {
      if (/SELECT payload FROM trends_cache/i.test(q)) return [{ payload: { usernames: ['maker_a', 'maker_b'] } }];
      if (/DELETE FROM trends_cache/i.test(q)) return [{ filter_key: 'cm-w' }];
      return [];
    });
    const baseCreatorCfg = { mode: 'due_only', workspaceId: null, folderId: null, forceRefresh: false, manifestKey: 'cm-w', workerIndex: 0, concurrency: 2, softWallClockMs: 60_000 };
    const cwSingle = mkCreatorWorkerSql();
    await runWorkerForTest(cwSingle, { ...baseCreatorCfg, workerTotal: 1 }, { skipJitter: true });
    assert.ok(cwSingle.calls.some((c) => /DELETE FROM trends_cache/i.test(c.sql) && c.values.includes('cm-w')));

    const cwAborted = mkCreatorWorkerSql();
    await runWorkerForTest(cwAborted, { ...baseCreatorCfg, workerTotal: 1 }, { skipJitter: true, signal: abortedCtrl.signal });
    assert.equal(cwAborted.calls.some((c) => /DELETE FROM trends_cache|UPDATE trends_cache/i.test(c.sql)), false, 'Aborted creator worker must skip manifest delete');

    const cwMulti = mkCreatorWorkerSql();
    await runWorkerForTest(cwMulti, { ...baseCreatorCfg, workerTotal: 4 }, { skipJitter: true });
    assert.equal(cwMulti.calls.some((c) => /DELETE FROM trends_cache|UPDATE trends_cache/i.test(c.sql)), false, 'Multi-shard creator worker must not UPDATE or DELETE trends_cache');

    // 4. domain-enrich runDomainEnrichForTest: single-shard deletes, aborted skips, multi-shard zero-UPDATE/DELETE
    const mkDomWorkerSql = () => createMockSql((q) => {
      if (/SELECT payload FROM trends_cache/i.test(q)) return [{ payload: { whois_domains: [], ads_domains: ['alpha.com'] } }];
      if (/DELETE FROM trends_cache/i.test(q)) return [{ filter_key: 'dm-w' }];
      return [];
    });
    const domRunOpts = (sqlClient, signal) => ({ sqlClient, signal, overnightHeartbeat: false, registerSignalHandlers: false, enableHttpKeepAlive: false, env: {} });
    const dwSingle = mkDomWorkerSql();
    await runDomainEnrichForTest(['--mode=whois', '--manifest-key=dm-w', '--worker-total=1', '--worker-index=0'], domRunOpts(dwSingle));
    assert.ok(dwSingle.calls.some((c) => /DELETE FROM trends_cache/i.test(c.sql) && c.values.includes('dm-w')));

    const dwAborted = mkDomWorkerSql();
    await runDomainEnrichForTest(['--mode=whois', '--manifest-key=dm-w', '--worker-total=1', '--worker-index=0'], domRunOpts(dwAborted, abortedCtrl.signal));
    assert.equal(dwAborted.calls.some((c) => /DELETE FROM trends_cache|UPDATE trends_cache/i.test(c.sql)), false, 'Aborted domain worker must skip manifest delete');

    const dwMulti = mkDomWorkerSql();
    await runDomainEnrichForTest(['--mode=whois', '--manifest-key=dm-w', '--worker-total=4', '--worker-index=0'], domRunOpts(dwMulti));
    assert.equal(dwMulti.calls.some((c) => /DELETE FROM trends_cache|UPDATE trends_cache/i.test(c.sql)), false, 'Multi-shard domain worker must not UPDATE or DELETE trends_cache');

    // Verify saveCreatorMetricsManifestSnapshot returns saved:true with 7200s TTL directly
    const directCreatorSaveSql = createMockSql(() => []);
    const csRes = await saveCreatorMetricsManifestSnapshot(directCreatorSaveSql, { key: 'cm-direct', usernames: ['maker_a'] });
    assert.deepEqual([csRes.saved, directCreatorSaveSql.calls[0].values[4]], [true, 7200]);
  });
});

describe('237.3 Stored keyword_expansions.interest_slug, Due-Probe & skipEmptyReconcile', () => {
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
    assert.equal(unwrapJsonParam(insCall.values[0])[0].interest_slug, 'food-drink');
  });

  it('projects ke.interest_slug directly across all 6 fanout-taxonomy-due-sql branches & skips empty reconcile when requested', async () => {
    // 1. All 6 keyword_expansions branches in buildTaxonomyTermsCteSql + probeTaxonomyDue read ke.interest_slug directly
    const planFull = {
      minKwRefreshDays: 7,
      wsPolicy: { refreshDays: 14 },
      activeFolderIds: [5],
      activeFolderRefreshDays: [7],
      includeStandalone: true,
      presence: { hasExpansions: true }
    };
    const renderTerms = (args) => {
      const s = createMockSql(() => []);
      return buildTaxonomyTermsCteSql(s, args).text;
    };
    const fidSql = renderTerms({ wid: 2, fid: 5, kid: null, plan: planFull });
    const kidSql = renderTerms({ wid: 2, fid: null, kid: 11, plan: planFull });
    const wsSql = renderTerms({ wid: 2, fid: null, kid: null, plan: planFull });
    for (const [label, txt, expectedBranches] of [
      ['folder', fidSql, 2],
      ['keyword', kidSql, 1],
      ['workspace', wsSql, 3]
    ]) {
      assert.equal(/ke\.expanded_term/i.test(txt), false, `${label} CTE must not project ke.expanded_term`);
      assert.equal((txt.match(/ke\.interest_slug::text AS slug_val/gi) || []).length, expectedBranches, `${label} CTE must project ke.interest_slug across all ${expectedBranches} branches`);
      assert.equal((txt.match(/ke\.interest_slug\s*<>\s*''/gi) || []).length, expectedBranches, `${label} CTE must filter ke.interest_slug <> ''`);
    }

    const probeSql = createMockSql((q) => {
      if (/FROM workspace_settings ws/i.test(q)) return [{ taxonomy_refresh_days: 7, taxonomy_scope_include_related: true, has_expansions: true }];
      if (/FROM keyword_folders kf/i.test(q)) return [{ folder_id: 5, folder_meta: {}, folder_keyword_ids: [11] }];
      return [];
    });
    await probeTaxonomyDue(probeSql, { workspaceId: 2 });
    const kwProbeCall = probeSql.calls.find((c) => /FROM slugged s/i.test(c.sql));
    assert.ok(kwProbeCall, 'probeTaxonomyDue must execute keyword/expansion CTE');
    assert.match(kwProbeCall.sql, /exp_slugs AS[\s\S]*ke\.interest_slug::text AS slug_val[\s\S]*UNION ALL\s+SELECT es\.slug_val, es\.eff_days FROM exp_slugs es/i);
    assert.equal(/ke\.expanded_term/i.test(kwProbeCall.sql), false, 'probeTaxonomyDue must not slugify ke.expanded_term');

    // 2. flushDomainSyncItems uses stored interest_slug with 0 NFKD/regexp_replace on ke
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
      assert.equal(/expanded_term|regexp_replace|NFKD/i.test(keCall.sql), false);
    }

    // 3. finalizeTaxonomyHarvest: non-empty uniqueSlugs -> UNNEST reconcile; empty + skipEmptyReconcile -> skip; empty default -> full reconcile
    const finSql = createMockSql((q) => (
      /FROM pinterest_interest_taxonomy/i.test(q)
        ? [{ slug: 'oak-desk', mapped: true, interest_id: '1002', name: 'Oak Desk', search_volume: 9000, has_explicit_volume: true, breadcrumbs: [], updated_at: new Date().toISOString() }]
        : []
    ));
    await finalizeTaxonomyHarvest(finSql, { slugs: ['oak-desk', 'oak-desk', 'linen-sofa'], mode: 'scheduled_due', workspaceId: 2 });
    const recCall = finSql.calls.find((c) => /WITH target_pit AS[\s\S]*FROM UNNEST\(/i.test(c.sql));
    assert.ok(recCall);
    assert.deepEqual(recCall.values[0], ['linen-sofa', 'oak-desk']);

    const skipRecSql = createMockSql((q) => (/UPDATE tracked_keywords/i.test(q) ? [{ id: 1 }] : []));
    const skipRes = await finalizeTaxonomyHarvest(skipRecSql, { slugs: [], mode: 'scheduled_due', workspaceId: 2, skipEmptyReconcile: true });
    assert.equal(skipRes.keywords_synced, 0);
    assert.equal(skipRecSql.calls.some((c) => /UPDATE tracked_keywords/i.test(c.sql)), false, 'skipEmptyReconcile: true with slugs=[] must skip full tracked_keywords reconcile');

    const defaultRecSql = createMockSql((q) => (/UPDATE tracked_keywords/i.test(q) ? [{ id: 1 }] : []));
    const defaultRes = await finalizeTaxonomyHarvest(defaultRecSql, { slugs: [], mode: 'scheduled_due', workspaceId: 2 });
    assert.equal(defaultRes.keywords_synced, 1, 'Default skipEmptyReconcile: false preserves Stage-0 empty reconcile contract');

    // 4. queryFolderTaxonomyTotals, collectAllScopesTermsSetBased, queryScopedKeywordsAndPivots, folders-read-counters-sql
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

    const card = formatScopedTaxonomyPinCard({ pin_id: '123456789012', title: 'Oak &amp; Linen', visual_annotations: ['Oak Desk'] }, { fid: 5 });
    assert.deepEqual([card.pin_id, card.title, card.internal_pin_href], ['123456789012', 'Oak & Linen', '/pin/123456789012?folder_id=5']);

    const counterSpy = createMockSql(() => []);
    const ctesText = buildFolderPinsAndEntityCtesSql(counterSpy, { wid: 2, isSingle: true, fid: 5 }).text;
    assert.match(ctesText, /SELECT ke\.folder_id, NULLIF\(ke\.interest_slug, ''\) AS slug\s+FROM keyword_expansions ke/i);
    assert.match(ctesText, /SELECT kfi\.folder_id, NULLIF\(ke\.interest_slug, ''\) AS slug\s+FROM keyword_folder_items kfi/i);
    assert.equal(/ke\.expanded_term/i.test(ctesText), false);
  });
});
