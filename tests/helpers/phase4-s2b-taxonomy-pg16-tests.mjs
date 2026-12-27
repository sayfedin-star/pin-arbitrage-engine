/**
 * tests/helpers/phase4-s2b-taxonomy-pg16-tests.mjs
 *
 * Behavioral test suite for Wave-1 Vertical 4 (`harvester-settings`):
 * - Stage-0 dynamic volume routing (`0` noop, `<= 200` inline, `> 200` `2..20` sharded)
 * - Deterministic `trends_cache` (`MANIFEST_KEY`) snapshot round-trip & disjoint balanced shard slicing
 * - Stage-1 `--from-manifest` (`0` discovery SQL, `0` DB during HTTP, cache-only write)
 * - Stage-2 consolidated `--finalize` domain back-sync, true folder totals & VPS invalidate
 * - Differentiated `7d` active vs `60d` pin annotation cooldowns (`0` delay on `pending`) & uncapped `campaign_sync`
 * - Deterministic `resolveTunnelTransportTier` & `runTunnelCliLauncher` lifecycle (`0` legacy `db-managed-tunnel`)
 * (< 445 LOC, 0 node:fs).
 */

import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { sliceItemsForShard } from '../../src/utils.mjs';
import {
  buildHarvestManifestSnapshotKey,
  saveHarvestManifestSnapshot,
  loadHarvestManifestSnapshot,
  computeDynamicShardPlan
} from '../../scripts/lib/taxonomy-manifest-planner.mjs';
import {
  resolveTunnelTransportTier,
  runTunnelCliLauncher
} from '../../scripts/lib/db-ws-tunnel-launcher.mjs';
import {
  collectShardedGlobalDueTerms
} from '../../src/modules/keywords/taxonomy-harvester-queries.mjs';
import {
  harvestTermsFromManifest,
  finalizeTaxonomyHarvest,
  notifyVpsCacheInvalidate,
  dispatchOrRunTaxonomySync
} from '../../src/modules/keywords/taxonomy-harvester-core.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';

export function registerPhase4S2bTaxonomyFleetTests() {
  describe('51D. Stage-0 Dynamic Volume Routing & Unified DB MANIFEST_KEY Snapshot Store', () => {
    it('routes 0->noop and scales 1..12 interactive/cron & 1..6 fanout dynamic shards accurately', () => {
      assert.deepEqual(computeDynamicShardPlan(0), { strategy: 'noop', shardCount: 0, shards: [] });
      assert.deepEqual(computeDynamicShardPlan(1), {
        strategy: 'sharded', shardCount: 1, shards: [{ worker_index: 0, worker_total: 1, shard_slot: 1 }], maxShards: 12, lane: 'interactive'
      });
      const p3 = computeDynamicShardPlan(250);
      assert.equal(p3.strategy, 'sharded');
      assert.deepEqual(p3.shards, [
        { worker_index: 0, worker_total: 3, shard_slot: 1 },
        { worker_index: 1, worker_total: 3, shard_slot: 2 },
        { worker_index: 2, worker_total: 3, shard_slot: 3 }
      ]);
      assert.deepEqual([100, 200, 1000, 5000].map((n) => computeDynamicShardPlan(n).shardCount), [1, 2, 10, 12]);
      assert.deepEqual(
        [1, 150, 500, 1000].map((n) => computeDynamicShardPlan(n, { triggerSource: 'fanout' }).shardCount),
        [1, 2, 5, 6]
      );
    });

    it('round-trips trends_cache MANIFEST_KEY snapshots with dedup, fail-closed required load, and disjoint balanced shard slicing', async () => {
      let stored = null;
      const snapSql = createMockSql((q, vals) => {
        if (/INSERT INTO trends_cache/i.test(q)) {
          const raw = vals[3]?.value ?? vals[3];
          stored = typeof raw === 'string' ? JSON.parse(raw) : raw;
          return [];
        }
        if (/FROM trends_cache/i.test(q)) return stored ? [{ payload: stored }] : [];
        return [];
      });
      assert.equal((await saveHarvestManifestSnapshot(snapSql, { key: 'manifest:empty', items: [] })).saved, false);
      assert.deepEqual(await loadHarvestManifestSnapshot(snapSql, { key: '' }), []);
      await assert.rejects(() => loadHarvestManifestSnapshot(snapSql, { key: 'manifest:missing', required: true }), /missing, expired, or empty/i);

      const input = Array.from({ length: 450 }, (_, i) => ({
        slug: `healthy-dinner-idea-${i}`,
        term: `Healthy Dinner Idea ${i}`
      }));
      input.push({ slug: 'healthy-dinner-idea-0', term: 'Duplicate Should Dedup' });

      const key = buildHarvestManifestSnapshotKey({ mode: 'scheduled_due', country: 'US' });
      const saved = await saveHarvestManifestSnapshot(snapSql, { key, items: input, country: 'US' });
      assert.deepEqual([saved.saved, saved.count], [true, 450]);

      const decoded = await loadHarvestManifestSnapshot(snapSql, { key, country: 'US', required: true });
      assert.equal(decoded.length, 450);
      assert.deepEqual(decoded[0], { slug: 'healthy-dinner-idea-0', term: 'Healthy Dinner Idea 0' });
      assert.deepEqual(decoded[449], { slug: 'healthy-dinner-idea-449', term: 'Healthy Dinner Idea 449' });

      const seen = new Set();
      const counts = [];
      for (let wi = 0; wi < 20; wi++) {
        const part = sliceItemsForShard(decoded, wi, 20);
        counts.push(part.length);
        for (const item of part) {
          assert.equal(seen.has(item.slug), false, `Manifest slice collision on ${item.slug}`);
          seen.add(item.slug);
        }
      }
      assert.equal(seen.size, 450);
      assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, 'Manifest shards must stay balanced within ±1');
    });
  });

  describe('51E. Stage-1 Zero-Discovery Manifest Harvest & Stage-2 Consolidated Finalization', () => {
    it('executes 0 discovery SQL, 0 DB during HTTP harvest, and cache-only writes on --from-manifest shards', async () => {
      const manifest = [
        { slug: 'sheet-pan-chicken', term: 'Sheet Pan Chicken' },
        { slug: 'oven-baked-salmon', term: 'Oven Baked Salmon' },
        { slug: 'ghost-term-404', term: 'Ghost Term 404' },
        { slug: 'transient-glitch', term: 'Transient Glitch' }
      ];
      await assert.rejects(() => harvestTermsFromManifest('not-an-array'), TypeError);

      const timeline = [];
      const sqlQueries = [];
      const writtenCacheRows = [];
      const writeSql = createMockSql((q, vals) => {
        sqlQueries.push(q);
        timeline.push('db_write');
        for (const v of vals) {
          const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
          const parsed = typeof raw === 'string' && raw.startsWith('[') ? JSON.parse(raw) : raw;
          if (Array.isArray(parsed) && parsed.length && parsed[0] && 'slug' in parsed[0]) writtenCacheRows.push(...parsed);
        }
        return [];
      });

      const summary = await harvestTermsFromManifest(manifest, {
        workerIndex: 0,
        workerTotal: 2, // Takes indices 0 ('sheet-pan-chicken') & 2 ('ghost-term-404')
        concurrency: 1,
        jitterMinMs: 0,
        jitterMaxMs: 0,
        withWriteSqlFn: async (cb) => {
          timeline.push('db_open');
          const res = await cb(writeSql);
          timeline.push('db_close');
          return res;
        },
        fetchOutcomeFn: async (term) => {
          timeline.push(`http:${term}`);
          if (term === 'Sheet Pan Chicken') {
            return {
              outcome: 'mapped', found: true, transient_error: false, http_status: 200,
              data: { id: '98001', name: 'Sheet Pan Chicken', url_name: 'sheet-pan-chicken', internal_search_count: 0, has_explicit_volume: true, feed_update_time: '2026-12-09T12:00:00Z', seo_breadcrumbs: ['Food', 'Dinner'] }
            };
          }
          return { outcome: 'unmapped', found: false, transient_error: false, http_status: 404, reason: 'http_404' };
        }
      });

      const mappedWrite = writtenCacheRows.find((r) => r.slug === 'sheet-pan-chicken');
      assert.deepEqual([mappedWrite?.search_volume, mappedWrite?.has_explicit_volume, mappedWrite?.url_name, mappedWrite?.mapped], [0, true, 'sheet-pan-chicken', true], 'P1-2: shard must preserve explicit 0, has_explicit_volume, url_name & mapped');

      assert.equal(summary.manifest_total, 4);
      assert.equal(summary.shard_due_count, 2);
      assert.equal(summary.processed, 2);
      assert.equal(summary.mapped, 1);
      assert.equal(summary.unmapped, 1);
      assert.equal(summary.cache_written, 2);
      assert.equal(summary.keywords_synced, 0);
      assert.equal(summary.expansions_synced, 0);
      assert.deepEqual(timeline, [
        'http:Sheet Pan Chicken', 'http:Ghost Term 404', 'db_open', 'db_write', 'db_close'
      ]);
      assert.equal(sqlQueries.length, 1, 'Shard must issue strictly 1 batched pinterest_interest_taxonomy upsert');
      assert.match(sqlQueries[0], /INSERT INTO pinterest_interest_taxonomy/i);
      assert.equal(sqlQueries.some((q) => /SELECT .* FROM (keyword_folders|tracked_keywords|keyword_expansions|universal_master_pins)/i.test(q)), false, '0 discovery SQL on shards');
      assert.equal(sqlQueries.some((q) => /UPDATE (tracked_keywords|keyword_expansions|keyword_folders)/i.test(q)), false, '0 domain/folder UPDATEs on shards');

      // When all shard items return transient error -> 0 DB connections opened at all
      let dbOpenedOnTransient = false;
      const errSum = await harvestTermsFromManifest(manifest, {
        workerIndex: 1, workerTotal: 2, concurrency: 1, jitterMinMs: 0, jitterMaxMs: 0,
        withWriteSqlFn: async () => { dbOpenedOnTransient = true; return 0; },
        fetchOutcomeFn: async () => ({ outcome: 'transient_error', found: false, transient_error: true, http_status: 503 })
      });
      assert.equal(errSum.cache_written, 0);
      assert.equal(dbOpenedOnTransient, false, '0 DB opens when shard has 0 cacheable entries');

      // cluster_sync shard persists predicted_peaks_90d + non-US country write-through
      const csQueries = [];
      const csWriteSql = createMockSql((q) => { csQueries.push(q); return /INSERT INTO trends_cache/i.test(q) ? [{ filter_key: 'autumn porch' }] : []; });
      const csShard = await harvestTermsFromManifest(
        [{ slug: 'autumn-porch', term: 'Autumn Porch' }],
        {
          mode: 'cluster_sync', workspaceId: 1, clusterId: 77, country: 'GB',
          workerIndex: 0, workerTotal: 1, concurrency: 1, jitterMinMs: 0, jitterMaxMs: 0,
          writeSql: csWriteSql,
          fetchOutcomeFn: async () => ({ outcome: 'mapped', found: true, transient_error: false, http_status: 200, data: { id: '9877', name: 'Autumn Porch', internal_search_count: 52000, seo_breadcrumbs: ['Home'] } }),
          fetchImpl: async (url) => {
            const u = String(url);
            if (u.includes('trends.pinterest.com/latest_available_date/')) return new Response(JSON.stringify({ date: '2026-09-08' }), { status: 200, headers: { 'content-type': 'application/json' } });
            assert.ok(u.includes('country=GB') && !u.includes('predicted_days='));
            return new Response(JSON.stringify({ 'autumn porch': { normalized_trends: { '2026-09-01': 40, '2026-09-08': 60 }, predicted_trends: { '2026-10-20': 96 } } }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
        }
      );
      assert.deepEqual([csShard.mapped, csShard.predicted_peaks_written], [1, 1]);
      assert.ok(csQueries.some((q) => /INSERT INTO trends_cache/i.test(q)) && csQueries.some((q) => /UPDATE newborn_cluster_keywords/i.test(q)));
    });

    it('runs 1 consolidated Stage-2 domain back-sync, stamps true post-harvest folder totals & retries VPS cache invalidate', async () => {
      let stampedMeta = null;
      const queries = [];
      const sql = createMockSql((q, vals) => {
        queries.push(q);
        if (/FROM pinterest_interest_taxonomy/i.test(q)) {
          return [
            {
              slug: 'sheet-pan-chicken',
              mapped: true, interest_id: '98001', name: 'Sheet Pan Chicken', search_volume: 185000, has_explicit_volume: true, breadcrumbs: ['Food', 'Dinner'],
              updated_at: new Date().toISOString()
            },
            {
              slug: 'air-fryer-hacks',
              mapped: true, interest_id: '98002', name: 'Air Fryer Hacks', search_volume: 92000, has_explicit_volume: true, breadcrumbs: [],
              updated_at: new Date().toISOString()
            },
            {
              slug: 'ghost-term-404',
              mapped: false,
              updated_at: new Date().toISOString()
            }
          ];
        }
        if (/UPDATE tracked_keywords/i.test(q) && /target_pit/i.test(q)) return [];
        if (/UPDATE tracked_keywords/i.test(q)) return [{ id: 1 }, { id: 2 }];
        if (/UPDATE keyword_expansions/i.test(q)) return [{ id: 10 }, { id: 11 }, { id: 12 }];
        if (/FROM keyword_folders kf/i.test(q) && /WHERE kf\.id =/i.test(q)) {
          return [{ folder_id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {}, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
        }
        if (/FROM classified/i.test(q)) {
          return [{ total: 420, mapped: 310, standalone: 45, unmapped: 98, pending: 12 }];
        }
        if (/UPDATE keyword_folders/i.test(q)) {
          const raw = vals[0]?.value ?? vals[0];
          stampedMeta = typeof raw === 'string' ? JSON.parse(raw) : raw;
          return [];
        }
        return [];
      });

      const fin = await finalizeTaxonomyHarvest(sql, {
        slugs: ['sheet-pan-chicken', 'air-fryer-hacks', 'ghost-term-404'],
        mode: 'campaign_sync',
        workspaceId: 1,
        folderId: 12,
        processed: 420
      });

      assert.equal(fin.slugs_checked, 3);
      assert.equal(fin.keywords_synced, 2);
      assert.equal(fin.expansions_synced, 3);
      assert.equal(fin.folders_stamped, 1);
      assert.deepEqual(fin.folder_totals[0], { folder_id: 12, workspace_id: 1, total: 420, mapped: 310, standalone: 45, unmapped: 98, pending: 12 });
      assert.equal(stampedMeta?.taxonomy_sync_summary?.mapped, 310);
      assert.equal(stampedMeta?.taxonomy_sync_summary?.standalone, 45);
      assert.equal(stampedMeta?.taxonomy_sync_summary?.unmapped, 98);
      assert.equal(stampedMeta?.taxonomy_sync_summary?.pending, 12);
      assert.equal(stampedMeta?.taxonomy_sync_summary?.total, 420);
      assert.equal(queries.filter((q) => /UPDATE tracked_keywords/i.test(q) && !/target_pit/i.test(q)).length, 1, 'Consolidated single batch UPDATE on tracked_keywords');
      assert.equal(queries.filter((q) => /UPDATE tracked_keywords/i.test(q) && /target_pit[\s\S]*FROM UNNEST\(/i.test(q)).length, 1, 'PR-05 bounded uniqueSlugs reconciliation pass (0 full tk_slugs sweep)');
      assert.equal(queries.some((q) => /tk_slugs/i.test(q)), false);
      assert.equal(queries.filter((q) => /UPDATE keyword_expansions/i.test(q)).length, 1, 'Consolidated single batch UPDATE on keyword_expansions');

      // P1-2 + P3-1: multi-folder finalize scopes per-folder processed & drops unverified legacy 0 search_volume
      const multiStamped = [];
      let syncedKwVol = Symbol('unset');
      const multiSql = createMockSql((q, vals) => {
        if (/FROM pinterest_interest_taxonomy/i.test(q)) {
          return [{ slug: 'legacy-zero', mapped: true, interest_id: '98009', name: 'Legacy Zero', search_volume: 0, has_explicit_volume: false, breadcrumbs: [], updated_at: new Date().toISOString() }];
        }
        if (/UPDATE tracked_keywords/i.test(q) && !/target_pit/i.test(q)) {
          syncedKwVol = vals[0];
          return [{ id: 9 }];
        }
        if (/FROM keyword_folders kf/i.test(q)) {
          return [
            { folder_id: 12, workspace_id: 1, name: 'F12', metadata: {}, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true },
            { folder_id: 13, workspace_id: 1, name: 'F13', metadata: {}, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }
          ];
        }
        if (/FROM classified/i.test(q)) {
          return vals.includes(13) ? [{ total: 15, mapped: 10, standalone: 1, unmapped: 2, pending: 2 }] : [{ total: 50, mapped: 40, standalone: 2, unmapped: 3, pending: 5 }];
        }
        if (/UPDATE keyword_folders/i.test(q)) {
          const raw = vals[0]?.value ?? vals[0];
          multiStamped.push(typeof raw === 'string' ? JSON.parse(raw) : raw);
          return [];
        }
        return [];
      });
      await finalizeTaxonomyHarvest(multiSql, { slugs: ['legacy-zero'], mode: 'scheduled_due', processed: 5000 });
      assert.equal(syncedKwVol, null, 'P1-2: buildDomainSyncPayload must convert unverified 0 volume to null');
      assert.deepEqual(multiStamped.map((m) => m.taxonomy_sync_summary.processed), [45, 13], 'P3-1: multi-folder finalize must stamp per-folder processed, never global manifest size');

      // VPS cache invalidate retry (503 -> 200) and skip when unconfigured
      let attempts = 0;
      const seenAuth = [];
      const invRes = await notifyVpsCacheInvalidate({
        appPublicUrl: 'https://app.hymum.com',
        apiSecretKey: 'test-secret-123',
        workspaceId: 1,
        folderId: 12,
        retryBaseMs: 0,
        logger: { log() {}, warn() {} },
        fetchImpl: async (url, init) => {
          attempts += 1;
          seenAuth.push({ url, key: init.headers['x-api-key'], body: JSON.parse(init.body) });
          return attempts === 1 ? new Response('bad gateway', { status: 503 }) : new Response('{"ok":true}', { status: 200 });
        }
      });
      assert.deepEqual(invRes, { ok: true, skipped: false, status: 200 });
      assert.equal(attempts, 2);
      assert.equal(seenAuth[0].url, 'https://app.hymum.com/api/cache/invalidate');
      assert.equal(seenAuth[0].key, 'test-secret-123');
      assert.equal(seenAuth[0].body.scope, 'taxonomy');

      const skipRes = await notifyVpsCacheInvalidate({ apiSecretKey: '', logger: { log() {}, warn() {} } });
      assert.deepEqual(skipRes, { ok: true, skipped: true, status: 0 });
    });
  });

  describe('51F. Differentiated 7d vs 60d Cooldowns (0 Delay on Pending) & Uncapped campaign_sync', () => {
    it('enforces 7d active keywords/pivots vs 60d cached pin annotations while keeping pending immediate', async () => {
      const now = Date.now();
      const daysAgoIso = (d) => new Date(now - (d * 86_400_000)).toISOString();

      const mkRow = (o) => ({
        total_candidates: 7, workspace_id: 1, folder_ids: [12], keyword_id: null,
        refresh_days: 7, ann_mapped_days: 60, annotation_cooldown_days: 60, unmapped_retry_days: 30,
        pin_count: 0, velocity_sum: 0, max_saves: 0, pit_mapped: null, pit_updated_at: null, ...o
      });
      const sql = createMockSql((q) => {
        if (/FROM keyword_folders kf/i.test(q) && !/FROM candidate_totals ct/i.test(q)) {
          return [{ folder_id: 12, workspace_id: 1, name: 'Cooldown Camp', metadata: {}, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
        }
        if (/FROM candidate_totals ct/i.test(q)) {
          return [
            mkRow({ slug: 'active-keyword-15d', term: 'Active Keyword 15d', tier: 1, keyword_id: 1, pit_mapped: true, pit_updated_at: daysAgoIso(15) }),
            mkRow({ slug: 'pivot-expansion-15d', term: 'Pivot Expansion 15d', tier: 2, pit_mapped: true, pit_updated_at: daysAgoIso(15) }),
            mkRow({ slug: 'ann-pending-new', term: 'Ann Pending New', tier: 3, pin_count: 4, velocity_sum: 40, max_saves: 1200 }),
            mkRow({ slug: 'ann-mapped-15d', term: 'Ann Mapped 15d', tier: 3, pin_count: 5, velocity_sum: 50, max_saves: 1500, pit_mapped: true, pit_updated_at: daysAgoIso(15) }),
            mkRow({ slug: 'ann-mapped-65d', term: 'Ann Mapped 65d', tier: 3, pin_count: 3, velocity_sum: 30, max_saves: 900, pit_mapped: true, pit_updated_at: daysAgoIso(65) }),
            mkRow({ slug: 'ann-unmapped-45d', term: 'Ann Unmapped 45d', tier: 3, pin_count: 2, velocity_sum: 10, max_saves: 400, pit_mapped: false, pit_updated_at: daysAgoIso(45) }),
            mkRow({ slug: 'ann-unmapped-70d', term: 'Ann Unmapped 70d', tier: 4, pin_count: 1, velocity_sum: 5, max_saves: 200, pit_mapped: false, pit_updated_at: daysAgoIso(70) })
          ];
        }
        return [];
      });

      const res = await collectShardedGlobalDueTerms(sql, { mode: 'campaign_sync', workspaceId: 1, folderId: 12, forceRefresh: false });
      assert.deepEqual(res.shardDue.map((c) => c.slug), [
        'active-keyword-15d', 'pivot-expansion-15d', 'ann-pending-new',
        'ann-mapped-65d', 'ann-unmapped-45d', 'ann-unmapped-70d'
      ], 'Active 7d terms, pending, 65d+ mapped & 45d+/70d+ unmapped (>30d) annotations must be due; 15d mapped stays cached');
      assert.equal(res.freshSkipped, 1);

      // forceRefresh bypasses 60d cooldown on all cached annotations
      const forced = await collectShardedGlobalDueTerms(sql, { mode: 'campaign_sync', workspaceId: 1, folderId: 12, forceRefresh: true });
      assert.equal(forced.shardDue.length, 7);
      assert.equal(forced.freshSkipped, 0);
    });

    it('removes hidden 500-term cap on campaign_sync in both dispatchOrRunTaxonomySync and Stage-0 planner', async () => {
      const dispatchSql = createMockSql((q) => (
        /FROM workspace_settings/i.test(q) ? [{ workspace_id: 1, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }] : []
      ));
      const dispatched = [];
      await withMockedGlobalFetch(async (_url, init) => {
        dispatched.push(JSON.parse(init.body));
        return new Response(null, { status: 204 });
      }, async () => {
        const rAuto = await dispatchOrRunTaxonomySync(dispatchSql, {
          mode: 'campaign_sync', workspaceId: 1, folderId: 12, body: {},
          env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'owner/repo' }
        });
        assert.equal(rAuto.status, 202);
        assert.equal(Object.hasOwn(rAuto.payload, 'max_terms'), false);
        assert.deepEqual(Object.keys(dispatched[0].inputs).sort(), ['folder_id', 'force_refresh', 'keyword_id', 'mode', 'trigger_source', 'workspace_id']);
        assert.deepEqual([dispatched[0].inputs.trigger_source, Object.hasOwn(dispatched[0].inputs, 'shard_cap')], ['manual', false], 'Manual sync tags trigger_source and never forwards undeclared shard_cap');

        const rLegacy = await dispatchOrRunTaxonomySync(dispatchSql, {
          mode: 'campaign_sync', workspaceId: 1, folderId: 12, body: { max_terms: 1200 },
          env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'owner/repo' }
        });
        assert.equal(rLegacy.status, 202);
        assert.equal(Object.hasOwn(dispatched[1].inputs, 'max_terms'), false, 'max_terms is no longer a declared taxonomy-harvester.yml input');
      });

      // Stage-0 collectShardedGlobalDueTerms for campaign_sync is fully uncapped (> 5,000 terms)
      const bigCampSql = createMockSql((q) => {
        if (/FROM keyword_folders kf/i.test(q) && !/FROM candidate_totals ct/i.test(q)) {
          return [{ folder_id: 12, workspace_id: 1, name: 'Big Campaign', metadata: {}, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
        }
        if (/FROM candidate_totals ct/i.test(q)) {
          return Array.from({ length: 5150 }, (_, i) => ({
            total_candidates: 5150, slug: `bulk-ann-${i}`, term: `Bulk Ann ${i}`, tier: 3,
            workspace_id: 1, folder_ids: [12], keyword_id: null, refresh_days: 7, ann_mapped_days: 60,
            annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 2, velocity_sum: 10, max_saves: 100,
            pit_mapped: null, pit_updated_at: null
          }));
        }
        return [];
      });
      const plan = await collectShardedGlobalDueTerms(bigCampSql, { mode: 'campaign_sync', workspaceId: 1, folderId: 12 });
      assert.equal(plan.globalDueCount, 5150, 'campaign_sync must NOT cap at legacy 500 or 5,000 budgets');
    });
  });

  describe('51G. Deterministic db-ws-tunnel-launcher Transport & Lifecycle', () => {
    it('resolves CF/WS/Direct tiers cleanly, skips with SKIP_TUNNEL=true, reuses open ports, and keeps secrets out of CLI argv', async () => {
      const noLog = { log() {}, warn() {}, error() {} };
      assert.equal(resolveTunnelTransportTier({ env: { DATABASE_URL: 'postgres://u:p@db.remote:5432/app' } }).tier, 'direct');
      assert.equal(resolveTunnelTransportTier({ env: { DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/app' } }).tier, 'unconfigured_loopback');
      assert.equal(resolveTunnelTransportTier({ env: { DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/app', APP_PUBLIC_URL: 'https://app.example', API_SECRET_KEY: 'sk' } }).tier, 'ws_bridge');
      assert.equal(resolveTunnelTransportTier({ env: { CF_ACCESS_CLIENT_ID: 'cid', CF_ACCESS_CLIENT_SECRET: 'csec' } }).tier, 'cf_access');

      let spawns = 0;
      const skipped = await runTunnelCliLauncher({
        argv: [],
        env: { SKIP_TUNNEL: 'true' },
        spawnFn: () => { spawns += 1; throw new Error('must not spawn'); },
        logger: noLog
      });
      assert.deepEqual([skipped.exitCode, skipped.mode, spawns], [0, 'skipped', 0]);

      const reused = await runTunnelCliLauncher({
        argv: [],
        env: { DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/app', CF_ACCESS_CLIENT_ID: 'cid', CF_ACCESS_CLIENT_SECRET: 'csec' },
        probeFn: async () => true,
        spawnFn: () => { spawns += 1; throw new Error('must not spawn when already open'); },
        logger: noLog
      });
      assert.deepEqual([reused.exitCode, reused.mode, spawns], [0, 'reused', 0]);

      const badArgs = await runTunnelCliLauncher({ argv: ['--unexpected'], env: {}, logger: noLog });
      assert.deepEqual([badArgs.exitCode, badArgs.mode], [2, 'invalid_args']);

      let capturedSpawn = null;
      let probeCount = 0;
      const fakeChild = Object.assign(new EventEmitter(), { pid: 42424, unref() {}, kill() {} });
      const started = await runTunnelCliLauncher({
        argv: [],
        env: {
          DATABASE_URL: 'postgres://u:p@127.0.0.1:15432/app',
          DB_HOSTNAME: 'pg-custom.example.com',
          CF_ACCESS_CLIENT_ID: 'cf-id-abc',
          CF_ACCESS_CLIENT_SECRET: 'cf-secret-xyz',
          PAE_TUNNEL_PROBE_ATTEMPTS: '3',
          PAE_TUNNEL_PROBE_DELAY_MS: '0'
        },
        probeFn: async () => { probeCount += 1; return probeCount >= 2; },
        sleepFn: async () => {},
        spawnFn: (bin, args, opts) => { capturedSpawn = { bin, args, env: opts.env }; return fakeChild; },
        logger: noLog
      });
      assert.deepEqual([started.exitCode, started.mode, started.pid], [0, 'cf_access', 42424]);
      assert.equal(capturedSpawn.args.join(' ').includes('cf-secret-xyz'), false, 'Secrets must NEVER appear in CLI argv');
      assert.equal(capturedSpawn.args.includes('pg-custom.example.com'), true);
      assert.equal(capturedSpawn.env.TUNNEL_SERVICE_TOKEN_ID, 'cf-id-abc');
      assert.equal(capturedSpawn.env.TUNNEL_SERVICE_TOKEN_SECRET, 'cf-secret-xyz');
    });
  });
}
